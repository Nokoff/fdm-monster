import type { HeartfeltFilament } from "@/entities/heartfelt.entity";
import { printerModelMatches } from "@/services/farm/printer-model.util";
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
  loaded: { label: string; color: string | null; type: string | null; loaded: boolean }[];
}

export interface SuggestionUnit {
  printerModel: string | null;
  filaments: HeartfeltFilament[];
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

/**
 * Farm fork: for a printer that is about to be free, picks the units to print next. The fewest spool swaps win
 * (a unit whose colours are already loaded costs nothing), then the earliest ship-by date.
 */
export function suggestNextPrints(
  printer: SuggestionPrinter,
  candidates: NextPrintCandidate[],
  palette: { name: string; hex: string }[] = [],
  limit = 3,
): NextPrintSuggestion[] {
  return candidates
    .flatMap((c): NextPrintSuggestion[] => {
      const [s] = suggestPrinters(c, [printer], palette);
      if (!s?.suitable) return [];
      return [
        {
          ref: c.ref,
          orderNumber: c.orderNumber,
          customerName: c.customerName,
          itemName: c.itemName,
          shipBy: c.shipBy,
          operationsUrl: c.operationsUrl,
          needsSlicing: c.needsSlicing,
          matchedColours: s.matchedColours,
          neededColours: s.neededColours,
          missing: s.missing,
        },
      ];
    })
    .sort(
      (a, b) =>
        a.missing.length - b.missing.length ||
        (a.shipBy ?? "9999").localeCompare(b.shipBy ?? "9999") ||
        a.orderNumber.localeCompare(b.orderNumber) ||
        a.ref.localeCompare(b.ref),
    )
    .slice(0, limit);
}

const BUSY = ["printing", "paused"];

function minutes(s: number) {
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))} min`;
  const h = Math.floor(s / 3600);
  const m = Math.round((s % 3600) / 60);
  return m ? `${h} h ${m} min` : `${h} h`;
}

/**
 * Farm fork: ranks printers for one website unit. A printer must match the model the file was sliced for;
 * among those, fewer spool swaps win, then the soonest free.
 */
export function suggestPrinters(
  unit: SuggestionUnit,
  printers: SuggestionPrinter[],
  palette: { name: string; hex: string }[] = [],
): PrinterSuggestion[] {
  const needed = unit.filaments.filter((f) => f.color);
  const distinct = needed.filter((f, i) => needed.findIndex((g) => g.color === f.color) === i);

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
      if (p.loaded.length && distinct.length > p.loaded.length) {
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
