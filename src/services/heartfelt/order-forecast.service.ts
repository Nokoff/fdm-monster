import type { Repository } from "typeorm";
import { FarmLiveSettings } from "@/entities/farm-live-settings.entity";
import { TypeormService } from "@/services/typeorm/typeorm.service";
import { LiveStatusService } from "@/services/farm/live-status.service";
import { FarmDispatchService } from "@/services/farm/farm-dispatch.service";
import { HeartfeltSyncService, PRINTED_STAGES, stageLabel } from "./heartfelt-sync.service";
import {
  type AttendedHours,
  checkNewOrders,
  type FileDeadline,
  fileDeadlines,
  type ForecastOrder,
  forecastRisks,
  isWorking,
  type NewOrderCheck,
  type OrderRisk,
  plannedPrints,
} from "./order-forecast";
import { isoDay } from "./attended-hours";
import { UNKNOWN_PRINT_SECONDS } from "./printer-suggestion";
import { type WeekAhead, weekAhead, type WhatIf, whatIf, type WhatIfInput } from "./week-ahead";
import { NotFoundException } from "@/exceptions/runtime.exceptions";

export interface OrderForecast {
  at: string;
  /** Printers that are printing or can take a print; with none, the forecast says little about the orders */
  workingPrinters: number;
  orders: OrderRisk[];
  /** Orders that will only make it when their files or approvals come soon */
  filesDue: FileDeadline[];
  /** Failed units that are ready to print again: where and when that is, behind more urgent prints */
  reprints: { ref: string; printerId: number; startsAt: string; endsAt: string }[];
}

/** Farm fork: which website orders will miss their ship-by date at the current pace, from the farm's live state. */
export class OrderForecastService {
  /** Every open Live page asks for it, and dates do not move by the second */
  cacheMs = 30_000;
  private cached: { at: number; forecast: Promise<OrderForecast> } | null = null;

  private readonly settingsRepository: Repository<FarmLiveSettings>;

  constructor(
    typeormService: TypeormService,
    private readonly heartfeltSyncService: HeartfeltSyncService,
    private readonly liveStatusService: LiveStatusService,
    private readonly farmDispatchService: FarmDispatchService,
  ) {
    this.settingsRepository = typeormService.getDataSource().getRepository(FarmLiveSettings);
  }

  /** Set under Settings > Working hours */
  async attendedHours(): Promise<AttendedHours> {
    const { attendedFrom, attendedTo, attendedDays, daysOff } = await this.settings();
    return { from: attendedFrom, to: attendedTo, days: attendedDays ?? {}, daysOff: daysOff ?? [] };
  }

  /** `days` and `daysOff` stay as they are when left out. Days off that are over are dropped. */
  async setAttendedHours({ from, to, days, daysOff }: AttendedHours): Promise<AttendedHours> {
    await this.settingsRepository.save({
      ...(await this.settings()),
      attendedFrom: from,
      attendedTo: to,
      ...(days && { attendedDays: days }),
      ...(daysOff && { daysOff: [...new Set(daysOff)].filter((day) => day >= isoDay(new Date())).sort() }),
    });
    // The next forecast already goes by the new hours
    this.cached = null;
    return this.attendedHours();
  }

  private async settings(): Promise<FarmLiveSettings> {
    const existing = await this.settingsRepository.findOneBy({ id: 1 });
    if (existing) return existing;
    // On a new farm several services can get here at once
    await this.settingsRepository.createQueryBuilder().insert().values({ id: 1 }).orIgnore().execute();
    return this.settingsRepository.findOneByOrFail({ id: 1 });
  }

  async forecast(): Promise<OrderForecast> {
    const now = Date.now();
    if (this.cached && now - this.cached.at < this.cacheMs) return this.cached.forecast;
    const entry = { at: now, forecast: this.workOut(now) };
    this.cached = entry;
    entry.forecast.catch(() => {
      if (this.cached === entry) this.cached = null;
    });
    return entry.forecast;
  }

  /** Whether these orders can make their dates; null while no printer works, as nothing can be said then */
  async checkNew(orderIds: string[], now = Date.now()): Promise<NewOrderCheck[] | null> {
    // The forecast may be from before these orders came in
    this.cached = null;
    const { toForecast, printers, hours } = await this.gather(now);
    return printers.some(isWorking) ? checkNewOrders(toForecast, orderIds, printers, hours, now) : null;
  }

  /** How much room the coming week has, per printer model */
  async weekAhead(now = Date.now()): Promise<WeekAhead> {
    const { toForecast, printers, hours } = await this.gather(now);
    return weekAhead(toForecast, printers, hours, now);
  }

  /** Which orders would be late if this printer were out for some days. Changes nothing. */
  async whatIf(input: WhatIfInput, now = Date.now()): Promise<WhatIf> {
    const { toForecast, printers, hours } = await this.gather(now);
    const answer = whatIf(toForecast, printers, input, hours, now);
    if (!answer) throw new NotFoundException(`Printer ${input.printerId} not found`);
    return answer;
  }

  private async workOut(now: number): Promise<OrderForecast> {
    const { orders, toForecast, printers, hours } = await this.gather(now);
    const risks = forecastRisks(toForecast, printers, hours, now);
    const failed = orders.flatMap((o) => o.units.filter((u) => u.printStatus === "failed").map((u) => u.ref));
    const planned = failed.length ? plannedPrints(toForecast, printers, hours, now) : new Map<string, never>();
    const late = new Set(risks.map((r) => r.orderId));
    return {
      at: new Date(now).toISOString(),
      workingPrinters: printers.filter(isWorking).length,
      orders: risks,
      filesDue: fileDeadlines(toForecast, printers, hours, now, late),
      reprints: failed.flatMap((ref) => {
        const print = planned.get(ref);
        if (!print) return [];
        const [startsAt, endsAt] = [print.start, print.end].map((t) => new Date(t).toISOString());
        return [{ ref, printerId: print.printerId, startsAt, endsAt }];
      }),
    };
  }

  private async gather(now: number) {
    const [live, farm, orders, hours] = await Promise.all([
      this.liveStatusService.listLive(),
      this.farmDispatchService.listStatus(),
      this.heartfeltSyncService.listOrders(false),
      this.attendedHours(),
    ]);
    const farmById = new Map(farm.map((f) => [f.printerId, f]));
    const printers = live.map((p) => ({
      printerId: p.printerId,
      name: p.name,
      enabled: p.enabled,
      online: p.online,
      state: p.state,
      remainingSeconds: p.remainingSeconds,
      printerModel: farmById.get(p.printerId)?.printerModel ?? null,
      bedClear: p.bedClear,
      minColours: farmById.get(p.printerId)?.minColours ?? null,
      maxColours: farmById.get(p.printerId)?.maxColours ?? null,
      loaded: p.filaments,
    }));

    // Units on a printer now, or on one that dropped offline mid-print: null when it does not say when it ends
    const onPrinter = new Map<string, { endsAt: number | null; printerId: number }>();
    /** Finished a moment ago and not ticked off yet */
    const finished = new Set<string>();
    for (const p of live) {
      for (const u of (p.order ?? p.lastPrint?.order)?.units ?? []) {
        if (p.online && p.state === "complete") finished.add(u.ref);
        else if (!p.online || p.state === "printing" || p.state === "paused") {
          const known = p.online && p.remainingSeconds !== null;
          const endsAt = known ? now + p.remainingSeconds! * 1000 : null;
          onPrinter.set(u.ref, { endsAt, printerId: p.printerId });
        }
      }
    }

    const toForecast = orders.map((o): ForecastOrder => ({
      orderId: o.id,
      orderNumber: o.number,
      shipBy: o.shipBy,
      express: o.priority === "express",
      paidAt: o.paidAt,
      units: o.units
        .filter(
          (u) =>
            !u.removed &&
            !PRINTED_STAGES.includes(u.stage) &&
            u.printStatus !== "printed" &&
            !(finished.has(u.ref) && u.printStatus === "printing"),
        )
        .map((u) => {
          // The website can have it at Printing without the farm seeing the print (started elsewhere)
          const elsewhere = u.printStatus === "printing" || (u.stage === "printing" && u.printStatus !== "failed");
          const running = onPrinter.has(u.ref) || elsewhere;
          return {
            ref: u.ref,
            ready:
              u.fileState === "ready" &&
              (u.stage === "ready_for_print" || (u.stage === "printing" && u.printStatus === "failed")),
            stageLabel: u.stage === "ready_for_print" ? "its print file is not on the farm yet" : stageLabel(u.stage),
            printSeconds: u.printSeconds ?? UNKNOWN_PRINT_SECONDS,
            sentToPrinterId: u.sentToPrinterId,
            printing: running ? (onPrinter.get(u.ref) ?? { endsAt: null }) : null,
            printerModel: u.printerModel ?? u.printFile?.printer_model ?? null,
            filaments: u.filaments,
            colourCount: u.colourCount,
            unsliced: u.printFile?.kind === "project",
          };
        }),
    }));
    return { orders, toForecast, printers, hours };
  }
}
