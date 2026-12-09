import type { HeartfeltFilament } from "@/entities/heartfelt.entity";
import { printerModelMatches } from "@/services/farm/printer-model.util";
import { COLOUR_ROUTES, printerTakesRoute, routeUnit, type ColourRoute } from "@/services/farm/colour-routing";
import { COLOUR_MATCH_DISTANCE, colourDistance, nearestPaletteName } from "./colour.util";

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
  /** Set on the Farm page: only single-colour prints, whatever the AMS or toolheads hold */
  singleColour?: boolean;
  loaded: { label: string; color: string | null; type: string | null; loaded: boolean }[];
}

export interface SuggestionUnit {
  printerModel: string | null;
  filaments: HeartfeltFilament[];
  /** The website's colour count, used when the file's filaments are not known */
  colourCount?: number | null;
}

export interface PrinterSuggestion {
  printerId: number;
  name: string;
  suitable: boolean;
  /** Seconds until the printer is free (0 = free now), null when unknown/offline */
  freeInSeconds: number | null;
  matchedColours: number;
  neededColours: number;
  missing: { color: string; type: string | null; paletteName: string | null }[];
  reasons: string[];
  score: number;
}

/** A website unit that could be printed next: approved file downloaded, not printed or queued yet */
export interface NextPrintCandidate extends SuggestionUnit {
  ref: string;
  orderNumber: string;
  customerName: string;
  itemName: string | null;
  shipBy: string | null;
  operationsUrl: string | null;
  /** The print file is an unsliced project that must be sliced before it can print */
  needsSlicing: boolean;
  /** Another unit of this order is already printed, queued or on a printer */
  orderStarted?: boolean;
}

export interface NextPrintSuggestion {
  ref: string;
  orderNumber: string;
  customerName: string;
  itemName: string | null;
  shipBy: string | null;
  operationsUrl: string | null;
  needsSlicing: boolean;
  matchedColours: number;
  neededColours: number;
  missing: { color: string; type: string | null; paletteName: string | null }[];
}

const BUSY = ["printing", "paused"];
/** States whose Live card shows a next print. Any other printer must not take a unit it would hide. */
const TAKES_NEXT_PRINT = [...BUSY, "complete", "idle"];

/**
 * Farm fork: gives each printer its own unit to print next, so no unit is suggested twice. Units of orders already
 * started go first, including orders started by an earlier pick here, so an order's units print together. Within that,
 * every printer and unit pairing is scored as in suggestPrinters (spool swaps and the wait until the printer is free)
 * and the best is taken first. Equal scores go to the earliest ship-by date, then to a printer already on that order.
 * A printer is left out when no unit it can print is left. Keyed by printer id.
 */
export function assignNextPrints(
  printers: (SuggestionPrinter & { currentOrder?: string | null })[],
  candidates: NextPrintCandidate[],
  palette: { name: string; hex: string }[] = [],
  routes: readonly ColourRoute[] = COLOUR_ROUTES,
): Record<number, NextPrintSuggestion> {
  const takers = printers.filter((p) => p.online && TAKES_NEXT_PRINT.includes(p.state));
  const currentOrder = new Map(takers.map((p) => [p.printerId, p.currentOrder]));
  const pairs = candidates.flatMap((unit) =>
    suggestPrinters(unit, takers, palette, routes)
      .filter((fit) => fit.suitable)
      .map((fit) => ({ unit, fit, sameOrder: currentOrder.get(fit.printerId) === unit.orderNumber })),
  );
  // A printer with few units to choose from wins a tie, so it is not left with nothing
  const choices = new Map<number, number>();
  for (const { fit } of pairs) choices.set(fit.printerId, (choices.get(fit.printerId) ?? 0) + 1);
  const started = new Set(candidates.filter((c) => c.orderStarted).map((c) => c.orderNumber));
  const rank = (a: (typeof pairs)[number], b: (typeof pairs)[number]) =>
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
      shipBy: unit.shipBy,
      operationsUrl: unit.operationsUrl,
      needsSlicing: unit.needsSlicing,
      matchedColours: fit.matchedColours,
      neededColours: fit.neededColours,
      missing: fit.missing,
    };
  }
}

function minutes(s: number) {
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))} min`;
  const h = Math.floor(s / 3600);
  const m = Math.round((s % 3600) / 60);
  return m ? `${h} h ${m} min` : `${h} h`;
}

/**
 * Farm fork: ranks printers for one website unit. A printer must match the model the file was sliced for and
 * the model its colour count is routed to (see COLOUR_ROUTES); among those, fewer spool swaps win, then the
 * soonest free.
 */
export function suggestPrinters(
  unit: SuggestionUnit,
  printers: SuggestionPrinter[],
  palette: { name: string; hex: string }[] = [],
  routes: readonly ColourRoute[] = COLOUR_ROUTES,
): PrinterSuggestion[] {
  const needed = unit.filaments.filter((f) => f.color);
  const distinct = needed.filter((f, i) => needed.findIndex((g) => g.color === f.color) === i);
  // Colour routing (services/farm/colour-routing.ts): 1 colour, 2-4 and 5+ each go to their own printer model
  const route = routeUnit(
    { filaments: unit.filaments, colourCount: unit.colourCount, slicedFor: unit.printerModel },
    routes,
  );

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

      if (route.printerModel) {
        if (!printerTakesRoute(route, p.printerModel)) {
          suitable = false;
          reasons.push(`${route.colours} colour${route.colours === 1 ? "" : "s"}: goes to the ${route.label}`);
        } else {
          reasons.push(`${route.colours} colour${route.colours === 1 ? "" : "s"}: ${route.label}`);
        }
      }

      const loaded = p.loaded.filter((l) => l.loaded && l.color);
      const missing: PrinterSuggestion["missing"] = [];
      let matched = 0;
      for (const f of distinct) {
        const hit = loaded.some((l) => {
          const d = colourDistance(f.color!, l.color!);
          const typeOk = !f.type || !l.type || f.type.split(/[-\s]/)[0] === l.type.split(/[-\s]/)[0];
          return d !== null && d <= COLOUR_MATCH_DISTANCE && typeOk;
        });
        if (hit) matched++;
        else missing.push({ color: f.color!, type: f.type, paletteName: nearestPaletteName(f.color, palette) });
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
      if (p.singleColour) {
        if (distinct.length > 1) {
          suitable = false;
          reasons.push(`Uses ${distinct.length} colours, this printer is kept for single-colour prints`);
        }
      } else if (p.loaded.length && distinct.length > p.loaded.length) {
        suitable = false;
        reasons.push(`Uses ${distinct.length} colours, printer holds ${p.loaded.length}`);
      }

      let freeIn: number | null = null;
      if (!p.online) {
        reasons.push("Offline");
      } else if (BUSY.includes(p.state)) {
        freeIn = p.remainingSeconds ?? null;
        reasons.push(freeIn !== null ? `Free in ${minutes(freeIn)}` : "Busy, finish time unknown");
      } else {
        freeIn = 0;
        reasons.push(p.bedClear ? "Free now" : "Free now, bed not marked clear");
      }

      // Lower is better: unsuitable last, then swaps (each worth 30 min), then wait, offline at the end
      const wait = freeIn === null ? 48 * 3600 : freeIn;
      const score = (suitable ? 0 : 1e9) + missing.length * 1800 + wait + (p.online && !p.bedClear ? 300 : 0);
      return {
        printerId: p.printerId,
        name: p.name,
        suitable,
        freeInSeconds: freeIn,
        matchedColours: matched,
        neededColours: distinct.length,
        missing,
        reasons,
        score,
      };
    })
    .sort((a, b) => a.score - b.score);
}
