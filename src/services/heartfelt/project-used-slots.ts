/**
 * Farm fork: which filament slots an unsliced Bambu/Orca project .3mf actually prints with.
 *
 * project_settings.config lists every slot of the project, used or not. A slot is used when a part, a painted
 * triangle, a layer colour change, a height range or the support settings point at it.
 */

/** Reads one entry of the 3mf as text, or null when it is not there */
export type ReadEntry = (name: string) => string | null;

const HEX = "0123456789ABCDEF";

/**
 * The filament numbers in a triangle's paint_color: a tree of split triangles, one hex digit per node, stored
 * back to front. 0 means unpainted (the part's own filament).
 */
export function paintedSlots(code: string): number[] {
  const out: number[] = [];
  let pos = code.length;
  const next = () => (pos > 0 ? HEX.indexOf(code[--pos].toUpperCase()) : -1);
  let pending = 1;
  while (pending > 0) {
    const n = next();
    if (n < 0) break;
    pending--;
    const splitSides = n & 3;
    if (splitSides) {
      pending += splitSides + 1;
      continue;
    }
    let state = n >> 2;
    if (state === 3) {
      let more = next();
      while (more === 15) {
        state += 15;
        more = next();
      }
      state += Math.max(0, more);
    }
    out.push(state);
  }
  return out;
}

const attr = (tag: string, name: string) => tag.match(new RegExp(`(?:^|\\s)${name}="([^"]*)"`))?.[1] ?? null;

/** <metadata key="…" value="…"/> of a block of model_settings; the last one of a key wins */
function metadata(xml: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of xml.matchAll(/<metadata\s+key="([^"]*)"\s+value="([^"]*)"/g)) out.set(m[1], m[2]);
  return out;
}

const FEATURE_KEYS = ["wall_filament", "sparse_infill_filament", "solid_infill_filament"];
const SUPPORT_KEYS = ["support_filament", "support_interface_filament"];

/** object id -> where each of its component meshes is */
function components(model: string): Map<string, Map<string, string>> {
  const out = new Map<string, Map<string, string>>();
  for (const m of model.matchAll(/<object\b([^>]*)>([\s\S]*?)<\/object>/g)) {
    const id = attr(m[1], "id");
    if (!id) continue;
    const parts = new Map<string, string>();
    for (const c of m[2].matchAll(/<component\b([^>]*)>/g)) {
      const objectId = attr(c[1], "objectid");
      const path = attr(c[1], "p:path")?.replace(/^\//, "") ?? "3D/3dmodel.model";
      if (objectId) parts.set(objectId, path);
    }
    out.set(id, parts);
  }
  return out;
}

/** The filaments painted on each mesh of one .model file (0 = some of it is unpainted) */
function meshSlots(model: string): Map<string, Set<number>> {
  const out = new Map<string, Set<number>>();
  for (const m of model.matchAll(/<object\b([^>]*)>([\s\S]*?)<\/object>/g)) {
    const id = attr(m[1], "id");
    if (!id || !m[2].includes("<triangle ")) continue;
    const slots = new Set<number>();
    const codes = new Set<string>();
    for (const t of m[2].matchAll(/<triangle\s[^>]*>/g)) {
      const code = t[0].match(/paint_color="([0-9A-Fa-f]*)"/)?.[1];
      if (code) codes.add(code);
      else slots.add(0);
    }
    for (const code of codes) for (const s of paintedSlots(code)) slots.add(s);
    out.set(id, slots);
  }
  return out;
}

/** Null when the project's layout is not understood, so that the caller keeps every slot */
export function usedProjectSlots(read: ReadEntry, projectSettings: Record<string, unknown>): Set<number> | null {
  const settings = read("Metadata/model_settings.config");
  const root = read("3D/3dmodel.model");
  if (!settings || !root) return null;

  const used = new Set<number>();
  const add = (v: unknown) => {
    const n = Number(v);
    if (Number.isInteger(n) && n > 0) used.add(n);
  };

  const objects = components(root);
  const meshes = new Map<string, Map<string, Set<number>> | null>();
  const slotsOf = (path: string, id: string) => {
    if (!meshes.has(path)) {
      const xml = path === "3D/3dmodel.model" ? root : read(path);
      meshes.set(path, xml ? meshSlots(xml) : null);
    }
    return meshes.get(path)?.get(id) ?? null;
  };

  let supports = String(projectSettings.enable_support) === "1";
  let parts = 0;
  for (const object of settings.matchAll(/<object\s+id="([^"]*)"[^>]*>([\s\S]*?)<\/object>/g)) {
    const [, objectId, body] = object;
    const own = metadata(body.split("<part ")[0]);
    if (own.get("enable_support") === "1") supports = true;
    for (const key of [...FEATURE_KEYS, ...SUPPORT_KEYS]) add(own.get(key));

    for (const part of body.matchAll(/<part\s([^>]*)>([\s\S]*?)<\/part>/g)) {
      const subtype = attr(part[1], "subtype") ?? "normal_part";
      if (subtype !== "normal_part" && subtype !== "modifier_part") continue;
      const meta = metadata(part[2]);
      for (const key of FEATURE_KEYS) add(meta.get(key));
      const assigned = Number(meta.get("extruder")) || 0;
      if (subtype === "modifier_part") {
        add(assigned);
        continue;
      }
      const partId = attr(part[1], "id");
      const path = partId ? objects.get(objectId)?.get(partId) : undefined;
      const slots = path ? slotsOf(path, partId!) : null;
      if (!slots) return null;
      const base = assigned || Number(own.get("extruder")) || 1;
      for (const s of slots) add(s || base);
      parts++;
    }
  }
  if (!parts) return null;

  if (supports) for (const key of SUPPORT_KEYS) add(projectSettings[key]);
  for (const key of FEATURE_KEYS) if (Number(projectSettings[key]) > 1) add(projectSettings[key]);
  for (const layer of read("Metadata/custom_gcode_per_layer.xml")?.matchAll(/<layer\s[^>]*>/g) ?? []) {
    // type 2 is a tool change; pauses and custom gcode carry an extruder too
    if (attr(layer[0], "type") === "2") add(attr(layer[0], "extruder"));
  }
  const ranges = read("Metadata/layer_config_ranges.xml") ?? "";
  for (const m of ranges.matchAll(/<option\s+opt_key="extruder">\s*(\d+)\s*<\/option>/g)) add(m[1]);

  return used;
}
