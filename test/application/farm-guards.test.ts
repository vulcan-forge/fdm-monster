import { LoggerFactory } from "@/handlers/logger-factory";
import { isConfiguredAmsPrinter } from "@/services/bambu/bambu-ams-scope";
import { BedClearService } from "@/services/bed-clear.service";
import { assertPrintFilename } from "@/services/print-filename";
import { PowerService } from "@/services/power/power.service";
import { observeRest, restRequested } from "@/services/power/sovol-bed-rest";
import { enrolledBeds } from "@/services/power/sovol-bed-io";
import { flowqFeederConfigSchema } from "@/services/flowq/flowq-config";
import { resolve } from "node:path";

describe("Farm dispatch safeguards", () => {
  it("rejects unsafe folder and file names while preserving UTF-8", () => {
    expect(() => assertPrintFilename("parts/Araña.gcode")).not.toThrow();
    expect(() => assertPrintFilename("parts/50%.gcode")).toThrow(/Print blocked/);
    expect(() => assertPrintFilename("bad#folder/part.gcode")).toThrow(/folder name/);
  });

  it("selects AMS by configured Bambu name and model", () => {
    const printer = { printerType: 3, username: "01P-test" };
    for (const name of ["B9", "B10", "B11"]) expect(isConfiguredAmsPrinter({ ...printer, name })).toBe(true);
    expect(isConfiguredAmsPrinter({ ...printer, name: "H1" })).toBe(false);
    expect(isConfiguredAmsPrinter({ printerType: 1, name: "B9" })).toBe(false);
  });

  it("keeps clearance blocked until the current incident is acknowledged", async () => {
    const beds = new BedClearService(LoggerFactory());
    try {
      await beds.observe(42, "printing", "part.gcode");
      await beds.observe(42, "completed", "part.gcode");
      const [incident] = await beds.list();
      await expect(beds.acknowledge(42, "obsolete")).rejects.toThrow();
      await expect(beds.assertCanStart(42)).rejects.toThrow(/Clear the print bed/);
      await beds.acknowledge(42, incident.incidentId!);
      await expect(beds.assertCanStart(42)).resolves.toBeUndefined();
    } finally {
      beds.close();
    }
  });

  it("waits for stable cold idle and respects recovery and cooldown", () => {
    const sample = { target: 0, idle: true, recoveryPending: false, restTarget: 45, uptime: 120, printing: false };
    const first = observeRest(undefined, sample, 0);
    expect(restRequested(observeRest(first, sample, 59999))).toBe(false);
    expect(restRequested(observeRest(first, sample, 60000))).toBe(true);
    for (const change of [{ recoveryPending: true }, { commandedCooldown: true }, { printing: true }]) {
      expect(restRequested(observeRest(first, { ...sample, ...change }, 60000))).toBe(false);
    }
  });

  it("blocks another managed Sovol during a group ramp", async () => {
    const power = new PowerService(LoggerFactory());
    const [[owner], [other]] = enrolledBeds;
    try {
      await power.initialize();
      power.writeBedConfiguration("sovol-beds", { lane: { id: owner, target: 60 } });
      expect(() => power.assertSovolBedAllowsPrint([other])).toThrow(/Group warmup/);
      expect(() => power.assertSovolBedAllowsPrint([owner])).not.toThrow();
      power.writeBedConfiguration("sovol-beds", { lane: null });
      expect(() => power.assertSovolBedAllowsPrint([other])).not.toThrow();
    } finally {
      power.close();
    }
  });

  it("defaults FlowQ to dry run and rejects normal states as faults", () => {
    const config = {
      sessionFile: resolve("fixture.json"),
      mappings: [
        { feederId: "49d424df-7824-4177-aca1-457f081a3b38", printerId: 1, expectedPrinterURL: "http://localhost" },
      ],
    };
    expect(flowqFeederConfigSchema.parse(config).dryRun).toBe(true);
    expect(flowqFeederConfigSchema.safeParse({ ...config, faultStates: ["empty"] }).success).toBe(false);
  });
});
