import {
  type SuggestionPrinter,
  type SuggestionUnit,
  suggestPrinters,
  UNKNOWN_PRINT_SECONDS,
} from "./printer-suggestion";

/** Clearing the bed, swapping spools and starting the next print */
export const TURNAROUND_SECONDS = 15 * 60;
/** A unit no printer can take has no finish time: it is reported once its print would have to start within this long */
export const NO_PRINTER_NOTICE_SECONDS = 48 * 3600;
export const DEFAULT_ATTENDED_HOURS: AttendedHours = { from: 7, to: 21 };

/** The hours of the day (server time) in which someone can clear a bed and start a print */
export interface AttendedHours {
  from: number;
  to: number;
}

/** "7-21" (FARM_ATTENDED_HOURS). Anything else, or nothing, gives the default. */
export function parseAttendedHours(value: string | null | undefined): AttendedHours {
  const m = /^\s*(\d{1,2})\s*-\s*(\d{1,2})\s*$/.exec(value ?? "");
  const from = Number(m?.[1]);
  const to = Number(m?.[2]);
  return m && from < to && to <= 24 ? { from, to } : DEFAULT_ATTENDED_HOURS;
}

export function isAttended(at: number, hours: AttendedHours) {
  const h = new Date(at).getHours();
  return h >= hours.from && h < hours.to;
}

/** The first moment from `at` on when someone is there */
export function nextAttended(at: number, hours: AttendedHours) {
  if (isAttended(at, hours)) return at;
  const d = new Date(at);
  if (d.getHours() >= hours.to) d.setDate(d.getDate() + 1);
  d.setHours(hours.from, 0, 0, 0);
  return d.getTime();
}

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
  printing: { endsAt: number | null } | null;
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
function shipDay(shipBy: string | null) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(shipBy ?? "");
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime() : null;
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
  const earliestStart = nextAttended(now, hours);

  /** Unit ref -> when it is printed; units no printer can take are left out */
  const play = (include: (order: ForecastOrder, unit: ForecastUnit) => boolean) => {
    const freeAt = new Map(
      working.map((p) => {
        const busy = p.state === "printing" || p.state === "paused";
        return [p.printerId, now + (busy ? (p.remainingSeconds ?? UNKNOWN_PRINT_SECONDS) : 0) * 1000];
      }),
    );
    const ends = new Map<string, number>();
    for (const { order, unit } of queued) {
      if (!include(order, unit)) continue;
      let best: { id: number; end: number } | null = null;
      for (const id of fits.get(unit.ref)!) {
        const start = nextAttended(freeAt.get(id)! + TURNAROUND_SECONDS * 1000, hours);
        const end = start + unit.printSeconds * 1000;
        if (!best || end < best.end) best = { id, end };
      }
      if (!best) continue;
      freeAt.set(best.id, best.end);
      ends.set(unit.ref, best.end);
    }
    return ends;
  };
  const readyOnly = play((_, u) => u.ready);

  const risks: OrderRisk[] = [];
  for (const order of orders) {
    const deadline = shipDay(order.shipBy);
    if (deadline === null || !order.units.length) continue;
    const ends = order.units.some((u) => !u.ready && !u.printing) ? play((o, u) => u.ready || o === order) : readyOnly;

    let worst: { unit: ForecastUnit; end: number | null } | null = null;
    for (const unit of order.units) {
      const end = unit.printing ? unit.printing.endsAt : (ends.get(unit.ref) ?? null);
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
      reason: reasonText(cause, unit),
      unitRef: unit.ref,
      unitsLeft: order.units.length,
    });
  }
  return risks.sort((a, b) => a.shipBy.localeCompare(b.shipBy) || a.orderNumber.localeCompare(b.orderNumber));
}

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
  return at === null
    ? shipBy
    : new Date(at).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });
}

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
