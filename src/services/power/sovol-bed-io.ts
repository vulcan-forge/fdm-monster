import type { PrinterDto } from "../interfaces/printer.dto";
import { currentJournalAllowsRest, latestCooldownEntry } from "./sovol-bed-rest";

// Recorded by the fleet's physical-printer audit. Addresses may change after DHCP.
export const enrolledBeds = [
  [8, "S1", process.env.FDMM_S1_MAC?.toLowerCase() ?? ""],
  [6, "S2", process.env.FDMM_S2_MAC?.toLowerCase() ?? ""],
  [7, "S3", process.env.FDMM_S3_MAC?.toLowerCase() ?? ""],
  [10, "S4", process.env.FDMM_S4_MAC?.toLowerCase() ?? ""],
  [23, "S5", process.env.FDMM_S5_MAC?.toLowerCase() ?? ""],
  [24, "S6", process.env.FDMM_S6_MAC?.toLowerCase() ?? ""],
  [26, "S7", process.env.FDMM_S7_MAC?.toLowerCase() ?? ""],
  [27, "S8", process.env.FDMM_S8_MAC?.toLowerCase() ?? ""],
  [28, "S9", process.env.FDMM_S9_MAC?.toLowerCase() ?? ""],
  [33, "S10", process.env.FDMM_S10_MAC?.toLowerCase() ?? ""],
  [34, "S11", process.env.FDMM_S11_MAC?.toLowerCase() ?? ""],
  [35, "S12", process.env.FDMM_S12_MAC?.toLowerCase() ?? ""],
] as const;
export type BedSample = {
  id: number;
  name: string;
  idle: boolean;
  printing: boolean;
  temperature: number;
  target: number;
  power: number;
  uptime: number;
  recoveryPending: boolean | null;
  restTarget: number | null;
  reason: string | null;
  commandedCooldown?: boolean | null;
  cooldownCommandAt?: number | null;
};
export type BedRow = { id: number; name: string; enabled: boolean; sample: BedSample | null; reason: string | null };
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const query =
  "/printer/objects/query?webhooks=state&print_stats=state&pause_resume=is_paused&virtual_sdcard=is_active&idle_timeout=state&heater_bed=temperature,target,power&extruder=target&toolhead=estimated_print_time&gcode_macro%20_VULCAN_KEEP_WARM=bed_temp&save_variables=variables";

export class SovolBedIO {
  private coldHistory = new Map<
    number,
    { seenAt: number; uptime: number; checkedAt: number; off: boolean | null; timestamp: number | null }
  >();
  constructor(private list: () => Promise<PrinterDto[]>) {}

  private async request(p: PrinterDto, path: string, script?: string) {
    const u = new URL(p.printerURL);
    if (
      u.protocol !== "http:" ||
      !/^192\.168\.1\.\d+$/.test(u.hostname) ||
      u.username ||
      u.password ||
      (u.pathname !== "/" && u.pathname !== "") ||
      u.search ||
      u.hash
    )
      throw Error("Registered printer URL is outside the farm.");
    const headers: Record<string, string> = {};
    if (p.apiKey) headers["X-Api-Key"] = p.apiKey;
    if (script) headers["Content-Type"] = "application/json";
    const r = await fetch(new URL(path, u.origin), {
      redirect: "error",
      signal: AbortSignal.timeout(3500),
      method: script ? "POST" : "GET",
      headers,
      ...(script ? { body: JSON.stringify({ script }) } : {}),
    });
    if (!r.ok) throw Error("Moonraker returned HTTP " + r.status + ".");
    const body = (await r.json()) as { error?: unknown; result: Record<string, any> };
    if (body.error || !("result" in body)) throw Error("Moonraker returned an invalid response.");
    return body.result;
  }

  private async cooldownHistory(p: PrinterDto, uptime: number, fresh: boolean) {
    const now = Date.now(),
      prior = this.coldHistory.get(p.id);
    const gap = prior ? now - prior.seenAt : Infinity;
    if (
      !fresh &&
      prior &&
      gap >= 0 &&
      gap <= 90_000 &&
      uptime >= prior.uptime &&
      Math.abs(uptime - prior.uptime - gap / 1000) < 10 &&
      (prior.off !== null || now - prior.checkedAt < 60_000)
    ) {
      prior.seenAt = now;
      prior.uptime = uptime;
      return prior;
    }
    let off: boolean | null = null;
    let timestamp: number | null = null;
    try {
      const { gcode_store } = await this.request(p, "/server/gcode_store?count=1000");
      if (
        Array.isArray(gcode_store) &&
        gcode_store.every((e) => typeof e?.type === "string" && typeof e?.message === "string" && finite(e.time))
      ) {
        const lastOff = latestCooldownEntry(gcode_store);
        off = !!lastOff;
        timestamp = lastOff?.time ?? null;
      }
    } catch {
      /* An unknown local cooldown blocks automatic restoration. */
    }
    const result = { seenAt: now, uptime, checkedAt: now, off, timestamp };
    this.coldHistory.set(p.id, result);
    return result;
  }

  private async inspect(p: PrinterDto, mac: string, freshCooldown = false): Promise<BedSample> {
    const host = new URL(p.printerURL).hostname;
    const [machine, data] = await Promise.all([this.request(p, "/machine/system_info"), this.request(p, query)]);
    const found =
      !!mac &&
      Object.values(machine?.system_info?.network ?? {}).some(
        (iface: any) =>
          iface?.mac_address?.toLowerCase() === mac && iface.ip_addresses?.some((addr: any) => addr.address === host),
      );
    if (!found) throw Error("The device at the saved IP does not match this printer.");
    const s = data.status,
      h = s?.heater_bed,
      uptime = s?.toolhead?.estimated_print_time;
    if (
      s?.webhooks?.state !== "ready" ||
      !finite(h?.temperature) ||
      !finite(h?.target) ||
      !finite(h?.power) ||
      h.power < 0 ||
      h.power > 1 ||
      !finite(uptime)
    )
      throw Error("Klipper is unavailable or heater telemetry is incomplete.");
    const recovery = s.save_variables?.variables?.was_interrupted,
      rest = s["gcode_macro _VULCAN_KEEP_WARM"]?.bed_temp;
    const busy =
      !["standby", "complete", "cancelled"].includes(s.print_stats?.state) ||
      s.pause_resume?.is_paused !== false ||
      s.virtual_sdcard?.is_active !== false ||
      !["Idle", "Ready"].includes(s.idle_timeout?.state) ||
      s.extruder?.target !== 0;
    const reason = busy
      ? "Printing, paused, or performing another operation."
      : recovery !== false
        ? "Power-loss recovery must be cleared on the printer."
        : rest !== 45
          ? "The verified 45°C rest setting is missing."
          : null;
    let commandedCooldown: boolean | null | undefined;
    let cooldownCommandAt: number | null | undefined;
    if (!reason && h.target === 0) {
      const journal = await this.cooldownHistory(p, uptime, freshCooldown);
      commandedCooldown = journal.off;
      cooldownCommandAt = journal.timestamp;
    } else this.coldHistory.delete(p.id);
    return {
      id: p.id,
      name: p.name,
      idle: !busy,
      printing: s.print_stats?.state === "printing",
      temperature: h.temperature,
      target: h.target,
      commandedCooldown,
      cooldownCommandAt,
      power: h.power,
      uptime,
      recoveryPending: typeof recovery === "boolean" ? recovery : null,
      restTarget: rest === 45 ? 45 : null,
      reason,
    };
  }

  async fleet(): Promise<BedRow[]> {
    const inventory = await this.list();
    return Promise.all(
      enrolledBeds.map(async ([id, name, mac]) => {
        if (!mac) return { id, name, enabled: false, sample: null, reason: "No verified MAC configured." };
        const p = inventory.find((printer) => printer.id === id);
        if (!p || p.name !== name || p.printerType !== 1)
          return {
            id,
            name,
            enabled: false,
            sample: null,
            reason: "Printer no longer matches its registered identity.",
          };
        try {
          const sample = await this.inspect(p, mac);
          return { id, name, enabled: p.enabled, sample, reason: p.enabled ? sample.reason : "Printer is disabled." };
        } catch (e) {
          return { id, name, enabled: p.enabled, sample: null, reason: (e as Error).message || "Printer unavailable." };
        }
      }),
    );
  }

  async cooldownAcknowledgement(id: number): Promise<number | null> {
    const enrolled = enrolledBeds.find((x) => x[0] === id),
      p = (await this.list()).find((printer) => printer.id === id);
    if (!enrolled || !p?.enabled || p.name !== enrolled[1] || p.printerType !== 1)
      throw Error("Printer registration changed.");
    const s = await this.inspect(p, enrolled[2], true);
    if (s.reason || (s.target === 0 && typeof s.commandedCooldown !== "boolean"))
      throw Error(s.reason || "The local cooldown history could not be verified.");
    return s.cooldownCommandAt ?? null;
  }

  async setTarget(
    id: number,
    before: number,
    target: 45 | 60,
    checkDispatch: () => boolean,
    acknowledgedCooldown?: number | null,
  ) {
    const enrolled = enrolledBeds.find((x) => x[0] === id),
      p = (await this.list()).find((printer) => printer.id === id);
    if (!enrolled || !p?.enabled || p.name !== enrolled[1] || p.printerType !== 1)
      throw Error("Printer registration changed.");
    const autoRest = before === 0 && target === 45;
    const s = await this.inspect(p, enrolled[2], autoRest);
    if (autoRest && (s.commandedCooldown === undefined || !currentJournalAllowsRest(s, acknowledgedCooldown)))
      throw Error("A local cooldown was requested or its history could not be verified.");
    if (s.reason || s.target !== before || !checkDispatch())
      throw Error(s.reason || "The printer target or job changed. Check the current printer state.");
    await this.request(p, "/printer/gcode/script", "SET_HEATER_TEMPERATURE HEATER=heater_bed TARGET=" + target);
  }
}
