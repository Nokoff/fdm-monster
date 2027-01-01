import { Between, In, MoreThanOrEqual, type Repository } from "typeorm";
import { FarmTime } from "@/entities/farm-time.entity";
import { PrintJob } from "@/entities/print-job.entity";
import { HeartfeltSyncService, PRINTED_STAGES } from "@/services/heartfelt/heartfelt-sync.service";
import { TypeormService } from "@/services/typeorm/typeorm.service";
import { dayKey } from "./farm-time";
import { weekFigures, type WeekFigures, weekStart } from "./weekly-report";

/** Farm fork: the figures of a week, from the print jobs, the website's orders and the time counted per printer. */
export class WeeklyReportService {
  private readonly jobs: Repository<PrintJob>;
  private readonly time: Repository<FarmTime>;

  constructor(
    typeormService: TypeormService,
    private readonly heartfeltSyncService: HeartfeltSyncService,
  ) {
    this.jobs = typeormService.getDataSource().getRepository(PrintJob);
    this.time = typeormService.getDataSource().getRepository(FarmTime);
  }

  /** The week `weeksAgo` and the one before it; the week under way counts up to now */
  async weeks(weeksAgo: number, now = Date.now()): Promise<[WeekFigures, WeekFigures]> {
    const from = weekStart(now, weeksAgo);
    const before = weekStart(now, weeksAgo + 1);
    const to = weeksAgo ? weekStart(now, weeksAgo - 1) : now;
    const [jobs, orders, time] = await Promise.all([
      this.jobs.find({
        select: { id: true, status: true, endedAt: true },
        where: {
          endedAt: Between(new Date(before), new Date(to)),
          status: In(["COMPLETED", "FAILED", "CANCELLED"]),
        },
      }),
      this.heartfeltSyncService.listOrders(),
      this.time.findBy({ day: MoreThanOrEqual(dayKey(before)) }),
    ]);
    const input = { jobs, orders, time, printedStages: PRINTED_STAGES };
    return [weekFigures({ ...input, from, to }), weekFigures({ ...input, from: before, to: from })];
  }
}
