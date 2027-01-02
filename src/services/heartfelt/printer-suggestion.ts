import type { HeartfeltFilament } from "@/entities/heartfelt.entity";
import { printerModelMatches } from "@/services/farm/printer-model.util";
import { colourRangeText, takesColours, unitColourCount } from "@/services/farm/colour-routing";
import {
  type AttendedHours,
  nextAttended,
  runsThroughNight,
  standsStillSeconds,
  TURNAROUND_SECONDS,
} from "./attended-hours";
import { COLOUR_MATCH_DISTANCE, colourDistance, snapToPalette } from "./colour.util";
import { shortageText, type SpoolLeft, type SpoolShortage, spoolShortages } from "./spool-check";

export interface SuggestionPrinter {
  printerId: number;
  name: string;
  enabled: boolean;
  online: boolean;
  state: string;
  remainingSeconds: number | null;
  /** Model configured on the Farm page */
  printerModel: string | null;
  bedClear: boolean;
  /** Set on the Farm page: the fewest and most colours a print may use here; null = no limit */
  minColours?: number | null;
  maxColours?: number | null;
  loaded: SpoolLeft[];
  /** For a what-if: takes no print before this (epoch ms) */
  outUntil?: number;
  /** Units already sent to this printer from the slicer and waiting to start; they print first */
  sentWaiting?: SentBacklog | null;
}

/** Units sent to a printer from the slicer that have not started yet */
export interface SentBacklog {
  count: number;
  /** Sum of the slicer's print time estimates of those with one */
  seconds: number;
  /** How many have no print time estimate */
  unknown: number;
}

/** A sent unit with no print time estimate counts as this long */
export const UNKNOWN_PRINT_SECONDS = 3 * 3600;

export interface SuggestionUnit {
  printerModel: string | null;
  filaments: HeartfeltFilament[];
  /** The website's colour count, used when the file's filaments are not known */
  colourCount?: number | null;
  /** The print file is an unsliced project: it lists every filament slot, so the website's colour count wins */
  unsliced?: boolean;
}

export interface FilamentWant {
  color: string;
  type: string | null;
  paletteName: string | null;
}

/** One of the printer's filament slots, and what the print needs in it */
export interface SlotPlan {
  /** e.g. "T0", "AMS 1·2" */
  label: string;
  /** What is loaded now; null when empty or unknown */
  color: string | null;
  type: string | null;
  /** The palette colour the loaded spool snaps to */
  paletteName: string | null;
  loaded: boolean;
  /**
   * keep: holds a colour the print uses. swap: load `want` here (unloading what is there first, if anything).
   * free: the print does not use it.
   */
  action: "keep" | "swap" | "free";
  /** The print's colour for this slot: the one it keeps, or the one to load */
  want: FilamentWant | null;
}

export interface PrinterSuggestion {
  printerId: number;
  name: string;
  suitable: boolean;
  /** Seconds until the printer is free (0 = free now), null when unknown/offline */
  freeInSeconds: number | null;
  matchedColours: number;
  /** Colours whose spools were checked against the printer; 0 when the file's colours are not known */
  neededColours: number;
  /** How many colours the print uses (the file's, or the website's count); 0 when unknown */
  colours: number;
  missing: FilamentWant[];
  /** The printer's slots and the colour each needs for this print; empty when the print's colours are not known */
  slots: SlotPlan[];
  /** The colours the print uses, as its file lists them */
  modelColours: FilamentWant[];
  /** False when the file lists more colours than the print uses (an unsliced project): no swaps are worked out */
  coloursChecked: boolean;
  /** Loaded spools that may run out during the print */
  shortages: SpoolShortage[];
  reasons: string[];
  score: number;
}

/** A website unit that could be printed next: approved file downloaded, not printed or queued yet */
export interface NextPrintCandidate extends SuggestionUnit {
  ref: string;
  orderNumber: string;
  customerName: string;
  itemName: string | null;
  /** The product's short name on the website, when it has one */
  shortName?: string | null;
  /** The text for the figurine's base, which usually names it */
  engraving?: string | null;
  shipBy: string | null;
  operationsUrl: string | null;
  /** The print file is an unsliced project that must be sliced before it can print */
  needsSlicing: boolean;
  /** What does not look right about its file (file-check.ts) */
  fileProblems?: string[];
  /** The product's checks nobody has ticked yet (print-checklist.ts) */
  checks?: string[];
  /** The website marks the order as express */
  express?: boolean;
  /** The order must have started printing by now to be ready before its ship-by day */
  lateToStart?: boolean;
  /** Another unit of this order is already printed, queued or on a printer */
  orderStarted?: boolean;
  /** Expected print time; null when nothing is known */
  printSeconds?: number | null;
  /** The file's slicer time, or the average of recent prints */
  printSecondsFrom?: "file" | "average" | null;
}

/** When a next print would run, if it starts as soon as the printer is free and someone is there */
export interface ExpectedRun {
  /** ISO; null when the printer does not say when it is free, or is paused */
  expectedStart: string | null;
  /** ISO; null without a start or a print time */
  expectedEnd: string | null;
  /** How long the printer then waits for someone to be there; 0 when the next print can follow. Null without an end */
  standsStillSeconds: number | null;
  /** Goes on after closing and ends around opening time or later */
  runsThroughNight: boolean;
  /** The print time is the farm's average, not the file's own */
  endEstimated: boolean;
}

export interface NextPrintSuggestion extends ExpectedRun {
  ref: string;
  orderNumber: string;
  customerName: string;
  itemName: string | null;
  shortName: string | null;
  engraving: string | null;
  shipBy: string | null;
  express: boolean;
  lateToStart: boolean;
  operationsUrl: string | null;
  needsSlicing: boolean;
  /** What does not look right about its file (file-check.ts) */
  fileProblems?: string[];
  /** The product's checks nobody has ticked yet (print-checklist.ts) */
  checks?: string[];
  matchedColours: number;
  neededColours: number;
  /** How many colours the print uses (the file's, or the website's count); 0 when unknown */
  colours: number;
  missing: FilamentWant[];
  slots: SlotPlan[];
  modelColours: FilamentWant[];
  coloursChecked: boolean;
  shortages: SpoolShortage[];
}

/**
 * Whether a print of this length started now would run into its ship-by day, as the Live page's "late to start" says it.
 * Without a print time, only once that day has begun.
 */
export function isLateToStart(shipBy: string | null | undefined, printSeconds: number | null | undefined, now: number) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(shipBy ?? "");
  if (!m) return false;
  const shipDay = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
  return shipDay - (printSeconds ?? 0) * 1000 <= now;
}

const DAY_SECONDS = 24 * 3600;

export function expectedRun(
  printer: Pick<SuggestionPrinter, "state">,
  freeInSeconds: number | null,
  unit: Pick<NextPrintCandidate, "printSeconds" | "printSecondsFrom">,
  clock: { now: number; hours: AttendedHours } | null,
): ExpectedRun {
  // A paused print goes on when someone resumes it, so its time left says nothing about the hour
  const known = clock && freeInSeconds !== null && printer.state !== "paused";
  const start = known ? nextAttended(clock.now + (freeInSeconds + TURNAROUND_SECONDS) * 1000, clock.hours) : null;
  const end = start !== null && unit.printSeconds ? start + unit.printSeconds * 1000 : null;
  return {
    expectedStart: start === null ? null : new Date(start).toISOString(),
    expectedEnd: end === null ? null : new Date(end).toISOString(),
    standsStillSeconds: end === null ? null : standsStillSeconds(end, clock!.hours),
    runsThroughNight: end !== null && runsThroughNight(start!, end, clock!.hours),
    endEstimated: end !== null && unit.printSecondsFrom !== "file",
  };
}

const BUSY = ["printing", "paused"];
/** States whose Live card shows a next print. Any other printer must not take a unit it would hide. */
const TAKES_NEXT_PRINT = [...BUSY, "complete", "idle", "cancelled"];
export const takesNextPrint = (state: string) => TAKES_NEXT_PRINT.includes(state);

/**
 * Farm fork: gives each printer its own unit to print next, so no unit is suggested twice. Express orders go first, as
 * in the Live page's queue, then orders that are late to start. Then units of orders already started, including orders started by an earlier pick here, so an order's units print together. Within that,
 * every printer and unit pairing is scored as in suggestPrinters (spool swaps and the wait until the printer is free),
 * plus the hours its print would leave the printer standing still at night, and the best is taken first. Those hours
 * count only as far as another unit of the same urgency would do better on that printer: with nothing better to print,
 * a short print still beats none. They never hold back a unit whose order could miss its ship-by day by waiting. Equal
 * scores go to the earliest ship-by date, then to a printer already on that order.
 * With dates known, a started order whose unit needs a spool swap does not go before others while its date allows it to
 * wait: units with the colours that are loaded print after each other. The swaps of a pick leave the spools that other
 * waiting units need.
 * A printer is left out when no unit it can print is left. Keyed by printer id.
 */
export function assignNextPrints(
  printers: (SuggestionPrinter & { currentOrder?: string | null })[],
  candidates: NextPrintCandidate[],
  palette: { name: string; hex: string }[] = [],
  /** Without it, nights are left out */
  clock: { now: number; hours: AttendedHours } | null = null,
): Record<number, NextPrintSuggestion> {
  const takers = printers.filter((p) => p.online && takesNextPrint(p.state));
  const byId = new Map(takers.map((p) => [p.printerId, p]));
  // A unit passed over waits for the print that goes first: a day, or longer behind a very long one
  const setback = Math.max(DAY_SECONDS, ...candidates.map((c) => c.printSeconds ?? 0)) + TURNAROUND_SECONDS;
  // An order's units may all have to go through one printer
  const orderSeconds = new Map<string, number>();
  for (const c of candidates) {
    const seconds = c.printSeconds || UNKNOWN_PRINT_SECONDS;
    orderSeconds.set(c.orderNumber, (orderSeconds.get(c.orderNumber) ?? 0) + seconds);
  }
  const night = (unit: NextPrintCandidate, fit: PrinterSuggestion) => {
    const printSeconds = unit.printSeconds || UNKNOWN_PRINT_SECONDS;
    const run = expectedRun(byId.get(fit.printerId)!, fit.freeInSeconds, { printSeconds }, clock);
    if (run.expectedStart === null) return { idle: 0, canWait: false };
    const ifPassedOver = nextAttended(Date.parse(run.expectedStart) + setback * 1000, clock!.hours);
    return {
      idle: run.standsStillSeconds!,
      canWait: !unit.lateToStart && !isLateToStart(unit.shipBy, orderSeconds.get(unit.orderNumber), ifPassedOver),
    };
  };
  const pairs = candidates.flatMap((unit) =>
    suggestPrinters(unit, takers, palette)
      .filter((fit) => fit.suitable)
      .map((fit) => ({
        unit,
        fit,
        sameOrder: byId.get(fit.printerId)!.currentOrder === unit.orderNumber,
        ...night(unit, fit),
        score: fit.score,
      })),
  );
  // A printer with few units to choose from wins a tie, so it is not left with nothing
  const choices = new Map<number, number>();
  for (const { fit } of pairs) choices.set(fit.printerId, (choices.get(fit.printerId) ?? 0) + 1);
  const started = new Set(candidates.filter((c) => c.orderStarted).map((c) => c.orderNumber));
  /** Finishing a started order is worth it, but not a spool swap that can wait */
  const first = (x: (typeof pairs)[number]) =>
    started.has(x.unit.orderNumber) && !(x.canWait && x.fit.missing.length > 0);
  const urgency = (x: (typeof pairs)[number]) =>
    [x.fit.printerId, !!x.unit.express, !!x.unit.lateToStart, first(x)].join();
  const rank = (a: (typeof pairs)[number], b: (typeof pairs)[number]) =>
    Number(!!b.unit.express) - Number(!!a.unit.express) ||
    Number(!!b.unit.lateToStart) - Number(!!a.unit.lateToStart) ||
    Number(first(b)) - Number(first(a)) ||
    a.score - b.score ||
    Number(started.has(b.unit.orderNumber)) - Number(started.has(a.unit.orderNumber)) ||
    (a.unit.shipBy ?? "9999").localeCompare(b.unit.shipBy ?? "9999") ||
    a.unit.orderNumber.localeCompare(b.unit.orderNumber) ||
    Number(b.sameOrder) - Number(a.sameOrder) ||
    a.unit.ref.localeCompare(b.unit.ref) ||
    choices.get(a.fit.printerId)! - choices.get(b.fit.printerId)! ||
    a.fit.printerId - b.fit.printerId;

  const result: Record<number, NextPrintSuggestion> = {};
  const taken = new Set<string>();
  // Ranked again after each pick: it can make that unit's order a started one
  for (;;) {
    const open = pairs.filter((x) => !result[x.fit.printerId] && !taken.has(x.unit.ref));
    const leastIdle = new Map<string, number>();
    for (const x of open) leastIdle.set(urgency(x), Math.min(x.idle, leastIdle.get(urgency(x)) ?? Infinity));
    for (const x of open) x.score = x.fit.score + (x.canWait ? x.idle - leastIdle.get(urgency(x))! : 0);
    const [best] = open.sort(rank);
    if (!best) return result;
    const { unit, fit } = best;
    taken.add(unit.ref);
    started.add(unit.orderNumber);
    const printer = byId.get(fit.printerId)!;
    const waiting = pairs.filter((x) => x.fit.printerId === fit.printerId && !taken.has(x.unit.ref));
    /** How many of the units that wait for this printer use the spool */
    const wantedBy = (l: SpoolLeft) =>
      waiting.filter((x) => x.fit.coloursChecked && x.unit.filaments.some((f) => spoolDistance(f, l, palette) !== null))
        .length;
    result[fit.printerId] = {
      ref: unit.ref,
      orderNumber: unit.orderNumber,
      customerName: unit.customerName,
      itemName: unit.itemName,
      shortName: unit.shortName ?? null,
      engraving: unit.engraving ?? null,
      shipBy: unit.shipBy,
      express: !!unit.express,
      lateToStart: !!unit.lateToStart,
      operationsUrl: unit.operationsUrl,
      needsSlicing: unit.needsSlicing,
      fileProblems: unit.fileProblems ?? [],
      checks: unit.checks ?? [],
      matchedColours: fit.matchedColours,
      neededColours: fit.neededColours,
      colours: fit.colours,
      missing: fit.missing,
      slots: fit.coloursChecked ? planSlots(printer.loaded, fit.modelColours, palette, wantedBy) : [],
      modelColours: fit.modelColours,
      coloursChecked: fit.coloursChecked,
      shortages: fit.shortages,
      ...expectedRun(printer, fit.freeInSeconds, unit, clock),
    };
  }
}

function sentText(b: SentBacklog) {
  const head = `${b.count} already sent here`;
  if (b.unknown === b.count) return `${head} (no time estimate)`;
  const time = `about ${minutes(b.seconds)}`;
  return b.unknown ? `${head} (${time}, ${b.unknown} with no time estimate)` : `${head} (${time})`;
}

function minutes(s: number) {
  if (s < 3570) return `${Math.max(1, Math.round(s / 60))} min`;
  const total = Math.round(s / 60);
  const h = Math.floor(total / 60);
  const m = total % 60;
  return m ? `${h} h ${m} min` : `${h} h`;
}

/**
 * Farm fork: ranks printers for one website unit. A printer must match the model the file was sliced for and
 * its colour range (Farm page) must cover the colours the print uses; among those, fewer spool swaps win, then
 * the soonest free.
 */
export function suggestPrinters(
  unit: SuggestionUnit,
  printers: SuggestionPrinter[],
  palette: { name: string; hex: string }[] = [],
): PrinterSuggestion[] {
  const needed = unit.filaments.filter((f) => f.color);
  const inFile = needed.filter((f, i) => needed.findIndex((g) => g.color === f.color) === i);
  // The file's colours, or the website's count until the file is read. An unsliced project lists every slot of the
  // project, so there the website's count wins
  const colours = unitColourCount({
    filaments: unit.filaments,
    colourCount: unit.colourCount,
    unsliced: unit.unsliced,
  });
  // Spools are only checked against a file's list that is what will print: a sliced file's, or a project's that
  // agrees with the website's count. Otherwise a project's unused slots would show as false spool swaps.
  const distinct = !unit.unsliced || !colours || inFile.length === colours ? inFile : [];

  return printers
    .map((p): PrinterSuggestion => {
      const reasons: string[] = [];
      let suitable = p.enabled;
      if (!p.enabled) reasons.push("Printer is disabled");

      if (unit.printerModel) {
        if (!p.printerModel) {
          suitable = false;
          reasons.push("Set this printer's model on the Farm page to match files to it");
        } else if (!printerModelMatches(unit.printerModel, p.printerModel)) {
          suitable = false;
          reasons.push(`Sliced for ${unit.printerModel}, this is ${p.printerModel}`);
        } else {
          reasons.push(`Sliced for ${unit.printerModel}`);
        }
      }

      const loaded = p.loaded.filter((l) => l.loaded && l.color);
      const missing: PrinterSuggestion["missing"] = [];
      let matched = 0;
      for (const f of distinct) {
        if (loaded.some((l) => spoolDistance(f, l, palette) !== null)) matched++;
        else missing.push(want(f, palette));
      }
      if (distinct.length) {
        if (!missing.length) reasons.push(`All ${distinct.length} colour${distinct.length > 1 ? "s" : ""} loaded`);
        else
          reasons.push(
            `Needs ${missing.length} spool swap${missing.length > 1 ? "s" : ""}: ${missing
              .map((m) => m.paletteName ?? m.color)
              .join(", ")}`,
          );
      }
      const shortages = distinct.length ? shortagesOn(unit.filaments, p.loaded, palette) : [];
      for (const s of shortages) reasons.push(`Spool may run out: ${shortageText(s)}`);
      // Colour range set on the Farm page (colour-routing.ts)
      const range = { minColours: p.minColours ?? null, maxColours: p.maxColours ?? null };
      if (!takesColours(range, colours)) {
        suitable = false;
        reasons.push(`Uses ${colours} colour${colours === 1 ? "" : "s"}, this printer takes ${colourRangeText(range)}`);
      } else if (p.loaded.length && colours > p.loaded.length) {
        suitable = false;
        reasons.push(`Uses ${colours} colours, printer holds ${p.loaded.length}`);
      }

      let freeIn: number | null = null;
      const backlog = p.sentWaiting?.count ? p.sentWaiting : null;
      const backlogSeconds = backlog ? backlog.seconds + backlog.unknown * UNKNOWN_PRINT_SECONDS : 0;
      if (!p.online) {
        reasons.push("Offline");
      } else if (BUSY.includes(p.state)) {
        freeIn = p.remainingSeconds ?? null;
        if (freeIn !== null && backlog) freeIn += backlogSeconds;
        reasons.push(freeIn !== null ? `Free in ${minutes(freeIn)}` : "Busy, finish time unknown");
      } else if (backlog) {
        freeIn = backlogSeconds;
        reasons.push(`Free in ${minutes(freeIn)}`);
      } else {
        freeIn = 0;
        reasons.push(p.bedClear ? "Free now" : "Free now, bed not marked clear");
      }
      // Sent units print first, so they push this one back
      if (backlog) reasons.push(sentText(backlog));

      // Lower is better: unsuitable last, then swaps (each worth 4 h), then wait, offline at the end
      // Unknown (offline, or busy with no finish time) counts as 48 h, plus anything already sent here
      const wait = freeIn === null ? 48 * 3600 + backlogSeconds : freeIn;
      // Each missing colour (a spool swap) is worth 4 hours of waiting. A spool that runs out has to be swapped too
      const swaps = missing.length + shortages.length;
      const score = (suitable ? 0 : 1e9) + swaps * 4 * 3600 + wait + (p.online && !p.bedClear ? 300 : 0);
      return {
        printerId: p.printerId,
        name: p.name,
        suitable,
        freeInSeconds: freeIn,
        matchedColours: matched,
        neededColours: distinct.length,
        colours,
        missing,
        slots: distinct.length ? planSlots(p.loaded, distinct, palette) : [],
        modelColours: (distinct.length ? distinct : inFile).map((f) => want(f, palette)),
        coloursChecked: !!distinct.length,
        shortages,
        reasons,
        score,
      };
    })
    .sort((a, b) => a.score - b.score);
}

/** The loaded spools that may run out during a print with these filaments */
export const shortagesOn = (
  filaments: HeartfeltFilament[],
  loaded: SpoolLeft[],
  palette: { name: string; hex: string }[] = [],
) =>
  spoolShortages(
    filaments,
    loaded,
    (f, l) => spoolDistance(f, l, palette),
    (color) => snapToPalette(color, palette)?.name ?? null,
  );

function want(
  f: { color: string | null; type: string | null },
  palette: { name: string; hex: string }[],
): FilamentWant {
  return { color: f.color!, type: f.type, paletteName: snapToPalette(f.color, palette)?.name ?? null };
}

/**
 * How far a loaded spool is from a colour the print needs, or null when it does not match (colour or material). A
 * spool matches when its colour is close, or when both colours snap to the same palette colour.
 */
function spoolDistance(
  f: { color: string | null; type: string | null },
  l: { color: string | null; type: string | null },
  palette: { name: string; hex: string }[] = [],
) {
  if (!f.color || !l.color) return null;
  const d = colourDistance(f.color, l.color);
  const typeOk = !f.type || !l.type || f.type.split(/[-\s]/)[0] === l.type.split(/[-\s]/)[0];
  if (d === null || !typeOk) return null;
  if (d <= COLOUR_MATCH_DISTANCE) return d;
  const snapped = snapToPalette(f.color, palette);
  return snapped && snapped === snapToPalette(l.color, palette) ? d : null;
}

/**
 * Farm fork: which of the printer's slots keep their spool, and where each missing colour goes. Every colour the print
 * uses that is loaded keeps its closest spool. Missing colours go into empty slots first, then into slots holding a
 * spool the print does not use, so the fewest spools come out: the one that the fewest waiting prints want first, then in
 * slot order.
 */
export function planSlots(
  slots: SuggestionPrinter["loaded"],
  needed: { color: string | null; type: string | null }[],
  palette: { name: string; hex: string }[] = [],
  wantedBy: (spool: SpoolLeft) => number = () => 0,
): SlotPlan[] {
  const plan: SlotPlan[] = slots.map((l) => ({
    label: l.label,
    color: l.loaded ? l.color : null,
    type: l.loaded ? l.type : null,
    paletteName: l.loaded ? (snapToPalette(l.color, palette)?.name ?? null) : null,
    loaded: l.loaded && !!l.color,
    action: "free",
    want: null,
  }));
  const unplaced: typeof needed = [];
  for (const f of needed) {
    let best: SlotPlan | null = null;
    let bestD = Infinity;
    for (const s of plan) {
      if (!s.loaded) continue;
      const d = spoolDistance(f, s, palette);
      // A spool already kept for another colour can still serve this one (two near-identical colours)
      if (d !== null && (d < bestD || (d === bestD && best?.action === "keep" && s.action === "free"))) {
        best = s;
        bestD = d;
      }
    }
    if (!best) {
      unplaced.push(f);
      continue;
    }
    best.action = "keep";
    best.want ??= want(f, palette);
  }
  const inUse = plan
    .map((s, i) => ({ s, wanted: s.action === "free" && s.loaded ? wantedBy(slots[i]) : 0 }))
    .filter(({ s }) => s.action === "free" && s.loaded)
    .sort((a, b) => a.wanted - b.wanted);
  const open = [...plan.filter((s) => s.action === "free" && !s.loaded), ...inUse.map(({ s }) => s)];
  for (const f of unplaced) {
    const s = open.shift();
    if (!s) break;
    s.action = "swap";
    s.want = want(f, palette);
  }
  return plan;
}
