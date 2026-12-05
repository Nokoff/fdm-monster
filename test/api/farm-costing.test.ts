import { setupTestApp } from "../test-server";
import { AppConstants } from "@/server.constants";
import { DITokens } from "@/container.tokens";
import { calculateCost, type CostRates } from "@/services/farm/cost-calculator";
import { PrintJob } from "@/entities/print-job.entity";
import { BambuType } from "@/services/printer-api.interface";
import type { TypeormService } from "@/services/typeorm/typeorm.service";
import type { Repository } from "typeorm";
import type { Test } from "supertest";
import type TestAgent from "supertest/lib/agent";

const rates: CostRates = {
  filamentCostPerKg: 400,
  electricityCostPerKwh: 4,
  labourCostPerPrint: 10,
  failureMarkupPercent: 10,
  profitMarginPercent: 50,
  powerWatts: 150,
  machineHourlyRate: 8,
};

describe("calculateCost", () => {
  it("adds filament, electricity, machine time, labour, failure allowance and margin", () => {
    // 100 g, 2 h on a P1S-like machine
    const c = calculateCost({ filamentGrams: 100, printSeconds: 7200 }, rates);
    expect(c.filament).toBe(40); // 0.1 kg × 400
    expect(c.electricity).toBe(1.2); // 2 h × 0.15 kW × 4
    expect(c.machine).toBe(16); // 2 h × 8
    expect(c.labour).toBe(10);
    expect(c.baseCost).toBe(67.2);
    expect(c.failureAllowance).toBe(6.72);
    expect(c.totalCost).toBe(73.92);
    expect(c.price).toBe(110.88);
    expect(c.unitPrice).toBe(110.88);
  });

  it("scales by quantity and charges labour per copy", () => {
    const c = calculateCost({ filamentGrams: 10, printSeconds: 1800, quantity: 4 }, rates);
    expect(c.quantity).toBe(4);
    expect(c.filamentGrams).toBe(40);
    expect(c.printHours).toBe(2);
    expect(c.labour).toBe(40);
    expect(c.unitCost).toBe(Math.round((c.totalCost / 4) * 100) / 100);
  });

  it("never goes negative", () => {
    const c = calculateCost({ filamentGrams: -5, printSeconds: -10, quantity: 0 }, rates);
    expect(c.quantity).toBe(1);
    expect(c.filament).toBe(0);
    expect(c.totalCost).toBe(11); // labour + 10 %
  });
});

describe("Farm costing API", () => {
  const base = `${AppConstants.apiRoute}/farm/costing`;
  let request: TestAgent<Test>;
  let jobs: Repository<PrintJob>;

  beforeAll(async () => {
    const app = await setupTestApp(true);
    request = app.request;
    jobs = (app.container.resolve(DITokens.typeormService) as TypeormService).getDataSource().getRepository(PrintJob);
    await app.container.resolve(DITokens.settingsStore).setExperimentalBambuSupport(true);
  });

  it("returns defaults, then saves farm settings", async () => {
    const defaults = (await request.get(`${base}/settings`).expect(200)).body;
    expect(defaults).toMatchObject({ id: 1, currency: "ZAR", profitMarginPercent: 50 });

    const updated = await request
      .put(`${base}/settings`)
      .send({ filamentCostPerKg: 400, electricityCostPerKwh: 4, labourCostPerPrint: 10, defaultMachineHourlyRate: 8 })
      .expect(200);
    expect(updated.body).toMatchObject({ filamentCostPerKg: 400, currency: "ZAR" });

    await request.put(`${base}/settings`).send({ profitMarginPercent: -1 }).expect(400);
  });

  it("estimates with per-printer rates overriding farm defaults", async () => {
    const printer = await request.post(`${AppConstants.apiRoute}/printer`).query("forceSave=true").send({
      printerURL: "http://192.168.1.60",
      printerType: BambuType,
      username: "01P00A000000002",
      password: "12345678",
      enabled: false,
      name: "Costing P1S",
    });
    const id = printer.body.id;
    await request.put(`${base}/printers/${id}`).send({ powerWatts: 300, machineHourlyRate: 12 }).expect(200);

    const farm = (await request.post(`${base}/estimate`).send({ filamentGrams: 100, printSeconds: 7200 })).body;
    const own = (await request.post(`${base}/estimate`).send({ filamentGrams: 100, printSeconds: 7200, printerId: id }))
      .body;
    expect(farm.machine).toBe(16);
    expect(own.machine).toBe(24);
    expect(own.electricity).toBe(2.4);
    expect(own.currency).toBe("ZAR");
  });

  it("costs a finished job by its real print time, and a queued job by the slicer estimate", async () => {
    const queued = await jobs.save(
      jobs.create({
        fileName: "q.gcode",
        status: "QUEUED",
        analysisState: "ANALYZED",
        metadata: { gcodePrintTimeSeconds: 3600, totalFilamentUsedGrams: 50 } as any,
      }),
    );
    const done = await jobs.save(
      jobs.create({
        fileName: "d.gcode",
        status: "COMPLETED",
        analysisState: "ANALYZED",
        startedAt: new Date(Date.now() - 2 * 3600 * 1000),
        endedAt: new Date(),
        metadata: { gcodePrintTimeSeconds: 3600, filamentUsedGrams: 50 } as any,
      }),
    );
    const q = (await request.get(`${base}/jobs/${queued.id}`).expect(200)).body;
    const d = (await request.get(`${base}/jobs/${done.id}`).expect(200)).body;
    expect(q).toMatchObject({ timeSource: "estimate", printHours: 1, filament: 20 });
    expect(d.timeSource).toBe("actual");
    expect(d.printHours).toBeCloseTo(2, 1);

    const noMeta = await jobs.save(
      jobs.create({ fileName: "x.gcode", status: "PENDING", analysisState: "NOT_ANALYZED" }),
    );
    await request.get(`${base}/jobs/${noMeta.id}`).expect(400);
  });

  it("includes cost and price in the farm pool", async () => {
    await jobs.save(
      jobs.create({
        fileName: "pool.gcode",
        status: "QUEUED",
        analysisState: "ANALYZED",
        printerId: null,
        queuePosition: 0,
        fileStorageId: "f1",
        metadata: { gcodePrintTimeSeconds: 7200, totalFilamentUsedGrams: 100, printerModel: "Snapmaker U1" } as any,
      }),
    );
    const pool = (await request.get(`${AppConstants.apiRoute}/farm/pool`).expect(200)).body;
    const job = pool.find((j: any) => j.fileName === "pool.gcode");
    expect(job).toMatchObject({ currency: "ZAR", estimatedCost: 73.92, suggestedPrice: 110.88 });
  });
});
