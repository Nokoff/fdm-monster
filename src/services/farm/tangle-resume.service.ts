import type { Repository } from "typeorm";
import { TypeormService } from "@/services/typeorm/typeorm.service";
import type { ILoggerFactory } from "@/handlers/logger-factory";
import type { LoggerService } from "@/handlers/logger";
import { PrinterCache } from "@/state/printer.cache";
import { MoonrakerType } from "@/services/printer-api.interface";
import { NotFoundException } from "@/exceptions/runtime.exceptions";
import { PrinterFarmState } from "@/entities/printer-farm-state.entity";
import { PowerLossResumeService } from "./power-loss-resume.service";
import { type AlertKind, type ResumeChoice, type TangleEvent, TangleResumer } from "./tangle-resume";

export interface TanglePrinterSetting {
  printerId: number;
  name: string;
  /** Toolhead indexes (extruder[N]) whose alerts of this kind are auto-resumed */
  extruders: number[];
}

export interface TangleResumeStatus {
  enabled: boolean;
  /** Seconds to wait after the pause before resuming */
  delaySeconds: number;
  printers: TanglePrinterSetting[];
  /** Most recent actions, newest first (both kinds of alert) */
  events: TangleEvent[];
}

const MAX_EVENTS = 20;

/** Where each kind of alert keeps its switch (farm-wide) and its toolheads (per printer) */
const KINDS: Record<
  AlertKind,
  {
    switch: "tangleAutoResume" | "feederAutoResume";
    heads: "tangleResumeExtruders" | "feederResumeExtruders";
    delay: "tangleDelaySeconds" | "feederDelaySeconds";
    name: string;
  }
> = {
  tangle: {
    switch: "tangleAutoResume",
    heads: "tangleResumeExtruders",
    delay: "tangleDelaySeconds",
    name: "tangle alerts",
  },
  feeder: {
    switch: "feederAutoResume",
    heads: "feederResumeExtruders",
    delay: "feederDelaySeconds",
    name: "feeder wheel speed faults",
  },
};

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

/**
 * Farm fork: the Live page's "auto-resume false alerts" switches, per-printer toolheads, and their watcher. Tangle
 * alerts and the U1 feeder's wheel_speed fault each have their own switch and toolheads.
 */
export class TangleResumeService {
  private readonly logger: LoggerService;
  private readonly stateRepository: Repository<PrinterFarmState>;
  private readonly events: TangleEvent[] = [];
  private readonly lastError = new Map<number, string>();
  /** Printers still being checked, so a slow one is not checked (or resumed) twice */
  private readonly checking = new Set<number>();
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

  async getStatus(kind: AlertKind = "tangle"): Promise<TangleResumeStatus> {
    const k = KINDS[kind];
    const settings = await this.powerLossResumeService.getSettings();
    const printers = (await this.printerCache.listCachedPrinters(true)).filter((p) => p.printerType === MoonrakerType);
    const states = new Map((await this.stateRepository.find()).map((s) => [s.printerId, s]));
    return {
      enabled: settings[k.switch],
      delaySeconds: settings[k.delay],
      printers: printers.map((p) => ({
        printerId: p.id,
        name: p.name,
        extruders: parseExtruders(states.get(p.id)?.[k.heads]),
      })),
      events: [...this.events],
    };
  }

  async update(kind: AlertKind, input: { enabled?: boolean; delaySeconds?: number }): Promise<TangleResumeStatus> {
    const k = KINDS[kind];
    const { enabled, delaySeconds } = input;
    if (enabled !== undefined) {
      await this.powerLossResumeService.updateSettings({ [k.switch]: enabled });
      this.logger.log(`Auto-resume of ${k.name} switched ${enabled ? "on" : "off"}`);
    }
    if (delaySeconds !== undefined) {
      await this.powerLossResumeService.updateSettings({ [k.delay]: delaySeconds });
      this.logger.log(`Auto-resume of ${k.name} now waits ${delaySeconds} s`);
    }
    return this.getStatus(kind);
  }

  async setPrinterExtruders(kind: AlertKind, printerId: number, extruders: number[]): Promise<TangleResumeStatus> {
    const k = KINDS[kind];
    const printer = (await this.printerCache.listCachedPrinters(true)).find((p) => p.id === printerId);
    if (!printer || printer.printerType !== MoonrakerType) {
      throw new NotFoundException(`Moonraker printer ${printerId} not found`);
    }
    let state = await this.stateRepository.findOneBy({ printerId });
    if (!state) state = this.stateRepository.create({ printerId, bedClear: false, autoDispatch: false });
    const list = parseExtruders(extruders.join(","));
    state[k.heads] = list.length ? list.join(",") : null;
    await this.stateRepository.save(state);
    this.logger.log(
      `${printer.name}: ${k.name} auto-resumed on ${list.length ? list.map((n) => `T${n}`).join(", ") : "no toolheads"}`,
    );
    return this.getStatus(kind);
  }

  /** Called by the periodic task: checks every enabled Moonraker printer with chosen toolheads. */
  async checkAll(): Promise<TangleEvent[]> {
    const settings = await this.powerLossResumeService.getSettings();
    const on = (Object.keys(KINDS) as AlertKind[]).filter((kind) => settings[KINDS[kind].switch]);
    if (!on.length) return [];
    const choices = (await this.stateRepository.find()).map((state) => {
      const choice: ResumeChoice = {};
      for (const kind of on) choice[kind] = parseExtruders(state[KINDS[kind].heads]);
      return { printerId: state.printerId, choice };
    });
    const withHeads = choices.filter((c) => Object.values(c.choice).some((list) => list?.length));
    if (!withHeads.length) return [];
    const printers = new Map(
      (await this.printerCache.listCachedPrinters(true))
        .filter((p) => p.enabled && p.printerType === MoonrakerType)
        .map((p) => [p.id, p]),
    );
    const graceMs = {
      tangle: settings.tangleDelaySeconds * 1000,
      feeder: settings.feederDelaySeconds * 1000,
    };
    const done: TangleEvent[] = [];
    await Promise.all(
      withHeads.map(async ({ printerId, choice }) => {
        const printer = printers.get(printerId);
        if (!printer || this.checking.has(printerId)) return;
        this.checking.add(printerId);
        try {
          const login = await this.printerCache.getLoginDtoAsync(printer.id);
          const event = await this.resumer.check(
            { printerId: printer.id, name: printer.name, printerURL: login.printerURL, apiKey: login.apiKey },
            choice,
            graceMs,
          );
          this.lastError.delete(printer.id);
          if (event) {
            this.record(event);
            done.push(event);
          }
        } catch (e) {
          const message = (e as Error).message;
          if (this.lastError.get(printer.id) !== message) {
            this.logger.debug(`Auto-resume check for ${printer.name} failed: ${message}`);
            this.lastError.set(printer.id, message);
          }
        } finally {
          this.checking.delete(printerId);
        }
      }),
    );
    return done;
  }

  private record(event: TangleEvent) {
    const log = event.action === "gave-up" ? this.logger.warn.bind(this.logger) : this.logger.log.bind(this.logger);
    log(`${event.printerName}: ${event.message}`);
    this.events.unshift(event);
    this.events.length = Math.min(this.events.length, MAX_EVENTS);
  }
}
