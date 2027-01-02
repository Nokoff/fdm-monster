import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import AdmZip from "adm-zip";
import { type FileFacts, fileProblems } from "@/services/heartfelt/file-check";
import { parseGcodeSize, readPrintFileSize } from "@/services/heartfelt/print-file-size";
import { fileCheckAlerts } from "@/services/farm/planned-alerts";

// Made-up files only
const H = 3600;
const P1S = { width: 256, depth: 256, height: 256 };
const good: FileFacts = {
  websiteModel: "P1S",
  websiteColours: 2,
  fileModel: "Bambu Lab P1S",
  filaments: [{ color: "#ffffff" }, { color: "#000000" }, { color: "#FFFFFF" }],
  slicedSeconds: 8 * H,
  timeFactor: 1.1,
  size: { plate: P1S, part: { width: 120, depth: 90 }, partHeight: 150 },
};
const farm = { models: ["P1S", "Snapmaker U1"], usualSeconds: 9 * H };
const check = (over: Partial<FileFacts> = {}, f = farm) => fileProblems({ ...good, ...over }, f);

describe("checking a print file", () => {
  it("says nothing about a good one, or about what is not known", () => {
    expect(check()).toEqual([]);
    expect(check({ websiteModel: null, websiteColours: null, size: null, filaments: [] })).toEqual([]);
    expect(check({}, { models: [], usualSeconds: null as never })).toEqual([]);
  });

  it("names the wrong printer", () => {
    expect(check({ fileModel: "Snapmaker U1" })).toEqual([
      "It is sliced for the Snapmaker U1, but the website says P1S",
    ]);
    expect(check({ websiteModel: null, fileModel: "Bambu Lab X1E" })).toEqual(["The farm has no Bambu Lab X1E"]);
  });

  it("names a plate or part that is too big", () => {
    const u1 = { width: 270, depth: 270, height: 270 };
    expect(check({ size: { plate: u1, part: null, partHeight: null } })).toEqual([
      "It is sliced for a plate of 270 × 270 mm, the P1S has 256 × 256 mm",
    ]);
    expect(check({ size: { plate: u1, part: { width: 262, depth: 90 }, partHeight: 261 } })).toEqual([
      "The part is 262 × 90 mm, the P1S prints 256 × 256 mm",
      "The part is 261 mm high, the P1S prints up to 256 mm",
    ]);
    // The A1 mini is no A1
    const mini = { models: ["A1", "A1 mini"], usualSeconds: 9 * H };
    const size = { plate: P1S, part: null, partHeight: null };
    expect(check({ websiteModel: null, fileModel: "Bambu Lab A1", size }, mini)).toEqual([]);
    expect(check({ websiteModel: null, fileModel: "Bambu Lab A1 mini", size }, mini)).toHaveLength(1);
  });

  it("names colours that do not match the website", () => {
    expect(check({ websiteColours: 4 })).toEqual(["It prints 2 colours, the website says 4"]);
  });

  it("names a print time that is missing or far off", () => {
    expect(check({ slicedSeconds: null })).toEqual(["It gives no print time, so it may not be sliced completely"]);
    expect(check({ slicedSeconds: 60 })).toEqual(["It would print for 1 min"]);
    expect(check({ slicedSeconds: H })).toEqual(["It would print for 66 min, a figurine usually takes 9 h"]);
    expect(check({ slicedSeconds: 40 * H })).toEqual(["It would print for 44 h, a figurine usually takes 9 h"]);
  });

  it("becomes one alert per file version, for a unit that waits to be printed", () => {
    const unit = {
      ref: "ORD-0001-2",
      stage: "ready_for_print",
      printStatus: null,
      fileVersion: 3,
      removed: false,
      warnings: [
        { level: "warning", code: "file_check", message: "One" },
        { level: "warning", code: "file_check", message: "Two" },
        { level: "info", code: "early_print", message: "Made-up Name" },
      ],
    };
    const alerts = (over: object = {}) =>
      fileCheckAlerts([{ id: "hc_1", number: "0001", status: "paid", units: [{ ...unit, ...over }] }] as never);
    expect(alerts()).toMatchObject([{ id: "order:hc_1:file-check:ORD-0001-2:v3", detail: "One. Two", unit: "#2" }]);
    expect(alerts({ stage: "printing", printStatus: "failed" })).toHaveLength(1);
    expect(alerts({ stage: "printing", printStatus: "printing" })).toEqual([]);
    expect(alerts({ stage: "in_design" })).toEqual([]);
    expect(alerts({ warnings: [] })).toEqual([]);
  });
});

describe("the size a file gives", () => {
  let dir: string;
  beforeAll(() => (dir = mkdtempSync(join(tmpdir(), "file-size-"))));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const gcode = [
    "EXCLUDE_OBJECT_DEFINE NAME=a CENTER=10,10 POLYGON=[[20,20],[140,20],[140,60],[20,60]]",
    "EXCLUDE_OBJECT_DEFINE NAME=b CENTER=10,10 POLYGON=[[100,80],[160,110]]",
    "; max_z_height: 84.20",
    "; printable_area = 0x0,270x0,270x270,0x270",
    "; printable_height = 270",
  ].join("\n");
  const size = {
    plate: { width: 270, depth: 270, height: 270 },
    part: { width: 140, depth: 90 },
    partHeight: 84.2,
  };

  it("is read from G-code, at its start or its end", async () => {
    expect(parseGcodeSize(gcode)).toEqual(size);
    expect(parseGcodeSize("G28")).toEqual({ plate: null, part: null, partHeight: null });
    const [first, second, ...settings] = gcode.split("\n");
    const file = join(dir, "a.gcode");
    writeFileSync(file, [first, second, "G1 X1 Y1\n".repeat(200_000), ...settings].join("\n"));
    expect(await readPrintFileSize(file)).toEqual(size);
  });

  it("is read from a sliced 3MF, not from a project", async () => {
    const zip = new AdmZip();
    const add = (name: string, body: unknown) => zip.addFile(`Metadata/${name}`, Buffer.from(JSON.stringify(body)));
    add("project_settings.config", { printable_area: ["0x0", "256x0", "256x256", "0x256"], printable_height: "250" });
    add("plate_1.json", { bbox_all: [10, 20, 110.5, 80] });
    const project = join(dir, "a.3mf");
    zip.writeZip(project);
    expect(await readPrintFileSize(project)).toBeNull();
    add("plate_1.gcode", "");
    const sliced = join(dir, "a.gcode.3mf");
    zip.writeZip(sliced);
    expect(await readPrintFileSize(sliced)).toEqual({
      plate: { width: 256, depth: 256, height: 250 },
      part: { width: 100.5, depth: 60 },
      partHeight: null,
    });
  });
});
