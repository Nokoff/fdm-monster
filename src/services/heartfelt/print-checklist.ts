/**
 * Farm fork: what to check before a unit is printed. Two lists: the website's pre-print checklist, one for every
 * product, which the artist ticks there when uploading the finished file; and the farm's own checks per product.
 */

export interface WebsiteChecklist {
  /** Switched off on the website: nobody has to work through it */
  enabled: boolean;
  checks: { text: string; help: string | null }[];
}

/** Ticks count for the file version they were made for: a new file has to be checked again */
export interface ChecksDone {
  fileVersion: number | null;
  checks: string[];
  by: string | null;
  at: string;
}

export interface UnitChecklist {
  ref: string;
  product: string | null;
  /** The product's own checks; null when the website names no product to keep them under */
  checks: string[] | null;
  done: string[];
  doneBy: string | null;
  doneAt: string | null;
  /** Null when the website does not send its checklist (yet) */
  website: WebsiteChecklist | null;
}

const MAX_CHECKS = 50;

const text = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");

/** The website's reply, or null when it is not a checklist */
export function readWebsiteChecklist(body: any): WebsiteChecklist | null {
  if (!Array.isArray(body?.checks)) return null;
  const checks = body.checks
    .map((c: any) => ({ text: text(c?.text, 2000), help: text(c?.help, 2000) || null }))
    .filter((c: { text: string }) => c.text)
    .slice(0, MAX_CHECKS);
  return { enabled: body.enabled !== false, checks };
}

/** What a product's checks are kept under. Custom lines share one sku, so those go by their name. */
export function productKey(unit: { sku: string | null; itemName: string | null }): string | null {
  const sku = unit.sku?.trim();
  return sku && sku.toLowerCase() !== "custom" ? sku : unit.itemName?.trim() || null;
}

/** As typed, without blanks and repeats */
export function cleanChecks(checks: string[]): string[] {
  return [...new Set(checks.map((c) => c.trim()).filter(Boolean))];
}

/** The product's checks nobody has ticked for the unit's current file */
export function openChecks(
  checks: string[],
  unit: { checksDone: ChecksDone | null; printFile: { version: number } | null },
): string[] {
  const done = doneFor(unit);
  return checks.filter((c) => !done?.checks.includes(c));
}

export function doneFor(unit: {
  checksDone: ChecksDone | null;
  printFile: { version: number } | null;
}): ChecksDone | null {
  return unit.checksDone && unit.checksDone.fileVersion === (unit.printFile?.version ?? null) ? unit.checksDone : null;
}
