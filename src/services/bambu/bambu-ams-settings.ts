import { createHash } from "node:crypto";
import { z } from "zod";
import { ConflictException } from "@/exceptions/runtime.exceptions";
import { bambuAmsStatus, completeBambuAmsReport } from "./bambu-ams";
import type { PrintData, PrintTray } from "./mqtt-message.types";
import type { BambuAmsStatus, BambuPrintOptions } from "./bambu-print-options";

// Bambu Studio resources/profiles/BBL/filament, P1S system presets.
// Only the server supplies profile identifiers and temperature bounds.
const plaBasic = { material: "PLA", label: "Bambu PLA Basic", id: "GFA00", setting: "GFSA00", min: 190, max: 240 };
export const amsProfiles = [
  plaBasic,
  { material: "PLA", id: "GFL99", setting: "GFSL99", min: 190, max: 240 },
  { material: "PETG", id: "GFG99", setting: "GFSG99", min: 220, max: 270 },
  { material: "ABS", id: "GFB99", setting: "GFSB99", min: 240, max: 280 },
  { material: "ASA", id: "GFB98", setting: "GFSB98", min: 240, max: 280 },
];

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const slotEdit = z
  .object({
    slot: z.number().int().min(0).max(3),
    profile: z.string().refine((id) => amsProfiles.some((p) => p.id === id)),
    color: z.string().regex(/^[0-9A-F]{6}$/),
  })
  .strict();

export const amsEditSchema = z
  .object({
    revision: z.string().regex(/^[a-f0-9]{64}$/),
    slots: z.array(slotEdit).max(4),
    autoRefill: z.boolean().optional(),
  })
  .strict()
  .refine(
    (edit) =>
      (edit.slots.length || edit.autoRefill !== undefined) &&
      new Set(edit.slots.map((s) => s.slot)).size === edit.slots.length,
  );
export type AmsEdit = z.infer<typeof amsEditSchema>;

export function refillEnabled(state: PrintData): boolean | null {
  // P1S uses home_flag. On firmware reporting cfg, its hex bitfield takes precedence.
  if (state.cfg !== undefined) {
    if (typeof state.cfg !== "string" || !/^[0-9a-f]+$/i.test(state.cfg)) return null;
    return !!(Number.parseInt(state.cfg.slice(-5), 16) & (1 << 18));
  }
  return Number.isInteger(state.home_flag) ? !!(state.home_flag! & (1 << 10)) : null;
}

function spoolKey(tray?: PrintTray) {
  if (
    !tray?.tray_info_idx ||
    !tray.tray_type ||
    !/^[0-9A-F]{8}$/i.test(tray.tray_color || "") ||
    !/^\d{3}$/.test(String(tray.nozzle_temp_min)) ||
    !/^\d{3}$/.test(String(tray.nozzle_temp_max)) ||
    Number(tray.nozzle_temp_min) >= Number(tray.nozzle_temp_max)
  )
    return undefined;
  return digest([
    tray.tray_info_idx,
    tray.tray_type,
    tray.tray_color!.toUpperCase(),
    Number(tray.nozzle_temp_min),
    Number(tray.nozzle_temp_max),
  ]);
}

export function refillStatus(state: PrintData, receivedAt: number | null): BambuAmsStatus {
  const status = bambuAmsStatus(state.ams, receivedAt);
  if (status.slots.length !== 4 || status.slots[0].slot !== 0 || !completeBambuAmsReport(state.ams)) return status;
  const trays = state.ams?.ams?.find((a) => Number(a.id) === 0)?.tray;
  status.autoRefill = refillEnabled(state);
  for (const slot of status.slots) {
    const tray = trays?.find((t) => Number(t.id) === slot.slot);
    if (slot.occupied) slot.spoolKey = spoolKey(tray);
  }
  return status;
}

// A job remembers the actual selected spool, even if its sliced color was overridden.
// Never infer a missing spool's identity from a neighboring slot or the file color.
export function resolveRefill(options: BambuPrintOptions, status: BambuAmsStatus): BambuPrintOptions {
  if (!options.refillKeys || options.filamentSource !== "ams") return options;
  const amsMapping = options.amsMapping!.map((slot, index) => {
    const key = options.refillKeys![index];
    if (!key || slot < 0) return slot;
    const current = status.slots.find((s) => s.slot === slot);
    if (current?.occupied && current.spoolKey === key) return slot;
    if (current && !current.occupied && status.autoRefill === true) {
      const match = status.slots.find((s) => s.occupied && s.spoolKey === key);
      if (match) return match.slot;
    }
    throw new ConflictException("AMS spool changed or no matching refill is available. Review the filament selection.");
  });
  return { ...options, amsMapping };
}

export function amsSettings(state: PrintData, identity: string) {
  const ams = state.ams;
  const status = refillStatus(state, null);
  if (!completeBambuAmsReport(ams) || status.slots.length !== 4 || status.slots[0].slot !== 0)
    throw new ConflictException("Connect one four-slot AMS in position A and refresh.");
  const trays = ams!.ams!.find((a) => Number(a.id) === 0)!.tray!;
  const brandBits = /^[0-9a-f]{1,4}$/i.test(ams!.tray_is_bbl_bits || "")
    ? Number.parseInt(ams!.tray_is_bbl_bits!, 16)
    : undefined;
  const slots = status.slots.map((slot) => {
    const tray = trays.find((t) => Number(t.id) === slot.slot)!;
    // A manual Bambu preset also sets tray_is_bbl_bits. Require an explicit
    // zero tag ID before editing one, and never override a real spool UUID.
    const manualBambu =
      tray.tray_info_idx === plaBasic.id &&
      tray.tray_type === plaBasic.material &&
      /^0+$/.test(tray.tag_uid ?? "") &&
      Number(tray.nozzle_temp_min) === plaBasic.min &&
      Number(tray.nozzle_temp_max) === plaBasic.max;
    const locked =
      brandBits === undefined ||
      /[^0]/.test(tray.tag_uid || "") ||
      /[^0]/.test(tray.tray_uuid || "") ||
      (!!(brandBits & (1 << slot.slot)) && !manualBambu);
    return { ...slot, locked, profile: tray.tray_info_idx || "", color: slot.color.toUpperCase() };
  });
  const autoRefill = status.autoRefill ?? null;
  const revision = digest([
    identity,
    slots,
    autoRefill,
    slots.map((s) => trays.find((t) => Number(t.id) === s.slot)?.tag_uid),
  ]);
  const idle =
    ["IDLE", "FINISH"].includes(state.gcode_state || "") &&
    !state.print_error &&
    /^0+$/.test(ams!.tray_reading_bits ?? "0");
  return { slots, autoRefill, revision, idle, profiles: amsProfiles };
}

export function planAmsEdit(settings: ReturnType<typeof amsSettings>, edit: AmsEdit) {
  if (!settings.idle || settings.revision !== edit.revision)
    throw new ConflictException("Printer is busy or AMS settings changed. Refresh before saving.");
  if (edit.autoRefill !== undefined && settings.autoRefill === null)
    throw new ConflictException("Printer did not report its Auto Refill setting.");
  return edit.slots.map((change) => {
    const target = settings.slots[change.slot];
    if (!target.occupied || target.locked)
      throw new ConflictException("Only occupied manual slots can be edited. Refresh the AMS.");
    const preset = amsProfiles.find((p) => p.id === change.profile)!;
    return {
      command: "ams_filament_setting",
      ams_id: 0,
      tray_id: change.slot,
      slot_id: change.slot,
      tray_info_idx: preset.id,
      setting_id: preset.setting,
      tray_type: preset.material,
      tray_color: change.color + "FF",
      nozzle_temp_min: preset.min,
      nozzle_temp_max: preset.max,
    };
  });
}

export function confirmedSlots(settings: ReturnType<typeof amsSettings>, commands: ReturnType<typeof planAmsEdit>) {
  return commands.every((command) => {
    const slot = settings.slots[command.slot_id];
    const expected = digest([
      command.tray_info_idx,
      command.tray_type,
      command.tray_color,
      command.nozzle_temp_min,
      command.nozzle_temp_max,
    ]);
    return slot.occupied && !slot.locked && slot.spoolKey === expected;
  });
}
