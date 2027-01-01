/**
 * Farm fork: recognising a printer after the router gave it another address. A Bambu printer shows its serial number in
 * the certificate of its local connection; a Klipper one names its network cards and board. No access code or key is
 * sent to an address that may be another device's.
 */
import tls from "node:tls";

/** "192.168.0" for an address in a home or office network; null for anything else, which is never searched */
export function privateSubnet(host: string): string | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.\d{1,3}$/.exec(host);
  if (!m) return null;
  const [a, b] = [Number(m[1]), Number(m[2])];
  const isPrivate = a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
  return isPrivate ? `${m[1]}.${m[2]}.${m[3]}` : null;
}

export function hostOf(url: string): string | null {
  try {
    return new URL(url.includes("://") ? url : `http://${url}`).hostname || null;
  } catch {
    return null;
  }
}

/** The same address on another host; port and path stay */
export function withHost(url: string, host: string): string {
  const u = new URL(url.includes("://") ? url : `http://${url}`);
  u.hostname = host;
  return u.pathname === "/" && !url.endsWith("/") ? u.toString().replace(/\/$/, "") : u.toString();
}

/** Real cards only: the addresses of Docker and VPN interfaces are the same on many machines */
const REAL_CARD = /^(eth|en|wlan|wl|end)/;

/** From Moonraker's /machine/system_info */
export function idsFrom(info: any): string[] {
  const ids: string[] = [];
  for (const [name, card] of Object.entries<any>(info?.network ?? {})) {
    const mac = String(card?.mac_address ?? "").toLowerCase();
    if (REAL_CARD.test(name) && /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(mac) && !/^(00:){5}00$|^(ff:){5}ff$/.test(mac))
      ids.push(`mac:${mac}`);
  }
  const serial = String(info?.cpu_info?.serial_number ?? "").trim();
  if (serial.length >= 8 && !/^0+$/.test(serial)) ids.push(`cpu:${serial.toLowerCase()}`);
  return ids;
}

export async function moonrakerIds(baseUrl: string, timeoutMs: number): Promise<string[]> {
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/machine/system_info`, {
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "error",
    });
    if (!res.ok) return [];
    return idsFrom(((await res.json()) as any)?.result?.system_info);
  } catch {
    return [];
  }
}

export function bambuIds(host: string, timeoutMs: number, port = 8883): Promise<string[]> {
  return new Promise((resolve) => {
    // The printer signs its own certificate, as for its normal connection. Only its name is read.
    const socket = tls.connect({ host, port, rejectUnauthorized: false });
    const done = (ids: string[]) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(ids);
    };
    const timer = setTimeout(() => done([]), timeoutMs);
    socket.on("error", () => done([]));
    socket.on("close", () => done([]));
    socket.on("secureConnect", () => {
      const name = socket.getPeerCertificate()?.subject?.CN;
      done(typeof name === "string" && name ? [bambuId(name)] : []);
    });
  });
}
export const bambuId = (serial: string) => `bambu:${serial.trim().toUpperCase()}`;

/** Runs `work` for each item, a number of them at a time */
export async function inBatches<T>(items: T[], atOnce: number, work: (item: T) => Promise<void>) {
  const left = [...items];
  const worker = async () => {
    for (let item = left.shift(); item !== undefined; item = left.shift()) await work(item);
  };
  await Promise.all(Array.from({ length: atOnce }, worker));
}
