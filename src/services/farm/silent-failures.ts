/**
 * Farm fork: what goes wrong while everything looks healthy: a print that stopped moving, and a website link that does
 * not bring orders or files or does not take status updates. Pure functions, so they can be tested without printers.
 * Titles and details go to notifications and the AI: never a customer, an engraving, a file name or a link.
 */
import { BambuType } from "@/services/printer-api.interface";
import { clock, type FarmAlertItem } from "./farm-alerts";
import type { LivePrinterDto } from "./live-status.service";

const MINUTE = 60_000;

// ---- Stalled prints -------------------------------------------------------------------------------

/** Longer than a filament change, a slow layer or a pause between two readings of a healthy print */
export const STALL_MS = 30 * MINUTE;
/** Before the first layer a printer heats, levels and calibrates, and says little about it */
export const STALL_START_MS = 45 * MINUTE;
/** Printers are looked at every 15 s: a longer gap was not watched, so it does not count as standing still */
const MAX_STEP_MS = MINUTE;

const STALLED = ":stalled";
export const isStalledId = (id: string) => id.endsWith(STALLED);

/** How long a printer's print has shown the same numbers */
export interface StallClock {
  /** The numbers that move when the print does */
  mark: string;
  movedAt: number;
  /** Time seen standing still; less than since `movedAt` when the printer was offline in between */
  stillMs: number;
  /** When it was last seen printing; null after it was offline */
  seenAt: number | null;
}

/**
 * What moves with the print. Klipper's progress is its place in the file, in tenths of a percent; its time left can be
 * worked out from the time elapsed, so that says nothing. Bambu's progress is a whole percent, which a long print can
 * keep for a long time, but its minutes left come from the file and its layers count. The spool in use changes with
 * every filament change.
 */
function movement(p: LivePrinterDto): string | null {
  const left = p.printerType === BambuType ? p.remainingSeconds : null;
  // It says nothing about its progress, so nobody can tell
  if ([p.progress, p.layer, left].every((n) => typeof n !== "number")) return null;
  const spool = (p.filaments ?? []).find((f) => f.active)?.label;
  return JSON.stringify([p.fileName, p.progress, p.layer, left, spool]);
}

/** The clock after looking at the printer again; null while nothing is being printed */
export function stallClock(before: StallClock | null, p: LivePrinterDto, now: number): StallClock | null {
  if (!p.enabled) return null;
  const away = !p.online || p.state === "offline" || p.state === "unknown";
  if (!away && p.state !== "printing") return null;
  const mark = away ? null : movement(p);
  // Nobody can tell whether it moved: the time does not count, and what stood still before still does
  if (mark === null) return before && { ...before, seenAt: null };
  if (before?.mark !== mark) return { mark, movedAt: now, stillMs: 0, seenAt: now };
  const step = before.seenAt === null ? 0 : Math.min(Math.max(now - before.seenAt, 0), MAX_STEP_MS);
  return { ...before, stillMs: before.stillMs + step, seenAt: now };
}

/** A file's header already counts as a little progress, so the layer decides where there is one */
const hasStarted = (p: LivePrinterDto) => (typeof p.layer === "number" ? p.layer > 0 : (p.progress ?? 0) >= 1);

export function stalledAlert(p: LivePrinterDto, still: StallClock | undefined, now: number): FarmAlertItem | null {
  if (!still || !p.enabled || !p.online || p.state !== "printing") return null;
  const started = hasStarted(p);
  if (still.stillMs < (started ? STALL_MS : STALL_START_MS)) return null;
  const at = [
    typeof p.progress === "number" ? `${Math.floor(p.progress)}%` : null,
    typeof p.layer === "number" ? `layer ${p.layer}` : null,
  ].filter(Boolean);
  const where = !started ? ", before the first layer" : at.length ? `, at ${at.join(", ")}` : "";
  return {
    id: `${p.printerId}${STALLED}`,
    severity: "warning",
    kind: "operational",
    printerId: p.printerId,
    printerName: p.name,
    orderNumber: p.order?.orderNumber ?? null,
    unit: null,
    title: "Print not moving",
    detail: `No progress since ${clock(still.movedAt, now)}${where}`,
    action: "Look at the printer: it may be stuck, or it stopped sending its progress",
    url: null,
  };
}

// ---- The website ----------------------------------------------------------------------------------

export const ORDERS_STALE_ID = "farm:orders-stale";
export const STATUS_STUCK_ID = "farm:status-stuck";
export const FILES_FAILED_ID = "farm:files-failed";
const WEBSITE_IDS = [ORDERS_STALE_ID, STATUS_STUCK_ID, FILES_FAILED_ID];
export const isWebsiteId = (id: string) => WEBSITE_IDS.includes(id);

export const TROUBLE_MS = 30 * MINUTE;
/**
 * An update is tried again after 30 s, 1 min, 2 min and so on up to 30 min, the sixth time 31 min after the first. By
 * then it went out if the website was away for only a while.
 */
export const STATUS_STUCK_MS = 35 * MINUTE;
/** After a start the farm first gets the chance to catch up */
export const START_MS = 5 * MINUTE;

/** An error in plain words. The error itself can hold a signed link, so it is never passed on. */
export function plainReason(error: string | null | undefined): string | null {
  if (!error) return null;
  const status = Number(/\bHTTP (\d{3})\b/.exec(error)?.[1]);
  if (status === 401 || status === 403) return `access refused (HTTP ${status})`;
  if (status === 404 || status === 410) return `not found (HTTP ${status})`;
  if (status >= 500) return `server error (HTTP ${status})`;
  if (status) return `HTTP ${status}`;
  if (/timeout|timed out/i.test(error)) return "no answer in time";
  if (/fetch failed|ENOTFOUND|ECONN|EAI_AGAIN|network|socket|terminated/i.test(error)) return "cannot be reached";
  if (/ENOSPC|no space/i.test(error)) return "the farm's disk is full";
  if (/SHA-256|bytes/i.test(error)) return "the file arrives damaged";
  if (/reply|JSON|token/i.test(error)) return "an answer the farm does not understand";
  return "see the server log";
}

const withReason = (text: string, reason: string | null) => (reason ? `${text}: ${reason}` : text);

const websiteAlert = (id: string, title: string, detail: string, action: string): FarmAlertItem => ({
  id,
  severity: "warning",
  kind: "workflow",
  printerId: null,
  printerName: "Farm",
  orderNumber: null,
  unit: null,
  title,
  detail,
  action,
  url: null,
});

const BACKUP_FAILED_ID = "farm:backup-failed";
export const isBackupId = (id: string) => id === BACKUP_FAILED_ID;

/** Without the error's text: it names folders on the server */
export const backupFailedAlert = (since: number, now: number) =>
  websiteAlert(
    BACKUP_FAILED_ID,
    "The nightly database copy failed",
    `Since ${clock(since, now)}`,
    "Check the free space on the server's disk. The reason is in the server's log. It tries again every half hour",
  );

/**
 * Since when no orders came through, once that is too long; null while they do. A farm that never got any counts from
 * the server's start. `pollMs`: how often the farm asks, which can be set longer than the usual limit.
 */
export function ordersStaleSince(
  lastSuccess: number | null,
  startedAt: number,
  now: number,
  pollMs: number,
): number | null {
  const since = lastSuccess ?? startedAt;
  return now - since > Math.max(TROUBLE_MS, 3 * pollMs) ? since : null;
}

export function ordersStaleAlert(lastSuccess: number | null, error: string | null, now: number): FarmAlertItem {
  const since = lastSuccess === null ? "None received yet" : `None since ${clock(lastSuccess, now)}`;
  return websiteAlert(
    ORDERS_STALE_ID,
    "Website orders not arriving",
    withReason(since, plainReason(error)),
    "Check the website, its API key and the farm's internet. Look on the website for new orders meanwhile",
  );
}

/** The print status updates that wait, the oldest of which the website did not take */
export interface StuckStatus {
  waiting: number;
  since: number;
  error: string | null;
}

export function statusStuckAlert(stuck: StuckStatus, now: number): FarmAlertItem {
  const waiting = `${stuck.waiting} waiting since ${clock(stuck.since, now)}`;
  return websiteAlert(
    STATUS_STUCK_ID,
    "Status updates not reaching the website",
    withReason(waiting, plainReason(stuck.error)),
    "Check the website and its API key. The updates go out by themselves once it takes them",
  );
}

/** A unit at Ready to Print without its file: the download failed (error), or is about to be tried (null) */
export interface MissingFile {
  ref: string;
  version: number;
  error: string | null;
}

export interface FailingFile extends MissingFile {
  since: number;
}

/**
 * Since when each file fails. A retry, or a change to the order, takes the error off for a moment: that is still the
 * same failure. A new version of the file is not. `knownSince` is for files that failed before a server restart.
 */
export function failingFiles(
  before: FailingFile[],
  missing: MissingFile[],
  now: number,
  knownSince: (ref: string) => number | null = () => null,
): FailingFile[] {
  return missing.flatMap((m) => {
    const known = before.find((f) => f.ref === m.ref && f.version === m.version);
    if (known) return [{ ...known, error: m.error ?? known.error }];
    return m.error ? [{ ...m, since: knownSince(m.ref) ?? now }] : [];
  });
}

const MAX_NAMED = 8;

export function filesFailedAlert(files: FailingFile[]): FarmAlertItem {
  const refs = files.map((f) => f.ref).sort();
  const named = refs.slice(0, MAX_NAMED).join(", ");
  const more = refs.length > MAX_NAMED ? ` and ${refs.length - MAX_NAMED} more` : "";
  const reasons = new Set(files.map((f) => plainReason(f.error)));
  return websiteAlert(
    FILES_FAILED_ID,
    refs.length === 1 ? "A print file won't download" : `${refs.length} print files won't download`,
    withReason(named + more, reasons.size === 1 ? [...reasons][0] : null),
    "Press Retry on the Website orders page, or upload the file again on the website",
  );
}

/** Whether the alert named the unit */
export const namesUnit = (alert: FarmAlertItem | undefined, ref: string) =>
  (alert?.detail ?? "").split(/[\s,:]+/).includes(ref);
