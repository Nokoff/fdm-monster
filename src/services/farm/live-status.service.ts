import type { Repository } from "typeorm";
import { TypeormService } from "@/services/typeorm/typeorm.service";
import { CameraStream } from "@/entities";
import { PrinterFarmState } from "@/entities/printer-farm-state.entity";
import type { ILoggerFactory } from "@/handlers/logger-factory";
import type { LoggerService } from "@/handlers/logger";
import { PrinterCache } from "@/state/printer.cache";
import { PrinterSocketStore } from "@/state/printer-socket.store";
import { BambuType, MoonrakerType } from "@/services/printer-api.interface";
import { NotFoundException } from "@/exceptions/runtime.exceptions";
import { CameraSourceType } from "@/services/camera/camera-source.constants";
import { type FileOrderMatch, HeartfeltSyncService } from "@/services/heartfelt/heartfelt-sync.service";
import { PrintTimeService } from "./print-time.service";
import { factorFor } from "./print-times";
import { type LiveJob, mapBambuState, mapMoonrakerStatus, type MoonrakerFileMeta } from "./live-status.mapper";

export interface LivePrinterDto extends LiveJob {
  printerId: number;
  name: string;
  printerType: number;
  enabled: boolean;
  /** Kept for single-colour prints (Farm page); the Live card shows only the spool in the nozzle */
  singleColour: boolean;
  online: boolean;
  error: string | null;
  camera: { id: number; sourceType: string; streamURL: string | null } | null;
  /** Website order and units the current file belongs to (from its name) */
  order: FileOrderMatch | null;
  /** Someone marked the bed clear since the last print ended (Farm's bed-clear flag) */
  bedClear: boolean;
  /** On an offline printer that was in the middle of a print: what it was doing when last heard from */
  lastPrint: LastPrint | null;
  updatedAt: string;
}

export interface LastPrint {
  fileName: string | null;
  progress: number | null;
  remainingSeconds: number | null;
  order: FileOrderMatch | null;
  seenAt: string;
}

/** Klipper reads a new file's metadata a moment after its print starts: ask again soon when it had none yet */
const META_TTL_MS = 10 * 60_000;
const META_RETRY_MS = 20_000;

const MOONRAKER_OBJECTS = [
  "webhooks",
  "print_stats",
  "virtual_sdcard",
  "display_status",
  "toolhead=extruder",
  "heater_bed=temperature,target",
  "extruder=temperature,target",
  "extruder1=temperature,target",
  "extruder2=temperature,target",
  "extruder3=temperature,target",
  // Snapmaker U1: per-toolhead filament vendor/type/colour/presence
  "print_task_config=filament_color_rgba,filament_type,filament_sub_type,filament_vendor,filament_exist",
];

interface PrinterReading {
  job: LiveJob;
  error: string | null;
}

interface PrinterFeed {
  /** What the printer last answered, or why it didn't, and when */
  last?: PrinterReading & { at: number };
  /** The request to it that is still running */
  pending?: Promise<void>;
}

/** Farm fork: one combined live view of every printer for the Live dashboard. */
export class LiveStatusService {
  private readonly logger: LoggerService;
  private readonly cameraRepository: Repository<CameraStream>;
  private readonly farmStateRepository: Repository<PrinterFarmState>;
  private readonly metaCache = new Map<string, { at: number; meta: MoonrakerFileMeta | null }>();
  requestTimeoutMs = 4000;
  /** The longest the live view waits for one printer before answering with what that printer last said */
  waitBudgetMs = 1000;
  /** Older than this, a printer's last answer says nothing about now */
  staleAfterMs = 15_000;
  private readonly feeds = new Map<string, PrinterFeed>();
  /** The running print of each printer, for when it drops offline */
  private readonly lastPrints = new Map<number, LastPrint>();

  constructor(
    loggerFactory: ILoggerFactory,
    typeormService: TypeormService,
    private readonly printerCache: PrinterCache,
    private readonly printerSocketStore: PrinterSocketStore,
    private readonly heartfeltSyncService: HeartfeltSyncService,
    private readonly printTimeService: PrintTimeService,
  ) {
    this.logger = loggerFactory(LiveStatusService.name);
    this.cameraRepository = typeormService.getDataSource().getRepository(CameraStream);
    this.farmStateRepository = typeormService.getDataSource().getRepository(PrinterFarmState);
  }

  async listLive(): Promise<LivePrinterDto[]> {
    const printers = await this.printerCache.listCachedPrinters(true);
    const cameras = await this.cameraRepository.find();
    const cameraByPrinter = new Map(cameras.filter((c) => c.printerId !== null).map((c) => [c.printerId!, c]));
    // A printer whose colour range stops at 1 shows only the spool in the nozzle
    const farmStates = await this.farmStateRepository.find();
    const singleColour = new Set(farmStates.filter((s) => s.maxColours === 1).map((s) => s.printerId));
    const bedClear = new Set(farmStates.filter((s) => s.bedClear).map((s) => s.printerId));
    const models = new Map(farmStates.map((s) => [s.printerId, s.printerModel]));

    return Promise.all(
      printers.map(async (printer) => {
        const camera = cameraByPrinter.get(printer.id);
        const base = {
          printerId: printer.id,
          name: printer.name,
          printerType: printer.printerType,
          enabled: printer.enabled,
          singleColour: singleColour.has(printer.id),
          bedClear: bedClear.has(printer.id),
          camera: camera
            ? {
                id: camera.id,
                sourceType: camera.sourceType ?? CameraSourceType.Url,
                streamURL: camera.sourceType === CameraSourceType.Url ? camera.streamURL : null,
              }
            : null,
          updatedAt: new Date().toISOString(),
        };
        const reading = await this.readingFor(printer.id, printer.printerType, printer.enabled, models.get(printer.id));
        const error = reading.error;
        // A Bambu printer keeps saying FAILED until its next print: once the bed is marked clear it is free again
        const job: LiveJob =
          printer.printerType === BambuType && reading.job.state === "error" && base.bedClear
            ? { ...reading.job, state: "idle", stateText: null }
            : reading.job;
        const order = error
          ? null
          : await this.heartfeltSyncService.describeFile(job.fileName, job.state).catch(() => null);
        const online = job.state !== "offline";
        if (job.state === "printing" || job.state === "paused") {
          const { fileName, progress, remainingSeconds } = job;
          this.lastPrints.set(printer.id, { fileName, progress, remainingSeconds, order, seenAt: base.updatedAt });
        } else if (online || !printer.enabled) {
          this.lastPrints.delete(printer.id);
        }
        const lastPrint = online ? null : (this.lastPrints.get(printer.id) ?? null);
        return { ...base, ...job, order, online, error, lastPrint };
      }),
    );
  }

  /**
   * Each printer is asked on its own, one request at a time, so a silent one holds up neither the
   * others nor the page: it shows its last answer until its request succeeds or fails.
   */
  private async readingFor(
    printerId: number,
    printerType: number,
    enabled: boolean,
    model?: string | null,
  ): Promise<PrinterReading> {
    const key = `${printerId}|${printerType}|${enabled}`;
    const feed = this.feeds.get(key) ?? {};
    this.feeds.set(key, feed);

    feed.pending ??= this.jobFor(printerId, printerType, enabled, model)
      .then(
        (job) => void (feed.last = { job, error: null, at: Date.now() }),
        (e) =>
          void (feed.last = {
            job: mapBambuState(null),
            error: (e as Error).message,
            at: Date.now(),
          }),
      )
      .finally(() => (feed.pending = undefined));

    const recent = () => (feed.last && Date.now() - feed.last.at <= this.staleAfterMs ? feed.last : undefined);
    // A printer that just failed is retried in the background: its card already says what is wrong
    if (!recent()?.error) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([feed.pending, new Promise((resolve) => (timer = setTimeout(resolve, this.waitBudgetMs)))]);
      clearTimeout(timer);
    }
    return recent() ?? { job: mapBambuState(null), error: "Printer not responding" };
  }

  /** Streams the largest slicer thumbnail of the file a Moonraker printer is printing. */
  async thumbnail(printerId: number): Promise<{ contentType: string; body: Buffer }> {
    const printer = await this.printerCache.getCachedPrinterOrThrowAsync(printerId);
    if (printer.printerType !== MoonrakerType)
      throw new NotFoundException("Thumbnails are only available for Moonraker printers");
    const login = await this.printerCache.getLoginDtoAsync(printerId);
    const status = await this.moonrakerQuery(login.printerURL, login.apiKey, ["print_stats=filename"]);
    const filename: string | undefined = status.print_stats?.filename;
    if (!filename) throw new NotFoundException("Printer has no current file");
    const meta = await this.moonrakerMeta(login.printerURL, login.apiKey, filename);
    const thumb = [...(meta?.thumbnails ?? [])].sort((a, b) => b.width - a.width)[0];
    if (!thumb) throw new NotFoundException("File has no thumbnail");
    const dir = filename.includes("/") ? filename.slice(0, filename.lastIndexOf("/") + 1) : "";
    const path = `${dir}${thumb.relative_path}`.split("/").map(encodeURIComponent).join("/");
    const res = await fetch(`${this.base(login.printerURL)}/server/files/gcodes/${path}`, {
      headers: this.headers(login.apiKey),
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    });
    if (!res.ok) throw new NotFoundException(`Thumbnail request failed (HTTP ${res.status})`);
    return { contentType: res.headers.get("content-type") ?? "image/png", body: Buffer.from(await res.arrayBuffer()) };
  }

  private async jobFor(
    printerId: number,
    printerType: number,
    enabled: boolean,
    model?: string | null,
  ): Promise<LiveJob> {
    if (printerType === BambuType) {
      const socket = this.printerSocketStore.getPrinterSocket(printerId) as any;
      return mapBambuState(enabled && typeof socket?.getLiveState === "function" ? socket.getLiveState() : null);
    }
    if (printerType === MoonrakerType) {
      const login = await this.printerCache.getLoginDtoAsync(printerId);
      const status = await this.moonrakerQuery(login.printerURL, login.apiKey, MOONRAKER_OBJECTS);
      const filename = status.print_stats?.filename;
      const meta = filename ? await this.moonrakerMeta(login.printerURL, login.apiKey, filename) : null;
      // The time left goes by the slicer's time, which the prints on this model may not keep
      const factor = factorFor(await this.printTimeService.learned(), model);
      return mapMoonrakerStatus(
        status,
        meta?.estimated_time ? { ...meta, estimated_time: meta.estimated_time * factor } : meta,
      );
    }
    // Other printer types: no farm-specific live data yet
    return { ...mapBambuState(null), state: "unknown" };
  }

  private base(printerURL: string) {
    return printerURL.trim().replace(/\/+$/, "");
  }

  private headers(apiKey?: string): Record<string, string> {
    return apiKey ? { "X-Api-Key": apiKey } : {};
  }

  private async moonrakerQuery(printerURL: string, apiKey: string | undefined, objects: string[]) {
    const query = objects.map((o) => o.split("=").map(encodeURIComponent).join("=")).join("&");
    const res = await fetch(`${this.base(printerURL)}/printer/objects/query?${query}`, {
      headers: this.headers(apiKey),
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    });
    if (!res.ok) {
      // e.g. 503 "Klippy Host not connected" while the board restarts
      const reason = await res
        .json()
        .then((body) => body?.error?.message)
        .catch(() => null);
      throw new Error(typeof reason === "string" && reason ? reason : `Moonraker returned HTTP ${res.status}`);
    }
    return (await res.json()).result?.status ?? {};
  }

  private async moonrakerMeta(printerURL: string, apiKey: string | undefined, filename: string) {
    const key = `${printerURL}|${filename}`;
    const cached = this.metaCache.get(key);
    const ttl = cached?.meta?.estimated_time ? META_TTL_MS : META_RETRY_MS;
    if (cached && Date.now() - cached.at < ttl) return cached.meta;
    let meta: MoonrakerFileMeta | null = null;
    try {
      const res = await fetch(
        `${this.base(printerURL)}/server/files/metadata?filename=${encodeURIComponent(filename)}`,
        {
          headers: this.headers(apiKey),
          signal: AbortSignal.timeout(this.requestTimeoutMs),
        },
      );
      if (res.ok) meta = (await res.json()).result ?? null;
    } catch (e) {
      this.logger.debug(`No metadata for ${filename}: ${(e as Error).message}`);
    }
    // A failed refresh must not take the time left and the picture off the card mid-print
    meta ??= cached?.meta ?? null;
    this.metaCache.set(key, { at: Date.now(), meta });
    return meta;
  }
}
