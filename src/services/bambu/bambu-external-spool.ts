import { ConflictException } from "../../exceptions/runtime.exceptions.js";
import AdmZip from "adm-zip";

/** Read the sliced plate's resolved mapping, not the project's pre-slice preference. */
function h2dExternalSpoolMapping(file: string | Buffer, plateNumber = 1) {
  const fail = (detail: string): never => {
    throw new ConflictException(
      `Print not started: ${detail} Re-export a sliced H2D 3MF with each filament assigned to its external-spool nozzle.`,
    );
  };
  try {
    const zip = new AdmZip(file);
    const read = (name: string) => {
      const entry = zip.getEntry(name);
      if (!entry || entry.header.size > 2 * 1024 * 1024) return fail(`Missing or oversized ${name}.`);
      return entry.getData().toString("utf8");
    };
    const settings = JSON.parse(read("Metadata/project_settings.config"));
    const xml = read("Metadata/slice_info.config");
    if (/<!DOCTYPE|<!ENTITY/i.test(xml)) return fail("Unsupported 3MF metadata.");
    const attributes = (tag: string) =>
      Object.fromEntries([...tag.matchAll(/([\w_]+)\s*=\s*["']([^"']*)["']/g)].map((m) => [m[1], m[2]]));
    const plate = [...xml.matchAll(/<plate\b[^>]*>([\s\S]*?)<\/plate>/g)].find((m) =>
      [...m[1].matchAll(/<metadata\b[^>]*\/?>/g)].some((t) => {
        const a = attributes(t[0]);
        return a.key === "index" && a.value === String(plateNumber);
      }),
    );
    if (!plate) return fail(`Sliced plate ${plateNumber} was not found.`);
    const metadata = Object.fromEntries(
      [...plate[1].matchAll(/<metadata\b[^>]*\/?>/g)].map((t) => {
        const a = attributes(t[0]);
        return [a.key, a.value];
      }),
    );
    if (metadata.printer_model_id !== "O1D" || settings.printer_model !== "Bambu Lab H2D")
      return fail("This file is not sliced for the H2D.");
    const count = settings.filament_type?.length;
    const physical = settings.physical_extruder_map?.map(Number);
    const logical = metadata.filament_maps
      ?.trim()
      .split(/[\s,;]+/)
      .map(Number);
    if (
      !Number.isInteger(count) ||
      count < 1 ||
      count > 64 ||
      !Array.isArray(physical) ||
      physical.length !== 2 ||
      new Set(physical).size !== 2 ||
      physical.some((v: number) => v !== 0 && v !== 1) ||
      !logical?.length
    )
      return fail("The file has no unambiguous nozzle assignments.");
    const used = [...plate[1].matchAll(/<filament\b[^>]*\/?>/g)].map((t) => attributes(t[0]));
    if (!used.length) return fail("The selected plate has no filament assignments.");
    const result = {
      ams_mapping: Array(count).fill(-1),
      ams_mapping2: Array.from({ length: count }, () => ({
        ams_id: 255,
        slot_id: 255,
      })),
    };
    const occupied = /* @__PURE__ */ new Set();
    const ids = /* @__PURE__ */ new Set();
    for (const filament of used) {
      const id = Number(filament.id) - 1;
      const nozzle = physical[logical[id] - 1];
      if (!Number.isInteger(id) || id < 0 || id >= count || ids.has(id) || (nozzle !== 0 && nozzle !== 1))
        return fail("A plate filament has no valid physical nozzle.");
      if (occupied.has(nozzle)) return fail("Multiple filaments require the same external spool during this plate.");
      ids.add(id);
      occupied.add(nozzle);
      result.ams_mapping2[id] = {
        ams_id: nozzle === 1 ? 254 : 255,
        slot_id: 0,
      };
    }
    if (!zip.getEntry(`Metadata/plate_${plateNumber}.gcode`)) return fail("The sliced plate G-code is missing.");
    return result;
  } catch (error) {
    if (error instanceof ConflictException) throw error;
    return fail("Cannot read the file’s filament/nozzle metadata.");
  }
}

export { h2dExternalSpoolMapping };

export type ExternalSpoolMapping = ReturnType<typeof h2dExternalSpoolMapping>;
