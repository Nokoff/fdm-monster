import type { Repository } from "typeorm";
import { setupTestApp } from "../test-server";
import { createTestPrinter } from "./test-data/create-printer";
import { AppConstants } from "@/server.constants";
import { DITokens } from "@/container.tokens";
import { FarmAlert } from "@/entities/farm-alert.entity";
import { PrintJob } from "@/entities/print-job.entity";
import type { FarmPatternService } from "@/services/farm/farm-pattern.service";
import type { FarmSummaryService } from "@/services/farm/farm-summary.service";
import type { LiveStatusService } from "@/services/farm/live-status.service";
import type { TypeormService } from "@/services/typeorm/typeorm.service";

const DAY = 24 * 3600_000;

describe("farm patterns", () => {
  let app: Awaited<ReturnType<typeof setupTestApp>>;
  let service: FarmPatternService;
  let alerts: Repository<FarmAlert>;
  let jobs: Repository<PrintJob>;
  let printerId: number;
  const url = `${AppConstants.apiRoute}/farm/live/patterns`;

  const fault = (at: number, detail = "Heater fault") =>
    alerts.save(
      alerts.create({
        key: `${printerId}:error:${detail}`,
        printerId,
        printerName: "Old name",
        severity: "critical",
        kind: "hardware",
        title: "Printer error",
        detail,
        startedAt: new Date(at),
        endedAt: new Date(at + 600_000),
      }),
    );

  beforeAll(async () => {
    app = await setupTestApp(true);
    service = app.container.resolve(DITokens.farmPatternService);
    const source = app.container.resolve<TypeormService>(DITokens.typeormService).getDataSource();
    alerts = source.getRepository(FarmAlert);
    jobs = source.getRepository(PrintJob);
    printerId = (await createTestPrinter(app.request)).id;
  });
  beforeEach(async () => {
    await alerts.clear();
    await jobs.clear();
    (service as any).cached = null;
  });
  afterEach(() => vi.restoreAllMocks());

  it("gives what keeps happening, and nothing when nothing does", async () => {
    expect((await app.request.get(url).expect(200)).body).toEqual({ patterns: [] });
    for (const d of [1, 2, 3]) await fault(Date.now() - d * DAY);
    // Worked out again only after a while
    expect((await app.request.get(url).expect(200)).body).toEqual({ patterns: [] });
    (service as any).cached = null;
    const { patterns } = (await app.request.get(url).expect(200)).body;
    expect(patterns).toMatchObject([
      { printerId, printerName: "testPrinter 123", title: "testPrinter 123: Heater fault", times: 3, trend: null },
    ]);
  });

  it("compares with the days before once the history goes back that far, and joins the failed prints", async () => {
    const now = new Date(2026, 0, 29, 12).getTime();
    for (const d of [1, 2, 3, 40]) await fault(now - d * DAY);
    const endedAt = new Date(now - DAY);
    await jobs.save(
      jobs.create({
        printerId,
        fileName: "a.gcode",
        status: "FAILED",
        statusReason: "Heater fault",
        startedAt: new Date(now - DAY - 3600_000),
        endedAt,
      }),
    );
    expect(await service.list(now)).toMatchObject([{ times: 3, minutesLost: 90, trend: "worse" }]);
  });

  it("tries again after an error instead of keeping it", async () => {
    vi.spyOn(alerts, "findBy").mockRejectedValueOnce(new Error("busy"));
    (service as any).alerts = alerts;
    await expect(service.list()).rejects.toThrow("busy");
    expect(await service.list()).toEqual([]);
  });

  it("is in Monday's morning summary, which goes out without it when it fails", async () => {
    const monday = new Date(2026, 0, 26, 7).getTime();
    for (const d of [1, 2, 3]) await fault(monday - d * DAY);
    const printer = { printerId, name: "P1", enabled: true, online: true, state: "printing", remainingSeconds: null };
    vi.spyOn(app.container.resolve<LiveStatusService>(DITokens.liveStatusService), "listLive").mockResolvedValue([
      { ...printer, filaments: [], order: null, lastPrint: null } as any,
    ]);
    const summary = app.container.resolve<FarmSummaryService>(DITokens.farmSummaryService);
    const list = vi.spyOn(service, "list");
    expect((await summary.message("morning", monday, monday))!.body).toMatch(
      /^Keeps happening:\n• testPrinter 123: Heater fault: 3 times in 14 days, last Sun 07:00, 30 min lost$/,
    );
    await summary.message("evening", monday, monday);
    await summary.message("morning", monday + DAY, monday + DAY);
    expect(list).toHaveBeenCalledTimes(1);
    list.mockRejectedValue(new Error("busy"));
    expect((await summary.message("morning", monday, monday))!.body).not.toContain("Keeps happening");
  });
});
