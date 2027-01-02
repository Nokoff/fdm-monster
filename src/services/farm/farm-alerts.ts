/**
 * Farm fork: what needs someone, worked out from the live state. The Live page shows these, FarmAlertService keeps
 * their history and reports them. Pure functions, so they can be tested without printers.
 */
import type { HeartfeltOrderDto, HeartfeltUnitDto } from "@/services/heartfelt/heartfelt-sync.service";
import { BambuType } from "@/services/printer-api.interface";
import type { LivePrinterDto } from "./live-status.service";

/** critical: hardware fault / needs someone now (red); warning: workflow or operational (amber); info (blue) */
export type AlertSeverity = "critical" | "warning" | "info";
export type AlertKind = "hardware" | "workflow" | "operational" | "info";

export interface FarmAlertItem {
  /** Stable while the same issue lasts. The Live page's sounds and acknowledgements go by its form. */
  id: string;
  severity: AlertSeverity;
  kind: AlertKind;
  printerId: number | null;
  printerName: string;
  orderNumber: string | null;
  unit: string | null;
  title: string;
  detail: string | null;
  action: string;
  url: string | null;
}

const SEVERITY_RANK: Record<AlertSeverity, number> = { critical: 0, warning: 1, info: 2 };

const shortUnit = (ref: string) => ref.replace(/^ORD-\d+-/, "#");

/** "14:05", with the weekday when it is not today */
export function clock(at: number, now: number) {
  const d = new Date(at);
  const time = d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  if (d.toDateString() === new Date(now).toDateString()) return time;
  return `${d.toLocaleDateString("en-GB", { weekday: "short" })} ${time}`;
}

/** What an offline printer was printing when it was last heard from; it may well still be printing */
function lastPrintText(p: LivePrinterDto, now: number): string | null {
  const last = p.lastPrint;
  if (!last || p.online) return null;
  const seenAt = Date.parse(last.seenAt);
  const units = (last.order?.units ?? []).map((u) => u.engraving || u.shortName || u.itemName).filter(Boolean);
  const file = last.fileName
    ?.split("/")
    .pop()!
    .replace(/\.(gcode\.3mf|3mf|gcode|bgcode)$/i, "");
  const name = [...new Set(units)].join(" · ") || file || "a print";
  const at = last.progress === null ? "" : ` at ${Math.floor(last.progress)}%`;
  const text = `Was printing ${name}${at}, last seen ${clock(seenAt, now)}`;
  if (last.remainingSeconds === null) return text;
  const due = seenAt + last.remainingSeconds * 1000;
  return due > now
    ? `${text}. Due ~${clock(due, now)} if it kept going`
    : `${text}. Should be done by now if it kept going`;
}

/** What needs someone on this printer, most serious first. Disabled printers raise nothing. */
export function alertsFor(p: LivePrinterDto, now = Date.now()): FarmAlertItem[] {
  if (!p.enabled) return [];
  const base = {
    printerId: p.printerId,
    printerName: p.name,
    orderNumber: p.order?.orderNumber ?? null,
    unit: null,
    url: null,
  };

  if (!p.online || p.state === "offline") {
    const lost = lastPrintText(p, now);
    return [
      {
        ...base,
        orderNumber: p.lastPrint?.order?.orderNumber ?? null,
        id: `${p.printerId}:offline`,
        severity: lost ? "critical" : "warning",
        kind: "operational",
        title: lost ? "Offline during a print" : "Offline",
        detail: lost ?? p.error,
        action: "Check the printer is powered on and on the network",
      },
    ];
  }

  const firstUrl = p.order?.units.find((u) => u.operationsUrl)?.operationsUrl ?? null;
  const out: FarmAlertItem[] = [];
  if (p.state === "error") {
    out.push({
      ...base,
      id: `${p.printerId}:error:${p.stateText ?? p.error ?? ""}`,
      severity: "critical",
      kind: "hardware",
      title: "Printer error",
      detail: p.stateText || p.error,
      action:
        p.printerType === BambuType
          ? "Clear the fault at the printer, then restart the print or press Bed cleared on its card"
          : "Clear the fault at the printer, then restart the print",
    });
  } else if (p.state === "paused" && p.stateMessage && p.printerState === "error") {
    out.push({
      ...base,
      id: `${p.printerId}:pause-error:${p.stateMessage}`,
      severity: "critical",
      kind: "hardware",
      title: "Paused by a printer error",
      detail: p.stateMessage,
      action: "Fix the fault at the printer, then resume",
    });
  } else if (p.state === "paused" && p.stateMessage) {
    out.push({
      ...base,
      id: `${p.printerId}:pause-printer:${p.stateMessage}`,
      severity: "warning",
      kind: "operational",
      title: "Paused by the printer",
      detail: p.stateMessage,
      action: "Sort it out at the printer (e.g. load filament), then resume",
    });
  } else if (p.state === "paused") {
    out.push({
      ...base,
      id: `${p.printerId}:paused`,
      severity: "warning",
      kind: "operational",
      title: "Paused",
      detail: p.stateText,
      action: "Resume when ready, or stop the print",
    });
  } else if (p.state === "unknown") {
    out.push({
      ...base,
      id: `${p.printerId}:unknown`,
      severity: "warning",
      kind: "operational",
      title: "Status unknown",
      detail: p.stateText,
      action: "Check the printer connection",
    });
  }

  // Website workflow warnings: never red, they are about the process, not the machine
  for (const u of p.order?.units ?? []) {
    for (const w of u.warnings ?? []) {
      const [title, action] = WORKFLOW_TEXT[w.code] ?? [w.message, "Review in Operations"];
      out.push({
        ...base,
        id: `${p.printerId}:${u.ref}:${w.code}`,
        severity: w.level === "info" ? "info" : "warning",
        kind: w.level === "info" ? "info" : "workflow",
        unit: shortUnit(u.ref),
        title,
        detail: w.message,
        action,
        url: u.operationsUrl ?? firstUrl,
      });
    }
  }

  if (p.state === "complete" && !p.bedClear) {
    out.push({
      ...base,
      id: `${p.printerId}:complete:${p.fileName ?? ""}`,
      severity: "info",
      kind: "info",
      title: "Finished",
      detail: null,
      action: "Clear the bed and start the next print",
      url: firstUrl,
    });
  }

  const rank = (a: FarmAlertItem) =>
    SEVERITY_RANK[a.severity] * 10 + (a.kind === "hardware" ? 0 : a.kind === "operational" ? 1 : 2);
  return out.sort((a, b) => rank(a) - rank(b));
}

const CHECK_APPROVED = "Check the unit was approved before using this print";
const CHECK_FIX = "Check the print fix on the website before using this print";
/** Warning code -> title and what to do */
const WORKFLOW_TEXT: Record<string, [string, string]> = {
  printed_early: ["Printed before Ready to Print", CHECK_APPROVED],
  early_print: ["Started before Ready to Print", CHECK_APPROVED],
  old_file_version: ["Old file version", "Check the print matches the latest file on the website"],
  website_stage_mismatch: ["Website stage mismatch", "Check the unit stage on the website"],
  print_fix_while_printing: ["Sent back for a print fix while printing", CHECK_FIX],
  printed_during_print_fix: ["Printed during a print fix", CHECK_FIX],
};

/**
 * Which alerts still stand although they are not showing: those of a printer that is offline or not answering
 * properly. It says nothing about them until it is back, and then they are the same issue, not a new one.
 */
export function heldAlerts(currentIds: Iterable<string>): (id: string) => boolean {
  const away: string[] = [];
  for (const id of currentIds) {
    const m = /^(\d+:)(offline|unknown)$/.exec(id);
    if (m) away.push(m[1]);
  }
  return (id) => away.some((prefix) => id.startsWith(prefix));
}

/** A printer that was printing and now waits for someone: paused, in error, stalled, or gone during a print */
export const isStopped = (a: FarmAlertItem) =>
  a.printerId !== null &&
  (/^\d+:(error:|pause-error:|pause-printer:|paused$|stalled$)/.test(a.id) ||
    (a.id.endsWith(":offline") && a.severity === "critical"));

// ---- Low utilisation ------------------------------------------------------------------------------

export const LOW_USE_ID = "farm:low-utilisation";

/** Percentage of the enabled printers that are printing; null with no enabled printers */
export function utilisation(printers: LivePrinterDto[]): number | null {
  const enabled = printers.filter((p) => p.enabled);
  if (!enabled.length) return null;
  return Math.round((enabled.filter((p) => p.online && p.state === "printing").length / enabled.length) * 100);
}

export function lowUseAlert(percent: number, threshold: number): FarmAlertItem {
  return {
    id: LOW_USE_ID,
    severity: "warning",
    kind: "operational",
    printerId: null,
    printerName: "Farm",
    orderNumber: null,
    unit: null,
    title: "Low utilisation",
    detail: `${percent}% printing, below ${threshold}%, with work waiting`,
    action: "Start the next jobs on the free printers",
    url: null,
  };
}

/**
 * Units that could print now: at Ready to Print (or a failed print to redo) with their file on the farm, and not
 * printing, queued or sent to a printer. The same rule as the Live page's Up next list.
 */
export function readyUnits(orders: HeartfeltOrderDto[], printers: LivePrinterDto[]): HeartfeltUnitDto[] {
  const onPrinter = new Set(printers.flatMap((p) => (p.order ?? p.lastPrint?.order)?.units.map((u) => u.ref) ?? []));
  const printerIds = new Set(printers.map((p) => p.printerId));
  return orders
    .filter((o) => o.status === "paid")
    .flatMap((o) => o.units)
    .filter(
      (u) =>
        !u.removed &&
        (u.stage === "ready_for_print" || (u.stage === "printing" && u.printStatus === "failed")) &&
        u.printStatus !== "printing" &&
        u.printStatus !== "printed" &&
        !["QUEUED", "PRINTING", "PAUSED"].includes(u.jobStatus ?? "") &&
        !onPrinter.has(u.ref) &&
        !(u.sentToPrinterId !== null && printerIds.has(u.sentToPrinterId)) &&
        u.fileState === "ready" &&
        !!u.fileStorageId,
    );
}

export const waitingUnits = (orders: HeartfeltOrderDto[], printers: LivePrinterDto[]) =>
  readyUnits(orders, printers).length;

/** Why a printer is not printing, for the message on the phone; null while it prints */
export function notPrintingBecause(p: LivePrinterDto): string | null {
  if (!p.enabled || (p.online && p.state === "printing")) return null;
  if (!p.online) return "offline";
  if (p.state === "error") return "printer error";
  if (p.state === "paused") return "paused";
  if ((p.state === "complete" || p.state === "cancelled") && !p.bedClear) return "clear the bed";
  return p.state === "unknown" ? "status unknown" : "idle";
}
