/**
 * Farm fork: the morning and evening summary: when it is due and what it says. Pure functions, so they can be tested
 * without printers. No customer names or engravings: a notification can pass through a public service such as ntfy.sh.
 */
import type { HeartfeltOrderDto } from "@/services/heartfelt/heartfelt-sync.service";
import { type AttendedHours, hoursOn } from "@/services/heartfelt/attended-hours";
import { isWorking, type OrderRisk, riskLine } from "@/services/heartfelt/order-forecast";
import { startsWeek } from "./weekly-report";
import { clock, type FarmAlertItem, LOW_USE_ID, notPrintingBecause } from "./farm-alerts";
import type { AlertSnooze } from "./farm-alert.service";
import type { FarmPattern } from "./farm-patterns";
import type { LivePrinterDto } from "./live-status.service";
import { ORDERS_STALE_ID } from "./silent-failures";
import type { PrinterOutlook } from "./night-outlook";

export type SummaryKind = "morning" | "evening";

const HOUR = 3600_000;
/** After a restart a late morning summary is still useful, but not all day */
const MORNING_WINDOW_MS = 2 * HOUR;

/**
 * The summary that should be out by now: the morning one when the working hours start, the evening one an hour before
 * they end, while there is still time to start prints for the night. Working hours of one hour get only the morning, a
 * day off gets none.
 */
export function summaryDue(now: number, hours: AttendedHours): { kind: SummaryKind; dueAt: number } | null {
  const at = (hour: number) => new Date(now).setHours(hour, 0, 0, 0);
  const day = hoursOn(now, hours);
  if (!day) return null;
  const morning = at(day.from);
  const evening = at(day.to - 1);
  if (evening > morning && now >= evening && now < evening + HOUR) return { kind: "evening", dueAt: evening };
  if (now >= morning && now < Math.min(morning + MORNING_WINDOW_MS, at(day.to)))
    return { kind: "morning", dueAt: morning };
  return null;
}

/** What keeps happening changes slowly, so once a week is enough: the first working morning, mostly Monday's */
export const tellsPatterns = (kind: SummaryFacts["kind"], now: number, hours: AttendedHours) =>
  kind === "morning" && startsWeek(now, hours);

export interface EndedPrint {
  printerName: string | null;
  status: string;
}

export interface SummaryFacts {
  /** "now" for a call to the owner, at any time of the day */
  kind: SummaryKind | "now";
  now: number;
  /** Prints that ended since then are counted */
  since: number;
  printers: LivePrinterDto[];
  alerts: (FarmAlertItem & { snooze?: AlertSnooze | null })[];
  ended: EndedPrint[];
  /** Orders that will miss their ship-by date */
  risks: OrderRisk[];
  /** Prints that could start now */
  waiting: number;
  /** Units at Ready to Print that cannot start, for lack of a usable file */
  noFile: number;
  unsliced: number;
  /** Since when the website's orders have not come through; null when they do */
  ordersStaleSince: number | null;
  /** What keeps happening, costliest first, when this summary tells it. No reason to send a summary by itself. */
  patterns?: FarmPattern[];
  /** In the morning: the best time for one visit today (best-round.ts) */
  round?: string | null;
  /** In the morning: the spools to change today (day-plan.ts) */
  swaps?: string | null;
  /** Orders ready to put together and bases to print (assembly.ts) */
  assembly?: string | null;
  /** With the patterns: the filament the open orders need (filament-need.ts) */
  filament?: string | null;
  /** With the patterns: the room the coming week has (week-ahead.ts) */
  ahead?: string | null;
  /** Printers that were found at a new address and followed there since the last summary */
  moved?: { printerName: string; toHost: string }[];
  /** In the evening: what each printer does tonight (night-outlook.ts) */
  tonight?: PrinterOutlook[];
}

const MAX_NEEDS = 8;
const MAX_RISKS = 5;
const MAX_NEXT = 3;
const MAX_PATTERNS = 3;
const MAX_TONIGHT = 6;

const capped = (lines: string[], max: number) =>
  lines.length > max ? [...lines.slice(0, max), `And ${lines.length - max} more, on the Live page`] : lines;

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** One line per thing to do, most serious first; printers that need the same are on one line */
function needsSomeone({ alerts, printers, waiting }: SummaryFacts, told: Set<number>): string[] {
  const rank = { critical: 0, warning: 1, info: 2 };
  const groups = new Map<string, string[]>();
  const add = (what: string, name?: string) => {
    const names = groups.get(what) ?? [];
    groups.set(what, name === undefined || names.includes(name) ? names : [...names, name]);
  };
  const awake = alerts.filter((a) => !a.snooze);
  for (const a of awake.sort((x, y) => rank[x.severity] - rank[y.severity])) {
    // Low utilisation: the printers that stand still are listed by why
    if (a.id === LOW_USE_ID) continue;
    if (a.printerId === null) add(a.detail ? `${a.title} (${a.detail})` : a.title);
    else if (a.id.includes(":complete:")) add("Clear the bed", a.printerName);
    else if (a.kind === "workflow") {
      add(a.title, a.orderNumber ? `order #${a.orderNumber}${a.unit ? ` unit ${a.unit}` : ""}` : a.printerName);
    }
    // An offline printer's detail names the figurine it was printing
    else if (a.kind !== "info")
      add(a.detail && printerOnline(printers, a) ? `${a.title} (${a.detail})` : a.title, a.printerName);
  }
  const putOff = new Set(alerts.filter((a) => a.snooze).map((a) => a.printerId));
  for (const p of printers) {
    if (putOff.has(p.printerId)) continue;
    const why = notPrintingBecause(p);
    // A cancelled print leaves a bed to clear without an alert
    if (why === "clear the bed") add("Clear the bed", p.name);
    // Tonight's lines say what to start on it
    else if (why === "idle" && waiting && !told.has(p.printerId)) add("Start a print", p.name);
  }
  return [...groups].map(([what, names]) => (names.length ? `${what}: ${names.join(", ")}` : what));
}

const printerOnline = (printers: LivePrinterDto[], a: FarmAlertItem) =>
  printers.some((p) => p.printerId === a.printerId && p.online && p.state !== "offline");

function endedLine({ ended, since, now }: SummaryFacts): string | null {
  const names = (status: string) => {
    const per = new Map<string, number>();
    for (const e of ended) {
      const name = e.printerName ?? "unknown printer";
      if (e.status === status) per.set(name, (per.get(name) ?? 0) + 1);
    }
    return [...per].map(([name, n]) => (n > 1 ? `${name} ${n}×` : name)).join(", ");
  };
  const total = (status: string) => ended.filter((e) => e.status === status).length;
  const parts = [
    total("COMPLETED") && `${total("COMPLETED")} finished`,
    total("FAILED") && `${total("FAILED")} failed (${names("FAILED")})`,
    total("CANCELLED") && `${total("CANCELLED")} cancelled (${names("CANCELLED")})`,
  ].filter(Boolean);
  return parts.length ? `Since ${clock(since, now)}: ${parts.join(", ")}` : null;
}

/** Named, so nothing that was put off is forgotten. Not the reason: a person typed it, and it can name a customer. */
function snoozedLine({ alerts, now }: SummaryFacts): string | null {
  const names = alerts.flatMap((a) => {
    if (!a.snooze) return [];
    const until = a.snooze.until ? ` until ${clock(Date.parse(a.snooze.until), now)}` : "";
    return [`${a.printerId === null ? a.title : `${a.printerName} (${a.title})`}${until}`];
  });
  return names.length ? `Snoozed: ${names.join(", ")}` : null;
}

/** The message, or null when there is nothing worth one: nothing printed, printing, waiting or needing someone */
export function summaryMessage(f: SummaryFacts): { title: string; body: string } | null {
  const enabled = f.printers.filter((p) => p.enabled);
  const printing = enabled.filter((p) => p.online && p.state === "printing");
  // That there is nothing to start is no news when nothing is waiting
  const tonight = (f.tonight ?? []).some((t) => f.waiting || t.kind !== "nothing") ? f.tonight! : [];
  const told = new Set(tonight.flatMap((t) => t.printerIds));
  const needs = needsSomeone(f, told);
  // With no working printer the forecast says nothing about the orders
  const risks = enabled.some(isWorking) ? f.risks : [];
  const ended = endedLine(f);
  const starts = new Set(tonight.filter((t) => t.kind === "start").flatMap((t) => t.printerIds));
  // One thing to do, as "Start a print" is
  const todos = needs.length + Number(enabled.some((p) => starts.has(p.printerId) && notPrintingBecause(p) === "idle"));
  const quiet = !printing.length && !needs.length && !risks.length && !ended;
  if (quiet && !f.waiting && !f.noFile && !f.unsliced && f.ordersStaleSince === null) return null;

  const sections: string[][] = [];
  if (needs.length) sections.push(["Needs you:", ...capped(needs, MAX_NEEDS).map((l) => `• ${l}`)]);
  if (tonight.length)
    sections.push([
      "Tonight:",
      ...capped(
        tonight.map((t) => t.text),
        MAX_TONIGHT,
      ).map((l) => `• ${l}`),
    ]);
  if (risks.length) {
    // Printers still switched off in the morning make orders look later than they are
    const away = enabled.filter((p) => !p.online).length;
    const heading = `Will miss ship-by date${away ? ` (with ${count(away, "printer")} offline)` : ""}:`;
    sections.push([heading, ...capped(risks.map(riskLine), MAX_RISKS).map((l) => `• ${l}`)]);
  }

  if (f.patterns?.length) {
    const lines = f.patterns.slice(0, MAX_PATTERNS).map((p) => `• ${p.title}: ${p.detail}`);
    sections.push(["Keeps happening:", ...lines]);
  }

  const facts: string[] = [];
  if (ended) facts.push(ended);
  const next = printing
    .filter((p) => p.remainingSeconds !== null && !told.has(p.printerId))
    .sort((a, b) => a.remainingSeconds! - b.remainingSeconds!)
    .slice(0, MAX_NEXT)
    .map((p) => `${p.name} ${clock(f.now + p.remainingSeconds! * 1000, f.now)}`);
  if (next.length) facts.push(`Next done: ${next.join(", ")}`);
  const snoozed = snoozedLine(f);
  if (snoozed) facts.push(snoozed);
  if (f.round) facts.push(f.round);
  if (f.swaps) facts.push(f.swaps);
  if (f.assembly) facts.push(f.assembly);
  if (f.filament) facts.push(f.filament);
  if (f.ahead) facts.push(f.ahead);
  if (f.moved?.length)
    facts.push(`New address, changed in the app: ${f.moved.map((m) => `${m.printerName} ${m.toHost}`).join(", ")}`);
  const work = [
    f.waiting && `${f.waiting} ready to start${f.unsliced ? ` (${f.unsliced} to slice first)` : ""}`,
    f.noFile && `${f.noFile} without a print file on the farm`,
  ].filter(Boolean);
  if (work.length) facts.push(`Prints: ${work.join(", ")}`);
  // Already among what needs someone once the alert about it is out
  if (f.ordersStaleSince !== null && !f.alerts.some((a) => a.id === ORDERS_STALE_ID))
    facts.push(`No orders from the website since ${clock(f.ordersStaleSince, f.now)}: this may be out of date`);
  if (facts.length) sections.push(facts);

  const head = { morning: "☀️ Morning", evening: "🌙 Evening", now: "The farm now" }[f.kind];
  const todo = todos ? `${count(todos, "thing")} to do` : "nothing to do";
  return {
    title: `${head}: ${printing.length} of ${enabled.length} printing, ${todo}`,
    body: sections.map((s) => s.join("\n")).join("\n\n"),
  };
}

/** Units at Ready to Print whose file has not made it to the farm */
export function unitsWithoutFile(orders: HeartfeltOrderDto[]): number {
  return orders
    .filter((o) => o.status === "paid")
    .flatMap((o) => o.units)
    .filter((u) => !u.removed && u.stage === "ready_for_print" && !u.printStatus && u.fileState !== "ready").length;
}
