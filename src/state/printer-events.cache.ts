import { KeyDiffCache } from "@/utils/cache/key-diff.cache";
import { printerEvents, PrintersDeletedEvent } from "@/constants/event.constants";
import EventEmitter2 from "eventemitter2";
import { WsMessage, messages, type OctoPrintEventDto } from "@/services/octoprint/dto/octoprint-event.dto";
import { MR_WsMessage, type MoonrakerEventDto } from "@/services/moonraker/constants/moonraker-event.dto";
import type { PrinterObjectsQueryDto } from "@/services/moonraker/dto/objects/printer-objects-query.dto";
import { SubscriptionType } from "@/services/moonraker/moonraker-websocket.adapter";
import { octoPrintEvent } from "@/services/octoprint/octoprint-websocket.adapter";
import { moonrakerEvent } from "@/services/moonraker/constants/moonraker.constants";
import { prusaLinkEvent } from "@/services/prusa-link/constants/prusalink.constants";
import type { PrusaLinkEventDto } from "@/services/prusa-link/constants/prusalink-event.dto";
import { bambuEvent, type BambuEventDto } from "@/services/bambu/bambu-mqtt.adapter";
import type { ILoggerFactory } from "@/handlers/logger-factory";
import { LoggerService } from "@/handlers/logger";
import { PrintJobService } from "@/services/orm/print-job.service";
import { PrinterCache } from "@/state/printer.cache";
import { PrinterThumbnailCache } from "@/state/printer-thumbnail.cache";
import type { CurrentMessageDto } from "@/services/octoprint/dto/websocket/current-message.dto";
import { BedClearService } from "@/services/bed-clear.service";

type HistoryWork = (finishedAt: number | null) => Promise<void>;
interface TerminalReport {
  key: string;
  written: boolean;
  finishedAt: number | null;
}
interface PendingReport {
  key: string;
  processing: boolean;
  run: HistoryWork;
  done: Promise<void>;
  terminal?: TerminalReport;
}

export type WsMessageWithoutEventAndPlugin = Exclude<WsMessage, "event" | "plugin">;
export type PrinterEventsCacheDto = Record<WsMessageWithoutEventAndPlugin, any>;

export class PrinterEventsCache extends KeyDiffCache<PrinterEventsCacheDto> {
  private readonly logger: LoggerService;
  private readonly activeReports = new Map<number, { file: string; at: number; runId?: string }>();
  private readonly terminalReports = new Map<number, TerminalReport>();
  private readonly pendingReports = new Map<number, PendingReport>();

  constructor(
    private readonly eventEmitter2: EventEmitter2,
    loggerFactory: ILoggerFactory,
    private readonly printJobService: PrintJobService,
    private readonly printerCache: PrinterCache,
    private readonly printerThumbnailCache: PrinterThumbnailCache,
    private readonly bedClearService: BedClearService,
  ) {
    super();

    this.logger = loggerFactory(PrinterEventsCache.name);
    this.subscribeToEvents();
  }

  async deletePrinterSocketEvents(id: number) {
    this.resetReports(id);
    await this.deleteKeyValue(id, true);
  }

  async getPrinterSocketEvents(id: number) {
    return this.keyValueStore.get(id);
  }

  async getOrCreateEvents(printerId: number) {
    let ref = await this.getValue(printerId);
    if (!ref) {
      ref = {
        connected: null,
        reauthRequired: null,
        // slicingProgress: null,
        notify_status_update: null,
        current: null,
        history: null,
        // timelapse: null,
        // event: {},
        // plugin: {},
        API_STATE_UPDATED: null,
        WS_CLOSED: null,
        WS_ERROR: null,
        WS_OPENED: null,
        WS_STATE_UPDATED: null,
      };
      await this.setKeyValue(printerId, ref);
    }
    return ref;
  }

  async setEvent(printerId: number, label: WsMessageWithoutEventAndPlugin, payload: any) {
    const ref = await this.getOrCreateEvents(printerId);
    ref[label] = {
      payload,
      receivedAt: Date.now(),
    };
    await this.setKeyValue(printerId, ref);
  }

  async setEventPartial(
    printerId: number,
    label: WsMessageWithoutEventAndPlugin,
    payload: any,
    keysToUpdate: string[],
  ) {
    const ref = await this.getOrCreateEvents(printerId);
    if (!ref[label]) {
      ref[label] = {
        payload: {},
        receivedAt: Date.now(),
      };
    }

    for (const key of keysToUpdate) {
      ref[label].payload[key] = payload[key];
    }

    ref[label].receivedAt = Date.now();
    await this.setKeyValue(printerId, ref);
  }

  private async handlePrintersDeleted(event: PrintersDeletedEvent) {
    for (const id of event.printerIds) this.resetReports(id);
    await this.deleteKeysBatch(event.printerIds);
  }

  // Clear evidence at the transport boundary. A retained terminal snapshot on
  // reconnect can update history, but cannot establish when that job finished.
  private connectionEvent(e: { printerId?: number; event: string; payload: any }) {
    if (
      e.printerId &&
      (e.event === messages.WS_CLOSED ||
        e.event === messages.WS_ERROR ||
        (e.event === messages.WS_STATE_UPDATED && ["unopened", "closed", "error", "aborted"].includes(e.payload)) ||
        (e.event === messages.API_STATE_UPDATED && ["noResponse", "unset", "authFail"].includes(e.payload)))
    ) {
      this.resetReports(e.printerId);
    }
  }

  private resetReports(printerId: number) {
    this.activeReports.delete(printerId);
    this.terminalReports.delete(printerId);
  }

  // Serialize history transitions in wire order. Replace a waiting snapshot of
  // the same state/file with the newest one, so high-rate telemetry cannot queue
  // a history write per packet behind slow storage. Grid updates run separately.
  private track(
    printerId: number,
    state: string,
    file: string | undefined,
    run: HistoryWork,
    source = "status",
    runId?: string,
  ) {
    const now = Date.now();
    const previous = this.activeReports.get(printerId);
    let finishedAt: number | null = null;
    if (
      state === "completed" &&
      previous &&
      ((file && previous.file !== file) || (runId && previous.runId && previous.runId !== runId))
    )
      return Promise.resolve();
    if (["printing", "paused", "finishing"].includes(state) && file) {
      this.activeReports.set(printerId, {
        file,
        at: now,
        runId: runId ?? (previous?.file === file ? previous.runId : undefined),
      });
    } else if (state !== "unknown") {
      // Hush the first successful snapshot after a long gap in telemetry.
      if (
        state === "completed" &&
        previous &&
        previous.file === file &&
        now >= previous.at &&
        now - previous.at <= 90000
      )
        finishedAt = now;
      this.activeReports.delete(printerId);
    }
    const key = JSON.stringify([source, state, file, runId]);
    let terminal: TerminalReport | undefined;
    if (["completed", "failed", "cancelled"].includes(state)) {
      const existing = this.terminalReports.get(printerId);
      terminal = existing?.key === key ? existing : { key, written: false, finishedAt };
      if (terminal.written) return Promise.resolve();
      this.terminalReports.set(printerId, terminal);
    } else if (state !== "unknown") {
      this.terminalReports.delete(printerId);
    }
    const tail = this.pendingReports.get(printerId);
    if (tail && !tail.processing && tail.key === key && tail.terminal === terminal) {
      tail.run = run;
      return tail.done;
    }
    const task: PendingReport = { key, processing: false, run, done: Promise.resolve(), terminal };
    task.done = (tail?.done.catch(() => {}) ?? Promise.resolve()).then(async () => {
      task.processing = true;
      try {
        if (!terminal?.written) {
          await task.run(terminal ? terminal.finishedAt : finishedAt);
          if (terminal) terminal.written = true;
        }
      } finally {
        if (this.pendingReports.get(printerId) === task) this.pendingReports.delete(printerId);
      }
    });
    this.pendingReports.set(printerId, task);
    return task.done;
  }

  private subscribeToEvents() {
    this.eventEmitter2.on(octoPrintEvent("*"), (e) => this.onOctoPrintSocketMessage(e));
    this.eventEmitter2.on(moonrakerEvent("*"), (e) => this.onMoonrakerSocketMessage(e));
    this.eventEmitter2.on(prusaLinkEvent("*"), (e) => this.onPrusaLinkPollMessage(e));
    this.eventEmitter2.on(bambuEvent("*"), (e) => this.onBambuSocketMessage(e));
    this.eventEmitter2.on(printerEvents.printersDeleted, this.handlePrintersDeleted.bind(this));
  }

  private async getPrinterName(printerId: number): Promise<string | undefined> {
    try {
      const printer = await this.printerCache.getValue(printerId);
      return printer?.name;
    } catch (error) {
      this.logger.debug(`Could not get printer name for ${printerId}: ${error}`);
      return undefined;
    }
  }

  private async onOctoPrintSocketMessage(e: OctoPrintEventDto) {
    const printerId = e.printerId;
    this.connectionEvent(e);
    if (e.event === messages.event) {
      const type = e.payload?.type;
      const payload = e.payload?.payload;
      const fileName = payload?.path || payload?.name;
      const states: Record<string, string> = {
        PrintDone: "completed",
        PrintCancelled: "cancelled",
        PrintFailed: "failed",
        PrintStarted: "printing",
        PrintResumed: "printing",
        PrintPaused: "paused",
      };
      if (!states[type]) return;
      // OctoPrint's job events are authoritative. Generic error or closed flags
      // may instead describe a disconnected printer, and cancelling is ongoing.
      return this.track(
        printerId,
        states[type],
        fileName,
        async (finishedAt) => {
          if (type === "PrintDone") {
            await this.bedClearService.observe(printerId, "completed", fileName);
            const job = await this.printJobService.handlePrintCompleted(printerId, fileName, finishedAt);
            if (job) await this.printerThumbnailCache.handleJobCompleted(printerId, job.id);
          } else if (type === "PrintCancelled") {
            await this.bedClearService.observe(printerId, "cancelled", fileName);
            await this.printJobService.handlePrintCancelled(printerId, payload?.reason || "Cancelled");
          } else if (type === "PrintFailed") {
            await this.bedClearService.observe(printerId, "failed", fileName);
            await this.printJobService.handlePrintFailed(printerId, payload?.reason || "Error", fileName);
          } else if (["PrintStarted", "PrintResumed", "PrintPaused"].includes(type)) {
            await this.bedClearService.observe(printerId, type === "PrintPaused" ? "paused" : "printing", fileName);
          }
        },
        "event",
      );
    }
    if (e.event === messages.current && e.payload) {
      const payload = e.payload as CurrentMessageDto;

      const keysToUpdate = ["state", "job", "progress", "currentZ", "offsets", "resends"];

      if (Array.isArray(payload.temps) && payload.temps.length > 0) {
        keysToUpdate.push("temps");
      }

      const cached = this.setEventPartial(printerId, messages.current, payload, keysToUpdate);

      const flags = payload?.state?.flags;
      const filePath = payload?.job?.file?.path;
      const completion = payload?.progress?.completion;
      const state = flags?.cancelling
        ? "cancelling"
        : flags?.paused || flags?.pausing || flags?.resuming
          ? "paused"
          : flags?.finishing
            ? "finishing"
            : flags?.printing
              ? "printing"
              : flags?.operational && flags?.ready
                ? "idle"
                : "unknown";
      await Promise.all([
        cached,
        this.track(printerId, state, filePath, async () => {
          if (flags?.paused || flags?.pausing || flags?.resuming) {
            await this.bedClearService.observe(printerId, "paused", filePath);
          } else if (flags?.printing || flags?.cancelling) {
            await this.bedClearService.observe(printerId, "printing", filePath);
          } else if (flags?.finishing) {
            await this.bedClearService.observe(printerId, "printing", filePath);
          } else if (flags?.operational && flags?.ready && flags?.printing === false && !flags?.error) {
            await this.bedClearService.observe(printerId, "idle", filePath);
          }

          if (flags?.printing && filePath) {
            const printerName = await this.getPrinterName(printerId);
            const job = await this.printJobService.markStarted(printerId, filePath, printerName);

            if (job) {
              await this.printerThumbnailCache.handleJobStarted(printerId, job.id);
            }

            if (job && !job.fileStorageId && job.analysisState === "NOT_ANALYZED") {
              this.logger.log(`Job ${job.id} has no local file - triggering download and analysis`);
              await this.printJobService.triggerFileAnalysis(job.id);
            }

            // Update metadata from OctoPrint job data if available (as fallback)
            if (job && !job.metadata?.gcodePrintTimeSeconds) {
              const estimatedTime = payload?.job?.estimatedPrintTime;
              const filament = payload?.job?.filament?.tool0;

              await this.printJobService.updateJobMetadata(printerId, filePath, {
                gcodePrintTimeSeconds: estimatedTime ? Math.round(estimatedTime) : null,
                nozzleDiameterMm: null,
                filamentDiameterMm: null,
                filamentDensityGramsCm3: null,
                filamentUsedMm: filament?.length ? Math.round(filament.length) : null,
                filamentUsedCm3: filament?.volume ? Math.round(filament.volume * 100) / 100 : null,
                filamentUsedGrams: null,
                totalFilamentUsedGrams: null,
              });
            }
          }
          if (typeof completion === "number" && filePath) {
            await this.printJobService.markProgress(printerId, filePath, completion);
          }
        }),
      ]);
    }
  }

  private async onMoonrakerSocketMessage(
    e: MoonrakerEventDto<MR_WsMessage, PrinterObjectsQueryDto<SubscriptionType | null>>,
  ) {
    const printerId = e.printerId;
    const eventType = e.event;
    this.connectionEvent(e);
    // https://github.com/mainsail-crew/mainsail/blob/fa61d4ef92 97426a404dd845a1a4d5e4525c43dc/src/components/panels/StatusPanel.vue#L199
    if ([messages.notify_status_update, messages.current].includes(eventType as any)) {
      const cached = this.setEvent(printerId, eventType as "notify_status_update" | "current", e.payload);
      const payload = e.payload as any;
      // The adapter publishes the accumulated objects directly. Also accept
      // wrapped query snapshots, but never infer a terminal state from null.
      const status = payload?.status ?? payload?.result?.status ?? payload?.result ?? payload ?? {};
      const filename = status?.print_stats?.filename;
      const progress = status?.display_status?.progress ?? status?.print_stats?.progress;
      const state = status?.print_stats?.state;
      if (!state || (status?.webhooks?.state && status.webhooks.state !== "ready")) {
        if (!e.payload || (status?.webhooks?.state && status.webhooks.state !== "ready")) this.resetReports(printerId);
        return cached;
      }
      const observed = {
        printing: "printing",
        paused: "paused",
        complete: "completed",
        cancelled: "cancelled",
        error: "failed",
        standby: "idle",
      } as const;
      await Promise.all([
        cached,
        this.track(printerId, observed[state as keyof typeof observed] ?? "unknown", filename, async (finishedAt) => {
          if (state in observed)
            await this.bedClearService.observe(printerId, observed[state as keyof typeof observed], filename);
          if (state === "printing" && filename) {
            const printerName = await this.getPrinterName(printerId);
            const job = await this.printJobService.markStarted(printerId, filename, printerName);

            if (job) {
              await this.printerThumbnailCache.handleJobStarted(printerId, job.id);
            }

            if (job && !job.fileStorageId && job.analysisState === "NOT_ANALYZED") {
              this.logger.log(`Job ${job.id} has no local file - triggering download and analysis`);
              await this.printJobService.triggerFileAnalysis(job.id);
            }
          }
          if (typeof progress === "number" && filename) {
            await this.printJobService.markProgress(printerId, filename, Math.round(progress * 100));
          }
          if (["complete", "cancelled", "error"].includes(state) && filename) {
            if (state === "complete") {
              const job = await this.printJobService.markFinished(printerId, filename, finishedAt);
              // Update printer thumbnail from completed job
              if (job) {
                await this.printerThumbnailCache.handleJobCompleted(printerId, job.id);
              }
            } else {
              await this.printJobService.markFailed(printerId, filename, state);
            }
          }
        }),
      ]);
    }
  }

  private async onPrusaLinkPollMessage(e: PrusaLinkEventDto) {
    const printerId = e.printerId;
    this.connectionEvent(e);
    if (e.event === messages.current) {
      const cached = this.setEvent(printerId, messages.current, e.payload);
      const payload = e.payload as any;
      const flags = payload?.state?.flags;
      // PrusaLink's polling adapter emits its OctoPrint-compatible state object.
      const state = String(
        payload?.jobState ??
          flags?.link_state ??
          (typeof payload?.state === "string" ? payload.state : payload?.state?.text) ??
          "",
      ).toUpperCase();
      const filename = payload?.job?.file?.path ?? payload?.job?.file?.display;
      const completion = payload?.progress?.completion;
      const observed = {
        FINISHED: "completed",
        COMPLETE: "completed",
        STOPPED: "cancelled",
        CANCELLED: "cancelled",
        CANCELED: "cancelled",
        ERROR: "failed",
        OPERATIONAL: "idle",
        READY: "idle",
        IDLE: "idle",
      } as const;
      const terminal = ["FINISHED", "COMPLETE", "STOPPED", "CANCELLED", "CANCELED", "ERROR"].includes(state);
      // The newer /api/job terminal result takes precedence over printer flags
      // captured immediately before the job stopped.
      const paused = !terminal && (flags?.paused || flags?.pausing || ["PAUSED", "PAUSING"].includes(state));
      const printing = !terminal && !paused && (flags?.printing || state === "PRINTING");
      const phase = paused ? "paused" : printing ? "printing" : (observed[state as keyof typeof observed] ?? "unknown");
      await Promise.all([
        cached,
        this.track(printerId, phase, filename, async (finishedAt) => {
          if (paused) await this.bedClearService.observe(printerId, "paused", filename);
          else if (printing) await this.bedClearService.observe(printerId, "printing", filename);
          else if (state in observed)
            await this.bedClearService.observe(printerId, observed[state as keyof typeof observed], filename);
          if (printing && filename) {
            const printerName = await this.getPrinterName(printerId);
            const job = await this.printJobService.markStarted(printerId, filename, printerName);

            if (job) {
              await this.printerThumbnailCache.handleJobStarted(printerId, job.id);
            }

            // Trigger file download and analysis if needed
            if (job && !job.fileStorageId && job.analysisState === "NOT_ANALYZED") {
              this.logger.log(`Job ${job.id} has no local file - triggering download and analysis`);
              await this.printJobService.triggerFileAnalysis(job.id);
            }
          }
          if (typeof completion === "number" && filename) {
            await this.printJobService.markProgress(printerId, filename, completion);
          }
          // PrusaLink states: "Printing", "Finished", "Stopped", "Error", "Operational", "Ready"
          if (["FINISHED", "COMPLETE"].includes(state) && filename) {
            const job = await this.printJobService.markFinished(printerId, filename, finishedAt);
            // Update printer thumbnail from completed job
            if (job) {
              await this.printerThumbnailCache.handleJobCompleted(printerId, job.id);
            }
          } else if (["STOPPED", "CANCELLED", "CANCELED"].includes(state)) {
            await this.printJobService.handlePrintCancelled(printerId, state);
          } else if (state === "ERROR" && filename) {
            await this.printJobService.markFailed(printerId, filename, state);
          }
        }),
      ]);
    }
  }

  private async onBambuSocketMessage(e: BambuEventDto) {
    const printerId = e.printerId;
    if (!printerId) {
      this.logger.warn("Received Bambu event without printerId", e);
      return;
    }

    this.connectionEvent(e);
    if (e.event === messages.current) {
      const cached = this.setEvent(printerId, messages.current, e.payload);
      const payload = e.payload as any;
      if (payload?.state?.text === "Offline") {
        this.resetReports(printerId);
        return cached;
      }
      const print = payload?.print;
      const percent = print?.mc_percent;
      const filename = payload?.job?.file?.name || print?.gcode_file || print?.subtask_name;
      const state = print?.gcode_state;
      if (!state) return cached;
      const observed = {
        RUNNING: "printing",
        PRINTING: "printing",
        PREPARE: "printing",
        PREPARING: "printing",
        SLICING: "printing",
        PAUSE: "paused",
        PAUSED: "paused",
        FINISH: "completed",
        FINISHED: "completed",
        FAILED: "failed",
        ERROR: "failed",
        CANCELLED: "cancelled",
        CANCELED: "cancelled",
        STOPPED: "cancelled",
        IDLE: "idle",
      } as const;
      const preparing = ["PREPARE", "PREPARING", "SLICING"].includes(state);
      const phase = preparing ? "preparing" : (observed[state as keyof typeof observed] ?? "unknown");
      // LAN prints commonly use "0". Only compare meaningful identifiers.
      const subtaskId = String(print.subtask_id ?? "");
      const runId = subtaskId && subtaskId !== "0" ? subtaskId : undefined;
      if (e.jobStateReported === false && ["completed", "failed", "cancelled", "idle"].includes(phase)) {
        // A non-state delta can retry a failed write for a terminal that was
        // actually seen on this connection. It cannot introduce a terminal.
        const terminal = this.terminalReports.get(printerId);
        if (!terminal || terminal.written || terminal.key !== JSON.stringify(["status", phase, filename, runId]))
          return cached;
      }
      await Promise.all([
        cached,
        this.track(
          printerId,
          phase,
          filename,
          async (finishedAt) => {
            if (state in observed)
              await this.bedClearService.observe(printerId, observed[state as keyof typeof observed], filename);

            if (["RUNNING", "PRINTING"].includes(state) && filename) {
              const printerName = await this.getPrinterName(printerId);
              const job = await this.printJobService.markStarted(printerId, filename, printerName);

              // Update printer thumbnail from this job
              if (job) {
                await this.printerThumbnailCache.handleJobStarted(printerId, job.id);
              }

              // Trigger file download and analysis if needed
              if (job && !job.fileStorageId && job.analysisState === "NOT_ANALYZED") {
                this.logger.log(`Job ${job.id} has no local file - triggering download and analysis`);
                await this.printJobService.triggerFileAnalysis(job.id);
              }

              // Update metadata from Bambu MQTT data if job was just created and has no metadata (as fallback)
              if (job && !job.metadata?.gcodePrintTimeSeconds) {
                const remainingMinutes = print?.mc_remaining_time;
                const totalLayers = print?.total_layer_num;
                // mc_remaining_time is in minutes, convert to seconds
                const estimatedSeconds = remainingMinutes ? remainingMinutes * 60 : null;

                // Try to get filament diameter from AMS tray data
                const tray = print?.ams?.tray_now ? print?.vt_tray : print?.ams?.ams?.[0]?.tray?.[0];
                const filamentDiameter = tray?.tray_diameter ? parseFloat(tray.tray_diameter) : null;

                await this.printJobService.updateJobMetadata(printerId, filename, {
                  gcodePrintTimeSeconds: estimatedSeconds,
                  nozzleDiameterMm: null, // Not available in MQTT
                  filamentDiameterMm: filamentDiameter,
                  filamentDensityGramsCm3: null,
                  filamentUsedMm: null,
                  filamentUsedCm3: null,
                  filamentUsedGrams: null,
                  totalFilamentUsedGrams: null,
                });
              }
            }
            if (typeof percent === "number" && filename) {
              await this.printJobService.markProgress(printerId, filename, percent);
            }
            if (["FINISH", "FINISHED"].includes(state) && filename) {
              const job = await this.printJobService.markFinished(printerId, filename, finishedAt);
              // Update printer thumbnail from completed job
              if (job) {
                await this.printerThumbnailCache.handleJobCompleted(printerId, job.id);
              }
            } else if (["IDLE", "CANCELLED", "CANCELED", "STOPPED"].includes(state)) {
              // Bambu printers go to IDLE when print is cancelled/stopped (they don't send "CANCELLED" state)
              // Check if there's an active print job - if so, it was cancelled
              const activeJob = await this.printJobService.getActivePrintJob(printerId);
              if (activeJob && activeJob.status === "PRINTING") {
                this.logger.log(`Print job ${activeJob.id} transitioned to IDLE - marking as cancelled`);
                await this.printJobService.handlePrintCancelled(printerId, "Print stopped");
              }
            } else if (["FAILED", "ERROR"].includes(state) && filename) {
              await this.printJobService.markFailed(printerId, filename, "Error");
            }
          },
          "status",
          runId,
        ),
      ]);
    }
  }
}
