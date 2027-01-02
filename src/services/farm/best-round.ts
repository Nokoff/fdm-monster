/**
 * Farm fork: when one visit to the farm today saves the most printer time. Pure functions, so they can be tested
 * without printers.
 */
import {
  type AttendedHours,
  closingTime,
  isAttended,
  nextDayOpening,
  TURNAROUND_SECONDS,
} from "@/services/heartfelt/attended-hours";
import { isWorking } from "@/services/heartfelt/order-forecast";
import { clock } from "./farm-alerts";
import type { OutlookPrinter } from "./night-outlook";

/** Where someone is always there, a day is not over at closing: look this far ahead */
const ALWAYS_OPEN_MS = 12 * 3600_000;
/** Open for longer than a day, with a day off after it */
const MAX_DAY_MS = 24 * 3600_000;
/** Fewer than this is no round */
const MIN_PRINTERS = 2;

export interface BestRound {
  /** ISO */
  at: string;
  /** Free by then, with a print to start */
  printers: { printerId: number; name: string; freeAt: string }[];
  /** Free later today: these wait for the next visit */
  later: { printerId: number; name: string; freeAt: string }[];
}

/**
 * Every printer with a print to start waits: one that is free before the visit until then, one that is free after it
 * until the next working day. The best moment is the one with the least waiting in all. Null when one visit would not free
 * at least two printers, or nobody is there now.
 */
export function bestRound(
  printers: OutlookPrinter[],
  hasNext: (printerId: number) => boolean,
  hours: AttendedHours,
  now: number,
): BestRound | null {
  if (!isAttended(now, hours)) return null;
  const closing = closingTime(now, hours);
  const endless = closing === null || closing - now > MAX_DAY_MS;
  const last = endless ? now + ALWAYS_OPEN_MS : closing - TURNAROUND_SECONDS * 1000;
  const nextVisit = endless ? last : nextDayOpening(now, hours);
  const free = printers
    .filter((p) => isWorking(p) && p.state !== "paused" && hasNext(p.printerId))
    .filter((p) => p.state !== "printing" || p.remainingSeconds !== null)
    .map((p) => ({ p, at: p.state === "printing" ? now + p.remainingSeconds! * 1000 : now }))
    .filter((f) => f.at <= last)
    .sort((a, b) => a.at - b.at);
  const waiting = (t: number) => free.reduce((sum, f) => sum + (f.at <= t ? t : nextVisit) - f.at, 0);
  let best: number | null = null;
  for (const { at } of free) if (best === null || waiting(at) < waiting(best)) best = at;
  const describe = (f: (typeof free)[number]) => ({
    printerId: f.p.printerId,
    name: f.p.name,
    freeAt: new Date(f.at).toISOString(),
  });
  const then = free.filter((f) => f.at <= best!);
  if (best === null || then.length < MIN_PRINTERS) return null;
  return {
    at: new Date(best).toISOString(),
    printers: then.map(describe),
    later: free.filter((f) => f.at > best).map(describe),
  };
}

const names = (list: { name: string }[]) => list.map((p) => p.name).join(", ");

/** "14:20, for P1, P3 and P4. P6 is done later (18:40)" as one line */
export function roundLine(r: BestRound, now: number) {
  const later = r.later.length
    ? `. Later: ${r.later.map((p) => `${p.name} ${clock(Date.parse(p.freeAt), now)}`).join(", ")}`
    : "";
  const at = Date.parse(r.at);
  return `If you go once today: ${at <= now ? "now" : `about ${clock(at, now)}`}, for ${names(r.printers)}${later}`;
}

/** Close enough to go: the walk takes a few minutes, and a time left is never exact */
export const ROUND_LEAD_MS = 5 * 60_000;
export const roundIsNow = (r: BestRound, now: number) => Date.parse(r.at) - now <= ROUND_LEAD_MS;
