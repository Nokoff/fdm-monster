/** Farm fork: colour matching between print files, loaded spools and the website palette. */

/** Palette name whose hex is closest to `color` (within a small distance), else null. */
export function nearestPaletteName(color: string | null, palette: { name: string; hex: string }[]): string | null {
  if (!color) return null;
  let best: { name: string; d: number } | null = null;
  for (const p of palette) {
    const d = colourDistance(color, p.hex);
    if (d !== null && (!best || d < best.d)) best = { name: p.name, d };
  }
  return best && best.d <= COLOUR_MATCH_DISTANCE ? best.name : null;
}

/** CIE76 ΔE; about 2.3 is a just-noticeable difference */
export const COLOUR_MATCH_DISTANCE = 12;

export function colourDistance(a: string, b: string): number | null {
  const la = toLab(a);
  const lb = toLab(b);
  if (!la || !lb) return null;
  return Math.hypot(la[0] - lb[0], la[1] - lb[1], la[2] - lb[2]);
}

function toLab(hex: string): [number, number, number] | null {
  const m = /^#?([0-9a-f]{6})/i.exec(hex.trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  const lin = (c: number) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  const [r, g, b] = [lin((n >> 16) & 255), lin((n >> 8) & 255), lin(n & 255)];
  const x = (r * 0.4124 + g * 0.3576 + b * 0.1805) / 0.95047;
  const y = r * 0.2126 + g * 0.7152 + b * 0.0722;
  const z = (r * 0.0193 + g * 0.1192 + b * 0.9505) / 1.08883;
  const f = (t: number) => (t > 216 / 24389 ? Math.cbrt(t) : ((24389 / 27) * t + 16) / 116);
  return [116 * f(y) - 16, 500 * (f(x) - f(y)), 200 * (f(y) - f(z))];
}
