import type { TaskService } from "@/services/interfaces/task.interfaces";
import { DatabaseBackupService } from "@/services/farm/database-backup.service";
import { PrinterAddressService } from "@/services/farm/printer-address.service";

/** Farm fork: looks after the farm's own setup: the nightly copy of the database and printers that changed address. */
export class FarmCareTask implements TaskService {
  /** The clock, replaceable in tests */
  now = () => Date.now();

  constructor(
    private readonly databaseBackupService: DatabaseBackupService,
    private readonly printerAddressService: PrinterAddressService,
  ) {}

  async run() {
    await this.databaseBackupService.runIfDue(this.now());
    await this.printerAddressService.check(this.now());
  }
}
