import { createRequire } from "node:module";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, mkdirSync, chmodSync } from "node:fs";
import { copyFile, unlink, stat } from "node:fs/promises";
import { join, extname, resolve, sep } from "node:path";
import { getMediaPath } from "@/utils/fs.utils";
import type { ILoggerFactory } from "@/handlers/logger-factory";
import { LanPowerMeterProvider, normalizeMac, normalizeMeterHost } from "./power-meter.provider";
import type {
  PowerAlert,
  PowerAssessment,
  PowerAttempt,
  PowerAttemptStatus,
  PowerCircuit,
  PowerInitializeOptions,
  PowerJob,
  PowerJobInput,
  PowerMeter,
  PowerMeterInput,
  PowerMeterProvider,
  PowerPrinterSetting,
  PowerReading,
  PowerReservation,
  PowerState,
} from "./power.types";
import type { BedCheckHold } from "../bed-check/bed-check.types";
import { enrolledBeds } from "./sovol-bed-io";
import { ConflictException } from "../../exceptions/runtime.exceptions";

const Sqlite = createRequire(import.meta.url)("better-sqlite3");
const TERMINAL = new Set<PowerAttemptStatus>(["started", "cancelled", "failed", "uncertain"]);
const DELAYS = new Set([10, 20, 30, 40, 50, 60]);
type Table = "circuits" | "meters" | "settings" | "attempts" | "alerts" | "reservations";
const errorMessage = (error: unknown) => (error instanceof Error ? error.message : "Meter could not be reached.");

export class PowerService {
  private db: any;
  private basePath = "";
  private now: () => number = Date.now;
  private provider: PowerMeterProvider = new LanPowerMeterProvider();
  private printerState: PowerInitializeOptions["printerState"];
  private staleAfterMs = 45000;
  private readings = new Map<string, { reading: PowerReading | null; error: string | null }>();
  private pending: Promise<unknown> = Promise.resolve();
  private settingRevision = 0;
  private disableRequested = false;
  private logger;

  constructor(loggerFactory: ILoggerFactory) {
    this.logger = loggerFactory(PowerService.name);
  }

  async initialize(options: PowerInitializeOptions = {}): Promise<void> {
    if (this.db) return;
    this.now = options.now || Date.now;
    this.provider = options.provider || new LanPowerMeterProvider(undefined, this.now);
    this.printerState = options.printerState;
    this.staleAfterMs = options.staleAfterMs ?? 45000;
    this.basePath = options.basePath || join(getMediaPath(), "power");
    mkdirSync(join(this.basePath, "files"), { recursive: true, mode: 0o700 });
    this.db = new Sqlite(join(this.basePath, "power.sqlite"));
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    this.db.pragma("busy_timeout = 5000");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS circuits(id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS meters(id TEXT PRIMARY KEY, printerId INTEGER NOT NULL UNIQUE, hardware TEXT NOT NULL UNIQUE, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS settings(id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS configuration(id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS attempts(id TEXT PRIMARY KEY, requestKey TEXT NOT NULL UNIQUE, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_recent_dispatch ON attempts(json_extract(data,'$.updatedAt'))
        WHERE json_extract(data,'$.status') IN ('started','uncertain');
      CREATE TABLE IF NOT EXISTS attempt_printers(printerId INTEGER PRIMARY KEY, attemptId TEXT NOT NULL REFERENCES attempts(id));
      CREATE TABLE IF NOT EXISTS reservations(id TEXT PRIMARY KEY, printerId INTEGER NOT NULL UNIQUE, attemptId TEXT NOT NULL REFERENCES attempts(id), data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS alerts(id TEXT PRIMARY KEY, incident TEXT NOT NULL UNIQUE, data TEXT NOT NULL);
      PRAGMA user_version = 1;
    `);
    try {
      chmodSync(this.basePath, 0o700);
      chmodSync(join(this.basePath, "power.sqlite"), 0o600);
    } catch {
      /* Windows does not expose POSIX modes. */
    }
  }

  close(): void {
    this.db?.close();
    this.db = undefined;
  }
  private ready(): void {
    if (!this.db) throw new Error("Circuit monitoring has not initialized.");
  }
  private list<T>(table: Table): T[] {
    this.ready();
    return this.db
      .prepare(`SELECT data FROM ${table}`)
      .all()
      .map((row: any) => JSON.parse(row.data));
  }
  private get<T>(table: Table, id: string): T | undefined {
    this.ready();
    const row = this.db.prepare(`SELECT data FROM ${table} WHERE id = ?`).get(id);
    return row ? JSON.parse(row.data) : undefined;
  }
  private put(table: Table, value: { id: string }): void {
    this.db.prepare(`UPDATE ${table} SET data = ? WHERE id = ?`).run(JSON.stringify(value), value.id);
  }
  private remove(table: Table, id: string): void {
    this.db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(id);
  }
  private async exclusive<T>(action: () => Promise<T>): Promise<T> {
    const previous = this.pending;
    let release!: () => void;
    this.pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous.catch(() => {});
    try {
      return await action();
    } finally {
      release();
    }
  }

  readBedConfiguration<T>(key: "sovol-beds" | "sovol-bed-allowance"): T | undefined {
    this.ready();
    const row = this.db.prepare("SELECT data FROM configuration WHERE id=?").get(key);
    return row ? JSON.parse(row.data) : undefined;
  }

  writeBedConfiguration(key: "sovol-beds" | "sovol-bed-allowance", value: unknown) {
    this.ready();
    this.db
      .prepare("INSERT INTO configuration(id,data) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data")
      .run(key, JSON.stringify(value));
  }

  bedAllowance(): { printerId: number; watts: number } | null {
    return this.readBedConfiguration<{ printerId: number; watts: number }>("sovol-bed-allowance") ?? null;
  }

  assertSovolBedAllowsPrint(printerIds: readonly number[]): void {
    if (!enrolledBeds.some(([id]) => printerIds.includes(id))) return;
    const state = this.readBedConfiguration<{
      run?: { status: string } | null;
      lane?: { id: number; target: number } | null;
    }>("sovol-beds");
    const owner =
      state?.lane?.target === 60
        ? state.lane.id
        : state?.run?.status === "running"
          ? this.bedAllowance()?.printerId
          : undefined;
    if (owner === undefined || !enrolledBeds.some(([id]) => id !== owner && printerIds.includes(id))) return;
    const source = enrolledBeds.find(([id]) => id === owner)?.[1] ?? "a Sovol";
    throw new ConflictException(
      `Group warmup is heating ${source}. Wait for that bed to settle, or stop the group and retry after its heater settles.`,
    );
  }

  hasSovolDispatch(printerId: number | undefined, enrolledIds: readonly number[], recentStartWindowMs = 0): boolean {
    const ids = printerId === undefined ? enrolledIds : enrolledIds.filter((id) => id === printerId);
    if (!ids.length) return false;
    const slots = ids.map(() => "?").join(",");
    const inFlight = this.db
      .prepare(`
      SELECT 1 FROM attempt_printers p JOIN attempts a ON a.id = p.attemptId
      WHERE p.printerId IN (${slots}) AND (
        json_extract(a.data,'$.status') IN ('claimed','uploading','starting')
        OR (json_extract(a.data,'$.status') = 'scheduled' AND json_extract(a.data,'$.dueAt') <= ?)
      ) LIMIT 1`)
      .get(...ids, this.now() + 30_000);
    if (inFlight) return true;
    if (this.db.prepare(`SELECT 1 FROM reservations WHERE printerId IN (${slots}) LIMIT 1`).get(...ids)) return true;
    // Job acceptance may precede Moonraker's first observable heater target.
    return (
      recentStartWindowMs > 0 &&
      !!this.db
        .prepare(`
      SELECT 1 FROM attempts a, json_each(a.data,'$.jobs') AS j
      WHERE json_extract(a.data,'$.status') IN ('started','uncertain') AND json_extract(a.data,'$.updatedAt') >= ?
        AND json_extract(j.value,'$.printerId') IN (${slots}) LIMIT 1`)
        .get(this.now() - recentStartWindowMs, ...ids)
    );
  }

  async reserveBedAllowance(printerId: number): Promise<void> {
    if (!Number.isSafeInteger(printerId) || printerId < 1) throw new Error("Invalid bed printer.");
    await this.exclusive(async () => {
      const existing = this.bedAllowance();
      if (existing && existing.printerId !== printerId)
        throw new Error("Another Sovol bed already holds the heating allowance.");
      const revision = this.settingRevision;
      const meter = this.list<PowerMeter>("meters").find((m) => m.printerId === printerId);
      if (this.isEnabled() && meter) {
        const members = this.list<PowerMeter>("meters").filter((m) => m.circuitId === meter.circuitId);
        await Promise.allSettled(members.map((m) => this.probeMeter(m.id)));
        const circuit = this.get<PowerCircuit>("circuits", meter.circuitId);
        if (!circuit || !this.get<PowerMeter>("meters", meter.id) || this.settingRevision !== revision) {
          throw new Error("Circuit settings changed during the bed check. Capacity must be checked again.");
        }
        const holds = this.list<PowerReservation>("reservations");
        let projected = 0;
        for (const member of this.list<PowerMeter>("meters").filter((m) => m.circuitId === circuit.id)) {
          const record = this.readings.get(member.id);
          if (!record?.reading || record.error) throw new Error(member.name + " has no current meter reading.");
          const reading = this.checkReading(record.reading, member.expectedMac);
          const hold = holds.find((h) => h.printerId === member.printerId);
          if (member.id === meter.id && (hold || !reading.relayOn))
            throw new Error(meter.name + " is off or reserved for a print.");
          projected += Math.max(
            reading.watts,
            hold?.startupWatts || 0,
            member.id === meter.id ? this.getPrinterStartup(printerId, 1) : 0,
          );
        }
        if (projected > circuit.maxWatts)
          throw new Error(circuit.name + " would exceed its " + circuit.maxWatts + " W limit.");
      }
      this.writeBedConfiguration("sovol-bed-allowance", { printerId, watts: this.getPrinterStartup(printerId, 1) });
    });
  }

  state(): PowerState {
    return {
      enabled: this.isEnabled(),
      circuits: this.list<PowerCircuit>("circuits"),
      meters: this.list<PowerMeter>("meters").map((meter) => {
        const { password, username, ...safe } = meter;
        return {
          ...safe,
          hasPassword: Boolean(password),
          ...(this.readings.get(meter.id) || { reading: null, error: "Not checked yet." }),
        };
      }),
      printerSettings: this.list<PowerPrinterSetting>("settings"),
      attempts: this.list<PowerAttempt>("attempts").sort((a, b) => b.createdAt - a.createdAt),
      alerts: this.list<PowerAlert>("alerts").filter((alert) => !alert.dismissedAt),
      reservations: this.list<PowerReservation>("reservations"),
    };
  }

  isEnabled(): boolean {
    this.ready();
    const row = this.db.prepare("SELECT data FROM configuration WHERE id = ?").get("enabled");
    return row?.data === "true";
  }

  async setEnabled(enabled: boolean): Promise<{ enabled: boolean }> {
    if (typeof enabled !== "boolean") throw new Error("Power management enabled must be true or false.");
    const revision = ++this.settingRevision;
    this.disableRequested = !enabled;
    try {
      return await this.exclusive(async () => {
        const changed = this.isEnabled() !== enabled;
        if (changed)
          this.db.transaction(() => {
            this.db
              .prepare(
                "INSERT INTO configuration(id,data) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
              )
              .run("enabled", JSON.stringify(enabled));
            if (!enabled) this.cancelWaitingForDisabled(true);
          })();
        return { enabled: this.isEnabled() };
      });
    } finally {
      if (revision === this.settingRevision) this.disableRequested = false;
    }
  }

  private cancelWaitingForDisabled(all: boolean): void {
    for (const attempt of this.list<PowerAttempt>("attempts")) {
      if (!["blocked", "scheduled", "claimed"].includes(attempt.status)) continue;
      // An ordinary tick must not cancel a newly-created manual OFF-mode print.
      // Startup and an actual ON -> OFF transition can cancel all waiting work.
      if (all || attempt.automatic || attempt.reason !== null)
        this.cancelAttempt(attempt.id, "Cancelled because circuit power management is disabled.");
    }
  }

  saveCircuit(input: { name: string; maxWatts: number }, id?: string): PowerCircuit {
    this.ready();
    if (typeof input.name !== "string" || !input.name.trim() || input.name.length > 100)
      throw new Error("Enter a circuit name of at most 100 characters.");
    if (
      typeof input.maxWatts !== "number" ||
      !Number.isFinite(input.maxWatts) ||
      input.maxWatts <= 0 ||
      input.maxWatts > 100000
    )
      throw new Error("Circuit maximum wattage must be a positive finite number, no greater than 100000 W.");
    const old = id ? this.get<PowerCircuit>("circuits", id) : undefined;
    if (id && !old) throw new Error("Circuit was not found.");
    const value = {
      id: id || randomUUID(),
      name: input.name.trim(),
      maxWatts: input.maxWatts,
      createdAt: old?.createdAt ?? this.now(),
      updatedAt: this.now(),
    };
    if (old) this.put("circuits", value);
    else this.db.prepare("INSERT INTO circuits(id,data) VALUES (?,?)").run(value.id, JSON.stringify(value));
    return value;
  }

  deleteCircuit(id: string): void {
    if (
      this.list<PowerMeter>("meters").some((meter) => meter.circuitId === id) ||
      this.list<PowerReservation>("reservations").some((reservation) => reservation.circuitId === id)
    )
      throw new Error("Remove the assigned meters and finish active reservations before deleting this circuit.");
    this.remove("circuits", id);
  }

  private validateMeter(input: PowerMeterInput): PowerMeterInput {
    if (!input || typeof input.name !== "string" || !input.name.trim() || input.name.length > 100)
      throw new Error("Enter a meter name of at most 100 characters.");
    if (!["shelly", "tasmota", "swidget"].includes(input.driver))
      throw new Error("Choose Shelly, Tasmota or Swidget as the meter driver.");
    if (!Number.isInteger(input.printerId) || input.printerId < 1)
      throw new Error("Assign the meter to an existing printer.");
    if (!this.get<PowerCircuit>("circuits", input.circuitId))
      throw new Error("Assign the meter to an existing circuit.");
    if (!Number.isInteger(input.channel ?? 0) || (input.channel ?? 0) < 0 || (input.channel ?? 0) > 7)
      throw new Error("Invalid meter output channel.");
    if (
      (input.password !== undefined && (typeof input.password !== "string" || input.password.length > 256)) ||
      (input.username !== undefined && (typeof input.username !== "string" || input.username.length > 100))
    )
      throw new Error("Invalid meter credentials.");
    return { ...input, name: input.name.trim(), host: normalizeMeterHost(input.host), channel: input.channel ?? 0 };
  }

  private checkReading(reading: PowerReading, expectedMac?: string): PowerReading {
    if (
      !reading ||
      typeof reading.watts !== "number" ||
      !Number.isFinite(reading.watts) ||
      reading.watts < 0 ||
      reading.watts > 100000 ||
      typeof reading.relayOn !== "boolean" ||
      typeof reading.sampledAt !== "number" ||
      !Number.isFinite(reading.sampledAt)
    )
      throw new Error("Meter returned an invalid live wattage reading.");
    if (reading.sampledAt > this.now() + 5000 || this.now() - reading.sampledAt > this.staleAfterMs)
      throw new Error("Meter reading is stale. Live circuit wattage is unknown.");
    const mac = normalizeMac(reading.mac);
    if (expectedMac && normalizeMac(expectedMac) !== mac)
      throw new Error("Meter MAC address changed. Check its IP assignment; this may be a different device.");
    return { ...reading, mac };
  }

  async testMeter(input: Pick<PowerMeterInput, "host" | "driver"> & Partial<PowerMeterInput>): Promise<PowerReading> {
    if (!input || !["shelly", "tasmota", "swidget"].includes(input.driver))
      throw new Error("Choose Shelly, Tasmota or Swidget as the meter driver.");
    if (!Number.isInteger(input.channel ?? 0) || (input.channel ?? 0) < 0 || (input.channel ?? 0) > 7)
      throw new Error("Invalid meter output channel.");
    if (
      (input.password !== undefined && (typeof input.password !== "string" || input.password.length > 256)) ||
      (input.username !== undefined && (typeof input.username !== "string" || input.username.length > 100))
    )
      throw new Error("Invalid meter credentials.");
    const valid: PowerMeterInput = {
      ...input,
      name: input.name || "Meter probe",
      printerId: input.printerId || 0,
      circuitId: input.circuitId || "",
      host: normalizeMeterHost(input.host),
      driver: input.driver,
    };
    return this.checkReading(await this.provider.read(valid), valid.expectedMac);
  }

  async saveMeter(input: PowerMeterInput, id?: string): Promise<ReturnType<PowerService["state"]>["meters"][number]> {
    return await this.exclusive(async () => {
      const old = id ? this.get<PowerMeter>("meters", id) : undefined;
      if (id && !old) throw new Error("Meter was not found.");
      const valid = this.validateMeter({
        ...input,
        ...(input.password === undefined && old ? { password: old.password } : {}),
        expectedMac: old?.expectedMac || input.expectedMac,
      });
      if (
        old &&
        (old.printerId !== valid.printerId ||
          old.circuitId !== valid.circuitId ||
          old.host !== valid.host ||
          old.channel !== valid.channel ||
          old.driver !== valid.driver)
      )
        this.ensureMeterNotInUse(old);
      if (this.printerState && !(await this.printerState(valid.printerId)).exists)
        throw new Error("Assigned printer was not found.");
      if (this.list<PowerMeter>("meters").some((meter) => meter.id !== id && meter.printerId === valid.printerId))
        throw new Error("This printer already has a wattage monitor.");
      const reading = this.checkReading(await this.provider.read(valid), valid.expectedMac);
      const hardware = `${reading.mac}:${valid.channel}`;
      if (
        this.list<PowerMeter>("meters").some(
          (meter) => meter.id !== id && `${meter.expectedMac}:${meter.channel ?? 0}` === hardware,
        )
      )
        throw new Error("This meter output is already assigned to another printer.");
      // Circuit CRUD can run while the meter is being probed. Never insert a dangling assignment.
      if (!this.get<PowerCircuit>("circuits", valid.circuitId))
        throw new Error("The selected circuit was removed while the meter was being checked.");
      const value: PowerMeter = {
        ...valid,
        id: id || randomUUID(),
        expectedMac: reading.mac,
        createdAt: old?.createdAt ?? this.now(),
        updatedAt: this.now(),
      };
      this.db
        .prepare(
          "INSERT INTO meters(id,printerId,hardware,data) VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET printerId=excluded.printerId,hardware=excluded.hardware,data=excluded.data",
        )
        .run(value.id, value.printerId, hardware, JSON.stringify(value));
      this.readings.set(value.id, { reading, error: null });
      return this.state().meters.find((meter) => meter.id === value.id)!;
    });
  }

  private ensureMeterNotInUse(meter: PowerMeter): void {
    if (this.bedAllowance()?.printerId === meter.printerId)
      throw new Error("This outlet is in use by a Sovol bed warmup.");
    if (
      this.db.prepare("SELECT 1 FROM attempt_printers WHERE printerId=?").get(meter.printerId) ||
      this.list<PowerReservation>("reservations").some((reservation) => reservation.printerId === meter.printerId)
    )
      throw new Error(
        "Cancel pending jobs and finish active startup reservations before removing or reassigning this meter.",
      );
  }
  deleteMeter(id: string): void {
    const meter = this.get<PowerMeter>("meters", id);
    if (!meter) throw new Error("Meter was not found.");
    this.ensureMeterNotInUse(meter);
    this.remove("meters", id);
    this.readings.delete(id);
  }
  setPrinterStartup(printerId: number, startupWatts: number): PowerPrinterSetting {
    if (
      !Number.isInteger(printerId) ||
      printerId < 1 ||
      !Number.isFinite(startupWatts) ||
      startupWatts <= 0 ||
      startupWatts > 100000
    )
      throw new Error("Printer startup allowance must be a positive wattage, no greater than 100000 W.");
    const setting = { printerId, startupWatts };
    this.db
      .prepare("INSERT INTO settings(id,data) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data")
      .run(String(printerId), JSON.stringify(setting));
    return setting;
  }
  getPrinterStartup(printerId: number, printerType?: number): number {
    return (
      this.get<PowerPrinterSetting>("settings", String(printerId))?.startupWatts ?? (printerType === 3 ? 1000 : 1500)
    );
  }

  async probeMeter(id: string): Promise<PowerReading> {
    const meter = this.get<PowerMeter>("meters", id);
    if (!meter) throw new Error("Meter was not found.");
    try {
      const reading = this.checkReading(await this.provider.read(meter), meter.expectedMac);
      // Ignore responses for a configuration that was changed while the request was in flight.
      if (JSON.stringify(this.get("meters", id)) === JSON.stringify(meter))
        this.readings.set(id, { reading, error: null });
      return reading;
    } catch (error) {
      if (JSON.stringify(this.get("meters", id)) === JSON.stringify(meter))
        this.readings.set(id, { reading: null, error: errorMessage(error) });
      throw error;
    }
  }
  async refreshMeters(): Promise<void> {
    if (!this.isEnabled()) return;
    await Promise.allSettled(this.list<PowerMeter>("meters").map((meter) => this.probeMeter(meter.id)));
  }
  async pollMeters(): Promise<void> {
    await this.refreshMeters();
  }

  async switchMeter(id: string, on: boolean): Promise<PowerReading> {
    if (typeof on !== "boolean") throw new Error("Choose power on or off.");
    if (!this.isEnabled())
      throw new Error("Circuit power management is disabled. Enable it before switching a printer outlet.");
    return await this.exclusive(async () => {
      if (!this.isEnabled()) throw new Error("Circuit power management is disabled. The outlet was not switched.");
      const meter = this.get<PowerMeter>("meters", id);
      if (!meter) throw new Error("Meter was not found.");
      if (!on) {
        this.ensureMeterNotInUse(meter);
        if (!this.printerState) throw new Error("Cannot verify printer readiness. Power was not switched off.");
        const printer = await this.printerState(meter.printerId);
        if (!printer.exists || printer.busy || !printer.enabled || printer.connected !== true)
          throw new Error("Printer must be connected, idle and enabled before power can be switched off.");
      }
      await this.probeMeter(id);
      if (!this.isEnabled() || this.disableRequested)
        throw new Error("Circuit power management was disabled. The outlet was not switched.");
      const reading = this.checkReading(await this.provider.switch(meter, on), meter.expectedMac);
      if (reading.relayOn !== on) throw new Error("Meter did not confirm the requested power state.");
      this.readings.set(id, { reading, error: null });
      return reading;
    });
  }

  private async retainJob(input: PowerJobInput, attemptId: string, index: number): Promise<PowerJob> {
    if (
      !Number.isInteger(input.printerId) ||
      input.printerId < 1 ||
      typeof input.fileName !== "string" ||
      !input.fileName ||
      input.fileName.length > 255 ||
      /[\x00-\x1f/\\]/.test(input.fileName) ||
      [".", ".."].includes(input.fileName)
    )
      throw new Error("Invalid deferred printer or filename.");
    if (input.sourceJobId !== undefined && (!Number.isInteger(input.sourceJobId) || input.sourceJobId < 1))
      throw new Error("Invalid source print-job identifier.");
    if (!input.localPath && !input.remotePath) throw new Error("A retained file or existing printer file is required.");
    const value: PowerJob = { ...input };
    if (input.localPath) {
      const fileStat = await stat(input.localPath);
      if (!fileStat.isFile() || fileStat.size < 1) throw new Error("The print file is missing or empty.");
      const extension = extname(input.fileName).toLowerCase();
      if (![".gcode", ".3mf", ".bgcode"].includes(extension)) throw new Error("Unsupported print file extension.");
      const path = join(this.basePath, "files", `${attemptId}-${index}${extension}`);
      try {
        await copyFile(input.localPath, path);
        try {
          chmodSync(path, 0o600);
        } catch {
          /* Windows modes. */
        }
        const hash = createHash("sha256");
        for await (const chunk of createReadStream(path)) hash.update(chunk);
        const calculated = hash.digest("hex");
        if (input.fileHash && calculated !== input.fileHash)
          throw new Error("Print file changed before it could be retained. Upload it again.");
        value.localPath = path;
        value.fileHash = calculated;
        value.size = fileStat.size;
      } catch (error) {
        await unlink(path).catch(() => {});
        throw error;
      }
    }
    return value;
  }

  async createAttempt(input: { jobs: PowerJobInput[]; requestKey?: string }): Promise<PowerAttempt> {
    return await this.exclusive(async () => {
      if (!Array.isArray(input.jobs) || !input.jobs.length || input.jobs.length > 200)
        throw new Error("Choose between 1 and 200 printers.");
      const requestKey = input.requestKey || randomUUID();
      if (typeof requestKey !== "string" || requestKey.length < 8 || requestKey.length > 128)
        throw new Error("Invalid print request identifier.");
      const existing = this.db.prepare("SELECT data FROM attempts WHERE requestKey=?").get(requestKey);
      if (existing) {
        const attempt = JSON.parse(existing.data) as PowerAttempt;
        const signature = (jobs: PowerJobInput[]) =>
          jobs
            .map((job) =>
              JSON.stringify([
                job.printerId,
                job.fileName,
                job.remotePath || "",
                job.fileHash || "",
                job.sourceJobId ?? null,
                job.printOptions?.filamentSource ?? null,
                job.printOptions?.amsMapping ?? null,
                job.printOptions?.refillKeys ?? null,
              ]),
            )
            .sort()
            .join("|");
        const checked = await Promise.all(
          input.jobs.map(async (job) => {
            if (!job.localPath || job.fileHash) return job;
            const hash = createHash("sha256");
            for await (const chunk of createReadStream(job.localPath)) hash.update(chunk);
            return { ...job, fileHash: hash.digest("hex") };
          }),
        );
        if (signature(attempt.jobs) !== signature(checked))
          throw new Error("This request identifier was already used for a different print.");
        return attempt;
      }
      const ids = input.jobs.map((job) => job.printerId);
      if (new Set(ids).size !== ids.length) throw new Error("A printer can only appear once in a print request.");
      for (const id of ids)
        if (this.db.prepare("SELECT 1 FROM attempt_printers WHERE printerId=?").get(id))
          throw new Error(`Printer ${id} already has a pending print. Cancel that attempt first.`);
      const attempt: PowerAttempt = {
        id: randomUUID(),
        requestKey,
        jobs: [],
        status: "blocked",
        createdAt: this.now(),
        updatedAt: this.now(),
        dueAt: null,
        delayMinutes: null,
        reason: null,
        automatic: false,
      };
      try {
        for (let index = 0; index < input.jobs.length; index++)
          attempt.jobs.push(await this.retainJob(input.jobs[index], attempt.id, index));
        this.db.transaction(() => {
          this.db
            .prepare("INSERT INTO attempts(id,requestKey,data) VALUES (?,?,?)")
            .run(attempt.id, requestKey, JSON.stringify(attempt));
          for (const id of ids)
            this.db.prepare("INSERT INTO attempt_printers(printerId,attemptId) VALUES (?,?)").run(id, attempt.id);
        })();
        return attempt;
      } catch (error) {
        await Promise.allSettled(attempt.jobs.filter((job) => job.localPath).map((job) => unlink(job.localPath!)));
        throw error;
      }
    });
  }

  getAttempt(id: string): PowerAttempt {
    const attempt = this.get<PowerAttempt>("attempts", id);
    if (!attempt) throw new Error("Print attempt was not found.");
    return attempt;
  }
  scheduleAttempt(id: string, minutes: number): PowerAttempt {
    if (!this.isEnabled())
      throw new Error("Circuit power management is disabled. Deferred power starts are unavailable.");
    if (!DELAYS.has(minutes)) throw new Error("Choose a delay of 10, 20, 30, 40, 50 or 60 minutes.");
    const attempt = this.getAttempt(id);
    if (attempt.status === "scheduled" && attempt.delayMinutes === minutes) return attempt;
    if (attempt.status !== "blocked") throw new Error("This print attempt can no longer be scheduled.");
    attempt.status = "scheduled";
    attempt.delayMinutes = minutes;
    attempt.dueAt = this.now() + minutes * 60000;
    attempt.updatedAt = this.now();
    attempt.automatic = true;
    this.put("attempts", attempt);
    return attempt;
  }
  cancelAttempt(id: string, reason = "Cancelled by user."): PowerAttempt {
    const attempt = this.getAttempt(id);
    if (attempt.status === "cancelled") return attempt;
    if (!["blocked", "bed-blocked", "scheduled", "claimed"].includes(attempt.status))
      throw new Error("This print has already reached the printer. Use its normal stop controls if needed.");
    this.markAttempt(id, "cancelled", reason);
    this.releaseAttemptReservations(id);
    return this.getAttempt(id);
  }
  markAttempt(id: string, status: PowerAttemptStatus, reason?: string): PowerAttempt {
    if (
      ![
        "blocked",
        "bed-blocked",
        "scheduled",
        "claimed",
        "uploading",
        "starting",
        "started",
        "cancelled",
        "failed",
        "uncertain",
      ].includes(status)
    )
      throw new Error("Invalid print attempt state.");
    const attempt = this.getAttempt(id);
    if (TERMINAL.has(attempt.status) && status !== attempt.status)
      throw new Error("A completed print attempt cannot be dispatched again.");
    attempt.status = status;
    attempt.updatedAt = this.now();
    if (reason !== undefined) attempt.reason = reason;
    this.db.transaction(() => {
      this.put("attempts", attempt);
      if (TERMINAL.has(status)) this.db.prepare("DELETE FROM attempt_printers WHERE attemptId=?").run(id);
    })();
    return attempt;
  }
  holdForBedCheck(id: string, hold: BedCheckHold): PowerAttempt {
    const attempt = this.markAttempt(id, "bed-blocked", `B1 camera bed check: ${hold.reason}`);
    attempt.bedCheck = hold;
    attempt.automatic = false;
    attempt.dueAt = null;
    attempt.delayMinutes = null;
    this.db.transaction(() => {
      this.put("attempts", attempt);
      this.releaseAttemptReservations(id);
    })();
    return attempt;
  }
  markJobRegistered(id: string, printerId: number, fileHash: string | undefined, jobId: number): void {
    if (!Number.isInteger(jobId) || jobId < 1) return;
    const attempt = this.getAttempt(id);
    const job = attempt.jobs.find((value) => value.printerId === printerId);
    if (!job || job.fileHash !== fileHash) throw new Error("Retained job changed before its library record was saved.");
    job.registeredJobId = jobId;
    this.put("attempts", attempt);
  }
  claimBedCheckAttempt(id: string, inspectionId?: string): PowerAttempt {
    return this.db.transaction(() => {
      const attempt = this.getAttempt(id);
      if (
        attempt.status !== "bed-blocked" ||
        !attempt.bedCheck ||
        (inspectionId !== undefined && attempt.bedCheck.inspectionId !== inspectionId)
      )
        throw new Error("This B1 blocked request changed or is already being retried. Refresh its current inspection.");
      attempt.status = "claimed";
      attempt.updatedAt = this.now();
      attempt.automatic = false;
      attempt.dueAt = null;
      this.put("attempts", attempt);
      return attempt;
    })();
  }
  createAlert(
    printerId: number,
    message: string,
    attemptId: string | null = null,
    code = "POWER_DISPATCH",
  ): PowerAlert {
    if (!message || typeof message !== "string") throw new Error("An alert message is required.");
    const incident = `${attemptId || randomUUID()}:${printerId}:${code}`;
    const old = this.db.prepare("SELECT data FROM alerts WHERE incident=?").get(incident);
    if (old) return JSON.parse(old.data);
    const alert: PowerAlert = {
      id: randomUUID(),
      printerId,
      attemptId,
      code,
      message,
      source: "power",
      severity: "error",
      createdAt: this.now(),
      dismissedAt: null,
    };
    this.db
      .prepare("INSERT INTO alerts(id,incident,data) VALUES (?,?,?)")
      .run(alert.id, incident, JSON.stringify(alert));
    this.logger.warn(`Circuit control: ${message}`);
    return alert;
  }
  dismissAlert(id: string): void {
    const alert = this.get<PowerAlert>("alerts", id);
    if (!alert) throw new Error("Alert was not found.");
    alert.dismissedAt = this.now();
    this.put("alerts", alert);
  }
  failAttempt(id: string, reason: string, status: "failed" | "cancelled" | "uncertain" = "failed"): PowerAttempt {
    const attempt = this.markAttempt(id, status, reason);
    if (status !== "uncertain") this.releaseAttemptReservations(id);
    for (const job of attempt.jobs) this.createAlert(job.printerId, `${job.fileName}: ${reason}`, id);
    return attempt;
  }

  claimDueAttempts(options: { startup?: boolean } = {}): PowerAttempt[] {
    const claimed: PowerAttempt[] = [];
    this.db.transaction(() => {
      if (!this.isEnabled() && !options.startup) {
        this.cancelWaitingForDisabled(false);
        return;
      }
      for (const attempt of this.list<PowerAttempt>("attempts")) {
        if (options.startup) {
          if (["uploading", "starting"].includes(attempt.status))
            this.failAttempt(
              attempt.id,
              "FDM Monster restarted while this job was being sent. Its result is uncertain; check the printer. It will not be sent again automatically.",
              "uncertain",
            );
          else if (!this.isEnabled() && ["blocked", "scheduled", "claimed"].includes(attempt.status))
            this.cancelAttempt(attempt.id, "Cancelled because circuit power management is disabled.");
          else if (attempt.status === "claimed")
            this.failAttempt(
              attempt.id,
              "The deferred print was interrupted by a server restart before dispatch. It was cancelled to avoid starting unexpectedly.",
              "cancelled",
            );
          else if (attempt.status === "scheduled" && attempt.dueAt !== null && attempt.dueAt <= this.now())
            this.failAttempt(
              attempt.id,
              "The scheduled time passed while FDM Monster was offline. The print was cancelled and was not sent to the printer.",
              "cancelled",
            );
          continue;
        }
        if (attempt.status !== "scheduled" || attempt.dueAt === null || attempt.dueAt > this.now()) continue;
        attempt.status = "claimed";
        attempt.updatedAt = this.now();
        this.put("attempts", attempt);
        claimed.push(attempt);
      }
    })();
    return claimed;
  }

  async admitAttempt(id: string): Promise<PowerAssessment> {
    return await this.exclusive(async () => {
      const attempt = this.getAttempt(id);
      if (!["blocked", "claimed", "uploading", "starting"].includes(attempt.status))
        throw new Error("This print attempt is not available for dispatch.");
      try {
        this.assertSovolBedAllowsPrint(attempt.jobs.map((job) => job.printerId));
      } catch (error) {
        return { allowed: false, reason: errorMessage(error), circuits: [] };
      }
      if (!this.isEnabled())
        return attempt.automatic
          ? {
              allowed: false,
              reason: "Circuit power management is disabled. The automatic print was not started.",
              circuits: [],
            }
          : { allowed: true, circuits: [] };
      const targetIds = new Set(attempt.jobs.map((job) => job.printerId));
      let meters = this.list<PowerMeter>("meters");
      const affected = new Set(
        meters.filter((meter) => targetIds.has(meter.printerId)).map((meter) => meter.circuitId),
      );
      await Promise.allSettled(
        meters.filter((meter) => affected.has(meter.circuitId)).map((meter) => this.probeMeter(meter.id)),
      );
      const assessment: PowerAssessment = { allowed: true, circuits: [] };
      const allowances = new Map<number, number>();
      const printerTypes = new Map<number, number | undefined>();
      for (const job of attempt.jobs) {
        const printer = this.printerState ? await this.printerState(job.printerId) : undefined;
        printerTypes.set(job.printerId, printer?.printerType ?? Number(job.printerSnapshot?.printerType));
      }
      if (!this.isEnabled() || (attempt.automatic && this.disableRequested))
        return attempt.automatic
          ? {
              allowed: false,
              reason:
                "Circuit power management was disabled while this attempt was being checked. The automatic print was not started.",
              circuits: [],
            }
          : { allowed: true, circuits: [] };
      // Capture all mutable configuration after the last awaited readiness check.
      for (const job of attempt.jobs)
        allowances.set(job.printerId, this.getPrinterStartup(job.printerId, printerTypes.get(job.printerId)));
      meters = this.list<PowerMeter>("meters");
      const circuits = this.list<PowerCircuit>("circuits");
      const reservations = this.list<PowerReservation>("reservations");
      const bed = this.bedAllowance();
      // Recompute membership after awaited I/O. Newly assigned meters lack a fresh reading and fail closed.
      for (const meter of meters.filter((meter) => targetIds.has(meter.printerId))) affected.add(meter.circuitId);
      for (const circuitId of affected) {
        const circuit = circuits.find((value) => value.id === circuitId);
        if (!circuit) {
          assessment.allowed = false;
          assessment.reason ||= "The assigned circuit no longer exists.";
          continue;
        }
        const members = meters.filter((meter) => meter.circuitId === circuitId);
        let currentWatts = 0,
          projectedWatts = 0;
        for (const meter of members) {
          const value = this.readings.get(meter.id);
          let reading: PowerReading | undefined;
          try {
            if (!value?.reading || value.error) throw new Error(value?.error || "No live reading is available.");
            reading = this.checkReading(value.reading, meter.expectedMac);
          } catch (error) {
            assessment.allowed = false;
            assessment.reason ||= `${circuit.name}: ${meter.name} cannot be checked. ${errorMessage(error)} The print was not started.`;
            continue;
          }
          currentWatts += reading.watts;
          const held = reservations.find((reservation) => reservation.printerId === meter.printerId);
          const reserved = Math.max(
            held?.startupWatts || 0,
            bed?.printerId === meter.printerId ? bed.watts : 0,
            targetIds.has(meter.printerId) ? allowances.get(meter.printerId)! : 0,
          );
          projectedWatts += Math.max(reading.watts, reserved);
          if (targetIds.has(meter.printerId) && !reading.relayOn) {
            assessment.allowed = false;
            assessment.reason ||= `${meter.name} is switched off. Power the printer on before starting a print.`;
          }
          if (held && held.attemptId !== id && targetIds.has(meter.printerId)) {
            assessment.allowed = false;
            assessment.reason ||= `Printer ${meter.printerId} has another startup reservation. Check its current job before trying again.`;
          }
        }
        const values = {
          circuitId,
          name: circuit.name,
          maxWatts: circuit.maxWatts,
          currentWatts,
          reservedWatts: Math.max(0, projectedWatts - currentWatts),
          projectedWatts,
          availableWatts: circuit.maxWatts - projectedWatts,
          meterIds: members.map((meter) => meter.id),
        };
        assessment.circuits.push(values);
        if (projectedWatts > circuit.maxWatts) {
          assessment.allowed = false;
          assessment.reason ||= `${circuit.name} would draw ${Math.ceil(projectedWatts)} W, above its ${circuit.maxWatts} W limit (${Math.ceil(currentWatts)} W measured now, including startup allowances).`;
        }
      }
      const fresh = this.getAttempt(id);
      if (fresh.status !== attempt.status || fresh.updatedAt !== attempt.updatedAt)
        throw new Error("The print attempt changed while its circuit was checked. No print was started.");
      if (assessment.allowed)
        this.db.transaction(() => {
          for (const meter of meters.filter((meter) => targetIds.has(meter.printerId))) {
            const existing = reservations.find(
              (reservation) => reservation.printerId === meter.printerId && reservation.attemptId === id,
            );
            const reservation: PowerReservation = {
              id: existing?.id || randomUUID(),
              attemptId: id,
              printerId: meter.printerId,
              circuitId: meter.circuitId,
              startupWatts: allowances.get(meter.printerId)!,
              createdAt: existing?.createdAt ?? this.now(),
              ...(existing?.activeObservedAt ? { activeObservedAt: existing.activeObservedAt } : {}),
            };
            this.db
              .prepare(
                "INSERT INTO reservations(id,printerId,attemptId,data) VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
              )
              .run(reservation.id, reservation.printerId, id, JSON.stringify(reservation));
          }
        })();
      if (!assessment.allowed) {
        fresh.reason = assessment.reason || "Circuit capacity could not be verified.";
        fresh.updatedAt = this.now();
        this.put("attempts", fresh);
      }
      return assessment;
    });
  }

  releaseAttemptReservations(id: string): void {
    this.db.prepare("DELETE FROM reservations WHERE attemptId=?").run(id);
  }
  async resolveUncertainAttempt(id: string): Promise<PowerAttempt> {
    return await this.exclusive(async () => {
      const attempt = this.getAttempt(id);
      if (attempt.status !== "uncertain") throw new Error("This attempt does not need an uncertain-start resolution.");
      if (!this.printerState) throw new Error("Printer readiness cannot be verified. Reservations were kept.");
      for (const job of attempt.jobs) {
        const printer = await this.printerState(job.printerId);
        if (!printer.exists || printer.connected !== true || printer.busy)
          throw new Error(
            "Every printer in this batch must be connected and idle before its uncertain-start reservation can be cleared.",
          );
      }
      // This only releases the accounting hold; it never dispatches, resumes or cancels a physical print.
      this.releaseAttemptReservations(id);
      attempt.reason =
        "Uncertain start reviewed: printers verified connected and idle. Capacity reservation released; this attempt will not be sent again.";
      attempt.updatedAt = this.now();
      this.put("attempts", attempt);
      return attempt;
    });
  }
  observeWarmup(
    printerId: number,
    observation: { thermalReady: boolean; busy: boolean; terminalIdle?: boolean; connected?: boolean },
  ): void {
    for (const reservation of this.list<PowerReservation>("reservations").filter(
      (value) => value.printerId === printerId,
    )) {
      const attempt = this.getAttempt(reservation.attemptId);
      // Time alone never frees a reservation: an offline or unconfirmed heater can still consume full power.
      if (attempt.status !== "started" || observation.connected !== true) continue;
      if (observation.busy && reservation.activeObservedAt === undefined) {
        reservation.activeObservedAt = this.now();
        this.put("reservations", reservation);
      }
      const observedActive = reservation.activeObservedAt !== undefined;
      const warmed =
        observedActive && observation.busy && observation.thermalReady && this.now() - reservation.createdAt >= 60000;
      const finished =
        observedActive &&
        !observation.busy &&
        observation.terminalIdle === true &&
        this.now() > reservation.activeObservedAt!;
      if (warmed || finished) this.remove("reservations", reservation.id);
    }
  }

  /** Retained bytes are independent of FileStorageService and only this dedicated directory is cleaned. */
  async cleanupExpired(): Promise<void> {
    await this.exclusive(async () => {
      const day = 24 * 60 * 60 * 1000;
      const filesRoot = resolve(this.basePath, "files") + sep;
      for (const original of this.list<PowerAttempt>("attempts")) {
        let attempt = original;
        const expiredBlocked =
          ["blocked", "bed-blocked"].includes(attempt.status) && this.now() - attempt.updatedAt > day;
        if (expiredBlocked)
          attempt = this.cancelAttempt(
            attempt.id,
            "The unconfirmed print request expired after 24 hours. No print was sent.",
          );
        if (
          !["started", "cancelled", "failed"].includes(attempt.status) ||
          (!expiredBlocked && this.now() - attempt.updatedAt < day) ||
          this.list<PowerReservation>("reservations").some((value) => value.attemptId === attempt.id)
        )
          continue;
        for (const job of attempt.jobs) {
          if (!job.localPath) continue;
          const target = resolve(job.localPath);
          if (!target.startsWith(filesRoot) || !target.slice(filesRoot.length).startsWith(`${attempt.id}-`))
            throw new Error("Refusing to remove a retained file outside circuit monitoring storage.");
          try {
            await unlink(target);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          }
        }
        if (
          this.now() - attempt.updatedAt > 7 * day &&
          !this.list<PowerAlert>("alerts").some((value) => value.attemptId === attempt.id && !value.dismissedAt)
        )
          this.remove("attempts", attempt.id);
      }
      for (const alert of this.list<PowerAlert>("alerts"))
        if (alert.dismissedAt && this.now() - alert.dismissedAt > 7 * day) this.remove("alerts", alert.id);
    });
  }
}
