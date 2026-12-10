import type { ILoggerFactory } from "@/handlers/logger-factory";
import type { LoggerService } from "@/handlers/logger";
import { PrinterCache } from "@/state/printer.cache";
import { MoonrakerType } from "@/services/printer-api.interface";
import { BadRequestException, NotFoundException } from "@/exceptions/runtime.exceptions";
import { type DefectDetectionChange, DefectDetectionClient, type DefectDetectionState } from "./defect-detection";

export interface DefectDetectionPrinter {
  printerId: number;
  name: string;
  /** null while the printer can't be reached, or when it has no AI detection */
  detection: DefectDetectionState | null;
  /** The printer answered but has no AI detection (not a U1) */
  unsupported: boolean;
  error: string | null;
}

export interface DefectDetectionStatus {
  printers: DefectDetectionPrinter[];
}

/** Farm fork: the Live page's per-printer switches for the U1's camera AI checks (spaghetti, clear bed). */
export class DefectDetectionService {
  private readonly logger: LoggerService;
  client = new DefectDetectionClient();

  constructor(
    loggerFactory: ILoggerFactory,
    private readonly printerCache: PrinterCache,
  ) {
    this.logger = loggerFactory(DefectDetectionService.name);
  }

  async getStatus(): Promise<DefectDetectionStatus> {
    const printers = await this.moonrakerPrinters();
    return { printers: await Promise.all(printers.map((p) => this.readPrinter(p.id, p.name))) };
  }

  async setPrinter(printerId: number, change: DefectDetectionChange): Promise<DefectDetectionPrinter> {
    const printer = (await this.moonrakerPrinters()).find((p) => p.id === printerId);
    if (!printer) throw new NotFoundException(`Moonraker printer ${printerId} not found`);
    const target = await this.target(printer.id, printer.name);
    const before = await this.client.read(target);
    if (!before) throw new BadRequestException(`${printer.name} has no AI detection`);
    await this.client.write(target, change);
    const after = await this.readPrinter(printer.id, printer.name);
    this.logger.log(`${printer.name}: AI detection ${describe(after.detection ?? before)}`);
    return after;
  }

  private async readPrinter(printerId: number, name: string): Promise<DefectDetectionPrinter> {
    try {
      const detection = await this.client.read(await this.target(printerId, name));
      return { printerId, name, detection, unsupported: !detection, error: null };
    } catch (e) {
      const err = e as Error;
      const error = err.name === "TimeoutError" ? "Printer did not answer" : err.message;
      return { printerId, name, detection: null, unsupported: false, error };
    }
  }

  private async moonrakerPrinters() {
    return (await this.printerCache.listCachedPrinters(true)).filter(
      (p) => p.enabled && p.printerType === MoonrakerType,
    );
  }

  private async target(printerId: number, name: string) {
    const login = await this.printerCache.getLoginDtoAsync(printerId);
    return { printerId, name, printerURL: login.printerURL, apiKey: login.apiKey };
  }
}

function describe(d: DefectDetectionState) {
  if (!d.enabled) return "off";
  return `on (spaghetti ${d.spaghetti ? "on" : "off"}, bed check ${d.bedCheck ? "on" : "off"})`;
}
