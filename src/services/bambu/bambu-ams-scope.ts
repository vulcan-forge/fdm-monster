import { ConflictException } from "@/exceptions/runtime.exceptions";
import { bambuPrintOptionsSchema, type BambuPrintOptions } from "./bambu-print-options";

/** Farm labels are distinct from database IDs (B9 is currently printer ID 15). */
export function isConfiguredAmsPrinter(printer: {
  name?: string | null;
  printerType?: number;
  username?: string | null;
}): boolean {
  return (
    printer.printerType === 3 &&
    !!printer.username?.startsWith("01P") &&
    /^B(?:9|10|11)$/i.test(printer.name?.trim() || "")
  );
}

/** Retained external selections from the initial rollout use the legacy flow. */
export function scopedBambuPrintOptions(
  options: BambuPrintOptions | undefined,
  enabled: boolean,
  printerName = "This printer",
): BambuPrintOptions | undefined {
  if (!options) return undefined;
  if (!enabled) {
    if (options.filamentSource === "external") return undefined;
    throw new ConflictException(
      `${printerName} uses the external-spool print flow. AMS filament selection is configured only for B9, B10 and B11.`,
    );
  }
  return bambuPrintOptionsSchema.parse(options);
}
