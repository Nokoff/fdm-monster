/**
 * Farm fork: what each printer does tonight, and what to start before closing so it does not stand still. Pure
 * functions, so they can be tested without printers. Unit refs only: the lines go out in a notification.
 */
import {
  type AttendedHours,
  closingTime,
  isAttended,
  runsThroughNight,
  TURNAROUND_SECONDS,
} from "@/services/heartfelt/attended-hours";
import type { HeartfeltOrderDto } from "@/services/heartfelt/heartfelt-sync.service";
import { isWorking } from "@/services/heartfelt/order-forecast";
import { type ExpectedRun, expectedRun } from "@/services/heartfelt/printer-suggestion";
import type { SpoolShortage } from "@/services/heartfelt/spool-check";
import { clock } from "./farm-alerts";
import type { LivePrinterDto } from "./live-status.service";

export type OutlookPrinter = Pick<
  LivePrinterDto,
  "printerId" | "name" | "enabled" | "online" | "state" | "remainingSeconds"
>;

/** The unit a printer takes next: one sent to it from the slicer, else its Print next */
export type OutlookNext = ExpectedRun & {
  ref: string;
  needsSlicing: boolean;
  shortages?: SpoolShortage[];
  fileProblems?: string[];
};

export interface PrinterOutlook {
  printerIds: number[];
  /** start: a print to start before closing. stops: stands still tonight. nothing: free, with no print for it. through: prints until opening or later */
  kind: "start" | "stops" | "nothing" | "through";
  text: string;
}

/** "08:10", with the weekday when that is more than a day away */
const time = (at: number, now: number) => clock(at, at - now < 24 * 3600_000 ? at : now);

/** Open on through the night, with a day off later on */
const NO_NIGHT_MS = 24 * 3600_000;

/** Starts first, then the printers that stand still, then those that print on. Nothing when there is no night. */
export function nightOutlook(
  printers: OutlookPrinter[],
  next: Record<number, OutlookNext>,
  hours: AttendedHours,
  now: number,
): PrinterOutlook[] {
  const closing = closingTime(now, hours);
  if (closing === null || closing - now > NO_NIGHT_MS || !isAttended(now, hours)) return [];
  const out: PrinterOutlook[] = [];
  const nothing: OutlookPrinter[] = [];
  for (const p of printers.filter(isWorking)) {
    const printing = p.state === "printing";
    // A paused print is already something to see to, and without a time left there is nothing to go by
    if (p.state === "paused" || (printing && p.remainingSeconds === null)) continue;
    const add = (kind: PrinterOutlook["kind"], text: string) =>
      out.push({ printerIds: [p.printerId], kind, text: `${p.name}: ${text}` });

    const freeAt = now + (printing ? p.remainingSeconds! * 1000 : 0);
    const canStart = freeAt + TURNAROUND_SECONDS * 1000 < closing;
    if (printing && !canStart) {
      if (runsThroughNight(now, freeAt, hours)) add("through", `prints until ${time(freeAt, now)}`);
      else add("stops", `prints until ${time(freeAt, now)}, then stands still`);
      continue;
    }
    const n = next[p.printerId];
    if (!n) {
      if (printing) add("stops", `stands still from ${time(freeAt, now)}, nothing is ready for it`);
      else nothing.push(p);
      continue;
    }
    const spools = (n.shortages ?? []).map((s) => s.paletteName ?? s.color).join(" and ");
    const check = spools ? ` (check the spool first: ${spools} may run out)` : "";
    const start = `${n.needsSlicing ? "slice and start" : "start"} ${n.ref}${check}${n.fileProblems?.length ? " (check its file first)" : ""}`;
    if (!canStart) {
      // Free now, minutes before closing: its times are worked out from the morning
      add("start", `${start} before ${time(closing, closing)}`);
      continue;
    }
    const at = printing ? ` at ${time(Date.parse(n.expectedStart!), now)}` : "";
    if (n.expectedEnd === null) {
      add("start", `${start}${at} (print time not known)`);
      continue;
    }
    const until = `until ~${time(Date.parse(n.expectedEnd), now)}${n.endEstimated ? ", a rough estimate" : ""}`;
    add("start", `${start}${at} (${until})${n.standsStillSeconds && !n.runsThroughNight ? ", then stands still" : ""}`);
  }
  if (nothing.length) {
    out.push({
      printerIds: nothing.map((p) => p.printerId),
      kind: "nothing",
      text: `${nothing.map((p) => p.name).join(", ")}: nothing is ready to start`,
    });
  }
  const order = { start: 0, stops: 1, nothing: 2, through: 3 };
  return out.sort((a, b) => order[a.kind] - order[b.kind]);
}

/** Units sent to a printer from the slicer print before anything else; of several, the one that wastes least tonight */
export function sentNext(
  orders: Pick<HeartfeltOrderDto, "units">[],
  printers: OutlookPrinter[],
  hours: AttendedHours,
  now: number,
): Record<number, OutlookNext> {
  const byId = new Map(printers.map((p) => [p.printerId, p]));
  const out: Record<number, OutlookNext> = {};
  for (const u of orders.flatMap((o) => o.units)) {
    const p = u.sentToPrinterId ? byId.get(u.sentToPrinterId) : undefined;
    if (!p || u.removed || u.printStatus === "printing" || u.printStatus === "printed") continue;
    const freeIn = p.state === "printing" ? p.remainingSeconds : 0;
    // It was sliced to be sent
    const unit = { ref: u.ref, needsSlicing: false, ...expectedRun(p, freeIn, u, { now, hours }) };
    const idle = (n?: OutlookNext) => n?.standsStillSeconds ?? Infinity;
    if (!out[p.printerId] || idle(unit) < idle(out[p.printerId])) out[p.printerId] = unit;
  }
  return out;
}
