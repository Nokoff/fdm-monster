import { before, DELETE, GET, POST, PUT, route } from "awilix-express";
import type { Request, Response } from "express";
import { z } from "zod";
import { AppConstants } from "@/server.constants";
import { authenticate, authorizeRoles } from "@/middleware/authenticate";
import { ROLES } from "@/constants/authorization.constants";
import { validateInput } from "@/handlers/validators";
import { FarmDispatchService } from "@/services/farm/farm-dispatch.service";
import { FarmCostingService } from "@/services/farm/farm-costing.service";
import { calculateCost } from "@/services/farm/cost-calculator";
import { OrderForecastService } from "@/services/heartfelt/order-forecast.service";
import { LiveStatusService } from "@/services/farm/live-status.service";
import { FarmAlertService, SNOOZE_FOR } from "@/services/farm/farm-alert.service";
import { FarmPatternService } from "@/services/farm/farm-pattern.service";
import { WeeklyReportService } from "@/services/farm/weekly-report.service";
import { FarmRoundService } from "@/services/farm/farm-round.service";
import { FarmRepairService } from "@/services/farm/farm-repair.service";
import { DatabaseBackupService } from "@/services/farm/database-backup.service";
import { NextPrintService } from "@/services/heartfelt/next-print.service";
import { PowerLossResumeService } from "@/services/farm/power-loss-resume.service";
import { TangleResumeService } from "@/services/farm/tangle-resume.service";
import { DefectDetectionService } from "@/services/farm/defect-detection.service";
import { FilamentUnloader } from "@/services/farm/filament-unload";
import { PrinterCache } from "@/state/printer.cache";
import { MoonrakerType } from "@/services/printer-api.interface";
import { BadRequestException } from "@/exceptions/runtime.exceptions";

const idParam = z.object({ id: z.coerce.number().int().positive() });
const bedClearSchema = z.object({ clear: z.boolean(), reason: z.string().trim().max(200).optional() });
const settingsSchema = z.object({
  autoDispatch: z.boolean().optional(),
  minColours: z.number().int().min(1).max(64).nullable().optional(),
  maxColours: z.number().int().min(1).max(64).nullable().optional(),
  printerModel: z.string().trim().max(120).nullable().optional(),
});
const autoResumeSchema = z
  .object({ enabled: z.boolean().optional(), delaySeconds: z.number().int().min(0).max(600).optional() })
  .refine((v) => v.enabled !== undefined || v.delaySeconds !== undefined, "Send enabled or delaySeconds");
const alertSettingsSchema = z
  .object({
    lowUseBelow: z.number().int().min(0).max(100).optional(),
    lowUseMinutes: z.number().int().min(1).max(1440).optional(),
    remindMinutes: z.number().int().min(0).max(1440).optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), "Send lowUseBelow, lowUseMinutes or remindMinutes");
const alertId = z.string().trim().min(1).max(500);
const snoozeSchema = z.object({ id: alertId, for: z.enum(SNOOZE_FOR), reason: z.string().trim().min(1).max(200) });
const whatIfQuery = z.object({
  printerId: z.coerce.number().int().positive(),
  days: z.coerce.number().int().min(1).max(14),
  finishPrint: z.enum(["true", "false"]).default("false"),
});
const repairSchema = z
  .object({
    patternId: z.string().trim().min(1).max(200).optional(),
    printerId: z.number().int().positive().optional(),
    fix: z.string().trim().min(1).max(300),
  })
  .refine((v) => (v.patternId === undefined) !== (v.printerId === undefined), "Send patternId or printerId");
const unloadSchema = z.object({ extruders: z.array(z.number().int().min(0).max(15)).min(1).max(16) });
const tangleExtrudersSchema = z.object({ extruders: z.array(z.number().int().min(0).max(15)).max(16) });
const defectDetectionSchema = z
  .object({ enabled: z.boolean().optional(), spaghetti: z.boolean().optional(), bedCheck: z.boolean().optional() })
  .refine((v) => v.enabled !== undefined || v.spaghetti !== undefined || v.bedCheck !== undefined, {
    message: "Give enabled, spaghetti or bedCheck",
  });
const dayHours = { from: z.number().int().min(0).max(23), to: z.number().int().min(1).max(24) };
const startsFirst = (v: { from: number; to: number }) => v.from < v.to;
const endError = { message: "The end must be after the start", path: ["to"] };
const attendedHoursSchema = z
  .object({
    ...dayHours,
    days: z
      .record(z.enum(["0", "1", "2", "3", "4", "5", "6"]), z.object(dayHours).refine(startsFirst, endError).nullable())
      .refine((v) => Object.values(v).filter((d) => d === null).length < 7, "Keep at least one working day")
      .optional(),
    daysOff: z.array(z.string().date()).max(100).optional(),
  })
  .refine(startsFirst, endError);
const fromFileSchema = z.object({ fileStorageId: z.string().trim().min(1) });
const reorderSchema = z.object({ jobIds: z.array(z.number().int().positive()) });
const money = z.number().min(0).max(1_000_000);
const costSettingsSchema = z
  .object({
    currency: z.string().trim().min(1).max(8),
    filamentCostPerKg: money,
    electricityCostPerKwh: money,
    labourCostPerPrint: money,
    failureMarkupPercent: z.number().min(0).max(500),
    profitMarginPercent: z.number().min(0).max(1000),
    defaultPrinterPowerWatts: z.number().min(0).max(10_000),
    defaultMachineHourlyRate: money,
  })
  .partial();
const printerRatesSchema = z.object({
  powerWatts: z.number().min(0).max(10_000).nullable().optional(),
  machineHourlyRate: money.nullable().optional(),
});
const estimateSchema = z.object({
  filamentGrams: z.number().min(0).max(100_000),
  printSeconds: z
    .number()
    .min(0)
    .max(30 * 24 * 3600),
  quantity: z.number().int().min(1).max(10_000).optional(),
  printerId: z.number().int().positive().nullable().optional(),
});
const jobCostQuery = z.object({ printerId: z.coerce.number().int().positive().optional() });

/** Farm fork: bed-clear gate, auto-dispatch settings and the farm-wide job pool. */
@route(AppConstants.apiRoute + "/farm")
@before([authenticate(), authorizeRoles([ROLES.OPERATOR, ROLES.ADMIN])])
export class FarmController {
  constructor(
    private readonly farmDispatchService: FarmDispatchService,
    private readonly farmCostingService: FarmCostingService,
    private readonly liveStatusService: LiveStatusService,
    private readonly farmAlertService: FarmAlertService,
    private readonly powerLossResumeService: PowerLossResumeService,
    private readonly tangleResumeService: TangleResumeService,
    private readonly defectDetectionService: DefectDetectionService,
    private readonly printerCache: PrinterCache,
    private readonly orderForecastService: OrderForecastService,
    private readonly farmPatternService: FarmPatternService,
    private readonly weeklyReportService: WeeklyReportService,
    private readonly farmRoundService: FarmRoundService,
    private readonly nextPrintService: NextPrintService,
    private readonly databaseBackupService: DatabaseBackupService,
    private readonly farmRepairService: FarmRepairService,
  ) {}

  private readonly unloader = new FilamentUnloader();

  // ---- working hours ----------------------------------------------------------------------------

  /** The hours of the day (server time) someone can clear a bed and start a print */
  @GET()
  @route("/attended-hours")
  async getAttendedHours(_req: Request, res: Response) {
    res.send(await this.orderForecastService.attendedHours());
  }

  @PUT()
  @route("/attended-hours")
  async setAttendedHours(req: Request, res: Response) {
    const hours = await validateInput(req.body, attendedHoursSchema);
    res.send(await this.orderForecastService.setAttendedHours(hours));
  }

  // ---- live dashboard ---------------------------------------------------------------------------

  @GET()
  @route("/live")
  async live(_req: Request, res: Response) {
    res.send(await this.farmAlertService.listLive());
  }

  /** Everything that needs someone now, with since when, and when low utilisation counts as an alert */
  @GET()
  @route("/live/alerts")
  async liveAlerts(_req: Request, res: Response) {
    const [alerts, settings] = await Promise.all([
      this.farmAlertService.listOpen(),
      this.farmAlertService.getSettings(),
    ]);
    res.send({ alerts, settings });
  }

  @PUT()
  @route("/live/alerts")
  async setLiveAlerts(req: Request, res: Response) {
    const input = await validateInput(req.body, alertSettingsSchema);
    res.send({ settings: await this.farmAlertService.updateSettings(input) });
  }

  /** Puts an alert off on every screen, with why */
  @POST()
  @route("/live/alerts/snooze")
  async snoozeAlert(req: Request, res: Response) {
    const input = await validateInput(req.body, snoozeSchema);
    const by = req.user?.username?.trim() || null;
    res.send({ snooze: await this.farmAlertService.snooze(input.id, input.for, input.reason, by) });
  }

  @POST()
  @route("/live/alerts/unsnooze")
  async unsnoozeAlert(req: Request, res: Response) {
    const { id } = await validateInput(req.body, z.object({ id: alertId }));
    await this.farmAlertService.endSnooze(id);
    res.send({ snooze: null });
  }

  /** What keeps happening: repeated faults, and printers and products that fail more than the rest. Staff only. */
  @GET()
  @route("/live/patterns")
  async livePatterns(_req: Request, res: Response) {
    res.send({ patterns: await this.farmPatternService.list() });
  }

  /** This week so far and last week: orders in time, prints, and what the printers' time went to. Staff only. */
  @GET()
  @route("/live/week")
  async liveWeek(_req: Request, res: Response) {
    const [current, last] = await this.weeklyReportService.weeks(0);
    res.send({ current, last });
  }

  /** The best time today for one visit to the printers; null when a visit would not free two */
  @GET()
  @route("/live/round")
  async liveRound(_req: Request, res: Response) {
    res.send({ round: await this.farmRoundService.best() });
  }

  /** What each printer prints today, one after the other, and the spools to change before each print. Staff only. */
  @GET()
  @route("/live/day")
  async liveDay(_req: Request, res: Response) {
    res.send(await this.nextPrintService.dayPlan());
  }

  /** How much room the printers have in the coming 7 days, per model. Staff only. */
  @GET()
  @route("/live/ahead")
  async liveAhead(_req: Request, res: Response) {
    res.send(await this.orderForecastService.weekAhead());
  }

  /** Which orders would be late if a printer were out for some days. Only works it out. Staff only. */
  @GET()
  @route("/live/what-if")
  async liveWhatIf(req: Request, res: Response) {
    const query = await validateInput(req.query, whatIfQuery);
    res.send(await this.orderForecastService.whatIf({ ...query, finishPrint: query.finishPrint === "true" }));
  }

  /** The filament the open orders still need, per colour. Staff only. */
  @GET()
  @route("/live/filament")
  async liveFilament(_req: Request, res: Response) {
    res.send(await this.nextPrintService.filamentNeed());
  }

  /** What was repaired, newest first, and whether the problem stayed away. Staff only. */
  @GET()
  @route("/repairs")
  async listRepairs(_req: Request, res: Response) {
    res.send({ repairs: await this.farmRepairService.list() });
  }

  @POST()
  @route("/repairs")
  async addRepair(req: Request, res: Response) {
    const input = await validateInput(req.body, repairSchema);
    res.send(await this.farmRepairService.add(input));
  }

  @DELETE()
  @route("/repairs/:id")
  async removeRepair(req: Request, res: Response) {
    const { id } = await validateInput(req.params, idParam);
    await this.farmRepairService.remove(id);
    res.status(204).send();
  }

  /** The nightly copies of the database, newest first */
  @GET()
  @route("/backups")
  @before([authorizeRoles([ROLES.ADMIN])])
  async backups(_req: Request, res: Response) {
    const { folder, keep } = this.databaseBackupService;
    const failure = this.databaseBackupService.failing();
    res.send({ folder, keep, backups: await this.databaseBackupService.list(), error: failure?.error ?? null });
  }

  @GET()
  @route("/live/:id/thumbnail")
  async liveThumbnail(req: Request, res: Response) {
    const { id } = await validateInput(req.params, idParam);
    const { contentType, body } = await this.liveStatusService.thumbnail(id);
    res.set({ "Content-Type": contentType, "Cache-Control": "private, max-age=60" });
    res.send(body);
  }

  /** Live page: unload the toolheads whose spools the next print swaps (Klipper printers, e.g. the Snapmaker U1) */
  @POST()
  @route("/live/:id/unload")
  async unloadFilaments(req: Request, res: Response) {
    const { id } = await validateInput(req.params, idParam);
    const { extruders } = await validateInput(req.body, unloadSchema);
    const printer = await this.printerCache.getCachedPrinterOrThrowAsync(id);
    if (printer.printerType !== MoonrakerType) {
      throw new BadRequestException(
        `${printer.name} cannot unload from here: only Klipper printers (Snapmaker U1) can`,
      );
    }
    const login = await this.printerCache.getLoginDtoAsync(id);
    res.send(
      await this.unloader.unload(
        { printerId: id, name: printer.name, printerURL: login.printerURL, apiKey: login.apiKey },
        extruders,
      ),
    );
  }

  /** Live page switch: restart Klipper and resume the saved print after a power cut */
  @GET()
  @route("/live/power-loss-resume")
  async getPowerLossResume(_req: Request, res: Response) {
    res.send(await this.powerLossResumeService.getStatus());
  }

  @PUT()
  @route("/live/power-loss-resume")
  async setPowerLossResume(req: Request, res: Response) {
    const input = await validateInput(req.body, autoResumeSchema);
    res.send(await this.powerLossResumeService.update(input));
  }

  /** Live page switch: resume prints paused by false filament tangle alerts on chosen toolheads */
  @GET()
  @route("/live/tangle-resume")
  async getTangleResume(_req: Request, res: Response) {
    res.send(await this.tangleResumeService.getStatus("tangle"));
  }

  @PUT()
  @route("/live/tangle-resume")
  async setTangleResume(req: Request, res: Response) {
    const input = await validateInput(req.body, autoResumeSchema);
    res.send(await this.tangleResumeService.update("tangle", input));
  }

  @PUT()
  @route("/live/tangle-resume/printers/:id")
  async setTanglePrinter(req: Request, res: Response) {
    const { id } = await validateInput(req.params, idParam);
    const { extruders } = await validateInput(req.body, tangleExtrudersSchema);
    res.send(await this.tangleResumeService.setPrinterExtruders("tangle", id, extruders));
  }

  /** Live page switch: resume prints paused by the U1 feeder's false wheel_speed fault on chosen toolheads */
  @GET()
  @route("/live/feeder-resume")
  async getFeederResume(_req: Request, res: Response) {
    res.send(await this.tangleResumeService.getStatus("feeder"));
  }

  @PUT()
  @route("/live/feeder-resume")
  async setFeederResume(req: Request, res: Response) {
    const input = await validateInput(req.body, autoResumeSchema);
    res.send(await this.tangleResumeService.update("feeder", input));
  }

  @PUT()
  @route("/live/feeder-resume/printers/:id")
  async setFeederPrinter(req: Request, res: Response) {
    const { id } = await validateInput(req.params, idParam);
    const { extruders } = await validateInput(req.body, tangleExtrudersSchema);
    res.send(await this.tangleResumeService.setPrinterExtruders("feeder", id, extruders));
  }

  /** Live page: the Snapmaker U1's camera AI checks (spaghetti, clear bed), read from and set on each printer */
  @GET()
  @route("/live/ai-detection")
  async getAiDetection(_req: Request, res: Response) {
    res.send(await this.defectDetectionService.getStatus());
  }

  @PUT()
  @route("/live/ai-detection/printers/:id")
  async setAiDetection(req: Request, res: Response) {
    const { id } = await validateInput(req.params, idParam);
    const change = await validateInput(req.body, defectDetectionSchema);
    res.send(await this.defectDetectionService.setPrinter(id, change));
  }

  // ---- costing ----------------------------------------------------------------------------------

  @GET()
  @route("/costing/settings")
  async getCostSettings(_req: Request, res: Response) {
    res.send(await this.farmCostingService.getSettings());
  }

  @PUT()
  @route("/costing/settings")
  @before([authorizeRoles([ROLES.ADMIN])])
  async updateCostSettings(req: Request, res: Response) {
    const input = await validateInput(req.body, costSettingsSchema);
    res.send(await this.farmCostingService.updateSettings(input));
  }

  @PUT()
  @route("/costing/printers/:id")
  @before([authorizeRoles([ROLES.ADMIN])])
  async updatePrinterRates(req: Request, res: Response) {
    const { id } = await validateInput(req.params, idParam);
    const rates = await validateInput(req.body, printerRatesSchema);
    const state = await this.farmCostingService.setPrinterRates(id, rates);
    res.send({ printerId: state.printerId, powerWatts: state.powerWatts, machineHourlyRate: state.machineHourlyRate });
  }

  @GET()
  @route("/costing/printers/:id")
  async getPrinterRates(req: Request, res: Response) {
    const { id } = await validateInput(req.params, idParam);
    res.send(await this.farmCostingService.ratesFor(id));
  }

  @POST()
  @route("/costing/estimate")
  async estimate(req: Request, res: Response) {
    const input = await validateInput(req.body, estimateSchema);
    res.send(await this.farmCostingService.estimate(input));
  }

  @GET()
  @route("/costing/jobs/:id")
  async jobCost(req: Request, res: Response) {
    const { id } = await validateInput(req.params, idParam);
    const { printerId } = await validateInput(req.query, jobCostQuery);
    res.send(await this.farmCostingService.estimateJob(id, printerId));
  }

  // ---- printers ---------------------------------------------------------------------------------

  @GET()
  @route("/printers")
  async listPrinters(_req: Request, res: Response) {
    res.send(await this.farmDispatchService.listStatus());
  }

  @PUT()
  @route("/printers/:id")
  async updatePrinter(req: Request, res: Response) {
    const { id } = await validateInput(req.params, idParam);
    const settings = await validateInput(req.body, settingsSchema);
    res.send(await this.farmDispatchService.updateSettings(id, settings));
  }

  @POST()
  @route("/printers/:id/bed-clear")
  async setBedClear(req: Request, res: Response) {
    const { id } = await validateInput(req.params, idParam);
    const { clear, reason } = await validateInput(req.body, bedClearSchema);
    res.send(await this.farmDispatchService.setBedClear(id, clear, reason));
  }

  @GET()
  @route("/pool")
  async listPool(_req: Request, res: Response) {
    const jobs = await this.farmDispatchService.listPool();
    const rates = await this.farmCostingService.ratesFor(null);
    res.send(
      jobs.map((j) => {
        const seconds = j.metadata?.gcodePrintTimeSeconds ?? null;
        const grams = j.metadata?.totalFilamentUsedGrams ?? j.metadata?.filamentUsedGrams ?? null;
        const cost =
          seconds !== null && grams !== null
            ? calculateCost({ filamentGrams: grams, printSeconds: seconds }, rates)
            : null;
        return {
          id: j.id,
          fileName: j.fileName,
          queuePosition: j.queuePosition,
          printerModel: (j.metadata as any)?.printerModel ?? null,
          estimatedTimeSeconds: seconds,
          filamentGrams: grams,
          currency: rates.currency,
          estimatedCost: cost?.totalCost ?? null,
          suggestedPrice: cost?.price ?? null,
          createdAt: j.createdAt,
        };
      }),
    );
  }

  @POST()
  @route("/pool/from-file")
  async addFileToPool(req: Request, res: Response) {
    const { fileStorageId } = await validateInput(req.body, fromFileSchema);
    const job = await this.farmDispatchService.addFileToPool(fileStorageId);
    res.send({ id: job.id, fileName: job.fileName, status: job.status, queuePosition: job.queuePosition });
  }

  @POST()
  @route("/pool/reorder")
  async reorderPool(req: Request, res: Response) {
    const { jobIds } = await validateInput(req.body, reorderSchema);
    await this.farmDispatchService.reorderPool(jobIds);
    res.send();
  }

  @POST()
  @route("/pool/:id")
  async moveToPool(req: Request, res: Response) {
    const { id } = await validateInput(req.params, idParam);
    const job = await this.farmDispatchService.moveJobToPool(id);
    res.send({ id: job.id, status: job.status, queuePosition: job.queuePosition });
  }

  @DELETE()
  @route("/pool/:id")
  async removeFromPool(req: Request, res: Response) {
    const { id } = await validateInput(req.params, idParam);
    await this.farmDispatchService.removeFromPool(id);
    res.status(204).send();
  }

  @POST()
  @route("/dispatch")
  async dispatchNow(_req: Request, res: Response) {
    res.send(await this.farmDispatchService.dispatchReadyPrinters());
  }
}
