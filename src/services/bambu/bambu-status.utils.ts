import type { PrintData } from "./mqtt-message.types";
import { BAMBU_CATALOG } from "./bambu-error-catalog";

export interface BambuPrinterAlert {
  code: string;
  message: string;
  severity: "error" | "warning" | "info";
  source: "print_error" | "hms" | "state";
  decoded?: boolean;
  helpUrl?: string;
}

export const bambuPaused = (state: PrintData) =>
  ["PAUSE", "PAUSED"].includes(state.gcode_state || "") || state.mc_print_stage === "paused";
export const bambuBusy = (state: PrintData) =>
  ["RUNNING", "PRINTING", "PREPARE", "PREPARING", "SLICING"].includes(state.gcode_state || "");
// FAILED is also a terminal result of the previous job. Explicitly cleared fault
// fields distinguish that history from a current fault and permit a replacement job.
export const bambuFailedJobCleared = (state: PrintData) =>
  state.gcode_state === "FAILED" && state.print_error === 0 && Array.isArray(state.hms) && state.hms.length === 0;

export function decodeBambuCode(
  hex: string,
  source: "errors" | "hms",
  serial = "01P",
): { message: string; decoded: boolean; helpUrl: string } {
  const key = hex.replace(/[^a-f0-9]/gi, "").toUpperCase();
  const model = serial.slice(0, 3).toUpperCase();
  let description = BAMBU_CATALOG[model]?.[source]?.[key];
  // For another model, only use a meaning shared by every available catalog.
  if (!BAMBU_CATALOG[model]) {
    const meanings = Object.values(BAMBU_CATALOG).map((catalog) => catalog[source][key]);
    if (meanings.every((value) => value && value === meanings[0])) description = meanings[0];
  }
  return {
    message:
      description ||
      (description === ""
        ? "Bambu has not published a description for this printer notice."
        : "Unrecognized printer code. Check the printer screen for details."),
    decoded: !!description,
    helpUrl:
      source === "hms" ? `https://e.bambulab.com/index.php?e=${key}` : "https://wiki.bambulab.com/en/hms/error-code",
  };
}

export function describeBambuPrintError(error: number, serial?: string): string {
  const hex = (error >>> 0).toString(16).toUpperCase().padStart(8, "0");
  const code = hex.slice(0, 4) + "-" + hex.slice(4);
  if (hex === "03008004")
    return `Filament is not detected at the extruder. Load filament on the printer, then resume when ready. (${code})`;
  const decoded = decodeBambuCode(hex, "errors", serial);
  if (decoded.decoded) return decoded.message;
  return `Printer reported error ${code}. Check the printer screen or Bambu Studio for the required action.`;
}

export function bambuPrinterAlerts(state: PrintData, serial?: string): BambuPrinterAlert[] {
  const alerts: BambuPrinterAlert[] = [];
  const paused = bambuPaused(state);
  const failed = state.gcode_state === "FAILED" && !bambuFailedJobCleared(state);
  // Some firmware retains print_error after a finished job. Do not turn idle stale codes into live faults.
  if ((paused || failed) && state.print_error) {
    const hex = (state.print_error >>> 0).toString(16).toUpperCase().padStart(8, "0");
    alerts.push({
      ...decodeBambuCode(hex, "errors", serial),
      code: hex.slice(0, 4) + "-" + hex.slice(4),
      message: describeBambuPrintError(state.print_error, serial),
      severity: "error",
      source: "print_error",
    });
  } else if (paused || failed) {
    alerts.push({
      code: failed ? "FAILED" : "PAUSE",
      message: failed
        ? "Printer reports a failed job. Check its screen."
        : "Printer is paused. Check its screen before resuming.",
      severity: failed ? "error" : "warning",
      source: "state",
    });
  }
  for (const hms of (state.hms || []).slice(0, 30)) {
    if (!Number.isInteger(hms?.attr) || !Number.isInteger(hms?.code)) continue;
    const attr = (hms.attr >>> 0).toString(16).toUpperCase().padStart(8, "0");
    const code = (hms.code >>> 0).toString(16).toUpperCase().padStart(8, "0");
    if (attr === "00000000" && code === "00000000") continue;
    const full = (attr + code).match(/.{4}/g)!.join("-");
    const level = (hms.code >>> 16) & 0xffff;
    alerts.push({
      ...decodeBambuCode(attr + code, "hms", serial),
      code: full,
      severity: level === 1 || level === 2 ? "error" : level === 4 ? "info" : "warning",
      source: "hms",
    });
  }
  return alerts;
}
