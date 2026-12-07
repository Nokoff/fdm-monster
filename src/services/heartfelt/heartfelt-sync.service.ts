import { randomUUID } from "node:crypto";
import { readFile, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { In, type Repository } from "typeorm";
import { TypeormService } from "@/services/typeorm/typeorm.service";
import type { ILoggerFactory } from "@/handlers/logger-factory";
import type { LoggerService } from "@/handlers/logger";
import {
  type HeartfeltFilament,
  HeartfeltOrder,
  type HeartfeltPrintFile,
  HeartfeltSyncState,
  HeartfeltUnit,
} from "@/entities/heartfelt.entity";
import { PrintJob } from "@/entities/print-job.entity";
import { FileStorageService } from "@/services/file-storage.service";
import { FileAnalysisService } from "@/services/file-analysis.service";
import { FarmDispatchService } from "@/services/farm/farm-dispatch.service";
import { BadRequestException, NotFoundException } from "@/exceptions/runtime.exceptions";
import { HeartfeltClient, HeartfeltHttpError } from "./heartfelt.client";
import { readPrintFileFilaments } from "./print-file-filaments";
import { parseFileName, sameOrderNumber, sameUnitRef, storageFileName } from "./unit-reference.util";
import { nearestPaletteName } from "./colour.util";
import {
  HeartfeltStatusService,
  type PrintEventStatus,
  type StatusSyncSummary,
  type UnitWebsiteStatus,
} from "./heartfelt-status.service";
import { PrinterCache } from "@/state/printer.cache";

/** Stages whose approved print file the farm fetches (spec: ready_for_print and later, while still printable) */
export const DOWNLOAD_STAGES = ["ready_for_print", "printing"];
/** Workflow order, used for sorting and display (old stages slot in before design_approved) */
export const STAGE_ORDER = [
  "awaiting_design",
  "design_in_progress",
  "mesh_complete",
  "texture_complete",
  "design_complete",
  "awaiting_approval",
  "changes_requested",
  "design_approved",
  "awaiting_print_approval",
  "ready_for_print",
  "printing",
  "qa",
  "completed",
];

const RETRY_FAILED_DOWNLOAD_MS = 10 * 60_000;
const PALETTE_REFRESH_MS = 60 * 60_000;
const ACTIVE_JOB = ["QUEUED", "PRINTING", "PAUSED"];

export type FileState = "none" | "not_approved" | "awaiting_checksum" | "pending" | "ready" | "stale" | "error";

export interface HeartfeltUnitDto {
  ref: string;
  orderId: string;
  lineId: string;
  sku: string | null;
  itemName: string | null;
  colourCount: number | null;
  labelSeq: number | null;
  fileBase: string;
  stage: string;
  personalisation: Record<string, unknown> | null;
  removed: boolean;
  printFile: Omit<HeartfeltPrintFile, "url"> | null;
  fileState: FileState;
  fileStorageId: string | null;
  fileError: string | null;
  filaments: (HeartfeltFilament & { paletteName: string | null })[];
  printerModel: string | null;
  jobId: number | null;
  jobStatus: string | null;
  printStatus: string | null;
  printerId: number | null;
  printedFileName: string | null;
  printedAt: Date | null;
  /** The unit's page in the website's Operations area (needs a staff sign-in there), as sent by the website */
  operationsUrl: string | null;
  /** The newest print status event for this unit and whether the website took it */
  websiteStatus: UnitWebsiteStatus | null;
}

export interface HeartfeltOrderDto {
  id: string;
  number: string;
  version: number;
  status: string;
  customerName: string;
  paidAt: string | null;
  shipBy: string | null;
  priority: string | null;
  notes: string | null;
  remoteUpdatedAt: string | null;
  units: HeartfeltUnitDto[];
  progress: { units: number; ready: number; printing: number; printed: number };
}

export interface HeartfeltStatusDto {
  configured: boolean;
  baseUrl: string | null;
  cursor: string | null;
  lastPollAt: Date | null;
  lastSuccessAt: Date | null;
  lastError: string | null;
  paletteSize: number;
  orders: number;
  units: number;
  statusSync: StatusSyncSummary;
}

export interface PollResult {
  configured: boolean;
  received: number;
  changed: number;
  downloaded: number;
  error: string | null;
}

export interface FileOrderMatch {
  orderId: string;
  orderNumber: string;
  customerName: string;
  shipBy: string | null;
  matchedBy: "ref" | "label" | "order";
  units: {
    ref: string;
    itemName: string | null;
    stage: string;
    personalisation: Record<string, unknown> | null;
    operationsUrl: string | null;
  }[];
}

/** unit ref -> the website's Operations page for it (https links only), read from an order's stored payload */
export function operationsUrlsFrom(payload: Record<string, any> | null | undefined): Map<string, string> {
  const urls = new Map<string, string>();
  for (const item of Array.isArray(payload?.items) ? payload.items : []) {
    for (const unit of Array.isArray(item?.units) ? item.units : []) {
      const url = unit?.operations_url;
      if (typeof unit?.ref === "string" && typeof url === "string" && /^https:\/\//i.test(url)) {
        urls.set(unit.ref, url);
      }
    }
  }
  return urls;
}

export interface LivePrintSample {
  printerId: number;
  state: string;
  fileName: string | null;
  printerName?: string | null;
  /** Seconds the current print has run, to date a `printing` event from when it started */
  elapsedSeconds?: number | null;
}

/** Farm fork: pulls website orders, fetches their approved print files and follows their prints. */
export class HeartfeltSyncService {
  private readonly logger: LoggerService;
  private readonly orderRepository: Repository<HeartfeltOrder>;
  private readonly unitRepository: Repository<HeartfeltUnit>;
  private readonly stateRepository: Repository<HeartfeltSyncState>;
  private readonly jobRepository: Repository<PrintJob>;
  private polling: Promise<PollResult> | null = null;
  downloadsPerPoll = 2;

  constructor(
    loggerFactory: ILoggerFactory,
    typeormService: TypeormService,
    private readonly heartfeltClient: HeartfeltClient,
    private readonly fileStorageService: FileStorageService,
    private readonly fileAnalysisService: FileAnalysisService,
    private readonly farmDispatchService: FarmDispatchService,
    private readonly heartfeltStatusService: HeartfeltStatusService,
    private readonly printerCache: PrinterCache,
  ) {
    this.logger = loggerFactory(HeartfeltSyncService.name);
    const ds = typeormService.getDataSource();
    this.orderRepository = ds.getRepository(HeartfeltOrder);
    this.unitRepository = ds.getRepository(HeartfeltUnit);
    this.stateRepository = ds.getRepository(HeartfeltSyncState);
    this.jobRepository = ds.getRepository(PrintJob);
  }

  isConfigured() {
    return this.heartfeltClient.isConfigured();
  }

  async getState(): Promise<HeartfeltSyncState> {
    return (
      (await this.stateRepository.findOneBy({ id: 1 })) ??
      (await this.stateRepository.save(this.stateRepository.create({ id: 1, palette: [] })))
    );
  }

  async status(): Promise<HeartfeltStatusDto> {
    const state = await this.getState();
    return {
      configured: this.isConfigured(),
      baseUrl: this.heartfeltClient.baseUrl(),
      cursor: state.cursor,
      lastPollAt: state.lastPollAt,
      lastSuccessAt: state.lastSuccessAt,
      lastError: state.lastError,
      paletteSize: state.palette?.length ?? 0,
      orders: await this.orderRepository.count(),
      units: await this.unitRepository.count({ where: { removed: false } }),
      statusSync: await this.heartfeltStatusService.summary(),
    };
  }

  /** One poll: paid and cancelled orders since the cursor, the palette (hourly), then a few downloads. */
  poll(): Promise<PollResult> {
    if (!this.polling) this.polling = this.doPoll().finally(() => (this.polling = null));
    return this.polling;
  }

  private async doPoll(): Promise<PollResult> {
    if (!this.isConfigured()) return { configured: false, received: 0, changed: 0, downloaded: 0, error: null };
    const state = await this.getState();
    state.lastPollAt = new Date();
    let received = 0;
    let changed = 0;
    try {
      const paid = await this.heartfeltClient.listOrders("paid", state.cursor);
      const cancelled = await this.heartfeltClient.listOrders("cancelled", state.cursor);
      for (const order of [...paid.orders, ...cancelled.orders]) {
        received++;
        if (await this.upsertOrder(order)) changed++;
      }
      // Both replies' `at` were taken before their query; the earlier one is safe for both next time
      state.cursor = Date.parse(paid.at) <= Date.parse(cancelled.at) ? paid.at : cancelled.at;

      if (!state.paletteAt || Date.now() - new Date(state.paletteAt).getTime() > PALETTE_REFRESH_MS) {
        try {
          state.palette = await this.heartfeltClient.palette();
          state.paletteAt = new Date();
        } catch (e) {
          this.logger.warn(`Palette refresh failed: ${(e as Error).message}`);
        }
      }
      state.lastSuccessAt = new Date();
      state.lastError = null;
      await this.stateRepository.save(state);
    } catch (e) {
      state.lastError = (e as Error).message;
      await this.stateRepository.save(state);
      this.logger.warn(`Order poll failed: ${state.lastError}`);
      return { configured: true, received, changed, downloaded: 0, error: state.lastError };
    }

    const downloaded = await this.downloadPending(this.downloadsPerPoll);
    if (changed || downloaded) this.logger.log(`Poll: ${changed} order(s) changed, ${downloaded} file(s) downloaded`);
    return { configured: true, received, changed, downloaded, error: null };
  }

  /** Stores one order object. Returns true when it was new or a newer version. */
  async upsertOrder(o: Record<string, any>): Promise<boolean> {
    if (!o || typeof o.id !== "string" || o.number === undefined || !Number.isInteger(o.version)) {
      this.logger.warn(`Skipping malformed order ${JSON.stringify(o)?.slice(0, 200)}`);
      return false;
    }
    const existing = await this.orderRepository.findOne({ where: { id: o.id }, relations: ["units"] });
    if (existing && existing.version > o.version) return false;

    const payloadUnits = new Map<string, { item: any; unit: any }>();
    for (const item of Array.isArray(o.items) ? o.items : []) {
      for (const unit of Array.isArray(item?.units) ? item.units : []) {
        if (typeof unit?.ref === "string") payloadUnits.set(unit.ref, { item, unit });
      }
    }

    if (existing && existing.version === o.version) {
      // A repeat; only the signed links may have changed
      const refreshed: HeartfeltUnit[] = [];
      for (const u of existing.units) {
        const url = payloadUnits.get(u.ref)?.unit?.print_file?.url;
        if (u.printFile && typeof url === "string" && url !== u.printFile.url) {
          u.printFile = { ...u.printFile, url };
          refreshed.push(u);
        }
      }
      if (refreshed.length) await this.unitRepository.save(refreshed);
      existing.payload = o;
      await this.orderRepository.update(existing.id, { payload: o });
      return false;
    }

    const order = existing ?? this.orderRepository.create({ id: o.id });
    order.number = String(o.number);
    order.version = o.version;
    order.status = o.status === "cancelled" ? "cancelled" : "paid";
    order.customerName = String(o.customer?.name ?? "").trim() || "(no name)";
    order.paidAt = o.paid_at ?? null;
    order.shipBy = o.ship_by ?? null;
    order.priority = o.priority ?? null;
    order.notes = o.notes ?? null;
    order.remoteUpdatedAt = o.updated_at ?? null;
    order.payload = o;
    const previousUnits = existing?.units ?? [];
    delete (order as any).units;
    await this.orderRepository.save(order);

    const toSave: HeartfeltUnit[] = [];
    for (const [ref, { item, unit }] of payloadUnits) {
      const u = previousUnits.find((p) => p.ref === ref) ?? this.unitRepository.create({ ref, filaments: [] });
      u.orderId = order.id;
      u.lineId = String(item.line_id ?? "");
      u.sku = item.sku ?? null;
      u.itemName = item.name ?? null;
      u.colourCount = Number.isInteger(item.colour_count)
        ? item.colour_count
        : Array.isArray(item.colours) && item.colours.length
          ? new Set(item.colours.map((c: any) => String(c?.hex).toUpperCase())).size
          : null;
      u.labelSeq = Number.isInteger(unit.label_seq) ? unit.label_seq : null;
      u.fileBase = String(unit.file_base ?? ref);
      u.stage = String(unit.stage ?? "unknown");
      u.personalisation = unit.personalisation ?? item.personalisation ?? null;
      u.removed = false;
      const pf = this.toPrintFile(unit.print_file);
      if (pf && u.fileVersion !== pf.version) u.fileError = null;
      u.printFile = pf;
      if (pf?.printer_model) u.printerModel = pf.printer_model;
      toSave.push(u);
    }
    for (const u of previousUnits) {
      if (payloadUnits.has(u.ref) || u.removed) continue;
      u.removed = true;
      await this.cancelWaitingJob(u, `Unit ${u.ref} removed from order ${order.number}`);
      toSave.push(u);
    }
    if (order.status === "cancelled") {
      for (const u of toSave) await this.cancelWaitingJob(u, `Order ${order.number} cancelled`);
    }
    if (toSave.length) await this.unitRepository.save(toSave);
    return true;
  }

  private toPrintFile(raw: any): HeartfeltPrintFile | null {
    if (!raw || typeof raw.url !== "string") return null;
    return {
      url: raw.url,
      name: String(raw.name ?? "print-file"),
      version: Number.isInteger(raw.version) ? raw.version : 1,
      approved: raw.approved === true,
      size_bytes: Number.isInteger(raw.size_bytes) ? raw.size_bytes : null,
      sha256: typeof raw.sha256 === "string" ? raw.sha256.toLowerCase() : null,
      kind: raw.kind ?? null,
      printer_model: raw.printer_model ?? null,
    };
  }

  private async cancelWaitingJob(unit: HeartfeltUnit, reason: string) {
    if (!unit.jobId) return;
    const job = await this.jobRepository.findOneBy({ id: unit.jobId, status: "QUEUED" });
    if (!job) return;
    job.status = "CANCELLED";
    job.queuePosition = null;
    job.statusReason = reason;
    await this.jobRepository.save(job);
  }

  fileState(u: HeartfeltUnit): FileState {
    const pf = u.printFile;
    if (!pf) return "none";
    if (u.fileStorageId && u.fileVersion === pf.version) return "ready";
    if (!pf.approved) return "not_approved";
    if (u.fileError) return "error";
    if (!pf.sha256 || !pf.size_bytes) return "awaiting_checksum";
    if (u.fileStorageId) return "stale";
    return "pending";
  }

  /** Downloads up to `limit` approved print files the farm does not have yet. Returns how many succeeded. */
  async downloadPending(limit: number): Promise<number> {
    const units = await this.unitRepository.find({ where: { removed: false }, relations: ["order"] });
    const due = units.filter((u) => {
      if (u.order?.status !== "paid" || !DOWNLOAD_STAGES.includes(u.stage)) return false;
      const state = this.fileState(u);
      if (state === "pending" || state === "stale") return true;
      return state === "error" && Date.now() - new Date(u.updatedAt).getTime() > RETRY_FAILED_DOWNLOAD_MS;
    });
    let ok = 0;
    for (const u of due.slice(0, limit)) {
      try {
        await this.downloadUnit(u);
        ok++;
      } catch (e) {
        this.logger.warn(`Download of ${u.ref} failed: ${(e as Error).message}`);
      }
    }
    return ok;
  }

  /** Fetches one unit's approved print file into farm storage, named after its unit reference. */
  async downloadUnit(unitOrRef: HeartfeltUnit | string): Promise<HeartfeltUnit> {
    const u =
      typeof unitOrRef === "string"
        ? await this.unitRepository.findOne({ where: { ref: unitOrRef }, relations: ["order"] })
        : unitOrRef;
    if (!u) throw new NotFoundException(`Unit ${unitOrRef} not found`);
    if (!u.printFile) throw new BadRequestException(`Unit ${u.ref} has no print file yet`);
    if (!u.printFile.approved) throw new BadRequestException(`The print file of ${u.ref} is not approved yet`);

    const ext = storageFileName("x", u.printFile.name).slice(1);
    const tmp = join(tmpdir(), `heartfelt-${randomUUID()}${ext}`);
    try {
      try {
        await this.heartfeltClient.download(u.printFile.url, tmp, {
          size: u.printFile.size_bytes,
          sha256: u.printFile.sha256,
        });
      } catch (e) {
        // Expired or revoked signed link: fetch the order again for a fresh one, then retry once
        if (!(e instanceof HeartfeltHttpError) || ![401, 403, 404, 410].includes(e.status)) throw e;
        await this.refreshLinks(u);
        await this.heartfeltClient.download(u.printFile!.url, tmp, {
          size: u.printFile!.size_bytes,
          sha256: u.printFile!.sha256,
        });
      }

      const pf = u.printFile!;
      const analysis = await this.fileAnalysisService.analyzeFile(tmp).catch((e) => {
        this.logger.warn(`Could not analyse ${pf.name}: ${(e as Error).message}`);
        return { metadata: { fileName: pf.name } as any, thumbnails: [] as any[] };
      });
      const filaments = await readPrintFileFilaments(tmp).catch(() => [] as HeartfeltFilament[]);
      const fileHash = await this.fileStorageService.calculateFileHash(tmp);

      let name = storageFileName(u.fileBase, pf.name, pf.version);
      let fileStorageId: string | null = null;
      const duplicate = await this.fileStorageService.findDuplicateByOriginalFileName(name);
      if (duplicate?.metadata?._fileHash === fileHash) {
        fileStorageId = duplicate.fileStorageId;
      } else {
        if (duplicate) name = storageFileName(`${u.fileBase} ${fileHash.slice(0, 6)}`, pf.name, pf.version);
        fileStorageId = await this.fileStorageService.saveFile(
          { originalname: name, buffer: await readFile(tmp) } as Express.Multer.File,
          fileHash,
        );
        const thumbs = analysis.thumbnails?.length
          ? await this.fileStorageService.saveThumbnails(fileStorageId, analysis.thumbnails)
          : [];
        await this.fileStorageService.saveMetadata(
          fileStorageId,
          { ...analysis.metadata, heartfeltRef: u.ref, heartfeltFileVersion: pf.version },
          fileHash,
          name,
          thumbs,
        );
      }

      u.fileStorageId = fileStorageId;
      u.fileVersion = pf.version;
      u.fileError = null;
      u.filaments = filaments;
      u.printerModel = pf.printer_model || (analysis.metadata as any)?.printerModel || u.printerModel || null;
      this.logger.log(`Downloaded ${u.ref} v${pf.version} as "${name}"`);
      return this.unitRepository.save(u);
    } catch (e) {
      u.fileError = (e as Error).message;
      await this.unitRepository.save(u);
      throw e;
    } finally {
      await unlink(tmp).catch(() => undefined);
    }
  }

  /** Re-reads the unit's order from the website (inclusive cursor at its updated_at) for fresh signed links. */
  private async refreshLinks(u: HeartfeltUnit) {
    const order = u.order ?? (await this.orderRepository.findOneBy({ id: u.orderId }));
    if (!order) return;
    const reply = await this.heartfeltClient.listOrders(
      order.status === "cancelled" ? "cancelled" : "paid",
      order.remoteUpdatedAt,
    );
    const fresh = reply.orders.find((o) => o.id === order.id);
    if (!fresh) throw new Error(`Order ${order.number} was not returned when refreshing its links`);
    await this.upsertOrder(fresh);
    const reloaded = await this.unitRepository.findOneBy({ ref: u.ref });
    if (reloaded?.printFile) u.printFile = reloaded.printFile;
  }

  async queueUnit(ref: string): Promise<HeartfeltUnit> {
    const u = await this.unitRepository.findOne({ where: { ref }, relations: ["order"] });
    if (!u) throw new NotFoundException(`Unit ${ref} not found`);
    if (u.removed || u.order?.status !== "paid") throw new BadRequestException(`Unit ${ref} is not in a paid order`);
    if (this.fileState(u) !== "ready")
      throw new BadRequestException(`Unit ${ref} has no downloaded, current print file`);
    if (u.printFile?.kind === "project") {
      throw new BadRequestException(`The print file of ${ref} is an unsliced project; slice it for a printer first`);
    }
    if (u.jobId) {
      const job = await this.jobRepository.findOneBy({ id: u.jobId });
      if (job && ACTIVE_JOB.includes(job.status)) throw new BadRequestException(`Unit ${ref} is already queued`);
    }
    const job = await this.farmDispatchService.addFileToPool(u.fileStorageId!);
    u.jobId = job.id;
    return this.unitRepository.save(u);
  }

  /** Sets a unit's print status by hand; a change to printed or failed is also sent to the website. */
  async setPrintStatus(ref: string, printStatus: "printed" | "failed" | null): Promise<HeartfeltUnit> {
    const u = await this.unitRepository.findOneBy({ ref });
    if (!u) throw new NotFoundException(`Unit ${ref} not found`);
    const previous = u.printStatus;
    u.printStatus = printStatus;
    u.printedAt = printStatus === "printed" ? new Date() : null;
    const saved = await this.unitRepository.save(u);
    if (printStatus && printStatus !== previous) {
      const byRef = parseFileName(u.printedFileName).refs.some((r) => sameUnitRef(r.ref, u.ref));
      await this.queueStatus(u, printStatus, {
        printer: u.printerId ? await this.printerName(u.printerId) : null,
        fileName: u.printedFileName,
        fileVersion: byRef ? this.fileVersionFor(u, u.printedFileName) : null,
        at: new Date(),
      });
    }
    return saved;
  }

  private async queueStatus(
    u: HeartfeltUnit,
    status: PrintEventStatus,
    e: { printer: string | null; fileName: string | null; fileVersion: number | null; at: Date },
  ) {
    try {
      await this.heartfeltStatusService.queue({ unitRef: u.ref, orderId: u.orderId, status, ...e });
    } catch (err) {
      this.logger.error(`Could not queue website status ${status} for ${u.ref}: ${(err as Error).message}`);
    }
  }

  private async printerName(printerId: number): Promise<string | null> {
    return this.printerCache.getNameAsync(printerId).catch(() => null);
  }

  /**
   * The print_file.version a file name holds: an explicit " v3" suffix (as the farm names downloads), else
   * version 1 when that is the only version the website has sent; otherwise unknown.
   */
  fileVersionFor(u: HeartfeltUnit, fileName: string | null): number | null {
    const m = /\sv(\d+)(?=[\s._-]|$)/i.exec((fileName ?? "").split(/[\\/]/).pop() ?? "");
    if (m) return Number(m[1]);
    return u.printFile?.version === 1 ? 1 : null;
  }

  /** Finds the order and units a printer's current file belongs to. */
  async matchFileName(
    fileName?: string | null,
  ): Promise<{ order: HeartfeltOrder; units: HeartfeltUnit[]; matchedBy: FileOrderMatch["matchedBy"] } | null> {
    const parsed = parseFileName(fileName);
    const orderNumber = parsed.refs[0]?.order ?? parsed.legacy?.order;
    if (!orderNumber) return null;
    const orders = (await this.orderRepository.find({ relations: ["units"] })).filter((o) =>
      sameOrderNumber(o.number, orderNumber),
    );
    const order = orders.find((o) => o.status === "paid") ?? orders[0];
    if (!order) return null;
    const live = order.units.filter((u) => !u.removed);

    if (parsed.refs.length) {
      const units = parsed.refs
        .map((r) => live.find((u) => Number(u.ref.split("-").pop()) === r.seq))
        .filter((u): u is HeartfeltUnit => !!u);
      return { order, units, matchedBy: "ref" };
    }
    if (parsed.legacy?.labelSeq) {
      const unit = live.find((u) => u.labelSeq === parsed.legacy!.labelSeq);
      return unit ? { order, units: [unit], matchedBy: "label" } : { order, units: [], matchedBy: "order" };
    }
    return { order, units: [], matchedBy: "order" };
  }

  async describeFile(fileName?: string | null): Promise<FileOrderMatch | null> {
    const m = await this.matchFileName(fileName);
    if (!m) return null;
    const operationsUrls = operationsUrlsFrom(m.order.payload);
    return {
      orderId: m.order.id,
      orderNumber: m.order.number,
      customerName: m.order.customerName,
      shipBy: m.order.shipBy,
      matchedBy: m.matchedBy,
      units: m.units.map((u) => ({
        ref: u.ref,
        itemName: u.itemName,
        stage: u.stage,
        personalisation: u.personalisation,
        operationsUrl: operationsUrls.get(u.ref) ?? null,
      })),
    };
  }

  /** Updates units from what the printers are printing now. Returns the refs that changed. */
  async trackPrints(samples: LivePrintSample[]): Promise<string[]> {
    const changed: string[] = [];
    for (const p of samples) {
      if (!p.fileName) continue;
      const match = await this.matchFileName(p.fileName);
      if (!match) continue;
      for (const u of match.units) {
        const previous = u.printStatus;
        let next: string | null = u.printStatus;
        if (p.state === "printing" || p.state === "paused") next = "printing";
        else if (p.state === "complete" && u.printStatus !== "printed") next = "printed";
        else if ((p.state === "error" || p.state === "cancelled") && u.printStatus === "printing") next = "failed";
        if (next === u.printStatus && u.printerId === p.printerId) continue;
        if (next === u.printStatus && next !== "printing") continue;
        u.printStatus = next;
        u.printerId = p.printerId;
        u.printedFileName = p.fileName;
        if (next === "printed") u.printedAt = new Date();
        await this.unitRepository.save(u);
        changed.push(u.ref);
        if (next && next !== previous) {
          const elapsed = next === "printing" ? Number(p.elapsedSeconds) : NaN;
          await this.queueStatus(u, next as PrintEventStatus, {
            printer: p.printerName ?? (await this.printerName(p.printerId)),
            fileName: p.fileName,
            fileVersion: match.matchedBy === "ref" ? this.fileVersionFor(u, p.fileName) : null,
            at: new Date(Date.now() - (Number.isFinite(elapsed) && elapsed > 0 ? elapsed * 1000 : 0)),
          });
        }
      }
    }
    if (changed.length) this.logger.log(`Print status changed for ${changed.join(", ")}`);
    return changed;
  }

  async listOrders(includeDone = true): Promise<HeartfeltOrderDto[]> {
    const state = await this.getState();
    const orders = await this.orderRepository.find({ relations: ["units"], order: { paidAt: "DESC" } });
    const jobIds = orders.flatMap((o) => o.units.map((u) => u.jobId).filter((id): id is number => !!id));
    const jobs = jobIds.length ? await this.jobRepository.find({ where: { id: In(jobIds) } }) : [];
    const jobStatus = new Map(jobs.map((j) => [j.id, j.status]));
    const website = await this.heartfeltStatusService.latestByUnit(orders.flatMap((o) => o.units.map((u) => u.ref)));
    const dtos = orders.map((o) => this.toDto(o, jobStatus, state.palette ?? [], website));
    return includeDone ? dtos : dtos.filter((o) => o.status === "paid" && o.progress.printed < o.progress.units);
  }

  async getUnit(ref: string): Promise<HeartfeltUnit> {
    const u = await this.unitRepository.findOne({ where: { ref }, relations: ["order"] });
    if (!u) throw new NotFoundException(`Unit ${ref} not found`);
    return u;
  }

  async palette() {
    return (await this.getState()).palette ?? [];
  }

  private toDto(
    o: HeartfeltOrder,
    jobStatus: Map<number, string>,
    palette: HeartfeltSyncState["palette"],
    website: Map<string, UnitWebsiteStatus>,
  ): HeartfeltOrderDto {
    // operations_url is read from the stored payload, so it needs no column and follows every new version
    const operationsUrls = operationsUrlsFrom(o.payload);
    const units = [...o.units]
      .sort((a, b) => (a.labelSeq ?? 999) - (b.labelSeq ?? 999) || a.ref.localeCompare(b.ref))
      .map((u): HeartfeltUnitDto => {
        const { url: _url, ...printFile } = u.printFile ?? ({} as HeartfeltPrintFile);
        return {
          ref: u.ref,
          orderId: u.orderId,
          lineId: u.lineId,
          sku: u.sku,
          itemName: u.itemName,
          colourCount: u.colourCount,
          labelSeq: u.labelSeq,
          fileBase: u.fileBase,
          stage: u.stage,
          personalisation: u.personalisation,
          removed: u.removed,
          printFile: u.printFile ? printFile : null,
          fileState: this.fileState(u),
          fileStorageId: u.fileStorageId,
          fileError: u.fileError,
          filaments: (u.filaments ?? []).map((f) => ({ ...f, paletteName: nearestPaletteName(f.color, palette) })),
          printerModel: u.printerModel,
          jobId: u.jobId,
          jobStatus: u.jobId ? (jobStatus.get(u.jobId) ?? null) : null,
          printStatus: u.printStatus,
          printerId: u.printerId,
          printedFileName: u.printedFileName,
          printedAt: u.printedAt,
          operationsUrl: operationsUrls.get(u.ref) ?? null,
          websiteStatus: website.get(u.ref) ?? null,
        };
      });
    const counted = units.filter((u) => !u.removed);
    return {
      id: o.id,
      number: o.number,
      version: o.version,
      status: o.status,
      customerName: o.customerName,
      paidAt: o.paidAt,
      shipBy: o.shipBy,
      priority: o.priority,
      notes: o.notes,
      remoteUpdatedAt: o.remoteUpdatedAt,
      units,
      progress: {
        units: counted.length,
        ready: counted.filter((u) => u.fileState === "ready").length,
        printing: counted.filter((u) => u.printStatus === "printing").length,
        printed: counted.filter((u) => u.printStatus === "printed" || u.stage === "qa" || u.stage === "completed")
          .length,
      },
    };
  }
}
