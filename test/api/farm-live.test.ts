import http from "node:http";
import type { AddressInfo } from "node:net";
import { setupTestApp } from "../test-server";
import { AppConstants } from "@/server.constants";
import { MoonrakerType } from "@/services/printer-api.interface";
import {
  describeBambuError,
  mapBambuState,
  mapMoonrakerStatus,
  normalizeColor,
} from "@/services/farm/live-status.mapper";
import type { Test } from "supertest";
import type TestAgent from "supertest/lib/agent";

// Captured from a real Snapmaker U1 while paused on a 4-colour print
const u1Status = {
  print_stats: {
    state: "printing",
    filename: "0042 - 1. Sample Studio_PLA_1d12h14m.gcode",
    print_duration: 90840,
    message: "",
    info: { current_layer: 412, total_layer: 600 },
  },
  virtual_sdcard: { progress: 0.68 },
  display_status: { progress: 0.68 },
  toolhead: { extruder: "extruder2" },
  heater_bed: { temperature: 65.04, target: 65 },
  extruder: { temperature: 203.2, target: 210 },
  extruder1: { temperature: 66, target: 65 },
  extruder2: { temperature: 219.6, target: 220 },
  extruder3: { temperature: 99, target: 65 },
  print_task_config: {
    filament_vendor: ["Generic", "Generic", "Generic", "Generic"],
    filament_type: ["PLA", "PLA", "PLA", "PLA"],
    filament_sub_type: ["", "", "", ""],
    filament_color_rgba: ["FEE5A5FF", "6F4C2FFF", "000000FF", "FFFFFFFF"],
    filament_exist: [true, true, true, false],
  },
};

const p1sState = {
  gcode_state: "RUNNING",
  subtask_name: "Benchy",
  gcode_file: "/data/Metadata/plate_1.gcode",
  mc_percent: 42,
  mc_remaining_time: 37,
  layer_num: 80,
  total_layer_num: 190,
  bed_temper: 55.1,
  bed_target_temper: 55,
  nozzle_temper: 219.8,
  nozzle_target_temper: 220,
  ams: {
    tray_now: "1",
    ams: [
      {
        id: "0",
        tray: [
          { id: "0", tray_type: "PLA", tray_color: "FF0000FF", tray_sub_brands: "PLA Basic", remain: 80 },
          { id: "1", tray_type: "PETG", tray_color: "00AE42FF", remain: -1 },
          { id: "2" },
          { id: "3", tray_type: "PLA", tray_color: "00000000" },
        ],
      },
    ],
  },
  vt_tray: { tray_type: "", tray_color: "00000000" },
};

describe("live status mapping", () => {
  it("normalizes colours", () => {
    expect(normalizeColor("FEE5A5FF")).toBe("#FEE5A5");
    expect(normalizeColor("#00ae42")).toBe("#00AE42");
    expect(normalizeColor("00000000")).toBeNull();
    expect(normalizeColor("nope")).toBeNull();
  });

  it("maps a Snapmaker U1 print with four toolheads", () => {
    const live = mapMoonrakerStatus(u1Status, {
      estimated_time: 130436,
      thumbnails: [{ relative_path: ".thumbs/x.png", width: 300 }],
    });
    expect(live).toMatchObject({
      state: "printing",
      fileName: "0042 - 1. Sample Studio_PLA_1d12h14m.gcode",
      progress: 68,
      elapsedSeconds: 90840,
      remainingSeconds: Math.round(130436 * 0.32),
      layer: 412,
      totalLayers: 600,
      hasThumbnail: true,
    });
    expect(live.temperatures.map((t) => t.name)).toEqual(["Bed", "T0", "T1", "T2", "T3"]);
    expect(live.filaments).toEqual([
      {
        label: "T0",
        color: "#FEE5A5",
        type: "PLA",
        name: "Generic PLA",
        loaded: true,
        active: false,
        inNozzle: false,
        remainingPercent: null,
      },
      {
        label: "T1",
        color: "#6F4C2F",
        type: "PLA",
        name: "Generic PLA",
        loaded: true,
        active: false,
        inNozzle: false,
        remainingPercent: null,
      },
      {
        label: "T2",
        color: "#000000",
        type: "PLA",
        name: "Generic PLA",
        loaded: true,
        active: true,
        inNozzle: true,
        remainingPercent: null,
      },
      {
        label: "T3",
        color: null,
        type: "PLA",
        name: "Generic PLA",
        loaded: false,
        active: false,
        inNozzle: false,
        remainingPercent: null,
      },
    ]);
  });

  it("estimates remaining time from elapsed time without slicer metadata, and hides job fields when idle", () => {
    expect(mapMoonrakerStatus(u1Status, null).remainingSeconds).toBe(Math.round(90840 / 0.68 - 90840));
    const idle = mapMoonrakerStatus({ ...u1Status, print_stats: { state: "standby", filename: "" } });
    expect(idle).toMatchObject({ state: "idle", fileName: null, progress: null, remainingSeconds: null });
    expect(idle.filaments.every((f) => !f.active)).toBe(true);
    expect(idle.filaments.filter((f) => f.inNozzle).map((f) => f.label)).toEqual(["T2"]);
  });

  it("maps a Bambu P1S with AMS trays", () => {
    const live = mapBambuState(p1sState);
    expect(live).toMatchObject({
      state: "printing",
      fileName: "Benchy",
      progress: 42,
      remainingSeconds: 37 * 60,
      layer: 80,
      totalLayers: 190,
    });
    expect(live.filaments).toEqual([
      {
        label: "AMS 1·1",
        color: "#FF0000",
        type: "PLA",
        name: "PLA Basic",
        loaded: true,
        active: false,
        inNozzle: false,
        remainingPercent: 80,
      },
      {
        label: "AMS 1·2",
        color: "#00AE42",
        type: "PETG",
        name: "PETG",
        loaded: true,
        active: true,
        inNozzle: true,
        remainingPercent: null,
      },
      {
        label: "AMS 1·3",
        color: null,
        type: null,
        name: null,
        loaded: false,
        active: false,
        inNozzle: false,
        remainingPercent: null,
      },
      {
        label: "AMS 1·4",
        color: null,
        type: "PLA",
        name: "PLA",
        loaded: true,
        active: false,
        inNozzle: false,
        remainingPercent: null,
      },
    ]);
    expect(mapBambuState({ ...p1sState, gcode_state: "PAUSE" }).state).toBe("paused");
    expect(mapBambuState({ ...p1sState, chamber_temper: 5 }).temperatures.map((t) => t.name)).toEqual([
      "Bed",
      "Nozzle",
    ]);
    expect(mapBambuState({ ...p1sState, chamber_temper: 38 }).temperatures.map((t) => t.name)).toContain("Chamber");
    expect(mapBambuState(null).state).toBe("offline");
  });

  it("tells a pause from a runout and from a fault, for the website's print progress", () => {
    expect(mapBambuState({ ...p1sState, print_error: 50348044 })).toMatchObject({
      printerState: "printing",
      stateText: null,
      stateMessage: null,
    });
    expect(mapBambuState({ ...p1sState, gcode_state: "PAUSE", print_error: 0 })).toMatchObject({
      printerState: "paused",
      stateMessage: null,
    });
    expect(mapBambuState({ ...p1sState, gcode_state: "PAUSE", print_error: 0x07ff8011 })).toMatchObject({
      printerState: "paused",
      stateMessage: "External filament has run out; please load a new filament (07FF 8011)",
    });
    expect(mapBambuState({ ...p1sState, gcode_state: "PAUSE", print_error: 0x0300800a })).toMatchObject({
      printerState: "error",
      stateMessage: "A Filament pile-up was detected by AI Print Monitoring (0300 800A)",
      stateText: "A Filament pile-up was detected by AI Print Monitoring (0300 800A)",
    });
    // A pause by a person carries 0300 8001: a plain pause, not a fault
    expect(mapBambuState({ ...p1sState, gcode_state: "PAUSE", print_error: 0x03008001 })).toMatchObject({
      printerState: "paused",
      stateMessage: null,
    });
    // A code Bambu has no text for keeps the bare code
    expect(describeBambuError(0x0300ffff)).toBe("Error 0300 FFFF");
    expect(mapBambuState({ ...p1sState, gcode_state: "FAILED" }).printerState).toBeNull();
    expect(mapBambuState({ ...p1sState, gcode_state: "IDLE", print_error: 1 }).printerState).toBeNull();

    const paused = mapMoonrakerStatus({
      ...u1Status,
      print_stats: { ...u1Status.print_stats, state: "paused", message: "Filament runout on T1" },
    });
    expect(paused).toMatchObject({ printerState: "paused", stateMessage: "Filament runout on T1" });
    // A U1 feeder fault is worded plainly and counts as a printer error
    const feeder = mapMoonrakerStatus({
      ...u1Status,
      print_stats: {
        ...u1Status.print_stats,
        state: "paused",
        message: "extruder[3]: state: load_feeding, error: wheel_speed!raw msg:logic error!",
      },
    });
    expect(feeder).toMatchObject({
      printerState: "error",
      stateMessage: "T3: The feeder detects an abnormal encoder wheel speed during filament loading.",
    });
    // The U1 gives a runout in print_stats.exception, with an empty message
    const exception = { id: 523, index: 1, code: 0, message: "e1_filament runout", level: 2 };
    expect(mapMoonrakerStatus({ print_stats: { state: "paused", message: "", exception } })).toMatchObject({
      printerState: "paused",
      stateMessage: "T1: Filament runout",
    });
    // Only a pause shows it: the printer may still hold the last exception while printing
    expect(mapMoonrakerStatus({ print_stats: { state: "printing", exception } }).stateMessage).toBeNull();
    expect(mapMoonrakerStatus(u1Status)).toMatchObject({ printerState: "printing", stateMessage: null });
    expect(mapMoonrakerStatus({ print_stats: { state: "error", message: "MCU shutdown" } }).printerState).toBeNull();
  });

  it("shows a Klipper shutdown as an error, whatever the last print state was", () => {
    const down = (state: string, state_message: string, print = "printing") =>
      mapMoonrakerStatus({
        ...u1Status,
        webhooks: { state, state_message },
        print_stats: { ...u1Status.print_stats, state: print },
      });
    expect(down("shutdown", "MCU 'mcu' shutdown: Heater extruder not heating\nOnce the issue is...")).toMatchObject({
      state: "error",
      stateText: "MCU 'mcu' shutdown: Heater extruder not heating",
      // The print may resume after a power cut, so its unit is not given up on
      endedFileName: null,
    });
    expect(down("shutdown", '{"code":1,"msg":"Power loss triggered"}', "standby")).toMatchObject({
      state: "error",
      stateText: "Power loss triggered",
    });
    expect(down("startup", "")).toMatchObject({ state: "unknown", stateText: "Klipper is starting" });
    expect(down("ready", "Printer is ready").state).toBe("printing");
  });

  it("knows a Bambu print stopped by a person from one that failed", () => {
    expect(mapBambuState({ ...p1sState, gcode_state: "FAILED", print_error: 0x0300400c })).toMatchObject({
      state: "cancelled",
      fileName: null,
      endedFileName: "Benchy",
    });
    expect(mapBambuState({ ...p1sState, gcode_state: "FAILED", print_error: 0x03008016 })).toMatchObject({
      state: "error",
      endedFileName: "Benchy",
    });
    expect(mapBambuState(p1sState).endedFileName).toBeNull();
  });

  it("gives the slicer's time while the print has not laid anything down yet", () => {
    const heating = { ...u1Status, virtual_sdcard: { progress: 0 }, display_status: { progress: 0 } };
    expect(mapMoonrakerStatus(heating, { estimated_time: 7200 }).remainingSeconds).toBe(7200);
    expect(mapMoonrakerStatus(heating, null).remainingSeconds).toBeNull();
  });

  it("keeps the AMS tray in the nozzle while idle", () => {
    const idle = mapBambuState({ ...p1sState, gcode_state: "IDLE" });
    expect(idle.filaments.every((f) => !f.active)).toBe(true);
    expect(idle.filaments.filter((f) => f.inNozzle).map((f) => f.label)).toEqual(["AMS 1·2"]);
    const unloaded = mapBambuState({ ...p1sState, gcode_state: "IDLE", ams: { ...p1sState.ams, tray_now: "255" } });
    expect(unloaded.filaments.some((f) => f.inNozzle)).toBe(false);
  });

  it("shows the external spool when there is no AMS", () => {
    const live = mapBambuState({ gcode_state: "IDLE", vt_tray: { tray_type: "PLA", tray_color: "FFFFFFFF" } });
    expect(live.filaments).toEqual([
      {
        label: "External",
        color: "#FFFFFF",
        type: "PLA",
        name: "PLA",
        loaded: true,
        active: false,
        inNozzle: true,
        remainingPercent: null,
      },
    ]);
  });
});

describe("GET /farm/live", () => {
  let request: TestAgent<Test>;
  let moonraker: http.Server;
  let moonrakerUrl: string;

  beforeAll(async () => {
    ({ request } = await setupTestApp(true));
    moonraker = http.createServer((req, res) => {
      const url = new URL(req.url!, "http://x");
      if (url.pathname === "/printer/objects/query") {
        return res.end(JSON.stringify({ result: { status: u1Status } }));
      }
      if (url.pathname === "/server/files/metadata") {
        return res.end(
          JSON.stringify({
            result: { estimated_time: 130436, thumbnails: [{ relative_path: ".thumbs/big.png", width: 300 }] },
          }),
        );
      }
      if (url.pathname === "/server/files/gcodes/.thumbs/big.png") {
        res.writeHead(200, { "Content-Type": "image/png" });
        return res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => moonraker.listen(0, "127.0.0.1", r));
    moonrakerUrl = `http://127.0.0.1:${(moonraker.address() as AddressInfo).port}`;
  });

  afterAll(() => new Promise<void>((r) => moonraker.close(() => r())));

  it("returns live status and the thumbnail for a Moonraker printer", async () => {
    const created = await request.post(`${AppConstants.apiRoute}/printer`).query("forceSave=true").send({
      printerURL: moonrakerUrl,
      printerType: MoonrakerType,
      apiKey: "",
      enabled: false,
      name: "U1 live",
    });
    expect(created.statusCode).toBe(200);

    const live = (await request.get(`${AppConstants.apiRoute}/farm/live`).expect(200)).body;
    const u1 = live.find((p: any) => p.printerId === created.body.id);
    expect(u1).toMatchObject({
      name: "U1 live",
      singleColour: false,
      bedClear: false,
      online: true,
      state: "printing",
      progress: 68,
      hasThumbnail: true,
      camera: null,
    });
    expect(u1.filaments).toHaveLength(4);

    await request
      .put(`${AppConstants.apiRoute}/farm/printers/${created.body.id}`)
      .send({ minColours: 1, maxColours: 1 })
      .expect(200);
    const after = (await request.get(`${AppConstants.apiRoute}/farm/live`).expect(200)).body;
    expect(after.find((p: any) => p.printerId === created.body.id).singleColour).toBe(true);

    const thumb = await request.get(`${AppConstants.apiRoute}/farm/live/${created.body.id}/thumbnail`).expect(200);
    expect(thumb.headers["content-type"]).toBe("image/png");
  });

  it("reports unreachable printers as offline with an error", async () => {
    const created = await request.post(`${AppConstants.apiRoute}/printer`).query("forceSave=true").send({
      printerURL: "http://127.0.0.1:9",
      printerType: MoonrakerType,
      apiKey: "",
      enabled: false,
      name: "Unplugged",
    });
    const live = (await request.get(`${AppConstants.apiRoute}/farm/live`).expect(200)).body;
    expect(live.find((p: any) => p.printerId === created.body.id)).toMatchObject({ online: false, state: "offline" });
  });
});

describe("Bambu incremental state merge", () => {
  it("keeps fields from earlier reports when a partial update arrives", async () => {
    const { mergeBambuState } = await import("@/services/bambu/bambu-mqtt.adapter");
    const full = mergeBambuState(null, p1sState);
    const partial = mergeBambuState(full, { mc_percent: 43, nozzle_temper: 221, ams: { tray_now: "0" } });
    expect(partial.gcode_state).toBe("RUNNING");
    expect(partial.mc_percent).toBe(43);
    expect(partial.nozzle_target_temper).toBe(220);
    expect(partial.ams.tray_now).toBe("0");
    expect(partial.ams.ams).toHaveLength(1);
    expect(mapBambuState(partial).filaments.find((f) => f.active)?.label).toBe("AMS 1·1");
  });
});
