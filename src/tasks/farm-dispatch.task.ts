import type { ILoggerFactory } from "@/handlers/logger-factory";
import type { LoggerService } from "@/handlers/logger";
import type { TaskService } from "@/services/interfaces/task.interfaces";
import { FarmDispatchService } from "@/services/farm/farm-dispatch.service";

/** Farm fork: periodically sends the next job to printers that are ready and have a clear bed. */
export class FarmDispatchTask implements TaskService {
  private readonly logger: LoggerService;

  constructor(
    loggerFactory: ILoggerFactory,
    private readonly farmDispatchService: FarmDispatchService,
  ) {
    this.logger = loggerFactory(FarmDispatchTask.name);
  }

  async run() {
    const dispatched = await this.farmDispatchService.dispatchReadyPrinters({ automatic: true });
    if (dispatched.length) {
      this.logger.log(
        `Dispatched ${dispatched.length} job(s): ${dispatched.map((d) => `#${d.jobId}→printer ${d.printerId}`).join(", ")}`,
      );
    }
  }
}
