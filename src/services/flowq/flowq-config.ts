import { lstat, readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { z } from "zod";

const absolutePath = z.string().min(1).refine(isAbsolute, "Use an absolute path.");
const mac = z.string().regex(/^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/i);
const printerURL = z
  .string()
  .url()
  .refine((value) => {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash;
  });
const flowqFeederConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    dryRun: z.boolean().default(true),
    sessionFile: absolutePath,
    pollIntervalMs: z.number().int().min(2e3).max(6e4).default(2e3),
    transitionNotifications: z
      .object({
        enabled: z.boolean(),
        stateFile: absolutePath,
        sourcePrinterId: z.number().int().positive(),
      })
      .strict()
      .optional(),
    faultStates: z
      .array(
        z
          .string()
          .trim()
          .min(1)
          .max(100)
          .refine(
            (state) => !["loaded", "sleep", "active", "empty"].includes(state.toLowerCase()),
            "A normal feeder state cannot be a fault trigger.",
          ),
      )
      .max(100)
      .default([]),
    mappings: z
      .array(
        z
          .object({
            feederId: z.string().uuid(),
            printerId: z.number().int().positive(),
            expectedPrinterURL: printerURL,
            mac: mac.optional(),
          })
          .strict(),
      )
      .min(1)
      .max(100),
  })
  .strict()
  .superRefine((config, context) => {
    if (
      new Set(config.mappings.map((mapping) => mapping.feederId)).size !== config.mappings.length ||
      new Set(config.mappings.map((mapping) => mapping.printerId)).size !== config.mappings.length
    )
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Feeder and printer mappings must be unique.",
      });
    if (new Set(config.faultStates).size !== config.faultStates.length)
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Fault states must be unique.",
      });
  });
async function readFlowqJson(path: string) {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || info.size > 1024 * 1024) throw new Error("Invalid FlowQ file.");
  return JSON.parse((await readFile(path, "utf8")).replace(/^\uFEFF/, ""));
}
function normalizePrinterURL(value: string) {
  const url = new URL(value);
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

export { flowqFeederConfigSchema, normalizePrinterURL, readFlowqJson };

export type FlowqFeederConfig = z.infer<typeof flowqFeederConfigSchema>;
export type FlowqFeederMapping = FlowqFeederConfig["mappings"][number];
