import type { PrintAms, PrintAmsData, PrintTray } from "./mqtt-message.types";
import type { BambuAmsStatus } from "./bambu-print-options";

/** Firmware encodes AMS and tray presence as hexadecimal bit masks. */
function bits(value: string | undefined): number | undefined {
  return typeof value === "string" && /^(?:0x)?[0-9a-f]{1,4}$/i.test(value)
    ? Number.parseInt(value.replace(/^0x/i, ""), 16)
    : undefined;
}

function mergeById<T extends { id: string }>(
  previous: T[],
  updates: T[],
  merge: (old: T | undefined, next: T) => T,
): T[] {
  const result = new Map(previous.map((value) => [String(value.id), value]));
  for (const value of updates) result.set(String(value.id), merge(result.get(String(value.id)), value));
  return [...result.values()];
}

/** P1 reports are nested deltas, so replacing the AMS object loses slot metadata. */
export function mergeBambuAms(previous: PrintAms | undefined, delta: PrintAms): PrintAms {
  const result: PrintAms = { ...previous, ...delta };
  if (delta.ams) {
    result.ams = mergeById(previous?.ams || [], delta.ams, (old, next): PrintAmsData => ({
      ...old,
      ...next,
      tray: next.tray
        ? mergeById<PrintTray>(old?.tray || [], next.tray, (before, update) => ({ ...before, ...update }))
        : old?.tray,
    }));
  }
  const units = bits(result.ams_exist_bits);
  const trays = bits(result.tray_exist_bits);
  if (units !== undefined) result.ams = result.ams?.filter((unit) => (units & (1 << Number(unit.id))) !== 0);
  if (units === 0) result.ams = [];
  // An explicitly empty tray must not retain the previous spool's material or color.
  if (delta.tray_exist_bits !== undefined && trays !== undefined) {
    result.ams = result.ams?.map((unit) => ({
      ...unit,
      tray: unit.tray?.map((tray) => (trays & (1 << (Number(unit.id) * 4 + Number(tray.id))) ? tray : { id: tray.id })),
    }));
  }
  return result;
}

export function completeBambuAmsReport(ams: PrintAms | undefined): boolean {
  const units = bits(ams?.ams_exist_bits);
  const trays = bits(ams?.tray_exist_bits);
  if (units === undefined || trays === undefined || units > 15) return false;
  for (let unit = 0; unit < 4; unit++) {
    if (!(units & (1 << unit))) continue;
    const report = ams?.ams?.find((value) => String(value.id) === String(unit));
    if (!report || [0, 1, 2, 3].some((slot) => !report.tray?.some((value) => String(value.id) === String(slot))))
      return false;
  }
  return true;
}

export function bambuAmsStatus(ams: PrintAms | undefined, receivedAt: number | null): BambuAmsStatus {
  const units = bits(ams?.ams_exist_bits) || 0;
  const trays = bits(ams?.tray_exist_bits) || 0;
  const slots: BambuAmsStatus["slots"] = [];
  for (let unit = 0; unit < 4; unit++) {
    if (!(units & (1 << unit))) continue;
    for (let tray = 0; tray < 4; tray++) {
      const slot = unit * 4 + tray;
      const data = ams?.ams
        ?.find((value) => Number(value.id) === unit)
        ?.tray?.find((value) => Number(value.id) === tray);
      slots.push({
        slot,
        label: `AMS ${unit + 1} · Slot ${tray + 1}`,
        material: data?.tray_type || "",
        color: data?.tray_color || "",
        occupied: !!(trays & (1 << slot)),
      });
    }
  }
  return { connected: units !== 0, receivedAt, slots };
}
