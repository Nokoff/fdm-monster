import type { Repository } from "typeorm";
import { setupTestApp } from "../test-server";
import { createTestPrinter } from "./test-data/create-printer";
import { DITokens } from "@/container.tokens";
import { FarmAlert } from "@/entities/farm-alert.entity";
import { PrintJob } from "@/entities/print-job.entity";
import { PrinterFarmState } from "@/entities/printer-farm-state.entity";
import type { PrintTimeService } from "@/services/farm/print-time.service";
import type { TypeormService } from "@/services/typeorm/typeorm.service";

const HOUR = 3600_000;

describe("learned print times", () => {
  let service: PrintTimeService;
  let jobs: Repository<PrintJob>;
  let alerts: Repository<FarmAlert>;
  let printerId: number;
  const end = Date.now() - 24 * HOUR;

  /** Sliced at 10 hours, took 12 */
  const job = (over: Partial<PrintJob> = {}) =>
    jobs.save(
      jobs.create({
        printerId,
        fileName: "ORD-0040-1 Figurine.gcode",
        status: "COMPLETED",
        analysisState: "ANALYZED",
        startedAt: new Date(end - 12 * HOUR),
        endedAt: new Date(end),
        metadata: { gcodePrintTimeSeconds: 36_000 } as any,
        ...over,
      }),
    );
  const learned = () => {
    (service as any).cached = null;
    return service.learned();
  };

  beforeAll(async () => {
    const app = await setupTestApp(true);
    service = app.container.resolve(DITokens.printTimeService);
    const source = app.container.resolve<TypeormService>(DITokens.typeormService).getDataSource();
    jobs = source.getRepository(PrintJob);
    alerts = source.getRepository(FarmAlert);
    printerId = (await createTestPrinter(app.request)).id;
    await source.getRepository(PrinterFarmState).save({ printerId, printerModel: "Snapmaker U1" });
  });
  beforeEach(async () => {
    await jobs.clear();
    await alerts.clear();
  });
  afterEach(() => vi.restoreAllMocks());

  it("learns from finished prints, without the time they were paused", async () => {
    for (let i = 0; i < 5; i++) await job();
    expect(await learned()).toEqual({
      models: [{ model: "Snapmaker U1", factor: 1.2, prints: 5 }],
      figurineSeconds: 12 * 3600,
    });

    await alerts.save(
      alerts.create({
        key: `${printerId}:paused`,
        printerId,
        printerName: "U1",
        severity: "warning",
        kind: "print",
        title: "Paused",
        startedAt: new Date(end - 6 * HOUR),
        endedAt: new Date(end - 5 * HOUR),
      } as Partial<FarmAlert>),
    );
    expect(await learned()).toMatchObject({ models: [{ factor: 1.1 }], figurineSeconds: 11 * 3600 });
  });

  it("does not count failed prints, ones marked by hand, or times the printer itself guessed", async () => {
    for (let i = 0; i < 5; i++) {
      await job({ status: "FAILED" });
      await job({ statusReason: "Manually marked as completed by user" });
      await job({ analysisState: "FAILED", fileName: "BASE ORD-0040-1.gcode" });
    }
    expect(await learned()).toEqual({ models: [], figurineSeconds: null });
  });

  it("learns nothing, instead of failing, when the history cannot be read", async () => {
    vi.spyOn(jobs.constructor.prototype, "find").mockRejectedValue(new Error("locked"));
    expect(await learned()).toEqual({ models: [], figurineSeconds: null });
  });
});
