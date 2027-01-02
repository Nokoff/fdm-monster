import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { unlink } from "node:fs/promises";
import { once } from "node:events";
import { readWebsiteChecklist, type WebsiteChecklist } from "@/services/heartfelt/print-checklist";

export interface HeartfeltConfig {
  baseUrl: string;
  apiKey: string;
}

export interface HeartfeltOrdersReply {
  orders: Record<string, any>[];
  at: string;
}

export interface HeartfeltPaletteEntry {
  name: string;
  hex: string;
  material: string;
  brand?: string | null;
}

/** One event for POST /api/print-farm/status */
export interface HeartfeltStatusEventBody {
  event_id: string;
  unit_ref: string;
  order_id: string;
  status: "printing" | "printed" | "failed" | "progress";
  /** Percent printed, 0-100; only on printing and progress */
  progress?: number;
  /** printing (the default), paused or error; only on printing and progress */
  printer_state?: "printing" | "paused" | "error";
  /** Why it is paused or in error, up to 200 characters */
  state_message?: string;
  /** When the printer expects to finish, ISO 8601 with offset; only on progress while printing */
  eta?: string;
  file_version: number | null;
  printer: string | null;
  file_name: string | null;
  at: string;
}

/** The website's result for one event, in the order sent */
export interface HeartfeltStatusResult {
  event_id: string | null;
  ok: boolean;
  stage?: string;
  duplicate?: boolean;
  ignored?: string;
  error?: string;
  message?: string;
}

/** The website takes at most 100 events per request */
export const STATUS_BATCH_LIMIT = 100;

export class HeartfeltHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** The website sends at most 16 MiB per reply and needs Range requests above 32 MiB. */
export const RANGE_THRESHOLD = 32 * 1024 * 1024;
export const RANGE_CHUNK = 16 * 1024 * 1024;

/**
 * Farm fork: HTTP client for the Heartfelt Creations Phase 1 pull API.
 * Configured through HEARTFELT_BASE_URL and HEARTFELT_API_KEY so the key never sits in the database.
 */
export class HeartfeltClient {
  requestTimeoutMs = 30_000;
  downloadTimeoutMs = 10 * 60_000;
  rangeThreshold = RANGE_THRESHOLD;
  rangeChunk = RANGE_CHUNK;

  config(): HeartfeltConfig | null {
    const baseUrl = process.env.HEARTFELT_BASE_URL?.trim().replace(/\/+$/, "");
    const apiKey = process.env.HEARTFELT_API_KEY?.trim();
    return baseUrl && apiKey ? { baseUrl, apiKey } : null;
  }

  isConfigured() {
    return this.config() !== null;
  }

  baseUrl(): string | null {
    return process.env.HEARTFELT_BASE_URL?.trim().replace(/\/+$/, "") || null;
  }

  async listOrders(
    status: "paid" | "cancelled" | "completed",
    updatedSince?: string | null,
  ): Promise<HeartfeltOrdersReply> {
    const query = new URLSearchParams({ status });
    if (updatedSince) query.set("updated_since", updatedSince);
    const body = await this.getJson(`/api/print-farm/orders?${query}`);
    if (!Array.isArray(body?.orders) || typeof body?.at !== "string") {
      throw new Error("Unexpected /orders reply: expected { orders: [...], at }");
    }
    return body as HeartfeltOrdersReply;
  }

  async palette(): Promise<HeartfeltPaletteEntry[]> {
    const body = await this.getJson(`/api/print-farm/palette`);
    const list = Array.isArray(body) ? body : Array.isArray(body?.palette) ? body.palette : null;
    if (!list) throw new Error("Unexpected /palette reply");
    return list.filter((p: any) => p && typeof p.name === "string" && typeof p.hex === "string");
  }

  /** The website's pre-print checklist; null when it does not have this address yet */
  async checklist(): Promise<WebsiteChecklist | null> {
    try {
      return readWebsiteChecklist(await this.getJson("/api/print-farm/checklist"));
    } catch (e) {
      if (e instanceof HeartfeltHttpError && e.status === 404) return null;
      throw e;
    }
  }

  async unitPreview(ref: string): Promise<{ contentType: string; body: Buffer } | null> {
    const cfg = this.config();
    if (!cfg) return null;
    const res = await fetch(`${cfg.baseUrl}/api/print-farm/previews/${encodeURIComponent(ref)}`, {
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        Accept: "image/jpeg, image/png, image/webp",
        "X-Farm-API-Version": "1",
      },
      redirect: "error",
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    });
    const contentType = res.headers.get("content-type") ?? "";
    if (!res.ok || !["image/jpeg", "image/png", "image/webp"].includes(contentType)) {
      await res.body?.cancel();
      return null;
    }
    const body = Buffer.from(await res.arrayBuffer());
    return body.length ? { contentType, body } : null;
  }

  async publishTimelapse(ref: string, finishedAt: Date, video: { body: ReadableStream<Uint8Array>; size: number }) {
    try {
      const target = await this.request(`/api/print-farm/timelapses/${encodeURIComponent(ref)}`, {
        method: "POST",
        body: JSON.stringify({ finished_at: finishedAt.toISOString(), size: video.size }),
      });
      if (target?.exists === true) return;
      const url = new URL(target?.upload_url);
      if (url.protocol !== "https:" || url.hostname !== "storage.googleapis.com") {
        throw new Error("Unexpected timelapse storage URL");
      }
      const options: RequestInit & { duplex: "half" } = {
        method: "PUT",
        headers: {
          "Content-Type": "video/mp4",
          "Content-Length": String(video.size),
          "x-goog-if-generation-match": "0",
        },
        body: video.body,
        duplex: "half",
        redirect: "error",
        signal: AbortSignal.timeout(170_000),
      };
      const response = await fetch(url, options);
      await response.body?.cancel();
      if (!response.ok) throw new HeartfeltHttpError("Timelapse upload failed", response.status);
    } finally {
      if (!video.body.locked) await video.body.cancel().catch(() => undefined);
    }
  }

  /** Sends print status events. Throws HeartfeltHttpError for a non-2xx reply (the whole batch failed). */
  async sendStatus(events: HeartfeltStatusEventBody[]): Promise<HeartfeltStatusResult[]> {
    const body = await this.request(`/api/print-farm/status`, { method: "POST", body: JSON.stringify({ events }) });
    if (!Array.isArray(body?.results)) throw new Error("Unexpected /status reply: expected { results: [...] }");
    return body.results as HeartfeltStatusResult[];
  }

  /**
   * Downloads a signed print file to `targetPath`, using Range requests for big files, and checks the
   * SHA-256 of the joined file. Returns the number of bytes written.
   */
  async download(url: string, targetPath: string, expected: { size?: number | null; sha256?: string | null }) {
    const hash = createHash("sha256");
    const out = createWriteStream(targetPath);
    let written = 0;
    const write = async (chunk: Buffer) => {
      hash.update(chunk);
      written += chunk.length;
      if (!out.write(chunk)) await once(out, "drain");
    };

    try {
      const size = expected.size ?? null;
      if (size !== null && size > this.rangeThreshold) {
        for (let start = 0; start < size; start += this.rangeChunk) {
          const end = Math.min(size, start + this.rangeChunk) - 1;
          const res = await this.fetchFile(url, { Range: `bytes=${start}-${end}` });
          if (res.status !== 206 && !(res.status === 200 && start === 0 && end === size - 1)) {
            throw new HeartfeltHttpError(`Range ${start}-${end} returned HTTP ${res.status}`, res.status);
          }
          const part = Buffer.from(await res.arrayBuffer());
          if (part.length !== end - start + 1) {
            throw new Error(`Range ${start}-${end} returned ${part.length} bytes`);
          }
          await write(part);
        }
      } else {
        const res = await this.fetchFile(url);
        if (res.status !== 200) throw new HeartfeltHttpError(`Download returned HTTP ${res.status}`, res.status);
        await write(Buffer.from(await res.arrayBuffer()));
      }
      out.end();
      await once(out, "finish");

      if (size !== null && written !== size) throw new Error(`Downloaded ${written} bytes, expected ${size}`);
      const digest = hash.digest("hex");
      if (expected.sha256 && digest !== expected.sha256.toLowerCase()) {
        throw new Error(`SHA-256 mismatch: got ${digest}, expected ${expected.sha256}`);
      }
      return { bytes: written, sha256: digest };
    } catch (e) {
      out.destroy();
      await unlink(targetPath).catch(() => undefined);
      throw e;
    }
  }

  private async fetchFile(url: string, headers: Record<string, string> = {}) {
    // Signed links carry their own authorisation; only resolve relative links against the website
    const absolute = /^https?:\/\//i.test(url) ? url : `${this.baseUrl() ?? ""}${url}`;
    return fetch(absolute, { headers, signal: AbortSignal.timeout(this.downloadTimeoutMs) });
  }

  private getJson(path: string): Promise<any> {
    return this.request(path);
  }

  private async request(path: string, init: { method?: string; body?: string } = {}): Promise<any> {
    const cfg = this.config();
    if (!cfg) throw new Error("Heartfelt integration is not configured (HEARTFELT_BASE_URL / HEARTFELT_API_KEY)");
    const res = await fetch(`${cfg.baseUrl}${path}`, {
      method: init.method ?? "GET",
      body: init.body,
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        Accept: "application/json",
        "X-Farm-API-Version": "1",
        ...(init.body ? { "Content-Type": "application/json" } : {}),
      },
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    });
    if (!res.ok) {
      let detail = "";
      try {
        const body: any = await res.json();
        detail = body?.error ? ` ${body.error}${body.message ? `: ${body.message}` : ""}` : "";
      } catch {}
      throw new HeartfeltHttpError(`${path.split("?")[0]} returned HTTP ${res.status}${detail}`, res.status);
    }
    return res.json();
  }
}
