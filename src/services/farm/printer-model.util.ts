import type { PrintJobMetadata } from "@/entities/print-job.entity";

/** "Bambu Lab P1S" → "bambulabp1s"; "Snapmaker U1 (0.4 nozzle)" → "snapmakeru1" */
export function normalizePrinterModel(model?: string | null): string {
  if (!model) return "";
  return model
    .toLowerCase()
    .replace(/\(.*?\)/g, "")
    .replace(/[^a-z0-9]/g, "");
}

/**
 * True when a sliced file's printer model fits a printer's configured model. Matching is lenient about
 * vendor prefixes ("P1S" accepts "Bambu Lab P1S") but never matches across models: "P1S" must not take
 * "P1P" or "X1C" files, and an empty model on either side never matches.
 */
export function printerModelMatches(fileModel?: string | null, printerModel?: string | null): boolean {
  const a = normalizePrinterModel(fileModel);
  const b = normalizePrinterModel(printerModel);
  if (!a || !b) return false;
  if (a === b) return true;
  return a.endsWith(b) || b.endsWith(a);
}

/** Printer model a file was sliced for, from analysed metadata. */
export function jobPrinterModel(metadata?: PrintJobMetadata | null): string | null {
  if (!metadata) return null;
  const model = (metadata as any).printerModel as string | null | undefined;
  return model?.trim() ? model.trim() : null;
}

/** Filaments a file actually uses (grams above zero); 1 when the file only reports a total or nothing. */
export function jobColourCount(metadata?: PrintJobMetadata | null): number {
  const grams = (metadata as any)?.filamentUsedGrams;
  if (!Array.isArray(grams)) return 1;
  return Math.max(1, grams.filter((g) => typeof g === "number" && g > 0).length);
}

/** Whether a farm-pool job fits a printer: same model, and one colour when the printer is kept for single colour. */
export function poolJobFits(
  metadata: PrintJobMetadata | null | undefined,
  printer: { printerModel?: string | null; singleColour?: boolean },
): boolean {
  if (!printerModelMatches(jobPrinterModel(metadata), printer.printerModel)) return false;
  return !printer.singleColour || jobColourCount(metadata) <= 1;
}
