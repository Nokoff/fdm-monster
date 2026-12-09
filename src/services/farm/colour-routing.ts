import { printerModelMatches } from "./printer-model.util";

/**
 * Farm fork: which printer model takes a website print, by how many colours it uses.
 *
 * TO CHANGE THE ROUTING, EDIT THIS TABLE ONLY. Every rule covers a range of colour counts (both ends included);
 * the ranges must not overlap. `printerModel` is matched the same way as the model set on the Farm page
 * ("P1S" matches "Bambu Lab P1S"), so set each printer's model there. A colour count no rule covers is not
 * routed: any printer of the model the file was sliced for may take it.
 */
export const COLOUR_ROUTES: readonly ColourRoute[] = [
  { minColours: 1, maxColours: 1, printerModel: "Bambu Lab P1S", label: "P1S" },
  { minColours: 2, maxColours: 4, printerModel: "Snapmaker U1", label: "Snapmaker U1" },
  { minColours: 5, maxColours: 9, printerModel: "Bambu Lab H3C", label: "Bambu H3C" },
];

export interface ColourRoute {
  minColours: number;
  maxColours: number;
  /** Printer model as set on the Farm page (and as the slicer names it) */
  printerModel: string;
  /** Short name shown to staff */
  label: string;
}

/** Where one unit should print, and anything that stops it going there */
export interface UnitRoute {
  /** Colours the print uses: from the file when it has been read, else the website's colour count */
  colours: number | null;
  /** Printer model the colour count sends it to; null when no rule covers it */
  printerModel: string | null;
  label: string | null;
  /** Why it cannot go where the table says, e.g. sliced for the wrong printer; null when fine */
  problem: string | null;
}

export function routeForColours(colours: number | null | undefined, routes = COLOUR_ROUTES): ColourRoute | null {
  if (!colours || colours < 1) return null;
  return routes.find((r) => colours >= r.minColours && colours <= r.maxColours) ?? null;
}

/** Distinct colours in the file's filament list (slots with the same colour count once) */
export function fileColourCount(filaments: { color: string | null }[] | null | undefined): number {
  return new Set((filaments ?? []).map((f) => f.color?.toLowerCase()).filter(Boolean)).size;
}

/**
 * Routes a website unit by its colour count. The file's own filaments win over the website's colour count,
 * because they are what will actually print. A file sliced for another model than the table names is a problem:
 * it has to be sliced again before it can go to the right printer.
 */
export function routeUnit(
  unit: { filaments?: { color: string | null }[] | null; colourCount?: number | null; slicedFor?: string | null },
  routes = COLOUR_ROUTES,
): UnitRoute {
  const fromFile = fileColourCount(unit.filaments);
  const colours = fromFile || unit.colourCount || null;
  const route = routeForColours(colours, routes);
  if (!colours) return { colours: null, printerModel: null, label: null, problem: null };
  if (!route) {
    return {
      colours,
      printerModel: null,
      label: null,
      problem: `No printer is set for ${colours} colours (see the colour routing table)`,
    };
  }
  const problem =
    unit.slicedFor && !printerModelMatches(unit.slicedFor, route.printerModel)
      ? `${colours} colour${colours === 1 ? "" : "s"} go${colours === 1 ? "es" : ""} to the ${route.label}, but the file is sliced for ${unit.slicedFor}`
      : null;
  return { colours, printerModel: route.printerModel, label: route.label, problem };
}

/** Whether a printer's Farm-page model is the one the colour count sends this unit to (true when not routed) */
export function printerTakesRoute(route: UnitRoute, printerModel: string | null | undefined): boolean {
  return !route.printerModel || printerModelMatches(route.printerModel, printerModel);
}
