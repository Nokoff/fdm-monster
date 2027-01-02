import { z } from "zod";

export const NotificationEvent = {
  PrintStarted: "print.started",
  FirstLayers: "print.first_layers",
  PrintCompleted: "print.completed",
  PrintFailed: "print.failed",
  PrintCancelled: "print.cancelled",
  PrintPaused: "print.paused",
  PrinterOffline: "printer.offline",
  OrdersAtRisk: "orders.at_risk",
  FilesDue: "orders.file_due",
  Reprint: "orders.reprint",
  FileCheck: "orders.file_check",
  NewOrder: "orders.new",
  Reminder: "farm.reminder",
  LowUse: "farm.low_use",
  SilentFailure: "farm.silent_failure",
  MorningSummary: "farm.morning",
  EveningSummary: "farm.evening",
  WeeklyReport: "farm.weekly",
  BestRound: "farm.round",
} as const;

/** Events about the farm's work rather than one printer: sent with `announce`, not `dispatch` */
export type FarmEventKey = (typeof NotificationEvent)[
  | "OrdersAtRisk"
  | "LowUse"
  | "SilentFailure"
  | "MorningSummary"
  | "EveningSummary"
  | "FilesDue"
  | "Reprint"
  | "FileCheck"
  | "NewOrder"
  | "Reminder"
  | "WeeklyReport"
  | "BestRound"];
export type NotificationEventKey = (typeof NotificationEvent)[keyof typeof NotificationEvent];
export const notificationEventKeys = Object.values(NotificationEvent) as [
  NotificationEventKey,
  ...NotificationEventKey[],
];

export type PrinterEventKey = Exclude<NotificationEventKey, FarmEventKey>;

export const defaultNotificationEvents: NotificationEventKey[] = [
  NotificationEvent.FirstLayers,
  NotificationEvent.PrintCompleted,
  NotificationEvent.PrintFailed,
  NotificationEvent.PrintCancelled,
  NotificationEvent.PrintPaused,
  NotificationEvent.PrinterOffline,
  NotificationEvent.OrdersAtRisk,
  NotificationEvent.FilesDue,
  NotificationEvent.Reprint,
  NotificationEvent.FileCheck,
  NotificationEvent.NewOrder,
  NotificationEvent.Reminder,
  NotificationEvent.LowUse,
  NotificationEvent.SilentFailure,
  NotificationEvent.MorningSummary,
  NotificationEvent.EveningSummary,
  NotificationEvent.WeeklyReport,
  NotificationEvent.BestRound,
];

/** A phone call interrupts: only what stops production or puts an order at risk, unless more is picked */
export const defaultCallEvents: NotificationEventKey[] = [
  NotificationEvent.PrintPaused,
  NotificationEvent.PrinterOffline,
  NotificationEvent.OrdersAtRisk,
];
export const DEFAULT_CALLS_PER_DAY = 3;

export const NotificationChannelType = {
  Telegram: "telegram",
  Ntfy: "ntfy",
  Webhook: "webhook",
  Whatsapp: "whatsapp",
} as const;

/** Config keys that are secrets: masked when sent to clients, preserved when a masked value comes back. */
export const secretConfigKeys: Record<string, string[]> = {
  telegram: ["botToken"],
  ntfy: ["accessToken"],
  webhook: ["secret"],
  whatsapp: ["apiKey"],
};

export const MASK_PREFIX = "••••";

const httpUrl = z
  .string()
  .trim()
  .url()
  .refine((v) => /^https?:\/\//i.test(v), "must be an http(s) URL");

/** This app's address as the phone reaches it: messages then get a button that opens it */
const appUrl = httpUrl.optional();

const telegramConfig = z.object({
  appUrl,
  // A masked value ("••••abcd") is accepted on update and means "keep the stored token"
  botToken: z.string().trim().min(1, "botToken is required"),
  chatId: z.string().trim().min(1, "chatId is required"),
  apiBase: httpUrl.optional(),
});

const ntfyConfig = z.object({
  appUrl,
  serverUrl: httpUrl.default("https://ntfy.sh"),
  topic: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9_-]{1,64}$/, "topic may only contain letters, digits, - and _"),
  accessToken: z.string().trim().optional(),
});

const webhookConfig = z.object({
  appUrl,
  url: httpUrl,
  secret: z.string().trim().optional(),
});

/** A WhatsApp call by an ElevenLabs agent */
const whatsappConfig = z.object({
  apiKey: z.string().trim().min(1, "apiKey is required"),
  agentId: z.string().trim().min(1, "agentId is required"),
  /** The id WhatsApp gives the calling number, not the number itself */
  phoneNumberId: z.string().trim().regex(/^\d+$/, "phoneNumberId is the number's id, digits only"),
  /** Who to call. WhatsApp wants the number with country code, digits only */
  userNumber: z
    .string()
    .transform((v) => v.replace(/[\s()+-]/g, ""))
    .refine((v) => /^[1-9]\d{7,14}$/.test(v), "userNumber needs its country code, e.g. +27 82 000 0000"),
  /** The approved WhatsApp template that asks for permission to call */
  templateName: z.string().trim().min(1, "templateName is required"),
  templateLanguage: z.string().trim().min(2).default("en"),
  maxCallsPerDay: z.coerce.number().int().min(1).max(20).default(DEFAULT_CALLS_PER_DAY),
  apiBase: httpUrl.optional(),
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
  z.object({
    ...base,
    type: z.literal("whatsapp"),
    events: z.array(z.enum(notificationEventKeys)).default(defaultCallEvents),
    config: whatsappConfig,
  }),
]);

export type NotificationChannelInput = z.infer<typeof notificationChannelSchema>;

export const notificationIdParamSchema = z.object({ id: z.coerce.number().int().positive() });
