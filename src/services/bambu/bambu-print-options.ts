import { z } from "zod";

export const bambuPrintOptionsSchema = z
  .object({
    filamentSource: z.enum(["ams", "external"]),
    // The index is the original project filament ID, including unused gaps.
    amsMapping: z.array(z.number().int().min(-1).max(15)).min(1).max(64).optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.filamentSource === "ams" && !value.amsMapping?.some((slot) => slot >= 0)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["amsMapping"],
        message: "Choose an AMS slot for every filament used by the plate.",
      });
    }
    if (value.filamentSource === "external" && value.amsMapping !== undefined) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["amsMapping"],
        message: "External-spool printing cannot include an AMS mapping.",
      });
    }
  });

export type BambuPrintOptions = z.infer<typeof bambuPrintOptionsSchema>;

export interface BambuAmsStatus {
  connected: boolean;
  receivedAt: number | null;
  slots: { slot: number; label: string; material: string; color: string; occupied: boolean }[];
}
