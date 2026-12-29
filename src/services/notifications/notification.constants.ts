import { z } from "zod";

export const NotificationEvent = {
  PrintStarted: "print.started",
  PrintCompleted: "print.completed",
  PrintFailed: "print.failed",
  PrintCancelled: "print.cancelled",
  PrintPaused: "print.paused",
  PrinterOffline: "printer.offline",
} as const;

export type NotificationEventKey = (typeof NotificationEvent)[keyof typeof NotificationEvent];
export const notificationEventKeys = Object.values(NotificationEvent) as [
  NotificationEventKey,
  ...NotificationEventKey[],
];

export const defaultNotificationEvents: NotificationEventKey[] = [
  NotificationEvent.PrintCompleted,
  NotificationEvent.PrintFailed,
  NotificationEvent.PrintCancelled,
  NotificationEvent.PrintPaused,
  NotificationEvent.PrinterOffline,
];

export const NotificationChannelType = {
  Telegram: "telegram",
  Ntfy: "ntfy",
  Webhook: "webhook",
} as const;

/** Config keys that are secrets: masked when sent to clients, preserved when a masked value comes back. */
export const secretConfigKeys: Record<string, string[]> = {
  telegram: ["botToken"],
  ntfy: ["accessToken"],
  webhook: ["secret"],
};

export const MASK_PREFIX = "••••";

const httpUrl = z
  .string()
  .trim()
  .url()
  .refine((v) => /^https?:\/\//i.test(v), "must be an http(s) URL");

const telegramConfig = z.object({
  // A masked value ("••••abcd") is accepted on update and means "keep the stored token"
  botToken: z.string().trim().min(1, "botToken is required"),
  chatId: z.string().trim().min(1, "chatId is required"),
  apiBase: httpUrl.optional(),
});

const ntfyConfig = z.object({
  serverUrl: httpUrl.default("https://ntfy.sh"),
  topic: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9_-]{1,64}$/, "topic may only contain letters, digits, - and _"),
  accessToken: z.string().trim().optional(),
});

const webhookConfig = z.object({
  url: httpUrl,
  secret: z.string().trim().optional(),
});

const base = {
  name: z.string().trim().min(1).max(80),
  enabled: z.boolean().default(true),
  events: z.array(z.enum(notificationEventKeys)).default(defaultNotificationEvents),
  attachSnapshot: z.boolean().default(true),
};

export const notificationChannelSchema = z.discriminatedUnion("type", [
  z.object({ ...base, type: z.literal("telegram"), config: telegramConfig }),
  z.object({ ...base, type: z.literal("ntfy"), config: ntfyConfig }),
  z.object({ ...base, type: z.literal("webhook"), config: webhookConfig }),
]);

export type NotificationChannelInput = z.infer<typeof notificationChannelSchema>;

export const notificationIdParamSchema = z.object({ id: z.coerce.number().int().positive() });
