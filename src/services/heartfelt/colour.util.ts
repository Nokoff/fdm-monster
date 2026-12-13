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

/**
 * A spool's colour is often set by hand on the printer as a plain colour (#000000 for any black), so it can sit well
 * away from the website palette's own shade (Matte Black #3B4143 is 17.9 from #000000). Within this distance a colour
 * snaps to its nearest palette colour, and two colours that snap to the same one count as the same filament.
 */
export const PALETTE_SNAP_DISTANCE = 25;

/** The palette colour nearest to `color`, within PALETTE_SNAP_DISTANCE; null when none is that close */
export function snapToPalette<T extends { name: string; hex: string }>(
  color: string | null,
  palette: T[],
  max = PALETTE_SNAP_DISTANCE,
): T | null {
  if (!color) return null;
  let best: { p: T; d: number } | null = null;
  for (const p of palette) {
    const d = colourDistance(color, p.hex);
    if (d !== null && (!best || d < best.d)) best = { p, d };
  }
  return best && best.d <= max ? best.p : null;
}

/**
 * CIEDE2000 ΔE: about 1 is a just-noticeable difference. 9 lets near shades of one filament match (a tan sliced as
 * #D6AD92 against a loaded #F5C49A is 7.5) while keeping white and beige (10.7) or cream and peach (12.4) apart.
 * The older CIE76 formula overstated differences between light, warm colours, so near shades asked for a swap.
 */
export const COLOUR_MATCH_DISTANCE = 9;

export function colourDistance(a: string, b: string): number | null {
  const la = toLab(a);
  const lb = toLab(b);
  if (!la || !lb) return null;
  return ciede2000(la, lb);
}

const RAD = Math.PI / 180;

function ciede2000([L1, a1, b1]: [number, number, number], [L2, a2, b2]: [number, number, number]): number {
  const cBar = (Math.hypot(a1, b1) + Math.hypot(a2, b2)) / 2;
  const g = 0.5 * (1 - Math.sqrt(cBar ** 7 / (cBar ** 7 + 25 ** 7)));
  const a1p = (1 + g) * a1;
  const a2p = (1 + g) * a2;
  const c1 = Math.hypot(a1p, b1);
  const c2 = Math.hypot(a2p, b2);
  const hue = (b: number, a: number) => {
    if (a === 0 && b === 0) return 0;
    const h = Math.atan2(b, a) / RAD;
    return h < 0 ? h + 360 : h;
  };
  const h1 = hue(b1, a1p);
  const h2 = hue(b2, a2p);
  const chromatic = c1 * c2 !== 0;

  let dh = 0;
  if (chromatic) {
    dh = h2 - h1;
    if (dh > 180) dh -= 360;
    else if (dh < -180) dh += 360;
  }
  const dL = L2 - L1;
  const dC = c2 - c1;
  const dH = 2 * Math.sqrt(c1 * c2) * Math.sin((dh * RAD) / 2);

  const lMean = (L1 + L2) / 2;
  const cMean = (c1 + c2) / 2;
  let hMean = h1 + h2;
  if (chromatic) {
    if (Math.abs(h1 - h2) > 180) hMean += hMean < 360 ? 360 : -360;
    hMean /= 2;
  }
  const t =
    1 -
    0.17 * Math.cos((hMean - 30) * RAD) +
    0.24 * Math.cos(2 * hMean * RAD) +
    0.32 * Math.cos((3 * hMean + 6) * RAD) -
    0.2 * Math.cos((4 * hMean - 63) * RAD);
  const dTheta = 30 * Math.exp(-(((hMean - 275) / 25) ** 2));
  const rC = 2 * Math.sqrt(cMean ** 7 / (cMean ** 7 + 25 ** 7));
  const sL = 1 + (0.015 * (lMean - 50) ** 2) / Math.sqrt(20 + (lMean - 50) ** 2);
  const sC = 1 + 0.045 * cMean;
  const sH = 1 + 0.015 * cMean * t;
  const rT = -Math.sin(2 * dTheta * RAD) * rC;
  return Math.sqrt((dL / sL) ** 2 + (dC / sC) ** 2 + (dH / sH) ** 2 + rT * (dC / sC) * (dH / sH));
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
