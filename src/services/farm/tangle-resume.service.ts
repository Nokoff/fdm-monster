import type { Repository } from "typeorm";
import { TypeormService } from "@/services/typeorm/typeorm.service";
import type { ILoggerFactory } from "@/handlers/logger-factory";
import type { LoggerService } from "@/handlers/logger";
import { PrinterCache } from "@/state/printer.cache";
import { MoonrakerType } from "@/services/printer-api.interface";
import { NotFoundException } from "@/exceptions/runtime.exceptions";
import { PrinterFarmState } from "@/entities/printer-farm-state.entity";
import { PowerLossResumeService } from "./power-loss-resume.service";
import { type TangleEvent, TangleResumer } from "./tangle-resume";

export interface TanglePrinterSetting {
  printerId: number;
  name: string;
  /** Toolhead indexes (extruder[N]) whose tangle alerts are auto-resumed */
  extruders: number[];
}

export interface TangleResumeStatus {
  enabled: boolean;
  printers: TanglePrinterSetting[];
  /** Most recent actions, newest first */
  events: TangleEvent[];
}

const MAX_EVENTS = 20;

export function parseExtruders(value: string | null | undefined): number[] {
  return [
    ...new Set(
      (value ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter((s) => /^\d+$/.test(s))
        .map(Number),
    ),
  ].sort((a, b) => a - b);
}

/** Farm fork: the Live page's "auto-resume false tangle alerts" switch, per-printer toolheads, and its watcher. */
export class TangleResumeService {
  private readonly logger: LoggerService;
  private readonly stateRepository: Repository<PrinterFarmState>;
  private readonly events: TangleEvent[] = [];
  private readonly lastError = new Map<number, string>();
  resumer = new TangleResumer();

  constructor(
    loggerFactory: ILoggerFactory,
    typeormService: TypeormService,
    private readonly printerCache: PrinterCache,
    private readonly powerLossResumeService: PowerLossResumeService,
  ) {
    this.logger = loggerFactory(TangleResumeService.name);
    this.stateRepository = typeormService.getDataSource().getRepository(PrinterFarmState);
  }

  async getStatus(): Promise<TangleResumeStatus> {
    const settings = await this.powerLossResumeService.getSettings();
    const printers = (await this.printerCache.listCachedPrinters(true)).filter((p) => p.printerType === MoonrakerType);
    const states = new Map((await this.stateRepository.find()).map((s) => [s.printerId, s]));
    return {
      enabled: settings.tangleAutoResume,
      printers: printers.map((p) => ({
        printerId: p.id,
        name: p.name,
        extruders: parseExtruders(states.get(p.id)?.tangleResumeExtruders),
      })),
      events: [...this.events],
    };
  }

  async setEnabled(enabled: boolean): Promise<TangleResumeStatus> {
    await this.powerLossResumeService.updateSettings({ tangleAutoResume: enabled });
    this.logger.log(`Auto-resume of tangle alerts switched ${enabled ? "on" : "off"}`);
    return this.getStatus();
  }

  async setPrinterExtruders(printerId: number, extruders: number[]): Promise<TangleResumeStatus> {
    const printer = (await this.printerCache.listCachedPrinters(true)).find((p) => p.id === printerId);
    if (!printer || printer.printerType !== MoonrakerType) {
      throw new NotFoundException(`Moonraker printer ${printerId} not found`);
    }
    let state = await this.stateRepository.findOneBy({ printerId });
    if (!state) state = this.stateRepository.create({ printerId, bedClear: false, autoDispatch: false });
    const list = parseExtruders(extruders.join(","));
    state.tangleResumeExtruders = list.length ? list.join(",") : null;
    await this.stateRepository.save(state);
    this.logger.log(
      `${printer.name}: tangle alerts auto-resumed on ${list.length ? list.map((n) => `T${n}`).join(", ") : "no toolheads"}`,
    );
    return this.getStatus();
  }

  /** Called by the periodic task: checks every enabled Moonraker printer with chosen toolheads. */
  async checkAll(): Promise<TangleEvent[]> {
    if (!(await this.powerLossResumeService.getSettings()).tangleAutoResume) return [];
    const states = (await this.stateRepository.find()).filter((s) => s.tangleResumeExtruders);
    if (!states.length) return [];
    const printers = new Map(
      (await this.printerCache.listCachedPrinters(true))
        .filter((p) => p.enabled && p.printerType === MoonrakerType)
        .map((p) => [p.id, p]),
    );
    const done: TangleEvent[] = [];
    for (const state of states) {
      const printer = printers.get(state.printerId);
      if (!printer) continue;
      try {
        const login = await this.printerCache.getLoginDtoAsync(printer.id);
        const event = await this.resumer.check(
          { printerId: printer.id, name: printer.name, printerURL: login.printerURL, apiKey: login.apiKey },
          parseExtruders(state.tangleResumeExtruders),
        );
        this.lastError.delete(printer.id);
        if (event) {
          this.record(event);
          done.push(event);
        }
      } catch (e) {
        const message = (e as Error).message;
        if (this.lastError.get(printer.id) !== message) {
          this.logger.debug(`Tangle check for ${printer.name} failed: ${message}`);
          this.lastError.set(printer.id, message);
        }
      }
    }
    return done;
  }

  private record(event: TangleEvent) {
    const log = event.action === "gave-up" ? this.logger.warn.bind(this.logger) : this.logger.log.bind(this.logger);
    log(`${event.printerName}: ${event.message}`);
    this.events.unshift(event);
    this.events.length = Math.min(this.events.length, MAX_EVENTS);
  }
}
