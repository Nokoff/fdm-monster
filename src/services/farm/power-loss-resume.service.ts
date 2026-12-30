import type { Repository } from "typeorm";
import { TypeormService } from "@/services/typeorm/typeorm.service";
import type { ILoggerFactory } from "@/handlers/logger-factory";
import type { LoggerService } from "@/handlers/logger";
import { PrinterCache } from "@/state/printer.cache";
import { MoonrakerType } from "@/services/printer-api.interface";
import { FarmLiveSettings } from "@/entities/farm-live-settings.entity";
import { type PowerLossEvent, PowerLossResumer } from "./power-loss-resume";

export interface PowerLossResumeStatus {
  enabled: boolean;
  /** Seconds to wait before acting */
  delaySeconds: number;
  /** Most recent actions, newest first */
  events: PowerLossEvent[];
}

const MAX_EVENTS = 20;

/** Farm fork: the Live page's "auto-resume after power loss" switch and the watcher behind it. */
export class PowerLossResumeService {
  private readonly logger: LoggerService;
  private readonly settingsRepository: Repository<FarmLiveSettings>;
  private readonly events: PowerLossEvent[] = [];
  private readonly lastError = new Map<number, string>();
  /** Printers still being checked, so a slow one is not checked (or resumed) twice */
  private readonly checking = new Set<number>();
  resumer = new PowerLossResumer();

  constructor(
    loggerFactory: ILoggerFactory,
    typeormService: TypeormService,
    private readonly printerCache: PrinterCache,
  ) {
    this.logger = loggerFactory(PowerLossResumeService.name);
    this.settingsRepository = typeormService.getDataSource().getRepository(FarmLiveSettings);
  }

  async getSettings(): Promise<FarmLiveSettings> {
    const existing = await this.settingsRepository.findOneBy({ id: 1 });
    if (existing) return existing;
    // On a new farm several services can get here at once
    await this.settingsRepository.createQueryBuilder().insert().values({ id: 1 }).orIgnore().execute();
    return this.settingsRepository.findOneByOrFail({ id: 1 });
  }

  async updateSettings(input: Partial<Omit<FarmLiveSettings, "id">>): Promise<FarmLiveSettings> {
    const settings = await this.getSettings();
    Object.assign(settings, input, { id: 1 });
    return this.settingsRepository.save(settings);
  }

  async getStatus(): Promise<PowerLossResumeStatus> {
    const settings = await this.getSettings();
    return {
      enabled: settings.powerLossAutoResume,
      delaySeconds: settings.powerLossDelaySeconds,
      events: [...this.events],
    };
  }

  async update(input: { enabled?: boolean; delaySeconds?: number }): Promise<PowerLossResumeStatus> {
    const { enabled, delaySeconds } = input;
    if (enabled !== undefined) {
      await this.updateSettings({ powerLossAutoResume: enabled });
      this.logger.log(`Auto-resume after power loss switched ${enabled ? "on" : "off"}`);
    }
    if (delaySeconds !== undefined) {
      await this.updateSettings({ powerLossDelaySeconds: delaySeconds });
      this.logger.log(`Auto-resume after power loss now waits ${delaySeconds} s`);
    }
    return this.getStatus();
  }

  /** Called by the periodic task: checks every enabled Moonraker printer when the switch is on. */
  async checkAll(): Promise<PowerLossEvent[]> {
    const settings = await this.getSettings();
    if (!settings.powerLossAutoResume) return [];
    const printers = (await this.printerCache.listCachedPrinters(true)).filter(
      (p) => p.enabled && p.printerType === MoonrakerType && !this.checking.has(p.id),
    );
    const done: PowerLossEvent[] = [];
    await Promise.all(
      printers.map(async (printer) => {
        this.checking.add(printer.id);
        try {
          const login = await this.printerCache.getLoginDtoAsync(printer.id);
          const event = await this.resumer.check(
            { printerId: printer.id, name: printer.name, printerURL: login.printerURL, apiKey: login.apiKey },
            settings.powerLossDelaySeconds * 1000,
          );
          this.lastError.delete(printer.id);
          if (event) {
            this.record(event);
            done.push(event);
          }
        } catch (e) {
          // Offline printers are normal while the power is out: log each distinct error once
          const message = (e as Error).message;
          if (this.lastError.get(printer.id) !== message) {
            this.logger.debug(`Power-loss check for ${printer.name} failed: ${message}`);
            this.lastError.set(printer.id, message);
          }
        } finally {
          this.checking.delete(printer.id);
        }
      }),
    );
    return done;
  }

  private record(event: PowerLossEvent) {
    const log = event.action === "gave-up" ? this.logger.warn.bind(this.logger) : this.logger.log.bind(this.logger);
    log(`${event.printerName}: ${event.message}`);
    this.events.unshift(event);
    this.events.length = Math.min(this.events.length, MAX_EVENTS);
  }
}
