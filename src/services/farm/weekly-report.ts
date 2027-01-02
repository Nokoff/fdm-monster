/**
 * Farm fork: how a week went, next to the one before. Pure functions, so they can be tested alone. Order numbers and
 * printer names only: the message can pass through a public service such as ntfy.sh.
 */
import type { FarmTime } from "@/entities/farm-time.entity";
import type { HeartfeltOrderDto } from "@/services/heartfelt/heartfelt-sync.service";
import { type AttendedHours, hoursOn } from "@/services/heartfelt/attended-hours";
import { shipDay } from "@/services/heartfelt/order-forecast";
import { dayKey, LOST_LABELS, type LostCause } from "./farm-time";

/** Midnight (server time) at the start of the Monday `weeksAgo` weeks before this one */
export function weekStart(now: number, weeksAgo = 0) {
  const d = new Date(now);
  // By date, so a change of the clocks does not shift it
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - ((d.getDay() + 6) % 7) - 7 * weeksAgo).getTime();
}

/** Just after the morning summary, which is planned for the same moment */
const AFTER_MORNING_MS = 60_000;

/** Whether this is the first day of its week (from Monday) that someone is there */
export function startsWeek(now: number, hours: AttendedHours) {
  const monday = new Date(weekStart(now));
  const today = new Date(now).getDate();
  for (const d = monday; ; d.setDate(d.getDate() + 1)) {
    if (d.getDate() === today) return hoursOn(now, hours) !== null;
    if (hoursOn(d.getTime(), hours)) return false;
  }
}

/** When this week's report about the last one is due, if it still is: on its first working day, while someone is there */
export function weeklyDue(now: number, hours: AttendedHours): number | null {
  const d = new Date(now);
  const day = hoursOn(now, hours);
  if (!day || !startsWeek(now, hours)) return null;
  const dueAt = new Date(now).setHours(day.from, 0, 0, 0) + AFTER_MORNING_MS;
  return now >= dueAt && d.getHours() < day.to ? dueAt : null;
}

export interface LostTime {
  cause: LostCause;
  label: string;
  seconds: number;
  /** The printers it cost most, the worst first */
  printers: { name: string; seconds: number }[];
}

export interface WeekFigures {
  /** ISO; `to` is the start of the next week, or now for the week under way */
  from: string;
  to: string;
  prints: { finished: number; failed: number; cancelled: number };
  /** Orders with their ship-by day in the week, and whether their figurines were printed before it */
  orders: { due: number; inTime: number; late: string[] };
  /** What the printers' time went to; null when it was not counted */
  time: {
    /** The first day that counts, when that is after the week's first */
    since: string | null;
    printingSeconds: number;
    /** Of all the time of the printers that are on, in percent */
    printingPercent: number;
    /** Standing still while nobody was there */
    nightSeconds: number;
    /** Most first */
    lost: LostTime[];
  } | null;
}

export interface WeekInput {
  from: number;
  to: number;
  jobs: { status: string; endedAt: Date | null }[];
  orders: Pick<HeartfeltOrderDto, "number" | "status" | "shipBy" | "units">[];
  time: Pick<FarmTime, "day" | "printerId" | "printerName" | "cause" | "seconds">[];
  printedStages: string[];
}

export function weekFigures({ from, to, jobs, orders, time, printedStages }: WeekInput): WeekFigures {
  const ended = jobs.filter((j) => j.endedAt && j.endedAt.getTime() >= from && j.endedAt.getTime() < to);
  const count = (status: string) => ended.filter((j) => j.status === status).length;

  const late: string[] = [];
  let inTime = 0;
  for (const o of orders) {
    const day = shipDay(o.shipBy);
    const units = o.units.filter((u) => !u.removed);
    if (o.status === "cancelled" || !units.length || day === null || day < from || day >= to) continue;
    // Printed or shipped without the farm seeing it: nobody knows when, so it is not called late
    const made = units.every((u) =>
      u.printedAt ? new Date(u.printedAt).getTime() < day : o.status === "completed" || printedStages.includes(u.stage),
    );
    if (made) inTime++;
    else late.push(o.number);
  }

  return {
    from: new Date(from).toISOString(),
    to: new Date(to).toISOString(),
    prints: { finished: count("COMPLETED"), failed: count("FAILED"), cancelled: count("CANCELLED") },
    orders: { due: inTime + late.length, inTime, late: late.sort() },
    time: timeFigures(
      time.filter((t) => t.day >= dayKey(from) && t.day <= dayKey(to - 1)),
      dayKey(from),
    ),
  };
}

function timeFigures(rows: WeekInput["time"], firstDay: string): WeekFigures["time"] {
  const sum = (of: WeekInput["time"]) => of.reduce((a, t) => a + t.seconds, 0);
  const total = sum(rows);
  if (!total) return null;
  const since = rows.map((t) => t.day).sort()[0];
  const printingSeconds = sum(rows.filter((t) => t.cause === "printing"));
  const lost = (Object.keys(LOST_LABELS) as LostCause[]).flatMap((cause): LostTime[] => {
    const of = rows.filter((t) => t.cause === cause);
    if (!of.length) return [];
    const perPrinter = new Map<number, { name: string; seconds: number }>();
    for (const t of of) {
      const p = perPrinter.get(t.printerId) ?? { name: t.printerName, seconds: 0 };
      p.seconds += t.seconds;
      perPrinter.set(t.printerId, p);
    }
    const printers = [...perPrinter.values()].sort((a, b) => b.seconds - a.seconds);
    return [{ cause, label: LOST_LABELS[cause], seconds: sum(of), printers }];
  });
  return {
    since: since > firstDay ? since : null,
    printingSeconds,
    printingPercent: Math.round((printingSeconds / total) * 100),
    nightSeconds: sum(rows.filter((t) => t.cause === "night")),
    lost: lost.sort((a, b) => b.seconds - a.seconds),
  };
}

const MAX_LOST = 5;
const MAX_LATE = 8;
const date = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
const hours = (seconds: number) => `${Math.round(seconds / 3600)} h`;

/** The message about `week`, or null when nothing was printed, due or counted */
export function weeklyMessage(week: WeekFigures, before: WeekFigures): { title: string; body: string } | null {
  const { prints, orders, time } = week;
  const any = (w: WeekFigures) => w.prints.finished + w.prints.failed + w.prints.cancelled > 0;
  if (!any(week) && !orders.due && !time?.printingSeconds) return null;
  // A farm that did not count yet has no week before
  const was = (n: number | string) => (any(before) ? ` (week before: ${n})` : "");
  const lines: string[] = [];
  if (orders.due) {
    const more = orders.late.length > MAX_LATE ? ` and ${orders.late.length - MAX_LATE} more` : "";
    const named = orders.late.slice(0, MAX_LATE).map((n) => `#${n}`);
    const late = named.length ? `. Not in time: ${named.join(", ")}${more}` : "";
    lines.push(`Orders due: ${orders.inTime} of ${orders.due} printed before their ship-by day${late}`);
  }
  lines.push(`Finished: ${prints.finished}${was(before.prints.finished)}`);
  lines.push(`Failed: ${prints.failed}${was(before.prints.failed)}`);
  if (time) {
    const old = before.time && !before.time.since ? before.time : null;
    const than = (text: string | undefined) => (text ? ` (week before: ${text})` : "");
    lines.push(
      `Printing: ${hours(time.printingSeconds)}, ${time.printingPercent}% of the time${than(old ? `${old.printingPercent}%` : undefined)}`,
    );
    const lost = time.lost.filter((l) => l.seconds >= 1800).slice(0, MAX_LOST);
    if (lost.length) {
      lines.push("", "Time lost in working hours or by faults:");
      for (const l of lost) {
        const earlier = old ? hours(old.lost.find((o) => o.cause === l.cause)?.seconds ?? 0) : undefined;
        lines.push(`• ${l.label}: ${hours(l.seconds)}${than(earlier)}, most on ${l.printers[0].name}`);
      }
    }
    if (time.nightSeconds >= 1800) lines.push(`Standing still at night: ${hours(time.nightSeconds)}`);
    if (time.since) lines.push(`Hours are counted from ${date(`${time.since}T00:00:00`)}`);
  }
  const last = new Date(Date.parse(week.to) - 1).toISOString();
  return { title: `📊 Last week (${date(week.from)} to ${date(last)})`, body: lines.join("\n") };
}
