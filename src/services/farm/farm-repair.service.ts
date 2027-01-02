import type { Repository } from "typeorm";
import { FarmRepair } from "@/entities/farm-repair.entity";
import { BadRequestException, NotFoundException } from "@/exceptions/runtime.exceptions";
import { TypeormService } from "@/services/typeorm/typeorm.service";
import { PrinterCache } from "@/state/printer.cache";
import { FarmPatternService } from "./farm-pattern.service";
import { outcomeText, type RepairOutcome, repairOutcome } from "./farm-repairs";

export interface FarmRepairDto extends Omit<FarmRepair, "doneAt"> {
  doneAt: string;
  /** Null for work that was not about a problem the farm watches */
  outcome: RepairOutcome | null;
  outcomeText: string | null;
}

export interface NewRepair {
  /** What it should solve, as it is under "Keeps happening" now */
  patternId?: string;
  /** For other work */
  printerId?: number;
  fix: string;
}

const MAX_LISTED = 100;

/** Farm fork: what was repaired on the printers, and whether the problem stayed away. */
export class FarmRepairService {
  private readonly repository: Repository<FarmRepair>;

  constructor(
    typeormService: TypeormService,
    private readonly farmPatternService: FarmPatternService,
    private readonly printerCache: PrinterCache,
  ) {
    this.repository = typeormService.getDataSource().getRepository(FarmRepair);
  }

  /** Newest first */
  async list(now = Date.now()): Promise<FarmRepairDto[]> {
    const repairs = await this.repository.find({ order: { doneAt: "DESC", id: "DESC" }, take: MAX_LISTED });
    const since = await this.farmPatternService.sinceRepairs(repairs, now);
    return repairs.map((r) => {
      const s = since.get(r.id);
      const outcome = s ? repairOutcome(r, s, now) : null;
      return {
        ...r,
        doneAt: r.doneAt.toISOString(),
        outcome,
        outcomeText: outcome && outcomeText(outcome, r, s!, now),
      };
    });
  }

  async add({ patternId, printerId, fix }: NewRepair, now = Date.now()): Promise<FarmRepair> {
    const row = this.repository.create({ fix, doneAt: new Date(now) });
    if (patternId) {
      const pattern = (await this.farmPatternService.list(now)).find((p) => p.id === patternId);
      if (!pattern) throw new BadRequestException("This problem is not on the list any more");
      Object.assign(row, {
        patternId,
        problem: pattern.title,
        timesBefore: pattern.times,
        printerId: pattern.printerId,
        printerName: pattern.printerName,
      });
    } else {
      const printer = await this.printerCache.getCachedPrinterOrThrowAsync(printerId!);
      Object.assign(row, { printerId: printer.id, printerName: printer.name });
    }
    const saved = await this.repository.save(row);
    this.farmPatternService.forget();
    return saved;
  }

  async remove(id: number) {
    const { affected } = await this.repository.delete(id);
    if (!affected) throw new NotFoundException(`Repair ${id} not found`);
    this.farmPatternService.forget();
  }
}
