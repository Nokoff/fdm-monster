import type { HeartfeltFilament } from "@/entities/heartfelt.entity";
import { printerModelMatches } from "@/services/farm/printer-model.util";
import { colourRangeText, takesColours, unitColourCount } from "@/services/farm/colour-routing";
import { COLOUR_MATCH_DISTANCE, colourDistance, snapToPalette } from "./colour.util";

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
  loaded: { label: string; color: string | null; type: string | null; loaded: boolean }[];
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
  /** The website marks the order as express */
  express?: boolean;
  /** The order must have started printing by now to be ready before its ship-by day */
  lateToStart?: boolean;
  /** Another unit of this order is already printed, queued or on a printer */
  orderStarted?: boolean;
}

export interface NextPrintSuggestion {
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
  matchedColours: number;
  neededColours: number;
  /** How many colours the print uses (the file's, or the website's count); 0 when unknown */
  colours: number;
  missing: FilamentWant[];
  slots: SlotPlan[];
  modelColours: FilamentWant[];
  coloursChecked: boolean;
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

const BUSY = ["printing", "paused"];
/** States whose Live card shows a next print. Any other printer must not take a unit it would hide. */
const TAKES_NEXT_PRINT = [...BUSY, "complete", "idle", "cancelled"];

/**
 * Farm fork: gives each printer its own unit to print next, so no unit is suggested twice. Express orders go first, as
 * in the Live page's queue, then orders that are late to start. Then units of orders already started, including orders started by an earlier pick here, so an order's units print together. Within that,
 * every printer and unit pairing is scored as in suggestPrinters (spool swaps and the wait until the printer is free)
 * and the best is taken first. Equal scores go to the earliest ship-by date, then to a printer already on that order.
 * A printer is left out when no unit it can print is left. Keyed by printer id.
 */
export function assignNextPrints(
  printers: (SuggestionPrinter & { currentOrder?: string | null })[],
  candidates: NextPrintCandidate[],
  palette: { name: string; hex: string }[] = [],
): Record<number, NextPrintSuggestion> {
  const takers = printers.filter((p) => p.online && TAKES_NEXT_PRINT.includes(p.state));
  const currentOrder = new Map(takers.map((p) => [p.printerId, p.currentOrder]));
  const pairs = candidates.flatMap((unit) =>
    suggestPrinters(unit, takers, palette)
      .filter((fit) => fit.suitable)
      .map((fit) => ({ unit, fit, sameOrder: currentOrder.get(fit.printerId) === unit.orderNumber })),
  );
  // A printer with few units to choose from wins a tie, so it is not left with nothing
  const choices = new Map<number, number>();
  for (const { fit } of pairs) choices.set(fit.printerId, (choices.get(fit.printerId) ?? 0) + 1);
  const started = new Set(candidates.filter((c) => c.orderStarted).map((c) => c.orderNumber));
  const rank = (a: (typeof pairs)[number], b: (typeof pairs)[number]) =>
    Number(!!b.unit.express) - Number(!!a.unit.express) ||
    Number(!!b.unit.lateToStart) - Number(!!a.unit.lateToStart) ||
    Number(started.has(b.unit.orderNumber)) - Number(started.has(a.unit.orderNumber)) ||
    a.fit.score - b.fit.score ||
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
    const [best] = pairs.filter((x) => !result[x.fit.printerId] && !taken.has(x.unit.ref)).sort(rank);
    if (!best) return result;
    const { unit, fit } = best;
    taken.add(unit.ref);
    started.add(unit.orderNumber);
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
      matchedColours: fit.matchedColours,
      neededColours: fit.neededColours,
      colours: fit.colours,
      missing: fit.missing,
      slots: fit.slots,
      modelColours: fit.modelColours,
      coloursChecked: fit.coloursChecked,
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
      // Each missing colour (a spool swap) is worth 4 hours of waiting
      const score = (suitable ? 0 : 1e9) + missing.length * 4 * 3600 + wait + (p.online && !p.bedClear ? 300 : 0);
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
        reasons,
        score,
      };
    })
    .sort((a, b) => a.score - b.score);
}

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
 * spool the print does not use, in slot order, so the fewest spools come out.
 */
export function planSlots(
  slots: SuggestionPrinter["loaded"],
  needed: { color: string | null; type: string | null }[],
  palette: { name: string; hex: string }[] = [],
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
  const open = [
    ...plan.filter((s) => s.action === "free" && !s.loaded),
    ...plan.filter((s) => s.action === "free" && s.loaded),
  ];
  for (const f of unplaced) {
    const s = open.shift();
    if (!s) break;
    s.action = "swap";
    s.want = want(f, palette);
  }
  return plan;
}
