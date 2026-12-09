import type { TaskService } from "@/services/interfaces/task.interfaces";
import { PowerLossResumeService } from "@/services/farm/power-loss-resume.service";

/** Farm fork: when switched on (Live page), restarts and resumes printers after a power cut. */
export class PowerLossResumeTask implements TaskService {
  constructor(private readonly powerLossResumeService: PowerLossResumeService) {}

  async run() {
    await this.powerLossResumeService.checkAll();
  }
}
