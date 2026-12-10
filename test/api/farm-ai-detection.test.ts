import { setupTestApp } from "../test-server";
import { AppConstants } from "@/server.constants";
import { DITokens } from "@/container.tokens";
import { DefectDetectionClient, defectDetectionGcode, parseDefectDetection } from "@/services/farm/defect-detection";
import type { DefectDetectionService } from "@/services/farm/defect-detection.service";
import type { MoonrakerTarget } from "@/services/farm/power-loss-resume";
import type TestAgent from "supertest/lib/agent";
import type { Test } from "supertest";

const target: MoonrakerTarget = { printerId: 3, name: "U1", printerURL: "http://u1.test:7125/" };

// defect_detection as a Snapmaker U1 reports it
function u1Status(main = true, noodle = true, cleanBed = true) {
  return {
    defect_detection: {
      main_enable: main,
      sen_high_factor: 0.2,
      sen_low_factor: 0.5,
      clean_bed: { enable: cleanBed, check_window: 3, sensitivity: "low" },
      noodle: { enable: noodle, check_window: 10, sensitivity: "low" },
      residue: { enable: false, check_window: 10, sensitivity: "low" },
      nozzle: { enable: false, sensitivity: "low" },
    },
  };
}

/** A fake U1 that applies DEFECT_DETECTION_CONFIG like the printer does */
function fakeU1(hasDetection = true) {
  const config = { main: true, noodle: true, cleanBed: true };
  const scripts: string[] = [];
  const http = (async (url: string, init?: RequestInit) => {
    const path = url.replace("http://u1.test:7125", "");
    if (init?.method === "POST" && path === "/printer/gcode/script") {
      const script = JSON.parse(String(init.body)).script as string;
      scripts.push(script);
      const flag = (name: string) => /(\d)/.exec(new RegExp(`${name}=(\\d)`).exec(script)?.[0] ?? "")?.[1];
      if (flag("MAIN_ENABLE") !== undefined) config.main = flag("MAIN_ENABLE") === "1";
      if (flag("NOODLE_ENABLE") !== undefined) config.noodle = flag("NOODLE_ENABLE") === "1";
      if (flag("CLEAN_BED_ENABLE") !== undefined) config.cleanBed = flag("CLEAN_BED_ENABLE") === "1";
      return new Response(JSON.stringify({ result: "ok" }));
    }
    if (path.startsWith("/printer/objects/query")) {
      const status = hasDetection ? u1Status(config.main, config.noodle, config.cleanBed) : {};
      return new Response(JSON.stringify({ result: { eventtime: 1, status } }));
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { config, scripts, http };
}

describe("defect detection helpers", () => {
  it("reads the U1 status, and null for a printer without it", () => {
    expect(parseDefectDetection(u1Status(true, false, true))).toEqual({
      enabled: true,
      spaghetti: false,
      bedCheck: true,
    });
    expect(parseDefectDetection({})).toBeNull();
    expect(parseDefectDetection(undefined)).toBeNull();
  });

  it("sends only the fields that change", () => {
    expect(defectDetectionGcode({ spaghetti: false })).toBe("DEFECT_DETECTION_CONFIG NOODLE_ENABLE=0");
    expect(defectDetectionGcode({ enabled: true, spaghetti: true, bedCheck: false })).toBe(
      "DEFECT_DETECTION_CONFIG MAIN_ENABLE=1 NOODLE_ENABLE=1 CLEAN_BED_ENABLE=0",
    );
    expect(defectDetectionGcode({})).toBeNull();
  });

  it("writes through Moonraker and reads the result back", async () => {
    const u1 = fakeU1();
    const client = new DefectDetectionClient(u1.http);
    await client.write(target, { spaghetti: false });
    expect(u1.scripts).toEqual(["DEFECT_DETECTION_CONFIG NOODLE_ENABLE=0"]);
    expect(await client.read(target)).toEqual({ enabled: true, spaghetti: false, bedCheck: true });
    await client.write(target, {});
    expect(u1.scripts).toHaveLength(1);
  });
});

describe("Live AI detection switches", () => {
  let request: TestAgent<Test>;
  let service: DefectDetectionService;
  const route = `${AppConstants.apiRoute}/farm/live/ai-detection`;

  beforeAll(async () => {
    const app = await setupTestApp(true);
    request = app.request;
    service = app.container.resolve<DefectDetectionService>(DITokens.defectDetectionService);
  });

  it("lists Moonraker printers with their AI detection and switches spaghetti detection per printer", async () => {
    const u1 = fakeU1();
    service.client = new DefectDetectionClient(u1.http);
    const created = await request.post(`${AppConstants.apiRoute}/printer`).query("forceSave=true").send({
      printerURL: "http://u1.test:7125",
      printerType: 1,
      name: "AI U1",
      apiKey: "",
    });
    const id = created.body.id;

    const status = (await request.get(route).expect(200)).body;
    expect(status.printers.find((p: { printerId: number }) => p.printerId === id)).toEqual({
      printerId: id,
      name: "AI U1",
      detection: { enabled: true, spaghetti: true, bedCheck: true },
      unsupported: false,
      error: null,
    });

    const off = (await request.put(`${route}/printers/${id}`).send({ spaghetti: false }).expect(200)).body;
    expect(off.detection).toEqual({ enabled: true, spaghetti: false, bedCheck: true });
    expect(u1.scripts).toEqual(["DEFECT_DETECTION_CONFIG NOODLE_ENABLE=0"]);

    const allOff = (await request.put(`${route}/printers/${id}`).send({ enabled: false }).expect(200)).body;
    expect(allOff.detection.enabled).toBe(false);
  });

  it("rejects empty changes, unknown printers and printers without AI detection", async () => {
    service.client = new DefectDetectionClient(fakeU1(false).http);
    await request.put(`${route}/printers/99999`).send({ spaghetti: true }).expect(404);
    const created = await request.post(`${AppConstants.apiRoute}/printer`).query("forceSave=true").send({
      printerURL: "http://u1.test:7125",
      printerType: 1,
      name: "Plain Klipper",
      apiKey: "",
    });
    await request.put(`${route}/printers/${created.body.id}`).send({}).expect(400);
    await request.put(`${route}/printers/${created.body.id}`).send({ spaghetti: true }).expect(400);
    const status = (await request.get(route).expect(200)).body;
    expect(status.printers.find((p: { printerId: number }) => p.printerId === created.body.id)).toMatchObject({
      detection: null,
      unsupported: true,
    });
  });
});
