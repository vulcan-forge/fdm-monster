import AdmZip from "adm-zip";
import { ConflictException } from "@/exceptions/runtime.exceptions";
import { h2dExternalSpoolMapping, type ExternalSpoolMapping } from "./bambu-external-spool";
import { bambuPrintOptionsSchema, type BambuAmsStatus, type BambuPrintOptions } from "./bambu-print-options";

export interface BambuPrintProject {
  plateNumber: number;
  externalSpools?: ExternalSpoolMapping;
  filaments?: { id: number; type: string; color: string }[];
  filamentCount?: number;
}

function plateFilaments(zip: AdmZip, plateNumber: number): Pick<BambuPrintProject, "filaments" | "filamentCount"> {
  const settingsEntry = zip.getEntry("Metadata/project_settings.config");
  const sliceEntry = zip.getEntry("Metadata/slice_info.config");
  // Older external-spool archives may not provide filament metadata. AMS must
  // reject these explicitly instead of guessing that the plate uses filament 1.
  if (!settingsEntry || !sliceEntry) return {};
  const fail = (): never => {
    throw new ConflictException(
      "Print not started: sliced filament metadata is invalid or incomplete. Re-export the sliced plate from Bambu Studio or OrcaSlicer.",
    );
  };
  if (settingsEntry.header.size > 2 * 1024 * 1024 || sliceEntry.header.size > 2 * 1024 * 1024) return fail();
  const settings = JSON.parse(settingsEntry.getData().toString("utf8"));
  const xml = sliceEntry.getData().toString("utf8");
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) return fail();
  const count = settings.filament_type?.length;
  if (!Array.isArray(settings.filament_type) || !Number.isInteger(count) || count < 1 || count > 64) return {};
  const attributes = (tag: string) =>
    Object.fromEntries([...tag.matchAll(/([\w_]+)\s*=\s*["']([^"']*)["']/g)].map((match) => [match[1], match[2]]));
  const plates = [...xml.matchAll(/<plate\b[^>]*>([\s\S]*?)<\/plate>/g)];
  const plate = plates.find((match) =>
    [...match[1].matchAll(/<metadata\b[^>]*\/?>/g)].some((tag) => {
      const a = attributes(tag[0]);
      return a.key === "index" && a.value === String(plateNumber);
    }),
  );
  if (!plate) return {};
  const used = [...plate[1].matchAll(/<filament\b[^>]*\/?>/g)].map((tag) => attributes(tag[0]));
  if (!used.length) return { filamentCount: count };
  const filaments: NonNullable<BambuPrintProject["filaments"]> = [];
  const seen = new Set<number>();
  for (const filament of used) {
    const id = /^[1-9]\d*$/.test(filament.id || "") ? Number(filament.id) - 1 : -1;
    if (!Number.isInteger(id) || id < 0 || id >= count || seen.has(id)) return fail();
    seen.add(id);
    filaments.push({
      id,
      type: filament.type || String(settings.filament_type[id] || ""),
      color:
        filament.color ||
        filament.colour ||
        String(settings.filament_colour?.[id] || settings.filament_color?.[id] || ""),
    });
  }
  return { filaments: filaments.sort((a, b) => a.id - b.id), filamentCount: count };
}

export function validateBambuPrintSelection(
  project: BambuPrintProject,
  options?: BambuPrintOptions,
  amsStatus?: BambuAmsStatus,
): void {
  const fail = (message: string): never => {
    throw new ConflictException(`Print not started: ${message}`);
  };
  if (options && !bambuPrintOptionsSchema.safeParse(options).success)
    return fail("Choose a valid filament source and AMS mapping before printing.");
  if (options?.filamentSource !== "ams") {
    if (!project.externalSpools && (project.filaments?.length || 0) > 1)
      return fail(
        "This plate uses multiple filaments. Select AMS and map every used filament, or re-slice for a single external spool.",
      );
    return;
  }
  if (!project.filamentCount || !project.filaments?.length)
    return fail(
      "The sliced plate has no reliable filament IDs. Re-export it from Bambu Studio or OrcaSlicer before selecting AMS.",
    );
  const mapping = options.amsMapping!;
  if (mapping.length !== project.filamentCount)
    return fail(
      "The AMS mapping must include every project filament index, including unused filaments. Refresh the filament selection.",
    );
  for (const filament of project.filaments) {
    const slot = mapping[filament.id];
    if (!Number.isInteger(slot) || slot < 0) return fail(`Choose an AMS slot for filament ${filament.id + 1}.`);
    if (amsStatus) {
      const tray = amsStatus.slots.find((value) => value.slot === slot);
      if (!amsStatus.connected || !tray?.occupied)
        return fail(
          `AMS slot ${slot + 1} for filament ${filament.id + 1} is empty or unavailable. Refresh the filament selection.`,
        );
      if (!filament.type || !tray.material)
        return fail(
          `Material information is missing for filament ${filament.id + 1} or its AMS slot. Set the spool material on the printer and re-export the slice if needed.`,
        );
      if (filament.type.trim().toUpperCase() !== tray.material.trim().toUpperCase())
        return fail(
          `Filament ${filament.id + 1} is sliced for ${filament.type}, but its selected AMS slot contains ${tray.material}. Choose a matching material.`,
        );
    }
  }
  const used = new Set(project.filaments.map((filament) => filament.id));
  if (mapping.some((slot, index) => !used.has(index) && slot !== -1))
    return fail("Unused project filaments must use -1 in the AMS mapping. Refresh the filament selection.");
}

/** Plate numbers survive single-plate exports from a multi-plate slicer project. */
export function inspectBambuPrintProject(
  file: string | Buffer,
  serial?: string,
  includeFilamentMetadata = true,
): BambuPrintProject {
  try {
    const zip = new AdmZip(file);
    const plates = zip
      .getEntries()
      .filter((entry) => !entry.isDirectory && /^Metadata\/plate_[1-9]\d*\.gcode$/.test(entry.entryName));
    if (!plates.length)
      throw new ConflictException(
        "Print not started: this 3MF contains no supported sliced plate G-code. Export a sliced plate from OrcaSlicer or Bambu Studio.",
      );
    if (plates.length !== 1)
      throw new ConflictException(
        "Print not started: this 3MF contains multiple printable plates. Export only the plate you want to print; FDM Monster cannot choose a plate from this archive.",
      );
    const plateNumber = Number(/^Metadata\/plate_(\d+)\.gcode$/.exec(plates[0].entryName)![1]);
    if (!Number.isSafeInteger(plateNumber) || plates[0].header.size === 0 || plates[0].header.flags & 1) {
      throw new ConflictException(
        "Print not started: the sliced plate is empty, encrypted, or has an unsupported plate number. Re-export the sliced plate.",
      );
    }
    return {
      plateNumber,
      ...(includeFilamentMetadata && !serial?.startsWith("094") ? plateFilaments(zip, plateNumber) : {}),
      ...(serial?.startsWith("094") ? { externalSpools: h2dExternalSpoolMapping(file, plateNumber) } : {}),
    };
  } catch (error) {
    if (error instanceof ConflictException) throw error;
    throw new ConflictException(
      "Print not started: the file is not a readable sliced 3MF archive. Re-export the sliced plate from OrcaSlicer or Bambu Studio.",
    );
  }
}
