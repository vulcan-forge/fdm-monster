import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { getMediaPath } from "@/utils/fs.utils";
import { ConflictException } from "@/exceptions/runtime.exceptions";
import type { ILoggerFactory } from "@/handlers/logger-factory";
import type { PrintJob } from "@/entities/print-job.entity";

const Sqlite = createRequire(import.meta.url)("better-sqlite3");
export type BedClearOutcome = "completed" | "cancelled" | "failed";
export type BedClearObservation = BedClearOutcome | "printing" | "paused" | "idle" | "unknown";

export interface BedClearState {
  printerId: number;
  required: boolean;
  incidentId: string | null;
  outcome: BedClearOutcome | null;
  fileName: string | null;
  endedAt: string | null;
}

interface BedClearRecord extends BedClearState {
  lastState: BedClearObservation;
  lastFileName: string | null;
  runId: string | null;
  terminalJobId: number | null;
  acknowledgedAt: string | null;
  acknowledgedBy: number | null;
}

export interface BedClearInitializeOptions {
  basePath?: string;
  now?: () => number;
}
const active = (state: BedClearObservation) => state === "printing" || state === "paused";
const terminal = (state: BedClearObservation): state is BedClearOutcome =>
  state === "completed" || state === "cancelled" || state === "failed";

/** Shared physical-bed acknowledgement, independent of deletable print history. */
export class BedClearService {
  private db: any;
  private now: () => number = Date.now;
  private readonly logger;

  constructor(loggerFactory: ILoggerFactory) {
    this.logger = loggerFactory(BedClearService.name);
  }

  async initialize(options: BedClearInitializeOptions = {}): Promise<void> {
    if (this.db) return;
    this.now = options.now || Date.now;
    const directory = options.basePath || join(getMediaPath(), "bed-clear");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const database = new Sqlite(join(directory, "bed-clear.sqlite"));
    try {
      database.pragma("journal_mode = WAL");
      database.pragma("synchronous = FULL");
      database.pragma("busy_timeout = 5000");
      database.exec("CREATE TABLE IF NOT EXISTS printer_beds(printerId INTEGER PRIMARY KEY, data TEXT NOT NULL)");
      this.db = database;
    } catch (error) {
      database.close();
      throw error;
    }
    try {
      chmodSync(directory, 0o700);
      chmodSync(join(directory, "bed-clear.sqlite"), 0o600);
    } catch {
      /* Windows has no POSIX modes. */
    }
  }

  close(): void {
    this.db?.close();
    this.db = undefined;
  }

  private get(printerId: number): BedClearRecord | undefined {
    const row = this.db.prepare("SELECT data FROM printer_beds WHERE printerId = ?").get(printerId);
    return row ? JSON.parse(row.data) : undefined;
  }

  private put(record: BedClearRecord): void {
    this.db
      .prepare(
        "INSERT INTO printer_beds(printerId, data) VALUES (?, ?) ON CONFLICT(printerId) DO UPDATE SET data = excluded.data",
      )
      .run(record.printerId, JSON.stringify(record));
  }

  private empty(printerId: number): BedClearRecord {
    return {
      printerId,
      required: false,
      incidentId: null,
      outcome: null,
      fileName: null,
      endedAt: null,
      lastState: "idle",
      lastFileName: null,
      runId: null,
      terminalJobId: null,
      acknowledgedAt: null,
      acknowledgedBy: null,
    };
  }

  private view(record: BedClearState): BedClearState {
    const { printerId, required, incidentId, outcome, fileName, endedAt } = record;
    return { printerId, required, incidentId, outcome, fileName, endedAt };
  }

  private require(record: BedClearRecord, outcome: BedClearOutcome, fileName?: string, endedAt?: Date): void {
    record.required = true;
    record.incidentId = randomUUID();
    record.outcome = outcome;
    record.fileName = fileName || record.lastFileName;
    record.endedAt = endedAt?.toISOString() || new Date(this.now()).toISOString();
    record.acknowledgedAt = null;
    record.acknowledgedBy = null;
    record.terminalJobId = null;
    this.logger.log(`Printer ${record.printerId} requires bed clearance after print ${outcome}`);
  }

  async list(): Promise<BedClearState[]> {
    await this.initialize();
    return this.db
      .prepare("SELECT data FROM printer_beds ORDER BY printerId")
      .all()
      .map((row: any) => JSON.parse(row.data) as BedClearRecord)
      .filter((record: BedClearRecord) => record.required)
      .map((record: BedClearRecord) => this.view(record));
  }

  async observe(printerId: number, state: BedClearObservation, fileName?: string): Promise<void> {
    if (state === "unknown") return; // Disconnects and unavailable telemetry never end a print.
    await this.initialize();
    this.db.transaction(() => {
      const record = this.get(printerId) || this.empty(printerId);
      if (active(state)) {
        if (!active(record.lastState)) {
          record.runId = randomUUID();
          record.terminalJobId = null;
        }
        record.lastState = state;
        if (fileName) record.lastFileName = fileName;
        // External/manual starts must not silently clear an outstanding acknowledgement.
      } else if (terminal(state)) {
        const differentFile = !!fileName && !!record.lastFileName && fileName !== record.lastFileName;
        if (active(record.lastState) || !record.incidentId || differentFile) this.require(record, state, fileName);
        else if (record.required) record.outcome = state;
        record.lastState = state;
        if (fileName) record.lastFileName = fileName;
      } else {
        // A real transition from an active print to idle is a stopped/cancelled print.
        // A printer first connecting in idle has no print to clear.
        if (active(record.lastState)) this.require(record, "cancelled", fileName);
        record.lastState = "idle";
      }
      this.put(record);
    })();
  }

  async requireForJob(
    job: Pick<PrintJob, "id" | "printerId" | "status" | "fileName" | "startedAt" | "endedAt">,
  ): Promise<void> {
    // Failed uploads and cancelled queue entries have never occupied a print bed.
    if (!job.printerId || !job.startedAt) return;
    const outcome = job.status.toLowerCase() as BedClearObservation;
    if (!terminal(outcome)) return;
    await this.initialize();
    this.db.transaction(() => {
      const record = this.get(job.printerId!) || this.empty(job.printerId!);
      if (record.terminalJobId === job.id) return;
      const sameObservedEnd =
        !active(record.lastState) &&
        !!record.incidentId &&
        record.terminalJobId === null &&
        (!record.lastFileName || record.lastFileName === job.fileName);
      if (!sameObservedEnd) this.require(record, outcome, job.fileName, job.endedAt || undefined);
      record.terminalJobId = job.id;
      record.lastFileName = job.fileName;
      record.lastState = outcome;
      this.put(record);
    })();
  }

  async assertCanStart(printerId: number): Promise<void> {
    await this.initialize();
    this.assertCanStartNow(printerId);
  }

  assertCanStartNow(printerId: number): void {
    if (!this.db) throw new ConflictException("Printer bed-clearance state is unavailable.");
    if (this.get(printerId)?.required) {
      throw new ConflictException(
        "Clear the print bed and confirm 'Print bed cleared' on this printer before starting another print.",
      );
    }
  }

  async acknowledge(printerId: number, incidentId: string, userId?: number): Promise<BedClearState> {
    await this.initialize();
    return this.db.transaction(() => {
      const record = this.get(printerId);
      if (!record || record.incidentId !== incidentId) {
        throw new ConflictException(
          "The printer has a newer bed-clearance message. Check the printer and confirm the current message.",
        );
      }
      if (active(record.lastState)) {
        throw new ConflictException(
          "The printer is printing or paused. Confirm the bed is clear after the print ends.",
        );
      }
      record.required = false;
      record.acknowledgedAt = new Date(this.now()).toISOString();
      record.acknowledgedBy = userId ?? null;
      this.put(record);
      return this.view(record);
    })();
  }
}
