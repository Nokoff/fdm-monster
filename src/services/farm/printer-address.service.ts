import { MoreThan, type Repository } from "typeorm";
import { CameraStream } from "@/entities";
import type { Printer } from "@/entities/printer.entity";
import { PrinterAddressChange } from "@/entities/printer-address-change.entity";
import { PrinterIdentity } from "@/entities/printer-identity.entity";
import type { ILoggerFactory } from "@/handlers/logger-factory";
import type { LoggerService } from "@/handlers/logger";
import { CameraSourceType } from "@/services/camera/camera-source.constants";
import type { IPrinterService } from "@/services/interfaces/printer.service.interface";
import { BambuType, MoonrakerType } from "@/services/printer-api.interface";
import { TypeormService } from "@/services/typeorm/typeorm.service";
import { LiveStatusService } from "./live-status.service";
import { bambuId, bambuIds, hostOf, inBatches, moonrakerIds, privateSubnet, withHost } from "./printer-address";

const MINUTE = 60_000;

/**
 * Farm fork: when a printer stays unreachable, looks for it on the same network and changes its address in the app once
 * it is found. Only a printer that proves to be the same one is followed.
 */
export class PrinterAddressService {
  private readonly logger: LoggerService;
  private readonly identities: Repository<PrinterIdentity>;
  private readonly changes: Repository<PrinterAddressChange>;
  private readonly cameras: Repository<CameraStream>;
  /** Printers not where they should be: since when, and when to search again */
  private readonly lost = new Map<number, { since: number; searchAt: number; searches: number }>();
  private readonly checkedAt = new Map<number, number>();

  enabled = process.env.FOLLOW_PRINTER_ADDRESSES !== "false";
  /** A printer that restarts is away for a while too */
  holdMs = 2 * MINUTE;
  /** Between searches: a printer that is switched off is not found either */
  searchAgainMs = [10 * MINUTE, 30 * MINUTE];
  identityEveryMs = 10 * MINUTE;
  timeoutMs = 1500;
  atOnce = 32;
  /** Replaceable in tests */
  readMoonraker = moonrakerIds;
  readBambu = bambuIds;

  constructor(
    loggerFactory: ILoggerFactory,
    typeormService: TypeormService,
    private readonly printerService: IPrinterService,
    private readonly liveStatusService: LiveStatusService,
  ) {
    this.logger = loggerFactory(PrinterAddressService.name);
    const source = typeormService.getDataSource();
    this.identities = source.getRepository(PrinterIdentity);
    this.changes = source.getRepository(PrinterAddressChange);
    this.cameras = source.getRepository(CameraStream);
  }

  async changesSince(since: number) {
    return this.changes.find({ where: { changedAt: MoreThan(new Date(since)) }, order: { changedAt: "ASC" } });
  }

  async check(now: number) {
    if (!this.enabled) return;
    const online = new Map((await this.liveStatusService.listLive()).map((p) => [p.printerId, p.online]));
    const printers = (await this.printerService.list()).filter(
      (p) => p.enabled && [BambuType, MoonrakerType].includes(p.printerType as never) && online.has(p.id),
    );
    const known = new Map((await this.identities.find()).map((i) => [i.printerId, i]));
    for (const id of this.lost.keys()) if (!printers.some((p) => p.id === id)) this.lost.delete(id);

    for (const p of printers) {
      const here = online.get(p.id) && (await this.isItself(p, known, now));
      if (here) this.lost.delete(p.id);
      else if (!this.lost.has(p.id)) this.lost.set(p.id, { since: now, searchAt: now + this.holdMs, searches: 0 });
    }
    const due = printers.filter((p) => (this.lost.get(p.id)?.searchAt ?? Infinity) <= now);
    if (due.length) await this.search(due, printers, known, now);
  }

  /** What answers at a Klipper printer's address can be another printer. Learns what identifies it on the way. */
  private async isItself(p: Printer, known: Map<number, PrinterIdentity>, now: number): Promise<boolean> {
    // A Bambu printer does not accept another one's access code and serial number
    if (p.printerType === BambuType) return true;
    const before = known.get(p.id);
    const sameAddress = before?.printerURL === p.printerURL;
    if (sameAddress && !this.lost.has(p.id) && now - (this.checkedAt.get(p.id) ?? -Infinity) < this.identityEveryMs)
      return true;
    const ids = await this.readMoonraker(p.printerURL, this.timeoutMs);
    this.checkedAt.set(p.id, now);
    if (!ids.length) return true;
    if (before && sameAddress && !ids.some((id) => before.ids.includes(id))) {
      // Another of the farm's printers took its address. Anything else is the same printer with a new board.
      const other = [...known.values()].some((k) => k.printerId !== p.id && k.ids.some((id) => ids.includes(id)));
      if (other) return false;
    }
    const identity = { printerId: p.id, ids, printerURL: p.printerURL };
    await this.identities.save(identity);
    known.set(p.id, identity as PrinterIdentity);
    return true;
  }

  private async search(due: Printer[], all: Printer[], known: Map<number, PrinterIdentity>, now: number) {
    for (const p of due) {
      const l = this.lost.get(p.id)!;
      l.searchAt = now + this.searchAgainMs[Math.min(l.searches++, this.searchAgainMs.length - 1)];
    }
    const idsOf = (p: Printer) =>
      p.printerType === BambuType ? (p.username ? [bambuId(p.username)] : []) : (known.get(p.id)?.ids ?? []);
    const times = new Map<string, number>();
    for (const p of all) for (const id of idsOf(p)) times.set(id, (times.get(id) ?? 0) + 1);
    // Something two printers share tells neither apart
    const unique = (p: Printer) => idsOf(p).filter((id) => times.get(id) === 1);

    const wanted = due.filter((p) => unique(p).length && privateSubnet(hostOf(p.printerURL) ?? ""));
    if (!wanted.length) return;
    const subnets = new Set(all.map((p) => privateSubnet(hostOf(p.printerURL) ?? "")).filter((s) => s !== null));
    const hosts = [...subnets].flatMap((s) => Array.from({ length: 254 }, (_, i) => `${s}.${i + 1}`));

    // One round for all Bambu printers, and one per port for the others
    const rounds = new Map<string, { printers: Printer[]; read: (host: string) => Promise<string[]> }>();
    for (const p of wanted) {
      const bambu = p.printerType === BambuType;
      const key = bambu ? "bambu" : withHost(p.printerURL, "0.0.0.0");
      const round = rounds.get(key) ?? {
        printers: [],
        read: (host: string) =>
          bambu
            ? this.readBambu(host, this.timeoutMs)
            : this.readMoonraker(withHost(p.printerURL, host), this.timeoutMs),
      };
      round.printers.push(p);
      rounds.set(key, round);
    }
    for (const { printers, read } of rounds.values()) {
      const at = new Map<string, string[]>();
      await inBatches(hosts, this.atOnce, async (host) => {
        for (const id of await read(host)) at.set(id, [...(at.get(id) ?? []), host]);
      });
      for (const p of printers) {
        const found = new Set(unique(p).flatMap((id) => at.get(id) ?? []));
        // Still at its address: it is reachable, but something else is wrong
        if (!found.size || found.has(hostOf(p.printerURL)!)) continue;
        await this.follow(p, [...found][0], now);
      }
    }
  }

  private async follow(p: Printer, host: string, now: number) {
    const current = await this.printerService.get(p.id);
    // Someone changed it while the search ran
    if (!current.enabled || current.printerURL !== p.printerURL) return;
    const from = hostOf(p.printerURL)!;
    const printerURL = withHost(p.printerURL, host);
    await this.printerService.update(p.id, { printerURL });
    await this.identities.update(p.id, { printerURL: (await this.printerService.get(p.id)).printerURL });
    // Cameras behind the farm use the printer's own address; a plain link has its own
    for (const camera of await this.cameras.findBy({ printerId: p.id, sourceType: CameraSourceType.Url })) {
      if (hostOf(camera.streamURL) === from)
        await this.cameras.update(camera.id, { streamURL: withHost(camera.streamURL, host) });
    }
    await this.changes.insert({
      printerId: p.id,
      printerName: p.name,
      fromHost: from,
      toHost: host,
      changedAt: new Date(now),
    });
    this.logger.log(`${p.name} moved from ${from} to ${host}: its address is changed`);
  }
}
