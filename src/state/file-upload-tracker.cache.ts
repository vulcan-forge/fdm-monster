import { generateCorrelationToken } from "@/utils/correlation-token.util";
import { uploadDoneEvent, uploadFailedEvent, uploadProgressEvent } from "@/constants/event.constants";
import EventEmitter2 from "eventemitter2";
import { LoggerService } from "@/handlers/logger";
import { AxiosProgressEvent } from "axios";
import { randomBytes } from "node:crypto";
import type { ILoggerFactory } from "@/handlers/logger-factory";
import { DispatchUploadPhase, TrackedUpload } from "@/services/interfaces/file-upload-tracker.interface";

type DispatchFile = { originalname: string; size: number };
const dispatchPhases: DispatchUploadPhase[] = [
  "queued",
  "connecting",
  "transferring",
  "processing",
  "checking-bed",
  "checking",
  "starting",
  "awaiting-confirmation",
  "waiting",
  "complete",
  "failed",
];

export class FileUploadTrackerCache {
  private readonly currentUploads: TrackedUpload[] = [];

  private readonly logger: LoggerService;

  constructor(
    loggerFactory: ILoggerFactory,
    private readonly eventEmitter2: EventEmitter2,
  ) {
    this.logger = loggerFactory(FileUploadTrackerCache.name);

    this.eventEmitter2.on(uploadProgressEvent("*"), (token, progress) => this.handleUploadProgress(token, progress));
    this.eventEmitter2.on(uploadDoneEvent("*"), (token: string) => this.handleUploadDone(token));
    this.eventEmitter2.on(uploadFailedEvent("*"), (token: string, reason?: string) =>
      this.handleUploadFailed(token, reason),
    );
  }

  getUploads() {
    const cutoff = Date.now() - 5 * 60 * 1000;
    for (let i = this.currentUploads.length - 1; i >= 0; i--) {
      if (this.currentUploads[i].completed && (this.currentUploads[i].completedAt ?? 0) < cutoff)
        this.currentUploads.splice(i, 1);
    }
    return {
      current: this.currentUploads,
    };
  }

  getUpload(correlationToken: string) {
    return this.currentUploads.find((cu) => cu.correlationToken === correlationToken);
  }

  startDispatchBatch(
    batchId: string,
    printerIds: number[],
    files: DispatchFile | Record<number, DispatchFile>,
  ): Record<number, string> {
    if (typeof batchId !== "string" || !batchId.length || batchId.length > 128)
      throw new Error("Invalid dispatch upload batch ID");
    const tokens: Record<number, string> = {};
    for (const printerId of [...new Set(printerIds)]) {
      const existing = this.currentUploads.find(
        (upload) => upload.batchId === batchId && upload.printerId === printerId,
      );
      if (existing) {
        // Only a newly claimed execution calls this method again. A recoverable
        // camera-held retry can follow a transport failure, but accepted jobs stay terminal.
        if (existing.phase === "waiting" || existing.phase === "failed") {
          existing.startedAt = Math.max(Date.now(), existing.startedAt + 1);
          existing.completed = false;
          existing.completedAt = null;
          existing.success = null;
          existing.reason = null;
          existing.phase = "queued";
          existing.progress = 0;
        }
        tokens[printerId] = existing.correlationToken;
        continue;
      }
      const file = "originalname" in files ? (files as DispatchFile) : files[printerId];
      const correlationToken = randomBytes(16).toString("hex");
      this.currentUploads.push({
        correlationToken,
        batchId,
        printerId,
        startedAt: Date.now(),
        // Dispatch jobs contain private local paths. Only public file metadata belongs on Socket.IO.
        multerFile: { originalname: file?.originalname?.split(/[\\/]/).pop() || "Print file", size: file?.size ?? 0 },
        progress: 0,
        completed: false,
        completedAt: null,
        success: null,
        reason: null,
        phase: "queued",
        controllerManaged: true,
      });
      tokens[printerId] = correlationToken;
    }
    return tokens;
  }

  updateDispatchPrinter(batchId: string, printerId: number, phase: DispatchUploadPhase, reason?: string) {
    const upload = this.currentUploads.find((item) => item.batchId === batchId && item.printerId === printerId);
    if (!upload || upload.completed) return;
    if (dispatchPhases.indexOf(phase) < dispatchPhases.indexOf(upload.phase ?? "connecting")) return;
    upload.phase = phase;
    if (reason) upload.reason = reason;
    if (phase === "waiting") {
      upload.completed = true;
      upload.completedAt = Date.now();
      upload.success = null;
    } else if (phase === "complete" || phase === "failed") {
      this.markUploadDone(upload.correlationToken, phase === "complete", reason);
    }
  }

  addUploadTracker(
    multerFile: Express.Multer.File,
    printerId: number,
    clientUploadId?: string,
    controllerManaged = false,
  ) {
    if (clientUploadId && (!/^[a-f0-9]{32}$/.test(clientUploadId) || this.getUpload(clientUploadId))) {
      throw new Error("Upload ID is invalid or already in use. Reload the page before retrying.");
    }
    const correlationToken = clientUploadId || generateCorrelationToken();
    this.logger.log(`Starting upload session with token ${correlationToken}`);

    this.currentUploads.push({
      correlationToken,
      printerId,
      startedAt: Date.now(),
      multerFile,
      progress: 0,
      completed: false,
      completedAt: null,
      success: null,
      reason: null,
      phase: "connecting",
      controllerManaged,
    });

    return correlationToken;
  }

  handleUploadProgress(token: string, event: Partial<AxiosProgressEvent>) {
    const upload = this.getUpload(token);
    if (
      !upload ||
      upload.completed ||
      (upload.batchId && dispatchPhases.indexOf(upload.phase ?? "connecting") > dispatchPhases.indexOf("transferring"))
    ) {
      return;
    }
    const total = event.total && event.total > 0 ? event.total : upload.multerFile.size;
    const progress = Number.isFinite(event.progress)
      ? event.progress
      : Number.isFinite(event.loaded) && total > 0
        ? event.loaded! / total
        : undefined;
    if (progress !== undefined && Number.isFinite(progress)) {
      upload.progress = Math.max(upload.progress ?? 0, Math.min(1, Math.max(0, progress)));
    }
    upload.phase = "transferring";
  }

  handleUploadFailed(token: string, reason?: string) {
    this.logger.log(`Upload tracker ${token} completed with failure`);
    this.markUploadDone(token, false, reason);
  }

  handleUploadDone(token: string) {
    const upload = this.getUpload(token);
    if (upload?.controllerManaged && !upload.completed) {
      upload.progress = 1;
      if (
        !upload.batchId ||
        dispatchPhases.indexOf(upload.phase ?? "connecting") <= dispatchPhases.indexOf("processing")
      )
        upload.phase = "processing";
      return;
    }
    this.logger.log(`Upload tracker ${token} completed with success`);
    this.markUploadDone(token, true);
  }

  markUploadDone(token: string, success: boolean, reason?: string) {
    const trackedUploadIndex = this.currentUploads.findIndex((cu) => cu.correlationToken === token);
    if (trackedUploadIndex === -1) {
      this.logger.warn(`Could not mark upload tracker with correlation token '${token}' as done as it was not found.`);
      return;
    }

    const trackedUpload = this.currentUploads[trackedUploadIndex];

    if (trackedUpload.completed) return;

    trackedUpload.completed = true;
    trackedUpload.success = success;
    trackedUpload.completedAt = Date.now();
    trackedUpload.reason = reason ?? null;
    trackedUpload.phase = success ? "complete" : "failed";
    if (success) trackedUpload.progress = 1;
  }
}
