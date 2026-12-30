import { MoreThanOrEqual, type Repository } from "typeorm";
import { FarmCall } from "@/entities/farm-call.entity";
import type { NotificationChannel } from "@/entities/notification-channel.entity";
import type { ILoggerFactory } from "@/handlers/logger-factory";
import type { LoggerService } from "@/handlers/logger";
import { FarmSummaryService } from "@/services/farm/farm-summary.service";
import { isAttended } from "@/services/heartfelt/order-forecast";
import { OrderForecastService } from "@/services/heartfelt/order-forecast.service";
import { TypeormService } from "@/services/typeorm/typeorm.service";
import { DEFAULT_CALLS_PER_DAY } from "./notification.constants";
import { ensureOk, NotificationDeliveryError, type NotificationMessage } from "./notification-senders";

/** No call was made, on purpose: outside working hours, just called, or enough calls today */
export class CallSkippedError extends Error {}

const TEST_EVENT = "test";

/** What the agent reads out: no emoji, and no file name, which can carry a customer's name */
export function spokenText(message: Pick<NotificationMessage, "title" | "body" | "fileName">) {
  const plain = (s: string) => s.replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}]/gu, "").trim();
  const file = message.fileName?.split("/").pop();
  const lines = message.body.split("\n").filter((l) => l !== file && l !== "unknown file");
  return { title: plain(message.title), body: plain(lines.join("\n")) };
}

/**
 * Farm fork: has an ElevenLabs agent call the owner on WhatsApp. The call carries the alert and how the farm stands, so
 * the agent needs no access to the farm. ElevenLabs first asks for permission to call when WhatsApp has none yet.
 */
export class WhatsappCallService {
  private readonly logger: LoggerService;
  private readonly repository: Repository<FarmCall>;
  /** One thing going wrong often sets off several alerts: they share a call. Also the wait after a failed attempt. */
  gapMs = 10 * 60_000;
  requestTimeoutMs = 15_000;
  /** The clock, replaceable in tests */
  now = () => Date.now();
  /** Calls go one at a time, so two alerts in the same second cannot both ring */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    loggerFactory: ILoggerFactory,
    typeormService: TypeormService,
    private readonly orderForecastService: OrderForecastService,
    private readonly farmSummaryService: FarmSummaryService,
  ) {
    this.logger = loggerFactory(WhatsappCallService.name);
    this.repository = typeormService.getDataSource().getRepository(FarmCall);
  }

  /** Throws CallSkippedError when it is not the time to call, NotificationDeliveryError when calling failed */
  call(channel: NotificationChannel, message: NotificationMessage): Promise<void> {
    const turn = this.queue.then(() => this.callNow(channel, message));
    this.queue = turn.catch(() => {});
    return turn;
  }

  private async callNow(channel: NotificationChannel, message: NotificationMessage) {
    const now = this.now();
    // Someone pressed Test: they want the phone to ring now
    if (message.event !== TEST_EVENT) await this.checkAllowed(channel, now);

    const spoken = spokenText(message);
    const variables = {
      alert_title: spoken.title,
      alert_details: spoken.body || "No further details.",
      farm_summary: await this.summary(now),
      local_time: new Date(now).toLocaleString("en-ZA", { weekday: "long", hour: "2-digit", minute: "2-digit" }),
    };

    const { id } = await this.repository.save(
      this.repository.create({
        channelId: channel.id,
        event: message.event,
        title: spoken.title,
        at: new Date(now),
        accepted: null,
      }),
    );
    try {
      const conversationId = await this.request(channel.config, variables);
      await this.repository.update(id, { accepted: true, conversationId });
      this.logger.log(`Asked for a WhatsApp call about ${message.event}`);
    } catch (e) {
      const refused = e instanceof NotificationDeliveryError;
      await this.repository.update(id, { ...(refused ? { accepted: false } : {}), error: (e as Error).message });
      throw e;
    }
  }

  private async checkAllowed(channel: NotificationChannel, now: number) {
    if (!isAttended(now, await this.orderForecastService.attendedHours())) {
      throw new CallSkippedError("No calls outside working hours");
    }
    const midnight = new Date(now).setHours(0, 0, 0, 0);
    const from = new Date(Math.min(midnight, now - this.gapMs));
    const calls = (await this.repository.findBy({ channelId: channel.id, at: MoreThanOrEqual(from) })).filter(
      (c) => c.event !== TEST_EVENT,
    );
    if (calls.some((c) => now - c.at.getTime() < this.gapMs)) {
      throw new CallSkippedError(`Already called in the last ${Math.round(this.gapMs / 60_000)} minutes`);
    }
    const limit = Number(channel.config.maxCallsPerDay) || DEFAULT_CALLS_PER_DAY;
    const today = calls.filter((c) => c.at.getTime() >= midnight && c.accepted !== false).length;
    if (today >= limit) throw new CallSkippedError(`The limit of ${limit} a day is reached`);
  }

  /** The call is worth making without it */
  private async summary(now: number) {
    try {
      const summary = await this.farmSummaryService.message("now", now, now);
      if (!summary) return "Nothing is printing, waiting or needing anyone.";
      const { title, body } = spokenText(summary);
      return `${title}\n${body}`.trim();
    } catch (e) {
      this.logger.warn(`No farm summary for the call: ${(e as Error).message}`);
      return "The farm summary is not available right now.";
    }
  }

  private async request(config: Record<string, string>, variables: Record<string, string>): Promise<string | null> {
    const base = (config.apiBase || "https://api.elevenlabs.io").replace(/\/+$/, "");
    const res = await fetch(`${base}/v1/convai/whatsapp/outbound-call`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "xi-api-key": config.apiKey },
      body: JSON.stringify({
        whatsapp_phone_number_id: config.phoneNumberId,
        whatsapp_user_id: config.userNumber,
        whatsapp_call_permission_request_template_name: config.templateName,
        whatsapp_call_permission_request_template_language_code: config.templateLanguage,
        agent_id: config.agentId,
        conversation_initiation_client_data: { dynamic_variables: variables },
      }),
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    });
    await ensureOk(res, "ElevenLabs");
    const answer = (await res.json()) as { success?: boolean; message?: string; conversation_id?: string | null };
    if (!answer.success)
      throw new NotificationDeliveryError(`ElevenLabs did not call: ${answer.message || "no reason"}`);
    return answer.conversation_id ?? null;
  }
}
