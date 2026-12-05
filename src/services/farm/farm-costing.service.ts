import type { Repository } from "typeorm";
import { TypeormService } from "@/services/typeorm/typeorm.service";
import { FarmCostSettings } from "@/entities/farm-cost-settings.entity";
import { PrinterFarmState } from "@/entities/printer-farm-state.entity";
import { PrintJob } from "@/entities/print-job.entity";
import { BadRequestException, NotFoundException } from "@/exceptions/runtime.exceptions";
import { calculateCost, type CostBreakdown, type CostRates } from "./cost-calculator";

export type CostSettingsInput = Partial<Omit<FarmCostSettings, "id">>;

export interface JobCostEstimate extends CostBreakdown {
  jobId: number;
  currency: string;
  /** "actual" uses the measured print time of a finished job, "estimate" the slicer estimate */
  timeSource: "actual" | "estimate";
}

/** Farm fork: farm-wide cost settings, per-printer rates and job cost/price estimates. */
export class FarmCostingService {
  private readonly settingsRepository: Repository<FarmCostSettings>;
  private readonly stateRepository: Repository<PrinterFarmState>;
  private readonly jobRepository: Repository<PrintJob>;

  constructor(typeormService: TypeormService) {
    const ds = typeormService.getDataSource();
    this.settingsRepository = ds.getRepository(FarmCostSettings);
    this.stateRepository = ds.getRepository(PrinterFarmState);
    this.jobRepository = ds.getRepository(PrintJob);
  }

  async getSettings(): Promise<FarmCostSettings> {
    const existing = await this.settingsRepository.findOneBy({ id: 1 });
    if (existing) return existing;
    return this.settingsRepository.save(this.settingsRepository.create({ id: 1 }));
  }

  async updateSettings(input: CostSettingsInput): Promise<FarmCostSettings> {
    const settings = await this.getSettings();
    Object.assign(settings, input, { id: 1 });
    return this.settingsRepository.save(settings);
  }

  async setPrinterRates(printerId: number, rates: { powerWatts?: number | null; machineHourlyRate?: number | null }) {
    let state = await this.stateRepository.findOneBy({ printerId });
    if (!state) state = this.stateRepository.create({ printerId, bedClear: false, autoDispatch: false });
    if (rates.powerWatts !== undefined) state.powerWatts = rates.powerWatts;
    if (rates.machineHourlyRate !== undefined) state.machineHourlyRate = rates.machineHourlyRate;
    return this.stateRepository.save(state);
  }

  async ratesFor(printerId?: number | null): Promise<CostRates & { currency: string }> {
    const s = await this.getSettings();
    const state = printerId ? await this.stateRepository.findOneBy({ printerId }) : null;
    return {
      currency: s.currency,
      filamentCostPerKg: s.filamentCostPerKg,
      electricityCostPerKwh: s.electricityCostPerKwh,
      labourCostPerPrint: s.labourCostPerPrint,
      failureMarkupPercent: s.failureMarkupPercent,
      profitMarginPercent: s.profitMarginPercent,
      powerWatts: state?.powerWatts ?? s.defaultPrinterPowerWatts,
      machineHourlyRate: state?.machineHourlyRate ?? s.defaultMachineHourlyRate,
    };
  }

  async estimate(input: { filamentGrams: number; printSeconds: number; quantity?: number; printerId?: number | null }) {
    const rates = await this.ratesFor(input.printerId);
    return { currency: rates.currency, ...calculateCost(input, rates) };
  }

  async estimateJob(jobId: number, printerId?: number | null): Promise<JobCostEstimate> {
    const job = await this.jobRepository.findOneBy({ id: jobId });
    if (!job) throw new NotFoundException(`Print job ${jobId} not found`);
    const grams = job.metadata?.totalFilamentUsedGrams ?? job.metadata?.filamentUsedGrams ?? null;
    const estimatedSeconds = job.metadata?.gcodePrintTimeSeconds ?? null;
    const actualSeconds =
      job.status === "COMPLETED" && job.startedAt && job.endedAt
        ? (new Date(job.endedAt).getTime() - new Date(job.startedAt).getTime()) / 1000
        : null;
    const seconds = actualSeconds && actualSeconds > 0 ? actualSeconds : estimatedSeconds;
    if (grams === null || seconds === null) {
      throw new BadRequestException("Job has no filament or print time metadata yet; analyse the file first");
    }
    const rates = await this.ratesFor(printerId ?? job.printerId);
    return {
      jobId,
      currency: rates.currency,
      timeSource: actualSeconds && actualSeconds > 0 ? "actual" : "estimate",
      ...calculateCost({ filamentGrams: grams, printSeconds: seconds }, rates),
    };
  }
}
