import { In, IsNull, Not, type Repository } from "typeorm";
import EventEmitter2 from "eventemitter2";
import { TypeormService } from "@/services/typeorm/typeorm.service";
import { PrinterFarmState } from "@/entities/printer-farm-state.entity";
import { PrintJob } from "@/entities/print-job.entity";
import type { ILoggerFactory } from "@/handlers/logger-factory";
import type { LoggerService } from "@/handlers/logger";
import { PrinterCache } from "@/state/printer.cache";
import { PrintQueueService } from "@/services/print-queue.service";
import { PrintJobService } from "@/services/orm/print-job.service";
import { FileStorageService } from "@/services/file-storage.service";
import { BadRequestException, NotFoundException } from "@/exceptions/runtime.exceptions";
import { poolJobFits } from "./printer-model.util";

export const BUSY_STATUSES = ["PRINTING", "PAUSED"];

export interface FarmPrinterStatus {
  printerId: number;
  name: string;
  printerType: number;
  enabled: boolean;
  connected: boolean;
  connectionIssue?: string;
  busy: boolean;
  bedClear: boolean;
  autoDispatch: boolean;
  /** Colour range set on the Farm page (null = no limit) */
  minColours: number | null;
  maxColours: number | null;
  printerModel: string | null;
  bedStateChangedAt: Date | null;
  bedStateReason: string | null;
  queuedJobs: number;
  matchingPoolJobs: number;
  /** Why the dispatcher would skip this printer right now, or null when it is ready */
  blockedReason: string | null;
}

export interface DispatchResult {
  printerId: number;
  jobId: number;
  fileName: string;
  source: "printer-queue" | "farm-pool";
}

/** "Bed cleared" pressed on the wrong printer can be taken back this long before anything is sent to it */
const BED_CLEAR_UNDO_MS = 15_000;

/**
 * Farm fork auto-dispatch. A printer receives its next job only when:
 *   auto-dispatch is on, the operator confirmed the bed is clear, it is enabled and connected,
 *   and no job is printing/paused on it.
 * Jobs come from the printer's own queue first, then from the farm pool (unassigned queued jobs)
 * when the file was sliced for this printer's model. Dispatching (and any print start/finish/failure)
 * clears the bed-clear flag, so nothing starts on a used bed without a person confirming it.
 */
export class FarmDispatchService {
  private readonly logger: LoggerService;
  private readonly stateRepository: Repository<PrinterFarmState>;
  private readonly jobRepository: Repository<PrintJob>;
  private dispatching = false;

  constructor(
    loggerFactory: ILoggerFactory,
    typeormService: TypeormService,
    eventEmitter2: EventEmitter2,
    private readonly printerCache: PrinterCache,
    private readonly printQueueService: PrintQueueService,
    private readonly printJobService: PrintJobService,
    private readonly fileStorageService: FileStorageService,
  ) {
    this.logger = loggerFactory(FarmDispatchService.name);
    this.stateRepository = typeormService.getDataSource().getRepository(PrinterFarmState);
    this.jobRepository = typeormService.getDataSource().getRepository(PrintJob);

    const bedUsed = (reason: string) => (e: { printerId: number }) =>
      this.markBedUsed(e.printerId, reason).catch((err) =>
        this.logger.error(`Could not update bed state for printer ${e.printerId}: ${(err as Error).message}`),
      );
    eventEmitter2.on("printJob.started", bedUsed("Print started"));
    eventEmitter2.on("printJob.completed", bedUsed("Print finished"));
    eventEmitter2.on("printJob.failed", bedUsed("Print failed"));
    eventEmitter2.on("printJob.cancelled", bedUsed("Print cancelled"));
  }

  // ---- printer state ----------------------------------------------------------------------------

  async getState(printerId: number): Promise<PrinterFarmState> {
    await this.printerCache.getCachedPrinterOrThrowAsync(printerId);
    const existing = await this.stateRepository.findOneBy({ printerId });
    if (existing) return existing;
    return this.stateRepository.save(
      this.stateRepository.create({ printerId, bedClear: false, autoDispatch: false, printerModel: null }),
    );
  }

  async setBedClear(printerId: number, clear: boolean, reason?: string): Promise<PrinterFarmState> {
    const state = await this.getState(printerId);
    if (clear && (await this.isBusy(printerId))) {
      throw new BadRequestException("Printer is busy; the bed cannot be marked clear during a print");
    }
    state.bedClear = clear;
    state.bedStateChangedAt = new Date();
    state.bedStateReason = reason ?? (clear ? "Marked clear by operator" : "Marked not clear by operator");
    return this.stateRepository.save(state);
  }

  async updateSettings(
    printerId: number,
    settings: {
      autoDispatch?: boolean;
      minColours?: number | null;
      maxColours?: number | null;
      printerModel?: string | null;
    },
  ): Promise<PrinterFarmState> {
    const state = await this.getState(printerId);
    if (settings.autoDispatch !== undefined) state.autoDispatch = settings.autoDispatch;
    if (settings.minColours !== undefined) state.minColours = settings.minColours || null;
    if (settings.maxColours !== undefined) state.maxColours = settings.maxColours || null;
    if (state.minColours && state.maxColours && state.minColours > state.maxColours) {
      throw new BadRequestException("The colour range's first number must not be above the last");
    }
    if (settings.printerModel !== undefined) state.printerModel = settings.printerModel?.trim() || null;
    return this.stateRepository.save(state);
  }

  async markBedUsed(printerId: number, reason: string) {
    const state = await this.stateRepository.findOneBy({ printerId });
    if (!state) {
      await this.stateRepository.save(
        this.stateRepository.create({
          printerId,
          bedClear: false,
          autoDispatch: false,
          printerModel: null,
          bedStateChangedAt: new Date(),
          bedStateReason: reason,
        }),
      );
      return;
    }
    state.bedClear = false;
    state.bedStateChangedAt = new Date();
    state.bedStateReason = reason;
    await this.stateRepository.save(state);
  }

  async listStatus(): Promise<FarmPrinterStatus[]> {
    const printers = await this.printerCache.listCachedPrinters(true);
    const states = new Map((await this.stateRepository.find()).map((s) => [s.printerId, s]));
    const pool = await this.listPool();
    const result: FarmPrinterStatus[] = [];
    for (const printer of printers) {
      const state = states.get(printer.id);
      const { connected, reason } = this.printQueueService.isPrinterConnected(printer.id);
      const busy = await this.isBusy(printer.id);
      const queuedJobs = await this.jobRepository.count({ where: { printerId: printer.id, status: "QUEUED" } });
      const matchingPoolJobs = pool.filter((j) =>
        poolJobFits(j.metadata, {
          printerModel: state?.printerModel,
          minColours: state?.minColours,
          maxColours: state?.maxColours,
        }),
      ).length;
      const status: FarmPrinterStatus = {
        printerId: printer.id,
        name: printer.name,
        printerType: printer.printerType,
        enabled: printer.enabled,
        connected,
        connectionIssue: connected ? undefined : reason,
        busy,
        bedClear: state?.bedClear ?? false,
        autoDispatch: state?.autoDispatch ?? false,
        minColours: state?.minColours ?? null,
        maxColours: state?.maxColours ?? null,
        printerModel: state?.printerModel ?? null,
        bedStateChangedAt: state?.bedStateChangedAt ?? null,
        bedStateReason: state?.bedStateReason ?? null,
        queuedJobs,
        matchingPoolJobs,
        blockedReason: null,
      };
      status.blockedReason = this.blockedReason(status);
      result.push(status);
    }
    return result;
  }

  blockedReason(
    s: Pick<FarmPrinterStatus, "autoDispatch" | "enabled" | "connected" | "busy" | "bedClear">,
  ): string | null {
    if (!s.autoDispatch) return "Auto-dispatch is off";
    if (!s.enabled) return "Printer is disabled";
    if (!s.connected) return "Printer is not connected";
    if (s.busy) return "Printer is busy";
    if (!s.bedClear) return "Waiting for the bed to be cleared";
    return null;
  }

  // ---- farm pool --------------------------------------------------------------------------------

  async listPool(): Promise<PrintJob[]> {
    return this.jobRepository.find({
      where: { printerId: IsNull(), status: "QUEUED" },
      order: { queuePosition: "ASC", createdAt: "ASC" },
    });
  }

  /** Creates an unassigned job from an analysed file in storage and appends it to the farm pool. */
  async addFileToPool(fileStorageId: string): Promise<PrintJob> {
    if (!(await this.fileStorageService.fileExists(fileStorageId))) {
      throw new NotFoundException("File not found in storage");
    }
    const metadata = await this.fileStorageService.loadMetadata(fileStorageId);
    if (!metadata) throw new BadRequestException("File has no metadata. Please analyze the file first.");

    const job = await this.printJobService.createPendingJob(
      null as unknown as number,
      metadata._originalFileName || metadata.fileName || "Unknown",
      metadata,
    );
    job.fileStorageId = fileStorageId;
    job.fileHash = metadata._fileHash;
    job.analysisState = "ANALYZED";
    job.analyzedAt = new Date();
    if (metadata.fileFormat) job.fileFormat = metadata.fileFormat;
    job.status = "QUEUED";
    job.queuePosition = (await this.maxPoolPosition()) + 1;
    return this.jobRepository.save(job);
  }

  async moveJobToPool(jobId: number): Promise<PrintJob> {
    const job = await this.jobRepository.findOneBy({ id: jobId });
    if (!job) throw new NotFoundException(`Print job ${jobId} not found`);
    if (BUSY_STATUSES.includes(job.status)) throw new BadRequestException("Cannot move a running job to the pool");
    if (!job.fileStorageId) throw new BadRequestException("Job has no stored file and cannot be dispatched");
    job.printerId = null;
    job.printerName = null;
    job.status = "QUEUED";
    job.queuePosition = (await this.maxPoolPosition()) + 1;
    return this.jobRepository.save(job);
  }

  async removeFromPool(jobId: number): Promise<void> {
    const job = await this.jobRepository.findOneBy({ id: jobId, printerId: IsNull() });
    if (!job) throw new NotFoundException(`Job ${jobId} is not in the farm pool`);
    job.status = "PENDING";
    job.queuePosition = null;
    await this.jobRepository.save(job);
  }

  async reorderPool(jobIds: number[]): Promise<void> {
    for (let i = 0; i < jobIds.length; i++) {
      await this.jobRepository.update({ id: jobIds[i], printerId: IsNull() }, { queuePosition: i });
    }
  }

  // ---- dispatch ---------------------------------------------------------------------------------

  /**
   * One dispatch pass over all printers. Safe to call concurrently: overlapping passes are skipped.
   * An automatic pass leaves out beds marked clear a moment ago, so that a mistake can still be undone.
   */
  async dispatchReadyPrinters({ automatic = false } = {}): Promise<DispatchResult[]> {
    if (this.dispatching) return [];
    this.dispatching = true;
    const results: DispatchResult[] = [];
    try {
      const candidates = await this.stateRepository.find({ where: { autoDispatch: true, bedClear: true } });
      for (const state of candidates) {
        const clearFor = Date.now() - (state.bedStateChangedAt?.getTime() ?? 0);
        // A negative age means the clock was set back: do not wait for it to catch up
        if (automatic && clearFor >= 0 && clearFor < BED_CLEAR_UNDO_MS) continue;
        try {
          const result = await this.dispatchToPrinter(state);
          if (result) results.push(result);
        } catch (e) {
          this.logger.error(`Dispatch to printer ${state.printerId} failed: ${(e as Error).message}`);
        }
      }
    } finally {
      this.dispatching = false;
    }
    return results;
  }

  private async dispatchToPrinter(state: PrinterFarmState): Promise<DispatchResult | null> {
    const printer = await this.printerCache.getCachedPrinterOrThrowAsync(state.printerId).catch(() => null);
    if (!printer?.enabled) return null;
    if (!this.printQueueService.isPrinterConnected(state.printerId).connected) return null;
    if (await this.isBusy(state.printerId)) return null;

    let source: DispatchResult["source"] = "printer-queue";
    // A job without a stored file cannot be sent; it must not hold up the ones behind it
    let job = await this.jobRepository.findOne({
      where: {
        printerId: state.printerId,
        status: "QUEUED",
        queuePosition: Not(IsNull()),
        fileStorageId: Not(IsNull()),
      },
      order: { queuePosition: "ASC" },
    });
    if (!job) {
      source = "farm-pool";
      job = (await this.listPool()).find((j) => j.fileStorageId && poolJobFits(j.metadata, state)) ?? null;
      if (!job) return null;
      job.printerId = state.printerId;
      job.printerName = printer.name;
      await this.jobRepository.save(job);
    }
    // Fail closed: the bed is considered used from the moment we send a job
    await this.markBedUsed(state.printerId, `Dispatched job ${job.id}`);
    await this.printQueueService.submitToPrinter(state.printerId, job.id);
    this.logger.log(`Auto-dispatched job ${job.id} (${job.fileName}) to printer ${state.printerId} from ${source}`);
    return { printerId: state.printerId, jobId: job.id, fileName: job.fileName, source };
  }

  private async isBusy(printerId: number): Promise<boolean> {
    return (await this.jobRepository.count({ where: { printerId, status: In(BUSY_STATUSES) } })) > 0;
  }

  private async maxPoolPosition(): Promise<number> {
    const last = await this.jobRepository.findOne({
      where: { printerId: IsNull(), status: "QUEUED", queuePosition: Not(IsNull()) },
      order: { queuePosition: "DESC" },
    });
    return last?.queuePosition ?? -1;
  }
}
