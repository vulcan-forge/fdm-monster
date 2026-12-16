import { FlowqTransitionNotifier, SOVOL_NAMES, discordDestination, printingJob } from "./flowq-transition-notifier";
import type { PrinterEventsCache } from "@/state/printer-events.cache";
type Transition = { printerId: number; feederId: string; printerURL: string };
import { isAbsolute } from "node:path";
import type { ILoggerFactory } from "@/handlers/logger-factory";
import type { LoggerService } from "@/handlers/logger";
import { ConfigService } from "@/services/core/config.service";
import { MoonrakerClient } from "@/services/moonraker/moonraker.client";
import type { PrinterObjectsQueryDto } from "@/services/moonraker/dto/objects/printer-objects-query.dto";
import { PrinterApiFactory } from "@/services/printer-api.factory";
import { MoonrakerType } from "@/services/printer-api.interface";
import { PrinterCache } from "@/state/printer.cache";
import { FlowqConnectionError, FlowqDashboardClient, type FlowqDevice } from "./flowq-dashboard.client";
import {
  flowqFeederConfigSchema,
  normalizePrinterURL,
  readFlowqJson,
  type FlowqFeederConfig,
  type FlowqFeederMapping,
} from "./flowq-config";

const NORMAL_STATES = new Set(["loaded", "sleep", "active"]);
const CARD_PRINTER_NAMES = new Map([
  [8, "S1"],
  [6, "S2"],
  [7, "S3"],
  [10, "S4"],
  [23, "S5"],
  [24, "S6"],
]);
type Health = "healthy" | "fault" | "unknown" | "offline" | "missing" | "identity_mismatch" | "stale";
type Action =
  | "monitoring"
  | "no_fault"
  | "would_pause"
  | "not_printing"
  | "pause_pending"
  | "paused"
  | "blocked"
  | "pause_failed";
export interface FlowqFeederStatus {
  feederId: string;
  printerId: number;
  name?: string;
  online?: boolean;
  firmwareVersion?: string;
  printerEnabled?: boolean;
  protectionEligible: boolean;
  stateA?: string | null;
  stateB?: string | null;
  receivedAt?: number;
  health: Health;
  faults: string[];
  action: Action;
  message: string;
  lastPauseAt?: number;
}
export interface FlowqPrinterStatus {
  configured: boolean;
  enabled: boolean;
  stale: boolean;
  lastSuccessAt: string | null;
  pollingIntervalMs: number;
  feeders: {
    printerId: number;
    online: boolean;
    stateA: string | null;
    stateB: string | null;
    receivedAt: string | null;
    health: "healthy" | "fault" | "unknown" | "offline" | "stale";
  }[];
}
interface Incident {
  attempts: number;
  nextAttemptAt: number;
  lastPauseAt?: number;
  confirmedPaused?: boolean;
  filename?: string;
  duration?: number;
}
interface PrinterObjects {
  print_stats?: { state?: string; filename?: string; total_duration?: number };
  pause_resume?: { is_paused?: boolean };
  webhooks?: { state?: string };
}

/** Cloud feeder status is observed separately from the printer's own state. Never resumes a print. */
export class FlowqFeederService {
  private readonly logger: LoggerService;
  private client?: FlowqDashboardClient;
  private sessionFile?: string;
  private ticking = false;
  private pendingTick?: Promise<void>;
  private signingIn = false;
  private authenticated = false;
  private nextPollAt = 0;
  private failedPolls = 0;
  private lastPollAt?: number;
  private lastSuccessAt?: number;
  private configured = false;
  private enabled = false;
  private dryRun = true;
  private faultRulesConfigured = false;
  private faultStates: string[] = [];
  private pollIntervalMs = 2000;
  private error?: string;
  private statuses: FlowqFeederStatus[] = [];
  private cardMappings = new Map<string, { printerId: number; expectedPrinterURL: string; expectedMac: string }>();
  private incidents = new Map<string, Incident>();
  private lastMessages = new Map<string, string>();

  private readonly transitionNotifier = new FlowqTransitionNotifier();

  constructor(
    loggerFactory: ILoggerFactory,
    private readonly configService: ConfigService,
    private readonly printerCache: PrinterCache,
    private readonly moonrakerClient: MoonrakerClient,
    private readonly printerApiFactory: PrinterApiFactory,
    private readonly printerEventsCache: PrinterEventsCache,
  ) {
    this.logger = loggerFactory(FlowqFeederService.name);
  }

  status() {
    const stale =
      !!this.error || !this.lastSuccessAt || Date.now() - this.lastSuccessAt > Math.max(15000, 3 * this.pollIntervalMs);
    return {
      configured: this.configured,
      enabled: this.enabled,
      dryRun: this.dryRun,
      authentication: { authenticated: this.authenticated, signingIn: this.signingIn },
      faultRulesConfigured: this.faultRulesConfigured,
      automaticPauseReady:
        this.enabled &&
        !this.dryRun &&
        this.faultRulesConfigured &&
        !stale &&
        !this.signingIn &&
        this.statuses.some((status) => status.protectionEligible),
      configuredFaultStates: [...this.faultStates],
      coverage: "Explicit configured states only; firmware fault coverage has not been verified.",
      pollingIntervalMs: this.pollIntervalMs,
      lastPollAt: this.lastPollAt ?? null,
      lastSuccessAt: this.lastSuccessAt ?? null,
      stale,
      error: this.error ?? null,
      transitionNotifications: this.transitionNotifier.status(),
      feeders: this.statuses.map((status) => ({
        ...status,
        faults: [...status.faults],
        ...(stale
          ? {
              health: "stale" as const,
              action: "blocked" as const,
              protectionEligible: false,
              message: "No recent successful FlowQ status response.",
            }
          : {}),
      })),
    };
  }

  /** Public card projection uses cached cloud reports only; it never polls or controls hardware. */
  printerStatus(): FlowqPrinterStatus {
    const cached = this.status();
    const now = Date.now();
    const pollingIntervalMs =
      Number.isInteger(cached.pollingIntervalMs) &&
      cached.pollingIntervalMs >= 2000 &&
      cached.pollingIntervalMs <= 60000
        ? cached.pollingIntervalMs
        : 2000;
    const maxAge = Math.max(15000, 3 * pollingIntervalMs);
    const timestamp = (value: unknown): number | null =>
      typeof value === "number" && Number.isFinite(value) && value > 0 && value <= now + 5000 ? value : null;
    const lastSuccess = timestamp(cached.lastSuccessAt);
    const stale =
      !cached.configured || !cached.enabled || cached.stale || lastSuccess === null || now - lastSuccess > maxAge;
    const state = (value: string | null | undefined): string | null => {
      if (value === null || value === undefined) return null;
      const normalized = value.trim().toLowerCase();
      return /^[a-z][a-z0-9_ -]{0,63}$/.test(normalized) &&
        !/password|passphrase|secret|token|bearer|credential|api[_ -]?key|^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(
          normalized,
        )
        ? normalized
        : "unknown";
    };
    const feeders: FlowqPrinterStatus["feeders"] = [];
    if (cached.configured)
      for (const feeder of cached.feeders) {
        const mapping = this.cardMappings.get(feeder.feederId);
        if (!mapping || !CARD_PRINTER_NAMES.has(mapping.printerId) || feeder.printerId !== mapping.printerId) continue;
        try {
          const printer = this.printerCache.getCachedPrinterOrThrow(mapping.printerId);
          if (
            printer.id !== mapping.printerId ||
            printer.name?.trim().toUpperCase() !== CARD_PRINTER_NAMES.get(mapping.printerId) ||
            printer.printerType !== MoonrakerType ||
            normalizePrinterURL(printer.printerURL) !== normalizePrinterURL(mapping.expectedPrinterURL)
          )
            continue;
          const received = timestamp(feeder.receivedAt);
          const reportStale = stale || received === null || now - received > maxAge;
          const health = reportStale
            ? "stale"
            : feeder.online !== true
              ? "offline"
              : !printer.enabled
                ? "unknown"
                : ["healthy", "fault", "unknown"].includes(feeder.health)
                  ? (feeder.health as "healthy" | "fault" | "unknown")
                  : "unknown";
          feeders.push({
            printerId: mapping.printerId,
            online: feeder.online === true,
            stateA: state(feeder.stateA),
            stateB: state(feeder.stateB),
            receivedAt: received === null ? null : new Date(received).toISOString(),
            health,
          });
        } catch {
          /* An unverified mapping is not published to a printer card. */
        }
      }
    return {
      configured: cached.configured,
      enabled: cached.enabled,
      stale,
      pollingIntervalMs,
      lastSuccessAt: lastSuccess === null ? null : new Date(lastSuccess).toISOString(),
      feeders,
    };
  }

  private cacheCardMappings(config: FlowqFeederConfig, devices: FlowqDevice[]): void {
    const mappings = new Map<string, { printerId: number; expectedPrinterURL: string; expectedMac: string }>();
    for (const mapping of config.mappings) {
      const device = devices.find((candidate) => candidate.id === mapping.feederId);
      if (
        CARD_PRINTER_NAMES.has(mapping.printerId) &&
        mapping.mac &&
        device?.mac_address?.toLowerCase() === mapping.mac.toLowerCase()
      )
        mappings.set(mapping.feederId, {
          printerId: mapping.printerId,
          expectedPrinterURL: mapping.expectedPrinterURL,
          expectedMac: mapping.mac.toLowerCase(),
        });
    }
    this.cardMappings = mappings;
  }

  private invalidateCardMappings(config: FlowqFeederConfig): void {
    for (const [id, verified] of this.cardMappings) {
      const mapping = config.mappings.find((candidate) => candidate.feederId === id);
      if (
        !mapping ||
        mapping.printerId !== verified.printerId ||
        mapping.mac?.toLowerCase() !== verified.expectedMac ||
        normalizePrinterURL(mapping.expectedPrinterURL) !== normalizePrinterURL(verified.expectedPrinterURL)
      )
        this.cardMappings.delete(id);
    }
  }

  async tick(): Promise<void> {
    if (this.ticking || this.signingIn || Date.now() < this.nextPollAt) return;
    this.ticking = true;
    const pending = this.poll();
    this.pendingTick = pending;
    try {
      await pending;
    } finally {
      this.ticking = false;
      this.pendingTick = undefined;
    }
  }

  /** Sign-in changes only the session; monitoring, printer enablement and pause rules stay unchanged. */
  async login(email: string, password: string): Promise<void> {
    if (this.signingIn) throw new FlowqConnectionError("busy");
    this.signingIn = true;
    try {
      // Complete any old poll, including a pause already in flight, before replacing its session.
      await this.pendingTick;
      let config: FlowqFeederConfig | undefined;
      try {
        config = await this.readConfig();
      } catch {
        throw new FlowqConnectionError("configuration");
      }
      if (!config || config.mappings.some((mapping) => !mapping.mac)) throw new FlowqConnectionError("configuration");
      const candidate = new FlowqDashboardClient(config.sessionFile);
      const devices = await candidate.loginAndVerifyDevices(email, password, async (candidates) => {
        for (const mapping of config!.mappings) {
          const device = candidates.find((item) => item.id === mapping.feederId);
          if (!device || device.mac_address?.toLowerCase() !== mapping.mac!.toLowerCase()) {
            throw new FlowqConnectionError("identity_mismatch");
          }
        }
        try {
          if (JSON.stringify(await this.readConfig()) !== JSON.stringify(config))
            throw new Error("Configuration changed.");
        } catch {
          throw new FlowqConnectionError("configuration");
        }
      });
      this.client = candidate;
      this.sessionFile = config.sessionFile;
      this.authenticated = true;
      this.configured = true;
      this.enabled = config.enabled;
      this.dryRun = config.dryRun;
      this.pollIntervalMs = config.pollIntervalMs;
      this.faultRulesConfigured = config.faultStates.length > 0;
      this.faultStates = [...config.faultStates];
      this.nextPollAt = 0;
      this.failedPolls = 0;
      this.error = undefined;
      this.lastSuccessAt = Date.now();
      this.statuses = config.mappings.map((mapping) => {
        const status = this.classify(
          mapping,
          devices.find((device) => device.id === mapping.feederId),
          config!.faultStates,
          this.lastSuccessAt!,
        );
        this.checkPrinterAvailability(mapping, status);
        return status;
      });
      this.cacheCardMappings(config, devices);
    } catch (error) {
      // Never pass upstream Axios errors (which carry passwords and bearer tokens) to request logging.
      throw error instanceof FlowqConnectionError ? error : new FlowqConnectionError("connection");
    } finally {
      this.signingIn = false;
    }
  }

  private async poll(): Promise<void> {
    try {
      let config: FlowqFeederConfig | undefined;
      try {
        config = await this.readConfig();
      } catch {
        this.configured = false;
        this.enabled = false;
        await this.transitionNotifier.invalidate();
        this.fail("FlowQ feeder configuration is invalid or unreadable.");
        return;
      }
      this.configured = !!config;
      if (!config) {
        this.enabled = false;
        this.statuses = [];
        this.cardMappings.clear();
        this.error = undefined;
        this.authenticated = false;
        await this.transitionNotifier.configure(undefined);
        return;
      }
      await this.transitionNotifier.configure(
        config.enabled && !config.dryRun ? config.transitionNotifications : undefined,
      );
      this.invalidateCardMappings(config);
      this.enabled = config.enabled;
      this.dryRun = config.dryRun;
      this.pollIntervalMs = config.pollIntervalMs;
      this.faultRulesConfigured = config.faultStates.length > 0;
      this.faultStates = [...config.faultStates];
      this.nextPollAt = Date.now() + this.pollIntervalMs;
      if (!config.enabled) {
        this.statuses = config.mappings.map((mapping) => {
          const status = this.emptyStatus(mapping, "unknown", "FlowQ feeder monitoring is disabled.");
          this.checkPrinterAvailability(mapping, status);
          return status;
        });
        this.error = undefined;
        return;
      }
      if (!this.client || this.sessionFile !== config.sessionFile) {
        this.client = new FlowqDashboardClient(config.sessionFile);
        this.sessionFile = config.sessionFile;
      }
      this.lastPollAt = Date.now();
      let devices: FlowqDevice[];
      try {
        devices = await this.client.devices();
      } catch (error) {
        await this.transitionNotifier.invalidate();
        this.failedPolls++;
        const code = error instanceof FlowqConnectionError ? error.code : "connection";
        if (code === "authentication" || code === "session_file") this.authenticated = false;
        const backoff =
          code === "authentication" || code === "session_file"
            ? 60000
            : Math.min(60000, this.pollIntervalMs * 2 ** Math.min(this.failedPolls, 5));
        this.nextPollAt =
          Date.now() + Math.max(backoff, error instanceof FlowqConnectionError ? (error.retryAfterMs ?? 0) : 0);
        this.fail(error instanceof FlowqConnectionError ? error.message : "FlowQ status could not be read.");
        this.statuses = config.mappings.map((mapping) => {
          const previous = this.statuses.find((status) => status.feederId === mapping.feederId);
          return {
            ...(previous ?? this.emptyStatus(mapping, "stale", this.error!)),
            health: "stale",
            action: "blocked",
            message: this.error!,
          };
        });
        return;
      }
      const receivedAt = Date.now();
      this.authenticated = true;
      this.lastSuccessAt = receivedAt;
      this.failedPolls = 0;
      this.error = undefined;
      const statuses: FlowqFeederStatus[] = [];
      for (const mapping of config.mappings) {
        const device = devices.find((item) => item.id === mapping.feederId);
        const status = this.classify(mapping, device, config.faultStates, receivedAt);
        const printerAvailable = this.checkPrinterAvailability(mapping, status);
        await this.observeNotification(config, mapping, status, printerAvailable);
        if (status.health !== "fault") {
          if (status.health === "healthy") this.incidents.delete(mapping.feederId);
        } else if (printerAvailable) {
          await this.handleFault(config, mapping, status);
        }
        this.logTransition(status);
        statuses.push(status);
      }
      this.statuses = statuses;
      this.cacheCardMappings(config, devices);
      this.transitionNotifier
        .flush({
          verify: (event: Transition) => this.verifyNotification(config, event),
          destination: (event: Transition) => this.notificationDestination(config, event),
        })
        .catch(() => this.logger.warn("Infinity Flow Discord delivery could not be verified."));
    } catch {
      await this.transitionNotifier.invalidate();
      this.fail("FlowQ feeder monitoring failed; printer control was not confirmed.");
    }
  }

  private notificationPrinter(mapping: FlowqFeederMapping, requireEnabled = true) {
    const printer = this.printerCache.getCachedPrinterOrThrow(mapping.printerId);
    if (
      (requireEnabled && !printer.enabled) ||
      printer.printerType !== 1 ||
      normalizePrinterURL(printer.printerURL) !== normalizePrinterURL(mapping.expectedPrinterURL) ||
      !mapping.mac ||
      !SOVOL_NAMES.has(mapping.printerId) ||
      printer.name?.trim() !== SOVOL_NAMES.get(mapping.printerId)
    )
      throw new Error("Sovol identity could not be verified.");
  }
  async observeNotification(
    config: FlowqFeederConfig,
    mapping: FlowqFeederMapping,
    status: FlowqFeederStatus,
    available: boolean,
  ) {
    if (!config.transitionNotifications?.enabled || config.dryRun) return;
    let job = null,
      verified = false;
    try {
      this.notificationPrinter(mapping);
      const event = (await this.printerEventsCache?.getPrinterSocketEvents(mapping.printerId))?.notify_status_update;
      if (
        event &&
        Number.isFinite(event.receivedAt) &&
        Date.now() - event.receivedAt <= 1e4 &&
        event.receivedAt <= Date.now() + 1e3
      )
        job = printingJob(event.payload);
      verified =
        available &&
        status.online === true &&
        !["missing", "identity_mismatch", "offline", "stale"].includes(status.health);
    } catch {}
    await this.transitionNotifier.observe({
      feederId: mapping.feederId,
      printerId: mapping.printerId,
      printerURL: normalizePrinterURL(mapping.expectedPrinterURL),
      observedAt: status.receivedAt ?? Date.now(),
      stateA: status.stateA ?? null,
      stateB: status.stateB ?? null,
      verified,
      job,
    });
  }
  async verifyNotification(config: FlowqFeederConfig, event: Transition) {
    if (
      this.signingIn ||
      !this.lastSuccessAt ||
      Date.now() - this.lastSuccessAt > 1e4 ||
      JSON.stringify(await this.readConfig()) !== JSON.stringify(config)
    )
      return null;
    const mapping = config.mappings.find(
      (item) =>
        item.feederId === event.feederId &&
        item.printerId === event.printerId &&
        normalizePrinterURL(item.expectedPrinterURL) === event.printerURL,
    );
    const status = this.statuses.find((item) => item.feederId === event.feederId);
    if (
      !config.enabled ||
      config.dryRun ||
      !config.transitionNotifications?.enabled ||
      !mapping ||
      !status ||
      status.online !== true ||
      status.health === "identity_mismatch"
    )
      return null;
    this.notificationPrinter(mapping);
    return printingJob(await this.readPrinter(this.printerCache.getLoginDto(mapping.printerId)));
  }
  async notificationDestination(config: FlowqFeederConfig, event: Transition) {
    const mapping = config.mappings.find(
      (item) => item.printerId === event.printerId && item.feederId === event.feederId,
    );
    if (!mapping) throw new Error("Sovol mapping changed.");
    this.notificationPrinter(mapping);
    const readNotifier = async (target: FlowqFeederMapping, requireEnabled = true) => {
      this.notificationPrinter(target, requireEnabled);
      const config = (await this.moonrakerClient.getServerConfig(this.printerCache.getLoginDto(target.printerId))).data
        .result.config;
      return (config as typeof config & { "notifier print_paused"?: { url?: string } })["notifier print_paused"];
    };
    const own = await readNotifier(mapping);
    if (own) return discordDestination(own.url);
    const source = config.mappings.find((item) => item.printerId === config.transitionNotifications?.sourcePrinterId);
    if (!source) throw new Error("Existing Sovol Discord destination is unavailable.");
    return discordDestination((await readNotifier(source, false))?.url);
  }

  private async readConfig(): Promise<FlowqFeederConfig | undefined> {
    const path = this.configService.get<string>("FLOWQ_FEEDER_CONFIG_FILE", "");
    if (!path) return undefined;
    if (!isAbsolute(path)) throw new Error("Use an absolute configuration path.");
    return flowqFeederConfigSchema.parse(await readFlowqJson(path));
  }

  private emptyStatus(mapping: FlowqFeederMapping, health: Health, message: string): FlowqFeederStatus {
    return {
      feederId: mapping.feederId,
      printerId: mapping.printerId,
      protectionEligible: false,
      health,
      faults: [],
      action: "blocked",
      message,
    };
  }

  private classify(
    mapping: FlowqFeederMapping,
    device: FlowqDevice | undefined,
    faultStates: string[],
    receivedAt: number,
  ): FlowqFeederStatus {
    if (!device) return this.emptyStatus(mapping, "missing", "The mapped S1+ is missing from the FlowQ response.");
    const base = {
      feederId: mapping.feederId,
      printerId: mapping.printerId,
      name: device.name,
      online: device.online,
      firmwareVersion: device.firmware_version,
      stateA: device.state_a,
      stateB: device.state_b,
      receivedAt,
      protectionEligible: false,
    };
    if (mapping.mac && mapping.mac.toLowerCase() !== device.mac_address?.toLowerCase()) {
      return {
        ...base,
        health: "identity_mismatch",
        faults: [],
        action: "blocked",
        message: "The mapped S1+ hardware identity does not match.",
      };
    }
    if (!device.online)
      return {
        ...base,
        health: "offline",
        faults: [],
        action: "blocked",
        message: "The S1+ is offline; its stored side states are not treated as current faults.",
      };
    const faults = [
      ["A", device.state_a],
      ["B", device.state_b],
    ]
      .filter(([, state]) => state !== null && faultStates.includes(state!))
      .map(([side, state]) => `Side ${side}: ${state}`);
    if (faults.length)
      return {
        ...base,
        health: "fault",
        faults,
        action: "monitoring",
        message: "A configured feeder fault was detected.",
      };
    const unknown = [device.state_a, device.state_b].some((state) => state === null || !NORMAL_STATES.has(state));
    return {
      ...base,
      health: unknown ? "unknown" : "healthy",
      faults: [],
      action: unknown ? "monitoring" : "no_fault",
      message: unknown
        ? "Unrecognized feeder state; verify its meaning before enabling a pause rule."
        : "No configured feeder fault is present.",
    };
  }

  private checkPrinterAvailability(mapping: FlowqFeederMapping, status: FlowqFeederStatus): boolean {
    status.protectionEligible = false;
    try {
      const printer = this.printerCache.getCachedPrinterOrThrow(mapping.printerId);
      status.printerEnabled = printer.enabled;
      if (!printer.enabled) {
        status.action = "blocked";
        status.message = "Printer is disabled in FDM Monster; automatic pauses are disabled.";
        return false;
      }
      this.validatePrinter(mapping);
      status.protectionEligible =
        this.enabled && !this.dryRun && this.faultRulesConfigured && ["healthy", "fault"].includes(status.health);
      return true;
    } catch {
      status.action = "blocked";
      status.message = "The mapped printer identity or availability could not be verified.";
      return false;
    }
  }

  private async handleFault(
    config: FlowqFeederConfig,
    mapping: FlowqFeederMapping,
    status: FlowqFeederStatus,
  ): Promise<void> {
    if (config.dryRun) {
      status.action = "would_pause";
      status.message = "Monitoring only: the mapped printer would be checked for a normal pause if printing.";
      return;
    }
    try {
      this.validatePrinter(mapping);
      const incident = this.incidents.get(mapping.feederId) ?? { attempts: 0, nextAttemptAt: 0 };
      this.incidents.set(mapping.feederId, incident);
      const login = this.printerCache.getLoginDto(mapping.printerId);
      const before = await this.readPrinter(login);
      if (Date.now() - status.receivedAt! > 10000) {
        status.action = "blocked";
        status.message = "The feeder response became too old before printer verification.";
        return;
      }
      if (before.webhooks?.state !== "ready") {
        status.action = "blocked";
        status.message = "The printer has not reported Klipper ready.";
        return;
      }
      if (before.print_stats?.state === "paused" || before.pause_resume?.is_paused === true) {
        incident.confirmedPaused = true;
        status.action = "paused";
        status.message = "The printer is confirmed paused. Manual recovery and resume are required.";
        status.lastPauseAt = this.incidents.get(mapping.feederId)?.lastPauseAt;
        return;
      }
      if (before.print_stats?.state !== "printing" || before.pause_resume?.is_paused !== false) {
        if (["standby", "complete", "cancelled", "error"].includes(before.print_stats?.state ?? "")) {
          incident.attempts = 0;
          incident.nextAttemptAt = 0;
          incident.filename = undefined;
          incident.duration = undefined;
        }
        status.action = "not_printing";
        status.message = "The printer is not confirmed printing; no pause command was sent.";
        return;
      }
      const job = before.print_stats;
      if (!job.filename || !Number.isFinite(job.total_duration)) {
        status.action = "blocked";
        status.message = "The running print identity could not be verified.";
        return;
      }
      if (
        (incident.filename && incident.filename !== job.filename) ||
        (incident.duration !== undefined && job.total_duration! < incident.duration - 1)
      ) {
        incident.attempts = 0;
        incident.nextAttemptAt = 0;
      }
      incident.filename = job.filename;
      incident.duration = job.total_duration;
      if (incident.confirmedPaused) {
        incident.attempts = 0;
        incident.confirmedPaused = false;
      }
      if (incident.attempts >= 3) {
        status.action = "pause_failed";
        status.message = "Pause was not confirmed after three attempts; operator attention is required.";
        return;
      }
      if (Date.now() < incident.nextAttemptAt) {
        status.action = "pause_pending";
        status.message = "Waiting to confirm the previous normal pause request.";
        return;
      }
      // A local disable or mapping change while a request was in flight cancels the action.
      const latest = await this.readConfig();
      if (JSON.stringify(latest) !== JSON.stringify(config)) {
        status.action = "blocked";
        status.message = "Feeder configuration changed; the pause decision was discarded.";
        return;
      }
      this.validatePrinter(mapping);
      const current = await this.readPrinter(login);
      if (
        Date.now() - status.receivedAt! > 10000 ||
        current.webhooks?.state !== "ready" ||
        current.print_stats?.state !== "printing" ||
        current.pause_resume?.is_paused !== false ||
        current.print_stats?.filename !== job.filename ||
        !Number.isFinite(current.print_stats?.total_duration) ||
        current.print_stats!.total_duration! < job.total_duration! - 1
      ) {
        status.action = "blocked";
        status.message = "The running print changed before the pause request; it will be checked again next poll.";
        return;
      }
      const finalConfig = await this.readConfig();
      if (JSON.stringify(finalConfig) !== JSON.stringify(config)) {
        status.action = "blocked";
        status.message = "Feeder configuration changed; the pause decision was discarded.";
        return;
      }
      this.validatePrinter(mapping);
      if (Date.now() - status.receivedAt! > 10000) {
        status.action = "blocked";
        status.message = "The feeder response became too old before the pause command.";
        return;
      }
      incident.attempts++;
      incident.nextAttemptAt = Date.now() + 10000;
      try {
        await this.printerApiFactory.getById(mapping.printerId).pausePrint();
      } catch {
        status.action = "pause_pending";
        status.message = "The pause request failed or timed out; printer state will be checked before retrying.";
        return;
      }
      incident.lastPauseAt = Date.now();
      status.lastPauseAt = incident.lastPauseAt;
      const after = await this.readPrinter(login);
      if (
        after.webhooks?.state === "ready" &&
        (after.print_stats?.state === "paused" || after.pause_resume?.is_paused === true)
      ) {
        incident.confirmedPaused = true;
        status.action = "paused";
        status.message =
          "The normal printer pause is confirmed. The existing Moonraker pause notifier handles Discord.";
      } else {
        status.action = "pause_pending";
        status.message = "Pause was requested; waiting for the printer to confirm it is paused.";
      }
    } catch {
      status.action = "blocked";
      status.message = "Printer identity, availability or pause confirmation could not be verified.";
    }
  }

  private validatePrinter(mapping: FlowqFeederMapping): void {
    const printer = this.printerCache.getCachedPrinterOrThrow(mapping.printerId);
    if (
      !printer.enabled ||
      printer.printerType !== MoonrakerType ||
      normalizePrinterURL(printer.printerURL) !== normalizePrinterURL(mapping.expectedPrinterURL)
    ) {
      throw new Error("The mapped printer configuration changed.");
    }
  }

  private async readPrinter(login: ReturnType<PrinterCache["getLoginDto"]>): Promise<PrinterObjects> {
    const response = await this.moonrakerClient.getPrinterObjectsQuery<PrinterObjectsQueryDto<PrinterObjects>>(login, {
      print_stats: [],
      pause_resume: [],
      webhooks: [],
    });
    const status = response.data.result?.status;
    if (!status) throw new Error("Printer state is unavailable.");
    return status;
  }

  private fail(message: string): void {
    if (this.error !== message) this.logger.warn(message);
    this.error = message;
  }

  private logTransition(status: FlowqFeederStatus): void {
    const message = JSON.stringify([status.health, status.action, status.stateA, status.stateB]);
    if (this.lastMessages.get(status.feederId) === message) return;
    this.lastMessages.set(status.feederId, message);
    const text = `S1+ feeder ${status.feederId} / printer ${status.printerId}: ${status.health}, ${status.action}. ${status.message}`;
    if (["fault", "offline", "missing", "identity_mismatch", "unknown"].includes(status.health)) this.logger.warn(text);
    else this.logger.log(text);
  }
}
