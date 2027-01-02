import { type AttendedHours, lastOpenDay, nextAttended, TURNAROUND_SECONDS } from "./attended-hours";
import {
  type SuggestionPrinter,
  type SuggestionUnit,
  suggestPrinters,
  UNKNOWN_PRINT_SECONDS,
} from "./printer-suggestion";

export { type AttendedHours, isAttended, nextAttended } from "./attended-hours";

/** A unit no printer can take has no finish time: it is reported once its print would have to start within this long */
export const NO_PRINTER_NOTICE_SECONDS = 48 * 3600;

export interface ForecastUnit extends SuggestionUnit {
  ref: string;
  /** False until the unit is at Ready to Print with its file on the farm */
  ready: boolean;
  /** Where it is in the workflow, for the message when it is not ready */
  stageLabel: string;
  printSeconds: number;
  /** Already sent to this printer from the slicer: it prints there, before the queue */
  sentToPrinterId: number | null;
  /** On a printer now: when that print ends (epoch ms), null when the printer does not say */
  printing: { endsAt: number | null; printerId?: number } | null;
}

export interface ForecastOrder {
  orderId: string;
  orderNumber: string;
  shipBy: string | null;
  express: boolean;
  paidAt: string | null;
  /** The units whose figurine is not printed yet */
  units: ForecastUnit[];
}

/**
 * too_late: even a print started now would end too late. queue: other prints are ahead of it. not_ready: still waiting
 * for its file or approval. no_printer: no working printer can take it. printing: the print under way ends too late.
 */
export type RiskCause = "too_late" | "queue" | "not_ready" | "no_printer" | "printing";

export interface OrderRisk {
  orderId: string;
  orderNumber: string;
  express: boolean;
  shipBy: string;
  /** When its last unit should be printed at the current pace, ISO; null when no printer can take it */
  expectedAt: string | null;
  cause: RiskCause;
  /** Why, in words */
  reason: string;
  /** The unit that holds the order up */
  unitRef: string;
  unitsLeft: number;
}

const WORKING = ["printing", "paused", "complete", "cancelled", "idle"];

/** Printers that are producing, or can be once their bed is clear. One in error waits for a repair of unknown length. */
export const isWorking = (p: Pick<SuggestionPrinter, "enabled" | "online" | "state">) =>
  p.enabled && p.online && WORKING.includes(p.state);

/** Midnight (server time) at the start of the ship-by day: prints must be done by then, as for "late to start" */
export function shipDay(shipBy: string | null) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(shipBy ?? "");
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime() : null;
}

/** When its prints must be done: with nobody there on its ship-by day it has to leave on the last working day before */
function printDeadline(shipBy: string | null, hours: AttendedHours) {
  const day = shipDay(shipBy);
  return day === null ? null : lastOpenDay(day, hours);
}

export interface Placed {
  printerId: number;
  start: number;
  end: number;
}

/** Plays the queue forward. What it says is described at forecastRisks. */
export function planner(orders: ForecastOrder[], printers: SuggestionPrinter[], hours: AttendedHours, now: number) {
  const working = printers.filter(isWorking);
  const queued = orders
    .flatMap((order) => order.units.filter((u) => !u.printing).map((unit) => ({ order, unit })))
    .sort(
      (a, b) =>
        Number(b.unit.sentToPrinterId !== null) - Number(a.unit.sentToPrinterId !== null) ||
        Number(b.order.express) - Number(a.order.express) ||
        (a.order.shipBy ?? "9999").localeCompare(b.order.shipBy ?? "9999") ||
        (a.order.paidAt ?? "9999").localeCompare(b.order.paidAt ?? "9999") ||
        a.unit.ref.localeCompare(b.unit.ref, undefined, { numeric: true }),
    );
  const fits = new Map(
    queued.map(({ unit }) => {
      const able = suggestPrinters(unit, working).filter((s) => s.suitable);
      const sent = able.filter((s) => s.printerId === unit.sentToPrinterId);
      return [unit.ref, (sent.length ? sent : able).map((s) => s.printerId)];
    }),
  );

  const freeFrom = new Map(
    working.map((p) => {
      const busy = p.state === "printing" || p.state === "paused";
      const free = now + (busy ? (p.remainingSeconds ?? UNKNOWN_PRINT_SECONDS) : 0) * 1000;
      return [p.printerId, Math.max(free, p.outUntil ?? 0)];
    }),
  );

  /** Unit ref -> where and when it is printed; units no printer can take are left out */
  const play = (include: (order: ForecastOrder, unit: ForecastUnit) => boolean) => {
    const freeAt = new Map(freeFrom);
    const placed = new Map<string, Placed>();
    for (const { order, unit } of queued) {
      if (!include(order, unit)) continue;
      let best: Placed | null = null;
      for (const printerId of fits.get(unit.ref)!) {
        const start = nextAttended(freeAt.get(printerId)! + TURNAROUND_SECONDS * 1000, hours);
        const end = start + unit.printSeconds * 1000;
        if (!best || end < best.end) best = { printerId, start, end };
      }
      if (!best) continue;
      freeAt.set(best.printerId, best.end);
      placed.set(unit.ref, best);
    }
    return placed;
  };
  return { queued, fits, freeFrom, play };
}

/**
 * Farm fork: the orders whose figurines will not all be printed before their ship-by day at the current pace, earliest
 * ship-by first. Plays the queue forward in Up next's order (express, ship-by date, paid first): every unit goes to the
 * printer that would finish it first, among those that can take its model and colours, and a print only starts while
 * someone is there. Units that are not ready do not hold up other orders, because nobody knows when they will come; for
 * their own order they count as if they were ready now, so an order is only reported when even that is too late.
 */
export function forecastRisks(
  orders: ForecastOrder[],
  printers: SuggestionPrinter[],
  hours: AttendedHours,
  now: number,
): OrderRisk[] {
  const { play } = planner(orders, printers, hours, now);
  const earliestStart = nextAttended(now, hours);
  const readyOnly = play((_, u) => u.ready);

  const risks: OrderRisk[] = [];
  for (const order of orders) {
    const deadline = printDeadline(order.shipBy, hours);
    if (deadline === null || !order.units.length) continue;
    const ends = order.units.some((u) => !u.ready && !u.printing) ? play((o, u) => u.ready || o === order) : readyOnly;

    let worst: { unit: ForecastUnit; end: number | null } | null = null;
    for (const unit of order.units) {
      const end = unit.printing ? unit.printing.endsAt : (ends.get(unit.ref)?.end ?? null);
      if (end === null) {
        // On a printer that does not say when it ends: nothing to go by
        if (unit.printing) continue;
        if (deadline - unit.printSeconds * 1000 - now > NO_PRINTER_NOTICE_SECONDS * 1000) continue;
        worst = { unit, end };
        break;
      }
      if (end >= deadline && (!worst || end > worst.end!)) worst = { unit, end };
    }
    if (!worst) continue;

    const { unit, end } = worst;
    const cause: RiskCause =
      end === null
        ? "no_printer"
        : unit.printing
          ? "printing"
          : !unit.ready
            ? "not_ready"
            : earliestStart + unit.printSeconds * 1000 >= deadline
              ? "too_late"
              : "queue";
    risks.push({
      orderId: order.orderId,
      orderNumber: order.orderNumber,
      express: order.express,
      shipBy: order.shipBy!,
      expectedAt: end === null ? null : new Date(end).toISOString(),
      cause,
      reason:
        deadline < shipDay(order.shipBy)!
          ? `${reasonText(cause, unit)}; nobody is there on that day, so it has to ship ${dayLabel(deadline)}`
          : reasonText(cause, unit),
      unitRef: unit.ref,
      unitsLeft: order.units.length,
    });
  }
  return risks.sort((a, b) => a.shipBy.localeCompare(b.shipBy) || a.orderNumber.localeCompare(b.orderNumber));
}

/** An order with files or approvals outstanding, and until when they can come for it to be printed in time */
export interface FileDeadline {
  orderId: string;
  orderNumber: string;
  express: boolean;
  shipBy: string;
  /** ISO */
  readyBy: string;
  /** The units that are not ready, and where each is in the workflow */
  units: { ref: string; stageLabel: string }[];
}

/** Told this long ahead: whoever makes the file has a working day for it */
export const FILE_LEAD_MS = 24 * 3600_000;
const FILE_STEP_MS = 30 * 60_000;

/**
 * Farm fork: the orders that still make their ship-by date, but not when their files or approvals take another day.
 * For each half hour ahead it asks whether the order's units would be printed in time if they became ready then: each
 * waits for the print its printer has by that time, and for the more urgent ones in the queue. Orders in `late` are
 * left out: they will not make it anyway, and are reported as such.
 */
export function fileDeadlines(
  orders: ForecastOrder[],
  printers: SuggestionPrinter[],
  hours: AttendedHours,
  now: number,
  late: Set<string>,
  leadMs = FILE_LEAD_MS,
): FileDeadline[] {
  const { queued, fits, freeFrom, play } = planner(orders, printers, hours, now);
  const rank = new Map(queued.map(({ unit }, i) => [unit.ref, i]));
  const schedule = [...play((_, u) => u.ready)]
    .map(([ref, placed]) => ({ ...placed, rank: rank.get(ref)! }))
    .sort((a, b) => a.start - b.start);

  const inTime = (units: ForecastUnit[], readyAt: number, deadline: number) => {
    const taken = new Map<number, number>();
    return units.every((unit) => {
      let best: { printerId: number; end: number } | null = null;
      for (const printerId of fits.get(unit.ref)!) {
        let free = Math.max(freeFrom.get(printerId)!, taken.get(printerId) ?? 0);
        for (const s of schedule) {
          if (s.printerId !== printerId) continue;
          if (s.start < readyAt || s.rank < rank.get(unit.ref)!) free = Math.max(free, s.end);
        }
        const start = nextAttended(Math.max(free + TURNAROUND_SECONDS * 1000, readyAt), hours);
        const end = start + unit.printSeconds * 1000;
        if (!best || end < best.end) best = { printerId, end };
      }
      if (!best) return false;
      taken.set(best.printerId, best.end);
      return best.end < deadline;
    });
  };

  return orders
    .flatMap((order): FileDeadline[] => {
      const deadline = printDeadline(order.shipBy, hours);
      const units = order.units.filter((u) => !u.ready && !u.printing);
      if (deadline === null || !units.length || late.has(order.orderId)) return [];
      // No working printer can take it: a file does not help
      if (units.some((u) => !fits.get(u.ref)!.length)) return [];
      let readyBy = now;
      // On the clock's half hours, so the time told does not creep along
      for (let at = now; inTime(units, at, deadline); at = (Math.floor(at / FILE_STEP_MS) + 1) * FILE_STEP_MS) {
        if (at - now > leadMs) return [];
        readyBy = at;
      }
      const { orderId, orderNumber, express, shipBy } = order;
      return [
        {
          orderId,
          orderNumber,
          express,
          shipBy: shipBy!,
          readyBy: new Date(readyBy).toISOString(),
          units: units.map((u) => ({ ref: u.ref, stageLabel: u.stageLabel })),
        },
      ];
    })
    .sort((a, b) => a.readyBy.localeCompare(b.readyBy) || a.orderNumber.localeCompare(b.orderNumber));
}

/** Whether an order that just came in can make its ship-by date */
export interface NewOrderCheck {
  orderId: string;
  orderNumber: string;
  express: boolean;
  shipBy: string;
  inTime: boolean;
  /** When its last unit should be printed, ISO; null when nobody can tell */
  expectedAt: string | null;
  /** Why it will not make it */
  reason: string | null;
  /** Until when its files and approvals can come, ISO; null when they are there, or can wait another two weeks */
  readyBy: string | null;
  /** Orders that were in time without the new ones; given with the first new order only */
  makesLate: string[];
}

const NEW_ORDER_LEAD_MS = 14 * 24 * 3600_000;

/** Plays the queue with and without the new orders. Those without a ship-by date or anything to print are left out. */
export function checkNewOrders(
  orders: ForecastOrder[],
  newIds: string[],
  printers: SuggestionPrinter[],
  hours: AttendedHours,
  now: number,
): NewOrderCheck[] {
  const isNew = (orderId: string) => newIds.includes(orderId);
  const risks = forecastRisks(orders, printers, hours, now);
  const before = new Set(
    forecastRisks(
      orders.filter((o) => !isNew(o.orderId)),
      printers,
      hours,
      now,
    ).map((r) => r.orderId),
  );
  const makesLate = risks.filter((r) => !isNew(r.orderId) && !before.has(r.orderId)).map((r) => r.orderNumber);
  const late = new Set(risks.map((r) => r.orderId));
  const { fits, play } = planner(orders, printers, hours, now);

  const checks = orders.flatMap((order): NewOrderCheck[] => {
    if (!isNew(order.orderId) || shipDay(order.shipBy) === null || !order.units.length) return [];
    const { orderId, orderNumber, express } = order;
    const base = { orderId, orderNumber, express, shipBy: order.shipBy!, makesLate };
    const risk = risks.find((r) => r.orderId === orderId);
    // The forecast only reports this when it gets urgent
    const stuck = order.units.find((u) => !u.printing && !fits.get(u.ref)!.length);
    if (risk || stuck) {
      const reason = risk?.reason ?? reasonText("no_printer", stuck!);
      return [{ ...base, inTime: false, expectedAt: risk?.expectedAt ?? null, reason, readyBy: null }];
    }
    const placed = play((o, u) => u.ready || o === order);
    const ends = order.units.map((u) => (u.printing ? u.printing.endsAt : placed.get(u.ref)!.end));
    const [deadline] = order.units.some((u) => !u.ready && !u.printing)
      ? fileDeadlines(orders, printers, hours, now, late, NEW_ORDER_LEAD_MS).filter((d) => d.orderId === orderId)
      : [];
    return [
      {
        ...base,
        inTime: true,
        expectedAt: ends.includes(null) ? null : new Date(Math.max(...(ends as number[]))).toISOString(),
        reason: null,
        readyBy: deadline?.readyBy ?? null,
      },
    ];
  });
  // Nobody can tell which of several did it: said once
  return checks.map((c, i) => (i ? { ...c, makesLate: [] } : c));
}

const dayAndTime = (iso: string) =>
  new Date(iso).toLocaleString("en-GB", {
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });

/** "#0012 can make Wed 7 Jan: printed about Mon 5 Jan, 14:00 when its files come now, files needed by …" */
export function newOrderText(c: NewOrderCheck, now: number): string {
  const makesLate = c.makesLate.length
    ? `. Because of the new work ${c.makesLate.map((n) => `#${n}`).join(", ")} will be late`
    : "";
  if (!c.inTime) return `${riskLine({ ...c, reason: c.reason! })}${makesLate}`;
  const name = `#${c.orderNumber}${c.express ? " (express)" : ""}`;
  const at = c.expectedAt ? `: could be printed by ${dayAndTime(c.expectedAt)}` : "";
  // Within the next half hour: the forecast's first step
  const soon =
    c.readyBy && Date.parse(c.readyBy) - now < FILE_STEP_MS ? "now" : c.readyBy && `by ${dayAndTime(c.readyBy)}`;
  const files = soon ? `. Its files must be ready ${soon}` : "";
  return `${name} can make its ship-by date, ${shipByLabel(c.shipBy)}${at}${files}${makesLate}`;
}

/** Where and when each ready unit prints at the current pace (forecastRisks). Unit ref -> its print. */
export const plannedPrints = (
  orders: ForecastOrder[],
  printers: SuggestionPrinter[],
  hours: AttendedHours,
  now: number,
): Map<string, Placed> => planner(orders, printers, hours, now).play((_, u) => u.ready);

function reasonText(cause: RiskCause, unit: ForecastUnit) {
  switch (cause) {
    case "no_printer":
      return "no working printer can take it";
    case "printing":
      return "its print ends too late";
    case "not_ready":
      return `not ready to print: ${unit.stageLabel}`;
    case "too_late":
      return "too late even if started now";
    case "queue":
      return "waiting behind other prints";
  }
}

/** "Fri 2 Jan", from the date as the website sent it */
export function shipByLabel(shipBy: string) {
  const at = shipDay(shipBy);
  return at === null ? shipBy : dayLabel(at);
}

const dayLabel = (at: number) =>
  new Date(at).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });

/** One order on one line. No customer name: a notification can pass through a public service such as ntfy.sh */
export function riskLine(r: Pick<OrderRisk, "orderNumber" | "express" | "shipBy" | "expectedAt" | "reason">) {
  const at = r.expectedAt
    ? `, printed about ${new Date(r.expectedAt).toLocaleString("en-GB", {
        weekday: "short",
        day: "numeric",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
      })}`
    : "";
  return `#${r.orderNumber}${r.express ? " (express)" : ""}: ship by ${shipByLabel(r.shipBy)}${at} (${r.reason})`;
}
