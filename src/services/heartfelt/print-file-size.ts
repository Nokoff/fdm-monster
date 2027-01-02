import { open, stat } from "node:fs/promises";
import AdmZip from "adm-zip";

/** In mm; null where the file does not say */
export interface PrintFileSize {
  /** The plate it was sliced for */
  plate: { width: number; depth: number; height: number | null } | null;
  /** What is printed on it, without where it stands */
  part: { width: number; depth: number } | null;
  partHeight: number | null;
}

type Box = { width: number; depth: number };

const positive = (v: unknown) => {
  const n = Number.parseFloat(String(Array.isArray(v) ? v[0] : (v ?? "")));
  return Number.isFinite(n) && n > 0 ? n : null;
};

function boxOf(points: number[][]): Box | null {
  const ok = points.filter((p) => p.length === 2 && p.every(Number.isFinite));
  if (ok.length < 2) return null;
  const size = (i: number) => {
    const at = ok.map((p) => p[i]);
    return Math.max(...at) - Math.min(...at);
  };
  const box = { width: size(0), depth: size(1) };
  return box.width > 0 && box.depth > 0 ? box : null;
}

/** ["0x0", "256x0", "256x256", "0x256"] */
const areaOf = (points: unknown[]) => boxOf(points.map((p) => String(p).trim().split("x").map(Number)));

const plateOf = (area: Box | null, height: unknown) => area && { ...area, height: positive(height) };

/** Of several plates the largest part counts: each has to fit */
function largest(boxes: (Box | null)[]): Box | null {
  const known = boxes.filter((b): b is Box => b !== null);
  if (!known.length) return null;
  return { width: Math.max(...known.map((b) => b.width)), depth: Math.max(...known.map((b) => b.depth)) };
}

export function parseGcodeSize(text: string): PrintFileSize {
  const value = (key: string) => new RegExp(`^;\\s*(?:${key})\\s*[=:]\\s*(.+)$`, "m").exec(text)?.[1];
  const area = value("printable_area|bed_shape")?.split(",") ?? [];
  // What a Klipper printer can leave out one by one: every part, with its outline
  const outlines = [...text.matchAll(/^EXCLUDE_OBJECT_DEFINE\b.*\bPOLYGON=(\[\[.*?\]\])/gm)].flatMap((m) => {
    try {
      return JSON.parse(m[1]) as number[][];
    } catch {
      return [];
    }
  });
  return {
    plate: plateOf(areaOf(area), value("printable_height|max_print_height")),
    part: boxOf(outlines),
    partHeight: positive(value("max_z_height")),
  };
}

function read3mf(filePath: string): PrintFileSize | null {
  const zip = new AdmZip(filePath);
  const names = zip.getEntries().map((e) => e.entryName);
  const json = (name: string): Record<string, any> | null => {
    try {
      return JSON.parse(zip.getEntry(name)!.getData().toString("utf8"));
    } catch {
      return null;
    }
  };
  const plates = names.flatMap((n) => /^Metadata\/(plate_\d+)\.gcode$/.exec(n)?.[1] ?? []);
  // A project is sliced again before it prints
  if (!plates.length) return null;
  const settings = json("Metadata/project_settings.config");
  const area = Array.isArray(settings?.printable_area) ? areaOf(settings.printable_area) : null;
  const boxes = plates.map((p) => {
    const box = json(`Metadata/${p}.json`)?.bbox_all;
    return Array.isArray(box) && box.length === 4 ? boxOf([box.slice(0, 2), box.slice(2)]) : null;
  });
  return { plate: plateOf(area, settings?.printable_height), part: largest(boxes), partHeight: null };
}

async function readGcode(filePath: string) {
  const { size } = await stat(filePath);
  const fh = await open(filePath, "r");
  try {
    const read = async (start: number, length: number) => {
      const buf = Buffer.alloc(Math.max(0, Math.min(length, size - start)));
      await fh.read(buf, 0, buf.length, start);
      return buf.toString("utf8");
    };
    const head = await read(0, 512 * 1024);
    // Slicers put their settings at the end, some at the top
    const start = Math.max(512 * 1024, size - 512 * 1024);
    return parseGcodeSize(`${head}\n${start < size ? await read(start, size - start) : ""}`);
  } finally {
    await fh.close();
  }
}

/** Farm fork: how big the plate and the part of a sliced file are; null for a file that does not tell */
export async function readPrintFileSize(filePath: string): Promise<PrintFileSize | null> {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".3mf")) return read3mf(filePath);
  return lower.endsWith(".gcode") ? readGcode(filePath) : null;
}
