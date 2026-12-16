import { z } from "zod";
import { idRuleV2 } from "@/controllers/validation/generic.validation";
import { bambuPrintOptionsSchema } from "@/services/bambu/bambu-print-options";

export const batchPrinterSchema = z.object({
  printerIds: z.array(idRuleV2),
});

export const executeBatchRePrinterSchema = z.object({
  requestKey: z.string().min(8).max(128).optional(),
  prints: z.array(
    z.object({
      printerId: idRuleV2,
      path: z.string(),
      printOptions: bambuPrintOptionsSchema.optional(),
    }),
  ),
});

export const batchPrintersEnabledSchema = z.object({
  printerIds: z.array(idRuleV2),
  enabled: z.boolean(),
});
