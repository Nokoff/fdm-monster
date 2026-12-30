import { createHmac } from "node:crypto";

export interface NotificationMessage {
  event: string;
  title: string;
  body: string;
  /** ntfy tags / emoji shortcodes */
  tags?: string[];
  urgent?: boolean;
  image?: Buffer;
  printerId?: number;
  printerName?: string;
  jobId?: number;
  fileName?: string;
}

export interface NotificationSender {
  send(config: Record<string, string>, message: NotificationMessage): Promise<void>;
}

const REQUEST_TIMEOUT_MS = 15000;

export class NotificationDeliveryError extends Error {}

export async function ensureOk(res: Response, what: string) {
  if (!res.ok) {
    const text = (await res.text().catch(() => "")).slice(0, 300);
    throw new NotificationDeliveryError(`${what} returned HTTP ${res.status}${text ? `: ${text}` : ""}`);
  }
}

/** Telegram Bot API: sendPhoto with caption when a snapshot is available, otherwise sendMessage. */
export class TelegramSender implements NotificationSender {
  async send(config: Record<string, string>, message: NotificationMessage) {
    const base = (config.apiBase || "https://api.telegram.org").replace(/\/+$/, "");
    const url = (method: string) => `${base}/bot${config.botToken}/${method}`;
    const text = `${message.title}\n${message.body}`;

    if (message.image) {
      const form = new FormData();
      form.append("chat_id", config.chatId);
      form.append("caption", text.slice(0, 1024));
      form.append("photo", new Blob([new Uint8Array(message.image)], { type: "image/jpeg" }), "snapshot.jpg");
      const res = await fetch(url("sendPhoto"), {
        method: "POST",
        body: form,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      await ensureOk(res, "Telegram sendPhoto");
      return;
    }

    const res = await fetch(url("sendMessage"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: config.chatId, text: text.slice(0, 4096), disable_web_page_preview: true }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    await ensureOk(res, "Telegram sendMessage");
  }
}

/** RFC 2047 encoding so non-ASCII titles survive HTTP headers (ntfy decodes these). */
export function encodeHeaderValue(value: string): string {
  // eslint-disable-next-line no-control-regex
  if (/^[\x20-\x7e]*$/.test(value)) return value;
  return `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`;
}

/** ntfy: JSON publish for text, PUT with the JPEG as body for snapshot attachments. */
export class NtfySender implements NotificationSender {
  async send(config: Record<string, string>, message: NotificationMessage) {
    const server = (config.serverUrl || "https://ntfy.sh").replace(/\/+$/, "");
    const auth: Record<string, string> = config.accessToken ? { Authorization: `Bearer ${config.accessToken}` } : {};
    const priority = message.urgent ? 4 : 3;

    if (message.image) {
      const res = await fetch(`${server}/${encodeURIComponent(config.topic)}`, {
        method: "PUT",
        headers: {
          ...auth,
          Filename: "snapshot.jpg",
          Title: encodeHeaderValue(message.title),
          Message: encodeHeaderValue(message.body.replace(/\n/g, "\\n")),
          Priority: String(priority),
          ...(message.tags?.length ? { Tags: message.tags.join(",") } : {}),
        },
        body: new Uint8Array(message.image),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      await ensureOk(res, "ntfy");
      return;
    }

    const res = await fetch(server, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({
        topic: config.topic,
        title: message.title,
        message: message.body,
        tags: message.tags ?? [],
        priority,
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    await ensureOk(res, "ntfy");
  }
}

/** Generic JSON webhook, optionally signed with HMAC-SHA256 in X-Farm-Signature. */
export class WebhookSender implements NotificationSender {
  async send(config: Record<string, string>, message: NotificationMessage) {
    const payload = JSON.stringify({
      event: message.event,
      title: message.title,
      message: message.body,
      printerId: message.printerId ?? null,
      printerName: message.printerName ?? null,
      jobId: message.jobId ?? null,
      fileName: message.fileName ?? null,
      snapshotJpegBase64: message.image ? message.image.toString("base64") : null,
      sentAt: new Date().toISOString(),
    });
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (config.secret) {
      headers["X-Farm-Signature"] = "sha256=" + createHmac("sha256", config.secret).update(payload).digest("hex");
    }
    const res = await fetch(config.url, {
      method: "POST",
      headers,
      body: payload,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    await ensureOk(res, "Webhook");
  }
}

export const defaultSenders: Record<string, NotificationSender> = {
  telegram: new TelegramSender(),
  ntfy: new NtfySender(),
  webhook: new WebhookSender(),
};
