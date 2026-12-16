import { MoonrakerClient } from "@/services/moonraker/moonraker.client";
import type { ILoggerFactory } from "@/handlers/logger-factory";
import EventEmitter2 from "eventemitter2";
import { ConfigService } from "@/services/core/config.service";
import type { ISocketLogin } from "@/shared/dtos/socket-login.dto";
import { LoggerService } from "@/handlers/logger";
import { AppConstants } from "@/server.constants";
import { httpToWsUrl } from "@/utils/url.utils";
import type { OctoPrintEventDto } from "@/services/octoprint/dto/octoprint-event.dto";
import { WsMessage } from "@/services/octoprint/octoprint-websocket.adapter";
import { moonrakerEvent } from "@/services/moonraker/constants/moonraker.constants";
import { SOCKET_STATE, SocketState } from "@/shared/dtos/socket-state.type";
import { API_STATE, ApiState } from "@/shared/dtos/api-state.type";
import type { LoginDto } from "@/services/interfaces/login.dto";
import type { ConnectionIdentifyDto } from "@/services/moonraker/dto/websocket/connection-identify.dto";
import type { JsonRpcEventDto } from "@/services/moonraker/dto/websocket/json-rpc-event.dto";
import { KnownPrinterObject } from "@/services/moonraker/dto/objects/printer-objects-list.dto";
import { NotifyStatusUpdate } from "@/services/moonraker/dto/websocket/message.types";
import {
  DisplayStatusObject,
  ExtruderObject,
  FanObject,
  GcodeMoveObject,
  HeaterBedObject,
  HeatersObject,
  IdleTimeoutObject,
  MotionReportObject,
  PauseResumeObject,
  PrintStatsObject,
  StepperEnableObject,
  SystemStatsObject,
  VirtualSdCardObject,
  WebhooksObject,
} from "@/services/moonraker/dto/objects/printer-object.types";
import { PP } from "@/utils/pretty-print.utils";
import type { MoonrakerErrorDto } from "@/services/moonraker/dto/rest/error.dto";
import type { MoonrakerEventDto } from "@/services/moonraker/constants/moonraker-event.dto";
import type { PrinterObjectsQueryDto } from "@/services/moonraker/dto/objects/printer-objects-query.dto";
import type { ConnectionIdentifyResponseDto } from "@/services/moonraker/dto/websocket/connection-identify-response.dto";
import type { FlagsDto } from "@/services/octoprint/dto/printer/flags.dto";
import { MoonrakerType, type FdmCurrentMessageDto } from "@/services/printer-api.interface";
import { Event as WsEvent } from "ws";
import { NotifyServiceStateChangedParams } from "@/services/moonraker/dto/websocket/notify-service-state-changed.params";
import { WebsocketRpcExtendedAdapter } from "@/shared/websocket-rpc-extended.adapter";
import type { IWebsocketAdapter } from "@/services/websocket-adapter.interface";
import { normalizeUrl } from "@/utils/normalize-url";
import { AxiosError } from "axios";

const STATUS_POLL_INTERVAL_MS = 30_000;
const VERIFIED_STATUS_MAX_AGE_MS = 60_000;

function heaterReading(heater?: Pick<HeaterBedObject["heater_bed"], "temperature" | "target">) {
  if (!heater || !Number.isFinite(heater.temperature) || !Number.isFinite(heater.target)) return undefined;
  return { actual: heater.temperature, target: heater.target };
}

function estimateSecondsLeft(elapsed: number | null, completion: number | null): number | null {
  // Startup macros and file headers can advance file progress during warmup.
  // Wait for a minute of active printing and at least 1% before extrapolating.
  if (
    elapsed == null ||
    !Number.isFinite(elapsed) ||
    elapsed < 60 ||
    completion == null ||
    !Number.isFinite(completion) ||
    completion < 1 ||
    completion > 100
  )
    return null;
  return Math.round(elapsed * ((100 - completion) / completion));
}

export type SubscriptionType = IdleTimeoutObject &
  PauseResumeObject &
  PrintStatsObject &
  HeatersObject &
  HeaterBedObject &
  ExtruderObject &
  DisplayStatusObject &
  WebhooksObject &
  VirtualSdCardObject &
  GcodeMoveObject &
  StepperEnableObject &
  FanObject &
  MotionReportObject &
  SystemStatsObject;

export class MoonrakerWebsocketAdapter extends WebsocketRpcExtendedAdapter implements IWebsocketAdapter {
  readonly printerType = 1;
  socketState: SocketState = SOCKET_STATE.unopened;
  lastMessageReceivedTimestamp: null | number = null;
  stateUpdated = false;
  stateUpdateTimestamp: null | number = null;
  apiStateUpdated = false;
  apiStateUpdateTimestamp: null | number = null;
  apiState: ApiState = API_STATE.unset;
  // Guaranteed to be set and valid by PrinterApiFactory
  login: LoginDto;
  printerId?: number;
  refreshPrinterObjectsInterval?: NodeJS.Timeout;
  printerObjects: PrinterObjectsQueryDto<SubscriptionType | null> = {
    eventtime: null,
    status: null,
  };
  protected logger: LoggerService;
  private socketURL?: URL;
  private statusGeneration = 0;
  private pollInFlight = false;
  private statusRevision = 0;
  private setupInFlight = false;
  private nextSetupAttemptAt = 0;
  private lastVerifiedStatusAt: number | null = null;
  private statusExpiryTimeout?: NodeJS.Timeout;
  private subscriptionGeneration: number | null = null;
  private connectionId?: number;
  private connectionGeneration = 0;
  private identification?: Promise<number>;
  private consecutivePollFailures = 0;

  constructor(
    loggerFactory: ILoggerFactory,
    private readonly moonrakerClient: MoonrakerClient,
    private readonly eventEmitter2: EventEmitter2,
    private readonly configService: ConfigService,
    private readonly serverVersion: string,
  ) {
    super(loggerFactory);

    this.logger = loggerFactory(MoonrakerWebsocketAdapter.name);
  }

  get _debugMode() {
    return this.configService.get(AppConstants.debugSocketStatesKey, AppConstants.defaultDebugSocketStates) === "true";
  }

  private get subscriptionObjects() {
    return {
      pause_resume: [],
      idle_timeout: [],
      print_stats: [],
      heaters: [],
      heater_bed: [],
      extruder: [],
      display_status: [],
      webhooks: [],
      virtual_sdcard: [],
      gcode_move: [],
      stepper_enable: [],
      fan: [],
      motion_report: [],
      system_stats: [],
      // custom: position, homed_axes, max_velocity, etc
      // toolhead: [],
    } as {
      [k in KnownPrinterObject]: [];
    };
  }

  needsReopen() {
    return (
      !this.setupInFlight &&
      Date.now() >= this.nextSetupAttemptAt &&
      !this.socket &&
      [SOCKET_STATE.closed, SOCKET_STATE.error, SOCKET_STATE.aborted].includes(this.socketState as any)
    );
  }

  needsSetup() {
    return !this.setupInFlight && Date.now() >= this.nextSetupAttemptAt && this.socketState === SOCKET_STATE.unopened;
  }

  needsReauth() {
    return false;
  }

  async reauthSession() {}

  registerCredentials(socketLogin: ISocketLogin) {
    const { printerId, loginDto } = socketLogin;
    this.printerId = printerId;
    this.login = loginDto;

    const httpUrlString = normalizeUrl(this.login.printerURL);
    const httpUrl = new URL(httpUrlString);
    const httpUrlPath = httpUrl.pathname;

    const wsUrl = httpToWsUrl(httpUrlString);
    wsUrl.pathname = (httpUrlPath ?? "/") + "websocket";
    this.socketURL = wsUrl;
  }

  open() {
    if (this.socket) {
      throw new Error(`Socket already exists by printerId, ignoring open request`);
    }

    super.open(this.socketURL);
  }

  close() {
    clearInterval(this.refreshPrinterObjectsInterval);
    this.resetConnectionIdentity();
    // A late close callback from this socket must not invalidate its replacement.
    if (this.socket) {
      this.socket.onclose = null;
      this.socket.onerror = null;
      this.socket.onmessage = null;
      this.socket.onopen = null;
    }
    super.close();
    this.setSocketState(SOCKET_STATE.closed);
    void this.invalidateCurrentStatus().catch((error) =>
      this.logger.error(`Could not clear disconnected status: ${error}`),
    );
  }

  async setupSocketSession(): Promise<void> {
    if (this.setupInFlight) return;
    // Service notifications may arrive on a perfectly healthy existing socket.
    // Refresh its subscription without changing its transport state or opening a duplicate.
    if (this.socket) {
      await this.afterOpened({} as WsEvent);
      return;
    }
    this.setupInFlight = true;
    this.nextSetupAttemptAt = Date.now() + STATUS_POLL_INTERVAL_MS;
    try {
      this.resetSocketState();

      // Can 404 or 503
      // const oneshot = await this.client.getAccessOneshotToken(this.login);
      // this.logger.log(`Oneshot ${oneshot.data.result}`);
      // await this.client.getAccessOneshotToken(this.login);

      await this.moonrakerClient.getApiVersion(this.login).catch((e: AxiosError) => {
        this.setSocketState("aborted");
        this.logger.error(`Printer (${this.printerId}) network or transport error, marking it as unreachable; ${e}`);
        this.setApiState("noResponse");
        void this.invalidateCurrentStatus();

        throw e;
      });
      this.setApiState(API_STATE.responding);

      await this.updateCurrentStateSafely();

      if (this.refreshPrinterObjectsInterval) {
        clearInterval(this.refreshPrinterObjectsInterval);
      }
      this.refreshPrinterObjectsInterval = setInterval(async () => {
        await this.updateCurrentStateSafely();
      }, STATUS_POLL_INTERVAL_MS);
    } finally {
      this.setupInFlight = false;
    }
  }

  emitEventSync(event: string, payload: any) {
    if (!this.eventEmittingAllowed) {
      return;
    }

    this.eventEmitter2.emit(moonrakerEvent(event), {
      event,
      payload,
      printerId: this.printerId,
    } as OctoPrintEventDto);
  }

  resetSocketState() {
    clearTimeout(this.statusExpiryTimeout);
    this.statusExpiryTimeout = undefined;
    this.lastVerifiedStatusAt = null;
    this.resetConnectionIdentity();
    this.statusGeneration++;
    this.statusRevision++;
    this.printerObjects = { eventtime: null, status: null };
    this.lastMessageReceivedTimestamp = null;
    this.setSocketState("unopened");
    this.setApiState("unset");
  }

  isClosedOrAborted() {
    return this.socketState === SOCKET_STATE.closed || this.socketState === SOCKET_STATE.aborted;
  }

  protected async afterOpened(_: WsEvent): Promise<void> {
    const generation = this.statusGeneration;
    if (this.subscriptionGeneration === generation) return;
    this.subscriptionGeneration = generation;
    const revision = this.statusRevision;
    if (this.socketState !== SOCKET_STATE.authenticated) this.setSocketState(SOCKET_STATE.opened);

    try {
      // Moonraker allows identification once per websocket. Revalidation on an
      // already identified connection must reuse its ID rather than identify again.
      const connectionId = await this.identifyConnection();
      if (generation !== this.statusGeneration) return;

      const query: Partial<Record<KnownPrinterObject, []>> = this.subscriptionObjects;

      const result = await this.moonrakerClient.postSubscribePrinterObjects<PrinterObjectsQueryDto<SubscriptionType>>(
        this.login,
        connectionId,
        query,
      );
      if (generation !== this.statusGeneration) return;
      this.validateStatusSnapshot(result.data.result);
      this.setSocketState(SOCKET_STATE.authenticated);
      if (
        revision !== this.statusRevision &&
        result.data.result.eventtime != null &&
        this.printerObjects.eventtime != null &&
        result.data.result.eventtime < this.printerObjects.eventtime
      )
        return;
      this.printerObjects = result.data.result;
      this.statusRevision++;
      this.recordVerifiedStatus();
      await this.emitCurrentEvent(this.printerObjects as PrinterObjectsQueryDto<SubscriptionType>);
    } catch (e) {
      if (generation !== this.statusGeneration) return;
      const ae = e as MoonrakerErrorDto;
      if (ae?.isAxiosError) {
        if (ae.response?.status === 503) {
          // shutdown, we should probably mark this host as problematic
          this.logger.warn(`Klipper host issue ${PP(ae.response.data?.error?.message)}`);
        } else if (ae.response?.status === 404) {
          this.logger.error("Error while afterOpened (404) - usually this means Moonraker is still starting");
        }
      }
      this.logger.warn(
        `Printer (${this.printerId}) Moonraker subscription failed (${this.communicationErrorCode(e)}); reconnecting`,
      );
      // An identification/subscription failure must not leave an opened but
      // permanently unsubscribed socket that the reconnect task cannot repair.
      this.nextSetupAttemptAt = Date.now() + STATUS_POLL_INTERVAL_MS;
      this.close();
    } finally {
      if (this.subscriptionGeneration === generation) this.subscriptionGeneration = null;
    }
  }

  private resetConnectionIdentity() {
    this.connectionGeneration++;
    this.connectionId = undefined;
    this.identification = undefined;
  }

  private identifyConnection(): Promise<number> {
    if (this.connectionId !== undefined) return Promise.resolve(this.connectionId);
    if (!this.identification) {
      const connectionGeneration = this.connectionGeneration;
      this.identification = this.sendRequest<ConnectionIdentifyResponseDto, ConnectionIdentifyDto>({
        jsonrpc: "2.0",
        method: "server.connection.identify",
        params: {
          client_name: "FDM Monster",
          version: this.serverVersion,
          type: "other",
          url: AppConstants.githubUrl,
        },
        id: 1,
      }).then((response) => {
        if (connectionGeneration !== this.connectionGeneration) throw new Error("Moonraker connection was replaced");
        if (!Number.isFinite(response.result?.connection_id))
          throw new Error("Moonraker did not provide a valid connection ID");
        this.connectionId = response.result.connection_id;
        return this.connectionId;
      });
    }
    return this.identification;
  }

  protected async onEventMessage(event: JsonRpcEventDto): Promise<void> {
    this.lastMessageReceivedTimestamp = Date.now();

    if (this.socketState !== SOCKET_STATE.authenticated) {
      this.setSocketState("authenticated");
    }

    const eventName = event.method;
    if (this._debugMode) {
      this.logger.log(`RX Msg ${eventName} ${JSON.stringify(event.params)?.substring(0, 80)}...`);
    }

    // Emit the message to the event bus
    const payload = event.params?.length ? event.params[0] : undefined;

    if (eventName === "notify_service_state_changed") {
      if (
        !Array.isArray(event.params) ||
        !event.params[0] ||
        typeof event.params[0] !== "object" ||
        Array.isArray(event.params[0])
      ) {
        // We dont understand the service changed...
        this.logger.error("Received 'notify_service_state_changed' but service indicators params were undefined");
        return;
      }
      const serviceChanged = event.params[0] as NotifyServiceStateChangedParams;
      const klipperStates: (string | undefined)[] = [
        serviceChanged.klipper?.active_state,
        serviceChanged.klipper_mcu?.active_state,
      ];
      if (klipperStates.some((state) => state === "failed" || state === "inactive")) {
        await this.invalidateCurrentStatus();
      } else if (klipperStates.some((state) => state === "active") && this.isOpened) {
        await this.afterOpened({} as WsEvent);
      }
      return;
    }
    if (eventName === "notify_klippy_ready") {
      this.logger.log("Received notify_klippy_ready, reloading Moonraker printer objects");
      if (this.isOpened) await this.afterOpened({} as WsEvent);
      return;
    }
    if (eventName === "notify_klippy_disconnected") {
      this.logger.warn(`Printer (${this.printerId}) reports Klipper disconnected`);
      return await this.invalidateCurrentStatus();
    }
    if (eventName === "notify_klippy_shutdown") {
      this.logger.warn(`Printer (${this.printerId}) reports Klipper shutdown`);
      return await this.invalidateCurrentStatus();
    }

    if (eventName === "notify_status_update") {
      if (
        !Array.isArray(event.params) ||
        !event.params[0] ||
        typeof event.params[0] !== "object" ||
        Array.isArray(event.params[0]) ||
        typeof event.params[1] !== "number" ||
        !Number.isFinite(event.params[1])
      ) {
        // We dont understand the service changed...
        this.logger.error("Received 'notify_status_update' but service indicators params were undefined");
        return;
      }

      const [data, eventtime] = (event as NotifyStatusUpdate<SubscriptionType>).params!;
      if (this.printerObjects.eventtime !== null && eventtime < this.printerObjects.eventtime) return;

      const status = this.printerObjects.status;
      if (!status) {
        return;
      }

      let updated = false;
      const updatedStatus = { ...status };
      for (const subState of Object.keys(data) as (keyof SubscriptionType)[]) {
        if (!Object.hasOwn(status, subState)) {
          this.logger.warn(`Substate ${subState} unknown`);
          continue;
        }

        const fields = data[subState];
        if (!fields || typeof fields !== "object" || Array.isArray(fields) || !Object.keys(fields).length) continue;

        // Notifications contain changed fields within each object, not full objects.
        Object.assign(updatedStatus, { [subState]: { ...status[subState], ...data[subState] } });
        updated = true;
      }

      if (updated) {
        this.statusRevision++;
        this.printerObjects.status = updatedStatus;
        this.printerObjects.eventtime = eventtime;
        this.recordVerifiedStatus();
        await this.emitCurrentEvent(this.printerObjects);
      }
      return;
    }

    await this.emitEvent(eventName, payload);
  }

  protected async afterClosed(event: any) {
    if (event?.target && this.socket && event.target !== this.socket) return;
    this.setSocketState("closed");
    this.resetConnectionIdentity();
    delete this.socket;
    await this.invalidateCurrentStatus();
    await this.emitEvent(WsMessage.WS_CLOSED, "connection closed");
  }

  protected async onError(error: any) {
    if (error?.target && this.socket && error.target !== this.socket) return;
    this.setSocketState("error");
    this.resetConnectionIdentity();
    await this.invalidateCurrentStatus();
    await this.emitEvent(WsMessage.WS_ERROR, error?.length ? error : "connection error");
  }

  private async updateCurrentStateSafely() {
    if (this.pollInFlight) return;
    this.pollInFlight = true;
    const generation = this.statusGeneration;
    const revision = this.statusRevision;
    const startedAt = Date.now();
    try {
      let next: PrinterObjectsQueryDto<SubscriptionType>;
      try {
        const query: Partial<Record<KnownPrinterObject, []>> = this.subscriptionObjects;
        const objects = await this.moonrakerClient.getPrinterObjectsQuery<PrinterObjectsQueryDto<SubscriptionType>>(
          this.login,
          query,
        );
        if (generation !== this.statusGeneration) return;
        next = objects.data.result;
        this.validateStatusSnapshot(next);
      } catch (error) {
        if (generation !== this.statusGeneration) return;
        this.consecutivePollFailures++;
        const status = (error as MoonrakerErrorDto)?.response?.status;
        const definitiveFailure = status === 401 || status === 403 || status === 503;
        const retainVerifiedStatus = !definitiveFailure && this.hasFreshVerifiedStatus();
        const age = this.lastVerifiedStatusAt === null ? "none" : `${Date.now() - this.lastVerifiedStatusAt}ms`;
        const detail = `Printer (${this.printerId}) Moonraker status poll failed: ${this.communicationErrorCode(error)}, duration=${Date.now() - startedAt}ms, consecutive=${this.consecutivePollFailures}, lastVerified=${age}`;
        if (retainVerifiedStatus) {
          this.logger.warn(`${detail}; retaining verified live status`);
        } else {
          this.logger.error(`${detail}; clearing unverified status`);
          await this.invalidateCurrentStatus(definitiveFailure);
        }
        return;
      }
      // A response captured before a newer websocket delta must not rewind it.
      if (
        revision !== this.statusRevision &&
        next.eventtime != null &&
        this.printerObjects.eventtime != null &&
        next.eventtime < this.printerObjects.eventtime
      )
        return;
      this.printerObjects = next;
      this.statusRevision++;
      this.consecutivePollFailures = 0;
      this.lastMessageReceivedTimestamp = Date.now();
      this.recordVerifiedStatus();
      return await this.emitCurrentEvent(this.printerObjects as PrinterObjectsQueryDto<SubscriptionType>);
    } finally {
      this.pollInFlight = false;
    }
  }

  private validateStatusSnapshot(snapshot: PrinterObjectsQueryDto<SubscriptionType>) {
    if (
      typeof snapshot?.eventtime !== "number" ||
      !Number.isFinite(snapshot.eventtime) ||
      !snapshot?.status?.webhooks ||
      typeof snapshot.status.webhooks.state !== "string" ||
      !snapshot.status.print_stats ||
      typeof snapshot.status.print_stats.state !== "string"
    ) {
      throw new Error("Incomplete Moonraker status snapshot");
    }
  }

  private hasFreshVerifiedStatus() {
    return (
      this.printerObjects.status !== null &&
      this.lastVerifiedStatusAt !== null &&
      Date.now() - this.lastVerifiedStatusAt < VERIFIED_STATUS_MAX_AGE_MS
    );
  }

  private recordVerifiedStatus() {
    this.lastVerifiedStatusAt = Date.now();
    this.setApiState(API_STATE.responding);
    if (!this.statusExpiryTimeout) this.scheduleStatusExpiry();
  }

  private scheduleStatusExpiry() {
    if (this.lastVerifiedStatusAt === null) return;
    const remaining = Math.max(1, VERIFIED_STATUS_MAX_AGE_MS - (Date.now() - this.lastVerifiedStatusAt));
    this.statusExpiryTimeout = setTimeout(() => {
      this.statusExpiryTimeout = undefined;
      if (this.hasFreshVerifiedStatus()) {
        this.scheduleStatusExpiry();
      } else {
        this.logger.warn(
          `Printer (${this.printerId}) has no verified Moonraker status for 60 seconds; clearing stale job data`,
        );
        // Expiry is not a new connection: an in-flight current snapshot may still
        // recover status. A real disconnect invalidates those requests separately.
        void this.invalidateCurrentStatus(false);
      }
    }, remaining);
    this.statusExpiryTimeout.unref?.();
  }

  private communicationErrorCode(error: unknown) {
    const detail = error as { code?: string; response?: { status?: number } };
    if (detail?.response?.status) return `HTTP ${detail.response.status}`;
    return detail?.code || (error instanceof Error ? error.message : "unknown transport error");
  }

  private async invalidateCurrentStatus(invalidatePendingRequests = true) {
    clearTimeout(this.statusExpiryTimeout);
    this.statusExpiryTimeout = undefined;
    this.lastVerifiedStatusAt = null;
    if (invalidatePendingRequests) this.statusGeneration++;
    this.statusRevision++;
    this.printerObjects = { eventtime: null, status: null };
    this.lastMessageReceivedTimestamp = null;
    this.setApiState(API_STATE.noResponse);
    await this.emitCurrentEvent(this.printerObjects);
  }

  private async emitCurrentEvent(printerObject: PrinterObjectsQueryDto<SubscriptionType | null>) {
    const generation = this.statusGeneration;
    const revision = this.statusRevision;
    const originalKlipperObjects = printerObject.status;

    // When klipper not connected expect lots of 503
    // operational => no gcode or file being processed, but properly connected (klipper connected?)
    // notify_klippy_ready,  notify_klippy_shutdown, notify_klippy_disconnected, notify_service_state_changed
    // stop klipper: notify_klippy_disconnected: notify_service_state_changed

    // Better to move this to socket and determine operational, error message there
    // https://github.com/Arksine/moonraker/blob/ba9428558adc70ed8cb3cdcea1723358ead23741/moonraker/components/octoprint_compat.py#L303
    const flags = {
      operational: false,
      printing: false,
      cancelling: false,
      pausing: false,
      paused: false,
      resuming: false,
      finishing: false,
      closedOrError: false,
      error: false,
      ready: false,
      sdReady: false,
    } as FlagsDto;
    let filename = "";
    let printTime = null;

    let stateText = "Unset";
    let error = "";
    let completion: number | null = null;
    if (originalKlipperObjects == null) {
      stateText = "Offline / status unavailable";
      error = "No verified live printer status. Previous job data has been cleared.";
      flags.closedOrError = true;
    }

    if (originalKlipperObjects != null) {
      stateText = originalKlipperObjects.display_status?.message;
      if (originalKlipperObjects.print_stats?.state?.length) {
        const systemState = originalKlipperObjects.webhooks;
        const printState = originalKlipperObjects.print_stats.state;

        const idleState = originalKlipperObjects.idle_timeout?.state;
        filename = originalKlipperObjects.print_stats.filename;
        printTime = originalKlipperObjects.print_stats.print_duration;

        flags.operational = systemState.state === "ready";

        if (flags.operational) {
          flags.printing = printState === "printing";
          flags.paused = printState === "paused";
          flags.ready = printState === "standby" && idleState !== "Printing";
          flags.sdReady = true;
        } else {
          flags.error = true;
          stateText = "Klipper reports: " + (systemState.state ?? "unknown")?.toUpperCase();
        }
      }

      completion =
        (originalKlipperObjects.display_status?.progress ?? originalKlipperObjects.virtual_sdcard?.progress ?? 0) *
        100.0;
    }

    const tool0 = heaterReading(originalKlipperObjects?.extruder);
    const bed = heaterReading(originalKlipperObjects?.heater_bed);
    const currentMessage: FdmCurrentMessageDto = {
      temps: flags.operational && (tool0 || bed) ? [{ time: Date.now(), tool0, bed }] : [],
      progress: {
        printTime,
        printTimeLeft: flags.printing ? estimateSecondsLeft(printTime, completion) : null,
        completion,
      },
      state: {
        text: stateText,
        error,
        flags,
      },
      job: {
        file: {
          name: filename,
          path: filename,
        },
      },
    };

    // Publication failures are application errors, not evidence that the printer
    // went offline. One listener must not prevent the current event from reaching
    // the grid, and a slow older publication must not rewind a newer update.
    try {
      await this.emitEvent("notify_status_update", originalKlipperObjects);
    } catch (error) {
      this.logger.error(
        `Printer (${this.printerId}) status notification listener failed: ${this.communicationErrorCode(error)}`,
      );
    }
    if (generation !== this.statusGeneration || revision !== this.statusRevision) return;
    try {
      await this.emitEvent("current", currentMessage);
    } catch (error) {
      this.logger.error(
        `Printer (${this.printerId}) current status listener failed: ${this.communicationErrorCode(error)}`,
      );
    }
  }

  private async emitEvent(event: string, payload?: any) {
    if (!this.eventEmittingAllowed) {
      return;
    }

    await this.eventEmitter2.emitAsync(moonrakerEvent(event), {
      event,
      payload,
      printerId: this.printerId,
      printerType: MoonrakerType,
    } as MoonrakerEventDto);
  }

  private setSocketState(state: SocketState) {
    this.socketState = state;
    this.stateUpdated = true;
    this.stateUpdateTimestamp = Date.now();
    if (this._debugMode) {
      this.logger.log(`${this.printerId} Socket state updated to: ` + state);
    }
    this.emitEventSync(WsMessage.WS_STATE_UPDATED, state);
  }

  private setApiState(state: ApiState) {
    if (state === API_STATE.globalKey) {
      throw new Error("GlobalKey is an invalid WS state for Moonraker");
    }
    if (this.apiState === state) return;
    this.apiState = state;
    this.apiStateUpdated = true;
    this.apiStateUpdateTimestamp = Date.now();
    if (this._debugMode) {
      this.logger.log(`${this.printerId} API state updated to: ` + state);
    }
    this.emitEventSync(WsMessage.API_STATE_UPDATED, state);
  }
}
