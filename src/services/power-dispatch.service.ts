import { createReadStream } from "node:fs";
import { mkdtemp, rm, stat, copyFile } from "node:fs/promises";
import { join, basename } from "node:path";
import { tmpdir } from "node:os";
import { pipeline, finished } from "node:stream/promises";
import { createWriteStream } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import type { ILoggerFactory } from "@/handlers/logger-factory";
import { PowerService } from "./power/power.service";
import type { PowerAttempt, PowerJobInput, PowerPrinterState } from "./power/power.types";
import { PrinterApiFactory } from "./printer-api.factory";
import { PrinterCache } from "@/state/printer.cache";
import { PrinterSocketStore } from "@/state/printer-socket.store";
import { BambuMqttAdapter } from "./bambu/bambu-mqtt.adapter";
import { resolveRefill } from "./bambu/bambu-ams-settings";
import { MoonrakerClient } from "./moonraker/moonraker.client";
import { FileStorageService } from "./file-storage.service";
import { FileAnalysisService } from "./file-analysis.service";
import { PrintJobService } from "./orm/print-job.service";
import { ConflictException } from "@/exceptions/runtime.exceptions";
import {
  inspectBambuPrintProject,
  validateBambuPrintSelection,
  type BambuPrintProject,
} from "./bambu/bambu-print-project";
import { bambuPrintOptionsSchema, type BambuPrintOptions } from "./bambu/bambu-print-options";
import { isConfiguredAmsPrinter, scopedBambuPrintOptions } from "./bambu/bambu-ams-scope";
import { BedClearService } from "./bed-clear.service";
import { BedCheckService, BedCheckBlockedError, B1_BED_CHECK } from "./bed-check/bed-check.service";
import type { BedCheckBlockedResponse, BedCheckPermit } from "./bed-check/bed-check.types";
import { BambuType, type IPrinterApi } from "./printer-api.interface";
import { FileUploadTrackerCache } from "@/state/file-upload-tracker.cache";
import type { DispatchUploadPhase } from "./interfaces/file-upload-tracker.interface";
import { assertPrintFilename } from "./print-filename";
import { SovolBedWarmup } from "./power/sovol-bed-warmup";
import { SovolBedIO, enrolledBeds } from "./power/sovol-bed-io";

export interface PrinterPrintOptions {
  printerId: number;
  printOptions: BambuPrintOptions;
}
export interface PreparePrintJob {
  printerId: number;
  path?: string;
  jobId?: number;
  fileStorageId?: string;
}

export class PowerDispatchService {
  private bedCoordinator?: SovolBedWarmup;
  get sovolBeds() {
    return (this.bedCoordinator ??= new SovolBedWarmup({
      io: new SovolBedIO(() => this.printerCache.listCachedPrinters(true)),
      read: () => this.powerService.readBedConfiguration("sovol-beds"),
      save: (d) => this.powerService.writeBedConfiguration("sovol-beds", d),
      reserve: (id) => this.powerService.reserveBedAllowance(id),
      release: () => this.powerService.writeBedConfiguration("sovol-bed-allowance", null),
      dispatching: (id) =>
        this.powerService.hasSovolDispatch(
          id,
          enrolledBeds.map((b) => b[0]),
          120_000,
        ),
    }));
  }
  private ready?: Promise<void>;
  private ticking = false;
  private executing = new Set<string>();
  private projects = new Map<string, { fingerprint: string; project: BambuPrintProject }>();
  private logger;
  constructor(
    loggerFactory: ILoggerFactory,
    private powerService: PowerService,
    private printerApiFactory: PrinterApiFactory,
    private printerCache: PrinterCache,
    private printerSocketStore: PrinterSocketStore,
    private moonrakerClient: MoonrakerClient,
    private fileStorageService: FileStorageService,
    private fileAnalysisService: FileAnalysisService,
    private printJobService: PrintJobService,
    private bedClearService: BedClearService,
    private bedCheckService: BedCheckService,
    private fileUploadTrackerCache?: FileUploadTrackerCache,
  ) {
    this.logger = loggerFactory(PowerDispatchService.name);
  }

  initialize() {
    return (this.ready ??= (async () => {
      await this.bedClearService.initialize();
      await this.powerService.initialize({ printerState: (id) => this.printerState(id) });
      this.powerService.claimDueAttempts({ startup: true });
    })());
  }

  async setEnabled(enabled: boolean) {
    await this.initialize();
    return this.powerService.setEnabled(enabled);
  }

  async printerState(id: number): Promise<PowerPrinterState> {
    let printer;
    try {
      printer = this.printerCache.getCachedPrinterOrThrow(id);
    } catch {
      return { exists: false, enabled: false, busy: true, connected: false };
    }
    const socket = this.printerSocketStore.getPrinterSocket(id) as any;
    const fresh = !!socket?.lastMessageReceivedTimestamp && Date.now() - socket.lastMessageReceivedTimestamp < 45000;
    const connected = socket?.apiState === "responding" && fresh;
    const base = {
      exists: true,
      enabled: printer.enabled,
      printerType: printer.printerType,
      name: printer.name,
      identity: JSON.stringify(this.snapshot(id)),
      connected,
    };
    if (!connected) return { ...base, busy: true };
    if (printer.printerType === 3) {
      const state = socket.getLastState();
      const busy = ["RUNNING", "PRINTING", "PREPARE", "PREPARING", "SLICING", "PAUSE", "PAUSED"].includes(
        state?.gcode_state,
      );
      if (!busy && !["IDLE", "FINISH", "FAILED"].includes(state?.gcode_state))
        return { ...base, connected: false, busy: true };
      const hot =
        Number(state?.nozzle_target_temper) >= 150 &&
        Number(state?.nozzle_temper) >= Number(state.nozzle_target_temper) - 5;
      const bed = !Number(state?.bed_target_temper) || Number(state?.bed_temper) >= Number(state.bed_target_temper) - 3;
      const thermalReady =
        ["RUNNING", "PRINTING"].includes(state?.gcode_state) && Number(state?.layer_num) > 0 && hot && bed;
      return { ...base, busy, thermalReady };
    }
    if (printer.printerType === 1) {
      const s = socket.printerObjects?.status;
      if (!s?.print_stats || s.webhooks?.state !== "ready") return { ...base, connected: false, busy: true };
      const busy = ["printing", "paused"].includes(s.print_stats.state);
      const hot = s.extruder?.target >= 150 && s.extruder?.temperature >= s.extruder.target - 5;
      const bed = !s.heater_bed?.target || s.heater_bed?.temperature >= s.heater_bed.target - 3;
      return {
        ...base,
        busy,
        thermalReady: s.print_stats.state === "printing" && s.print_stats.filament_used > 20 && hot && bed,
      };
    }
    return { ...base, busy: true };
  }

  private snapshot(id: number) {
    const p = this.printerCache.getCachedPrinterOrThrow(id);
    return { printerType: p.printerType, printerURL: p.printerURL, username: p.username ?? null };
  }

  private selectedPrinterIds(ids: number[]) {
    if (
      !Array.isArray(ids) ||
      !ids.length ||
      ids.length > 100 ||
      ids.some((id) => !Number.isInteger(id) || id < 1) ||
      new Set(ids).size !== ids.length
    )
      throw new ConflictException("Select valid, distinct printers for the batch.");
    return ids;
  }

  private optionsFor(ids: number[], options: PrinterPrintOptions[]) {
    const result = new Map<number, BambuPrintOptions>();
    const seen = new Set<number>();
    for (const selection of options) {
      if (!ids.includes(selection.printerId) || seen.has(selection.printerId))
        throw new ConflictException("Filament selections must belong to distinct printers in this batch.");
      seen.add(selection.printerId);
      const selected = this.printOptionsFor(selection.printerId, selection.printOptions);
      if (selected) result.set(selection.printerId, selected);
    }
    return result;
  }

  private printOptionsFor(printerId: number, options?: BambuPrintOptions) {
    const printer = this.printerCache.getCachedPrinterOrThrow(printerId);
    return scopedBambuPrintOptions(options, isConfiguredAmsPrinter(printer), printer.name);
  }

  private async project(localPath: string, serial: string) {
    const info = await stat(localPath);
    const fingerprint = `${serial}:${info.size}:${info.mtimeMs}`;
    const previous = this.projects.get(localPath);
    if (previous?.fingerprint === fingerprint) return previous.project;
    const project = inspectBambuPrintProject(localPath, serial);
    if (this.projects.size >= 100) this.projects.delete(this.projects.keys().next().value!);
    this.projects.set(localPath, { fingerprint, project });
    return project;
  }

  private async prepareSelection(printerId: number, localPath: string, printOptions?: BambuPrintOptions) {
    const printer = this.printerCache.getCachedPrinterOrThrow(printerId);
    if (!isConfiguredAmsPrinter(printer)) return undefined;
    const socket = this.printerSocketStore.getPrinterSocket(printerId);
    if (!(socket instanceof BambuMqttAdapter)) throw new ConflictException(`${printer.name} is disconnected.`);
    const project = await this.project(localPath, printer.username!);
    if (!project.filaments?.length || !project.filamentCount)
      throw new ConflictException(
        `${printer.name}: the sliced plate has no readable filament assignments. Re-export the sliced plate from Bambu Studio or OrcaSlicer.`,
      );
    const ams = await socket.getAmsStatus();
    return {
      printerId,
      name: printer.name,
      filaments: project.filaments,
      filamentCount: project.filamentCount,
      ams,
      printOptions,
    };
  }

  async prepareUpload(printerIds: number[], file: Express.Multer.File) {
    assertPrintFilename(file.originalname);
    const ids = this.selectedPrinterIds(printerIds);
    const printers = await Promise.all(ids.map((id) => this.prepareSelection(id, file.path)));
    return { printers: printers.filter((value) => value !== undefined) };
  }

  async checkPrintFilenames(jobs: PreparePrintJob[]) {
    this.selectedPrinterIds(jobs.map((job) => job.printerId));
    for (const job of jobs) {
      if (job.jobId !== undefined) {
        const record = await this.printJobService.getJobByIdOrFail(job.jobId);
        if (record.printerId != null && record.printerId !== job.printerId)
          throw new ConflictException("The selected job belongs to another printer.");
        assertPrintFilename(record.fileName);
      } else if (job.fileStorageId !== undefined) {
        const metadata = await this.fileStorageService.loadMetadata(job.fileStorageId);
        const fileName = metadata?._originalFileName || metadata?.fileName;
        if (!fileName)
          throw new ConflictException("The original filename is missing. Re-upload the file before printing.");
        assertPrintFilename(fileName);
      } else if (job.path !== undefined) {
        assertPrintFilename(job.path);
      }
    }
  }

  async prepareJobs(jobs: PreparePrintJob[]) {
    this.selectedPrinterIds(jobs.map((job) => job.printerId));
    const prepared = [];
    for (const job of jobs) {
      const printer = this.printerCache.getCachedPrinterOrThrow(job.printerId);
      if (!isConfiguredAmsPrinter(printer)) continue;
      if (job.jobId) {
        const record = await this.printJobService.getJobByIdOrFail(job.jobId);
        if (record.printerId && record.printerId !== job.printerId)
          throw new ConflictException("The selected job belongs to another printer.");
        if (!record.fileStorageId) throw new ConflictException("The job has no retained print file.");
        const saved = bambuPrintOptionsSchema.safeParse((record.metadata as any)?.bambuPrintOptions);
        prepared.push(
          await this.prepareSelection(
            job.printerId,
            this.fileStorageService.getFilePath(record.fileStorageId),
            saved.success ? saved.data : undefined,
          ),
        );
      } else if (job.fileStorageId) {
        prepared.push(
          await this.prepareSelection(job.printerId, this.fileStorageService.getFilePath(job.fileStorageId)),
        );
      } else if (job.path) {
        const directory = await mkdtemp(join(tmpdir(), "fdmm-ams-preview-"));
        try {
          const response = await this.printerApiFactory.getById(job.printerId).downloadFile(job.path);
          const localPath = join(directory, "project.3mf");
          await pipeline(response.data as any, createWriteStream(localPath));
          prepared.push(await this.prepareSelection(job.printerId, localPath));
        } finally {
          await rm(directory, { recursive: true, force: true });
        }
      } else throw new ConflictException("Choose a stored job or printer file for filament selection.");
    }
    return { printers: prepared.filter((value) => value !== undefined) };
  }

  private async preflight(job: PowerJobInput) {
    assertPrintFilename(job.fileName);
    if (job.remotePath) assertPrintFilename(job.remotePath);
    await this.bedClearService.assertCanStart(job.printerId);
    const p = this.printerCache.getCachedPrinterOrThrow(job.printerId);
    let printOptions = this.printOptionsFor(job.printerId, job.printOptions);
    if (!p.enabled) throw new ConflictException(`${p.name} is disabled.`);
    if (job.sourceJobId) {
      const source = await this.printJobService.getJobByIdOrFail(job.sourceJobId);
      assertPrintFilename(source.fileName);
      if (source.printerId !== job.printerId || basename(source.fileName) !== job.fileName)
        throw new ConflictException("The queued job assignment or file changed. Nothing was started.");
    }
    if (job.printerSnapshot && JSON.stringify(this.snapshot(job.printerId)) !== JSON.stringify(job.printerSnapshot))
      throw new ConflictException(
        `${p.name}'s connection settings changed after this job was scheduled. Nothing was started.`,
      );
    if (p.printerType === 3) {
      const socket = this.printerSocketStore.getPrinterSocket(p.id);
      if (!(socket instanceof BambuMqttAdapter)) throw new ConflictException(`${p.name} is disconnected.`);
      if (isConfiguredAmsPrinter(p)) {
        const ams = await socket.getAmsStatus();
        if (printOptions?.refillKeys) printOptions = resolveRefill(printOptions, ams);
        if (!printOptions && ams.connected)
          throw new ConflictException(`${p.name}: choose AMS or External spool and select filament before printing.`);
        if (printOptions && job.localPath)
          validateBambuPrintSelection(await this.project(job.localPath, p.username!), printOptions, ams);
      }
      await socket.preparePrintStart(printOptions?.amsMapping, printOptions?.filamentSource);
      if (!["IDLE", "FINISH", "FAILED"].includes(socket.getLastState()?.gcode_state ?? ""))
        throw new ConflictException(`${p.name} did not report a verifiable idle state.`);
    } else if (p.printerType === 1) {
      const r = await this.moonrakerClient.getPrinterObjectsQuery<any>(this.printerCache.getLoginDto(p.id), {
        print_stats: [],
        webhooks: [],
        virtual_sdcard: [],
      });
      const s = r.data.result?.status;
      if (s?.webhooks?.state !== "ready") throw new ConflictException(`${p.name}: Klipper is not ready.`);
      if (["printing", "paused"].includes(s.print_stats?.state) || s.virtual_sdcard?.is_active)
        throw new ConflictException(`${p.name} is occupied by a running or paused print.`);
      if (!["standby", "complete", "cancelled", "error"].includes(s.print_stats?.state))
        throw new ConflictException(`${p.name} did not report a verifiable idle state.`);
    } else if (this.powerService.state().meters.some((m) => m.printerId === p.id))
      throw new ConflictException("Metered dispatch currently supports Bambu and Moonraker printers.");
  }

  async upload(
    printerIds: number[],
    file: Express.Multer.File,
    requestKey?: string,
    uploadToken?: string,
    printOptions: PrinterPrintOptions[] = [],
  ) {
    assertPrintFilename(file.originalname);
    await this.initialize();
    const ids = this.selectedPrinterIds(printerIds);
    const selected = this.optionsFor(ids, printOptions);
    const jobs = ids.map((printerId) => ({
      printerId,
      fileName: basename(file.originalname),
      localPath: file.path,
      printerSnapshot: this.snapshot(printerId),
      ...(selected.has(printerId) ? { printOptions: selected.get(printerId) } : {}),
    }));
    return this.submit(jobs, requestKey, uploadToken);
  }

  async stored(
    printerId: number,
    fileStorageId: string,
    fileName: string,
    requestKey?: string,
    sourceJobId?: number,
    printOptions?: BambuPrintOptions,
  ) {
    assertPrintFilename(fileName);
    await this.initialize();
    const selected = printOptions
      ? this.optionsFor([printerId], [{ printerId, printOptions }]).get(printerId)
      : undefined;
    return this.submit(
      [
        {
          printerId,
          fileName: basename(fileName),
          sourceJobId,
          localPath: this.fileStorageService.getFilePath(fileStorageId),
          printerSnapshot: this.snapshot(printerId),
          ...(selected ? { printOptions: selected } : {}),
        },
      ],
      requestKey,
    );
  }

  async cancelSourceJob(sourceJobId: number) {
    await this.initialize();
    const attempts = this.powerService
      .state()
      .attempts.filter((attempt) => attempt.jobs.some((job) => job.sourceJobId === sourceJobId));
    if (
      attempts.some(
        (attempt) =>
          ["uploading", "starting"].includes(attempt.status) ||
          (attempt.status === "uncertain" &&
            this.powerService.state().reservations.some((r) => r.attemptId === attempt.id)),
      )
    )
      throw new ConflictException(
        "This queued job is being sent or its start is uncertain. Check the printer and resolve the attempt before removing it.",
      );
    for (const attempt of attempts)
      if (["blocked", "bed-blocked", "scheduled", "claimed"].includes(attempt.status))
        this.powerService.cancelAttempt(attempt.id, "Cancelled because its queue entry was removed.");
  }

  async remote(jobs: { printerId: number; path: string; printOptions?: BambuPrintOptions }[], requestKey?: string) {
    await this.initialize();
    this.selectedPrinterIds(jobs.map((job) => job.printerId));
    const selected = this.optionsFor(
      jobs.map((job) => job.printerId),
      jobs
        .filter((job) => job.printOptions)
        .map((job) => ({ printerId: job.printerId, printOptions: job.printOptions! })),
    );
    jobs = jobs.map(({ printOptions, ...job }) => ({
      ...job,
      ...(selected.has(job.printerId) ? { printOptions: selected.get(job.printerId) } : {}),
    }));
    const previous = requestKey
      ? this.powerService.state().attempts.find((attempt) => attempt.requestKey === requestKey)
      : undefined;
    if (previous) {
      const signature = (values: { printerId: number; path: string; printOptions?: BambuPrintOptions }[]) =>
        values
          .map((value) => {
            const options = this.printOptionsFor(value.printerId, value.printOptions);
            return JSON.stringify([
              value.printerId,
              value.path,
              options?.filamentSource ?? null,
              options?.amsMapping ?? null,
              options?.refillKeys ?? null,
            ]);
          })
          .sort()
          .join("|");
      if (
        signature(jobs) !==
        signature(
          previous.jobs.map((job) => ({
            printerId: job.printerId,
            path: job.remotePath || job.fileName,
            printOptions: job.printOptions,
          })),
        )
      )
        throw new ConflictException("This request identifier belongs to a different print or filament selection.");
      return this.existingOutcome(previous);
    }
    for (const job of jobs) assertPrintFilename(job.path);
    const directory = await mkdtemp(join(tmpdir(), "fdmm-power-"));
    try {
      const prepared: PowerJobInput[] = [];
      for (const [index, job] of jobs.entries()) {
        const spec = {
          printerId: job.printerId,
          fileName: basename(job.path),
          printerSnapshot: this.snapshot(job.printerId),
          ...(job.printOptions ? { printOptions: job.printOptions } : {}),
        };
        await this.preflight(spec);
        const downloadPath =
          Number(spec.printerSnapshot.printerType) === 1
            ? job.path.split("/").map(encodeURIComponent).join("/")
            : job.path;
        const r = await this.printerApiFactory.getById(job.printerId).downloadFile(downloadPath);
        const localPath = join(directory, `${index}-${basename(job.path)}`);
        await pipeline(r.data as any, createWriteStream(localPath));
        prepared.push({ ...spec, localPath, remotePath: job.path });
      }
      return await this.submit(prepared, requestKey);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  private async submit(jobs: PowerJobInput[], requestKey?: string, uploadToken?: string) {
    // Replayed HTTP requests recover their durable result without re-running a
    // busy-printer check or issuing a second start.
    const previous = requestKey
      ? this.powerService.state().attempts.find((attempt) => attempt.requestKey === requestKey)
      : undefined;
    if (previous) {
      // Preserve the original durable signature only when the current and saved
      // selections normalize to the same flow; file integrity is still checked.
      const replay = jobs.map((job) => {
        const saved = previous.jobs.find((value) => value.printerId === job.printerId);
        const selected = this.printOptionsFor(job.printerId, job.printOptions);
        const original = saved ? this.printOptionsFor(saved.printerId, saved.printOptions) : undefined;
        return saved && JSON.stringify(selected) === JSON.stringify(original)
          ? { ...job, printOptions: saved.printOptions }
          : job;
      });
      return this.existingOutcome(await this.powerService.createAttempt({ jobs: replay, requestKey }));
    }
    // All preflights precede every transfer/start, including unmetered members.
    this.powerService.assertSovolBedAllowsPrint(jobs.map((job) => job.printerId));
    for (const job of jobs) await this.preflight(job);
    const attempt = await this.powerService.createAttempt({ jobs, requestKey: requestKey || randomUUID() });
    if (attempt.status !== "blocked") return this.existingOutcome(attempt);
    let bedPermit: BedCheckPermit | undefined;
    try {
      bedPermit = await this.bedCheckService.checkAttempt(attempt);
    } catch (error) {
      if (error instanceof BedCheckBlockedError) return this.holdForBedCheck(attempt, error);
      throw error;
    }
    const assessment = await this.powerService.admitAttempt(attempt.id);
    if (this.powerService.getAttempt(attempt.id).status === "cancelled")
      return this.existingOutcome(this.powerService.getAttempt(attempt.id));
    if (!assessment.allowed)
      return {
        powerBlocked: true,
        status: "blocked",
        attemptId: attempt.id,
        message: assessment.reason || "Circuit capacity is insufficient.",
        assessment,
      };
    return await this.execute(attempt.id, uploadToken, bedPermit);
  }

  private existingOutcome(attempt: PowerAttempt) {
    if (attempt.status === "bed-blocked" && attempt.bedCheck) return this.bedBlockedOutcome(attempt);
    return {
      attemptId: attempt.id,
      status: attempt.status,
      powerBlocked: attempt.status === "blocked",
      started: attempt.status === "started",
      scheduled: attempt.status === "scheduled",
      message: attempt.reason || "This request already exists; nothing was resent.",
    };
  }

  private bedBlockedOutcome(attempt: PowerAttempt): BedCheckBlockedResponse {
    const hold = attempt.bedCheck!;
    return {
      bedCheckBlocked: true,
      status: "bed-blocked",
      attemptId: attempt.id,
      ...hold,
      fileName: attempt.jobs.find((job) => job.printerId === hold.printerId)!.fileName,
      message: `B1: ${hold.reason} This exact print request was kept; nothing was started.`,
    };
  }

  private async holdForBedCheck(attempt: PowerAttempt, error: BedCheckBlockedError): Promise<BedCheckBlockedResponse> {
    const inspection = error.inspection;
    await this.bedCheckService.retainInspection(inspection.id, attempt.id);
    const held = this.powerService.holdForBedCheck(attempt.id, {
      printerId: inspection.printerId,
      inspectionId: inspection.id,
      result: inspection.result,
      reason: inspection.reason,
    });
    return this.bedBlockedOutcome(held);
  }

  async retryBedCheck(attemptId: string, override?: { inspectionId: string; reason: string; userId?: number }) {
    await this.initialize();
    const attempt = this.powerService.claimBedCheckAttempt(attemptId, override?.inspectionId);
    try {
      // A camera override cannot bypass any manual bed, printer, file, AMS or circuit check.
      for (const job of attempt.jobs) await this.preflight(job);
      await this.verifyFiles(attempt);
      const permit = override
        ? await this.bedCheckService.issueOverride(attempt, override.inspectionId, override.reason, override.userId)
        : undefined;
      return await this.execute(attempt.id, undefined, permit);
    } catch (error) {
      const current = this.powerService.getAttempt(attempt.id);
      if (current.status === "claimed" && attempt.bedCheck)
        this.powerService.holdForBedCheck(attempt.id, attempt.bedCheck);
      throw error;
    }
  }

  private async registerFiles(attempt: PowerAttempt) {
    const cached = new Map<string, { fileStorageId: string; metadata: any }>();
    for (const job of attempt.jobs) {
      if (!job.localPath) continue;
      // A queued job already has a library file and history record. Reuse it.
      if (job.sourceJobId || job.registeredJobId) continue;
      try {
        const key = (job.fileHash || job.localPath) + job.fileName;
        let saved = cached.get(key);
        if (!saved) {
          const analysis = await this.fileAnalysisService.analyzeFile(job.localPath);
          const directory = await mkdtemp(join(tmpdir(), "fdmm-power-library-"));
          let fileStorageId: string;
          try {
            const copied = join(directory, job.fileName);
            await copyFile(job.localPath, copied);
            fileStorageId = await this.fileStorageService.saveFile(
              { path: copied, originalname: job.fileName, size: (await stat(copied)).size } as Express.Multer.File,
              job.fileHash,
            );
          } finally {
            await rm(directory, { recursive: true, force: true });
          }
          await this.fileStorageService.saveMetadata(fileStorageId!, analysis.metadata, job.fileHash, job.fileName);
          saved = { fileStorageId: fileStorageId!, metadata: analysis.metadata };
          cached.set(key, saved);
        }
        const printer = this.printerCache.getCachedPrinterOrThrow(job.printerId);
        const record = await this.printJobService.createPendingJob(
          job.printerId,
          job.fileName,
          saved.metadata,
          printer.name,
          attempt.id,
        );
        const printOptions = this.printOptionsFor(job.printerId, job.printOptions);
        if (printOptions) record.metadata = { ...record.metadata, bambuPrintOptions: printOptions } as any;
        record.fileStorageId = saved.fileStorageId;
        record.fileHash = job.fileHash ?? null;
        await this.printJobService.updateJob(record);
        this.powerService.markJobRegistered(attempt.id, job.printerId, job.fileHash, record.id);
      } catch (error) {
        this.logger.warn(`Power dispatch file metadata could not be saved: ${(error as Error).message}`);
      }
    }
  }

  private async updateSourceJob(job: PowerJobInput, status: "PRINTING" | "FAILED", reason?: string) {
    if (!job.sourceJobId) return;
    try {
      const record = await this.printJobService.getJobByIdOrFail(job.sourceJobId);
      if (record.printerId !== job.printerId) throw new Error("Queued job printer changed.");
      const printOptions = this.printOptionsFor(job.printerId, job.printOptions);
      if (printOptions)
        record.metadata = { ...record.metadata, bambuPrintOptions: printOptions } as typeof record.metadata;
      const oldPosition = record.queuePosition;
      record.queuePosition = null;
      record.status = status;
      record.statusReason = reason ?? null;
      if (status === "PRINTING") {
        record.startedAt = new Date();
        record.endedAt = null;
      } else record.endedAt = new Date();
      await this.printJobService.updateJob(record);
      if (oldPosition !== null && oldPosition !== undefined)
        await this.printJobService.printJobRepository
          .createQueryBuilder()
          .update()
          .set({ queuePosition: () => "queuePosition - 1" })
          .where("printerId = :printerId", { printerId: job.printerId })
          .andWhere("queuePosition > :position", { position: oldPosition })
          .execute();
    } catch (error) {
      this.logger.warn(`Queued job record could not be updated: ${(error as Error).message}`);
    }
  }

  private async verifyFiles(attempt: PowerAttempt) {
    for (const job of attempt.jobs) {
      if (!job.localPath || !job.fileHash)
        throw new ConflictException("The retained print file is missing its integrity record. Nothing was sent.");
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(job.localPath)) hash.update(chunk);
      if (hash.digest("hex") !== job.fileHash)
        throw new ConflictException(
          `${job.fileName}: the retained file changed or is damaged. Nothing was sent; upload it again.`,
        );
    }
  }

  private async execute(id: string, uploadToken?: string, bedPermit?: BedCheckPermit) {
    if (this.executing.has(id)) throw new ConflictException("This batch is already being dispatched.");
    this.executing.add(id);
    let starting = false;
    const printerApis = new Map<number, IPrinterApi>();
    let shadowInspection: Promise<boolean> | undefined;
    let batchId: string | undefined;
    let transferTokens: Record<number, string> = {};
    const phase = (printerId: number, value: DispatchUploadPhase, reason?: string) => {
      if (batchId) this.fileUploadTrackerCache?.updateDispatchPrinter(batchId, printerId, value, reason);
    };
    const batchPhase = (value: DispatchUploadPhase, reason?: string) => {
      for (const job of this.powerService.getAttempt(id).jobs) phase(job.printerId, value, reason);
    };
    try {
      let attempt = this.powerService.getAttempt(id);
      batchId = attempt.requestKey || id;
      transferTokens =
        this.fileUploadTrackerCache?.startDispatchBatch(
          batchId,
          attempt.jobs.map((job) => job.printerId),
          Object.fromEntries(
            attempt.jobs.map((job) => [job.printerId, { originalname: job.fileName, size: job.size ?? 0 }]),
          ),
        ) ?? {};
      for (const job of attempt.jobs) await this.preflight(job);
      await this.verifyFiles(attempt);
      bedPermit = await this.bedCheckService.checkAttempt(attempt, bedPermit);
      this.powerService.markAttempt(id, "uploading");
      // Test-mode evidence does not grant clearance. Capture it while transfers
      // are running, but settle it before any start and recheck enforce mode below.
      if (attempt.jobs.some((job) => job.printerId === B1_BED_CHECK.printerId)) {
        shadowInspection = Promise.resolve()
          .then(() => this.bedCheckService.shadowBeforeStart(attempt))
          .catch((error) => {
            this.logger.warn(
              `B1 test inspection was unavailable: ${error instanceof Error ? error.message : "The diagnostic task failed."}`,
            );
            return true;
          });
      }
      // Reuse each transfer's client for its start so Bambu can use metadata from
      // the exact retained archive instead of downloading the upload a second time.
      let nextJob = 0;
      let failed = false;
      let uploadError: unknown;
      const assertTransferring = () => {
        const current = this.powerService.getAttempt(id);
        if (current.status !== "uploading")
          throw new ConflictException("This print attempt changed during upload. No print was started.");
        if (current.automatic && !this.powerService.isEnabled())
          throw new ConflictException("Circuit power management is disabled. The automatic print was not started.");
      };
      const transfer = async () => {
        while (!failed && nextJob < attempt.jobs.length) {
          const job = attempt.jobs[nextJob++];
          try {
            assertTransferring();
            // A queued transfer may wait behind a slow printer. Revalidate its
            // connection and manual bed state before opening another connection.
            await this.preflight(job);
            assertTransferring();
            if (failed) return;
            if (!job.localPath) throw new Error("Scheduled G-code is missing.");
            phase(job.printerId, "connecting");
            const api = this.printerApiFactory.getById(job.printerId);
            printerApis.set(job.printerId, api);
            const stream = createReadStream(job.localPath);
            try {
              await api.uploadFile({
                stream,
                fileName: job.fileName,
                contentLength: (await stat(job.localPath)).size,
                startPrint: false,
                uploadToken: transferTokens[job.printerId] ?? (attempt.jobs.length === 1 ? uploadToken : undefined),
              });
              phase(job.printerId, "processing");
            } finally {
              stream.destroy();
              await finished(stream, { cleanup: true }).catch(() => {});
            }
          } catch (error) {
            if (!failed) {
              failed = true;
              uploadError = error;
            }
            return;
          }
        }
      };
      // Workers catch their own failure so the whole batch remains reserved until
      // already-active transfers have settled. Never launch more than two.
      await Promise.all(Array.from({ length: Math.min(2, attempt.jobs.length) }, () => transfer()));
      if (failed) throw uploadError;
      await this.registerFiles(attempt);
      if (shadowInspection) phase(B1_BED_CHECK.printerId, "checking-bed");
      const shadowChecked = await shadowInspection;
      batchPhase("checking");
      // Uploads and file analysis can take minutes: verify again after both finish.
      for (const job of attempt.jobs) await this.preflight(job);
      bedPermit = await this.bedCheckService.checkAttempt(attempt, bedPermit);
      const check = await this.powerService.admitAttempt(id);
      if (!check.allowed)
        throw new ConflictException(check.reason || "Circuit capacity changed during upload. No print was started.");
      this.powerService.markAttempt(id, "starting");
      for (const job of attempt.jobs) {
        phase(job.printerId, "starting");
        // An earlier printer may take seconds to acknowledge. Read limits and
        // meters again before every later command, retaining the whole batch hold.
        await this.preflight(job);
        const fresh = await this.powerService.admitAttempt(id);
        if (!fresh.allowed)
          throw new ConflictException(fresh.reason || "Circuit capacity changed before the next print could start.");
        if (job.printerId === B1_BED_CHECK.printerId) {
          bedPermit = await this.bedCheckService.checkAttempt(attempt, bedPermit);
          if (bedPermit || shadowChecked) {
            // Camera analysis can take seconds: check physical printer and circuits again.
            await this.preflight(job);
            const afterCamera = await this.powerService.admitAttempt(id);
            if (!afterCamera.allowed)
              throw new ConflictException(
                afterCamera.reason || "Circuit capacity changed while B1 camera was checked.",
              );
          }
        }
        const api = printerApis.get(job.printerId)!;
        const printOptions = this.printOptionsFor(job.printerId, job.printOptions);
        // Meter/readiness requests can yield while a terminal printer message arrives.
        // Confirm the physical bed again immediately before issuing the command.
        await this.bedClearService.assertCanStart(job.printerId);
        if (job.printerId === B1_BED_CHECK.printerId) await this.bedCheckService.consumePermit(attempt, bedPermit);
        this.bedClearService.assertCanStartNow(job.printerId);
        this.powerService.assertSovolBedAllowsPrint([job.printerId]);
        starting = true;
        phase(job.printerId, "awaiting-confirmation");
        if (printOptions) await api.startPrint(job.fileName, printOptions);
        else await api.startPrint(job.fileName);
        phase(job.printerId, "complete");
        await this.updateSourceJob(job, "PRINTING");
      }
      this.powerService.markAttempt(id, "started");
      return { started: true, status: "started", attemptId: id, message: "Printer accepted the print-start request." };
    } catch (error) {
      const reason = error instanceof Error ? error.message || "Print dispatch failed." : "Print dispatch failed.";
      if (this.powerService.getAttempt(id).status === "cancelled") {
        batchPhase("failed", reason);
        throw error;
      }
      if (!starting && error instanceof BedCheckBlockedError) {
        batchPhase("waiting", reason);
        return this.holdForBedCheck(this.powerService.getAttempt(id), error);
      }
      const current = this.powerService.getAttempt(id);
      if (!starting && current.bedCheck) {
        // A retried camera-held job stays recoverable if an ordinary guard rejects it.
        this.powerService.holdForBedCheck(id, current.bedCheck);
        batchPhase("waiting", reason);
        throw new ConflictException(reason);
      }
      const message = starting
        ? `Print start could not be confirmed. Check the printer before retrying; it may already be printing. ${reason}`
        : reason;
      batchPhase("failed", message);
      const attempt = this.powerService.failAttempt(id, message, starting ? "uncertain" : "failed");
      if (!starting) for (const job of attempt.jobs) await this.updateSourceJob(job, "FAILED", message);
      throw new ConflictException(message);
    } finally {
      // A failed upload must also drain the diagnostic task before this dispatch
      // ends. BambuApi.disconnect closes only this scoped client's FTP connection;
      // the shared MQTT adapter and other printer types are left to their owners.
      await shadowInspection;
      await Promise.allSettled(
        [...printerApis.values()]
          .filter((api) => api.type === BambuType)
          .map(async (api) => {
            try {
              await api.disconnect();
            } catch (error) {
              this.logger.warn(
                `Bambu upload connection cleanup failed: ${error instanceof Error ? error.message : "The scoped FTP client could not be closed."}`,
              );
            }
          }),
      );
      this.executing.delete(id);
    }
  }

  async tick() {
    await this.initialize();
    if (this.ticking) return;
    this.ticking = true;
    try {
      void this.sovolBeds.tick().catch((e) => this.logger.warn("Sovol bed management: " + (e as Error).message));
      await this.powerService.cleanupExpired();
      if (!this.powerService.isEnabled()) return;
      await this.powerService.refreshMeters();
      if (!this.powerService.isEnabled()) return;
      for (const reservation of this.powerService.state().reservations) {
        const state = await this.printerState(reservation.printerId);
        this.powerService.observeWarmup(reservation.printerId, {
          connected: state.connected === true,
          busy: state.busy,
          thermalReady: !!state.thermalReady,
          terminalIdle: state.connected === true && !state.busy,
        });
      }
      for (const attempt of this.powerService.claimDueAttempts()) {
        try {
          for (const job of attempt.jobs) await this.preflight(job);
          const assessment = await this.powerService.admitAttempt(attempt.id);
          if (this.powerService.getAttempt(attempt.id).status === "cancelled") continue;
          if (!assessment.allowed) {
            const reason = `Delayed print cancelled: ${assessment.reason}`;
            this.powerService.failAttempt(attempt.id, reason, "cancelled");
            for (const job of attempt.jobs) await this.updateSourceJob(job, "FAILED", reason);
            continue;
          }
          void this.execute(attempt.id).catch((error) =>
            this.logger.warn(`Delayed print ${attempt.id}: ${(error as Error).message}`),
          );
        } catch (error) {
          if (this.powerService.getAttempt(attempt.id).status !== "cancelled") {
            const reason = `Delayed print cancelled: ${(error as Error).message}`;
            this.powerService.failAttempt(attempt.id, reason, "cancelled");
            for (const job of attempt.jobs) await this.updateSourceJob(job, "FAILED", reason);
          }
        }
      }
    } finally {
      this.ticking = false;
    }
  }
}
