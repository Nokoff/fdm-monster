import type { TaskService } from "@/services/interfaces/task.interfaces";
import { TangleResumeService } from "@/services/farm/tangle-resume.service";

/** Farm fork: when switched on (Live page), resumes prints paused by false tangle alerts on chosen toolheads. */
export class TangleResumeTask implements TaskService {
  constructor(private readonly tangleResumeService: TangleResumeService) {}

  async run() {
    await this.tangleResumeService.checkAll();
  }
}
