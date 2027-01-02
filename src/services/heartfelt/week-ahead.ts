/** Farm fork: how much room the coming week has, and what happens to the orders when a printer is out for some days. */
import { type AttendedHours, nextAttended, TURNAROUND_SECONDS } from "./attended-hours";
import { type ForecastOrder, forecastRisks, isWorking, type OrderRisk, planner, riskLine } from "./order-forecast";
import { type SuggestionPrinter, UNKNOWN_PRINT_SECONDS } from "./printer-suggestion";

const DAY_MS = 24 * 3600_000;
export const AHEAD_DAYS = 7;

export interface ModelAhead {
  /** As set on the Farm page; null for printers without one */
  printerModel: string | null;
  /** Printers that are producing or can be */
  working: number;
  /** Names of the others: offline, in error or disabled. Their hours are not counted. */
  out: string[];
  /** Units of open orders still to start on these printers, those without a file included */
  units: number;
  unitsNotReady: number;
  /** ISO: when the last of them ends, or the print under way; null when nothing is planned */
  busyUntil: string | null;
  /** Units that will not be done within the week */
  unitsLater: number;
  /** The print length the room is counted in: the middle one of these units, else 3 h */
  printSeconds: number;
  /** How many more prints of that length fit in after them */
  room: number;
}

export interface WeekAhead {
  /** ISO */
  until: string;
  models: ModelAhead[];
  /** Units no working printer can take */
  unitsWithoutPrinter: number;
}

const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

/**
 * Plays all open work forward as the forecast does, units without a file as if it came now, and fills the rest of the
 * week with prints of the usual length. Every start waits for someone to be there, so nights count only as far as a
 * print runs into them.
 */
export function weekAhead(
  orders: ForecastOrder[],
  printers: SuggestionPrinter[],
  hours: AttendedHours,
  now: number,
): WeekAhead {
  const until = now + AHEAD_DAYS * DAY_MS;
  const { queued, freeFrom, play } = planner(orders, printers, hours, now);
  const placed = play(() => true);
  const models = new Map<string | null, SuggestionPrinter[]>();
  for (const p of printers) {
    const model = p.printerModel?.trim() || null;
    models.set(model, [...(models.get(model) ?? []), p]);
  }

  const ahead = [...models].map(([printerModel, all]): ModelAhead => {
    const working = all.filter(isWorking);
    const ids = new Set(working.map((p) => p.printerId));
    const mine = queued.flatMap(({ unit }) => {
      const print = placed.get(unit.ref);
      return print && ids.has(print.printerId) ? [{ unit, print }] : [];
    });
    const printSeconds = mine.length ? median(mine.map((m) => m.unit.printSeconds)) : UNKNOWN_PRINT_SECONDS;
    const lastEnds = working.map((p) =>
      Math.max(
        freeFrom.get(p.printerId)!,
        ...mine.filter((m) => m.print.printerId === p.printerId).map((m) => m.print.end),
      ),
    );
    let room = 0;
    for (let free of lastEnds) {
      for (;;) {
        // At least a minute, so a file with a nonsense time cannot go on for ever
        const length = Math.max(60, printSeconds) * 1000;
        free = nextAttended(free + TURNAROUND_SECONDS * 1000, hours) + length;
        if (free > until) break;
        room++;
      }
    }
    const last = Math.max(now, ...lastEnds);
    return {
      printerModel,
      working: working.length,
      out: all.filter((p) => !isWorking(p)).map((p) => p.name),
      units: mine.length,
      unitsNotReady: mine.filter((m) => !m.unit.ready).length,
      busyUntil: last > now ? new Date(last).toISOString() : null,
      unitsLater: mine.filter((m) => m.print.end > until).length,
      printSeconds,
      room,
    };
  });
  return {
    until: new Date(until).toISOString(),
    models: ahead.sort((a, b) => b.units - a.units || (a.printerModel ?? "~").localeCompare(b.printerModel ?? "~")),
    unitsWithoutPrinter: queued.filter(({ unit }) => !placed.has(unit.ref)).length,
  };
}

const plural = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;
const hoursText = (seconds: number) => `${Math.max(1, Math.round(seconds / 3600))} h`;

/** For Monday's summary, about the models with work; null without any */
export function weekAheadLine(a: WeekAhead): string | null {
  const parts = a.models
    .filter((m) => m.units)
    .map((m) => {
      const name = m.printerModel ?? "Printers without a model";
      if (m.unitsLater) return `${name}: full, ${plural(m.unitsLater, "unit")} will not be done`;
      return `${name}: room for ${plural(m.room, "more print")} of about ${hoursText(m.printSeconds)}`;
    });
  return parts.length ? `Coming ${AHEAD_DAYS} days: ${parts.join("; ")}` : null;
}

export interface WhatIfInput {
  printerId: number;
  /** Out of use for this many days */
  days: number;
  /** The print under way ends first; otherwise it is lost and must be printed again */
  finishPrint: boolean;
}

export interface WhatIf extends WhatIfInput {
  name: string;
  /** ISO: back in use from */
  until: string;
  /** It is out of use now: the answer is about having it back then, against not having it back at all */
  outNow: boolean;
  /** Orders that will be late because of it. `text` is for people. */
  late: (OrderRisk & { text: string })[];
  /** Orders that are late anyway, and by this at least an hour later */
  later: { orderNumber: string; expectedAt: string; was: string }[];
  /** Orders that are late now and would not be */
  rescued: string[];
  /** Orders that are late either way */
  lateAnyway: number;
}

const HOUR_MS = 3600_000;

/** Plays the queue with and without the printer. Null when the farm does not have it. */
export function whatIf(
  orders: ForecastOrder[],
  printers: SuggestionPrinter[],
  { printerId, days, finishPrint }: WhatIfInput,
  hours: AttendedHours,
  now: number,
): WhatIf | null {
  const printer = printers.find((p) => p.printerId === printerId);
  if (!printer) return null;
  const outNow = !isWorking(printer);
  const busy = !outNow && (printer.state === "printing" || printer.state === "paused");
  const from = busy && finishPrint ? now + (printer.remainingSeconds ?? UNKNOWN_PRINT_SECONDS) * 1000 : now;
  const until = from + days * DAY_MS;

  const then = printers.map((p) =>
    p === printer ? { ...p, enabled: true, online: true, state: "idle", remainingSeconds: null, outUntil: until } : p,
  );
  const thenOrders = orders.map((o) => ({
    ...o,
    units: o.units.map((u) => ({
      ...u,
      // What was sent to it from the slicer can be sent to another
      sentToPrinterId: u.sentToPrinterId === printerId ? null : u.sentToPrinterId,
      ...(u.printing?.printerId === printerId && !finishPrint ? { printing: null, ready: true } : {}),
    })),
  }));
  const before = new Map(forecastRisks(orders, printers, hours, now).map((r) => [r.orderId, r]));
  const after = forecastRisks(thenOrders, then, hours, now);
  const still = after.filter((r) => before.has(r.orderId));
  return {
    printerId,
    days,
    finishPrint,
    name: printer.name,
    until: new Date(until).toISOString(),
    outNow,
    late: after.filter((r) => !before.has(r.orderId)).map((r) => ({ ...r, text: riskLine(r) })),
    later: still.flatMap((r) => {
      const was = before.get(r.orderId)!.expectedAt;
      if (!was || !r.expectedAt || Date.parse(r.expectedAt) - Date.parse(was) < HOUR_MS) return [];
      return [{ orderNumber: r.orderNumber, expectedAt: r.expectedAt, was }];
    }),
    rescued: [...before.values()].filter((r) => !after.some((a) => a.orderId === r.orderId)).map((r) => r.orderNumber),
    lateAnyway: still.length,
  };
}
