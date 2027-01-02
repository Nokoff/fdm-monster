import { ProductChecklist } from "@/entities/product-checklist.entity";
import { type Assembly, assembly, baseNeedsFrom, baseState, type BaseState } from "@/services/heartfelt/assembly";
import { cleanChecks, doneFor, openChecks, productKey, type UnitChecklist } from "@/services/heartfelt/print-checklist";
import { routeUnit, type RoutingPrinter, type UnitRoute } from "@/services/farm/colour-routing";
import { jobPrinterModel } from "@/services/farm/printer-model.util";
import { randomUUID } from "node:crypto";
import { readFile, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { In, IsNull, MoreThan, Not, type Repository } from "typeorm";
import type { SentBacklog } from "@/services/heartfelt/printer-suggestion";
import { TypeormService } from "@/services/typeorm/typeorm.service";
import { PrintTimeService } from "@/services/farm/print-time.service";
import { factorFor } from "@/services/farm/print-times";
import type { ILoggerFactory } from "@/handlers/logger-factory";
import type { LoggerService } from "@/handlers/logger";
import {
  type HeartfeltEarlyPrint,
  type HeartfeltFilament,
  HeartfeltOrder,
  type HeartfeltPrintFile,
  HeartfeltSyncState,
  HeartfeltUnit,
} from "@/entities/heartfelt.entity";
import { PrintJob } from "@/entities/print-job.entity";
import { PrinterFarmState } from "@/entities/printer-farm-state.entity";
import { FileStorageService } from "@/services/file-storage.service";
import { FileAnalysisService } from "@/services/file-analysis.service";
import { FarmDispatchService } from "@/services/farm/farm-dispatch.service";
import { BadRequestException, NotFoundException } from "@/exceptions/runtime.exceptions";
import { HeartfeltClient, HeartfeltHttpError } from "./heartfelt.client";
import { fileProblems } from "./file-check";
import { readPrintFileFilaments } from "./print-file-filaments";
import { readPrintFileSize } from "./print-file-size";
import {
  figurineName,
  namedPart,
  parseBaseFile,
  parseFileName,
  sameOrderNumber,
  sameUnitRef,
  storageFileName,
} from "./unit-reference.util";
import { nearestPaletteName } from "./colour.util";
import {
  EXPECTED_STAGE_AFTER,
  HeartfeltStatusService,
  type PrintEventStatus,
  type StatusSyncSummary,
  type UnitWebsiteStatus,
} from "./heartfelt-status.service";
import { PrinterCache } from "@/state/printer.cache";
import { MoonrakerType } from "@/services/printer-api.interface";
import { openMoonrakerTimelapse, TIMELAPSE_RETRY_MS } from "./print-timelapse";

/** Stages whose approved print file the farm fetches (spec: ready_for_print and later, while still printable) */
export const DOWNLOAD_STAGES = ["ready_for_print", "printing"];
/** The only stage an ordinary operator may queue or start: printable means stage, never "has a file" */
export const PRINTABLE_STAGE = "ready_for_print";
/** Production sent the file back to the artist; it must not print until it returns to ready_for_print */
export const PRINT_FIX_STAGE = "print_fix";
/** Stages an admin may start early, before Ready to Print */
export const EARLY_PRINT_STAGES = ["design_approved", "print_prep", "awaiting_print_approval"];
/** Stages a unit leaves when the customer asks for changes to the final print file (it goes back to print_prep) */
const PRINT_FILE_REVIEW_STAGES = ["awaiting_print_approval", PRINTABLE_STAGE, "printing"];
/** Stages where the figurine itself has printed (at printing_base only its base is still to print) */
export const PRINTED_STAGES = ["printing_base", "qa", "completed"];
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
  "print_prep",
  "awaiting_print_approval",
  "print_fix",
  "ready_for_print",
  "printing",
  "printing_base",
  "qa",
  "completed",
];

export const STAGE_LABELS: Record<string, string> = {
  awaiting_design: "Awaiting 3D model design",
  mesh_complete: "3D Mesh Created",
  texture_complete: "Texture Done",
  awaiting_approval: "Awaiting Design Approval",
  changes_requested: "Changes Requested",
  design_approved: "Mesh + Texture Approved",
  print_prep: "Preparing Print File",
  awaiting_print_approval: "Awaiting Final Approval",
  print_fix: "Waiting for print fix",
  ready_for_print: "Ready to Print",
  printing: "Printing Figurine",
  printing_base: "Printing Base",
  qa: "Assembly and QA",
  completed: "Completed",
};

export const stageLabel = (stage: string | null | undefined) => (stage ? (STAGE_LABELS[stage] ?? stage) : "unknown");
/**
 * Position in the workflow. A stage the farm does not know (a newer website stage) counts as pre-print: it sits
 * with design_approved, never below it, so it can neither look like a move backwards nor count as printed.
 */
export const stageIndex = (stage: string | null | undefined) => {
  const i = STAGE_ORDER.indexOf(stage ?? "");
  return i >= 0 ? i : STAGE_ORDER.indexOf("design_approved");
};
export const isKnownStage = (stage: string | null | undefined) => STAGE_ORDER.includes(stage ?? "");

/** How often the website is asked for orders */
export function pollIntervalMs() {
  const s = Number(process.env.HEARTFELT_POLL_SECONDS);
  return (Number.isFinite(s) && s >= 15 ? s : 60) * 1000;
}

/** A stopped print may still be resumed (power loss): its unit is only given up on after this long */
const ENDED_JOB_GRACE_MS = 15 * 60_000;
const RETRY_FAILED_DOWNLOAD_MS = 10 * 60_000;
const PALETTE_REFRESH_MS = 60 * 60_000;
/** How long after a status event a poll must show the expected stage before the farm flags it */
const STAGE_CHECK_GRACE_MS = 2 * 60_000;
const ACTIVE_JOB = ["QUEUED", "PRINTING", "PAUSED"];
/** Print time assumed for a figurine when no file or past print gives one */
export const DEFAULT_FIGURINE_PRINT_SECONDS = 12 * 3600;

interface UnitPrintTime {
  seconds: number;
  from: "file" | "average";
  /** What the slicer's time was multiplied by */
  factor: number;
  /** What does not look right about its file (file-check.ts) */
  problems: string[];
}

export type FileState =
  | "none"
  | "not_approved"
  | "awaiting_checksum"
  | "pending"
  | "ready"
  | "stale"
  | "error"
  /** Sent back for a print fix: the cached file must not be offered or printed */
  | "print_fix";

export interface UnitWarning {
  level: "info" | "warning" | "error";
  code:
    | "print_fix_while_printing"
    | "printed_during_print_fix"
    | "printed_early"
    | "early_print"
    | "old_file_version"
    | "website_stage_mismatch"
    | "file_check";
  message: string;
}

export interface HeartfeltUnitDto {
  ref: string;
  orderId: string;
  lineId: string;
  sku: string | null;
  itemName: string | null;
  /** The product's short name on the website, when it has one */
  shortName: string | null;
  /** The text for the figurine's base, which usually names it */
  engraving: string | null;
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
  /** print_file.version of the farm's downloaded copy */
  fileVersion: number | null;
  printStartStage: string | null;
  earlyPrint: HeartfeltEarlyPrint | null;
  /** The printer the operator sent the file to from the slicer (Live: dragged onto its card), until it starts */
  sentToPrinterId: number | null;
  sentToAt: Date | null;
  /** Problems staff should look at: print fixes, early prints, old file versions, ignored status events */
  warnings: UnitWarning[];
  /** Which printer models take its colour count, set per printer on the Farm page (colour-routing.ts) */
  route: UnitRoute;
  /**
   * How long it should take to print, for a unit still to print: the slicer's time from its downloaded file, corrected
   * by what the farm learned (printTimeFactor), else
   * the average of the latest finished figurine prints. Null for units printed, printing or no longer in a paid order.
   */
  printSeconds: number | null;
  printSecondsFrom: "file" | "average" | null;
  /** How many times the slicer's time prints on its printer model take; 1 when not known yet */
  printTimeFactor: number | null;
  base: { state: BaseState; printerId: number | null; printedAt: Date | null };
  /** The product's checks still to tick before it prints; empty once it prints or has printed */
  openChecks: string[];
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
  /** Whether the printer is on a figurine or on a base; null when the file name does not tell */
  part: "figurine" | "base" | null;
  /** Whose base it is, for a base file that names its unit */
  baseRefs: string[];
  units: {
    ref: string;
    itemName: string | null;
    /** The product's short name on the website, when it has one */
    shortName: string | null;
    /** The text for the figurine's base, which usually names it */
    engraving: string | null;
    stage: string;
    personalisation: Record<string, unknown> | null;
    operationsUrl: string | null;
    printStatus: string | null;
    /** The website's current print file version */
    printFileVersion: number | null;
    /** The version the printer's file holds, when the name tells */
    printingVersion: number | null;
    warnings: UnitWarning[];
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

/**
 * The website's colour count for one unit: `colour_count` on the line (or the unit), as a number or a numeric
 * string, else the distinct hex colours of `colours[]`. Null when the website sent neither.
 */
export function colourCountOf(item: any, unit?: any): number | null {
  for (const v of [item?.colour_count, unit?.colour_count]) {
    const n = typeof v === "string" && v.trim() ? Number(v) : v;
    if (Number.isInteger(n) && n > 0) return n;
  }
  const colours = Array.isArray(item?.colours) ? item.colours : [];
  const distinct = new Set(colours.map((c: any) => String(c?.hex ?? "").toUpperCase()).filter(Boolean));
  return distinct.size || null;
}

/** Colour counts by unit ref, read from the stored order payload (so units stored before a fix still get one) */
export function colourCountsFrom(payload: Record<string, any> | null | undefined): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of Array.isArray(payload?.items) ? payload.items : []) {
    for (const unit of Array.isArray(item?.units) ? item.units : []) {
      const n = colourCountOf(item, unit);
      if (typeof unit?.ref === "string" && n) counts.set(unit.ref, n);
    }
  }
  return counts;
}

/**
 * The website's short product name and base engraving by unit ref, read from the stored order payload. A website
 * that does not send `base_engraving` yet still has the engraving among the unit's personalisation fields.
 */
export function unitLabelsFrom(
  payload: Record<string, any> | null | undefined,
): Map<string, { shortName: string | null; engraving: string | null }> {
  const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
  const labels = new Map<string, { shortName: string | null; engraving: string | null }>();
  for (const item of Array.isArray(payload?.items) ? payload.items : []) {
    for (const unit of Array.isArray(item?.units) ? item.units : []) {
      if (typeof unit?.ref !== "string") continue;
      const fields = Object.entries(unit.personalisation ?? item.personalisation ?? {});
      const field = fields.find(([key]) => /base\s*engraving|engraving text/i.test(key));
      labels.set(unit.ref, {
        shortName: text(item.short_name),
        engraving: text(unit.base_engraving) ?? text(field?.[1]),
      });
    }
  }
  return labels;
}

export interface LivePrintSample {
  printerId: number;
  state: string;
  fileName: string | null;
  /** The file of a print that was cancelled or failed */
  endedFileName?: string | null;
  printerName?: string | null;
  /** Seconds the current print has run, to date a `printing` event from when it started */
  elapsedSeconds?: number | null;
  /** Percent printed (0-100) */
  progress?: number | null;
  /** Seconds the printer expects the print still needs */
  remainingSeconds?: number | null;
  /** printing, paused or error while a print runs; without it (and without progress) no progress is sent */
  printerState?: "printing" | "paused" | "error" | null;
  stateMessage?: string | null;
}

/** Farm fork: pulls website orders, fetches their approved print files and follows their prints. */
export class HeartfeltSyncService {
  private readonly logger: LoggerService;
  /** Unknown website stages already logged (once each) */
  private readonly loggedUnknownStages = new Set<string>();
  private readonly orderRepository: Repository<HeartfeltOrder>;
  private readonly unitRepository: Repository<HeartfeltUnit>;
  private readonly stateRepository: Repository<HeartfeltSyncState>;
  private readonly jobRepository: Repository<PrintJob>;
  private readonly farmStateRepository: Repository<PrinterFarmState>;
  private readonly checklistRepository: Repository<ProductChecklist>;
  private polling: Promise<PollResult> | null = null;
  downloadsPerPoll = 2;
  private publishingTimelapses = false;
  private readonly publishedTimelapses = new Map<string, number>();

  constructor(
    loggerFactory: ILoggerFactory,
    typeormService: TypeormService,
    private readonly heartfeltClient: HeartfeltClient,
    private readonly fileStorageService: FileStorageService,
    private readonly fileAnalysisService: FileAnalysisService,
    private readonly farmDispatchService: FarmDispatchService,
    private readonly heartfeltStatusService: HeartfeltStatusService,
    private readonly printerCache: PrinterCache,
    private readonly printTimeService: PrintTimeService,
  ) {
    this.logger = loggerFactory(HeartfeltSyncService.name);
    const ds = typeormService.getDataSource();
    this.orderRepository = ds.getRepository(HeartfeltOrder);
    this.unitRepository = ds.getRepository(HeartfeltUnit);
    this.stateRepository = ds.getRepository(HeartfeltSyncState);
    this.jobRepository = ds.getRepository(PrintJob);
    this.farmStateRepository = ds.getRepository(PrinterFarmState);
    this.checklistRepository = ds.getRepository(ProductChecklist);
  }

  isConfigured() {
    return this.heartfeltClient.isConfigured();
  }

  async getState(): Promise<HeartfeltSyncState> {
    const state = await this.stateRepository.findOneBy({ id: 1 });
    if (state) return state;
    // On a new farm several callers can get here at once
    await this.stateRepository.createQueryBuilder().insert().values({ id: 1, palette: [] }).orIgnore().execute();
    return this.stateRepository.findOneByOrFail({ id: 1 });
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
      const completed = await this.listCompleted(state.cursor);
      for (const order of [...paid.orders, ...cancelled.orders, ...(completed?.orders ?? [])]) {
        received++;
        if (await this.upsertOrder(order)) changed++;
      }
      // Every reply's `at` was taken before its query; the earliest is safe for all of them next time
      state.cursor = [paid.at, cancelled.at, ...(completed ? [completed.at] : [])].reduce((a, b) =>
        Date.parse(a) <= Date.parse(b) ? a : b,
      );

      if (!state.paletteAt || Date.now() - new Date(state.paletteAt).getTime() > PALETTE_REFRESH_MS) {
        try {
          state.palette = await this.heartfeltClient.palette();
          state.checklist = await this.heartfeltClient.checklist();
          state.paletteAt = new Date();
        } catch (e) {
          this.logger.warn(`Palette and checklist refresh failed: ${(e as Error).message}`);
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

    await this.recheckProjectFilaments();
    const downloaded = await this.downloadPending(this.downloadsPerPoll);
    if (changed || downloaded) this.logger.log(`Poll: ${changed} order(s) changed, ${downloaded} file(s) downloaded`);
    return { configured: true, received, changed, downloaded, error: null };
  }

  /**
   * Orders marked completed or shipped on the website. They leave status=paid, so without this the farm would keep
   * their last copy (a unit at Print Fix stays on Up next). A website without status=completed answers 400: the
   * poll carries on without it, and the first poll after the website has it still finds them (their version moves
   * on that read).
   */
  private async listCompleted(cursor: string | null) {
    try {
      return await this.heartfeltClient.listOrders("completed", cursor);
    } catch (e) {
      if (e instanceof HeartfeltHttpError && e.status === 400) return null;
      throw e;
    }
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
    order.status = o.status === "cancelled" || o.status === "completed" ? o.status : "paid";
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
      u.colourCount = colourCountOf(item, unit);
      u.labelSeq = Number.isInteger(unit.label_seq) ? unit.label_seq : null;
      u.fileBase = String(unit.file_base ?? ref);
      const previousStage = u.stage ?? null;
      u.stage = String(unit.stage ?? "unknown");
      if (!isKnownStage(u.stage) && !this.loggedUnknownStages.has(u.stage)) {
        this.loggedUnknownStages.add(u.stage);
        this.logger.warn(`Unknown unit stage "${u.stage}" (first seen on ${ref}): treating it as a pre-print stage`);
      }
      u.personalisation = unit.personalisation ?? item.personalisation ?? null;
      u.removed = false;
      const pf = this.toPrintFile(unit.print_file);
      if (pf && u.fileVersion !== pf.version) u.fileError = null;
      // A new file version (or a changed file under the same one): never print the cached older copy
      if (pf && u.fileStorageId && (u.fileVersion !== pf.version || shaChanged(pf.sha256, u.fileSha256))) {
        await this.cancelWaitingJob(u, `${ref}: the website has a new print file (v${pf.version})`);
        this.logger.log(`${ref}: dropping cached print file v${u.fileVersion}, the website now has v${pf.version}`);
        u.fileStorageId = null;
        u.fileVersion = null;
        u.fileSha256 = null;
      }
      u.printFile = pf;
      if (pf?.printer_model) u.printerModel = pf.printer_model;
      if (previousStage && previousStage !== u.stage) {
        // Sent back for a print fix, or moved back from the final print file (the customer asked for changes, so it
        // is back at Preparing Print File or earlier): take it out of every queue. A stage the farm does not know
        // is never a move backwards
        const movedBack =
          PRINT_FILE_REVIEW_STAGES.includes(previousStage) &&
          isKnownStage(u.stage) &&
          stageIndex(u.stage) < Math.min(stageIndex(previousStage), stageIndex(PRINTABLE_STAGE));
        if (u.stage === PRINT_FIX_STAGE || movedBack) {
          await this.cancelWaitingJob(
            u,
            u.stage === PRINT_FIX_STAGE
              ? `${ref} was sent back for a print fix on the website`
              : `${ref} moved back to ${stageLabel(u.stage)} on the website`,
          );
          this.logger.warn(`${ref} moved from ${previousStage} back to ${u.stage}`);
        }
        // Back from a print fix: what it printed before was the broken file, so it has to print again. A print
        // still running is left alone (the alert for it stays)
        if (
          previousStage === PRINT_FIX_STAGE &&
          u.printStatus &&
          u.printStatus !== "printing" &&
          !PRINTED_STAGES.includes(u.stage)
        ) {
          this.logger.log(`${ref} is back from a print fix: clearing its earlier print (${u.printStatus})`);
          u.printStatus = null;
          u.printedAt = null;
          u.printStartStage = null;
        }
      }
      toSave.push(u);
    }
    for (const u of previousUnits) {
      if (payloadUnits.has(u.ref) || u.removed) continue;
      u.removed = true;
      await this.cancelWaitingJob(u, `Unit ${u.ref} removed from order ${order.number}`);
      toSave.push(u);
    }
    if (order.status !== "paid") {
      const why = order.status === "cancelled" ? "cancelled" : "marked completed on the website";
      for (const u of toSave) await this.cancelWaitingJob(u, `Order ${order.number} ${why}`);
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
    // The payload still carries the old (broken) file, approved, during a print fix: never offer it
    if (u.stage === PRINT_FIX_STAGE) return "print_fix";
    if (!pf) return "none";
    if (u.fileStorageId && u.fileVersion === pf.version && !shaChanged(pf.sha256, u.fileSha256)) return "ready";
    if (!pf.approved && !DOWNLOAD_STAGES.includes(u.stage)) return "not_approved";
    if (u.fileError) return "error";
    if (!pf.sha256 || !pf.size_bytes) return "awaiting_checksum";
    if (u.fileStorageId) return "stale";
    return "pending";
  }

  /** Paid units that wait at Ready to Print for a file whose download failed or has yet to be tried */
  async missingFiles(): Promise<{ ref: string; version: number; error: string | null }[]> {
    const units = await this.unitRepository.find({
      where: { removed: false, stage: PRINTABLE_STAGE, order: { status: "paid" } },
    });
    return units
      .filter((u) => u.printStatus !== "printing" && u.printStatus !== "printed")
      .filter((u) => ["error", "pending", "stale"].includes(this.fileState(u)))
      .map((u) => ({ ref: u.ref, version: u.printFile!.version, error: u.fileError }));
  }

  private projectFilamentsChecked = false;

  /**
   * Once per start: re-reads the filaments of unsliced projects already in storage, which were stored with every
   * filament slot of the project instead of the ones the model uses.
   */
  async recheckProjectFilaments(): Promise<void> {
    if (this.projectFilamentsChecked) return;
    this.projectFilamentsChecked = true;
    const units = await this.unitRepository.find({ where: { removed: false, fileStorageId: Not(IsNull()) } });
    for (const u of units) {
      if (u.printFile?.kind !== "project") continue;
      try {
        const filaments = await readPrintFileFilaments(this.fileStorageService.getFilePath(u.fileStorageId!));
        if (!filaments.length || filaments.length === u.filaments?.length) continue;
        u.filaments = filaments;
        await this.unitRepository.save(u);
      } catch (e) {
        this.logger.warn(`Could not re-read the filaments of ${u.ref}: ${(e as Error).message}`);
      }
    }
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

  /**
   * Fetches one unit's approved print file into farm storage, named after its unit reference. `allowUnapproved`
   * is only for an admin's early print, where the customer's final check may still be out.
   */
  async downloadUnit(
    unitOrRef: HeartfeltUnit | string,
    opts: { allowUnapproved?: boolean } = {},
  ): Promise<HeartfeltUnit> {
    const u =
      typeof unitOrRef === "string"
        ? await this.unitRepository.findOne({ where: { ref: unitOrRef }, relations: ["order"] })
        : unitOrRef;
    if (!u) throw new NotFoundException(`Unit ${unitOrRef} not found`);
    if (u.stage === PRINT_FIX_STAGE) {
      throw new BadRequestException(`${u.ref} is waiting for a print fix; its current file must not be printed`);
    }
    if (!u.printFile) throw new BadRequestException(`Unit ${u.ref} has no print file yet`);
    if (!u.printFile.approved && !opts.allowUnapproved && !DOWNLOAD_STAGES.includes(u.stage)) {
      throw new BadRequestException(`The print file of ${u.ref} is not approved yet`);
    }

    const ext = storageFileName("x", u.printFile.name).slice(1);
    const tmp = join(tmpdir(), `heartfelt-${randomUUID()}${ext}`);
    let downloaded: { sha256: string } | null = null;
    try {
      try {
        downloaded = await this.heartfeltClient.download(u.printFile.url, tmp, {
          size: u.printFile.size_bytes,
          sha256: u.printFile.sha256,
        });
      } catch (e) {
        // Expired or revoked signed link: fetch the order again for a fresh one, then retry once
        if (!(e instanceof HeartfeltHttpError) || ![401, 403, 404, 410].includes(e.status)) throw e;
        await this.refreshLinks(u);
        downloaded = await this.heartfeltClient.download(u.printFile!.url, tmp, {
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
      const size = await readPrintFileSize(tmp).catch(() => null);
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
          { ...analysis.metadata, printFileSize: size, heartfeltRef: u.ref, heartfeltFileVersion: pf.version },
          fileHash,
          name,
          thumbs,
        );
      }

      u.fileStorageId = fileStorageId;
      u.fileVersion = pf.version;
      u.fileSha256 = downloaded?.sha256 ?? null;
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
      order.status === "cancelled" || order.status === "completed" ? order.status : "paid",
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
    if (u.stage !== PRINTABLE_STAGE) {
      throw new BadRequestException(
        u.stage === PRINT_FIX_STAGE
          ? `${ref} is waiting for a print fix on the website and must not be printed`
          : `${ref} is at ${stageLabel(u.stage)}; only Ready to Print units can be queued` +
              (EARLY_PRINT_STAGES.includes(u.stage) ? " (an admin can print it early)" : ""),
      );
    }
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

  /**
   * Records the printer the operator sent this unit's file to from the slicer (Snapmaker Orca, Bambu Studio), so
   * the Live page shows it waiting on that printer's card. Null clears it. Nothing is sent to the printer.
   */
  async setSentTo(ref: string, printerId: number | null): Promise<HeartfeltUnit> {
    const u = await this.unitRepository.findOneBy({ ref });
    if (!u) throw new NotFoundException(`Unit ${ref} not found`);
    if (printerId === null) {
      this.clearSentTo(u);
    } else {
      // Throws when there is no such printer
      await this.printerCache.getCachedPrinterOrThrowAsync(printerId);
      if (u.removed) throw new BadRequestException(`Unit ${ref} is no longer in its order`);
      if (u.sentToPrinterId !== printerId) u.sentToAt = new Date();
      u.sentToPrinterId = printerId;
    }
    return this.unitRepository.save(u);
  }

  /**
   * Units sent to each printer from the slicer that have not started yet, with the slicer's print time estimate
   * from the downloaded file where there is one. Keyed by printer id; `exceptRef` is left out.
   */
  async sentBacklog(exceptRef?: string): Promise<Map<number, SentBacklog>> {
    const units = await this.unitRepository.find({ where: { sentToPrinterId: Not(IsNull()), removed: false } });
    const out = new Map<number, SentBacklog>();
    for (const u of units) {
      if (u.ref === exceptRef || !u.sentToPrinterId) continue;
      const b = out.get(u.sentToPrinterId) ?? { count: 0, seconds: 0, unknown: 0 };
      b.count++;
      const meta = u.fileStorageId
        ? await this.fileStorageService.loadMetadata(u.fileStorageId).catch(() => null)
        : null;
      const seconds = Number(meta?.gcodePrintTimeSeconds);
      if (Number.isFinite(seconds) && seconds > 0) b.seconds += seconds;
      else b.unknown++;
      out.set(u.sentToPrinterId, b);
    }
    return out;
  }

  private clearSentTo(u: HeartfeltUnit) {
    u.sentToPrinterId = null;
    u.sentToAt = null;
  }

  /**
   * An admin starts a unit before Ready to Print (Mesh + Texture Approved, Preparing Print File or Awaiting Final Approval), e.g. to get
   * a long print going while the customer's final check is still out. Downloads the file if needed (approved or
   * not), adds it to the farm pool and records who did it.
   */
  async printEarly(ref: string, by: string): Promise<HeartfeltUnit> {
    const u = await this.unitRepository.findOne({ where: { ref }, relations: ["order"] });
    if (!u) throw new NotFoundException(`Unit ${ref} not found`);
    if (u.removed || u.order?.status !== "paid") throw new BadRequestException(`Unit ${ref} is not in a paid order`);
    if (!EARLY_PRINT_STAGES.includes(u.stage)) {
      throw new BadRequestException(
        u.stage === PRINT_FIX_STAGE
          ? `${ref} is waiting for a print fix: its file is known to need fixing`
          : u.stage === PRINTABLE_STAGE
            ? `${ref} is already Ready to Print; queue it normally`
            : PRINTED_STAGES.includes(u.stage)
              ? `${ref} is at ${stageLabel(u.stage)}; use a reprint, not an early print`
              : `${ref} is at ${stageLabel(u.stage)}; only Mesh + Texture Approved, Preparing Print File or Awaiting Final Approval units can be printed early`,
      );
    }
    if (!u.printFile) throw new BadRequestException(`${ref} has no print file yet`);
    if (u.printFile.kind === "project") {
      throw new BadRequestException(`The print file of ${ref} is an unsliced project; slice it for a printer first`);
    }
    if (u.jobId) {
      const job = await this.jobRepository.findOneBy({ id: u.jobId });
      if (job && ACTIVE_JOB.includes(job.status)) throw new BadRequestException(`Unit ${ref} is already queued`);
    }
    if (this.fileState(u) !== "ready") await this.downloadUnit(u, { allowUnapproved: true });

    const pf = u.printFile!;
    const job = await this.farmDispatchService.addFileToPool(u.fileStorageId!);
    job.statusReason =
      `Early print by ${by}: ${ref} at ${stageLabel(u.stage)}, file v${pf.version}` +
      (pf.approved ? "" : " (not approved by the customer yet)");
    await this.jobRepository.save(job);
    u.jobId = job.id;
    u.earlyPrint = {
      by,
      at: new Date().toISOString(),
      stage: u.stage,
      fileVersion: pf.version,
      approved: pf.approved,
      jobId: job.id,
    };
    this.logger.warn(
      `Early print of ${ref} by ${by}: stage ${u.stage}, file v${pf.version}${pf.approved ? "" : " (not customer-approved)"}, job ${job.id}`,
    );
    return this.unitRepository.save(u);
  }

  /** Sets a unit's print status by hand; a change to printed or failed is also sent to the website. */
  async setPrintStatus(ref: string, printStatus: "printed" | "failed" | null): Promise<HeartfeltUnit> {
    const u = await this.unitRepository.findOneBy({ ref });
    if (!u) throw new NotFoundException(`Unit ${ref} not found`);
    const previous = u.printStatus;
    u.printStatus = printStatus;
    u.printedAt = printStatus === "printed" ? new Date() : null;
    if (printStatus === "printed") this.clearSentTo(u);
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
    const base = figurineName(fileName ?? "");
    const m = /\sv(\d+)(?=[\s._-]|$)/i.exec(base);
    if (m) return Number(m[1]);
    // The farm names its downloads "<file_base>[ hash]<ext>" and only adds " vN" from version 2
    const own = figurineName(storageFileName(u.fileBase ?? "", "x.gcode"))
      .replace(/\.gcode$/, "")
      .toLowerCase();
    if (own && base.toLowerCase().startsWith(`${own}.`)) return 1;
    if (own && new RegExp(`^${escapeRegExp(own)} [0-9a-f]{6}\\.`).test(base.toLowerCase())) return 1;
    return u.printFile?.version === 1 ? 1 : null;
  }

  /** Finds the order and units a printer's current file belongs to. */
  async matchFileName(fileName?: string | null): Promise<{
    order: HeartfeltOrder;
    units: HeartfeltUnit[];
    /** Whose base a base file is; those units are never in `units`, which the website hears about */
    baseUnits: HeartfeltUnit[];
    matchedBy: FileOrderMatch["matchedBy"];
  } | null> {
    const parsed = parseFileName(fileName);
    const orderNumber = parsed.refs[0]?.order ?? parsed.legacy?.order;
    if (!orderNumber) return null;
    const orders = (await this.orderRepository.find({ relations: ["units"] })).filter((o) =>
      sameOrderNumber(o.number, orderNumber),
    );
    const order = orders.find((o) => o.status === "paid") ?? orders[0];
    if (!order) return null;
    const live = order.units.filter((u) => !u.removed);
    const base = parseBaseFile(fileName);
    if (base) {
      const named = live.filter(
        (u) =>
          base.refs.some((r) => sameUnitRef(r.ref, u.ref)) ||
          (!!base.legacy?.labelSeq && u.labelSeq === base.legacy.labelSeq),
      );
      const orderOnly = !base.refs.length && !base.legacy?.labelSeq;
      return { order, units: [], baseUnits: orderOnly && live.length === 1 ? live : named, matchedBy: "order" };
    }

    if (parsed.refs.length) {
      const units = parsed.refs
        .map((r) => live.find((u) => Number(u.ref.split("-").pop()) === r.seq))
        .filter((u): u is HeartfeltUnit => !!u);
      return { order, units, baseUnits: [], matchedBy: "ref" };
    }
    if (parsed.legacy?.labelSeq) {
      const unit = live.find((u) => u.labelSeq === parsed.legacy!.labelSeq);
      return { order, units: unit ? [unit] : [], baseUnits: [], matchedBy: unit ? "label" : "order" };
    }
    return { order, units: [], baseUnits: [], matchedBy: "order" };
  }

  /** The website order and units a printer's file belongs to, with warnings for what it is doing right now */
  async describeFile(fileName?: string | null, printerState?: string | null): Promise<FileOrderMatch | null> {
    const m = await this.matchFileName(fileName);
    if (!m) return null;
    const operationsUrls = operationsUrlsFrom(m.order.payload);
    const labels = unitLabelsFrom(m.order.payload);
    const active = printerState === "printing" || printerState === "paused";
    const [website, state] = await Promise.all([
      this.heartfeltStatusService.latestByUnit(m.units.map((u) => u.ref)),
      this.getState(),
    ]);
    return {
      orderId: m.order.id,
      orderNumber: m.order.number,
      customerName: m.order.customerName,
      shipBy: m.order.shipBy,
      matchedBy: m.matchedBy,
      part: namedPart(fileName) ?? (m.units.length ? "figurine" : null),
      baseRefs: m.baseUnits.map((u) => u.ref),
      units: m.units.map((u) => ({
        ref: u.ref,
        itemName: u.itemName,
        shortName: labels.get(u.ref)?.shortName ?? null,
        engraving: labels.get(u.ref)?.engraving ?? null,
        stage: u.stage,
        personalisation: u.personalisation,
        operationsUrl: operationsUrls.get(u.ref) ?? null,
        printStatus: u.printStatus,
        printFileVersion: u.printFile?.version ?? null,
        printingVersion: m.matchedBy === "ref" ? this.fileVersionFor(u, fileName ?? null) : null,
        warnings: this.unitWarnings(u, {
          website: website.get(u.ref) ?? null,
          lastPollAt: state.lastSuccessAt,
          live: active ? { fileName: fileName ?? null, matchedBy: m.matchedBy } : null,
        }),
      })),
    };
  }

  /**
   * What staff should look at for a unit: a print fix while it prints, a print started before Ready to Print,
   * a printer running an older file version, or a status event the website accepted but did not act on.
   * `live` is the printer currently printing it, when known.
   */
  unitWarnings(
    u: HeartfeltUnit,
    ctx: {
      website: UnitWebsiteStatus | null;
      lastPollAt: Date | null;
      live?: { fileName: string | null; matchedBy: FileOrderMatch["matchedBy"] } | null;
    },
  ): UnitWarning[] {
    const warnings: UnitWarning[] = [];
    if (u.removed) return warnings;
    const printing = !!ctx.live || u.printStatus === "printing";
    const done = PRINTED_STAGES.includes(u.stage);

    if (u.stage === PRINT_FIX_STAGE && printing) {
      warnings.push({
        level: "error",
        code: "print_fix_while_printing",
        message: "Sent back for a print fix on the website: check before continuing",
      });
    }

    const startStage = u.printStartStage;
    if (!done && u.printStatus && startStage && ![PRINTABLE_STAGE, "printing"].includes(startStage)) {
      if (startStage === PRINT_FIX_STAGE) {
        if (u.stage !== PRINT_FIX_STAGE || !printing) {
          warnings.push({
            level: "error",
            code: "printed_during_print_fix",
            message: "Printed while it was waiting for a print fix: the file is known to need fixing",
          });
        }
      } else if (u.earlyPrint && u.earlyPrint.stage === startStage) {
        warnings.push({
          level: "info",
          code: "early_print",
          message:
            `Early print by ${u.earlyPrint.by} at ${stageLabel(u.earlyPrint.stage)} (file v${u.earlyPrint.fileVersion}` +
            `${u.earlyPrint.approved ? "" : ", not customer-approved"})`,
        });
      } else {
        warnings.push({
          level: "warning",
          code: "printed_early",
          message: `Printed before Ready to Print (stage: ${stageLabel(startStage)})`,
        });
      }
    }

    // A printer running (or a print started from) an older version of the file
    const current = u.printFile?.version ?? null;
    const runningName = ctx.live?.fileName ?? (u.printStatus === "printing" ? u.printedFileName : null);
    if (current && runningName && u.stage !== PRINT_FIX_STAGE) {
      const running = this.fileVersionFor(u, runningName);
      if (running !== null && running < current) {
        warnings.push({
          level: "warning",
          code: "old_file_version",
          message: `Printing file v${running}, but the website now has v${current}`,
        });
      }
    }

    // The website accepted an event (ok: true) but its stage is not what the event should have produced
    const w = ctx.website;
    const expected = w ? EXPECTED_STAGE_AFTER[w.status] : undefined;
    if (w && expected && w.state === "sent" && !w.duplicate && !w.ignored) {
      const sentAt = w.sentAt ? new Date(w.sentAt).getTime() : NaN;
      const polledSince =
        !!ctx.lastPollAt &&
        Number.isFinite(sentAt) &&
        new Date(ctx.lastPollAt).getTime() - sentAt > STAGE_CHECK_GRACE_MS;
      const replied = w.stage && !expected.includes(w.stage) ? w.stage : null;
      const polled =
        polledSince && isKnownStage(u.stage) && stageIndex(u.stage) < stageIndex(expected[0]) ? u.stage : null;
      const kept = replied ?? polled;
      if (kept) {
        warnings.push({
          level: "warning",
          code: "website_stage_mismatch",
          message: `The website ${replied ? "kept" : "still shows"} this unit at ${stageLabel(kept)} after the ${w.status} event`,
        });
      }
    }
    return warnings;
  }

  /**
   * A printer that stopped a print often no longer names its file, which would leave the unit "printing" for good and
   * out of the queue. Fills the file in: from the printer when it still knows it, else from the unit it was printing.
   */
  private async withEndedFiles(samples: LivePrintSample[]): Promise<LivePrintSample[]> {
    const out: LivePrintSample[] = [];
    for (const p of samples) {
      out.push(p.fileName ? p : { ...p, fileName: p.endedFileName ?? null });
      if (p.fileName || p.endedFileName || !["cancelled", "error", "idle"].includes(p.state)) continue;
      const units = await this.unitRepository.find({ where: { printStatus: "printing", printerId: p.printerId } });
      const files = new Set(units.map((u) => u.printedFileName).filter((f): f is string => !!f));
      for (const fileName of files) {
        if (p.state === "cancelled") {
          out.push({ ...p, fileName });
          continue;
        }
        // Idle or in error says nothing about the print (it may resume after a power cut): go by its job, once that
        // has been over for a while
        const job = await this.jobRepository.findOne({
          where: { printerId: p.printerId, startedAt: Not(IsNull()) },
          order: { startedAt: "DESC" },
        });
        if (!job?.endedAt || job.fileName !== fileName) continue;
        if (Date.now() - new Date(job.endedAt).getTime() < ENDED_JOB_GRACE_MS) continue;
        if (job.status === "COMPLETED") out.push({ ...p, state: "complete", fileName });
        else if (job.status === "CANCELLED" || job.status === "FAILED")
          out.push({ ...p, state: "cancelled", fileName });
      }
    }
    return out;
  }

  /** Updates units from what the printers are printing now. Returns the refs that changed. */
  async trackPrints(samples: LivePrintSample[]): Promise<string[]> {
    const changed: string[] = [];
    const readAt = new Date();
    for (const p of await this.withEndedFiles(samples)) {
      if (!p.fileName) continue;
      const match = await this.matchFileName(p.fileName);
      if (!match) continue;
      await this.trackBase(p, match.baseUnits);
      // Base files match no units, so only figurine prints report progress
      const running = p.state === "printing" || p.state === "paused";
      const reportsProgress = running && (!!p.printerState || typeof p.progress === "number");
      for (const u of match.units) {
        if (reportsProgress) {
          this.heartfeltStatusService.reportProgress({
            unitRef: u.ref,
            orderId: u.orderId,
            progress: typeof p.progress === "number" ? p.progress : null,
            remainingSeconds: typeof p.remainingSeconds === "number" ? p.remainingSeconds : null,
            printerState: p.printerState ?? (p.state === "paused" ? "paused" : "printing"),
            stateMessage: p.stateMessage ?? null,
            fileVersion: match.matchedBy === "ref" ? this.fileVersionFor(u, p.fileName) : null,
            printer: p.printerName ?? (await this.printerName(p.printerId)),
            fileName: p.fileName,
            at: readAt,
          });
        }
        // Another printer still showing an old job of this unit says nothing about the print that is running now
        const printingElsewhere = u.printStatus === "printing" && !!u.printerId && u.printerId !== p.printerId;
        if (!running && printingElsewhere) continue;
        const previous = u.printStatus;
        let next: string | null = u.printStatus;
        if (p.state === "printing" || p.state === "paused") next = "printing";
        else if (p.state === "complete" && u.printStatus !== "printed") {
          // A printer keeps showing its last finished job: after the print was cleared (back from a print fix, or
          // by hand) or marked failed, that same job is not a new print and must not be reported as printed again
          const sameFinishedJob =
            u.printStatus !== "printing" && u.printedFileName === p.fileName && u.printerId === p.printerId;
          if (!sameFinishedJob) next = "printed";
        } else if ((p.state === "error" || p.state === "cancelled") && u.printStatus === "printing") next = "failed";
        if (next === u.printStatus && u.printerId === p.printerId) continue;
        if (next === u.printStatus && next !== "printing") continue;
        if (next === "printing" && previous !== "printing") u.printStartStage = u.stage;
        // Sent from the slicer and now on a printer (or done): it no longer waits on that printer's card
        if (next === "printing" || next === "printed") this.clearSentTo(u);
        u.printStatus = next;
        u.printerId = p.printerId;
        u.printedFileName = p.fileName;
        if (next === "printed") u.printedAt = new Date();
        await this.unitRepository.save(u);
        changed.push(u.ref);
        if (next === "printing" && previous !== "printing" && u.stage !== PRINTABLE_STAGE) {
          // The website decides; the farm still sends the event but flags it
          this.logger.warn(
            u.stage === PRINT_FIX_STAGE
              ? `${u.ref} started printing on printer ${p.printerId} while it is waiting for a print fix`
              : `${u.ref} started printing on printer ${p.printerId} before Ready to Print (stage: ${u.stage})`,
          );
        }
        if (next && next !== previous) {
          const elapsed = next === "printing" ? Number(p.elapsedSeconds) : NaN;
          await this.queueStatus(u, next as PrintEventStatus, {
            printer: p.printerName ?? (await this.printerName(p.printerId)),
            fileName: p.fileName,
            fileVersion: match.matchedBy === "ref" ? this.fileVersionFor(u, p.fileName) : null,
            // From the same read as its progress, so that progress is never older than this event
            at: new Date(readAt.getTime() - (Number.isFinite(elapsed) && elapsed > 0 ? elapsed * 1000 : 0)),
          });
        }
      }
    }
    if (changed.length) this.logger.log(`Print status changed for ${changed.join(", ")}`);
    return changed;
  }

  /** Follows a base's print on its units. The website is told nothing: staff move a unit on from Printing Base. */
  private async trackBase(p: LivePrintSample, units: HeartfeltUnit[]) {
    const running = p.state === "printing" || p.state === "paused";
    for (const u of units) {
      const was = u.basePrintStatus;
      const here = u.basePrinterId === p.printerId;
      let next = was;
      if (running) next = "printing";
      // Another printer still showing an old job of this base says nothing about the print that is running now
      else if (was === "printing" && u.basePrinterId && !here) continue;
      else if (p.state === "complete") {
        // A printer keeps showing its last finished job: after it was marked by hand that is not a new print
        if (was !== "printing" && here && u.basePrintedFileName === p.fileName) continue;
        next = "printed";
      } else if ((p.state === "error" || p.state === "cancelled") && was === "printing") next = "failed";
      if (next === was && (next !== "printing" || here)) continue;
      u.basePrintStatus = next;
      u.basePrinterId = p.printerId;
      u.basePrintedFileName = p.fileName;
      u.basePrintedAt = next === "printed" ? new Date() : null;
      await this.unitRepository.save(u);
      this.logger.log(`Base of ${u.ref}: ${next}`);
    }
  }

  /** Sets a base's print status by hand. Only the farm keeps it. */
  async setBaseStatus(ref: string, status: "printed" | "failed" | null): Promise<void> {
    const u = await this.getUnit(ref);
    u.basePrintStatus = status;
    u.basePrintedAt = status === "printed" ? new Date() : null;
    await this.unitRepository.save(u);
  }

  /** What to check before a unit is printed: its product's own checks and the website's pre-print checklist */
  async checklist(ref: string): Promise<UnitChecklist> {
    const u = await this.getUnit(ref);
    const key = productKey(u);
    const own = key ? await this.checklistRepository.findOneBy({ productKey: key }) : null;
    const done = doneFor(u);
    const checks = own?.checks ?? [];
    return {
      ref: u.ref,
      product: unitLabelsFrom(u.order?.payload).get(u.ref)?.shortName ?? u.itemName,
      checks: key ? checks : null,
      done: done?.checks.filter((c) => checks.includes(c)) ?? [],
      doneBy: done?.by ?? null,
      doneAt: done?.at ?? null,
      website: (await this.getState()).checklist ?? null,
    };
  }

  /** Ticks a unit's checks for the file it has now */
  async setChecksDone(ref: string, checks: string[], by: string | null): Promise<UnitChecklist> {
    const u = await this.getUnit(ref);
    u.checksDone = {
      fileVersion: u.printFile?.version ?? null,
      checks: cleanChecks(checks),
      by,
      at: new Date().toISOString(),
    };
    await this.unitRepository.save(u);
    return this.checklist(ref);
  }

  /** Changes the checks of a unit's product, for every unit of that product */
  async setProductChecks(ref: string, checks: string[], by: string | null): Promise<UnitChecklist> {
    const u = await this.getUnit(ref);
    const key = productKey(u);
    if (!key) throw new BadRequestException(`The website names no product for ${ref}, so its checks cannot be kept`);
    const own = cleanChecks(checks);
    if (own.length) {
      await this.checklistRepository.save({
        productKey: key,
        productName: u.itemName,
        checks: own,
        by,
        updatedAt: new Date(),
      });
    } else await this.checklistRepository.delete({ productKey: key });
    return this.checklist(ref);
  }

  async assembly(): Promise<Assembly> {
    return assembly(await this.listOrders());
  }

  async publishRecentTimelapses(): Promise<void> {
    if (this.publishingTimelapses) return;
    this.publishingTimelapses = true;
    const cutoff = Date.now() - TIMELAPSE_RETRY_MS;
    try {
      for (const [key, at] of this.publishedTimelapses) {
        if (at <= cutoff) this.publishedTimelapses.delete(key);
      }
      const units = await this.unitRepository.findBy({ printStatus: "printed", printedAt: MoreThan(new Date(cutoff)) });
      for (const { ref, printedAt, printerId, printedFileName } of units) {
        if (!printedAt || !printerId || !printedFileName) continue;
        const key = `${ref}:${printedAt.getTime()}`;
        if (this.publishedTimelapses.has(key)) continue;
        try {
          const printer = await this.printerCache.getCachedPrinterOrThrowAsync(printerId);
          if (printer.printerType !== MoonrakerType) continue;
          const login = await this.printerCache.getLoginDtoAsync(printerId);
          const video = await openMoonrakerTimelapse(login.printerURL, login.apiKey, printedFileName, printedAt);
          if (!video) continue;
          await this.heartfeltClient.publishTimelapse(ref, printedAt, video);
          this.publishedTimelapses.set(key, printedAt.getTime());
        } catch {
          this.logger.warn(`Could not transfer the print timelapse for ${ref}`);
        }
      }
    } finally {
      this.publishingTimelapses = false;
    }
  }

  async listOrders(includeDone = true): Promise<HeartfeltOrderDto[]> {
    const state = await this.getState();
    const orders = await this.orderRepository.find({ relations: ["units"], order: { paidAt: "DESC" } });
    const jobIds = orders.flatMap((o) => o.units.map((u) => u.jobId).filter((id): id is number => !!id));
    const jobs = jobIds.length ? await this.jobRepository.find({ where: { id: In(jobIds) } }) : [];
    const jobStatus = new Map(jobs.map((j) => [j.id, j.status]));
    const website = await this.heartfeltStatusService.latestByUnit(orders.flatMap((o) => o.units.map((u) => u.ref)));
    // Each printer's model and colour range decide where a unit goes; disabled printers are not named
    const names = new Map((await this.printerCache.listCachedPrinters(false)).map((p) => [p.id, p.name]));
    const routing: RoutingPrinter[] = (await this.farmStateRepository.find())
      .filter((p) => p.printerModel)
      .map((p) => ({
        name: names.get(p.printerId),
        printerModel: p.printerModel,
        minColours: p.minColours,
        maxColours: p.maxColours,
      }));
    const printTimes = await this.printTimes(orders, routing);
    const checklists = new Map((await this.checklistRepository.find()).map((c) => [c.productKey, c.checks]));
    const dtos = orders.map((o) =>
      this.toDto(o, jobStatus, state.palette ?? [], website, state.lastSuccessAt, routing, printTimes, checklists),
    );
    return includeDone ? dtos : dtos.filter((o) => o.status === "paid" && o.progress.printed < o.progress.units);
  }

  /**
   * Print time estimates for the units still to print in paid orders: the downloaded file's slicer time, corrected by
   * what prints on that printer model really take, else the average of the latest finished figurine prints.
   */
  private async printTimes(orders: HeartfeltOrder[], routing: RoutingPrinter[]): Promise<Map<string, UnitPrintTime>> {
    const learned = await this.printTimeService.learned();
    const average = learned.figurineSeconds ?? DEFAULT_FIGURINE_PRINT_SECONDS;

    const farm = { models: routing.map((p) => p.printerModel!), usualSeconds: learned.figurineSeconds };
    const websiteColours = new Map(orders.flatMap((o) => [...colourCountsFrom(o.payload)]));
    const out = new Map<string, UnitPrintTime>();
    const toPrint = orders
      .filter((o) => o.status === "paid")
      .flatMap((o) => o.units)
      .filter((u) => !u.removed && u.printStatus !== "printed" && u.printStatus !== "printing");
    await Promise.all(
      toPrint.map(async (u) => {
        const meta = u.fileStorageId
          ? await this.fileStorageService.loadMetadata(u.fileStorageId).catch(() => null)
          : null;
        const sliced = Number(meta?.gcodePrintTimeSeconds);
        const factor = factorFor(learned, u.printerModel ?? u.printFile?.printer_model);
        const known = Number.isFinite(sliced) && sliced > 0;
        // An unsliced project is sliced again before it prints, and an old version is replaced
        const toCheck = u.printFile?.kind !== "project" && !PRINTED_STAGES.includes(u.stage);
        const checked = meta && toCheck && this.fileState(u) === "ready";
        const problems = checked
          ? fileProblems(
              {
                websiteModel: u.printFile?.printer_model ?? null,
                websiteColours: u.colourCount ?? websiteColours.get(u.ref) ?? null,
                fileModel: jobPrinterModel(meta),
                filaments: u.filaments ?? [],
                slicedSeconds: known ? sliced : null,
                timeFactor: factor,
                size: meta.printFileSize
                  ? { ...meta.printFileSize, partHeight: meta.printFileSize.partHeight ?? meta.maxLayerZ ?? null }
                  : null,
              },
              farm,
            )
          : [];
        out.set(
          u.ref,
          known
            ? { seconds: Math.round(sliced * factor), from: "file", factor, problems }
            : { seconds: average, from: "average", factor: 1, problems },
        );
      }),
    );
    return out;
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
    lastPollAt: Date | null = null,
    routing: RoutingPrinter[] = [],
    printTimes = new Map<string, UnitPrintTime>(),
    checklists = new Map<string, string[]>(),
  ): HeartfeltOrderDto {
    // operations_url is read from the stored payload, so it needs no column and follows every new version
    const operationsUrls = operationsUrlsFrom(o.payload);
    const websiteColours = colourCountsFrom(o.payload);
    const labels = unitLabelsFrom(o.payload);
    const baseNeeds = baseNeedsFrom(o.payload);
    const units = [...o.units]
      .sort((a, b) => (a.labelSeq ?? 999) - (b.labelSeq ?? 999) || a.ref.localeCompare(b.ref))
      .map((u): HeartfeltUnitDto => {
        const { url: _url, ...printFile } = u.printFile ?? ({} as HeartfeltPrintFile);
        const colourCount = u.colourCount ?? websiteColours.get(u.ref) ?? null;
        return {
          ref: u.ref,
          orderId: u.orderId,
          lineId: u.lineId,
          sku: u.sku,
          itemName: u.itemName,
          shortName: labels.get(u.ref)?.shortName ?? null,
          engraving: labels.get(u.ref)?.engraving ?? null,
          colourCount,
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
          fileVersion: u.fileVersion,
          printStartStage: u.printStartStage,
          earlyPrint: u.earlyPrint,
          sentToPrinterId: u.sentToPrinterId ?? null,
          sentToAt: u.sentToAt ?? null,
          warnings: [
            ...this.unitWarnings(u, { website: website.get(u.ref) ?? null, lastPollAt }),
            ...(printTimes.get(u.ref)?.problems ?? []).map((message): UnitWarning => ({
              level: "warning",
              code: "file_check",
              message,
            })),
          ],
          route: routeUnit(
            {
              filaments: u.filaments,
              colourCount,
              unsliced: u.printFile?.kind === "project",
              slicedFor: u.printerModel ?? u.printFile?.printer_model ?? null,
            },
            routing,
          ),
          printSeconds: printTimes.get(u.ref)?.seconds ?? null,
          printSecondsFrom: printTimes.get(u.ref)?.from ?? null,
          printTimeFactor: printTimes.get(u.ref)?.factor ?? null,
          base: {
            state: baseState(u, baseNeeds.get(u.ref)),
            printerId: u.basePrinterId ?? null,
            printedAt: u.basePrintedAt ?? null,
          },
          openChecks:
            u.printStatus === "printing" || u.printStatus === "printed" || PRINTED_STAGES.includes(u.stage)
              ? []
              : openChecks(checklists.get(productKey(u) ?? "") ?? [], u),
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
        printed: counted.filter((u) => u.printStatus === "printed" || PRINTED_STAGES.includes(u.stage)).length,
      },
    };
  }
}

/** The website's checksum differs from the downloaded copy's (unknown on either side counts as unchanged) */
function shaChanged(expected: string | null | undefined, cached: string | null | undefined): boolean {
  return !!expected && !!cached && expected.toLowerCase() !== cached.toLowerCase();
}

function escapeRegExp(text: string) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
