import { createRequire } from "node:module";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, existsSync, readFileSync, statSync } from "node:fs";
import { readFile, writeFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { getMediaPath } from "@/utils/fs.utils";
import { ConflictException, NotFoundException } from "@/exceptions/runtime.exceptions";
import type { ILoggerFactory } from "@/handlers/logger-factory";
import { PrinterCache } from "@/state/printer.cache";
import { PrinterSocketStore } from "@/state/printer-socket.store";
import type { ICameraStreamService } from "@/services/interfaces/camera-stream.service.interface";
import { BedVisionProvider, BED_VISION_REVISION } from "./vision.provider";
import type { PowerAttempt } from "../power/power.types";
import type {
  BedCheckMode,
  BedCheckPermit,
  BedCheckPrinterState,
  BedInspection,
  BedCheckResult,
  BedPolygon,
  BedReference,
} from "./bed-check.types";

const Sqlite = createRequire(import.meta.url)("better-sqlite3");
export const B1_BED_CHECK = Object.freeze({
  printerId: 3,
  name: "B1",
  printerType: 3,
  printerURL: process.env.FDMM_B1_PRINTER_URL ?? "",
  cameraId: 8,
  streamURL: process.env.FDMM_B1_STREAM_URL ?? "",
  snapshotURL: process.env.FDMM_B1_SNAPSHOT_URL ?? "",
});
const hash = (input: string | Buffer) => createHash("sha256").update(input).digest("hex");
const MAX_FRAME_BYTES = 2 * 1024 * 1024;
const PERMIT_MS = 30000;
interface StoredReference extends BedReference {
  identity: string | null;
  imageHash: string | null;
}
interface Settings {
  mode: BedCheckMode;
  revision: string;
  referenceId: string | null;
  identity: string | null;
  coverageValidated: boolean;
  referenceCapturedAt?: string;
  references: StoredReference[];
  bedPolygon: BedPolygon | null;
  detectorRevision: string;
}
interface Override {
  id: string;
  attemptId: string;
  inspectionId: string;
  fingerprint: string;
  configuration: string;
  expiresAt: number;
  usedAt: number | null;
  userId: number | null;
  reason: string;
}
export interface BedCheckInitializeOptions {
  basePath?: string;
  now?: () => number;
  capture?: () => Promise<Buffer>;
  frameDelayMs?: number;
}

export class BedCheckBlockedError extends Error {
  constructor(public readonly inspection: BedInspection) {
    super(
      `B1: ${inspection.result === "occupied" ? "clear the print bed before printing" : "the camera could not verify an empty print bed"}. ${inspection.reason}`,
    );
    this.name = "BedCheckBlockedError";
  }
}

/** B1-only pilot. Default test mode never changes dispatch decisions. */
export class BedCheckService {
  private db: any;
  private directory = "";
  private now: () => number = Date.now;
  private captureFrame: () => Promise<Buffer> = () => this.fetchFrame();
  private frameDelayMs = 300;
  private inspecting = false;
  private readonly logger;

  constructor(
    loggerFactory: ILoggerFactory,
    private readonly printerCache: PrinterCache,
    private readonly cameraStreamService: ICameraStreamService,
    private readonly bedVisionProvider: BedVisionProvider,
    private readonly printerSocketStore: PrinterSocketStore | undefined = undefined,
  ) {
    this.logger = loggerFactory(BedCheckService.name);
  }

  async initialize(options: BedCheckInitializeOptions = {}): Promise<void> {
    if (this.db) return;
    this.directory = options.basePath || join(getMediaPath(), "bed-check");
    this.now = options.now || Date.now;
    this.captureFrame = options.capture || (() => this.fetchFrame());
    this.frameDelayMs = options.frameDelayMs ?? 300;
    mkdirSync(join(this.directory, "images"), { recursive: true, mode: 0o700 });
    const database = new Sqlite(join(this.directory, "bed-check.sqlite"));
    try {
      database.pragma("journal_mode = WAL");
      database.pragma("synchronous = FULL");
      database.pragma("busy_timeout = 5000");
      database.exec(`CREATE TABLE IF NOT EXISTS settings(id INTEGER PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS inspections(id TEXT PRIMARY KEY, createdAt INTEGER NOT NULL, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY AUTOINCREMENT, createdAt INTEGER NOT NULL, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS overrides(id TEXT PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS inspection_holds(attemptId TEXT PRIMARY KEY, inspectionId TEXT NOT NULL, updatedAt INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS reference_evidence(id TEXT PRIMARY KEY, data TEXT NOT NULL);`);
      database.prepare("INSERT OR IGNORE INTO settings(id,data) VALUES(1,?)").run(
        JSON.stringify({
          mode: "test",
          revision: randomUUID(),
          referenceId: null,
          identity: null,
          coverageValidated: false,
        }),
      );
      this.db = database;
      this.migrateSettings();
      for (const reference of this.settings().references)
        this.db
          .prepare("INSERT OR IGNORE INTO reference_evidence(id,data) VALUES(?,?)")
          .run(reference.id, JSON.stringify(reference));
    } catch (error) {
      database.close();
      this.db = undefined;
      throw error;
    }
  }

  close(): void {
    this.db?.close();
    this.db = undefined;
  }
  private settings(): Settings {
    return JSON.parse(this.db.prepare("SELECT data FROM settings WHERE id=1").get().data);
  }
  private saveSettings(settings: Settings): void {
    this.db.prepare("UPDATE settings SET data=? WHERE id=1").run(JSON.stringify(settings));
  }
  private migrateSettings(): void {
    const settings = this.settings();
    if (
      Array.isArray(settings.references) &&
      Object.hasOwn(settings, "bedPolygon") &&
      settings.detectorRevision === BED_VISION_REVISION
    )
      return;
    if (!Array.isArray(settings.references)) {
      const id = settings.referenceId;
      let imageHash: string | null = null;
      if (id && existsSync(this.referencePath(id)) && statSync(this.referencePath(id)).size <= MAX_FRAME_BYTES) {
        imageHash = hash(readFileSync(this.referencePath(id)));
      }
      settings.references = id
        ? [
            {
              id,
              label: "Reference 1",
              capturedAt: settings.referenceCapturedAt || new Date(0).toISOString(),
              identity: settings.identity,
              imageHash,
            },
          ]
        : [];
    }
    if (settings.references.length > 5)
      throw new Error("B1 has too many saved bed references. Restore a valid calibration configuration.");
    settings.bedPolygon ??= null;
    settings.detectorRevision = BED_VISION_REVISION;
    settings.coverageValidated = false;
    settings.mode = "test";
    settings.revision = randomUUID();
    this.saveSettings(settings);
    this.audit("calibration-migrated", {
      detectorRevision: BED_VISION_REVISION,
      referenceIds: settings.references.map((reference) => reference.id),
    });
  }
  private audit(action: string, data: Record<string, unknown> = {}): void {
    this.db
      .prepare("INSERT INTO audit(createdAt,data) VALUES(?,?)")
      .run(this.now(), JSON.stringify({ action, ...data }));
    this.db.prepare("DELETE FROM audit WHERE id NOT IN (SELECT id FROM audit ORDER BY id DESC LIMIT 2000)").run();
  }
  private referencePath(id: string): string {
    return join(this.directory, "images", `reference-${id}.jpg`);
  }
  private framePath(id: string, index = 0): string {
    return join(this.directory, "images", `inspection-${id}-${index}.jpg`);
  }
  private differencePath(id: string): string {
    return join(this.directory, "images", `inspection-${id}-difference.jpg`);
  }
  private assertPilot(printerId: number): void {
    if (printerId !== B1_BED_CHECK.printerId)
      throw new NotFoundException("Camera bed checks are available only for the B1 pilot.");
  }

  private async identity(): Promise<{ fingerprint: string; reason: string | null }> {
    try {
      const printer = this.printerCache.getCachedPrinterOrThrow(B1_BED_CHECK.printerId);
      const cameras = await this.cameraStreamService.list();
      const camera = cameras.find((value) => value.id === B1_BED_CHECK.cameraId);
      const snapshot = {
        printerId: printer.id,
        name: printer.name,
        printerType: printer.printerType,
        printerURL: printer.printerURL,
        serial: printer.username || "",
        cameraId: camera?.id,
        cameraPrinterId: camera?.printerId,
        streamURL: camera?.streamURL,
        rotation: camera?.rotationClockwise,
        flipHorizontal: camera?.flipHorizontal,
        flipVertical: camera?.flipVertical,
      };
      const valid =
        !!B1_BED_CHECK.printerURL &&
        !!B1_BED_CHECK.streamURL &&
        !!B1_BED_CHECK.snapshotURL &&
        printer.name === B1_BED_CHECK.name &&
        printer.printerType === B1_BED_CHECK.printerType &&
        printer.printerURL === B1_BED_CHECK.printerURL &&
        printer.username?.startsWith("01P") &&
        camera?.printerId === B1_BED_CHECK.printerId &&
        camera?.streamURL === B1_BED_CHECK.streamURL;
      return {
        fingerprint: hash(JSON.stringify(snapshot)),
        reason: valid
          ? null
          : "B1 printer or camera identity changed. Recheck its connection and calibration; no other printer is eligible.",
      };
    } catch {
      return { fingerprint: "unavailable", reason: "B1 printer or its assigned camera is unavailable." };
    }
  }

  private configuration(settings: Settings, identity: string): string {
    return hash(
      JSON.stringify([
        BED_VISION_REVISION,
        settings.revision,
        settings.references,
        settings.bedPolygon,
        settings.referenceId,
        settings.identity,
        settings.mode,
        settings.coverageValidated,
        identity,
      ]),
    );
  }
  private validRegion(polygon: unknown): polygon is BedPolygon {
    if (
      !Array.isArray(polygon) ||
      polygon.length !== 4 ||
      polygon.some(
        (point) =>
          !Array.isArray(point) ||
          point.length !== 2 ||
          point.some((value) => typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1),
      )
    )
      return false;
    let sign = 0;
    let twiceArea = 0;
    for (let index = 0; index < 4; index++) {
      const a = polygon[index],
        b = polygon[(index + 1) % 4],
        c = polygon[(index + 2) % 4];
      const cross = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
      if (Math.abs(cross) <= 1e-9 || (sign && Math.sign(cross) !== sign)) return false;
      sign = Math.sign(cross);
      twiceArea += a[0] * b[1] - a[1] * b[0];
    }
    return Math.abs(twiceArea) / 2 >= 0.08 - 1e-9;
  }
  private calibrated(settings: Settings, identity: string): boolean {
    return (
      settings.references.length > 0 &&
      settings.identity === identity &&
      settings.references.every(
        (reference) => reference.identity === identity && !!reference.imageHash && this.referenceIntact(reference),
      )
    );
  }
  private referenceIntact(reference: StoredReference): boolean {
    try {
      const path = this.referencePath(reference.id);
      return statSync(path).size <= MAX_FRAME_BYTES && hash(readFileSync(path)) === reference.imageHash;
    } catch {
      return false;
    }
  }
  private resetCalibrationApproval(settings: Settings): void {
    settings.coverageValidated = false;
    settings.mode = "test";
    settings.revision = randomUUID();
  }
  private label(value: string | undefined, fallback: string): string {
    const label = value === undefined ? fallback : value.trim();
    if (!label || label.length > 80)
      throw new ConflictException("Reference labels must contain between 1 and 80 characters.");
    return label;
  }
  private assertCalibrationIdle(): void {
    // Existing four-argument local doubles remain supported; production DI supplies the store.
    if (!this.printerSocketStore) return;
    const socket = this.printerSocketStore.getPrinterSocket(B1_BED_CHECK.printerId) as any;
    const timestamp = socket?.lastMessageReceivedTimestamp;
    const state = socket?.getLastState?.()?.gcode_state;
    if (
      socket?.apiState !== "responding" ||
      !Number.isFinite(timestamp) ||
      timestamp <= 0 ||
      this.now() - timestamp > 45000 ||
      timestamp > this.now() + 5000
    ) {
      throw new ConflictException("Wait for fresh B1 idle or stopped status before capturing an empty-bed reference.");
    }
    if (!["IDLE", "FINISH", "FINISHED", "FAILED", "ERROR", "CANCELLED", "CANCELED", "STOPPED"].includes(state)) {
      throw new ConflictException(
        "B1 is printing, paused, preparing, or its status is unknown. Capture an empty-bed reference after the print has stopped.",
      );
    }
  }
  private latest(): BedInspection | null {
    const row = this.db.prepare("SELECT data FROM inspections ORDER BY createdAt DESC,rowid DESC LIMIT 1").get();
    return row ? JSON.parse(row.data) : null;
  }
  private inspection(id: string): BedInspection {
    const row = this.db.prepare("SELECT data FROM inspections WHERE id=?").get(id);
    if (!row) throw new NotFoundException("This B1 camera inspection is no longer available.");
    return JSON.parse(row.data);
  }
  private fingerprint(attempt: PowerAttempt): string {
    return hash(
      JSON.stringify([
        attempt.id,
        attempt.requestKey,
        attempt.jobs.map((job) => [
          job.printerId,
          job.fileName,
          job.fileHash,
          job.size,
          job.printerSnapshot,
          job.sourceJobId,
          job.printOptions,
        ]),
      ]),
    );
  }

  private async fetchFrame(): Promise<Buffer> {
    const response = await fetch(B1_BED_CHECK.snapshotURL, {
      redirect: "error",
      signal: AbortSignal.timeout(6000),
      headers: { Accept: "image/jpeg", "Cache-Control": "no-cache, no-store", Pragma: "no-cache" },
      cache: "no-store",
    });
    if (!response.ok || !response.headers.get("content-type")?.toLowerCase().includes("image/jpeg"))
      throw new Error("B1 camera did not return a current JPEG image.");
    const reader = response.body?.getReader();
    if (!reader) throw new Error("B1 camera returned an empty image.");
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      for (;;) {
        const value = await reader.read();
        if (value.done) break;
        size += value.value.length;
        if (size > MAX_FRAME_BYTES) throw new Error("B1 camera image exceeded the supported size.");
        chunks.push(Buffer.from(value.value));
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    const frame = Buffer.concat(chunks);
    if (frame.length < 100 || frame[0] !== 0xff || frame[1] !== 0xd8)
      throw new Error("B1 camera returned an invalid JPEG image.");
    return frame;
  }

  private async frames(): Promise<Buffer[]> {
    const frames: Buffer[] = [];
    for (let index = 0; index < 3; index++) {
      if (index && this.frameDelayMs) await delay(this.frameDelayMs);
      const frame = await this.captureFrame();
      if (
        !Buffer.isBuffer(frame) ||
        frame.length < 100 ||
        frame.length > MAX_FRAME_BYTES ||
        frame[0] !== 0xff ||
        frame[1] !== 0xd8
      )
        throw new Error("B1 camera returned an invalid JPEG image.");
      frames.push(frame);
    }
    return frames;
  }

  async state(attempts: PowerAttempt[] = []): Promise<{ printers: BedCheckPrinterState[] }> {
    await this.initialize();
    const settings = this.settings();
    const identity = await this.identity();
    const provider = this.bedVisionProvider.readiness();
    const calibrated = this.calibrated(settings, identity.fingerprint);
    const hasRegion = this.validRegion(settings.bedPolygon);
    const ready = !identity.reason && calibrated && provider.configured && hasRegion && settings.coverageValidated;
    const latest = this.latest();
    const configuration = this.configuration(settings, identity.fingerprint);
    const reason =
      identity.reason ||
      (!calibrated
        ? "Capture the physically cleared B1 bed as its reference."
        : !provider.configured
          ? provider.reason || "The image analyzer is unavailable."
          : !hasRegion
            ? "Draw the B1 build-plate region before validating coverage."
            : !settings.coverageValidated
              ? "Full-bed coverage and object-position tests have not yet been validated. Automatic clearance remains inconclusive."
              : null);
    return {
      printers: [
        {
          printerId: B1_BED_CHECK.printerId,
          name: "B1",
          mode: settings.mode,
          calibrated,
          coverageValidated: settings.coverageValidated,
          ready,
          readinessReason: reason,
          latestInspection: latest,
          bedPolygon: settings.bedPolygon,
          references: settings.references.map(({ id, label, capturedAt }) => ({ id, label, capturedAt })),
          configuration,
          blockedAttempts: attempts
            .filter(
              (attempt) => attempt.status === "bed-blocked" && attempt.bedCheck?.printerId === B1_BED_CHECK.printerId,
            )
            .map((attempt) => {
              const inspection = this.inspection(attempt.bedCheck!.inspectionId);
              return {
                attemptId: attempt.id,
                inspectionId: inspection.id,
                printerId: B1_BED_CHECK.printerId,
                createdAt: attempt.createdAt,
                fileName: attempt.jobs.find((job) => job.printerId === B1_BED_CHECK.printerId)!.fileName,
                status: "bed-blocked",
                result: inspection.result,
                reason: inspection.reason,
                canOverride:
                  settings.mode === "enforce" &&
                  !identity.reason &&
                  inspection.configuration === configuration &&
                  latest?.id === inspection.id &&
                  this.now() - Date.parse(inspection.capturedAt) < 5 * 60000,
                jobs: attempt.jobs.map((job) => ({ printerId: job.printerId, fileName: job.fileName })),
              };
            }),
        },
      ],
    };
  }

  async setMode(printerId: number, mode: BedCheckMode, userId?: number): Promise<void> {
    this.assertPilot(printerId);
    await this.initialize();
    if (mode !== "test" && mode !== "enforce") throw new ConflictException("Choose test or enforce mode.");
    const identity = await this.identity();
    if (identity.reason) throw new ConflictException(identity.reason);
    const settings = this.settings();
    settings.mode = mode;
    settings.revision = randomUUID();
    this.saveSettings(settings);
    this.audit("mode", { mode, userId: userId ?? null });
  }

  async calibrate(printerId: number, userId?: number, label?: string): Promise<void> {
    this.assertPilot(printerId);
    await this.initialize();
    if (this.inspecting) throw new ConflictException("A B1 image check is already in progress.");
    const configurationRevision = this.settings().revision;
    if (this.settings().references.length >= 5)
      throw new ConflictException(
        "B1 supports at most five empty-bed references. Remove one before capturing another.",
      );
    this.label(label, "Reference");
    this.inspecting = true;
    try {
      const identity = await this.identity();
      if (identity.reason) throw new ConflictException(identity.reason);
      this.assertCalibrationIdle();
      const frames = await this.frames();
      if (new Set(frames.map(hash)).size === 1)
        throw new ConflictException(
          "B1 returned identical frames. A static or stale camera feed cannot provide a fresh empty-bed reference.",
        );
      const after = await this.identity();
      if (after.reason || after.fingerprint !== identity.fingerprint)
        throw new ConflictException("B1 camera identity changed during calibration.");
      this.assertCalibrationIdle();
      if (this.settings().revision !== configurationRevision)
        throw new ConflictException("B1 calibration changed during reference capture. Review it and try again.");
      await this.saveReference(
        frames[0],
        new Date(this.now()).toISOString(),
        identity.fingerprint,
        userId,
        "fresh-physical-confirmation",
        label,
      );
    } finally {
      this.inspecting = false;
    }
  }

  /** Local maintenance import only; never exposed as an HTTP upload or empty-bed inference. */
  async importReference(
    printerId: number,
    frame: Buffer,
    capturedAt: string,
    userId?: number,
    label?: string,
  ): Promise<void> {
    this.assertPilot(printerId);
    await this.initialize();
    if (this.inspecting) throw new ConflictException("A B1 image check is already in progress.");
    const timestamp = Date.parse(capturedAt);
    if (
      !Number.isFinite(timestamp) ||
      timestamp > this.now() + 60000 ||
      !Buffer.isBuffer(frame) ||
      frame.length < 100 ||
      frame.length > MAX_FRAME_BYTES ||
      frame[0] !== 0xff ||
      frame[1] !== 0xd8
    )
      throw new ConflictException("Import a valid, previously confirmed B1 JPEG and its original capture timestamp.");
    this.inspecting = true;
    try {
      const identity = await this.identity();
      if (identity.reason) throw new ConflictException(identity.reason);
      await this.saveReference(
        frame,
        new Date(timestamp).toISOString(),
        identity.fingerprint,
        userId,
        "previously-confirmed-capture",
        label,
      );
    } finally {
      this.inspecting = false;
    }
  }

  private async saveReference(
    frame: Buffer,
    capturedAt: string,
    identity: string,
    userId: number | undefined,
    provenance: string,
    label?: string,
  ): Promise<void> {
    const settings = this.settings();
    const revision = settings.revision;
    if (settings.references.length >= 5)
      throw new ConflictException(
        "B1 supports at most five empty-bed references. Remove one before capturing another.",
      );
    if (settings.references.some((reference) => reference.identity !== identity))
      throw new ConflictException(
        "B1 camera identity changed. Remove its previous references before calibrating the new view.",
      );
    const reference: StoredReference = {
      id: randomUUID(),
      label: this.label(label, `Reference ${settings.references.length + 1}`),
      capturedAt,
      identity,
      imageHash: hash(frame),
    };
    await writeFile(this.referencePath(reference.id), frame, { mode: 0o600 });
    if (this.settings().revision !== revision) {
      await unlink(this.referencePath(reference.id)).catch(() => {});
      throw new ConflictException("B1 calibration changed while its reference was saved. Review it and try again.");
    }
    settings.references.push(reference);
    settings.identity = identity;
    settings.referenceId = settings.references[0].id;
    settings.referenceCapturedAt = settings.references[0].capturedAt;
    this.resetCalibrationApproval(settings);
    this.db.transaction(() => {
      this.saveSettings(settings);
      this.db
        .prepare("INSERT INTO reference_evidence(id,data) VALUES(?,?)")
        .run(reference.id, JSON.stringify(reference));
      this.audit("calibrate", {
        referenceId: reference.id,
        label: reference.label,
        imageHash: reference.imageHash,
        capturedAt,
        provenance,
        confirmEmpty: true,
        coverageValidated: false,
        userId: userId ?? null,
      });
    })();
  }

  async setRegion(printerId: number, bedPolygon: BedPolygon, userId?: number): Promise<void> {
    this.assertPilot(printerId);
    await this.initialize();
    if (!this.validRegion(bedPolygon))
      throw new ConflictException(
        "Draw four distinct corners in order around a convex bed region covering at least 8% of the image.",
      );
    const identity = await this.identity();
    if (identity.reason) throw new ConflictException(identity.reason);
    const settings = this.settings();
    settings.bedPolygon = bedPolygon.map(([x, y]) => [x, y]);
    this.resetCalibrationApproval(settings);
    this.saveSettings(settings);
    this.audit("region", { bedPolygon: settings.bedPolygon, coverageValidated: false, userId: userId ?? null });
  }

  async renameReference(printerId: number, referenceId: string, label: string, userId?: number): Promise<void> {
    this.assertPilot(printerId);
    await this.initialize();
    const identity = await this.identity();
    if (identity.reason) throw new ConflictException(identity.reason);
    const settings = this.settings();
    const reference = settings.references.find((reference) => reference.id === referenceId);
    if (!reference) throw new NotFoundException("This B1 reference is no longer in its calibration.");
    reference.label = this.label(label, "");
    this.resetCalibrationApproval(settings);
    this.db.transaction(() => {
      this.saveSettings(settings);
      this.db.prepare("UPDATE reference_evidence SET data=? WHERE id=?").run(JSON.stringify(reference), referenceId);
      this.audit("reference-renamed", { referenceId, label: reference.label, userId: userId ?? null });
    })();
  }

  async deleteReference(printerId: number, referenceId: string, userId?: number): Promise<void> {
    this.assertPilot(printerId);
    await this.initialize();
    const identity = await this.identity();
    if (identity.reason) throw new ConflictException(identity.reason);
    const settings = this.settings();
    if (!settings.references.some((reference) => reference.id === referenceId))
      throw new NotFoundException("This B1 reference is no longer in its calibration.");
    settings.references = settings.references.filter((reference) => reference.id !== referenceId);
    settings.referenceId = settings.references[0]?.id || null;
    settings.referenceCapturedAt = settings.references[0]?.capturedAt;
    settings.identity = settings.references[0]?.identity || null;
    this.resetCalibrationApproval(settings);
    this.saveSettings(settings);
    this.audit("reference-deleted", { referenceId, userId: userId ?? null });
    await this.pruneReferences();
  }

  async approveCoverage(
    printerId: number,
    approval: { configuration: string; confirmFullBedVisible: boolean; confirmPositionTests: boolean },
    userId?: number,
  ): Promise<void> {
    this.assertPilot(printerId);
    await this.initialize();
    if (approval.confirmFullBedVisible !== true || approval.confirmPositionTests !== true)
      throw new ConflictException(
        "Confirm the complete bed is visible and position tests were performed before validating coverage.",
      );
    const identity = await this.identity();
    if (identity.reason) throw new ConflictException(identity.reason);
    const settings = this.settings();
    const configuration = this.configuration(settings, identity.fingerprint);
    if (approval.configuration !== configuration)
      throw new ConflictException(
        "B1 calibration changed. Review the current references and region before confirming coverage.",
      );
    if (!this.calibrated(settings, identity.fingerprint) || !this.validRegion(settings.bedPolygon))
      throw new ConflictException(
        "B1 needs valid empty-bed references and a four-corner bed region before coverage can be confirmed.",
      );
    settings.coverageValidated = true;
    settings.mode = "test";
    settings.revision = randomUUID();
    this.saveSettings(settings);
    this.audit("coverage-approved", {
      configuration,
      bedPolygon: settings.bedPolygon,
      referenceIds: settings.references.map((reference) => reference.id),
      confirmFullBedVisible: true,
      confirmPositionTests: true,
      approvalType: "operator-attestation",
      userId: userId ?? null,
    });
  }

  async inspect(printerId: number, userId?: number): Promise<BedInspection> {
    this.assertPilot(printerId);
    await this.initialize();
    if (this.inspecting)
      throw new ConflictException("A B1 image check is already in progress. Try again when it finishes.");
    this.inspecting = true;
    const settings = this.settings();
    const identity = await this.identity();
    const started = this.now();
    const id = randomUUID();
    let frames: Buffer[] = [];
    let decision: {
      result: BedCheckResult;
      reason: string;
      provider: string;
      confidence?: number;
      metrics?: Record<string, unknown>;
      selectedReferenceId?: string | null;
      debugImage?: Buffer;
    } = {
      result: "unavailable",
      reason: "B1 camera inspection could not run.",
      provider: "unavailable",
    };
    try {
      if (identity.reason) throw new Error(identity.reason);
      frames = await this.frames();
      if (!this.calibrated(settings, identity.fingerprint)) {
        decision = {
          result: "inconclusive",
          reason: "B1 needs a current empty-bed reference before its camera can verify clearance.",
          provider: "reference-required",
        };
      } else if (new Set(frames.map(hash)).size === 1) {
        decision = {
          result: "inconclusive",
          reason: "B1 returned identical frames. A static or stale camera feed cannot verify that its bed is clear.",
          provider: "freshness-check",
        };
      } else {
        const references = [];
        for (const reference of settings.references) {
          const image = await readFile(this.referencePath(reference.id));
          if (image.length > MAX_FRAME_BYTES || hash(image) !== reference.imageHash)
            throw new Error(
              "A saved B1 reference changed or is unreadable. Remove it and capture a confirmed empty-bed reference again.",
            );
          references.push({ id: reference.id, image });
        }
        decision = await this.bedVisionProvider.inspect({
          reference: references[0].image,
          references,
          frames,
          printerName: "B1",
          bedPolygon: settings.bedPolygon || undefined,
          coverageValidated: settings.coverageValidated,
        });
        if (!["clear", "occupied", "inconclusive", "unavailable"].includes(decision.result))
          throw new Error("The B1 image analyzer returned an invalid result.");
        if (
          decision.selectedReferenceId &&
          !settings.references.some((reference) => reference.id === decision.selectedReferenceId)
        )
          throw new Error("The B1 image analyzer selected a reference outside the current calibration.");
        if (decision.result === "clear" && (!settings.coverageValidated || !this.validRegion(settings.bedPolygon)))
          decision = {
            ...decision,
            result: "inconclusive",
            reason:
              "The visible area matches an empty reference, but full-bed coverage and position tests have not yet been validated.",
          };
      }
      const after = await this.identity();
      if (
        after.reason ||
        after.fingerprint !== identity.fingerprint ||
        this.settings().revision !== settings.revision
      ) {
        decision = {
          result: "inconclusive",
          reason: "B1 camera or calibration changed during this inspection. Check it again.",
          provider: decision.provider,
        };
      }
      if (this.now() - started > 60000)
        decision = {
          result: "unavailable",
          reason: "B1 camera inspection took too long to provide a fresh clearance decision.",
          provider: decision.provider,
        };
    } catch (error) {
      decision = {
        result: "unavailable",
        reason: error instanceof Error ? error.message.slice(0, 500) : "B1 camera could not be reached.",
        provider: "unavailable",
      };
    }
    try {
      const debug = decision.debugImage;
      const hasDebugImage =
        Buffer.isBuffer(debug) &&
        debug.length >= 100 &&
        debug.length <= MAX_FRAME_BYTES &&
        debug[0] === 0xff &&
        debug[1] === 0xd8 &&
        debug.at(-2) === 0xff &&
        debug.at(-1) === 0xd9;
      const selectedReferenceId = decision.selectedReferenceId || null;
      const metrics = this.metrics(decision.metrics);
      const inspection: BedInspection = {
        id,
        printerId,
        result: decision.result,
        provider: decision.provider,
        reason: decision.reason.slice(0, 1000),
        capturedAt: new Date(this.now()).toISOString(),
        referenceId: selectedReferenceId || settings.referenceId,
        referenceIds: settings.references.map((reference) => reference.id),
        selectedReferenceId,
        hasDebugImage,
        ...(metrics ? { metrics } : {}),
        configuration: this.configuration(settings, identity.fingerprint),
        frameCount: frames.length,
      };
      for (const [index, frame] of frames.entries()) await writeFile(this.framePath(id, index), frame, { mode: 0o600 });
      if (hasDebugImage) await writeFile(this.differencePath(id), debug!, { mode: 0o600 });
      this.db
        .prepare("INSERT INTO inspections(id,createdAt,data) VALUES(?,?,?)")
        .run(id, this.now(), JSON.stringify(inspection));
      this.audit("inspect", {
        inspectionId: id,
        result: inspection.result,
        selectedReferenceId,
        hasDebugImage,
        frameHashes: frames.map(hash),
        userId: userId ?? null,
      });
      await this.prune();
      return inspection;
    } finally {
      this.inspecting = false;
    }
  }

  private metrics(value: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const bounded = (entry: unknown, depth: number): unknown => {
      if (entry === null || typeof entry === "boolean") return entry;
      if (typeof entry === "number") return Number.isFinite(entry) ? entry : null;
      if (typeof entry === "string") return entry.slice(0, 300);
      if (depth >= 3) return null;
      if (Array.isArray(entry)) return entry.slice(0, 10).map((item) => bounded(item, depth + 1));
      if (typeof entry === "object" && entry)
        return Object.fromEntries(
          Object.entries(entry)
            .filter(([key]) => !["__proto__", "constructor", "prototype"].includes(key))
            .slice(0, 30)
            .map(([key, item]) => [key.slice(0, 64), bounded(item, depth + 1)]),
        );
      return null;
    };
    const result = bounded(value, 0) as Record<string, unknown>;
    return Buffer.byteLength(JSON.stringify(result)) <= 16384
      ? result
      : { diagnostic: "Image-analysis metrics exceeded their storage limit." };
  }

  private async prune(): Promise<void> {
    this.db.prepare("DELETE FROM inspection_holds WHERE updatedAt < ?").run(this.now() - 7 * 86400000);
    const old = this.db
      .prepare(
        "SELECT id FROM inspections WHERE id NOT IN (SELECT inspectionId FROM inspection_holds) AND id NOT IN (SELECT id FROM inspections ORDER BY createdAt DESC,rowid DESC LIMIT 200)",
      )
      .all();
    for (const row of old) {
      for (let index = 0; index < 3; index++) await unlink(this.framePath(row.id, index)).catch(() => {});
      await unlink(this.differencePath(row.id)).catch(() => {});
      this.db.prepare("DELETE FROM inspections WHERE id=?").run(row.id);
    }
    this.db
      .prepare("DELETE FROM overrides WHERE id NOT IN (SELECT id FROM overrides ORDER BY rowid DESC LIMIT 1000)")
      .run();
    await this.pruneReferences();
  }

  private heldReferences(): Set<string> {
    const result = new Set<string>();
    for (const row of this.db
      .prepare("SELECT i.data FROM inspections i JOIN inspection_holds h ON h.inspectionId=i.id")
      .all()) {
      const inspection = JSON.parse(row.data) as BedInspection;
      if (inspection.referenceId) result.add(inspection.referenceId);
      for (const id of inspection.referenceIds || []) result.add(id);
    }
    return result;
  }

  private async pruneReferences(): Promise<void> {
    const preserve = this.heldReferences();
    for (const reference of this.settings().references) preserve.add(reference.id);
    for (const row of this.db.prepare("SELECT id FROM reference_evidence").all())
      if (!preserve.has(row.id)) {
        await unlink(this.referencePath(row.id)).catch(() => {});
        this.db.prepare("DELETE FROM reference_evidence WHERE id=?").run(row.id);
      }
  }

  async retainInspection(inspectionId: string, attemptId: string): Promise<void> {
    await this.initialize();
    this.inspection(inspectionId);
    this.db
      .prepare(
        "INSERT INTO inspection_holds(attemptId,inspectionId,updatedAt) VALUES(?,?,?) ON CONFLICT(attemptId) DO UPDATE SET inspectionId=excluded.inspectionId,updatedAt=excluded.updatedAt",
      )
      .run(attemptId, inspectionId, this.now());
  }

  async image(
    printerId: number,
    inspectionId?: string,
    options: { referenceId?: string; variant?: "frame" | "difference" } = {},
  ): Promise<Buffer> {
    this.assertPilot(printerId);
    await this.initialize();
    if (inspectionId) {
      const inspection = this.inspection(inspectionId);
      const path = options.variant === "difference" ? this.differencePath(inspectionId) : this.framePath(inspectionId);
      if ((options.variant === "difference" && !inspection.hasDebugImage) || !existsSync(path))
        throw new NotFoundException("The B1 inspection image is no longer available.");
      return await readFile(path);
    }
    const referenceId = options.referenceId || this.settings().referenceId;
    if (
      options.referenceId &&
      !this.settings().references.some((reference) => reference.id === options.referenceId) &&
      !this.heldReferences().has(options.referenceId)
    )
      throw new NotFoundException("This B1 reference is no longer available.");
    if (!referenceId || !existsSync(this.referencePath(referenceId)))
      throw new NotFoundException("B1 has no calibrated empty-bed reference.");
    return await readFile(this.referencePath(referenceId));
  }

  async checkAttempt(attempt: PowerAttempt, permit?: BedCheckPermit): Promise<BedCheckPermit | undefined> {
    if (!attempt.jobs.some((job) => job.printerId === B1_BED_CHECK.printerId)) return undefined;
    await this.initialize();
    const settings = this.settings();
    if (settings.mode !== "enforce") return undefined;
    const identity = await this.identity();
    const configuration = this.configuration(settings, identity.fingerprint);
    if (permit && !identity.reason && this.validPermit(permit, attempt, configuration)) return permit;
    let inspection: BedInspection;
    try {
      inspection = await this.inspect(B1_BED_CHECK.printerId);
    } catch (error) {
      inspection = this.recordUnavailable(
        settings,
        identity.fingerprint,
        error instanceof Error ? error.message : "B1 camera inspection could not run.",
      );
    }
    if (inspection.result !== "clear") throw new BedCheckBlockedError(inspection);
    return {
      printerId: B1_BED_CHECK.printerId,
      attemptId: attempt.id,
      fingerprint: this.fingerprint(attempt),
      inspectionId: inspection.id,
      configuration: inspection.configuration,
      expiresAt: this.now() + PERMIT_MS,
    };
  }

  async shadowBeforeStart(attempt: PowerAttempt): Promise<boolean> {
    if (!attempt.jobs.some((job) => job.printerId === B1_BED_CHECK.printerId)) return false;
    try {
      await this.initialize();
      const settings = this.settings();
      if (settings.mode !== "test") return false;
      try {
        await this.inspect(B1_BED_CHECK.printerId);
      } catch (error) {
        const identity = await this.identity();
        this.recordUnavailable(
          settings,
          identity.fingerprint,
          error instanceof Error ? error.message : "B1 test inspection could not run.",
        );
      }
      return true;
    } catch {
      this.logger.warn("B1 test inspection was unavailable; ordinary printer and bed checks still apply.");
      return true;
    }
  }

  private recordUnavailable(settings: Settings, identity: string, reason: string): BedInspection {
    const inspection: BedInspection = {
      id: randomUUID(),
      printerId: B1_BED_CHECK.printerId,
      result: "unavailable",
      reason: reason.slice(0, 1000),
      provider: "unavailable",
      capturedAt: new Date(this.now()).toISOString(),
      referenceId: settings.referenceId,
      configuration: this.configuration(settings, identity),
      frameCount: 0,
    };
    this.db
      .prepare("INSERT INTO inspections(id,createdAt,data) VALUES(?,?,?)")
      .run(inspection.id, this.now(), JSON.stringify(inspection));
    this.audit("inspect", { inspectionId: inspection.id, result: inspection.result, reason: inspection.reason });
    return inspection;
  }

  private validPermit(permit: BedCheckPermit, attempt: PowerAttempt, configuration: string): boolean {
    if (
      permit.attemptId !== attempt.id ||
      permit.printerId !== B1_BED_CHECK.printerId ||
      permit.fingerprint !== this.fingerprint(attempt) ||
      permit.configuration !== configuration ||
      permit.expiresAt <= this.now() ||
      this.latest()?.id !== permit.inspectionId
    )
      return false;
    if (permit.overrideId) {
      const row = this.db.prepare("SELECT data FROM overrides WHERE id=?").get(permit.overrideId);
      const override: Override | undefined = row ? JSON.parse(row.data) : undefined;
      return (
        !!override &&
        override.usedAt === null &&
        override.expiresAt > this.now() &&
        override.attemptId === attempt.id &&
        override.inspectionId === permit.inspectionId &&
        override.fingerprint === permit.fingerprint &&
        override.configuration === configuration
      );
    }
    return this.inspection(permit.inspectionId).result === "clear";
  }

  async issueOverride(
    attempt: PowerAttempt,
    inspectionId: string,
    reason: string,
    userId?: number,
  ): Promise<BedCheckPermit> {
    await this.initialize();
    const settings = this.settings();
    const identity = await this.identity();
    const inspection = this.inspection(inspectionId);
    const configuration = this.configuration(settings, identity.fingerprint);
    if (identity.reason) throw new ConflictException(identity.reason);
    if (
      settings.mode !== "enforce" ||
      attempt.bedCheck?.inspectionId !== inspectionId ||
      attempt.bedCheck?.printerId !== B1_BED_CHECK.printerId ||
      this.latest()?.id !== inspectionId ||
      inspection.configuration !== configuration ||
      this.now() - Date.parse(inspection.capturedAt) >= 5 * 60000
    ) {
      throw new ConflictException(
        "This B1 inspection or request changed. Retry its current camera check before overriding.",
      );
    }
    const override: Override = {
      id: randomUUID(),
      attemptId: attempt.id,
      inspectionId,
      fingerprint: this.fingerprint(attempt),
      configuration,
      expiresAt: this.now() + 90000,
      usedAt: null,
      userId: userId ?? null,
      reason,
    };
    this.db.prepare("INSERT INTO overrides(id,data) VALUES(?,?)").run(override.id, JSON.stringify(override));
    this.audit("override-issued", {
      overrideId: override.id,
      attemptId: attempt.id,
      inspectionId,
      reason,
      userId: userId ?? null,
      expiresAt: override.expiresAt,
    });
    return {
      printerId: B1_BED_CHECK.printerId,
      attemptId: attempt.id,
      inspectionId,
      fingerprint: override.fingerprint,
      configuration,
      expiresAt: override.expiresAt,
      overrideId: override.id,
    };
  }

  async consumePermit(attempt: PowerAttempt, permit?: BedCheckPermit): Promise<void> {
    if (!attempt.jobs.some((job) => job.printerId === B1_BED_CHECK.printerId)) return;
    await this.initialize();
    if (this.settings().mode !== "enforce") return;
    const identity = await this.identity();
    const settings = this.settings();
    if (settings.mode !== "enforce") return;
    const configuration = this.configuration(settings, identity.fingerprint);
    if (!permit || identity.reason || !this.validPermit(permit, attempt, configuration))
      throw new BedCheckBlockedError(
        this.recordUnavailable(
          settings,
          identity.fingerprint,
          "B1 camera clearance expired or its configuration changed. Retry the camera check before printing.",
        ),
      );
    if (permit.overrideId)
      this.db.transaction(() => {
        const row = this.db.prepare("SELECT data FROM overrides WHERE id=?").get(permit.overrideId!);
        const override: Override = JSON.parse(row.data);
        if (override.usedAt !== null || override.expiresAt <= this.now())
          throw new ConflictException("This one-use B1 override was already used or expired.");
        override.usedAt = this.now();
        this.db.prepare("UPDATE overrides SET data=? WHERE id=?").run(JSON.stringify(override), override.id);
        this.audit("override-consumed", {
          overrideId: override.id,
          attemptId: attempt.id,
          inspectionId: permit.inspectionId,
          userId: override.userId,
        });
      })();
    else this.audit("clearance-consumed", { attemptId: attempt.id, inspectionId: permit.inspectionId });
  }
}
