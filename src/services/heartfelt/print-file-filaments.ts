import { open, stat } from "node:fs/promises";
import AdmZip from "adm-zip";
import type { HeartfeltFilament } from "@/entities/heartfelt.entity";
import { normalizeColor } from "@/services/farm/live-status.mapper";
import { usedProjectSlots } from "./project-used-slots";

/**
 * Farm fork: reads the filaments a print file uses (slot, colour, material, grams).
 *
 * - Sliced Bambu/Orca .gcode.3mf: Metadata/slice_info.config lists only the filaments the plate uses
 * - Project .3mf: Metadata/project_settings.config lists every project filament; only the ones the model uses count
 * - Plain .gcode: the slicer's "; filament_colour = …" footer/header comments
 */
export async function readPrintFileFilaments(filePath: string): Promise<HeartfeltFilament[]> {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".3mf")) return read3mf(filePath);
  if (lower.endsWith(".gcode")) return readGcode(filePath);
  return [];
}

function attrs(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of tag.matchAll(/([\w:-]+)="([^"]*)"/g)) out[m[1]] = m[2];
  return out;
}

const num = (v: unknown) => {
  const n = typeof v === "number" ? v : parseFloat(String(v ?? ""));
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
};

export function parseSliceInfo(xml: string): HeartfeltFilament[] {
  const byId = new Map<number, HeartfeltFilament>();
  for (const m of xml.matchAll(/<filament\b[^>]*\/?>/g)) {
    const a = attrs(m[0]);
    const slot = Number(a.id);
    if (!Number.isFinite(slot) || byId.has(slot)) continue;
    byId.set(slot, {
      slot,
      color: normalizeColor(a.color),
      type: a.type || null,
      grams: num(a.used_g),
    });
  }
  return [...byId.values()].sort((a, b) => a.slot - b.slot);
}

export function parseProjectSettings(json: string): HeartfeltFilament[] {
  let cfg: Record<string, any>;
  try {
    cfg = JSON.parse(json);
  } catch {
    return [];
  }
  const colours: unknown[] = Array.isArray(cfg.filament_colour) ? cfg.filament_colour : [];
  const types: unknown[] = Array.isArray(cfg.filament_type) ? cfg.filament_type : [];
  return colours.map((c, i) => ({
    slot: i + 1,
    color: normalizeColor(c),
    type: typeof types[i] === "string" ? (types[i] as string) : null,
    grams: null,
  }));
}

export function parseGcodeComments(text: string): HeartfeltFilament[] {
  const value = (key: RegExp) => {
    const m = text.match(new RegExp(`^;\\s*${key.source}\\s*[=:]\\s*(.+)$`, "m"));
    return m ? m[1].trim() : null;
  };
  const colours = value(/(?:filament_colou?r|extruder_colou?r)/)?.split(/[;,]/) ?? [];
  const types = value(/filament_type/)?.split(/[;,]/) ?? [];
  const grams = value(/(?:filament used \[g\]|total filament weight \[g\])/)?.split(/[;,]/) ?? [];
  return colours
    .map((c, i) => ({
      slot: i + 1,
      color: normalizeColor(c.trim()),
      type: types[i]?.trim() || null,
      grams: num(grams[i]),
    }))
    .filter((f) => f.color !== null || f.type !== null);
}

function read3mf(filePath: string): HeartfeltFilament[] {
  const zip = new AdmZip(filePath);
  const sliceInfo = zip.getEntry("Metadata/slice_info.config");
  if (sliceInfo) {
    const used = parseSliceInfo(sliceInfo.getData().toString("utf8"));
    if (used.length) return used;
  }
  const project = zip.getEntry("Metadata/project_settings.config");
  if (!project) return [];
  const json = project.getData().toString("utf8");
  const all = parseProjectSettings(json);
  if (!all.length) return all;
  const used = usedProjectSlots((name) => zip.getEntry(name)?.getData().toString("utf8") ?? null, JSON.parse(json));
  const filtered = used ? all.filter((f) => used.has(f.slot)) : [];
  return filtered.length ? filtered : all;
}

async function readGcode(filePath: string): Promise<HeartfeltFilament[]> {
  const size = (await stat(filePath)).size;
  const fh = await open(filePath, "r");
  try {
    const read = async (start: number, length: number) => {
      const buf = Buffer.alloc(Math.max(0, Math.min(length, size - start)));
      await fh.read(buf, 0, buf.length, start);
      return buf.toString("utf8");
    };
    // Prusa/Orca put the config block at the end, some slicers at the top
    const tail = await read(Math.max(0, size - 512 * 1024), 512 * 1024);
    const fromTail = parseGcodeComments(tail);
    if (fromTail.length) return fromTail;
    return parseGcodeComments(await read(0, 256 * 1024));
  } finally {
    await fh.close();
  }
}
