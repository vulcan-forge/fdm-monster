import { vi } from "vitest";
import EventEmitter2 from "eventemitter2";
import { LoggerFactory } from "@/handlers/logger-factory";
import { AmsSettingsController } from "@/controllers/ams-settings.controller";
import { BambuMqttAdapter } from "@/services/bambu/bambu-mqtt.adapter";
import {
  amsEditSchema,
  amsSettings,
  planAmsEdit,
  refillEnabled,
  refillStatus,
  resolveRefill,
} from "@/services/bambu/bambu-ams-settings";
import { bambuPrintOptionsSchema, type BambuPrintOptions } from "@/services/bambu/bambu-print-options";
import type { PrintData } from "@/services/bambu/mqtt-message.types";

function report() {
  return {
    gcode_state: "IDLE",
    home_flag: 1024,
    print_error: 0,
    ams: {
      ams_exist_bits: "1",
      tray_exist_bits: "f",
      tray_is_bbl_bits: "0",
      ams: [
        {
          id: "0",
          humidity: "3",
          temp: "28",
          tray: [0, 1, 2, 3].map((id) => ({
            id: String(id),
            tray_type: "PLA",
            tray_info_idx: "GFL99",
            tag_uid: "00000000",
            tray_color: id < 2 ? "000000FF" : "00AE42FF",
            nozzle_temp_min: "190",
            nozzle_temp_max: "240",
          })),
        },
      ],
    },
  } satisfies PrintData;
}

const change = { slot: 1, profile: "GFG99", color: "FF0000" };
function edit(state: PrintData) {
  return { revision: amsSettings(state, "B9").revision, slots: [change], autoRefill: false };
}

describe("Farm AMS settings", () => {
  it("reads firmware flags without treating missing data as disabled", () => {
    expect(refillEnabled({})).toBeNull();
    expect(refillEnabled({ home_flag: 1024 })).toBe(true);
    expect(refillEnabled({ home_flag: 0, cfg: "40000" })).toBe(true);
    expect(refillEnabled({ home_flag: 1024, cfg: "0" })).toBe(false);
    expect(refillEnabled({ home_flag: 1024, cfg: "invalid" })).toBeNull();
  });

  it("allows only explicit edits with known profiles and server-defined bounds", () => {
    const state = report();
    const valid = edit(state);
    expect(amsEditSchema.parse(valid)).toEqual(valid);
    for (const value of [{ slot: 4 }, { profile: "custom" }, { color: "FFF" }, { nozzle_temp_max: 300 }])
      expect(amsEditSchema.safeParse({ ...valid, slots: [{ ...change, ...value }] }).success).toBe(false);
    expect(amsEditSchema.safeParse({ ...valid, slots: [change, change] }).success).toBe(false);
    expect(planAmsEdit(amsSettings(state, "B9"), valid)).toEqual([
      {
        command: "ams_filament_setting",
        ams_id: 0,
        tray_id: 1,
        slot_id: 1,
        tray_type: "PETG",
        tray_info_idx: "GFG99",
        setting_id: "GFSG99",
        tray_color: "FF0000FF",
        nozzle_temp_min: 220,
        nozzle_temp_max: 270,
      },
    ]);
  });

  it("edits untagged Bambu PLA Basic without changing the material or temperature range", () => {
    const state = report();
    state.ams.tray_is_bbl_bits = "f";
    for (const tray of state.ams.ams[0].tray) tray.tray_info_idx = "GFA00";
    const settings = amsSettings(state, "B10");
    expect(settings.slots.every((slot) => !slot.locked)).toBe(true);
    const plan = { revision: settings.revision, slots: [{ slot: 2, profile: "GFA00", color: "123ABC" }] };
    expect(planAmsEdit(settings, amsEditSchema.parse(plan))).toEqual([
      expect.objectContaining({
        tray_id: 2,
        tray_info_idx: "GFA00",
        setting_id: "GFSA00",
        tray_type: "PLA",
        tray_color: "123ABCFF",
        nozzle_temp_min: 190,
        nozzle_temp_max: 240,
      }),
    ]);
    for (const patch of [
      { tag_uid: "000123" },
      { tag_uid: undefined },
      { tray_uuid: "00000089" },
      { nozzle_temp_max: "250" },
    ]) {
      const changed = structuredClone(state);
      Object.assign(changed.ams.ams[0].tray[2], patch);
      const live = amsSettings(changed, "B10");
      expect(live.slots[2].locked).toBe(true);
      expect(() => planAmsEdit(live, { ...plan, revision: live.revision })).toThrow(/manual slots/);
    }
  });

  it("finds matching filament in any slot, including nonadjacent spools", () => {
    const state = report();
    const trays = state.ams.ams[0].tray;
    trays[0].tray_color = trays[3].tray_color = "9A42BEFF";
    const key = refillStatus(state, 1).slots[3].spoolKey!;
    state.ams.tray_exist_bits = "7";
    expect(
      resolveRefill({ filamentSource: "ams", amsMapping: [3], refillKeys: [key] }, refillStatus(state, 2)).amsMapping,
    ).toEqual([0]);
  });

  it("rejects stale, empty, RFID, unavailable and busy edits", () => {
    const state = report();
    const old = edit(state);
    expect(() => planAmsEdit(amsSettings(state, "B10"), old)).toThrow();
    state.ams.tray_exist_bits = "d";
    expect(() => planAmsEdit(amsSettings(state, "B9"), edit(state))).toThrow();
    state.ams.tray_exist_bits = "f";
    state.ams.tray_is_bbl_bits = "2";
    expect(() => planAmsEdit(amsSettings(state, "B9"), edit(state))).toThrow();
    state.ams.tray_is_bbl_bits = "0";
    state.ams.ams[0].tray[1].tag_uid = "12345";
    expect(() => planAmsEdit(amsSettings(state, "B9"), edit(state))).toThrow();
    for (const gcode_state of ["RUNNING", "PAUSE", "FAILED", "PREPARE", "UNKNOWN"])
      expect(() => planAmsEdit(amsSettings({ ...report(), gcode_state }, "B9"), old)).toThrow();
    state.ams.ams_exist_bits = "3";
    expect(() => amsSettings(state, "B9")).toThrow();
  });

  it.each([
    [0, 1],
    [1, 0],
    [2, 3],
    [3, 2],
  ])("remaps only an empty slot %i to its exact peer %i", (from, to) => {
    const state = report();
    const status = refillStatus(state, 1);
    const options: BambuPrintOptions = {
      filamentSource: "ams",
      amsMapping: [-1, from],
      refillKeys: [null, status.slots[from].spoolKey!],
    };
    state.ams.tray_exist_bits = (15 - (1 << from)).toString(16);
    const empty = refillStatus(state, 2);
    expect(resolveRefill(options, empty).amsMapping).toEqual([-1, to]);
    expect(options.amsMapping).toEqual([-1, from]);
    expect(() => resolveRefill(options, { ...empty, autoRefill: false })).toThrow();
    for (const patch of [{ tray_info_idx: "GFL00" }, { tray_color: "000001FF" }, { nozzle_temp_max: "230" }]) {
      const different = structuredClone(state);
      Object.assign(different.ams.ams[0].tray[to], patch);
      expect(() => resolveRefill(options, refillStatus(different, 3))).toThrow();
    }
    const legacy = { filamentSource: "ams" as const, amsMapping: [from] };
    expect(resolveRefill(legacy, empty)).toBe(legacy);
    expect(bambuPrintOptionsSchema.safeParse({ ...options, filamentSource: "external" }).success).toBe(false);
    expect(bambuPrintOptionsSchema.safeParse({ ...options, refillKeys: [] }).success).toBe(false);
  });
});

// Simulate the MQTT transport, including full reports through the real adapter.
function printer(accept = true) {
  const state = report();
  const adapter = new BambuMqttAdapter({} as never, LoggerFactory(), new EventEmitter2());
  adapter.registerCredentials({
    printerId: 15,
    loginDto: { printerType: 3, printerURL: "local", username: "01P-test" },
  });
  Object.assign(adapter, { mqttClient: { connected: true } });
  const send = vi.spyOn(adapter, "sendCommand").mockImplementation(async ({ pushing, print }) => {
    if (pushing) adapter["handleMessage"]("device/test/report", Buffer.from(JSON.stringify({ print: state })));
    if (!accept) return;
    if (print?.command === "print_option") state.home_flag = print.auto_switch_filament ? 1024 : 0;
    if (print?.command === "ams_filament_setting") Object.assign(state.ams.ams[0].tray[print.tray_id], print);
  });
  return { adapter, state, send };
}

describe("AMS command isolation", () => {
  it("requires readback before enabling backup, and emits no motion or print requests", async () => {
    const { adapter, state, send } = printer();
    state.home_flag = 0;
    const saved = await adapter.configureAms("B9", () => {}, { ...edit(state), autoRefill: true });
    expect(saved.autoRefill).toBe(true);
    expect(saved.slots[1].color).toBe("FF0000FF");
    expect(send.mock.calls.map(([m]) => m.print?.command ?? m.pushing.command)).toEqual([
      "pushall",
      "ams_filament_setting",
      "pushall",
      "print_option",
      "pushall",
    ]);
  });

  it("does not change Auto Refill after an unconfirmed slot edit", async () => {
    const { adapter, state, send } = printer(false);
    await expect(adapter.configureAms("B9", () => {}, edit(state))).rejects.toThrow(/not confirmed/);
    expect(send.mock.calls.some(([m]) => m.print?.command === "print_option")).toBe(false);
  });

  it("rejects an overlapping edit and start, and clears the lock after disconnect", async () => {
    const { adapter, state, send } = printer();
    send.mockImplementation(async () => {});
    const pending = adapter.configureAms("B9", () => {}, edit(state));
    await expect(adapter.configureAms("B9", () => {}, edit(state))).rejects.toThrow(/busy/);
    expect(() => adapter.assertCanStartPrint()).toThrow(/AMS settings/);
    adapter["clearAmsStatus"]();
    await expect(pending).rejects.toThrow(/confirmation/);
    expect(adapter["editingAms"]).toBe(false);
  });

  it("denies other printers, disabled devices and mismatched socket identities before MQTT", async () => {
    const { adapter, send } = printer();
    const target = { name: "B9", enabled: true, ...adapter.login };
    const cache = { getCachedPrinterOrThrow: () => target };
    const controller = new AmsSettingsController(
      cache as never,
      { getPrinterSocket: () => adapter } as never,
      { getServerSettings: () => ({ experimentalBambuSupport: true }) } as never,
    );
    const read = () =>
      controller.read({ params: { id: "15" } } as never, { setHeader: vi.fn(), send: vi.fn() } as never);
    for (const patch of [{ name: "B8" }, { enabled: false }, { username: "01P-other" }, { printerType: 1 }]) {
      Object.assign(target, { name: "B9", enabled: true, ...adapter.login }, patch);
      await expect(read()).rejects.toThrow();
    }
    expect(send).not.toHaveBeenCalled();
  });
});
