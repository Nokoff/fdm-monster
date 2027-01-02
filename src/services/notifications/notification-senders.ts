import { createHmac } from "node:crypto";

export interface NotificationMessage {
  event: string;
  title: string;
  body: string;
  /** ntfy tags / emoji shortcodes */
  tags?: string[];
  urgent?: boolean;
  /** Good news: no sound */
  quiet?: boolean;
  /** What can be done about it on the printer's page in the app */
  offer?: "resume" | "bed" | "check";
  /** A button that opens the app, for channels that know its address */
  link?: { label: string; url: string };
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
/** Telegram's limit for the text with a picture */
const MAX_CAPTION = 1024;

export class NotificationDeliveryError extends Error {}

export async function ensureOk(res: Response, what: string) {
  if (!res.ok) {
    const text = (await res.text().catch(() => "")).slice(0, 300);
    throw new NotificationDeliveryError(`${what} returned HTTP ${res.status}${text ? `: ${text}` : ""}`);
  }
}

/** Where a message's button goes: the printer's own page, or Live. Nothing happens until someone presses there. */
export function linkFor(appUrl: string | undefined, m: NotificationMessage): NotificationMessage["link"] {
  const base = appUrl?.replace(/\/+$/, "");
  if (!base) return undefined;
  if (!m.printerId) return { label: "Open Live", url: `${base}/live` };
  const label = { resume: "Resume", bed: "Bed is clear", check: "Check or stop", look: "Open printer" }[
    m.offer ?? "look"
  ];
  return { label, url: `${base}/live/printer/${m.printerId}` };
}

/** Telegram Bot API: sendPhoto with caption when a snapshot is available, otherwise sendMessage. */
export class TelegramSender implements NotificationSender {
  async send(config: Record<string, string>, message: NotificationMessage) {
    const base = (config.apiBase || "https://api.telegram.org").replace(/\/+$/, "");
    const url = (method: string) => `${base}/bot${config.botToken}/${method}`;
    const text = `${message.title}\n${message.body}`;
    const { link } = message;
    if (link) {
      const reply_markup = { inline_keyboard: [[{ text: link.label, url: link.url }]] };
      const res = await this.post(url, config.chatId, text, message, reply_markup);
      // Telegram refuses some addresses as a button (a name without a dot, for one): the message matters more
      if (res.status !== 400) return ensureOk(res, "Telegram");
    }
    const plain = link
      ? `${text.slice(0, (message.image ? MAX_CAPTION : 4096) - link.url.length - 1)}\n${link.url}`
      : text;
    await ensureOk(await this.post(url, config.chatId, plain, message), "Telegram");
  }

  private post(
    url: (method: string) => string,
    chatId: string,
    text: string,
    message: NotificationMessage,
    reply_markup?: object,
  ) {
    const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    if (message.image) {
      const form = new FormData();
      form.append("chat_id", chatId);
      form.append("caption", text.slice(0, MAX_CAPTION));
      if (message.quiet) form.append("disable_notification", "true");
      if (reply_markup) form.append("reply_markup", JSON.stringify(reply_markup));
      form.append("photo", new Blob([new Uint8Array(message.image)], { type: "image/jpeg" }), "snapshot.jpg");
      return fetch(url("sendPhoto"), { method: "POST", body: form, signal });
    }
    return fetch(url("sendMessage"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text: text.slice(0, 4096),
        disable_web_page_preview: true,
        ...(message.quiet ? { disable_notification: true } : {}),
        ...(reply_markup ? { reply_markup } : {}),
      }),
      signal,
    });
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
    const priority = message.urgent ? 4 : message.quiet ? 2 : 3;
    const { link } = message;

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
          ...(link ? { Click: link.url, Actions: `view, ${link.label}, "${link.url}"` } : {}),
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
        ...(link ? { click: link.url, actions: [{ action: "view", label: link.label, url: link.url }] } : {}),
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
      link: message.link ?? null,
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
