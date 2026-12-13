import { normalizePrinterModel, printerModelMatches, takesColours, type ColourRange } from "./printer-model.util";

export { takesColours, type ColourRange };

/**
 * Farm fork: which printers take a print, by how many colours it uses.
 *
 * Nothing is hardcoded: each printer's colour range (from/to) is set on the Farm page next to its model,
 * e.g. P1S 1 to 1, Snapmaker U1 2 to 4, Bambu H3C 5 to 9. An empty end means no limit. A print goes to a printer
 * whose range covers its colour count and whose model the file was sliced for.
 */
export interface RoutingPrinter extends ColourRange {
  /** Model set in the printer's settings or on the Farm page */
  printerModel: string | null;
  /** The printer's name; labels show the model alone without it */
  name?: string | null;
}

/** Where one unit should print, and anything that stops it going there */
export interface UnitRoute {
  /** Colours the print uses: from the file when it has been read, else the website's colour count */
  colours: number | null;
  /** Printer(s) whose colour range covers it, e.g. "Workshop (Snapmaker U1)"; null when none */
  label: string | null;
  /** Why it cannot go to any printer, e.g. sliced for the wrong one; null when fine */
  problem: string | null;
}

const plural = (n: number) => `${n} colour${n === 1 ? "" : "s"}`;

/** "1 colour", "2 to 4 colours", "5 or more colours", "up to 4 colours", "any number of colours" */
export function colourRangeText(range: ColourRange): string {
  const { minColours: min, maxColours: max } = range;
  if (min && max) return min === max ? plural(min) : `${min} to ${max} colours`;
  if (min) return `${min} or more colours`;
  if (max) return `up to ${plural(max)}`;
  return "any number of colours";
}

/** Distinct colours in the file's filament list (slots with the same colour count once) */
export function fileColourCount(filaments: { color: string | null }[] | null | undefined): number {
  return new Set((filaments ?? []).map((f) => f.color?.toLowerCase()).filter(Boolean)).size;
}

/**
 * How many colours a unit prints with. A sliced file lists only the filaments it uses, so it wins over the website.
 * An unsliced project lists every filament slot of the project (used or not), so the website's colour count, which
 * is what the customer chose, wins there; the file's count is only the fallback when the website sent none.
 */
export function unitColourCount(unit: {
  filaments?: { color: string | null }[] | null;
  colourCount?: number | null;
  unsliced?: boolean;
}): number {
  const file = fileColourCount(unit.filaments);
  const website = unit.colourCount || 0;
  return (unit.unsliced ? website || file : file || website) || 0;
}

interface ModelGroup {
  model: string;
  names: string[];
}

/** Printers whose colour range covers this count, grouped by model (as typed in their settings) */
function modelsTaking(printers: RoutingPrinter[], colours: number): ModelGroup[] {
  const seen = new Map<string, ModelGroup>();
  for (const p of printers) {
    const key = normalizePrinterModel(p.printerModel);
    if (!key || !takesColours(p, colours)) continue;
    const group = seen.get(key) ?? { model: p.printerModel!.trim(), names: [] };
    seen.set(key, group);
    const name = p.name?.trim();
    if (name) group.names.push(name);
  }
  return [...seen.values()];
}

/** "Workshop or Office (Snapmaker U1)": the printer's name first, its model in brackets */
function groupLabel({ model, names }: ModelGroup): string {
  return names.length ? `${names.join(" or ")} (${model})` : model;
}

const printersLabel = (groups: ModelGroup[]) => groups.map(groupLabel).join(" or ");

/**
 * Routes a website unit by its colour count over the farm's printers. The file's own filaments win over the
 * website's colour count, because they are what will actually print. A file sliced for a model that does not
 * take that many colours is a problem: it has to be sliced again.
 */
export function routeUnit(
  unit: {
    filaments?: { color: string | null }[] | null;
    colourCount?: number | null;
    slicedFor?: string | null;
    /** The print file is an unsliced project: its filament list is not what will print */
    unsliced?: boolean;
  },
  printers: RoutingPrinter[],
): UnitRoute {
  const colours = unitColourCount(unit) || null;
  if (!colours) return { colours: null, label: null, problem: null };

  const models = modelsTaking(printers, colours);
  if (!models.length) {
    return {
      colours,
      label: null,
      problem: `No printer takes ${plural(colours)}: set colour ranges on the Farm page`,
    };
  }
  const label = printersLabel(models);
  if (!unit.slicedFor) return { colours, label, problem: null };

  const fitting = models.filter((m) => printerModelMatches(unit.slicedFor, m.model));
  if (fitting.length) return { colours, label: printersLabel(fitting), problem: null };
  // "the Snapmaker U1", but no article before a printer's own name
  const target = models.some((m) => m.names.length) ? label : `the ${label}`;
  return {
    colours,
    label,
    problem: `${plural(colours)} go${colours === 1 ? "es" : ""} to ${target}, but the file is sliced for ${unit.slicedFor}`,
  };
}
