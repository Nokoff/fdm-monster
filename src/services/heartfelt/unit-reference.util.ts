/**
 * Farm fork: finds which website order and unit a print belongs to from its file name.
 *
 * - New names start with one or more unit references: "ORD-0040-1 ORD-0040-2 Figurine_PLA_3h10m.gcode"
 * - Production labels still in use look like "0040 - 3. Amahle (2).gcode.3mf": order 0040, label 3
 * - A figurine's base starts with "BASE": "BASE ORD-0040-1.gcode". parseFileName links it to the order only, never to
 *   a unit, so printing a base is not reported to the website as a print of the figurine; parseBaseFile tells whose
 *   base it is
 * - A figurine file may start with "FIGURINE": "FIGURINE 0040 - 3. Amahle.gcode". The word is skipped when matching,
 *   so names with and without it match the same way
 */

export interface UnitRefParts {
  ref: string;
  order: string;
  seq: number;
}

export interface FileNameMatch {
  /** Unit references found in the name, in order of appearance */
  refs: UnitRefParts[];
  /** Production-label fallback when no reference is present */
  legacy: { order: string; labelSeq: number | null } | null;
}

const REF_PATTERN = /ORD-(\d+)-(\d+)/g;
const LEGACY_PATTERN = /^\s*(\d{2,})\s*-\s*(\d+)\s*[.)]/;
const LEGACY_ORDER_ONLY = /^\s*(\d{2,})\s*-\s/;
const BASE_PREFIX = /^\s*base[\s_-]+/i;
const FIGURINE_PREFIX = /^\s*figurine[\s_-]+/i;

const baseName = (fileName: string) => fileName.split(/[\\/]/).pop() ?? fileName;

/** A file name without its folders and without the optional "FIGURINE" word */
export function figurineName(fileName: string): string {
  return baseName(fileName).replace(FIGURINE_PREFIX, "");
}

/** Which part of a unit a file name says it is; null when it does not say */
export function namedPart(fileName?: string | null): "figurine" | "base" | null {
  const name = baseName(fileName ?? "");
  return BASE_PREFIX.test(name) ? "base" : FIGURINE_PREFIX.test(name) ? "figurine" : null;
}

/** "0040" and "40" are the same order */
export function sameOrderNumber(a: string | number, b: string | number): boolean {
  const na = Number(a);
  const nb = Number(b);
  return Number.isFinite(na) && Number.isFinite(nb) && na === nb;
}

/** Canonical unit reference using the order's own padding, e.g. ("0040", 3) → "ORD-0040-3" */
export function formatUnitRef(orderNumber: string, seq: number): string {
  return `ORD-${orderNumber}-${seq}`;
}

export function parseFileName(fileName?: string | null): FileNameMatch {
  if (!fileName) return { refs: [], legacy: null };
  const name = baseName(fileName);
  if (!BASE_PREFIX.test(name)) return parseName(figurineName(name));
  const { refs, legacy } = parseName(name.replace(BASE_PREFIX, ""));
  const order = refs[0]?.order ?? legacy?.order;
  return { refs: [], legacy: order ? { order, labelSeq: null } : null };
}

/** Whose base a "BASE …" file is, read like a figurine's name; null for any other file */
export function parseBaseFile(fileName?: string | null): FileNameMatch | null {
  const name = baseName(fileName ?? "");
  return BASE_PREFIX.test(name) ? parseName(name.replace(BASE_PREFIX, "")) : null;
}

function parseName(base: string): FileNameMatch {
  const refs: UnitRefParts[] = [];
  const seen = new Set<string>();
  for (const m of base.matchAll(REF_PATTERN)) {
    const key = `${Number(m[1])}-${Number(m[2])}`;
    if (seen.has(key)) continue;
    seen.add(key);
    refs.push({ ref: m[0], order: m[1], seq: Number(m[2]) });
  }
  if (refs.length) return { refs, legacy: null };

  const legacy = LEGACY_PATTERN.exec(base);
  if (legacy) return { refs, legacy: { order: legacy[1], labelSeq: Number(legacy[2]) } };
  const orderOnly = LEGACY_ORDER_ONLY.exec(base);
  if (orderOnly) return { refs, legacy: { order: orderOnly[1], labelSeq: null } };
  return { refs, legacy: null };
}

/** Safe storage name for a downloaded print file: "<file_base><ext>" with path characters removed. */
export function storageFileName(fileBase: string, sourceName: string, version?: number | null): string {
  const lower = sourceName.toLowerCase();
  const ext = lower.endsWith(".gcode.3mf")
    ? ".gcode.3mf"
    : lower.endsWith(".3mf")
      ? ".3mf"
      : lower.endsWith(".bgcode")
        ? ".bgcode"
        : ".gcode";
  const clean = fileBase
    // oxlint-disable-next-line no-control-regex -- strip control characters from file names
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return `${clean}${version && version > 1 ? ` v${version}` : ""}${ext}`;
}

/** "ORD-40-3" and "ORD-0040-3" are the same unit */
export function sameUnitRef(a: string, b: string): boolean {
  const pa = /^ORD-(\d+)-(\d+)$/.exec(a.trim());
  const pb = /^ORD-(\d+)-(\d+)$/.exec(b.trim());
  return !!pa && !!pb && Number(pa[1]) === Number(pb[1]) && Number(pa[2]) === Number(pb[2]);
}
