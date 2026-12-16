import { randomUUID } from "node:crypto";
import { observeRest, rearmRest, restRequested, type RestMemory } from "./sovol-bed-rest";
import type { BedRow, BedSample, SovolBedIO } from "./sovol-bed-io";

type Entry = {
  printerId: number;
  name: string;
  status: "queued" | "heating" | "ready" | "skipped" | "failed";
  message: string;
};
type Run = {
  id: string;
  status: "running" | "complete" | "failed" | "cancelled";
  message: string;
  entries: Entry[];
  createdAt: number;
};
type Lane = {
  id: number;
  target: 45 | 60;
  previous: number;
  started: number;
  runId: string | null;
  stableSince: number | null;
};
type Hold = { runId: string; until: number; uptime: number; at: number };
type Saved = {
  run: Run | null;
  lane: Lane | null;
  holds: Record<number, Hold>;
  rest: Record<number, RestMemory>;
  disabled: number[];
  retry: Record<number, number>;
};
const initial = (): Saved => ({ run: null, lane: null, holds: {}, rest: {}, disabled: [], retry: {} });
const holdMs = 30 * 60_000,
  rampTimeout = 30 * 60_000,
  queueTimeout = 4 * 60 * 60_000;
const settled = (s: BedSample, target: number) => Math.abs(s.temperature - target) <= 1 && s.power <= 0.65;
const ramping = (s: BedSample) => s.target > 0 && (s.target - s.temperature > 2 || s.power >= 0.8);
const errorText = (e: unknown) => (e instanceof Error ? e.message : "Heater operation could not be confirmed.");
type Ports = {
  io: Pick<SovolBedIO, "fleet" | "setTarget" | "cooldownAcknowledgement">;
  read: () => Saved | undefined;
  save: (v: Saved) => void;
  reserve: (id: number) => Promise<void>;
  release: () => void;
  dispatching: (id?: number) => boolean;
  now?: () => number;
};

export class SovolBedWarmup {
  private pending: Promise<unknown> = Promise.resolve();
  private poll?: Promise<void>;
  private snapshot?: { at: number; rows: BedRow[] };
  private querying?: Promise<BedRow[]>;
  private readonly now: () => number;
  constructor(private ports: Ports) {
    this.now = ports.now ?? Date.now;
  }

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.pending.then(fn, fn);
    this.pending = next.catch(() => {});
    return next;
  }

  private async fleet(fresh: boolean): Promise<BedRow[]> {
    if (!fresh && this.snapshot && this.now() - this.snapshot.at < 30_000) return this.snapshot.rows;
    this.querying ??= this.ports.io
      .fleet()
      .then((rows) => {
        this.snapshot = { rows, at: this.now() };
        return rows;
      })
      .finally(() => {
        this.querying = undefined;
      });
    return this.querying;
  }

  private eligibility(d: Saved, r: BedRow) {
    if (!r.enabled) return r.reason || "This Sovol is disabled in FDM Monster.";
    if (d.disabled.includes(r.id)) return "Automatic bed management is off for maintenance.";
    if (r.reason || !r.sample) return r.reason || "No verified heater telemetry.";
    if (this.ports.dispatching(r.id)) return "A print is being dispatched.";
    if (![0, 45, 60].includes(r.sample.target)) return "An operator or another application set a different bed target.";
    return null;
  }

  private view(d: Saved, rows: BedRow[]) {
    const lane = d.lane,
      row = rows.find((r) => r.id === lane?.id);
    return {
      run: d.run,
      lane: lane
        ? {
            printerId: lane.id,
            name: row?.name ?? String(lane.id),
            target: lane.target,
            message: row?.sample
              ? "Waiting for " + row.name + " to settle at " + lane.target + "°C."
              : "Holding for " +
                (row?.name ?? lane.id) +
                ": heater telemetry was lost after a command. Restore its connection to verify the bed before another warmup.",
          }
        : null,
      printers: rows.map((r) => {
        const reason = this.eligibility(d, r);
        return {
          id: r.id,
          name: r.name,
          eligible: !reason,
          reason,
          temperature: r.sample?.temperature ?? null,
          target: r.sample?.target ?? null,
          restEnabled: !d.disabled.includes(r.id),
          restPaused: d.rest[r.id]?.manualCooldown ?? false,
        };
      }),
    };
  }

  async state() {
    const rows = await this.fleet(false);
    return this.view(this.ports.read() ?? initial(), rows);
  }

  start(ids: number[]) {
    return this.exclusive(async () => {
      const d = this.ports.read() ?? initial();
      if (d.run?.status === "running") throw Error("A group warmup is already running.");
      if (!Array.isArray(ids) || !ids.length || ids.length > 12 || new Set(ids).size !== ids.length)
        throw Error("Select distinct Sovol printers.");
      const rows = await this.fleet(true);
      const entries = ids.map((printerId) => {
        const r = rows.find((x) => x.id === printerId);
        if (!r) throw Error("Selected printer is not an enrolled Sovol.");
        const reason = this.eligibility(d, r);
        if (reason) throw Error(r.name + ": " + reason);
        return { printerId, name: r.name, status: "queued" as const, message: "" };
      });
      d.run = {
        id: randomUUID(),
        createdAt: this.now(),
        status: "running",
        entries,
        message: "Waiting for a free bed-heating slot.",
      };
      this.ports.save(d);
      return this.view(d, rows);
    });
  }

  private end(d: Saved, status: "complete" | "cancelled" | "failed", message: string) {
    const r = d.run!;
    r.status = status;
    r.message = message;
    for (const e of r.entries)
      if (e.status === "queued" || e.status === "heating") {
        e.status = "skipped";
        e.message = message;
      }
    for (const h of Object.values(d.holds))
      if (h.runId === r.id) h.until = this.now() + (status === "complete" ? holdMs : 0);
  }

  cancel(id: string) {
    return this.exclusive(async () => {
      const d = this.ports.read() ?? initial();
      if (d.run?.id !== id) throw Error("The selected group warmup has changed.");
      if (d.run.status === "running") {
        this.end(d, "cancelled", "Cancelled. Queued beds will not start.");
        this.ports.save(d);
      }
      return this.view(d, await this.fleet(false));
    });
  }

  preference(id: number, enabled: boolean) {
    return this.exclusive(async () => {
      const d = this.ports.read() ?? initial(),
        rows = await this.fleet(enabled);
      const row = rows.find((r) => r.id === id);
      if (!row || typeof enabled !== "boolean") throw Error("Invalid Sovol bed-management preference.");
      d.disabled = d.disabled.filter((x) => x !== id);
      if (!enabled) {
        d.disabled.push(id);
        delete d.holds[id];
      }
      if (enabled && !row.sample)
        throw Error("To resume automatic bed management, restore the printer connection first.");
      if (enabled && row.sample?.idle && row.sample.target === 0) {
        const acknowledgedCooldown = await this.ports.io.cooldownAcknowledgement(id);
        d.rest[id] = rearmRest(
          { ...row.sample, commandedCooldown: acknowledgedCooldown !== null, cooldownCommandAt: acknowledgedCooldown },
          this.now(),
          acknowledgedCooldown,
        );
      } else {
        delete d.rest[id];
      }
      delete d.retry[id];
      this.ports.save(d);
      return this.view(d, rows);
    });
  }

  tick(): Promise<void> {
    this.poll ??= this.exclusive(() => this.step()).finally(() => {
      this.poll = undefined;
    });
    return this.poll;
  }

  private async step() {
    const rows = await this.fleet(true),
      d = this.ports.read() ?? initial(),
      now = this.now();
    for (const { id, enabled, sample } of rows)
      if (enabled && sample && !d.disabled.includes(id)) d.rest[id] = observeRest(d.rest[id], sample, now);
    // Persist intents before writes. After an interrupted request, observations decide whether it is safe to move on.
    try {
      const run = d.run;
      if (run?.status === "running" && now - run.createdAt > queueTimeout)
        this.end(d, "failed", "Group warmup expired while waiting for capacity or telemetry.");
      await this.restoreHolds(d, rows);
      if (d.lane && !this.advance(d, rows, now)) return;
      if (!d.lane) this.ports.release();
      if (run?.status === "running" && !run.entries.some((e) => e.status === "queued")) {
        for (const entry of run.entries.filter((e) => e.status === "ready")) {
          const row = rows.find((r) => r.id === entry.printerId),
            sample = row?.sample;
          if (
            !row ||
            !sample ||
            this.eligibility(d, row) ||
            sample.target !== 60 ||
            Math.abs(sample.temperature - 60) > 2
          ) {
            entry.status = "skipped";
            entry.message = "Bed no longer idle and holding 60°C at the final check.";
          }
        }
        const missing = run.entries.some((e) => e.status !== "ready");
        this.end(
          d,
          missing ? "failed" : "complete",
          missing
            ? "Warmup ended with skipped or failed beds."
            : "Selected beds reached 60°C. Managed beds return to 45°C after 30 minutes.",
        );
      }
      if (this.ports.dispatching()) {
        if (run?.status === "running") run.message = "Waiting for a print dispatch.";
        return;
      }
      const hot = rows.find((r) => r.sample && ramping(r.sample));
      if (hot) {
        if (run?.status === "running") run.message = "Waiting for " + hot.name + " to finish heating.";
        return;
      }
      if (run?.status === "running") {
        for (const e of run.entries.filter((e) => e.status === "queued")) {
          const r = rows.find((x) => x.id === e.printerId),
            reason = r ? this.eligibility(d, r) : "Printer registration changed.";
          if (!r?.sample || reason) {
            e.status = "skipped";
            e.message = reason ?? "Printer unreachable.";
            continue;
          }
          await this.claim(d, r.sample, 60, run.id);
          return;
        }
      } else {
        const r = rows.find(
          (r) =>
            r.sample &&
            !d.holds[r.id] &&
            !this.eligibility(d, r) &&
            !d.disabled.includes(r.id) &&
            (d.retry[r.id] ?? 0) <= now &&
            d.rest[r.id] &&
            restRequested(d.rest[r.id]),
        );
        if (r?.sample) await this.claim(d, r.sample, 45, null);
      }
    } finally {
      this.ports.save(d);
    }
  }

  private async restoreHolds(d: Saved, rows: BedRow[]) {
    for (const [key, h] of Object.entries(d.holds)) {
      const id = Number(key),
        row = rows.find((r) => r.id === id),
        s = row?.sample;
      if (d.disabled.includes(id) || row?.enabled === false) {
        delete d.holds[id];
        continue;
      }
      if (!s) continue;
      // A print, reboot, or external target change ends the server's ownership.
      if (s.printing || s.uptime < h.uptime - 1 || (s.target !== 60 && this.now() - h.at > 30_000)) {
        delete d.holds[id];
        continue;
      }
      if (h.until > this.now() || s.reason || s.target !== 60 || this.ports.dispatching(id)) continue;
      // A cooling command may only lower an owned target, never heat a cold bed alongside the current ramp.
      if (s.temperature < 45 && d.lane?.id !== id) continue;
      try {
        await this.ports.io.setTarget(id, 60, 45, () => !this.ports.dispatching(id));
        delete d.holds[id];
      } catch {
        /* Fresh state is checked again on the next tick. */
      }
    }
  }

  private advance(d: Saved, rows: BedRow[], now: number) {
    const l = d.lane!,
      row = rows.find((r) => r.id === l.id),
      s = row?.sample,
      run = l.runId === d.run?.id ? d.run : null;
    if (d.run?.status === "running" && d.run !== run)
      d.run.message = "Waiting for " + (row?.name ?? "the previous bed") + " to finish heating.";
    const entry = run?.entries.find((e) => e.printerId === l.id);
    if (now - l.started > rampTimeout && run?.status === "running") {
      if (entry) {
        entry.status = "failed";
        entry.message = "Bed did not settle before the warmup timeout.";
      }
      this.end(d, "failed", entry?.message ?? "Bed warmup expired.");
    }
    if (!s) {
      l.stableSince = null;
      if (run?.status === "running") run.message = "Waiting for verified heater telemetry from " + row?.name + ".";
      return false;
    }
    if (s.target === l.target && settled(s, l.target)) {
      if (l.stableSince === null || now - l.stableSince > 90_000) l.stableSince = now;
      if (now - l.stableSince < 30_000) return false;
      if (run?.status === "running" && entry) {
        entry.status = s.reason ? "skipped" : "ready";
        entry.message = s.reason ?? "Bed reached 60°C.";
      }
    } else {
      l.stableSince = null;
      if ((s.target === l.target || ramping(s)) && !d.disabled.includes(l.id)) return false;
      if (now - l.started < 30_000) return false;
      if (run?.status === "running" && entry) {
        entry.status = "skipped";
        entry.message = "Bed target changed, or the printer entered maintenance.";
      }
      d.retry[l.id] = now + 10 * 60_000;
    }
    d.lane = null;
    this.ports.release();
    return true;
  }

  private async claim(d: Saved, s: BedSample, target: 45 | 60, runId: string | null) {
    const now = this.now(),
      run = d.run?.id === runId ? d.run : null,
      entry = run?.entries.find((e) => e.printerId === s.id);
    if (s.target !== target) {
      try {
        await this.ports.reserve(s.id);
      } catch (e) {
        if (run) run.message = "Waiting for circuit capacity: " + errorText(e);
        d.retry[s.id] = now + 60_000;
        return;
      }
      if (!this.snapshot || this.now() - this.snapshot.at > 5_000) {
        const checked = await this.fleet(true),
          current = checked.find((r) => r.id === s.id);
        if (
          !current ||
          this.eligibility(d, current) ||
          current.sample?.target !== s.target ||
          checked.some((r) => r.sample && ramping(r.sample))
        ) {
          this.ports.release();
          if (run) run.message = "Waiting for fresh idle heater readings.";
          return;
        }
      }
    }
    d.lane = { id: s.id, target, previous: s.target, started: now, stableSince: null, runId };
    if (run && entry) {
      entry.status = "heating";
      entry.message = "Waiting for the bed temperature and heater power to settle.";
      run.message = "Warming " + s.name + ".";
    }
    if (s.target === target) {
      if (target === 60 && d.holds[s.id] && runId) {
        d.holds[s.id].runId = runId;
        d.holds[s.id].until = Number.MAX_SAFE_INTEGER;
      }
      return;
    }
    if (target === 60 && runId) d.holds[s.id] = { runId, until: Number.MAX_SAFE_INTEGER, uptime: s.uptime, at: now };
    this.ports.save(d);
    try {
      await this.ports.io.setTarget(
        s.id,
        s.target,
        target,
        () => !this.ports.dispatching(),
        d.rest[s.id]?.acknowledgedCooldown,
      );
    } catch (e) {
      if (run && entry) {
        entry.status = "failed";
        entry.message = errorText(e);
        this.end(d, "failed", "Stopped at " + s.name + ": " + entry.message);
      }
      d.retry[s.id] = now + 10 * 60_000;
      // A timeout can mean that the firmware already accepted the command. Keep the slot until a fresh read resolves it.
    }
  }
}
