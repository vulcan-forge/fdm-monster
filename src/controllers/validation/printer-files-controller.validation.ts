import { z } from "zod";
import { bambuPrintOptionsSchema } from "@/services/bambu/bambu-print-options";

export const startPrintFileSchema = z.object({
  filePath: z.string().min(1),
  requestKey: z.string().min(8).max(128).optional(),
  printOptions: bambuPrintOptionsSchema.optional(),
});

export const downloadFileSchema = z.object({
  path: z.string().min(1),
});

export const getFileSchema = z.object({
  path: z.string().min(1),
});

export const uploadFileSchema = z.object({
  startPrint: z.enum(["true", "false"]),
  clientUploadId: z
    .string()
    .regex(/^[a-f0-9]{32}$/)
    .optional(),
  printOptions: z.preprocess((value) => {
    if (typeof value !== "string") return value;
    try {
      return JSON.parse(value);
    } catch {
      return value;
    }
  }, bambuPrintOptionsSchema.optional()),
});

export const getFilesSchema = z.object({
  recursive: z.string().optional(),
  startDir: z.string().optional(),
});
