import { setupTestApp } from "../test-server";
import { AppConstants } from "@/server.constants";
import { DITokens } from "@/container.tokens";
import { FarmController } from "@/controllers/farm.controller";
import { BambuType } from "@/services/printer-api.interface";
import { PrintJob } from "@/entities/print-job.entity";
import {
  jobColourCount,
  normalizePrinterModel,
  poolJobFits,
  printerModelMatches,
} from "@/services/farm/printer-model.util";
import type { FarmDispatchService } from "@/services/farm/farm-dispatch.service";
import type { PrintQueueService } from "@/services/print-queue.service";
import type { PrinterCache } from "@/state/printer.cache";
import type { TypeormService } from "@/services/typeorm/typeorm.service";
import type EventEmitter2 from "eventemitter2";
import type { Repository } from "typeorm";
import type { Test } from "supertest";
import type TestAgent from "supertest/lib/agent";

const base = `${AppConstants.apiRoute}/farm`;
let request: TestAgent<Test>;
let jobs: Repository<PrintJob>;
let printQueueService: PrintQueueService;
let printerCache: PrinterCache;
let eventEmitter: EventEmitter2;
let dispatchService: FarmDispatchService;
let submitSpy: ReturnType<typeof vi.spyOn>;

beforeAll(async () => {
  const app = await setupTestApp(true);
  request = app.request;
  jobs = (app.container.resolve(DITokens.typeormService) as TypeormService).getDataSource().getRepository(PrintJob);
  printQueueService = app.container.resolve(DITokens.printQueueService);
  dispatchService = app.container.resolve(DITokens.farmDispatchService);
  printerCache = app.container.resolve(DITokens.printerCache);
  eventEmitter = app.container.resolve(DITokens.eventEmitter2);
  await app.container.resolve(DITokens.settingsStore).setExperimentalBambuSupport(true);
});

beforeEach(async () => {
  await jobs.clear();
  // Pretend every printer is online and enabled; capture submissions instead of uploading files
  vi.spyOn(printQueueService, "isPrinterConnected").mockReturnValue({ connected: true });
  const realGet = printerCache.getCachedPrinterOrThrowAsync.bind(printerCache);
  vi.spyOn(printerCache, "getCachedPrinterOrThrowAsync").mockImplementation(async (id: number) => ({
    ...(await realGet(id)),
    enabled: true,
  }));
  submitSpy = vi.spyOn(printQueueService, "submitToPrinter").mockImplementation(async (printerId, jobId) => {
    await jobs.update({ id: jobId }, { status: "PRINTING", printerId, queuePosition: null });
  });
});

afterEach(() => vi.restoreAllMocks());

async function createPrinter(name: string) {
  const res = await request.post(`${AppConstants.apiRoute}/printer`).query("forceSave=true").send({
    printerURL: "http://192.168.1.50",
    printerType: BambuType,
    username: "01P00A000000001",
    password: "12345678",
    enabled: false,
    name,
  });
  expect(res.statusCode).toBe(200);
  return res.body.id as number;
}

async function addJob(fields: Partial<PrintJob>) {
  return jobs.save(
    jobs.create({
      fileName: "part.gcode.3mf",
      status: "QUEUED",
      analysisState: "ANALYZED",
      fileStorageId: "file-" + Math.random().toString(36).slice(2),
      printerId: null,
      queuePosition: 0,
      ...fields,
    } as Partial<PrintJob>),
  );
}

async function readyPrinter(printerId: number, model = "P1S") {
  await request.put(`${base}/printers/${printerId}`).send({ autoDispatch: true, printerModel: model }).expect(200);
  await request.post(`${base}/printers/${printerId}/bed-clear`).send({ clear: true }).expect(200);
}

describe("printer model matching", () => {
  it("normalizes vendor names and nozzle suffixes", () => {
    expect(normalizePrinterModel("Bambu Lab P1S")).toBe("bambulabp1s");
    expect(normalizePrinterModel("Snapmaker U1 (0.4 nozzle)")).toBe("snapmakeru1");
  });

  it("matches the same model with or without vendor prefix, never across models", () => {
    expect(printerModelMatches("Bambu Lab P1S", "P1S")).toBe(true);
    expect(printerModelMatches("Snapmaker U1 (0.4 nozzle)", "Snapmaker U1")).toBe(true);
    expect(printerModelMatches("Bambu Lab P1P", "P1S")).toBe(false);
    expect(printerModelMatches("Bambu Lab X1 Carbon", "P1S")).toBe(false);
    expect(printerModelMatches(null, "P1S")).toBe(false);
    expect(printerModelMatches("Bambu Lab P1S", "")).toBe(false);
  });
});

describe("single-colour printers", () => {
  it("counts the filaments a file actually uses", () => {
    expect(jobColourCount({ filamentUsedGrams: [12.5, 0, 3, 0] } as any)).toBe(2);
    expect(jobColourCount({ filamentUsedGrams: [0, 8, 0, 0, 0, 0, 0, 0] } as any)).toBe(1);
    expect(jobColourCount({ filamentUsedGrams: 20 } as any)).toBe(1);
    expect(jobColourCount(null)).toBe(1);
  });

  it("only takes pool jobs inside the printer's colour range", () => {
    const twoColour = { printerModel: "Bambu Lab P1S", filamentUsedGrams: [10, 4] } as any;
    const oneColour = { ...twoColour, filamentUsedGrams: [10, 0] };
    expect(poolJobFits(twoColour, { printerModel: "P1S" })).toBe(true);
    expect(poolJobFits(twoColour, { printerModel: "P1S", minColours: 1, maxColours: 1 })).toBe(false);
    expect(poolJobFits(oneColour, { printerModel: "P1S", minColours: 1, maxColours: 1 })).toBe(true);
    expect(poolJobFits(oneColour, { printerModel: "P1S", minColours: 2, maxColours: 4 })).toBe(false);
    expect(poolJobFits(twoColour, { printerModel: "P1S", minColours: 2, maxColours: null })).toBe(true);
  });
});

describe(FarmController.name, () => {
  it("lists printers with the reason they are not ready", async () => {
    const id = await createPrinter("Farm list printer");
    const res = await request.get(`${base}/printers`).expect(200);
    const printer = res.body.find((p: any) => p.printerId === id);
    expect(printer).toMatchObject({ bedClear: false, autoDispatch: false, blockedReason: "Auto-dispatch is off" });
  });

  it("dispatches the oldest matching pool job to a ready printer, then waits for the bed", async () => {
    const id = await createPrinter("P1S dispatch");
    await readyPrinter(id, "P1S");
    await addJob({
      fileName: "x1c.gcode.3mf",
      queuePosition: 0,
      metadata: { printerModel: "Bambu Lab X1 Carbon" } as any,
    });
    const p1s = await addJob({
      fileName: "p1s.gcode.3mf",
      queuePosition: 1,
      metadata: { printerModel: "Bambu Lab P1S" } as any,
    });
    await addJob({ fileName: "unknown.gcode", queuePosition: 2, metadata: {} as any });

    const res = await request.post(`${base}/dispatch`).expect(200);
    expect(res.body).toEqual([{ printerId: id, jobId: p1s.id, fileName: "p1s.gcode.3mf", source: "farm-pool" }]);
    expect(submitSpy).toHaveBeenCalledWith(id, p1s.id);
    expect((await jobs.findOneBy({ id: p1s.id }))!.printerId).toBe(id);

    const status = (await request.get(`${base}/printers`)).body.find((p: any) => p.printerId === id);
    expect(status.bedClear).toBe(false);
    expect(status.bedStateReason).toBe(`Dispatched job ${p1s.id}`);

    // The printer is busy and the bed is used: nothing else goes out
    expect((await request.post(`${base}/dispatch`)).body).toEqual([]);
    const pool = (await request.get(`${base}/pool`)).body;
    expect(pool.map((j: any) => j.fileName)).toEqual(["x1c.gcode.3mf", "unknown.gcode"]);
  });

  it("reports a job that could not be sent to its printer as a failed print", async () => {
    const id = await createPrinter("Unreachable");
    const job = await addJob({ printerId: id, fileStorageId: "missing-file" });
    submitSpy.mockRestore();
    const failed = vi.fn();
    eventEmitter.on("printJob.failed", failed);
    await printQueueService.submitToPrinter(id, job.id);
    await vi.waitFor(() => expect(failed).toHaveBeenCalledTimes(1));
    eventEmitter.off("printJob.failed", failed);
    expect(failed.mock.calls[0][0]).toMatchObject({
      jobId: job.id,
      printerId: id,
      reason: expect.stringContaining("Print submission failed"),
    });
  });

  it("skips pool jobs outside a printer's colour range", async () => {
    const id = await createPrinter("Single colour A1");
    await readyPrinter(id, "A1 mini");
    await request.put(`${base}/printers/${id}`).send({ minColours: 1, maxColours: 1 }).expect(200);
    await addJob({
      fileName: "two-colour.gcode.3mf",
      queuePosition: 0,
      metadata: { printerModel: "Bambu Lab A1 mini", filamentUsedGrams: [8, 3] } as any,
    });
    const one = await addJob({
      fileName: "one-colour.gcode.3mf",
      queuePosition: 1,
      metadata: { printerModel: "Bambu Lab A1 mini", filamentUsedGrams: [0, 0, 11, 0] } as any,
    });

    const status = (await request.get(`${base}/printers`)).body.find((p: any) => p.printerId === id);
    expect(status).toMatchObject({ minColours: 1, maxColours: 1, matchingPoolJobs: 1 });

    // A range the wrong way round is refused
    await request.put(`${base}/printers/${id}`).send({ minColours: 4, maxColours: 2 }).expect(400);

    const res = await request.post(`${base}/dispatch`).expect(200);
    expect(res.body).toEqual([{ printerId: id, jobId: one.id, fileName: "one-colour.gcode.3mf", source: "farm-pool" }]);
  });

  it("prefers the printer's own queue over the farm pool", async () => {
    const id = await createPrinter("Own queue first");
    await readyPrinter(id);
    await addJob({ fileName: "pool.gcode.3mf", metadata: { printerModel: "Bambu Lab P1S" } as any });
    const own = await addJob({ fileName: "mine.gcode.3mf", printerId: id, queuePosition: 0 });
    const res = await request.post(`${base}/dispatch`).expect(200);
    expect(res.body).toEqual([{ printerId: id, jobId: own.id, fileName: "mine.gcode.3mf", source: "printer-queue" }]);
  });

  it("goes on to the next job when the first one has no stored file", async () => {
    const id = await createPrinter("Blocked queue");
    await readyPrinter(id);
    await addJob({ fileName: "gone.gcode", printerId: id, queuePosition: 0, fileStorageId: null as any });
    const next = await addJob({ fileName: "next.gcode.3mf", printerId: id, queuePosition: 1 });
    const res = await request.post(`${base}/dispatch`).expect(200);
    expect(res.body).toEqual([{ printerId: id, jobId: next.id, fileName: "next.gcode.3mf", source: "printer-queue" }]);
  });

  it("does not dispatch without a cleared bed or with auto-dispatch off", async () => {
    const id = await createPrinter("Not ready");
    await addJob({ metadata: { printerModel: "Bambu Lab P1S" } as any });
    await request.put(`${base}/printers/${id}`).send({ autoDispatch: true, printerModel: "P1S" }).expect(200);
    expect((await request.post(`${base}/dispatch`)).body).toEqual([]);

    await request.post(`${base}/printers/${id}/bed-clear`).send({ clear: true }).expect(200);
    await request.put(`${base}/printers/${id}`).send({ autoDispatch: false }).expect(200);
    expect((await request.post(`${base}/dispatch`)).body).toEqual([]);
    expect(submitSpy).not.toHaveBeenCalled();
  });

  it("leaves time to undo a cleared bed before dispatching by itself", async () => {
    const id = await createPrinter("Undo printer");
    await readyPrinter(id, "P1S");
    await addJob({ metadata: { printerModel: "Bambu Lab P1S" } as any });
    const cleared = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(cleared + 10_000);
    expect(await dispatchService.dispatchReadyPrinters({ automatic: true })).toEqual([]);
    clock.mockReturnValue(cleared + 16_000);
    expect(await dispatchService.dispatchReadyPrinters({ automatic: true })).toMatchObject([{ printerId: id }]);
  });

  it("does not dispatch to a disconnected printer", async () => {
    const id = await createPrinter("Offline");
    await readyPrinter(id);
    await addJob({ metadata: { printerModel: "Bambu Lab P1S" } as any });
    vi.spyOn(printQueueService, "isPrinterConnected").mockReturnValue({ connected: false, reason: "offline" });
    expect((await request.post(`${base}/dispatch`)).body).toEqual([]);
  });

  it("refuses to mark the bed clear while printing, and resets it when a print ends", async () => {
    const id = await createPrinter("Busy printer");
    await addJob({ printerId: id, status: "PRINTING", queuePosition: null });
    const res = await request.post(`${base}/printers/${id}/bed-clear`).send({ clear: true });
    expect(res.statusCode).toBe(400);

    await jobs.clear();
    await request.post(`${base}/printers/${id}/bed-clear`).send({ clear: true }).expect(200);
    eventEmitter.emit("printJob.completed", { printerId: id, jobId: 1, fileName: "a", actualTimeSeconds: 1 });
    await vi.waitFor(async () => {
      const status = (await request.get(`${base}/printers`)).body.find((p: any) => p.printerId === id);
      expect(status).toMatchObject({ bedClear: false, bedStateReason: "Print finished" });
    });
  });

  it("moves jobs into and out of the pool, and reorders it", async () => {
    const id = await createPrinter("Pool moves");
    const a = await addJob({ fileName: "a.gcode", printerId: id, status: "PENDING", queuePosition: null });
    const b = await addJob({ fileName: "b.gcode", queuePosition: 0 });
    await request.post(`${base}/pool/${a.id}`).expect(200);
    let pool = (await request.get(`${base}/pool`)).body;
    expect(pool.map((j: any) => j.fileName)).toEqual(["b.gcode", "a.gcode"]);

    await request
      .post(`${base}/pool/reorder`)
      .send({ jobIds: [a.id, b.id] })
      .expect(200);
    pool = (await request.get(`${base}/pool`)).body;
    expect(pool.map((j: any) => j.fileName)).toEqual(["a.gcode", "b.gcode"]);

    await request.delete(`${base}/pool/${b.id}`).expect(204);
    expect((await jobs.findOneBy({ id: b.id }))!.status).toBe("PENDING");
    expect((await request.get(`${base}/pool`)).body).toHaveLength(1);
  });
});
