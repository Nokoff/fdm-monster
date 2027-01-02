/**
 * Farm fork: what each printer prints one after the other today, and the spools to change before each print. It plays
 * assignNextPrints forward, so its first print is the one the Live page suggests. Pure functions.
 */
import type { HeartfeltFilament } from "@/entities/heartfelt.entity";
import { type AttendedHours, closingTime, nextAttended } from "./attended-hours";
import {
  assignNextPrints,
  expectedRun,
  type FilamentWant,
  type NextPrintCandidate,
  type NextPrintSuggestion,
  type SlotPlan,
  suggestPrinters,
  type SuggestionPrinter,
  takesNextPrint,
  UNKNOWN_PRINT_SECONDS,
} from "./printer-suggestion";
import type { SpoolShortage } from "./spool-check";

export type PlanPrinter = SuggestionPrinter & { currentOrder?: string | null };

export interface SpoolSwap {
  /** e.g. "T0", "AMS 1·2" */
  slot: string;
  /** What comes out; null from an empty slot */
  out: { color: string; paletteName: string | null } | null;
  load: FilamentWant;
}

export interface PlannedPrint {
  ref: string;
  orderNumber: string;
  /** ISO */
  startsAt: string;
  endsAt: string;
  /** The print time is an average or a guess */
  estimated: boolean;
  needsSlicing: boolean;
  /** False when the print's colours are not known: there may be swaps nobody can tell yet */
  coloursKnown: boolean;
  swaps: SpoolSwap[];
  shortages: SpoolShortage[];
}

export interface PrinterDay {
  printerId: number;
  name: string;
  prints: PlannedPrint[];
}

export interface DayPlan {
  /** ISO; prints that start before it are in the plan: the end of today's working hours, or of the next ones */
  until: string;
  printers: PrinterDay[];
}

/** Where someone is always there */
const ALWAYS_OPEN_MS = 24 * 3600_000;

export function planDay(
  printers: PlanPrinter[],
  candidates: NextPrintCandidate[],
  /** Units sent to a printer from the slicer: they go first there */
  sent: Map<number, NextPrintCandidate[]>,
  palette: { name: string; hex: string }[],
  hours: AttendedHours,
  now: number,
): DayPlan {
  const opens = nextAttended(now, hours);
  const until = Math.min(closingTime(opens, hours) ?? Infinity, opens + ALWAYS_OPEN_MS);
  const clock = { now, hours };
  const days = new Map<number, PrinterDay>();

  /** The printer as it is after this print; null when it does not start today */
  const add = (p: PlanPrinter, s: NextPrintSuggestion, filaments: HeartfeltFilament[]): PlanPrinter | null => {
    if (!s.expectedStart || Date.parse(s.expectedStart) >= until) return null;
    const end = s.expectedEnd ? Date.parse(s.expectedEnd) : Date.parse(s.expectedStart) + UNKNOWN_PRINT_SECONDS * 1000;
    const day = days.get(p.printerId) ?? { printerId: p.printerId, name: p.name, prints: [] };
    days.set(p.printerId, day);
    day.prints.push({
      ref: s.ref,
      orderNumber: s.orderNumber,
      startsAt: s.expectedStart,
      endsAt: new Date(end).toISOString(),
      estimated: s.endEstimated || !s.expectedEnd,
      needsSlicing: s.needsSlicing,
      coloursKnown: s.coloursChecked,
      swaps: swapsOf(s.slots),
      shortages: s.shortages,
    });
    return {
      ...p,
      state: "printing",
      remainingSeconds: (end - now) / 1000,
      currentOrder: s.orderNumber,
      loaded: loadedAfter(p.loaded, s.slots, filaments),
    };
  };

  let free = printers.filter((p) => p.enabled && p.online && takesNextPrint(p.state) && p.state !== "paused");
  free = free.flatMap((first) => {
    let p: PlanPrinter | null = first;
    for (const unit of sent.get(first.printerId) ?? []) {
      const [fit] = suggestPrinters(unit, [p], palette);
      const run = expectedRun(p, fit.freeInSeconds, unit, clock);
      p = add(p, { ...unit, ...fit, ...run } as unknown as NextPrintSuggestion, unit.filaments);
      if (!p) return [];
    }
    return [p];
  });

  const filaments = new Map(candidates.map((c) => [c.ref, c.filaments]));
  let waiting = candidates;
  while (free.length && waiting.length) {
    const next = assignNextPrints(free, waiting, palette, clock);
    const taken = new Set<string>();
    const begun = new Set<string>();
    free = free.flatMap((p) => {
      const s = next[p.printerId];
      const after = s && add(p, s, filaments.get(s.ref)!);
      // Nothing it can print, or not today: what it was given goes back to the others
      if (!after) return [];
      taken.add(s.ref);
      begun.add(s.orderNumber);
      return [after];
    });
    waiting = waiting
      .filter((c) => !taken.has(c.ref))
      .map((c) => (begun.has(c.orderNumber) ? { ...c, orderStarted: true } : c));
  }
  return {
    until: new Date(until).toISOString(),
    printers: [...days.values()].sort((a, b) => a.prints[0].startsAt.localeCompare(b.prints[0].startsAt)),
  };
}

const swapsOf = (slots: SlotPlan[]): SpoolSwap[] =>
  slots
    .filter((s) => s.action === "swap" && s.want)
    .map((s) => ({
      slot: s.label,
      out: s.color ? { color: s.color, paletteName: s.paletteName } : null,
      load: s.want!,
    }));

/** The printer's spools once the print's swaps are made and the print is done */
function loadedAfter(loaded: PlanPrinter["loaded"], slots: SlotPlan[], filaments: HeartfeltFilament[]) {
  if (slots.length !== loaded.length) return loaded;
  return loaded.map((l, i) => {
    const { action, want } = slots[i];
    // A full spool, as far as anyone knows
    if (action === "swap" && want) return { label: l.label, color: want.color, type: want.type, loaded: true };
    if (action !== "keep" || typeof l.remainingGrams !== "number") return l;
    const used = filaments.filter((f) => f.color === want?.color).reduce((g, f) => g + (f.grams ?? 0), 0);
    return { ...l, remainingGrams: Math.max(0, l.remainingGrams - used) };
  });
}

export const countSwaps = (d: PrinterDay) => d.prints.reduce((n, p) => n + p.swaps.length, 0);

/** "Spool swaps today: 5 (P1 2, P3 3)", or null without any */
export function swapsLine(plan: DayPlan): string | null {
  const per = plan.printers.map((d) => ({ name: d.name, n: countSwaps(d) })).filter((d) => d.n);
  if (!per.length) return null;
  const total = per.reduce((n, d) => n + d.n, 0);
  return `Spool swaps today: ${total} (${per.map((d) => `${d.name} ${d.n}`).join(", ")})`;
}
