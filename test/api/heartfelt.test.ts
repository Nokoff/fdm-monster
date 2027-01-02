import http from "node:http";
import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import AdmZip from "adm-zip";
import { setupTestApp } from "../test-server";
import { AppConstants } from "@/server.constants";
import { DITokens } from "@/container.tokens";
import { PrintJob } from "@/entities/print-job.entity";
import type { TypeormService } from "@/services/typeorm/typeorm.service";
import type { HeartfeltClient } from "@/services/heartfelt/heartfelt.client";
import {
  DEFAULT_FIGURINE_PRINT_SECONDS,
  type HeartfeltSyncService,
  PRINTED_STAGES,
  stageIndex,
  stageLabel,
  unitLabelsFrom,
} from "@/services/heartfelt/heartfelt-sync.service";
import { type HeartfeltStatusService, isoWithOffset } from "@/services/heartfelt/heartfelt-status.service";
import { HeartfeltStatusEvent } from "@/entities/heartfelt.entity";
import type { LiveStatusService } from "@/services/farm/live-status.service";
import type { PrintTimeService } from "@/services/farm/print-time.service";
import type { FileStorageService } from "@/services/file-storage.service";
import type { FarmDispatchService } from "@/services/farm/farm-dispatch.service";
import { namedPart, parseFileName, sameOrderNumber, storageFileName } from "@/services/heartfelt/unit-reference.util";
import { parseGcodeComments, parseProjectSettings, parseSliceInfo } from "@/services/heartfelt/print-file-filaments";
import { paintedSlots, usedProjectSlots } from "@/services/heartfelt/project-used-slots";
import {
  assignNextPrints,
  isLateToStart,
  suggestPrinters,
  type SuggestionPrinter,
} from "@/services/heartfelt/printer-suggestion";
import { COLOUR_MATCH_DISTANCE, colourDistance, nearestPaletteName } from "@/services/heartfelt/colour.util";
import type { Repository } from "typeorm";
import type { Test } from "supertest";
import { createTestPrinter } from "./test-data/create-printer";
import type TestAgent from "supertest/lib/agent";

describe("unit references in file names", () => {
  it("finds every unit reference, ignoring the label", () => {
    expect(parseFileName("ORD-0040-1 ORD-0040-2 Figurine_PLA_3h10m.gcode").refs).toEqual([
      { ref: "ORD-0040-1", order: "0040", seq: 1 },
      { ref: "ORD-0040-2", order: "0040", seq: 2 },
    ]);
    expect(parseFileName("gcodes/ORD-42-3 Keyring.gcode.3mf").refs.map((r) => r.seq)).toEqual([3]);
  });

  it("falls back to the production label, then to the order number only", () => {
    expect(parseFileName("0034 - 1. Example Corner Store (2)")).toEqual({
      refs: [],
      legacy: { order: "0034", labelSeq: 1 },
    });
    expect(parseFileName("0042 - 1. Sample Studio_PLA_1d12h14m.gcode").legacy).toEqual({ order: "0042", labelSeq: 1 });
    expect(parseFileName("0034 - Example.gcode").legacy).toEqual({ order: "0034", labelSeq: null });
    expect(parseFileName("Benchy.gcode")).toEqual({ refs: [], legacy: null });
    expect(parseFileName(null)).toEqual({ refs: [], legacy: null });
  });

  it("links a base file to its order only, never to a unit", () => {
    const order = { refs: [], legacy: { order: "0040", labelSeq: null } };
    expect(parseFileName("BASE ORD-0040-1.gcode.3mf")).toEqual(order);
    expect(parseFileName("gcodes/base_ORD-0040-1 ORD-0040-2_PLA_1h2m.gcode")).toEqual(order);
    expect(parseFileName("Base - 0040 - 1. Amahle.gcode.3mf")).toEqual(order);
    expect(parseFileName("BASE.gcode")).toEqual({ refs: [], legacy: null });
    // Only a leading word counts: "base" in a name or a longer word is still the figurine
    expect(parseFileName("ORD-0040-1 Home Base.gcode").refs.map((r) => r.seq)).toEqual([1]);
    expect(parseFileName("Baseball ORD-0040-1.gcode").refs.map((r) => r.seq)).toEqual([1]);
  });

  it("skips the FIGURINE word, so a name matches with or without it", () => {
    expect(parseFileName("FIGURINE ORD-0040-1 Thandi M.gcode").refs.map((r) => r.seq)).toEqual([1]);
    expect(parseFileName("gcodes/Figurine_0040 - 3. Amahle.gcode.3mf").legacy).toEqual({ order: "0040", labelSeq: 3 });
    expect(parseFileName("FIGURINE - 0040 - Amahle.gcode").legacy).toEqual({ order: "0040", labelSeq: null });
    expect(namedPart("figurine ORD-0040-1.gcode")).toBe("figurine");
    expect(namedPart("gcodes/BASE ORD-0040-1.gcode")).toBe("base");
    expect(namedPart("Figurine_PLA_3h10m.gcode")).toBe("figurine");
    expect(namedPart("ORD-0040-1 Figurine.gcode")).toBeNull();
  });

  it("compares order numbers regardless of padding and builds safe storage names", () => {
    expect(sameOrderNumber("0040", "40")).toBe(true);
    expect(sameOrderNumber("0040", "0041")).toBe(false);
    expect(storageFileName("ORD-0040-1 Thandi M", "0040 - 1. Amahle.gcode.3mf")).toBe("ORD-0040-1 Thandi M.gcode.3mf");
    expect(storageFileName("ORD-0040-1 A/B: C", "x.GCODE", 2)).toBe("ORD-0040-1 A B C v2.gcode");
  });
});

describe("print file filaments", () => {
  it("reads used filaments from slice_info, project filaments and gcode comments", () => {
    expect(
      parseSliceInfo(`<config><plate>
        <filament id="1" tray_info_idx="GFA00" type="PLA" color="#FEE5A5" used_m="1.20" used_g="3.61" />
        <filament id="3" type="PETG" color="#000000FF" used_m="0.5" used_g="1.5"/>
      </plate></config>`),
    ).toEqual([
      { slot: 1, color: "#FEE5A5", type: "PLA", grams: 3.61 },
      { slot: 3, color: "#000000", type: "PETG", grams: 1.5 },
    ]);
    expect(
      parseProjectSettings(JSON.stringify({ filament_colour: ["#FFFFFF", "#6F4C2F"], filament_type: ["PLA"] })),
    ).toEqual([
      { slot: 1, color: "#FFFFFF", type: "PLA", grams: null },
      { slot: 2, color: "#6F4C2F", type: null, grams: null },
    ]);
    expect(
      parseGcodeComments(
        "; filament used [g] = 1.50, 2.25\n; filament_colour = #FF0000;#00AE42\n; filament_type = PLA;PLA\n",
      ),
    ).toEqual([
      { slot: 1, color: "#FF0000", type: "PLA", grams: 1.5 },
      { slot: 2, color: "#00AE42", type: "PLA", grams: 2.25 },
    ]);
  });

  it("finds the filaments a project actually uses", () => {
    expect(paintedSlots("4")).toEqual([1]);
    expect(paintedSlots("8")).toEqual([2]);
    expect(paintedSlots("1C")).toEqual([4]);
    // Split in two: filament 3 and unpainted
    expect(paintedSlots("00C1").sort()).toEqual([0, 3]);

    const files: Record<string, string> = {
      "3D/3dmodel.model": `<object id="2"><components><component p:path="/3D/Objects/a.model" objectid="1"/></components></object>`,
      "3D/Objects/a.model": `<object id="1"><mesh><triangle v1="0" paint_color="8"/><triangle v1="1"/></mesh></object>`,
      "Metadata/model_settings.config": `<object id="2"><metadata key="extruder" value="3"/>
        <part id="1" subtype="normal_part"></part>
        <part id="9" subtype="negative_part"><metadata key="extruder" value="5"/></part></object>`,
    };
    const read = (name: string) => files[name] ?? null;
    expect([...usedProjectSlots(read, {})!].sort()).toEqual([2, 3]);
    // A mesh that cannot be found: every slot is kept
    delete files["3D/Objects/a.model"];
    expect(usedProjectSlots(read, {})).toBeNull();
  });

  it("matches near colours to palette names", () => {
    expect(colourDistance("#FEE5A5", "#FEE5A5")).toBe(0);
    expect(colourDistance("#D6AD92", "#F5C49A")!).toBeLessThan(COLOUR_MATCH_DISTANCE); // near tan shades match
    expect(colourDistance("#FFFFFF", "#F5F5DC")!).toBeGreaterThan(COLOUR_MATCH_DISTANCE); // white vs beige
    expect(colourDistance("#FEE5A5", "#F5C49A")!).toBeGreaterThan(COLOUR_MATCH_DISTANCE); // cream vs peach
    const palette = [
      { name: "Cream", hex: "#FEE5A5" },
      { name: "Black", hex: "#000000" },
    ];
    expect(nearestPaletteName("#FDE4A7", palette)).toBe("Cream");
    expect(nearestPaletteName("#FF0000", palette)).toBeNull();
  });
});

describe("printer suggestions", () => {
  const u1 = (id: number, colours: string[], extra: Partial<SuggestionPrinter> = {}): SuggestionPrinter => ({
    printerId: id,
    name: `U1 ${id}`,
    enabled: true,
    online: true,
    state: "idle",
    remainingSeconds: null,
    printerModel: "Snapmaker U1",
    bedClear: true,
    loaded: colours.map((c, i) => ({ label: `T${i}`, color: c, type: "PLA", loaded: true })),
    ...extra,
  });
  const unit = {
    printerModel: "Snapmaker U1",
    filaments: [
      { slot: 1, color: "#FEE5A5", type: "PLA", grams: 3 },
      { slot: 2, color: "#6F4C2F", type: "PLA", grams: 2 },
    ],
  };

  it("prefers a matching model with the colours loaded, then the soonest free", () => {
    const ranked = suggestPrinters(
      unit,
      [
        u1(1, ["#FEE5A5", "#FFFFFF"]),
        u1(2, ["#FEE5A5", "#6F4C2F"], { state: "printing", remainingSeconds: 2400 }),
        u1(3, ["#FEE5A5", "#6F4C2F"]),
        { ...u1(4, ["#FEE5A5", "#6F4C2F"]), printerModel: "Bambu Lab P1S", name: "P1S" },
      ],
      [{ name: "Chocolate", hex: "#6F4C2F" }],
    );
    expect(ranked.map((r) => r.printerId)).toEqual([3, 2, 1, 4]);
    expect(ranked[0].reasons).toEqual(["Sliced for Snapmaker U1", "All 2 colours loaded", "Free now"]);
    expect(ranked[2].missing).toEqual([{ color: "#6F4C2F", type: "PLA", paletteName: "Chocolate" }]);
    expect(ranked[1].reasons).toContain("Free in 40 min");
    expect(ranked[3]).toMatchObject({ suitable: false });
  });

  it("counts units already sent to a printer from the slicer as time before it is free", () => {
    const ranked = suggestPrinters(unit, [
      // Same colours, but two prints already sent: about 2 h of known prints plus one with no estimate (3 h)
      u1(1, ["#FEE5A5", "#6F4C2F"], { sentWaiting: { count: 2, seconds: 7200, unknown: 1 } }),
      u1(2, ["#FEE5A5", "#6F4C2F"], { state: "printing", remainingSeconds: 1800 }),
      u1(3, ["#FEE5A5", "#6F4C2F"], {
        state: "printing",
        remainingSeconds: 600,
        sentWaiting: { count: 1, seconds: 2400, unknown: 0 },
      }),
    ]);
    expect(ranked.map((r) => [r.printerId, r.freeInSeconds])).toEqual([
      [2, 1800],
      [3, 3000],
      [1, 7200 + 3 * 3600],
    ]);
    expect(ranked[1].reasons).toEqual([
      "Sliced for Snapmaker U1",
      "All 2 colours loaded",
      "Free in 50 min",
      "1 already sent here (about 40 min)",
    ]);
    expect(ranked[2].reasons).toContain("2 already sent here (about 2 h, 1 with no time estimate)");

    // Offline printers have no finish time, but the one with prints waiting still ranks after the other
    const offline = suggestPrinters(unit, [
      u1(1, [], { online: false, sentWaiting: { count: 1, seconds: 0, unknown: 1 } }),
      u1(2, [], { online: false }),
    ]);
    expect(offline.map((r) => r.printerId)).toEqual([2, 1]);
  });

  it("offers a printer only units inside its colour range, matching any loaded AMS tray", () => {
    const ams = ["#FFFFFF", "#000000", "#FEE5A5", "#6F4C2F", "#FF0000", "#00AE42", "#1E88E5", "#FFD700"];
    const p1s = {
      ...u1(9, ams),
      name: "Single P1S",
      printerModel: "Bambu Lab P1S",
      minColours: 1,
      maxColours: 1,
    };
    const twoColour = { ...unit, printerModel: "Bambu Lab P1S" };
    const [two] = suggestPrinters(twoColour, [p1s]);
    expect(two.suitable).toBe(false);
    expect(two.reasons).toContain("Uses 2 colours, this printer takes 1 colour");

    const [one] = suggestPrinters({ ...twoColour, filaments: [twoColour.filaments[1]] }, [p1s]);
    expect(one).toMatchObject({ suitable: true, missing: [] });

    // Without the setting the same eight trays take the two-colour unit
    expect(suggestPrinters(twoColour, [{ ...p1s, minColours: null, maxColours: null }])[0].suitable).toBe(true);
  });

  const candidate = (ref: string, shipBy: string | null, colours: string[], printerModel = "Snapmaker U1") => ({
    ref,
    orderNumber: ref.split("-")[1],
    customerName: "Test",
    itemName: null,
    shipBy,
    operationsUrl: null,
    needsSlicing: ref === "ORD-0002-1",
    printerModel,
    filaments: colours.map((color, i) => ({ slot: i + 1, color, type: "PLA", grams: 1 })),
  });

  it("suggests the next print for a finished printer by colours already loaded, then ship-by date", () => {
    const finished = u1(1, ["#FEE5A5", "#6F4C2F", "#FFFFFF", "#000000"], { state: "complete" });
    const units = [
      candidate("ORD-0001-1", "2026-12-01", ["#FEE5A5", "#6F4C2F", "#1E88E5"]), // 1 swap, most urgent
      candidate("ORD-0002-1", "2026-12-20", ["#FEE5A5", "#6F4C2F", "#FFFFFF"]), // no swaps
      candidate("ORD-0003-1", "2026-12-10", ["#FEE5A5", "#000000"]), // no swaps, sooner than 0002
      candidate("ORD-0004-1", null, ["#FEE5A5"], "Bambu Lab P1S"), // wrong printer model
      candidate("ORD-0005-1", "2026-12-02", ["#FEE5A5", "#6F4C2F", "#FFFFFF", "#000000", "#FF0000"]), // more colours than slots
    ];

    // One printer at a time shows the order of preference: each pick is taken off the list
    const picks = [];
    let left = units;
    for (let next = assignNextPrints([finished], left)[1]; next; next = assignNextPrints([finished], left)[1]) {
      picks.push(next);
      left = left.filter((c) => c.ref !== next.ref);
    }
    expect(picks.map((r) => r.ref)).toEqual(["ORD-0003-1", "ORD-0002-1", "ORD-0001-1"]);
    expect(picks[0]).toMatchObject({ matchedColours: 2, neededColours: 2, missing: [], needsSlicing: false });
    expect(picks[1].needsSlicing).toBe(true);
    expect(picks[2]).toMatchObject({ matchedColours: 2, neededColours: 3 });
    expect(picks[2].missing).toEqual([{ color: "#1E88E5", type: "PLA", paletteName: null }]);
  });

  it("gives every printer a different unit, by colour swaps and when it will be free", () => {
    const assigned = (printers: SuggestionPrinter[], units: ReturnType<typeof candidate>[]) =>
      Object.fromEntries(Object.entries(assignNextPrints(printers, units)).map(([id, s]) => [id, s.ref]));
    const cream = candidate("ORD-0001-1", "2026-12-20", ["#FEE5A5"]);
    const brown = candidate("ORD-0002-1", "2026-12-10", ["#6F4C2F"]);

    // Each unit goes where its colour is loaded, whichever printer comes first
    expect(assigned([u1(1, ["#6F4C2F"]), u1(2, ["#FEE5A5"])], [cream, brown])).toEqual({
      "1": "ORD-0002-1",
      "2": "ORD-0001-1",
    });

    // A swap costs 4 hours of waiting: worth waiting 2 hours for the colour, not 5 hours
    const idle = u1(1, ["#FFFFFF"]);
    const busy = (remainingSeconds: number) => u1(2, ["#FEE5A5"], { state: "printing", remainingSeconds });
    expect(assigned([idle, busy(7200)], [cream])).toEqual({ "2": "ORD-0001-1" });
    expect(assigned([idle, busy(5 * 3600)], [cream])).toEqual({ "1": "ORD-0001-1" });

    // Between equal printers, the one free sooner gets the more urgent unit
    const printing = (id: number, remainingSeconds: number) =>
      u1(id, ["#FEE5A5", "#6F4C2F"], { state: "printing", remainingSeconds });
    expect(assigned([printing(1, 3600), printing(2, 600)], [cream, brown])).toEqual({
      "2": "ORD-0002-1",
      "1": "ORD-0001-1",
    });

    // A cancelled printer is ready for a print like an idle one, so it takes the unit ahead of a busy printer
    expect(assigned([u1(1, ["#FEE5A5"], { state: "cancelled" }), busy(600)], [cream])).toEqual({
      "1": "ORD-0001-1",
    });
  });

  it("calls an order late once a print started now would run into its ship-by day", () => {
    const at = (day: number, hour: number) => new Date(2026, 11, day, hour).getTime();
    expect(isLateToStart("2026-12-10", 6 * 3600, at(9, 17))).toBe(false);
    expect(isLateToStart("2026-12-10", 6 * 3600, at(9, 18))).toBe(true);
    expect(isLateToStart("2026-12-10", null, at(9, 23))).toBe(false);
    expect(isLateToStart("2026-12-10", null, at(10, 0))).toBe(true);
    expect(isLateToStart(null, 6 * 3600, at(9, 18))).toBe(false);
  });

  it("prints an order's units together before starting another order", () => {
    const refs = (printers: Parameters<typeof assignNextPrints>[0], units: Parameters<typeof assignNextPrints>[1]) =>
      Object.fromEntries(Object.entries(assignNextPrints(printers, units)).map(([id, s]) => [id, s.ref]));
    const urgent = candidate("ORD-0001-1", "2026-12-01", ["#FEE5A5"]); // no swaps, ships first
    const second = candidate("ORD-0002-2", "2026-12-20", ["#6F4C2F"]); // needs a swap
    const idle = u1(1, ["#FEE5A5"]);

    // An order with a unit already printing or printed beats a quicker, more urgent one
    expect(refs([idle], [urgent, second])).toEqual({ "1": "ORD-0001-1" });
    expect(refs([idle], [urgent, { ...second, orderStarted: true }])).toEqual({ "1": "ORD-0002-2" });

    // An express order goes before both, whatever its colours
    const express = { ...candidate("ORD-0009-1", null, ["#1E88E5"]), express: true };
    expect(refs([idle], [urgent, { ...second, orderStarted: true }, express])).toEqual({ "1": "ORD-0009-1" });

    // An order late to start comes after express, before orders already started
    const late = { ...candidate("ORD-0008-1", "2026-11-01", ["#1E88E5"]), lateToStart: true };
    const all = [urgent, { ...second, orderStarted: true }, late];
    expect(refs([idle], all)).toEqual({ "1": "ORD-0008-1" });
    expect(refs([idle], [...all, express])).toEqual({ "1": "ORD-0009-1" });

    // Once one unit of an order is picked, its other unit goes to the next printer ahead of a more urgent order
    const first = candidate("ORD-0002-1", "2026-12-20", ["#FEE5A5"]);
    const other = candidate("ORD-0003-1", "2026-12-21", ["#FEE5A5"]);
    expect(refs([idle, u1(2, ["#FEE5A5"])], [{ ...first, shipBy: "2026-11-30" }, urgent, second])).toEqual({
      "1": "ORD-0002-1",
      "2": "ORD-0002-2",
    });

    // Between printers that suit equally, the one already on that order carries on with it
    expect(refs([idle, { ...u1(2, ["#FEE5A5"]), currentOrder: "0002" }], [first, other])).toEqual({
      "2": "ORD-0002-1",
      "1": "ORD-0003-1",
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------

function make3mf() {
  const zip = new AdmZip();
  zip.addFile(
    "Metadata/slice_info.config",
    Buffer.from(
      `<config><plate><metadata key="index" value="1"/>` +
        `<filament id="1" type="PLA" color="#FEE5A5" used_g="3.6"/><filament id="2" type="PLA" color="#6F4C2F" used_g="1.2"/>` +
        `</plate></config>`,
    ),
  );
  zip.addFile("Metadata/plate_1.gcode", Buffer.from("; HEADER_BLOCK_START\nG28\n".padEnd(4000, ";pad\n")));
  zip.addFile(
    "Metadata/plate_1.png",
    Buffer.concat(Array.from({ length: 160 }, (_, i) => createHash("sha256").update(String(i)).digest())),
  ); // incompressible, so the file needs several Range parts
  return zip.toBuffer();
}

describe("short product name and base engraving", () => {
  const labels = (item: any) => unitLabelsFrom({ items: [item] }).get("ORD-1-1");

  it("takes the website's short name and engraving", () => {
    const units = [{ ref: "ORD-1-1", base_engraving: "Coach Sam", personalisation: { "Base Engraving": "Coach" } }];
    expect(labels({ short_name: " Bobblehead ", units })).toEqual({ shortName: "Bobblehead", engraving: "Coach Sam" });
  });

  it("finds the engraving among the personalisation fields until the website sends it", () => {
    const units = [{ ref: "ORD-1-1", personalisation: { Hobby: "Golf", "Base engraving ": "Coach Sam" } }];
    expect(labels({ units })).toEqual({ shortName: null, engraving: "Coach Sam" });
    expect(labels({ personalisation: { "Engraving text": "Sam" }, units: [{ ref: "ORD-1-1" }] })?.engraving).toBe(
      "Sam",
    );
    expect(labels({ units: [{ ref: "ORD-1-1", personalisation: { Hobby: "Golf" } }] })?.engraving).toBeNull();
  });
});

describe("Heartfelt website orders", () => {
  let request: TestAgent<Test>;
  let site: http.Server;
  let jobs: Repository<PrintJob>;
  let sync: HeartfeltSyncService;
  let liveStatus: LiveStatusService;
  let files: FileStorageService;
  let printTimes: PrintTimeService;
  let dispatch: FarmDispatchService;
  const file = make3mf();
  const sha = createHash("sha256").update(file).digest("hex");
  const requests: { path: string; range?: string; auth?: string }[] = [];
  let orders: any[] = [];
  let cancelled: any[] = [];
  /** Orders marked completed on the website; null = a website without status=completed (it answers 400) */
  let completed: any[] | null = [];
  let linkValid = "sig1";
  let events: Repository<HeartfeltStatusEvent>;
  let statusService: HeartfeltStatusService;
  /** Bodies POSTed to /api/print-farm/status */
  const statusPosts: any[] = [];
  let statusFail = false;
  const rejectRefs = new Set<string>();
  const appliedEvents = new Set<string>();
  /** unit ref -> the stage the website replies with (an event it accepts but does not act on) */
  const keepStage = new Map<string, string>();
  let roleService: any;

  const unit = (ref: string, labelSeq: number, stage: string, printFile?: any) => ({
    ref,
    label_seq: labelSeq,
    file_base: `${ref} Thandi M`,
    stage,
    personalisation: { Name: "Amahle" },
    operations_url: ref === "ORD-0040-2" ? "javascript:alert(1)" : `https://shop.test/operations/items/${ref}`,
    ...(printFile ? { print_file: printFile } : {}),
  });
  const printFile = (sig: string, extra: any = {}) => ({
    url: `/api/print-farm/files/f1?exp=9999999999&sig=${sig}`,
    name: "0040 - 1. Amahle.gcode.3mf",
    version: 2,
    approved: true,
    size_bytes: file.length,
    sha256: sha,
    kind: "sliced",
    printer_model: "Snapmaker U1",
    ...extra,
  });
  const order = (version: number, units: any[], extra: any = {}) => ({
    id: "hc_0040",
    number: "0040",
    version,
    status: "paid",
    paid_at: "2026-12-01T09:15:00+02:00",
    ship_by: "2026-12-12",
    customer: { name: "Thandi M", reference: "cust_1" },
    items: [{ line_id: "li_1", sku: "custom-figurine", name: "Custom figurine", colours: [], colour_count: 2, units }],
    updated_at: `2026-12-05T16:4${version}:00+02:00`,
    ...extra,
  });

  beforeAll(async () => {
    site = http.createServer((req, res) => {
      const url = new URL(req.url!, "http://x");
      requests.push({ path: url.pathname, range: req.headers.range, auth: req.headers.authorization });
      const json = (code: number, body: unknown) => {
        res.writeHead(code, { "Content-Type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (url.pathname.startsWith("/api/print-farm/files/")) {
        if (url.searchParams.get("sig") !== linkValid) return json(403, { error: "expired" });
        const range = /bytes=(\d+)-(\d+)/.exec(req.headers.range ?? "");
        if (range) {
          const [s, e] = [Number(range[1]), Number(range[2])];
          res.writeHead(206, { "Content-Range": `bytes ${s}-${e}/${file.length}` });
          return res.end(file.subarray(s, e + 1));
        }
        res.writeHead(200);
        return res.end(file);
      }
      if (req.headers.authorization !== "Bearer test-key") return json(401, { error: "unauthorized" });
      if (url.pathname === "/api/print-farm/previews/ORD-0040-2") {
        res.writeHead(200, { "Content-Type": "image/jpeg" });
        return res.end(Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
      }
      if (url.pathname === "/api/print-farm/orders") {
        const status = url.searchParams.get("status");
        if (status === "completed" && !completed) return json(400, { error: "invalid_payload" });
        const list = status === "cancelled" ? cancelled : status === "completed" ? completed : orders;
        return json(200, { orders: list, at: "2026-12-05T16:50:00+02:00" });
      }
      if (url.pathname === "/api/print-farm/status" && req.method === "POST") {
        let raw = "";
        req.on("data", (c) => (raw += c));
        req.on("end", () => {
          if (req.headers["x-farm-api-version"] !== "1") return json(401, { error: "unauthorized" });
          const body = JSON.parse(raw);
          statusPosts.push(body);
          if (statusFail) return json(503, { error: "unavailable" });
          json(200, {
            results: body.events.map((e: any) => {
              if (rejectRefs.has(e.unit_ref)) return { event_id: e.event_id, ok: false, error: "unknown_unit" };
              const duplicate = appliedEvents.has(e.event_id);
              appliedEvents.add(e.event_id);
              const stage = keepStage.get(e.unit_ref) ?? (e.status === "printed" ? "qa" : "printing");
              return { event_id: e.event_id, ok: true, stage, ...(duplicate ? { duplicate: true } : {}) };
            }),
          });
        });
        return;
      }
      if (url.pathname === "/api/print-farm/checklist") {
        return json(200, { enabled: true, checks: [{ id: "flat", text: "The base is flat", help: "Cut it" }] });
      }
      if (url.pathname === "/api/print-farm/palette") {
        return json(200, [
          { name: "Cream", hex: "#FEE5A5", material: "PLA", brand: "Generic" },
          { name: "Chocolate", hex: "#6F4C2F", material: "PLA", brand: "Generic" },
        ]);
      }
      json(404, { error: "not_found" });
    });
    await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
    process.env.HEARTFELT_BASE_URL = `http://127.0.0.1:${(site.address() as AddressInfo).port}/`;
    process.env.HEARTFELT_API_KEY = "test-key";

    const app = await setupTestApp(true);
    request = app.request;
    jobs = (app.container.resolve(DITokens.typeormService) as TypeormService).getDataSource().getRepository(PrintJob);
    sync = app.container.resolve(DITokens.heartfeltSyncService);
    liveStatus = app.container.resolve(DITokens.liveStatusService);
    dispatch = app.container.resolve(DITokens.farmDispatchService);
    roleService = app.container.resolve(DITokens.roleService);
    statusService = app.container.resolve(DITokens.heartfeltStatusService);
    files = app.container.resolve(DITokens.fileStorageService);
    printTimes = app.container.resolve(DITokens.printTimeService);
    events = (app.container.resolve(DITokens.typeormService) as TypeormService)
      .getDataSource()
      .getRepository(HeartfeltStatusEvent);
    const client = app.container.resolve<HeartfeltClient>(DITokens.heartfeltClient);
    client.rangeThreshold = 2000; // force Range requests for the small test file
    client.rangeChunk = 1500;
  });

  afterAll(async () => {
    delete process.env.HEARTFELT_BASE_URL;
    delete process.env.HEARTFELT_API_KEY;
    await new Promise<void>((r) => site.close(() => r()));
  });

  const api = `${AppConstants.apiRoute}/integrations/heartfelt`;
  const getOrder = async () =>
    (await request.get(`${api}/orders`).expect(200)).body.find((o: any) => o.id === "hc_0040");

  it("pulls orders, downloads approved files in Range parts and reads their colours", async () => {
    orders = [
      order(5, [
        unit("ORD-0040-1", 1, "ready_for_print", printFile("sig1")),
        unit("ORD-0040-2", 2, "awaiting_approval"),
      ]),
    ];
    const result = (await request.post(`${api}/sync`).expect(200)).body;
    expect(result).toMatchObject({ configured: true, received: 1, changed: 1, downloaded: 1, error: null });

    expect(file.length).toBeGreaterThan(3000);
    const ranges = requests.filter((r) => r.path.startsWith("/api/print-farm/files/")).map((r) => r.range);
    expect(ranges.length).toBe(Math.ceil(file.length / 1500));
    expect(ranges[0]).toBe("bytes=0-1499");
    expect(requests.find((r) => r.path === "/api/print-farm/orders")?.auth).toBe("Bearer test-key");

    const o = await getOrder();
    expect(o).toMatchObject({ number: "0040", version: 5, customerName: "Thandi M", progress: { units: 2, ready: 1 } });
    const [u1, u2] = o.units;
    expect(u1).toMatchObject({
      ref: "ORD-0040-1",
      fileState: "ready",
      printerModel: "Snapmaker U1",
      printFile: { version: 2, kind: "sliced" },
    });
    expect(u1.printFile.url).toBeUndefined();
    expect(u1.filaments).toEqual([
      { slot: 1, color: "#FEE5A5", type: "PLA", grams: 3.6, paletteName: "Cream" },
      { slot: 2, color: "#6F4C2F", type: "PLA", grams: 1.2, paletteName: "Chocolate" },
    ]);
    expect(u2).toMatchObject({ ref: "ORD-0040-2", fileState: "none", stage: "awaiting_approval" });

    // A unit with no file and no past prints to average is assumed to take the default figurine time
    expect(u2).toMatchObject({ printSeconds: DEFAULT_FIGURINE_PRINT_SECONDS, printSecondsFrom: "average" });
    expect(u1.printSeconds).toBeGreaterThan(0);

    // A file's own time is corrected once the farm knows how long prints on that model really take
    const metadata = vi.spyOn(files, "loadMetadata").mockResolvedValue({ gcodePrintTimeSeconds: 36_000 });
    const learned = vi.spyOn(printTimes, "learned");
    const [f1] = (await getOrder()).units;
    expect(f1).toMatchObject({ printSeconds: 36_000, printSecondsFrom: "file", printTimeFactor: 1 });
    learned.mockResolvedValue({
      models: [{ model: "Snapmaker U1", factor: 1.2, prints: 9 }],
      figurineSeconds: 40_000,
    });
    const [c1, c2] = (await getOrder()).units;
    expect(c1).toMatchObject({ printSeconds: 43_200, printSecondsFrom: "file", printTimeFactor: 1.2 });
    expect(c2).toMatchObject({ printSeconds: 40_000, printSecondsFrom: "average" });
    metadata.mockRestore();
    learned.mockRestore();

    // The website's operations link is passed on, but only when it is an https link
    expect(u1.operationsUrl).toBe("https://shop.test/operations/items/ORD-0040-1");
    expect(u2.operationsUrl).toBeNull();

    // The downloaded 3MF can be fetched back, named after the website's file; a unit without a file cannot
    const download = await request
      .get(`${api}/units/ORD-0040-1/file`)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => cb(null, Buffer.concat(chunks)));
      })
      .expect(200);
    expect(download.headers["content-disposition"]).toContain("0040 - 1. Amahle.gcode.3mf");
    expect(Buffer.compare(download.body, file)).toBe(0);
    await request.get(`${api}/units/ORD-0040-2/file`).expect(404);

    // The plate picture inside the 3MF, for the Live page's suggestions
    const picture = await request.get(`${api}/units/ORD-0040-1/thumbnail`).expect(200);
    expect(picture.headers["content-type"]).toContain("image/png");
    expect(picture.body.length).toBe(160 * 32);
    const designPreview = await request.get(`${api}/units/ORD-0040-2/thumbnail`).expect(200);
    expect(designPreview.headers["content-type"]).toContain("image/jpeg");
    expect(designPreview.body).toEqual(Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    await request.get(`${api}/units/ORD-0040-99/thumbnail`).expect(404);

    const status = (await request.get(`${api}/status`).expect(200)).body;
    expect(status).toMatchObject({
      configured: true,
      cursor: "2026-12-05T16:50:00+02:00",
      paletteSize: 2,
      lastError: null,
    });
  });

  it("suggests each unit to one printer only, which may be a busy one", async () => {
    const states = ["printing", "offline", "disabled"];
    const live = vi.spyOn(liveStatus, "listLive").mockResolvedValue(
      states.map((state, i) => ({
        printerId: i + 1,
        name: state,
        enabled: state !== "disabled",
        online: state !== "offline",
        state,
        remainingSeconds: 600,
        filaments: [],
        order: null,
      })) as any,
    );
    const farm = vi
      .spyOn(dispatch, "listStatus")
      .mockResolvedValue(states.map((_, i) => ({ printerId: i + 1, printerModel: "Snapmaker U1" })) as any);
    try {
      const next = (await request.get(`${api}/next-prints`).expect(200)).body;
      // Only the printing printer can take it; the others are offline or disabled
      expect(next).toEqual({ "1": [expect.objectContaining({ ref: "ORD-0040-1" })] });
      // When it runs depends on the time of day; that it is worked out does not
      expect(Date.parse(next[1][0].expectedStart)).toBeGreaterThan(Date.now());
      expect(Date.parse(next[1][0].expectedEnd)).toBeGreaterThan(Date.parse(next[1][0].expectedStart));

      // The offline printer was printing it when it dropped off: not offered to another
      const lastSeen = (await liveStatus.listLive()) as any[];
      lastSeen[1].lastPrint = { order: { units: [{ ref: "ORD-0040-1" }] } };
      expect((await request.get(`${api}/next-prints`).expect(200)).body).toEqual({});
    } finally {
      live.mockRestore();
      farm.mockRestore();
    }
  });

  it("records the printer a unit was sent to from the slicer, keeps it off other printers and clears it on start", async () => {
    const printer = await createTestPrinter(request);
    await request.post(`${api}/units/ORD-0040-1/sent-to`).send({ printerId: 999999 }).expect(404);
    await request.post(`${api}/units/ORD-0040-1/sent-to`).send({ printerId: "x" }).expect(400);
    const sent = (await request.post(`${api}/units/ORD-0040-1/sent-to`).send({ printerId: printer.id }).expect(200))
      .body;
    expect(sent).toMatchObject({ ref: "ORD-0040-1", sentToPrinterId: printer.id });
    expect(sent.sentToAt).toBeTruthy();

    const ids = [printer.id, printer.id + 1];
    const live = vi.spyOn(liveStatus, "listLive").mockResolvedValue(
      ids.map((printerId) => ({
        printerId,
        name: `p${printerId}`,
        enabled: true,
        online: true,
        state: "idle",
        remainingSeconds: null,
        filaments: [],
        order: null,
      })) as any,
    );
    const farm = vi
      .spyOn(dispatch, "listStatus")
      .mockResolvedValue(ids.map((printerId) => ({ printerId, printerModel: "Snapmaker U1" })) as any);
    try {
      // The sent unit is spoken for: no printer is offered it, and its printer gets no other suggestion
      expect((await request.get(`${api}/next-prints`).expect(200)).body).toEqual({});
      await request.post(`${api}/units/ORD-0040-1/sent-to`).send({ printerId: null }).expect(200);
      expect(Object.keys((await request.get(`${api}/next-prints`).expect(200)).body)).toHaveLength(1);
    } finally {
      live.mockRestore();
      farm.mockRestore();
    }

    // Starting the print anywhere clears it
    await request.post(`${api}/units/ORD-0040-1/sent-to`).send({ printerId: printer.id }).expect(200);
    await sync.trackPrints([{ printerId: printer.id, state: "printing", fileName: "ORD-0040-1 x.gcode" }]);
    expect((await getOrder()).units.find((u: any) => u.ref === "ORD-0040-1")).toMatchObject({
      printStatus: "printing",
      sentToPrinterId: null,
      sentToAt: null,
    });
    // Put it back as it was for the tests that follow
    await sync.trackPrints([{ printerId: printer.id, state: "cancelled", fileName: "ORD-0040-1 x.gcode" }]);
    await request.post(`${api}/units/ORD-0040-1/print-status`).send({ printStatus: null }).expect(200);
  });

  it("passes the cursor, ignores repeats and older versions, and keeps references on amendment", async () => {
    requests.length = 0;
    orders = [order(4, [unit("ORD-0040-1", 1, "awaiting_design")])];
    expect((await request.post(`${api}/sync`).expect(200)).body.changed).toBe(0);
    expect(requests.find((r) => r.path === "/api/print-farm/orders")).toBeTruthy();

    // Amendment: a new unit on line 1 takes the next unused number, the label order shifts
    orders = [
      order(6, [
        unit("ORD-0040-1", 1, "ready_for_print", printFile("sig1")),
        unit("ORD-0040-4", 2, "awaiting_design"),
        unit("ORD-0040-2", 3, "awaiting_approval"),
      ]),
    ];
    expect((await request.post(`${api}/sync`).expect(200)).body.changed).toBe(1);
    const o = await getOrder();
    expect(o.units.map((u: any) => [u.ref, u.labelSeq])).toEqual([
      ["ORD-0040-1", 1],
      ["ORD-0040-4", 2],
      ["ORD-0040-2", 3],
    ]);
    expect(o.units[0].fileState).toBe("ready");
  });

  it("links a running print to its units by reference or production label and ticks them off", async () => {
    expect(await sync.describeFile("ORD-40-4 Thandi M.gcode")).toMatchObject({
      orderNumber: "0040",
      matchedBy: "ref",
      units: [{ ref: "ORD-0040-4", operationsUrl: "https://shop.test/operations/items/ORD-0040-4", engraving: null }],
    });
    // Production label 2 is now ORD-0040-4 after the amendment
    expect((await sync.describeFile("0040 - 2. Amahle.gcode.3mf"))?.units.map((u) => u.ref)).toEqual(["ORD-0040-4"]);
    expect(await sync.describeFile("0040 - Amahle.gcode")).toMatchObject({ matchedBy: "order", units: [] });
    expect(await sync.describeFile("Benchy.gcode")).toBeNull();

    expect(
      await sync.trackPrints([{ printerId: 7, state: "printing", fileName: "ORD-0040-1 ORD-0040-4 x.gcode" }]),
    ).toEqual(["ORD-0040-1", "ORD-0040-4"]);
    expect(
      await sync.trackPrints([{ printerId: 7, state: "printing", fileName: "ORD-0040-1 ORD-0040-4 x.gcode" }]),
    ).toEqual([]);
    await sync.trackPrints([{ printerId: 7, state: "complete", fileName: "ORD-0040-1 ORD-0040-4 x.gcode" }]);
    const o = await getOrder();
    expect(o.units.find((u: any) => u.ref === "ORD-0040-1")).toMatchObject({ printStatus: "printed", printerId: 7 });
    expect(o.progress.printed).toBe(2);
  });

  it("queues a unit into the farm pool and cancels the waiting job when the order is cancelled", async () => {
    const queued = (await request.post(`${api}/units/ORD-0040-1/queue`).expect(200)).body;
    expect(queued.jobStatus).toBe("QUEUED");
    const job = await jobs.findOneByOrFail({ id: queued.jobId });
    // Named after the unit reference (a hash suffix is added when an older test run left a different file)
    expect(job.fileName).toMatch(/^ORD-0040-1 Thandi M( [0-9a-f]{6})? v2.gcode.3mf$/);
    await request.post(`${api}/units/ORD-0040-1/queue`).expect(400);

    cancelled = [{ ...order(7, [unit("ORD-0040-1", 1, "ready_for_print", printFile("sig1"))]), status: "cancelled" }];
    await request.post(`${api}/sync`).expect(200);
    expect((await jobs.findOneByOrFail({ id: queued.jobId })).status).toBe("CANCELLED");
    const o = await getOrder();
    expect(o.status).toBe("cancelled");
    expect(
      o.units
        .filter((u: any) => u.removed)
        .map((u: any) => u.ref)
        .sort(),
    ).toEqual(["ORD-0040-2", "ORD-0040-4"]);
  });

  it("fetches a fresh signed link when the stored one has expired", async () => {
    cancelled = [];
    orders = [
      {
        ...order(8, [unit("ORD-0041-1", 1, "ready_for_print", printFile("old", { version: 1 }))]),
        id: "hc_0041",
        number: "0041",
      },
    ];
    linkValid = "new";
    const first = (await request.post(`${api}/sync`).expect(200)).body;
    expect(first.downloaded).toBe(0); // old link refused, refresh still returned the old link
    const failing = { ref: "ORD-0041-1", version: 1, error: expect.stringContaining("HTTP 403") };
    expect(await sync.missingFiles()).toEqual([failing]);
    orders = [
      {
        ...order(8, [unit("ORD-0041-1", 1, "ready_for_print", printFile("new", { version: 1 }))]),
        id: "hc_0041",
        number: "0041",
      },
    ];
    await request.post(`${api}/units/ORD-0041-1/download`).expect(200);
    expect(await sync.missingFiles()).toEqual([]);
    const o = (await request.get(`${api}/orders`).expect(200)).body.find((x: any) => x.id === "hc_0041");
    expect(o.units[0]).toMatchObject({ fileState: "ready", fileError: null });
  });

  it("drops a print-fix unit once its order is marked completed on the website", async () => {
    const fixOrder = (version: number, extra: any = {}) => ({
      ...order(version, [unit("ORD-0042-1", 1, "print_fix", printFile("sig1"))]),
      id: "hc_0042",
      number: "0042",
      ...extra,
    });
    orders = [fixOrder(1)];
    completed = null; // an older website: the poll carries on without completed orders
    expect((await request.post(`${api}/sync`).expect(200)).body.error).toBeNull();
    const open = async () => (await request.get(`${api}/orders?open=true`).expect(200)).body.map((o: any) => o.id);
    expect(await open()).toContain("hc_0042");

    // Marked completed: it leaves status=paid and shows up under status=completed instead
    orders = [];
    completed = [fixOrder(2, { status: "completed" })];
    await request.post(`${api}/sync`).expect(200);
    const o = (await request.get(`${api}/orders`).expect(200)).body.find((x: any) => x.id === "hc_0042");
    expect(o.status).toBe("completed");
    expect(await open()).not.toContain("hc_0042");
    completed = [];
  });

  it("refuses to queue an unsliced project file", async () => {
    orders = [
      {
        ...order(9, [
          unit(
            "ORD-0042-1",
            1,
            "ready_for_print",
            printFile("new", { version: 1, kind: "project", printer_model: null, name: "0042 - 1. A.3mf" }),
          ),
        ]),
        id: "hc_0042",
        number: "0042",
      },
    ];
    await request.post(`${api}/sync`).expect(200);
    const res = await request.post(`${api}/units/ORD-0042-1/queue`).expect(400);
    expect(JSON.stringify(res.body)).toContain("unsliced project");
  });

  it("sends print status events to the website in order, once each", async () => {
    await statusService.flush(); // events from the earlier tests
    expect(await events.countBy({ state: "pending" })).toBe(0);
    statusPosts.length = 0;

    await sync.trackPrints([
      {
        printerId: 7,
        printerName: "Kitchen Counter",
        state: "printing",
        fileName: "ORD-0042-1 A v3.gcode.3mf",
        elapsedSeconds: 600,
      },
    ]);
    await sync.trackPrints([
      { printerId: 7, printerName: "Kitchen Counter", state: "printing", fileName: "ORD-0042-1 A v3.gcode.3mf" },
    ]);
    await sync.trackPrints([
      { printerId: 7, printerName: "Kitchen Counter", state: "complete", fileName: "ORD-0042-1 A v3.gcode.3mf" },
    ]);
    expect(await statusService.flush()).toMatchObject({ sent: 2, rejected: 0, failed: false });

    expect(statusPosts).toHaveLength(1);
    const [started, done] = statusPosts[0].events;
    expect(started).toMatchObject({
      unit_ref: "ORD-0042-1",
      order_id: "hc_0042",
      status: "printing",
      file_version: 3,
      printer: "Kitchen Counter",
      file_name: "ORD-0042-1 A v3.gcode.3mf",
    });
    expect(started.at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/);
    // Dated from when the print started, not when it was seen
    expect(Math.abs(Date.parse(started.at) - (Date.now() - 600_000))).toBeLessThan(5_000);
    expect(done).toMatchObject({ status: "printed", file_version: 3 });
    expect(started.event_id).not.toBe(done.event_id);

    const o = (await request.get(`${api}/orders`).expect(200)).body.find((x: any) => x.id === "hc_0042");
    expect(o.units[0].websiteStatus).toMatchObject({ status: "printed", state: "sent", stage: "qa", error: null });
    expect(await statusService.flush()).toMatchObject({ sent: 0 });
    expect(statusPosts).toHaveLength(1);
  });

  it("frees a unit whose print was cancelled or lost, and leaves one printing elsewhere alone", async () => {
    const file = "ORD-0042-1 A v3.gcode.3mf";
    const status = async () =>
      (await request.get(`${api}/orders`).expect(200)).body.find((x: any) => x.id === "hc_0042").units[0].printStatus;
    const print = (printerId = 7) => sync.trackPrints([{ printerId, state: "printing", fileName: file }]);

    // The printer still knows the file it stopped
    await print();
    await sync.trackPrints([{ printerId: 7, state: "cancelled", fileName: null, endedFileName: file }]);
    expect(await status()).toBe("failed");

    // It cleared the file as well
    await print();
    await sync.trackPrints([{ printerId: 7, state: "cancelled", fileName: null }]);
    expect(await status()).toBe("failed");

    const other = await createTestPrinter(request);
    // Reprinted on another printer: the first one still showing its old job changes nothing
    await print(other.id);
    await sync.trackPrints([
      { printerId: 7, state: "cancelled", fileName: null, endedFileName: file },
      { printerId: 7, state: "complete", fileName: file },
    ]);
    expect(await status()).toBe("printing");

    // Idle: only once its job has been over for a while (a print can come back after a power cut)
    const job = await jobs.save(
      jobs.create({
        fileName: file,
        printerId: other.id,
        status: "CANCELLED",
        startedAt: new Date(),
        endedAt: new Date(),
      }),
    );
    await sync.trackPrints([{ printerId: other.id, state: "idle", fileName: null }]);
    expect(await status()).toBe("printing");
    await jobs.update(job.id, { endedAt: new Date(Date.now() - 20 * 60_000) });
    await sync.trackPrints([{ printerId: other.id, state: "idle", fileName: null }]);
    expect(await status()).toBe("failed");

    // Marked failed by hand while the printer still shows it finished: stays failed
    await print();
    await sync.trackPrints([{ printerId: 7, state: "complete", fileName: file }]);
    await request.post(`${api}/units/ORD-0042-1/print-status`).send({ printStatus: "failed" }).expect(200);
    await sync.trackPrints([{ printerId: 7, state: "complete", fileName: file }]);
    expect(await status()).toBe("failed");

    await jobs.delete(job.id);
    await statusService.flush();
  });

  it("retries a failed request later with the same event ids", async () => {
    statusPosts.length = 0;
    statusFail = true;
    expect(await statusService.stuck()).toBeNull();
    // A reprint matched by its production label only: no file version
    await sync.trackPrints([
      { printerId: 8, printerName: "Side Counter", state: "printing", fileName: "0042 - 1. A.gcode" },
    ]);
    expect(await statusService.flush()).toMatchObject({ sent: 0, failed: true });
    const pending = await events.findOneByOrFail({ state: "pending" });
    expect(pending).toMatchObject({ status: "printing", fileVersion: null, printer: "Side Counter", attempts: 1 });
    expect(new Date(pending.nextAttemptAt!).getTime()).toBeGreaterThan(Date.now());

    expect(await statusService.stuck()).toMatchObject({ waiting: 1, since: pending.seq, error: pending.lastError });

    await statusService.flush(); // still backing off: no request
    expect(statusPosts).toHaveLength(1);

    statusFail = false;
    await events.update(pending.id, { nextAttemptAt: new Date(Date.now() - 1000) });
    expect(await statusService.flush()).toMatchObject({ sent: 1 });
    expect(await statusService.stuck()).toBeNull();
    expect(statusPosts.map((b) => b.events[0].event_id)).toEqual([pending.id, pending.id]);
    expect(statusPosts[0].events[0].file_version).toBeNull();
  });

  it("never retries an event the website rejects, and pulls again for an unknown unit", async () => {
    statusPosts.length = 0;
    rejectRefs.add("ORD-0042-1");
    await request.post(`${api}/units/ORD-0042-1/print-status`).send({ printStatus: "failed" }).expect(200);
    expect(await statusService.flush()).toMatchObject({ sent: 0, rejected: 1, unknownUnit: true });
    expect(await statusService.flush()).toMatchObject({ rejected: 0 });
    expect(statusPosts).toHaveLength(1);
    expect(statusPosts[0].events[0]).toMatchObject({ status: "failed", printer: null });

    const status = (await request.get(`${api}/status`).expect(200)).body;
    expect(status.statusSync).toMatchObject({ enabled: true, pending: 0, rejected: 1 });
    const o = (await request.get(`${api}/orders`).expect(200)).body.find((x: any) => x.id === "hc_0042");
    expect(o.units[0].websiteStatus).toMatchObject({ status: "failed", state: "rejected", error: "unknown_unit" });
    rejectRefs.clear();
  });

  it("queues nothing while HEARTFELT_SEND_STATUS=false", async () => {
    process.env.HEARTFELT_SEND_STATUS = "false";
    const before = await events.count();
    await request.post(`${api}/units/ORD-0042-1/print-status`).send({ printStatus: "printed" }).expect(200);
    expect(await events.count()).toBe(before);
    delete process.env.HEARTFELT_SEND_STATUS;
    expect(isoWithOffset(new Date(0))).toMatch(/^19(69|70)-/);
  });

  it("sends print progress after the printing event, throttled, and never retries it", async () => {
    await statusService.flush();
    statusPosts.length = 0;
    let clock = Date.now();
    statusService.now = () => clock;
    const fileName = "FIGURINE ORD-0042-1 A v3.gcode.3mf";
    const tick = async (
      progress: number,
      printerState: "printing" | "paused" | "error" = "printing",
      stateMessage: string | null = null,
      remainingSeconds: number | null = 3600,
    ) => {
      await new Promise((r) => setTimeout(r, 2)); // a newer read than the last
      await sync.trackPrints([
        {
          printerId: 9,
          printerName: "Kitchen Counter",
          state: printerState === "printing" ? "printing" : "paused",
          fileName,
          progress,
          remainingSeconds,
          printerState,
          stateMessage,
        },
      ]);
      return statusService.flush();
    };
    const sent = () => statusPosts.flatMap((b) => b.events);

    try {
      // The printing event goes first, then the first progress straight away
      expect(await tick(10.4)).toMatchObject({ sent: 1, progressSent: 1 });
      expect(statusPosts.map((b) => b.events.map((e: any) => e.status))).toEqual([["printing"], ["progress"]]);
      const first = sent()[1];
      expect(first).toMatchObject({
        unit_ref: "ORD-0042-1",
        order_id: "hc_0042",
        status: "progress",
        progress: 10,
        printer_state: "printing",
        file_version: 3,
        printer: "Kitchen Counter",
        file_name: fileName,
      });
      expect(first).not.toHaveProperty("state_message");
      // The expected finish: when it was read plus the time left, to the minute, with offset
      expect(first.eta).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00[+-]\d{2}:\d{2}$/);
      expect(Math.abs(Date.parse(first.eta) - Date.parse(first.at) - 3600_000)).toBeLessThanOrEqual(60_000);
      expect(first.at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/);
      expect(Date.parse(first.at)).toBeGreaterThanOrEqual(Date.parse(sent()[0].at));

      // Under 5 points: nothing; 5 points but within a minute: nothing; after a minute: sent
      expect(await tick(12)).toMatchObject({ progressSent: 0 });
      clock += 30_000;
      expect(await tick(16)).toMatchObject({ progressSent: 0 });
      clock += 31_000;
      expect(await tick(16)).toMatchObject({ progressSent: 1 });
      expect(sent().at(-1)).toMatchObject({ progress: 16, printer_state: "printing" });

      // The expected finish moving 10 minutes is due on its own, after the minimum interval
      clock += 61_000;
      expect(await tick(16, "printing", null, 3600 + 300)).toMatchObject({ progressSent: 0 });
      expect(await tick(16, "printing", null, 3600 + 900)).toMatchObject({ progressSent: 1 });

      // A change of state goes straight away, with the printer's message
      expect(await tick(16, "paused", "Filament runout")).toMatchObject({ progressSent: 1 });
      expect(sent().at(-1)).toMatchObject({ progress: 16, printer_state: "paused", state_message: "Filament runout" });
      // A paused printer keeps the last expected finish it gave while printing
      const lastEta = sent().at(-2).eta;
      expect(lastEta).toBeTruthy();
      expect(sent().at(-1).eta).toBe(lastEta);
      expect(await tick(16, "paused", "Filament runout")).toMatchObject({ progressSent: 0 });
      // Unchanged for 5 minutes: sent again
      clock += 5 * 60_000;
      expect(await tick(16, "paused", "Filament runout")).toMatchObject({ progressSent: 1 });

      // A failed send is not queued: the next tick sends the current value with a new event_id
      statusFail = true;
      const posts = statusPosts.length;
      expect(await tick(17, "error", "Error 0300 800A")).toMatchObject({ progressSent: 0, failed: false });
      expect(await events.countBy({ state: "pending" })).toBe(0);
      const failedId = sent().at(-1).event_id;
      statusFail = false;
      expect(await tick(18)).toMatchObject({ progressSent: 1 });
      expect(statusPosts).toHaveLength(posts + 2);
      expect(sent().at(-1)).toMatchObject({ progress: 18, printer_state: "printing" });
      expect(sent().at(-1)).not.toHaveProperty("state_message");
      expect(sent().at(-1).event_id).not.toBe(failedId);
      const ids = sent()
        .filter((e) => e.status === "progress")
        .map((e) => e.event_id);
      expect(new Set(ids).size).toBe(ids.length);

      // printed ends it: no progress after it
      await sync.trackPrints([{ printerId: 9, printerName: "Kitchen Counter", state: "complete", fileName }]);
      expect(await statusService.flush()).toMatchObject({ sent: 1, progressSent: 0 });
      expect(sent().at(-1)).toMatchObject({ status: "printed" });
      clock += 10 * 60_000;
      expect(await statusService.flush()).toMatchObject({ sent: 0, progressSent: 0 });
    } finally {
      statusService.now = () => Date.now();
    }
  });

  it("validates unit references", async () => {
    await request.post(`${api}/units/nope/queue`).expect(400);
    await request.post(`${api}/units/ORD-9999-1/queue`).expect(404);
  });

  describe("print fixes and early prints", () => {
    const order43 = (version: number, units: any[]) => ({ ...order(version, units), id: "hc_0043", number: "0043" });
    const get43 = async () =>
      (await request.get(`${api}/orders`).expect(200)).body.find((o: any) => o.id === "hc_0043");
    const unit43 = async (ref: string) => (await get43()).units.find((u: any) => u.ref === ref);
    const asRole = (role: string) => {
      roleService.appDefaultRole = role;
      roleService.appDefaultRoleNoLogin = role;
    };
    afterEach(() => asRole("ADMIN"));

    it("drops a unit sent back for a print fix from the queue and never offers its old file", async () => {
      linkValid = "new";
      orders = [order43(1, [unit("ORD-0043-1", 1, "ready_for_print", printFile("new", { version: 1 }))])];
      await request.post(`${api}/sync`).expect(200);
      expect(await unit43("ORD-0043-1")).toMatchObject({ fileState: "ready", fileVersion: 1 });
      const queued = (await request.post(`${api}/units/ORD-0043-1/queue`).expect(200)).body;

      // Production sends it back; the payload still carries the old file, approved
      orders = [order43(2, [unit("ORD-0043-1", 1, "print_fix", printFile("new", { version: 1 }))])];
      await request.post(`${api}/sync`).expect(200);
      const job = await jobs.findOneByOrFail({ id: queued.jobId });
      expect(job).toMatchObject({ status: "CANCELLED", statusReason: expect.stringContaining("print fix") });
      expect(await unit43("ORD-0043-1")).toMatchObject({ stage: "print_fix", fileState: "print_fix" });
      await request.get(`${api}/units/ORD-0043-1/file`).expect(404);
      expect(JSON.stringify((await request.post(`${api}/units/ORD-0043-1/queue`).expect(400)).body)).toContain(
        "print fix",
      );
      await request.post(`${api}/units/ORD-0043-1/download`).expect(400);
      await request.post(`${api}/units/ORD-0043-1/print-early`).expect(400);

      // A printer still running it: alert, but the farm still reports the print (the website decides)
      const name = "ORD-0043-1 Thandi M.gcode.3mf";
      await sync.trackPrints([{ printerId: 9, printerName: "Shelf", state: "printing", fileName: name }]);
      const live = await sync.describeFile(name, "printing");
      expect(live?.units[0].warnings.map((w) => w.code)).toContain("print_fix_while_printing");
      expect(live?.units[0].printingVersion).toBe(1);
      const sent = await events.findOneByOrFail({ unitRef: "ORD-0043-1", status: "printing" });
      expect(sent.fileVersion).toBe(1);

      // Fixed: back at Ready to Print with v2. The old copy is dropped and v2 downloaded
      orders = [order43(3, [unit("ORD-0043-1", 1, "ready_for_print", printFile("new", { version: 2 }))])];
      const poll = (await request.post(`${api}/sync`).expect(200)).body;
      expect(poll.downloaded).toBe(1);
      expect(await unit43("ORD-0043-1")).toMatchObject({ fileState: "ready", fileVersion: 2 });
      const queuedJob = await jobs.findOneByOrFail({
        id: (await request.post(`${api}/units/ORD-0043-1/queue`).expect(200)).body.jobId,
      });
      expect(queuedJob.fileName).toMatch(/ v2\.gcode\.3mf$/);
      // The printer is still on v1
      const stale = await sync.describeFile(name, "printing");
      expect(stale?.units[0].warnings.map((w) => w.code)).toContain("old_file_version");
      await sync.trackPrints([{ printerId: 9, printerName: "Shelf", state: "cancelled", fileName: name }]);
    });

    it("prints a unit again once it is back from a print fix, even though the broken file was printed", async () => {
      const order45 = (version: number, units: any[]) => ({ ...order(version, units), id: "hc_0045", number: "0045" });
      const unit45 = async () =>
        (await request.get(`${api}/orders`).expect(200)).body
          .find((o: any) => o.id === "hc_0045")
          .units.find((u: any) => u.ref === "ORD-0045-1");
      linkValid = "new";
      orders = [order45(1, [unit("ORD-0045-1", 1, "ready_for_print", printFile("new", { version: 1 }))])];
      await request.post(`${api}/sync`).expect(200);

      // The broken v1 prints, then production sends it back for a fix
      const name = "ORD-0045-1 Thandi M.gcode.3mf";
      await sync.trackPrints([{ printerId: 12, state: "printing", fileName: name }]);
      await sync.trackPrints([{ printerId: 12, state: "complete", fileName: name }]);
      expect(await unit45()).toMatchObject({ printStatus: "printed" });
      orders = [order45(2, [unit("ORD-0045-1", 1, "print_fix", printFile("new", { version: 1 }))])];
      await request.post(`${api}/sync`).expect(200);
      expect(await unit45()).toMatchObject({ stage: "print_fix", printStatus: "printed" });

      // Fixed: back at Ready to Print, so it is no longer counted as printed
      orders = [order45(3, [unit("ORD-0045-1", 1, "ready_for_print", printFile("new", { version: 2 }))])];
      await request.post(`${api}/sync`).expect(200);
      expect(await unit45()).toMatchObject({ stage: "ready_for_print", printStatus: null, printedAt: null });

      // The printer still showing the finished broken print does not mark it printed again
      const printedEvents = await events.countBy({ unitRef: "ORD-0045-1", status: "printed" });
      expect(await sync.trackPrints([{ printerId: 12, state: "complete", fileName: name }])).toEqual([]);
      expect(await unit45()).toMatchObject({ printStatus: null });
      expect(await events.countBy({ unitRef: "ORD-0045-1", status: "printed" })).toBe(printedEvents);

      // The real reprint of the fixed file is tracked as usual
      const fixed = "ORD-0045-1 Thandi M v2.gcode.3mf";
      await sync.trackPrints([{ printerId: 12, state: "printing", fileName: fixed }]);
      await sync.trackPrints([{ printerId: 12, state: "complete", fileName: fixed }]);
      expect(await unit45()).toMatchObject({ printStatus: "printed" });
    });

    it("lets only admins print a unit early, and records who did it", async () => {
      orders = [
        order43(4, [
          unit("ORD-0043-1", 1, "ready_for_print", printFile("new", { version: 2 })),
          unit("ORD-0043-2", 2, "awaiting_print_approval", printFile("new", { version: 1, approved: false })),
          unit("ORD-0043-3", 3, "design_approved", printFile("new", { version: 1 })),
          unit("ORD-0043-4", 4, "awaiting_design"),
        ]),
      ];
      await request.post(`${api}/sync`).expect(200);
      // Not downloaded automatically before Ready to Print
      expect((await unit43("ORD-0043-2")).fileState).toBe("not_approved");

      // An operator can neither queue it nor print it early
      asRole("OPERATOR");
      expect(JSON.stringify((await request.post(`${api}/units/ORD-0043-2/queue`).expect(400)).body)).toContain(
        "an admin can print it early",
      );
      await request.post(`${api}/units/ORD-0043-2/print-early`).expect(403);
      asRole("ADMIN");

      const early = (await request.post(`${api}/units/ORD-0043-2/print-early`).expect(200)).body;
      expect(early).toMatchObject({
        jobStatus: "QUEUED",
        fileState: "ready",
        earlyPrint: { stage: "awaiting_print_approval", fileVersion: 1, approved: false },
      });
      const job = await jobs.findOneByOrFail({ id: early.jobId });
      expect(job.statusReason).toMatch(
        /^Early print by .+: ORD-0043-2 at Awaiting Final Approval, file v1 \(not approved/,
      );
      await request.post(`${api}/units/ORD-0043-2/print-early`).expect(400); // already queued

      // Never early: a ready unit (queue it), one without a file, or before design approval
      await request.post(`${api}/units/ORD-0043-1/print-early`).expect(400);
      await request.post(`${api}/units/ORD-0043-4/print-early`).expect(400);

      // Started on a printer: the early print is noted; an auto-matched print before Ready to Print is flagged
      await sync.trackPrints([
        { printerId: 10, state: "printing", fileName: "ORD-0043-2 Thandi M.gcode.3mf" },
        { printerId: 11, state: "printing", fileName: "ORD-0043-3 Thandi M.gcode.3mf" },
      ]);
      expect((await unit43("ORD-0043-2")).warnings).toEqual([
        expect.objectContaining({ level: "info", code: "early_print" }),
      ]);
      expect((await unit43("ORD-0043-3")).warnings).toEqual([
        expect.objectContaining({
          code: "printed_early",
          message: "Printed before Ready to Print (stage: Mesh + Texture Approved)",
        }),
      ]);
    });

    it("warns when the website accepts a status event but keeps the stage", async () => {
      await statusService.flush();
      keepStage.set("ORD-0043-3", "design_approved");
      await sync.trackPrints([{ printerId: 11, state: "complete", fileName: "ORD-0043-3 Thandi M.gcode.3mf" }]);
      expect(await statusService.flush()).toMatchObject({ sent: 1, stageMismatch: 1 });
      const u = await unit43("ORD-0043-3");
      expect(u.websiteStatus).toMatchObject({ status: "printed", state: "sent", stage: "design_approved" });
      expect(u.warnings.map((w: any) => w.message)).toContain(
        "The website kept this unit at Mesh + Texture Approved after the printed event",
      );
      keepStage.clear();
    });

    it("downloads a Ready to Print unit even when print_file.approved is false", async () => {
      orders = [
        {
          ...order(1, [unit("ORD-0046-1", 1, "ready_for_print", printFile("new", { version: 1, approved: false }))]),
          id: "hc_0046",
          number: "0046",
        },
      ];
      await request.post(`${api}/sync`).expect(200);

      const o = (await request.get(`${api}/orders`).expect(200)).body.find((x: any) => x.id === "hc_0046");
      const u = o.units.find((x: any) => x.ref === "ORD-0046-1");
      expect(u.fileState).toBe("ready");
      await request.get(`${api}/units/ORD-0046-1/file`).expect(200);
      await request.post(`${api}/units/ORD-0046-1/queue`).expect(200);
    });

    describe("Preparing Print File (print_prep)", () => {
      const order47 = (version: number, units: any[]) => ({ ...order(version, units), id: "hc_0047", number: "0047" });
      const get47 = async () =>
        (await request.get(`${api}/orders`).expect(200)).body.find((o: any) => o.id === "hc_0047");
      const unit47 = async (ref: string) => (await get47()).units.find((u: any) => u.ref === ref);
      const draft = (version = 1) => printFile("new", { version, approved: false });

      it("labels print_prep and counts it as not printed", () => {
        expect(stageLabel("print_prep")).toBe("Preparing Print File");
        expect(PRINTED_STAGES).not.toContain("print_prep");
        expect(stageIndex("design_approved")).toBeLessThan(stageIndex("print_prep"));
        expect(stageIndex("print_prep")).toBeLessThan(stageIndex("awaiting_print_approval"));
        // A stage the farm does not know sits with the pre-print stages, never below them
        expect(stageIndex("some_future_stage")).toBe(stageIndex("design_approved"));
      });

      it("takes design_approved → print_prep as progress, and awaiting_print_approval → print_prep as a move back", async () => {
        await statusService.flush();
        linkValid = "new";
        orders = [
          order47(1, [
            unit("ORD-0047-1", 1, "design_approved", draft()),
            unit("ORD-0047-2", 2, "awaiting_print_approval", draft()),
            unit("ORD-0047-3", 3, "ready_for_print", printFile("new", { version: 1 })),
          ]),
        ];
        await request.post(`${api}/sync`).expect(200);
        const early1 = (await request.post(`${api}/units/ORD-0047-1/print-early`).expect(200)).body;
        const early2 = (await request.post(`${api}/units/ORD-0047-2/print-early`).expect(200)).body;
        const queued3 = (await request.post(`${api}/units/ORD-0047-3/queue`).expect(200)).body;

        // The artist starts the print file; the customer asks for changes to the final file; the website moves
        // a unit on to a stage this build does not know
        orders = [
          order47(2, [
            unit("ORD-0047-1", 1, "print_prep", draft()),
            unit("ORD-0047-2", 2, "print_prep", draft()),
            unit("ORD-0047-3", 3, "some_future_stage", printFile("new", { version: 1 })),
          ]),
        ];
        await request.post(`${api}/sync`).expect(200);

        expect(await jobs.findOneByOrFail({ id: early1.jobId })).toMatchObject({ status: "QUEUED" });
        const u1 = await unit47("ORD-0047-1");
        expect(u1).toMatchObject({ stage: "print_prep", jobStatus: "QUEUED" });
        // The made-up file says no print time
        expect(u1.warnings).toMatchObject([{ code: "file_check", message: expect.stringContaining("no print time") }]);

        expect(await jobs.findOneByOrFail({ id: early2.jobId })).toMatchObject({
          status: "CANCELLED",
          statusReason: "ORD-0047-2 moved back to Preparing Print File on the website",
        });

        // Unknown stage: not a move backwards, so its job stays
        expect(await jobs.findOneByOrFail({ id: queued3.jobId })).toMatchObject({ status: "QUEUED" });
        await request.post(`${api}/units/ORD-0047-3/print-early`).expect(400);

        // Not printed yet
        expect((await get47()).progress).toMatchObject({ units: 3, printed: 0 });
      }, 20_000);

      it("lets a manager print a print_prep unit early, and the website accepts the printing event", async () => {
        await statusService.flush();
        orders = [order47(3, [unit("ORD-0047-4", 4, "print_prep", draft(2))])];
        await request.post(`${api}/sync`).expect(200);
        const roles = roleService;
        roles.appDefaultRole = "OPERATOR";
        roles.appDefaultRoleNoLogin = "OPERATOR";
        expect(JSON.stringify((await request.post(`${api}/units/ORD-0047-4/queue`).expect(400)).body)).toContain(
          "an admin can print it early",
        );
        await request.post(`${api}/units/ORD-0047-4/print-early`).expect(403);
        roles.appDefaultRole = "ADMIN";
        roles.appDefaultRoleNoLogin = "ADMIN";

        const early = (await request.post(`${api}/units/ORD-0047-4/print-early`).expect(200)).body;
        expect(early).toMatchObject({
          jobStatus: "QUEUED",
          earlyPrint: { stage: "print_prep", fileVersion: 2, approved: false },
        });
        const job = await jobs.findOneByOrFail({ id: early.jobId });
        expect(job.statusReason).toMatch(/^Early print by .+: ORD-0047-4 at Preparing Print File, file v2/);

        await sync.trackPrints([{ printerId: 14, state: "printing", fileName: job.fileName }]);
        expect(await statusService.flush()).toMatchObject({ sent: 1 });
        const u = await unit47("ORD-0047-4");
        expect(u.websiteStatus).toMatchObject({ status: "printing", state: "sent", stage: "printing" });
        expect(u.warnings).toEqual([expect.objectContaining({ level: "info", code: "early_print" })]);
        await sync.trackPrints([{ printerId: 14, state: "cancelled", fileName: job.fileName }]);
      });
    });
  });

  describe("printing base", () => {
    const order44 = (version: number, units: any[]) => ({ ...order(version, units), id: "hc_0044", number: "0044" });
    const get44 = async () =>
      (await request.get(`${api}/orders`).expect(200)).body.find((o: any) => o.id === "hc_0044");
    const unit44 = async (ref: string) => (await get44()).units.find((u: any) => u.ref === ref);
    const poll = async (version: number, stages: string[]) => {
      orders = [
        order44(
          version,
          stages.map((stage, i) =>
            unit(`ORD-0044-${i + 1}`, i + 1, stage, i === 0 ? printFile("new", { version: 1 }) : undefined),
          ),
        ),
      ];
      await request.post(`${api}/sync`).expect(200);
    };
    const fileName = (seq: number) => `ORD-0044-${seq} Thandi M.gcode.3mf`;
    const track = (state: string, seqs: number[]) =>
      sync.trackPrints(seqs.map((seq) => ({ printerId: 20 + seq, state, fileName: fileName(seq) })));
    const messages = async (ref: string) => (await unit44(ref)).warnings.map((w: any) => w.message);
    afterEach(() => keepStage.clear());

    it("takes printing → printing_base as progress: printed, no cancelled job, no warning", async () => {
      linkValid = "new";
      await poll(1, ["ready_for_print"]);
      const queued = (await request.post(`${api}/units/ORD-0044-1/queue`).expect(200)).body;
      await poll(2, ["printing"]);
      await poll(3, ["printing_base"]);

      expect((await jobs.findOneByOrFail({ id: queued.jobId })).status).toBe("QUEUED");
      expect(await unit44("ORD-0044-1")).toMatchObject({ stage: "printing_base", printStatus: null, warnings: [] });
      expect((await get44()).progress).toMatchObject({ units: 1, printed: 1 });

      // Printed already: never an early print, and not Ready to Print
      const early = await request.post(`${api}/units/ORD-0044-1/print-early`).expect(400);
      expect(JSON.stringify(early.body)).toContain("is at Printing Base; use a reprint, not an early print");
      const again = await request.post(`${api}/units/ORD-0044-1/queue`).expect(400);
      expect(JSON.stringify(again.body)).toContain("is at Printing Base; only Ready to Print");
    });

    it("accepts printing_base or qa after a print, and still flags a unit left at printing", async () => {
      await statusService.flush(); // events from the earlier tests
      const ready = ["printing_base", "ready_for_print", "ready_for_print", "ready_for_print"];
      await poll(4, ready);

      await track("printing", [2, 3, 4]);
      // A print of a unit the website already has at printing_base is left there
      keepStage.set("ORD-0044-2", "printing_base");
      expect(await statusService.flush()).toMatchObject({ sent: 3, stageMismatch: 0 });
      expect(await messages("ORD-0044-2")).toEqual([]);

      keepStage.set("ORD-0044-3", "qa");
      keepStage.set("ORD-0044-4", "printing");
      await track("complete", [2, 3, 4]);
      expect(await statusService.flush()).toMatchObject({ sent: 3, stageMismatch: 1 });
      expect(await messages("ORD-0044-2")).toEqual([]);
      expect(await messages("ORD-0044-3")).toEqual([]);
      expect(await messages("ORD-0044-4")).toEqual([
        "The website kept this unit at Printing Figurine after the printed event",
      ]);

      // Later polls: flagged while the website still shows the unit printing, not once it has moved on
      await events.update({ orderId: "hc_0044" }, { sentAt: new Date(Date.now() - 10 * 60_000) });
      await poll(5, ["printing_base", "printing", "qa", "printing"]);
      expect(await messages("ORD-0044-2")).toEqual([
        "The website still shows this unit at Printing Figurine after the printed event",
      ]);
      await poll(6, ["printing_base", "printing_base", "qa", "printing"]);
      expect(await messages("ORD-0044-2")).toEqual([]);
      expect(await messages("ORD-0044-3")).toEqual([]);
    });

    it("drops the printed-before-Ready-to-Print warning once the figurine is at printing_base", async () => {
      const stages = ["printing_base", "printing_base", "qa", "qa", "design_approved"];
      await poll(7, stages);
      await track("printing", [5]);
      expect((await unit44("ORD-0044-5")).warnings.map((w: any) => w.code)).toEqual(["printed_early"]);
      await poll(8, [...stages.slice(0, 4), "printing_base"]);
      expect((await unit44("ORD-0044-5")).warnings).toEqual([]);
    });

    it("reports nothing for a base print, whether it finishes or fails", async () => {
      const before = await events.count();
      const unitBefore = await unit44("ORD-0044-1");
      const base = "BASE ORD-0044-1.gcode.3mf";
      for (const state of ["printing", "complete", "printing", "error"]) {
        expect(await sync.trackPrints([{ printerId: 30, state, fileName: base }])).toEqual([]);
      }
      expect(await events.count()).toBe(before);
      // Only the base itself changed
      const { base: after, ...rest } = await unit44("ORD-0044-1");
      const { base: baseBefore, ...restBefore } = unitBefore;
      expect(rest).toEqual(restBefore);
      expect([baseBefore.state, after.state]).toEqual(["to_print", "failed"]);
      // The printer's card still names the order
      expect(await sync.describeFile(base, "printing")).toMatchObject({
        orderNumber: "0044",
        matchedBy: "order",
        part: "base",
        units: [],
      });
      expect(await sync.describeFile("ORD-0044-1 Thandi M.gcode")).toMatchObject({ part: "figurine" });
      expect(await sync.describeFile("0044 - Thandi M.gcode")).toMatchObject({ part: null });
      // A file named with the word still tells its version
      const named = "FIGURINE ORD-0044-1 Thandi M.gcode.3mf";
      expect((await sync.describeFile(named))?.units[0].printingVersion).toBe(1);
    });

    it("follows a base's print, and lists the order for assembly once all is printed", async () => {
      await poll(9, ["qa", "printing_base", "qa", "qa", "qa"]);
      const list = async () => (await request.get(`${api}/assembly`).expect(200)).body;
      const ready = async () => (await list()).ready.map((o: any) => o.orderNumber);
      const base = async () => (await unit44("ORD-0044-2")).base;
      const track = (printerId: number, state: string) =>
        sync.trackPrints([{ printerId, state, fileName: "BASE ORD-0044-2.gcode.3mf" }]);
      // The figurines of the earlier tests are not printing any more
      for (const n of [1, 2, 3, 4, 5]) await sync.setPrintStatus(`ORD-0044-${n}`, "printed");
      await sync.setBaseStatus("ORD-0044-1", "printed");

      expect((await list()).bases).toMatchObject([
        { ref: "ORD-0044-2", state: "to_print", fileName: "BASE ORD-0044-2" },
      ]);
      expect(await ready()).not.toContain("0044");
      const sent = await events.count();
      await track(31, "printing");
      expect(await base()).toMatchObject({ state: "printing", printerId: 31, printedAt: null });
      // Another printer still shows an old job
      await track(32, "complete");
      expect((await base()).state).toBe("printing");
      await track(31, "cancelled");
      expect((await base()).state).toBe("failed");
      await track(31, "printing");
      await track(31, "complete");
      expect(await base()).toMatchObject({ state: "done", printedAt: expect.any(String) });
      expect(await ready()).toContain("0044");
      expect(await events.count()).toBe(sent);

      // Marked by hand: the printer still showing that finished job does not undo it
      await request.post(`${api}/units/ORD-0044-2/base-status`).send({ printStatus: "failed" }).expect(200);
      await track(31, "complete");
      expect((await base()).state).toBe("failed");
      expect((await sync.describeFile("BASE ORD-0044-2.gcode"))?.baseRefs).toEqual(["ORD-0044-2"]);
    });

    it("keeps checks per product and ticks per unit, beside the website's list", async () => {
      await poll(10, ["ready_for_print", "ready_for_print"]);
      for (const n of [1, 2]) await sync.setPrintStatus(`ORD-0044-${n}`, null);
      const url = `${api}/units/ORD-0044-1`;
      expect((await request.get(`${url}/checklist`).expect(200)).body).toMatchObject({
        checks: [],
        website: { enabled: true, checks: [{ text: "The base is flat", help: "Cut it" }] },
      });
      await request
        .post(`${url}/product-checks`)
        .send({ checks: ["Add a brim", "Supports on"] })
        .expect(200);
      expect((await unit44("ORD-0044-2")).openChecks).toEqual(["Add a brim", "Supports on"]);

      const ticked = await request
        .post(`${url}/checklist`)
        .send({ checks: ["Add a brim"] })
        .expect(200);
      expect(ticked.body.done).toEqual(["Add a brim"]);
      expect((await unit44("ORD-0044-1")).openChecks).toEqual(["Supports on"]);
      expect((await unit44("ORD-0044-2")).openChecks).toHaveLength(2);

      await request.post(`${url}/product-checks`).send({ checks: [] }).expect(200);
      expect((await unit44("ORD-0044-2")).openChecks).toEqual([]);
      await request.post(`${url}/product-checks`).send({ checks: "Brim" }).expect(400);
    });
  });
});
