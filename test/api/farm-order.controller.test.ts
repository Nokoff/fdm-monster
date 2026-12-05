import { setupTestApp } from "../test-server";
import { AppConstants } from "@/server.constants";
import { DITokens } from "@/container.tokens";
import { FarmOrderController } from "@/controllers/farm-order.controller";
import { PrintJob } from "@/entities/print-job.entity";
import type { FileStorageService } from "@/services/file-storage.service";
import type { TypeormService } from "@/services/typeorm/typeorm.service";
import type { Repository } from "typeorm";
import type { Test } from "supertest";
import type TestAgent from "supertest/lib/agent";

const base = `${AppConstants.apiRoute}/farm/orders`;
let request: TestAgent<Test>;
let jobs: Repository<PrintJob>;
let fileStorage: FileStorageService;

const files: Record<string, any> = {
  "keychain-file": {
    _originalFileName: "keychain.gcode.3mf",
    printerModel: "Bambu Lab P1S",
    gcodePrintTimeSeconds: 1800,
    totalFilamentUsedGrams: 10,
    fileFormat: "3mf",
  },
  "vase-file": {
    _originalFileName: "vase, tall.gcode",
    printerModel: "Snapmaker U1",
    gcodePrintTimeSeconds: 7200,
    filamentUsedGrams: 100,
    fileFormat: "gcode",
  },
};

beforeAll(async () => {
  const app = await setupTestApp(true);
  request = app.request;
  jobs = (app.container.resolve(DITokens.typeormService) as TypeormService).getDataSource().getRepository(PrintJob);
  fileStorage = app.container.resolve(DITokens.fileStorageService);
  await request
    .put(`${AppConstants.apiRoute}/farm/costing/settings`)
    .send({
      filamentCostPerKg: 400,
      electricityCostPerKwh: 4,
      labourCostPerPrint: 10,
      failureMarkupPercent: 10,
      profitMarginPercent: 50,
      defaultPrinterPowerWatts: 150,
      defaultMachineHourlyRate: 8,
    })
    .expect(200);
});

beforeEach(() => {
  vi.spyOn(fileStorage, "fileExists").mockImplementation(async (id: string) => id in files);
  vi.spyOn(fileStorage, "loadMetadata").mockImplementation(async (id: string) => files[id] ?? null);
});

afterEach(() => vi.restoreAllMocks());

async function createOrder(extra: Record<string, unknown> = {}) {
  const res = await request.post(base).send({
    customerName: "Thandi M",
    customerContact: "+27 82 000 0000",
    dueDate: "2026-12-20",
    items: [
      { fileStorageId: "keychain-file", quantity: 2 },
      { fileStorageId: "vase-file", quantity: 1 },
    ],
    ...extra,
  });
  expect(res.statusCode).toBe(200);
  return res.body;
}

describe(FarmOrderController.name, () => {
  it("creates an order with a reference, line prices and totals", async () => {
    const order = await createOrder();
    expect(order.reference).toMatch(/^ORD-\d{4}$/);
    expect(order.status).toBe("draft");
    expect(order.currency).toBe("ZAR");

    const vase = order.items.find((i: any) => i.fileStorageId === "vase-file");
    // 100 g / 2 h → cost 73.92, price 110.88 with the rates above
    expect(vase).toMatchObject({ fileName: "vase, tall.gcode", quantity: 1, unitCost: 73.92, unitPrice: 110.88 });
    const keychain = order.items.find((i: any) => i.fileStorageId === "keychain-file");
    expect(keychain.lineTotal).toBe(Math.round(keychain.unitPrice * 2 * 100) / 100);
    expect(order.totalPrice).toBe(Math.round((vase.lineTotal + keychain.lineTotal) * 100) / 100);
    expect(order.progress).toEqual({ copies: 0, completed: 0, printing: 0, failed: 0, waiting: 0 });
  });

  it("rejects unknown files and bad input", async () => {
    await request
      .post(base)
      .send({ customerName: "x", items: [{ fileStorageId: "nope", quantity: 1 }] })
      .expect(400);
    await request.post(base).send({ customerName: "", items: [] }).expect(400);
    await request.post(base).send({ customerName: "x", dueDate: "20/12/2026", items: [] }).expect(400);
  });

  it("queues one pool job per copy and tracks progress until done", async () => {
    const order = await createOrder();
    const queued = (await request.post(`${base}/${order.id}/status`).send({ status: "queued" }).expect(200)).body;
    expect(queued.status).toBe("queued");
    expect(queued.progress).toMatchObject({ copies: 3, waiting: 3 });

    const pool = (await request.get(`${AppConstants.apiRoute}/farm/pool`)).body;
    const poolNames = pool.map((j: any) => j.fileName);
    expect(poolNames.filter((n: string) => n === "keychain.gcode.3mf").length).toBeGreaterThanOrEqual(2);

    const created = await jobs.find({ where: { status: "QUEUED" } });
    const mine = created.filter((j) => ["keychain.gcode.3mf", "vase, tall.gcode"].includes(j.fileName)).slice(-3);
    await jobs.update({ id: mine[0].id }, { status: "PRINTING" });
    await jobs.update({ id: mine[1].id }, { status: "COMPLETED" });
    const mid = (await request.get(`${base}/${order.id}`)).body;
    expect(mid.progress).toMatchObject({ copies: 3, completed: 1, printing: 1, waiting: 1 });

    for (const j of mine) await jobs.update({ id: j.id }, { status: "COMPLETED" });
    const done = (await request.get(`${base}/${order.id}`)).body;
    expect(done.status).toBe("done");

    const delivered = (await request.post(`${base}/${order.id}/status`).send({ status: "delivered" }).expect(200)).body;
    expect(delivered.status).toBe("delivered");
  });

  it("locks items after queueing but still allows price overrides", async () => {
    const order = await createOrder();
    await request.post(`${base}/${order.id}/status`).send({ status: "queued" }).expect(200);
    const changeQty = await request.put(`${base}/${order.id}`).send({
      customerName: "Thandi M",
      items: [{ fileStorageId: "keychain-file", quantity: 5 }],
    });
    expect(changeQty.statusCode).toBe(400);

    const repriced = await request.put(`${base}/${order.id}`).send({
      customerName: "Thandi M",
      items: [
        { fileStorageId: "keychain-file", quantity: 2, unitPrice: 25 },
        { fileStorageId: "vase-file", quantity: 1 },
      ],
    });
    expect(repriced.statusCode).toBe(200);
    const keychain = repriced.body.items.find((i: any) => i.fileStorageId === "keychain-file");
    expect(keychain).toMatchObject({ unitPrice: 25, lineTotal: 50, priceOverridden: true });
  });

  it("cancelling removes waiting jobs from the pool; only cancelled or draft orders can be deleted", async () => {
    const order = await createOrder({ items: [{ fileStorageId: "vase-file", quantity: 2 }] });
    await request.post(`${base}/${order.id}/status`).send({ status: "queued" }).expect(200);
    await request.delete(`${base}/${order.id}`).expect(400);

    const cancelled = (await request.post(`${base}/${order.id}/status`).send({ status: "cancelled" }).expect(200)).body;
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.progress).toMatchObject({ copies: 2, failed: 2, waiting: 0 });

    await request.delete(`${base}/${order.id}`).expect(204);
    await request.get(`${base}/${order.id}`).expect(404);
  });

  it("exports orders as CSV with escaped fields", async () => {
    await createOrder({ customerName: 'Shop "Bits, Bobs"' });
    const res = await request.get(`${base}/export.csv`).expect(200);
    expect(res.headers["content-type"]).toContain("text/csv");
    const lines = res.text.trim().split("\r\n");
    expect(lines[0]).toBe("reference,customer,contact,status,due,items,copies,printed,cost,price,currency,created");
    expect(res.text).toContain('"Shop ""Bits, Bobs"""');
  });
});
