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
import type { HeartfeltSyncService } from "@/services/heartfelt/heartfelt-sync.service";
import { type HeartfeltStatusService, isoWithOffset } from "@/services/heartfelt/heartfelt-status.service";
import { HeartfeltStatusEvent } from "@/entities/heartfelt.entity";
import { parseFileName, sameOrderNumber, storageFileName } from "@/services/heartfelt/unit-reference.util";
import { parseGcodeComments, parseProjectSettings, parseSliceInfo } from "@/services/heartfelt/print-file-filaments";
import { suggestNextPrints, suggestPrinters, type SuggestionPrinter } from "@/services/heartfelt/printer-suggestion";
import { colourDistance, nearestPaletteName } from "@/services/heartfelt/colour.util";
import type { Repository } from "typeorm";
import type { Test } from "supertest";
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
    expect(parseFileName("0034 - 1. Superspar Postmasburg (2)")).toEqual({
      refs: [],
      legacy: { order: "0034", labelSeq: 1 },
    });
    expect(parseFileName("0042 - 1. Sandylicious_PLA_1d12h14m.gcode").legacy).toEqual({ order: "0042", labelSeq: 1 });
    expect(parseFileName("0034 - Superspar.gcode").legacy).toEqual({ order: "0034", labelSeq: null });
    expect(parseFileName("Benchy.gcode")).toEqual({ refs: [], legacy: null });
    expect(parseFileName(null)).toEqual({ refs: [], legacy: null });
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

  it("matches near colours to palette names", () => {
    expect(colourDistance("#FEE5A5", "#FEE5A5")).toBe(0);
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
    expect(ranked.map((r) => r.printerId)).toEqual([3, 1, 2, 4]);
    expect(ranked[0].reasons).toEqual(["Sliced for Snapmaker U1", "All 2 colours loaded", "Free now"]);
    expect(ranked[1].missing).toEqual([{ color: "#6F4C2F", type: "PLA", paletteName: "Chocolate" }]);
    expect(ranked[2].reasons).toContain("Free in 40 min");
    expect(ranked[3]).toMatchObject({ suitable: false });
  });

  it("suggests the next print for a finished printer by colours already loaded, then ship-by date", () => {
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
    const finished = u1(1, ["#FEE5A5", "#6F4C2F", "#FFFFFF", "#000000"], { state: "complete" });
    const ranked = suggestNextPrints(
      finished,
      [
        candidate("ORD-0001-1", "2026-12-01", ["#FEE5A5", "#6F4C2F", "#1E88E5"]), // 1 swap, most urgent
        candidate("ORD-0002-1", "2026-12-20", ["#FEE5A5", "#6F4C2F", "#FFFFFF"]), // no swaps
        candidate("ORD-0003-1", "2026-12-10", ["#FEE5A5", "#000000"]), // no swaps, sooner than 0002
        candidate("ORD-0004-1", null, ["#FEE5A5"], "Bambu Lab P1S"), // wrong printer model
        candidate("ORD-0005-1", "2026-12-02", ["#FEE5A5", "#6F4C2F", "#FFFFFF", "#000000", "#FF0000"]), // more colours than slots
      ],
      [],
      3,
    );
    expect(ranked.map((r) => r.ref)).toEqual(["ORD-0003-1", "ORD-0002-1", "ORD-0001-1"]);
    expect(ranked[0]).toMatchObject({ matchedColours: 2, neededColours: 2, missing: [], needsSlicing: false });
    expect(ranked[1].needsSlicing).toBe(true);
    expect(ranked[2]).toMatchObject({ matchedColours: 2, neededColours: 3 });
    expect(ranked[2].missing).toEqual([{ color: "#1E88E5", type: "PLA", paletteName: null }]);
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

describe("Heartfelt website orders", () => {
  let request: TestAgent<Test>;
  let site: http.Server;
  let jobs: Repository<PrintJob>;
  let sync: HeartfeltSyncService;
  const file = make3mf();
  const sha = createHash("sha256").update(file).digest("hex");
  const requests: { path: string; range?: string; auth?: string }[] = [];
  let orders: any[] = [];
  let cancelled: any[] = [];
  let linkValid = "sig1";
  let events: Repository<HeartfeltStatusEvent>;
  let statusService: HeartfeltStatusService;
  /** Bodies POSTed to /api/print-farm/status */
  const statusPosts: any[] = [];
  let statusFail = false;
  const rejectRefs = new Set<string>();
  const appliedEvents = new Set<string>();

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
      if (url.pathname === "/api/print-farm/orders") {
        const list = url.searchParams.get("status") === "cancelled" ? cancelled : orders;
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
              const stage = e.status === "printed" ? "qa" : "printing";
              return { event_id: e.event_id, ok: true, stage, ...(duplicate ? { duplicate: true } : {}) };
            }),
          });
        });
        return;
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
    statusService = app.container.resolve(DITokens.heartfeltStatusService);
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

    const status = (await request.get(`${api}/status`).expect(200)).body;
    expect(status).toMatchObject({
      configured: true,
      cursor: "2026-12-05T16:50:00+02:00",
      paletteSize: 2,
      lastError: null,
    });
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
      units: [{ ref: "ORD-0040-4", operationsUrl: "https://shop.test/operations/items/ORD-0040-4" }],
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
    orders = [
      {
        ...order(8, [unit("ORD-0041-1", 1, "ready_for_print", printFile("new", { version: 1 }))]),
        id: "hc_0041",
        number: "0041",
      },
    ];
    await request.post(`${api}/units/ORD-0041-1/download`).expect(200);
    const o = (await request.get(`${api}/orders`).expect(200)).body.find((x: any) => x.id === "hc_0041");
    expect(o.units[0]).toMatchObject({ fileState: "ready", fileError: null });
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

  it("retries a failed request later with the same event ids", async () => {
    statusPosts.length = 0;
    statusFail = true;
    // A reprint matched by its production label only: no file version
    await sync.trackPrints([
      { printerId: 8, printerName: "Side Counter", state: "printing", fileName: "0042 - 1. A.gcode" },
    ]);
    expect(await statusService.flush()).toMatchObject({ sent: 0, failed: true });
    const pending = await events.findOneByOrFail({ state: "pending" });
    expect(pending).toMatchObject({ status: "printing", fileVersion: null, printer: "Side Counter", attempts: 1 });
    expect(new Date(pending.nextAttemptAt!).getTime()).toBeGreaterThan(Date.now());

    await statusService.flush(); // still backing off: no request
    expect(statusPosts).toHaveLength(1);

    statusFail = false;
    await events.update(pending.id, { nextAttemptAt: new Date(Date.now() - 1000) });
    expect(await statusService.flush()).toMatchObject({ sent: 1 });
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

  it("validates unit references", async () => {
    await request.post(`${api}/units/nope/queue`).expect(400);
    await request.post(`${api}/units/ORD-9999-1/queue`).expect(404);
  });
});
