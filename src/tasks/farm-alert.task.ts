import { IsNull, MoreThan, type Repository } from "typeorm";
import type { ILoggerFactory } from "@/handlers/logger-factory";
import type { LoggerService } from "@/handlers/logger";
import { FarmAlert } from "@/entities/farm-alert.entity";
import type { TaskService } from "@/services/interfaces/task.interfaces";
import { TypeormService } from "@/services/typeorm/typeorm.service";
import { FarmAlertService } from "@/services/farm/farm-alert.service";
import { LOW_USE_ID, notPrintingBecause } from "@/services/farm/farm-alerts";
import type { LivePrinterDto } from "@/services/farm/live-status.service";
import { OrderForecastService } from "@/services/heartfelt/order-forecast.service";
import { isAttended } from "@/services/heartfelt/order-forecast";
import { NotificationService } from "@/services/notifications/notification.service";
import { NotificationEvent } from "@/services/notifications/notification.constants";

/**
 * Farm fork: keeps the alerts and their history going without a Live page open, and sends one message when too few
 * printers print while work waits. Failed and paused prints, printers lost mid-print and late orders have their own
 * messages, so the other alerts send nothing here. Quiet outside the hours someone is there: a farm that stood still
 * overnight is reported in the morning.
 */
export class FarmAlertTask implements TaskService {
  private readonly logger: LoggerService;
  private readonly repository: Repository<FarmAlert>;
  /** A farm that hovers around the limit would otherwise report it all day */
  cooldownMs = 2 * 3600_000;
  /** Try again until one channel got the message */
  retryMs = 60_000;
  private retryAt = 0;
  /** The clock, replaceable in tests */
  now = () => Date.now();

  constructor(
    loggerFactory: ILoggerFactory,
    typeormService: TypeormService,
    private readonly farmAlertService: FarmAlertService,
    private readonly orderForecastService: OrderForecastService,
    private readonly notificationService: NotificationService,
  ) {
    this.logger = loggerFactory(FarmAlertTask.name);
    this.repository = typeormService.getDataSource().getRepository(FarmAlert);
  }

  async run() {
    const printers = await this.farmAlertService.update();
    const now = this.now();
    if (now < this.retryAt || !isAttended(now, await this.orderForecastService.attendedHours())) return;
    // The network or the whole farm is off: that is not about starting prints
    if (!printers.some((p) => p.enabled && p.online)) return;

    const row = await this.repository.findOneBy({ key: LOW_USE_ID, endedAt: IsNull(), notifiedAt: IsNull() });
    if (!row) return;
    const recent = { key: LOW_USE_ID, notifiedAt: MoreThan(new Date(now - this.cooldownMs)) };
    if (await this.repository.existsBy(recent)) return;
    const waiting = await this.farmAlertService.countWaiting(printers);
    // It may just have ended: the row closes a little later
    if (!waiting) return;

    this.retryAt = now + this.retryMs;
    const results = await this.notificationService.announce(NotificationEvent.LowUse, this.message(printers, waiting));
    // Nobody got it (no channel wants it yet, or the internet is down): it stays due
    if (!results.some((r) => r.ok)) return;
    await this.repository.update(row.id, { notifiedAt: new Date(now) });
    this.logger.log(`Reported low utilisation: ${row.detail}`);
  }

  private message(printers: LivePrinterDto[], waiting: number) {
    const enabled = printers.filter((p) => p.enabled);
    const stopped = enabled.flatMap((p) => {
      const why = notPrintingBecause(p);
      return why ? [`${p.name}: ${why}`] : [];
    });
    return {
      title: `💤 ${enabled.length - stopped.length} of ${enabled.length} printers printing, ${waiting} waiting to print`,
      body: stopped.join("\n"),
      tags: ["zzz"],
    };
  }
}
