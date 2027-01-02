/**
 * Farm fork: what does not look right about a sliced print file, before it costs a print. Pure functions. What they say
 * goes to notifications and the AI: never a file name, a customer or an engraving.
 */
import { fileColourCount } from "@/services/farm/colour-routing";
import { normalizePrinterModel, printerModelMatches } from "@/services/farm/printer-model.util";
import type { PrintFileSize } from "./print-file-size";

/** Largest print in mm, per model. A model that is not listed is not checked. */
const BEDS: [model: string, width: number, depth: number, height: number][] = [
  ["A1 mini", 180, 180, 180],
  ["A1", 256, 256, 256],
  ["P1P", 256, 256, 256],
  ["P1S", 256, 256, 256],
  ["X1", 256, 256, 256],
  ["X1C", 256, 256, 256],
  ["X1 Carbon", 256, 256, 256],
  ["X1E", 256, 256, 256],
  ["Snapmaker U1", 270, 270, 270],
];
/** Slicers round, and a purge line may cross the edge */
const SLACK_MM = 2;

/** No figurine prints this fast, nor this long */
const MIN_SECONDS = 5 * 60;
const MAX_SECONDS = 72 * 3600;
/** Against the usual figurine: figurines differ a lot, so only what is far off counts */
const FAR_BELOW = 1 / 5;
const FAR_ABOVE = 4;

export interface FileFacts {
  /** What the website says it is for */
  websiteModel: string | null;
  websiteColours: number | null;
  /** What the file itself says */
  fileModel: string | null;
  filaments: { color: string | null }[];
  /** The slicer's print time, null when the file has none */
  slicedSeconds: number | null;
  /** How many times that prints on its printer take */
  timeFactor: number;
  size: PrintFileSize | null;
}

export interface FarmFacts {
  /** Models set on the Farm page */
  models: string[];
  /** What a figurine usually takes here; null when not known yet */
  usualSeconds: number | null;
}

const plural = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;
const mm = (n: number) => String(Math.round(n));
const duration = (s: number) => (s < 5400 ? `${Math.max(1, Math.round(s / 60))} min` : `${Math.round(s / 3600)} h`);

/** One sentence per problem; empty when all that can be checked is fine */
export function fileProblems(f: FileFacts, farm: FarmFacts): string[] {
  const problems: string[] = [];
  const model = f.fileModel ?? f.websiteModel;

  if (f.fileModel && f.websiteModel && !printerModelMatches(f.fileModel, f.websiteModel)) {
    problems.push(`It is sliced for the ${f.fileModel}, but the website says ${f.websiteModel}`);
  }
  if (model && farm.models.length && !farm.models.some((m) => printerModelMatches(model, m))) {
    problems.push(`The farm has no ${model}`);
  }

  const bed = model ? BEDS.find(([name]) => sameModel(model, name)) : undefined;
  const { plate, part, partHeight } = f.size ?? { plate: null, part: null, partHeight: null };
  if (bed) {
    const [name, width, depth, height] = bed;
    const over = (a: { width: number; depth: number }) => a.width > width + SLACK_MM || a.depth > depth + SLACK_MM;
    if (part && over(part)) {
      problems.push(`The part is ${mm(part.width)} × ${mm(part.depth)} mm, the ${name} prints ${width} × ${depth} mm`);
    } else if (plate && over(plate)) {
      problems.push(
        `It is sliced for a plate of ${mm(plate.width)} × ${mm(plate.depth)} mm, the ${name} has ${width} × ${depth} mm`,
      );
    }
    if (partHeight && partHeight > height + SLACK_MM) {
      problems.push(`The part is ${mm(partHeight)} mm high, the ${name} prints up to ${height} mm`);
    }
  }

  const colours = fileColourCount(f.filaments);
  if (colours && f.websiteColours && colours !== f.websiteColours) {
    problems.push(`It prints ${plural(colours, "colour")}, the website says ${f.websiteColours}`);
  }

  const seconds = f.slicedSeconds && f.slicedSeconds > 0 ? f.slicedSeconds * f.timeFactor : null;
  const usual = farm.usualSeconds;
  if (seconds === null) problems.push("It gives no print time, so it may not be sliced completely");
  else if (seconds < MIN_SECONDS || seconds > MAX_SECONDS) problems.push(`It would print for ${duration(seconds)}`);
  else if (usual && (seconds < usual * FAR_BELOW || seconds > usual * FAR_ABOVE)) {
    problems.push(`It would print for ${duration(seconds)}, a figurine usually takes ${duration(usual)}`);
  }
  return problems;
}

/** "Bambu Lab A1" is an A1, "Bambu Lab P1S" no S: the same but for the maker's name */
const sameModel = (model: string, name: string) =>
  normalizePrinterModel(model).replace(/^(bambulab|bambu|snapmaker)/, "") ===
  normalizePrinterModel(name).replace(/^(bambulab|bambu|snapmaker)/, "");
