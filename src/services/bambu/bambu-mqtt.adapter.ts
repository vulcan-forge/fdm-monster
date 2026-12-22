import type { ILoggerFactory } from "@/handlers/logger-factory";
import EventEmitter2 from "eventemitter2";
import { SettingsStore } from "@/state/settings.store";
import { LoggerService } from "@/handlers/logger";
import { PrintData } from "@/services/bambu/mqtt-message.types";
import mqtt from "mqtt";
import type { IWebsocketAdapter } from "@/services/websocket-adapter.interface";
import type { ISocketLogin } from "@/shared/dtos/socket-login.dto";
import type { LoginDto } from "@/services/interfaces/login.dto";
import { SOCKET_STATE, SocketState } from "@/shared/dtos/socket-state.type";
import { API_STATE, ApiState } from "@/shared/dtos/api-state.type";
import { BambuType } from "@/services/printer-api.interface";
import { WsMessage } from "@/services/octoprint/octoprint-websocket.adapter";
import { bambuBusy, bambuFailedJobCleared, bambuPaused, bambuPrinterAlerts } from "./bambu-status.utils";
import { ConflictException } from "@/exceptions/runtime.exceptions";
import type { ExternalSpoolMapping } from "./bambu-external-spool";
import { bambuAmsStatus, completeBambuAmsReport, mergeBambuAms } from "./bambu-ams";
import type { BambuAmsStatus, BambuPrintOptions } from "./bambu-print-options";
import { amsSettings, confirmedSlots, planAmsEdit, refillStatus, type AmsEdit } from "./bambu-ams-settings";

export const bambuEvent = (event: string) => `bambu.${event}`;

// H2D reports the extracted plate path as gcode_file; subtask_name identifies
// the submitted archive. Ordinary filenames remain authoritative on P1 printers.
function reportedJobFilename(state: PrintData): string | undefined {
  const extractedPlate = /^\/?(?:data\/)?Metadata\/plate_\d+\.gcode$/i.test(state.gcode_file || "");
  return extractedPlate ? state.subtask_name || state.gcode_file : state.gcode_file || state.subtask_name;
}

function continuesBambuJob(previous: PrintData, next: PrintData): boolean {
  const previousFile = reportedJobFilename(previous);
  const nextFile = reportedJobFilename(next);
  if (previousFile && nextFile && previousFile !== nextFile) return false;
  if (
    previous.subtask_id &&
    next.subtask_id &&
    previous.subtask_id !== "0" &&
    next.subtask_id !== "0" &&
    previous.subtask_id !== next.subtask_id
  )
    return false;
  return (
    bambuBusy(previous) || bambuPaused(previous) || (!previous.gcode_state && previous.mc_print_stage === "printing")
  );
}

export interface BambuEventDto {
  event: string;
  payload: any;
  printerId?: number;
  printerType: typeof BambuType;
  jobStateReported?: boolean;
}

export class BambuMqttAdapter implements IWebsocketAdapter {
  protected readonly logger: LoggerService;
  private readonly settingsStore: SettingsStore;
  private readonly eventEmitter2: EventEmitter2;

  public readonly printerType = BambuType;
  public printerId?: number;
  public socketState: SocketState = SOCKET_STATE.unopened;
  public apiState: ApiState = API_STATE.unset;
  public login: LoginDto;
  public lastMessageReceivedTimestamp: null | number = null;

  private mqttClient: mqtt.MqttClient | null = null;
  private host: string | null = null;
  private accessCode: string | null = null;
  private serial: string | null = null;
  private lastState: PrintData | null = null;
  private isConnecting = false;
  private eventsAllowed = true;
  private sequenceIdCounter = 10;
  private isFirstMessage = true;
  private clearingErrors = false;
  private connectionTimeout?: ReturnType<typeof setTimeout>;
  private statusWaiters = new Set<{ resolve: () => void; reject: (error: Error) => void }>();
  private amsWaiters = new Set<{ resolve: () => void; reject: (error: Error) => void }>();
  private lastAmsReportTimestamp: number | null = null;
  private editingAms = false;
  private settingsReport?: (report: PrintData | null) => void;
  private pendingPrintStart: {
    sequenceId: string;
    filename: string;
    acknowledged: boolean;
    activeSeen: boolean;
    initialPrintError?: number;
    timer: ReturnType<typeof setTimeout>;
    settleTimer?: ReturnType<typeof setTimeout>;
    resolve: () => void;
    reject: (error: Error) => void;
  } | null = null;

  constructor(settingsStore: SettingsStore, loggerFactory: ILoggerFactory, eventEmitter2: EventEmitter2) {
    this.settingsStore = settingsStore;
    this.eventEmitter2 = eventEmitter2;
    this.logger = loggerFactory(BambuMqttAdapter.name);
  }

  registerCredentials(socketLogin: ISocketLogin): void {
    const { printerId, loginDto } = socketLogin;
    this.printerId = printerId;
    this.login = loginDto;

    this.host = loginDto.printerURL?.replace(/^https?:\/\//, "");
    this.accessCode = loginDto.password || null;
    this.serial = loginDto.username || null;
  }

  needsReopen(): boolean {
    // mqtt.js retries an existing client itself. Only create a replacement when
    // there is no client; an intentional reset must not depend on API health.
    return (
      !this.mqttClient &&
      !this.isConnecting &&
      (this.socketState === SOCKET_STATE.closed || this.socketState === SOCKET_STATE.error)
    );
  }

  needsSetup(): boolean {
    return this.socketState === SOCKET_STATE.unopened;
  }

  needsReauth(): boolean {
    return false;
  }

  isClosedOrAborted(): boolean {
    return this.socketState === SOCKET_STATE.closed || this.socketState === SOCKET_STATE.aborted;
  }

  async reauthSession(): Promise<void> {
    this.logger.debug("reauthSession called but not needed for Bambu");
  }

  open(): void {
    if (!this.host || !this.accessCode || !this.serial) {
      throw new Error("Cannot open connection: credentials not registered");
    }

    this.connect(this.host, this.accessCode, this.serial);
  }

  close(): void {
    this.disconnect().catch((err) => {
      this.logger.error("Error during MQTT disconnect:", err);
    });
  }

  async setupSocketSession(): Promise<void> {
    // For Bambu, we just need to validate credentials are set
    if (!this.host || !this.accessCode || !this.serial) {
      this.updateSocketState(SOCKET_STATE.aborted);
      this.updateApiState(API_STATE.noResponse);
      throw new Error("Credentials not properly registered");
    }

    this.updateSocketState(SOCKET_STATE.opening);
    this.updateApiState(API_STATE.responding);
  }

  allowEmittingEvents(): void {
    this.eventsAllowed = true;
  }

  disallowEmittingEvents(): void {
    this.eventsAllowed = false;
  }

  connect(host: string, accessCode: string, serial: string): void {
    if (this.mqttClient?.connected) {
      this.logger.debug("MQTT already connected");
      this.updateSocketState(SOCKET_STATE.opened);
      return;
    }

    if (this.isConnecting) {
      this.logger.warn("Connection already in progress");
      return;
    }
    if (this.mqttClient) return; // Existing disconnected client owns its retry loop.

    this.host = host;
    this.accessCode = accessCode;
    this.serial = serial;
    this.isConnecting = true;
    this.updateSocketState(SOCKET_STATE.opening);

    const mqttUrl = `mqtts://${host}:8883`;
    const timeout = this.settingsStore.getTimeoutSettings().apiTimeout;

    this.logger.log(`Connecting to Bambu MQTT at ${mqttUrl}`);

    this.connectionTimeout = setTimeout(() => {
      this.isConnecting = false;
      this.updateSocketState(SOCKET_STATE.error);
      this.logger.error("MQTT connection timeout - will keep trying to reconnect");
      // Don't force end - let mqtt.js handle reconnection automatically
      // The close event handler will handle cleanup if needed
    }, timeout);

    try {
      this.mqttClient = mqtt.connect(mqttUrl, {
        username: "bblp",
        password: accessCode,
        reconnectPeriod: 5000,
        rejectUnauthorized: false,
      });

      this.mqttClient.on("connect", () => {
        clearTimeout(this.connectionTimeout);
        this.isConnecting = false;
        // A new MQTT session starts with a new snapshot. Do not combine the
        // previous session's filename or terminal state with initial deltas.
        this.lastState = null;
        this.clearAmsStatus();
        this.lastMessageReceivedTimestamp = null;
        this.updateSocketState(SOCKET_STATE.authenticated);
        this.updateApiState(API_STATE.responding);
        this.logger.log("MQTT connected successfully");
        this.logger.debug(`Connected to MQTT broker at mqtts://${host}:8883`);

        const reportTopic = `device/${serial}/report`;
        const client = this.mqttClient!;
        client.subscribe(reportTopic, { qos: 0 }, (err) => {
          if (this.mqttClient !== client) return;
          if (err) {
            this.logger.error(`Failed to subscribe to ${reportTopic}:`, err);
            this.updateSocketState(SOCKET_STATE.error);
          } else {
            this.logger.debug(`Subscribed to ${reportTopic}`);

            this.sendPushallCommand().catch((err) => {
              this.logger.error("Failed to send pushall command:", err);
            });
          }
        });
      });

      this.mqttClient.on("error", (error) => {
        this.isConnecting = false;
        this.updateSocketState(SOCKET_STATE.error);
        this.emitEvent(WsMessage.WS_ERROR, error.message).catch(() => {});
        this.logger.error("MQTT error:", error);
      });

      this.mqttClient.on("message", (topic, message) => {
        this.lastMessageReceivedTimestamp = Date.now();
        this.handleMessage(topic, message);
      });

      this.mqttClient.on("disconnect", () => {
        this.updateSocketState(SOCKET_STATE.closed);
        this.emitEvent(WsMessage.WS_CLOSED, "disconnected").catch(() => {});
        this.logger.warn("MQTT disconnected");
      });

      this.mqttClient.on("reconnect", () => {
        this.updateSocketState(SOCKET_STATE.opening);
        this.logger.log("MQTT attempting to reconnect...");
        // Reset first message flag so we log on reconnection
        this.isFirstMessage = true;
      });

      this.mqttClient.on("close", () => {
        this.updateSocketState(SOCKET_STATE.closed);
        this.updateApiState(API_STATE.noResponse);
        this.emitEvent(WsMessage.WS_CLOSED, "connection closed").catch(() => {});
        this.logger.warn("MQTT connection closed - automatic reconnection will be attempted");

        // Emit a "current" event with offline state so frontend updates
        if (this.lastState) {
          const offlineMessage = this.transformStateToCurrentMessage(this.lastState);
          this.emitEvent("current", { ...offlineMessage, print: this.lastState }).catch(() => {});
        }

        // Don't call cleanup() here - it destroys the client and prevents reconnection
        // cleanup() will be called in disconnect() when we intentionally close
      });

      this.mqttClient.on("offline", () => {
        this.updateSocketState(SOCKET_STATE.closed);
        this.updateApiState(API_STATE.noResponse);
        this.logger.warn("MQTT client offline - automatic reconnection will be attempted");

        if (this.lastState) {
          const offlineMessage = this.transformStateToCurrentMessage(this.lastState);
          this.emitEvent("current", { ...offlineMessage, print: this.lastState }).catch(() => {});
        }
      });
    } catch (error) {
      clearTimeout(this.connectionTimeout);
      this.isConnecting = false;
      this.updateSocketState(SOCKET_STATE.error);
      this.logger.error("Failed to create MQTT client:", error);
      this.cleanup();
    }
  }

  async disconnect(): Promise<void> {
    this.logger.log("Disconnecting MQTT");
    const client = this.mqttClient;
    // Dispose synchronously before reset/registerCredentials can run. A late
    // graceful-close callback used to erase a replacement client's state.
    this.cleanup();
    if (client) {
      client.on("error", () => {}); // Ignore late transport errors from this disposed client.
      client.end(true);
    }
    this.updateSocketState(SOCKET_STATE.closed);
    this.updateApiState(API_STATE.noResponse);
  }

  getLastState(): PrintData | null {
    return this.lastState;
  }

  private hasFreshAmsStatus(): boolean {
    return !!(
      this.mqttClient?.connected &&
      this.lastAmsReportTimestamp !== null &&
      Date.now() - this.lastAmsReportTimestamp <= 15000 &&
      completeBambuAmsReport(this.lastState?.ams)
    );
  }

  /** Only requests status; it is safe to query while a printer is running. */
  async getAmsStatus(): Promise<BambuAmsStatus> {
    if (!this.mqttClient?.connected)
      throw new ConflictException("Printer is disconnected. Reconnect it before selecting AMS filament.");
    if (!this.hasFreshAmsStatus()) {
      await new Promise<void>((resolve, reject) => {
        const finish = (error?: Error) => {
          clearTimeout(timer);
          this.amsWaiters.delete(waiter);
          error ? reject(error) : resolve();
        };
        const waiter = { resolve: () => finish(), reject: (error: Error) => finish(error) };
        const timer = setTimeout(
          () =>
            finish(
              new ConflictException(
                "Printer did not return a complete fresh AMS status. Check its AMS connection and refresh the filament selection.",
              ),
            ),
          8000,
        );
        const alreadyRequested = this.amsWaiters.size > 0;
        this.amsWaiters.add(waiter);
        if (!alreadyRequested)
          this.sendPushallCommand().catch(() => {
            for (const pending of this.amsWaiters)
              pending.reject(new ConflictException("Could not request AMS status. Check the printer connection."));
          });
      });
    }
    return refillStatus(this.lastState!, this.lastAmsReportTimestamp);
  }

  // Require a complete post-request report. A command echo or cached delta cannot verify a write.
  private async readSettingsReport(identity: string) {
    if (this.settingsReport || !this.mqttClient?.connected)
      throw new ConflictException("AMS is disconnected or another refresh is pending.");
    const state = await new Promise<PrintData>((resolve, reject) => {
      const finish = (report: PrintData | null) => {
        if (this.settingsReport !== finish) return;
        clearTimeout(timer);
        this.settingsReport = undefined;
        if (report) resolve(report);
        else reject(new ConflictException("No fresh AMS confirmation. Refresh before retrying."));
      };
      const timer = setTimeout(() => finish(null), 8000);
      this.settingsReport = finish;
      void this.sendPushallCommand().catch(() => finish(null));
    });
    return amsSettings(state, identity);
  }

  async configureAms(identity: string, assertTarget: () => void, edit?: AmsEdit) {
    if (this.editingAms || this.settingsReport) throw new ConflictException("AMS settings are busy.");
    assertTarget();
    if (!edit) return this.readSettingsReport(identity);
    this.editingAms = true;
    try {
      const checkIdle = () => {
        assertTarget();
        if (
          this.pendingPrintStart ||
          this.clearingErrors ||
          !this.lastState ||
          !amsSettings(this.lastState, identity).idle
        )
          throw new ConflictException("Wait until the printer and AMS are idle.");
      };
      let current = await this.readSettingsReport(identity);
      const commands = planAmsEdit(current, edit);
      for (const command of commands) {
        checkIdle();
        const live = amsSettings(this.lastState!, identity);
        const slot = live.slots[command.slot_id];
        if (!slot.occupied || slot.locked || JSON.stringify(slot) !== JSON.stringify(current.slots[command.slot_id]))
          throw new ConflictException("The target spool changed. Refresh the AMS.");
        await this.sendCommand({ print: { ...command, sequence_id: String(this.sequenceIdCounter++) } });
      }
      // A firmware report can lag the MQTT publish. Retry only the read, never the write.
      const verify = async (includeSwitch: boolean) => {
        for (const delay of [300, 1000, 1800]) {
          await new Promise((resolve) => setTimeout(resolve, delay));
          assertTarget();
          const report = await this.readSettingsReport(identity);
          if (confirmedSlots(report, commands) && (!includeSwitch || report.autoRefill === edit.autoRefill))
            return report;
        }
        throw new ConflictException("AMS settings were not confirmed. Refresh and check each slot.");
      };
      if (commands.length) current = await verify(false);
      if (edit.autoRefill !== undefined && edit.autoRefill !== current.autoRefill) {
        checkIdle();
        if (current.autoRefill === null || !confirmedSlots(amsSettings(this.lastState!, identity), commands))
          throw new ConflictException("AMS changed before Auto Refill could be updated. Refresh the printer.");
        await this.sendCommand({
          print: {
            command: "print_option",
            auto_switch_filament: edit.autoRefill,
            sequence_id: String(this.sequenceIdCounter++),
          },
        });
        current = await verify(true);
      }
      return current;
    } finally {
      this.editingAms = false;
    }
  }

  private usesAms(amsMapping?: number[], filamentSource?: BambuPrintOptions["filamentSource"]): boolean {
    if (filamentSource && !this.serial?.startsWith("01P"))
      throw new ConflictException("Filament source selection is currently supported only for Bambu P1S printers.");
    if (filamentSource === "external" && amsMapping !== undefined)
      throw new ConflictException("External-spool printing cannot include an AMS mapping.");
    const selected = filamentSource === "ams" || (filamentSource !== "external" && amsMapping !== undefined);
    if (
      selected &&
      (!Array.isArray(amsMapping) ||
        amsMapping.length < 1 ||
        amsMapping.length > 64 ||
        !amsMapping.some((slot) => slot >= 0) ||
        amsMapping.some((slot) => !Number.isInteger(slot) || slot < -1 || slot > 15))
    ) {
      throw new ConflictException("Print not started: choose a valid AMS slot for every filament used by the plate.");
    }
    return selected;
  }

  private async sendPushallCommand(): Promise<void> {
    const payload = {
      pushing: {
        sequence_id: this.sequenceIdCounter,
        command: "pushall",
        version: 1,
        push_target: 1,
      },
    };

    this.logger.debug(`Sending command: ${JSON.stringify(payload)} with sequence ID: ${this.sequenceIdCounter}`);
    this.sequenceIdCounter++;

    await this.sendCommand(payload);
    this.logger.debug("Connected to printer via MQTT");
  }

  async sendCommand(payload: Record<string, any>): Promise<void> {
    if (!this.mqttClient?.connected) {
      throw new Error("MQTT not connected");
    }

    if (!this.serial) {
      throw new Error("Serial number not set");
    }

    const requestTopic = `device/${this.serial}/request`;
    const message = JSON.stringify(payload);

    return new Promise<void>((resolve, reject) => {
      this.mqttClient!.publish(requestTopic, message, { qos: 0 }, (err) => {
        if (err) {
          this.logger.error("Failed to send command:", err);
          reject(err);
        } else {
          this.logger.debug(`Command sent: ${message}`);
          resolve();
        }
      });
    });
  }

  async startPrint(
    filename: string,
    subtask_name?: string,
    amsMapping?: number[],
    plateNumber: number = 1,
    externalSpools?: ExternalSpoolMapping,
    filamentSource?: BambuPrintOptions["filamentSource"],
  ): Promise<void> {
    const useAms = this.usesAms(amsMapping, filamentSource);
    const h2d = this.serial?.startsWith("094");
    if (h2d && !amsMapping?.length && !externalSpools)
      throw new ConflictException(
        "Print not started: H2D external-spool assignments must be read from the sliced 3MF first.",
      );
    if (
      !this.hasFreshPrintStatus() ||
      this.lastState?.gcode_state === "FAILED" ||
      (useAms && !this.hasFreshAmsStatus())
    )
      await this.preparePrintStart(amsMapping, filamentSource);
    this.assertCanStartPrint(amsMapping, filamentSource);
    const sequenceId = this.sequenceIdCounter++;
    const confirmation = new Promise<void>((resolve, reject) => {
      this.pendingPrintStart = {
        sequenceId: String(sequenceId),
        filename,
        acknowledged: false,
        activeSeen: false,
        initialPrintError: this.lastState?.print_error,
        resolve,
        reject,
        timer: setTimeout(
          () =>
            this.finishPrintStart(
              new ConflictException(
                "The file is uploaded, but print start was not confirmed by the printer. Check its screen before retrying; the job may have been accepted.",
              ),
            ),
          20000,
        ),
      };
    });
    // Attach the handler before publishing: a fast rejection may arrive before publish completes.
    const publish = this.sendCommand({
      print: {
        command: "project_file",
        param: `Metadata/plate_${plateNumber}.gcode`,
        project_id: "0", // Always 0 for local prints
        profile_id: "0", // Always 0 for local prints
        task_id: "0", // Always 0 for local prints
        subtask_id: "0", // Always 0 for local prints
        subtask_name: subtask_name ?? filename,

        file: this.serial?.startsWith("094") ? filename.replace(/^\/+/, "") : "",
        // H2D resolves FTPS-root uploads using ftp:///, unlike the P1S SD mount.
        url: this.serial?.startsWith("01P")
          ? `file:///sdcard/${filename.replace(/^\/+/, "").replace(/^sdcard\//, "")}`
          : this.serial?.startsWith("094")
            ? `ftp:///${filename.replace(/^\/+/, "")}`
            : `file:///${filename}`,
        md5: "",

        timelapse: true,
        bed_type: "auto", // Always "auto" for local prints
        bed_levelling: true,
        flow_cali: true,
        vibration_cali: true,
        layer_inspect: true,

        // AMS mapping: array where each index represents a filament color in your gcode
        // and the value is the AMS slot number (0-3) to use, or -1 to skip
        // Example: [0, 2, -1, 1] means: color 0 uses slot 0, color 1 uses slot 2, color 2 skipped, color 3 uses slot 1
        ams_mapping: amsMapping || [],
        use_ams: useAms,

        ...(h2d && externalSpools && !amsMapping?.length
          ? {
              ...externalSpools,
              use_ams: false,
              bed_leveling: 1,
              flow_cali: 1,
              vibration_cali: 1,
              layer_inspect: 1,
            }
          : {}),

        sequence_id: sequenceId,
      },
    });
    publish.catch((error) => this.finishPrintStart(error));
    await confirmation;
  }

  private hasFreshPrintStatus(): boolean {
    return !!(
      this.mqttClient?.connected &&
      this.lastState?.gcode_state &&
      this.lastMessageReceivedTimestamp &&
      Date.now() - this.lastMessageReceivedTimestamp <= 15000
    );
  }

  async preparePrintStart(amsMapping?: number[], filamentSource?: BambuPrintOptions["filamentSource"]): Promise<void> {
    const useAms = this.usesAms(amsMapping, filamentSource);
    if (useAms) await this.getAmsStatus();
    if (!this.hasFreshPrintStatus() || this.lastState?.gcode_state === "FAILED") {
      if (!this.mqttClient?.connected)
        throw new ConflictException("Printer is disconnected. Reconnect it before starting a print.");
      // Idle P1 printers may stay silent longer than a file transfer. Request a fresh
      // report instead of treating an old timestamp as a failed connection.
      await new Promise<void>((resolve, reject) => {
        const finish = (error?: Error) => {
          clearTimeout(timer);
          this.statusWaiters.delete(waiter);
          error ? reject(error) : resolve();
        };
        const waiter = { resolve: () => finish(), reject: (error: Error) => finish(error) };
        const timer = setTimeout(
          () =>
            finish(
              new ConflictException(
                "Printer did not return fresh job status. Print was not started; check its connection before retrying.",
              ),
            ),
          8000,
        );
        this.statusWaiters.add(waiter);
        this.sendPushallCommand().catch(() =>
          waiter.reject(
            new ConflictException("Could not request printer status. Print was not started; check its connection."),
          ),
        );
      });
    }
    this.assertCanStartPrint(amsMapping, filamentSource);
  }

  assertCanStartPrint(amsMapping?: number[], filamentSource?: BambuPrintOptions["filamentSource"]): void {
    if (this.editingAms) throw new ConflictException("Wait for the AMS settings update before starting a print.");
    const useAms = this.usesAms(amsMapping, filamentSource);
    if (this.pendingPrintStart)
      throw new ConflictException("A print-start request is already awaiting confirmation. Do not submit it again.");
    if (!this.hasFreshPrintStatus() || !this.lastState) {
      throw new ConflictException(
        "Cannot start a print without fresh live printer status. Wait for the printer to reconnect.",
      );
    }
    if (
      bambuPaused(this.lastState) ||
      (this.lastState.gcode_state === "FAILED" && !bambuFailedJobCleared(this.lastState))
    ) {
      const alert = bambuPrinterAlerts(this.lastState, this.serial || undefined)[0];
      throw new ConflictException(
        `Print not started: ${alert?.message || "Clear the existing paused or failed job on the printer first."}`,
      );
    }
    if (bambuBusy(this.lastState))
      throw new ConflictException("Print not started: the printer is already printing or preparing another job.");
    if (useAms) {
      if (!this.hasFreshAmsStatus())
        throw new ConflictException(
          "Print not started: fresh complete AMS status is required. Refresh the filament selection.",
        );
      const ams = bambuAmsStatus(this.lastState.ams, this.lastAmsReportTimestamp);
      if (!ams.connected)
        throw new ConflictException(
          "Print not started: the AMS is not connected. Reconnect it or choose External spool.",
        );
      for (const slot of amsMapping!) {
        if (slot >= 0 && !ams.slots.some((tray) => tray.slot === slot && tray.occupied))
          throw new ConflictException(
            `Print not started: AMS slot ${slot + 1} is empty or unavailable. Choose a loaded AMS slot.`,
          );
      }
    }
    // Bambu Studio defines P1 hw_switch_state 0 as no filament at the extruder, 1 as present.
    // Do not apply that legacy sensor interpretation to other printer families or AMS loading.
    if (this.serial?.startsWith("01P") && !useAms && this.lastState.hw_switch_state === 0) {
      throw new ConflictException(
        "Print not started: external-spool filament is not detected at the extruder. Load filament fully on the printer before choosing Upload and print.",
      );
    }
  }

  private finishPrintStart(error?: Error): void {
    const pending = this.pendingPrintStart;
    if (!pending) return;
    this.pendingPrintStart = null;
    clearTimeout(pending.timer);
    clearTimeout(pending.settleTimer);
    error ? pending.reject(error) : pending.resolve();
  }

  private checkPrintStart(delta: PrintData): void {
    const pending = this.pendingPrintStart;
    const state = this.lastState;
    if (!pending || !state) return;
    if (delta.command === "project_file" && String(delta.sequence_id) === pending.sequenceId) {
      const result = String(delta.result || "")
        .trim()
        .toLowerCase();
      if (result === "fail" || result === "failed" || result === "error") {
        this.finishPrintStart(
          new ConflictException(
            `Printer rejected print start: ${delta.reason || "No reason supplied by firmware"}. The file remains uploaded.`,
          ),
        );
        return;
      }
      if (result === "success") pending.acknowledged = true;
    }
    // A rejected path may never become the current filename. Relay a new fault
    // before matching filenames, but do not attribute an unchanged old fault to this request.
    if (delta.print_error && delta.print_error !== pending.initialPrintError && state.gcode_state === "FAILED") {
      const reason = bambuPrinterAlerts(state, this.serial || undefined).find(
        (alert) => alert.source === "print_error",
      )?.message;
      if (reason) {
        this.finishPrintStart(new ConflictException(`File uploaded, but print start is blocked: ${reason}`));
        return;
      }
    }
    const key = (value: string) => {
      try {
        value = decodeURIComponent(value);
      } catch {}
      return value
        .replace(/^(?:file|ftp):\/\/\//, "")
        .replace(/^\/+/, "")
        .replace(/^sdcard\//, "");
    };
    const actual = key(reportedJobFilename(state) || "");
    const expected = key(pending.filename);
    const matches = actual === expected || (!actual.includes("/") && actual === expected.split("/").at(-1));
    if (!matches) return;
    // An acknowledgement may arrive before the new state. For a same-file retry,
    // the accumulated FAILED value can still belong to the previous job.
    const newFailureReport = !!delta.gcode_state || pending.activeSeen || !!delta.print_error;
    if ((bambuPaused(state) || state.gcode_state === "FAILED") && newFailureReport) {
      const reason =
        bambuPrinterAlerts(state, this.serial || undefined)[0]?.message || "Printer paused or failed during startup.";
      this.finishPrintStart(new ConflictException(`File uploaded, but print start is blocked: ${reason}`));
      return;
    }
    if (delta.gcode_state && bambuBusy(state)) pending.activeSeen = true;
    if (pending.acknowledged && pending.activeSeen && !pending.settleTimer) {
      pending.settleTimer = setTimeout(() => {
        if (
          this.pendingPrintStart === pending &&
          this.lastState &&
          bambuBusy(this.lastState) &&
          !bambuPaused(this.lastState)
        )
          this.finishPrintStart();
      }, 1000);
    }
  }

  async pausePrint(): Promise<void> {
    await this.sendCommand({
      print: {
        command: "pause",
        sequence_id: this.sequenceIdCounter++,
      },
    });
  }

  private async readErrorStatus(): Promise<void> {
    if (!this.mqttClient?.connected)
      throw new ConflictException("Printer is disconnected. Error clearance cannot be verified.");
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        clearTimeout(timer);
        this.statusWaiters.delete(waiter);
        error ? reject(error) : resolve();
      };
      const waiter = { resolve: () => finish(), reject: (error: Error) => finish(error) };
      const timer = setTimeout(
        () =>
          finish(
            new ConflictException(
              "Printer did not return fresh status. Check its screen; error clearance is unconfirmed.",
            ),
          ),
        8000,
      );
      this.statusWaiters.add(waiter);
      this.sendPushallCommand().catch((error) => waiter.reject(error));
    });
  }

  async clearErrors(): Promise<{ cleared: boolean; message: string }> {
    if (this.clearingErrors) throw new ConflictException("An error-clear request is already in progress.");
    this.clearingErrors = true;
    try {
      await this.readErrorStatus();
      if (this.pendingPrintStart || (this.lastState && bambuBusy(this.lastState) && !bambuPaused(this.lastState)))
        throw new ConflictException("Cannot clear errors while a print is starting or running.");
      const error = this.lastState?.print_error;
      if (!Number.isInteger(error))
        throw new ConflictException("Printer did not report its current error code. Nothing was cleared.");
      if (!error) {
        const notices = bambuPrinterAlerts(this.lastState!, this.serial || undefined).filter((a) => a.source === "hms");
        return {
          cleared: notices.length === 0,
          message: notices.length
            ? "No dismissible print error is present. The printer still reports: " +
              notices.map((a) => a.message).join(" ")
            : "Printer reports no active print error. A previous failed job may remain in its history.",
        };
      }
      // Both messages are required by Bambu Studio's error-dialog protocol.
      await this.sendCommand({
        print: {
          command: "clean_print_error",
          sequence_id: this.sequenceIdCounter++,
          subtask_id: this.lastState?.subtask_id || "",
          print_error: error,
        },
      });
      await this.sendCommand({
        system: {
          command: "uiop",
          sequence_id: this.sequenceIdCounter++,
          name: "print_error",
          action: "close",
          source: 1,
          type: "dialog",
          err: (error! >>> 0).toString(16).toUpperCase().padStart(8, "0"),
        },
      });
      await this.readErrorStatus();
      if (this.lastState?.print_error !== 0)
        return {
          cleared: false,
          message:
            "Printer still reports an error: " +
            (bambuPrinterAlerts(this.lastState!, this.serial || undefined)[0]?.message || "Check its screen."),
        };
      const remaining = bambuPrinterAlerts(this.lastState!, this.serial || undefined).filter((a) => a.source === "hms");
      return {
        cleared: true,
        message:
          "Printer confirmed the print error is cleared." +
          (remaining.length
            ? ` ${remaining.length} hardware or maintenance notice(s) remain; check the alert details.`
            : "") +
          (bambuPaused(this.lastState!) ? " The job remains paused; resume it separately when ready." : ""),
      };
    } finally {
      this.clearingErrors = false;
    }
  }

  async resumePrint(): Promise<void> {
    await this.sendCommand({
      print: {
        command: "resume",
        sequence_id: this.sequenceIdCounter++,
      },
    });
  }

  async stopPrint(): Promise<void> {
    await this.sendCommand({
      print: {
        command: "stop",
        sequence_id: this.sequenceIdCounter++,
      },
    });
  }

  async sendGcode(gcode: string): Promise<void> {
    await this.sendCommand({
      print: {
        command: "gcode_line",
        param: gcode,
        sequence_id: this.sequenceIdCounter++,
      },
    });
  }

  resetSocketState(): void {
    this.lastState = null;
    this.clearAmsStatus();
    this.lastMessageReceivedTimestamp = null;
    this.isFirstMessage = true;
    this.updateSocketState(SOCKET_STATE.unopened);
    this.updateApiState(API_STATE.unset);
  }

  private updateSocketState(state: SocketState): void {
    if (state === SOCKET_STATE.closed || state === SOCKET_STATE.error || state === SOCKET_STATE.aborted)
      this.clearAmsStatus();
    this.socketState = state;
    this.emitEventSync(WsMessage.WS_STATE_UPDATED, state);
  }

  private updateApiState(state: ApiState): void {
    this.apiState = state;
    this.emitEventSync(WsMessage.API_STATE_UPDATED, state);
  }

  private async emitEvent(event: string, payload?: any, jobStateReported?: boolean): Promise<void> {
    if (!this.eventsAllowed) {
      return;
    }

    await this.eventEmitter2.emitAsync(bambuEvent(event), {
      event,
      payload,
      printerId: this.printerId,
      printerType: BambuType,
      jobStateReported,
    } as BambuEventDto);
  }

  private emitEventSync(event: string, payload: any): void {
    if (!this.eventsAllowed) {
      return;
    }

    this.eventEmitter2.emit(bambuEvent(event), {
      event,
      payload,
      printerId: this.printerId,
      printerType: BambuType,
    } as BambuEventDto);
  }

  private transformStateToCurrentMessage(state: PrintData): any {
    const isPrinting =
      state.gcode_state === "RUNNING" || state.gcode_state === "PRINTING" || state.mc_print_stage === "printing";
    const isPaused = bambuPaused(state);
    const isPreparing = ["PREPARE", "PREPARING", "SLICING"].includes(state.gcode_state || "");
    // A retained terminal result is not a current printer fault once both fault
    // fields explicitly report clear. Keep raw FAILED intact for job/bed tracking.
    const isFailed = state.gcode_state === "FAILED" && !bambuFailedJobCleared(state);
    const alerts = bambuPrinterAlerts(state, this.serial || undefined);

    // Check if connection is alive
    const isConnected = this.mqttClient?.connected || false;
    const remainingMinutes = state.mc_remaining_time;
    const canEstimate =
      isConnected && isPrinting && !isPaused && !isPreparing && (!state.gcode_state || bambuBusy(state));
    // Keep paused printers connected; relay their actionable errors separately from API failures.
    const hasError = !isConnected || isFailed;
    if (state.print_error && state.print_error !== 0) {
      this.logger.debug(`Bambu print_error=${state.print_error} gcode_state=${state.gcode_state ?? "?"}`);
    }

    const isPausedText = isPaused ? "Paused" : "Printing";

    const onlineText = isPaused ? "Paused" : isPreparing ? "Preparing" : isPrinting ? isPausedText : "Operational";
    return {
      state: {
        text: isConnected ? (isFailed ? "Error" : onlineText) : "Offline",
        error: alerts.map((alert) => alert.message).join(" "),
        flags: {
          operational: isConnected && !isFailed,
          printing: isConnected && isPrinting && !isPaused && !isPreparing,
          paused: isConnected && isPaused,
          ready: isConnected && !isPrinting && !isFailed && !isPaused && !isPreparing,
          starting: isConnected && isPreparing,
          error: hasError,
          cancelling: false,
          pausing: false,
          sdReady: isConnected,
          closedOrError: !isConnected || isFailed,
        },
      },
      temps: [
        {
          time: Date.now(),
          tool0: {
            actual: state.nozzle_temper || 0,
            target: state.nozzle_target_temper || 0,
          },
          bed: {
            actual: state.bed_temper || 0,
            target: state.bed_target_temper || 0,
          },
          chamber: {
            actual: state.chamber_temper || 0,
            target: 0,
          },
        },
      ],
      progress: {
        completion: state.mc_percent || 0,
        printTime: null,
        printTimeLeft:
          canEstimate &&
          typeof remainingMinutes === "number" &&
          Number.isFinite(remainingMinutes) &&
          (remainingMinutes > 0 || (remainingMinutes === 0 && (state.mc_percent ?? 0) > 0))
            ? remainingMinutes * 60
            : null,
      },
      job: {
        file: {
          name: reportedJobFilename(state) || null,
        },
      },
      currentZ: state.layer_num || null,
      offsets: {},
      resends: { count: 0, transmitted: 0, ratio: 0 },
      logs: [],
      messages: alerts.map((alert) => alert.message),
      alerts,
    };
  }

  private handleMessage(topic: string, message: Buffer): void {
    try {
      const payload = JSON.parse(message.toString());

      if (topic.endsWith("/report") && payload.print) {
        // This reply echoes the requested filename, even if the printer rejects
        // the command. It is not telemetry from the currently running job.
        if (payload.print.command === "project_file" && !payload.print.gcode_state) {
          this.checkPrintStart(payload.print);
          return;
        }
        // P1-series reports contain only fields changed since the previous report.
        const ams = payload.print.ams ? mergeBambuAms(this.lastState?.ams, payload.print.ams) : this.lastState?.ams;
        const previous = this.lastState;
        this.lastState = { ...previous, ...payload.print, ...(ams ? { ams } : {}) } as PrintData;
        // A new job's first partial report can arrive before its remaining time.
        if (
          previous?.mc_remaining_time != null &&
          payload.print.mc_remaining_time === undefined &&
          !continuesBambuJob(previous, this.lastState)
        )
          delete this.lastState.mc_remaining_time;
        this.lastMessageReceivedTimestamp = Date.now();
        if (this.settingsReport && payload.print.gcode_state && completeBambuAmsReport(payload.print.ams))
          this.settingsReport(payload.print);
        if (
          payload.print.ams?.ams_exist_bits !== undefined &&
          payload.print.ams?.tray_exist_bits !== undefined &&
          completeBambuAmsReport(ams)
        ) {
          this.lastAmsReportTimestamp = Date.now();
          for (const waiter of this.amsWaiters) waiter.resolve();
        }
        this.checkPrintStart(payload.print);
        if (payload.print.gcode_state) for (const waiter of this.statusWaiters) waiter.resolve();

        if (this.isFirstMessage) {
          this.logger.debug("Initial message received");
          this.isFirstMessage = false;
        }

        // Emit combined payload:
        // - Transformed format for UI (state, temps, progress, job)
        // - Raw print object for PrinterEventsCache job tracking
        const currentMessage = this.transformStateToCurrentMessage(this.lastState);
        const combinedPayload = {
          ...currentMessage,
          print: this.lastState, // Job tracking needs the same accumulated state as the UI.
        };
        this.emitEvent("current", combinedPayload, typeof payload.print.gcode_state === "string").catch((err) => {
          this.logger.error("Failed to emit current event:", err);
        });
      }
    } catch (error) {
      this.logger.error("Failed to parse MQTT message:", error);
    }
  }

  private cleanup(): void {
    clearTimeout(this.connectionTimeout);
    for (const waiter of this.statusWaiters)
      waiter.reject(new ConflictException("Printer disconnected while checking job status. Print was not started."));
    this.finishPrintStart(
      new ConflictException("Printer disconnected before confirming print start. Check the printer before retrying."),
    );
    if (this.mqttClient) {
      this.mqttClient.removeAllListeners();
      this.mqttClient = null;
    }
    this.isConnecting = false;
    this.clearAmsStatus();
    this.lastState = null;
  }

  private clearAmsStatus(): void {
    if (this.lastState) delete this.lastState.ams;
    this.settingsReport?.(null);
    this.lastAmsReportTimestamp = null;
    for (const waiter of this.amsWaiters)
      waiter.reject(
        new ConflictException("Printer disconnected while reading AMS status. Refresh after it reconnects."),
      );
  }
}
