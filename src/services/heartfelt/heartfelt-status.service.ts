import { randomUUID } from "node:crypto";
import { In, type Repository } from "typeorm";
import { TypeormService } from "@/services/typeorm/typeorm.service";
import type { ILoggerFactory } from "@/handlers/logger-factory";
import type { LoggerService } from "@/handlers/logger";
import { HeartfeltStatusEvent } from "@/entities/heartfelt.entity";
import {
  HeartfeltClient,
  HeartfeltHttpError,
  type HeartfeltStatusEventBody,
  type HeartfeltStatusResult,
  STATUS_BATCH_LIMIT,
} from "./heartfelt.client";

export type PrintEventStatus = "printing" | "printed" | "failed";

export interface NewStatusEvent {
  unitRef: string;
  orderId: string;
  status: PrintEventStatus;
  fileVersion: number | null;
  printer: string | null;
  fileName: string | null;
  /** When it happened on the farm */
  at: Date;
}

export type ProgressPrinterState = "printing" | "paused" | "error";

/** What a printer reports about a figurine print it is running, every tick */
export interface ProgressSample {
  unitRef: string;
  orderId: string;
  /** Percent printed (0-100), null when the printer does not say */
  progress: number | null;
  /** Seconds the printer expects the print still needs, null when it does not say */
  remainingSeconds?: number | null;
  printerState: ProgressPrinterState;
  stateMessage: string | null;
  fileVersion: number | null;
  printer: string | null;
  fileName: string | null;
  /** When the printer status was read */
  at: Date;
}

export interface ProgressEntry {
  current: ProgressSample;
  /** Newest expected finish (epoch ms) a printing sample gave; kept through a pause or error */
  lastEta?: number | null;
  lastSent: {
    progress: number | null;
    printerState: ProgressPrinterState;
    stateMessage: string | null;
    /** Expected finish (epoch ms) last sent, null when none was */
    eta: number | null;
    sampledAt: number;
    sentAt: number;
  } | null;
}

/** Send progress when it moved this much since the last one sent for the print... */
export const PROGRESS_STEP = 5;
/** ...or this long has passed since then... */
export const PROGRESS_HEARTBEAT_MS = 5 * 60_000;
/** ...but no more often than this, except for a change of printer state, which goes straight away */
export const PROGRESS_MIN_INTERVAL_MS = 60_000;
/** An expected finish that moved this much since the last one sent is due too (within the minimum interval) */
export const ETA_STEP_MS = 10 * 60_000;
/** Forget a print the printers have not reported for this long (printer offline, file removed) */
const PROGRESS_FORGET_MS = 60 * 60_000;
const STATE_MESSAGE_MAX = 200;

export interface StatusSyncSummary {
  enabled: boolean;
  pending: number;
  rejected: number;
  lastSentAt: Date | null;
  /** Why the last attempt failed (network, HTTP 401/5xx), while events are still waiting */
  lastError: string | null;
}

export interface UnitWebsiteStatus {
  status: string;
  state: string;
  at: string;
  /** The unit's stage on the website after the event, from its reply */
  stage: string | null;
  error: string | null;
  sentAt: Date | null;
  /** The website had already applied this event_id */
  duplicate: boolean;
  /** e.g. "older_than_last_event": accepted but not applied */
  ignored: string | null;
}

/**
 * The stages a status event may leave a unit at, earliest first. A print goes on to printing_base, or straight to qa
 * when the unit has no base step (the payload does not say which); a unit already at printing_base stays there.
 */
export const EXPECTED_STAGE_AFTER: Record<string, string[]> = {
  printing: ["printing", "printing_base"],
  printed: ["printing_base", "qa"],
};

export interface FlushResult {
  sent: number;
  rejected: number;
  failed: boolean;
  /** The website did not know a unit reference: pull orders again */
  unknownUnit: boolean;
  /** Accepted events whose returned stage is not what the event should have produced */
  stageMismatch: number;
  /** progress events the website accepted (applied or ignored as older) */
  progressSent: number;
}

const BACKOFF_START_MS = 30_000;
const BACKOFF_MAX_MS = 30 * 60_000;

/** ISO 8601 in the server's local time with its offset, e.g. 2026-12-06T14:05:00+02:00 */
export function isoWithOffset(date: Date): string {
  const pad = (n: number) => String(Math.trunc(Math.abs(n))).padStart(2, "0");
  const offset = -date.getTimezoneOffset();
  const sign = offset >= 0 ? "+" : "-";
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}` +
    `${sign}${pad(offset / 60)}:${pad(offset % 60)}`
  );
}

/**
 * Farm fork: tells the website when a unit starts printing, has printed or failed
 * (POST /api/print-farm/status). Events are stored first, then sent in batches of up to 100, one request at a
 * time. Network errors, 401 and 5xx are retried with backoff using the same event_id; an event the website
 * rejects (ok: false) is never retried. HEARTFELT_SEND_STATUS=false turns sending (and queueing) off.
 */
export class HeartfeltStatusService {
  private readonly logger: LoggerService;
  private readonly eventRepository: Repository<HeartfeltStatusEvent>;
  private flushing: Promise<FlushResult> | null = null;
  private lastSentAt: Date | null = null;
  private lastError: string | null = null;
  private lastSeq = 0;
  /** Newest progress per unit; kept in memory only, never queued or retried */
  private readonly progress = new Map<string, ProgressEntry>();
  /** The clock, replaceable in tests */
  now = () => Date.now();

  constructor(
    loggerFactory: ILoggerFactory,
    typeormService: TypeormService,
    private readonly heartfeltClient: HeartfeltClient,
  ) {
    this.logger = loggerFactory(HeartfeltStatusService.name);
    this.eventRepository = typeormService.getDataSource().getRepository(HeartfeltStatusEvent);
  }

  isEnabled() {
    return this.heartfeltClient.isConfigured() && process.env.HEARTFELT_SEND_STATUS?.trim().toLowerCase() !== "false";
  }

  async queue(event: NewStatusEvent): Promise<HeartfeltStatusEvent | null> {
    if (!this.isEnabled()) return null;
    const saved = await this.eventRepository.save(
      this.eventRepository.create({
        id: randomUUID(),
        unitRef: event.unitRef,
        orderId: event.orderId,
        status: event.status,
        fileVersion: event.fileVersion,
        printer: event.printer,
        fileName: event.fileName,
        seq: (this.lastSeq = Math.max(Date.now(), this.lastSeq + 1)),
        at: isoWithOffset(event.at),
        state: "pending",
        attempts: 0,
        nextAttemptAt: null,
      }),
    );
    this.logger.log(`Queued website status ${event.status} for ${event.unitRef}`);
    // printed and failed clear the website's progress; a new printing starts it again from its first sample
    if (event.status === "printing") {
      const entry = this.progress.get(event.unitRef);
      if (entry) entry.lastSent = null;
    } else {
      this.progress.delete(event.unitRef);
    }
    return saved;
  }

  /**
   * Notes the latest progress of a figurine print. It is sent by flush(), after the unit's queued events, when it
   * moved by PROGRESS_STEP points, PROGRESS_HEARTBEAT_MS passed or the printer state changed.
   */
  reportProgress(sample: ProgressSample) {
    if (!this.isEnabled()) return;
    const eta = etaMs(sample);
    const entry = this.progress.get(sample.unitRef);
    if (entry) {
      entry.current = sample;
      if (eta !== null) entry.lastEta = eta;
    } else this.progress.set(sample.unitRef, { current: sample, lastSent: null, lastEta: eta });
  }

  /** Sends due events, one batch request at a time, until none are due or a request fails. */
  flush(): Promise<FlushResult> {
    if (!this.flushing) this.flushing = this.doFlush().finally(() => (this.flushing = null));
    return this.flushing;
  }

  private async doFlush(): Promise<FlushResult> {
    const result: FlushResult = {
      sent: 0,
      rejected: 0,
      failed: false,
      unknownUnit: false,
      stageMismatch: 0,
      progressSent: 0,
    };
    if (!this.isEnabled()) return result;
    await this.flushQueued(result);
    // While the website cannot be reached, progress waits for the next tick with whatever is current then
    if (!result.failed) await this.flushProgress(result);
    return result;
  }

  private async flushQueued(result: FlushResult): Promise<FlushResult> {
    for (;;) {
      // Oldest first; while the oldest waits out its backoff, newer events wait behind it to keep the order
      const due = await this.eventRepository.find({
        where: { state: "pending" },
        order: { seq: "ASC" },
        take: STATUS_BATCH_LIMIT,
      });
      if (!due.length) return result;
      if (due[0].nextAttemptAt && new Date(due[0].nextAttemptAt).getTime() > Date.now()) return result;

      let replies: HeartfeltStatusResult[];
      try {
        replies = await this.heartfeltClient.sendStatus(due.map(toBody));
      } catch (e) {
        const message = (e as Error).message;
        // A whole-request 400 means this batch itself is malformed; resending it cannot help
        if (e instanceof HeartfeltHttpError && e.status === 400) {
          for (const ev of due) this.reject(ev, { event_id: ev.id, ok: false, error: "invalid_body", message });
          await this.eventRepository.save(due);
          result.rejected += due.length;
          this.logger.error(`Website rejected a status batch of ${due.length}: ${message}`);
          continue;
        }
        this.lastError = message;
        for (const ev of due) {
          ev.attempts += 1;
          ev.lastError = message;
          ev.nextAttemptAt = new Date(Date.now() + backoffMs(ev.attempts));
        }
        await this.eventRepository.save(due);
        this.logger.warn(`Sending ${due.length} status event(s) failed, will retry: ${message}`);
        result.failed = true;
        return result;
      }

      const byId = new Map(replies.filter((r) => r?.event_id).map((r) => [r.event_id!, r]));
      due.forEach((ev, i) => {
        const reply = byId.get(ev.id) ?? (replies[i]?.event_id === null ? replies[i] : undefined);
        if (!reply) {
          // No result for it; send it again later (the website de-duplicates by event_id)
          ev.attempts += 1;
          ev.lastError = "No result for this event in the reply";
          ev.nextAttemptAt = new Date(Date.now() + backoffMs(ev.attempts));
          return;
        }
        if (reply.ok) {
          ev.state = "sent";
          ev.result = reply as any;
          ev.lastError = null;
          ev.sentAt = new Date();
          result.sent++;
          const expected = EXPECTED_STAGE_AFTER[ev.status];
          if (reply.ignored || reply.duplicate) {
            this.logger.log(
              `Website accepted ${ev.status} for ${ev.unitRef} without applying it (${reply.ignored ?? "duplicate"})`,
            );
          } else if (expected && reply.stage && !expected.includes(reply.stage)) {
            result.stageMismatch++;
            this.logger.warn(
              `Website kept ${ev.unitRef} at ${reply.stage} after the ${ev.status} event (expected ${expected.join(" or ")})`,
            );
          }
        } else {
          this.reject(ev, reply);
          result.rejected++;
          if (reply.error === "unknown_unit") result.unknownUnit = true;
          this.logger.warn(
            `Website rejected ${ev.status} for ${ev.unitRef}: ${reply.error}${reply.message ? ` (${reply.message})` : ""}`,
          );
        }
      });
      await this.eventRepository.save(due);
      this.lastSentAt = new Date();
      this.lastError = null;
    }
  }

  /** Sends the progress that is due, after the queued events. A failed request is not retried. */
  private async flushProgress(result: FlushResult) {
    if (!this.progress.size) return;
    const now = this.now();
    // A unit whose printing event still waits out a retry gets no progress yet: the website shows it only once printing
    const waiting = new Set(
      (await this.eventRepository.find({ where: { state: "pending" }, select: { unitRef: true } })).map(
        (e) => e.unitRef,
      ),
    );
    const due: ProgressEntry[] = [];
    for (const [ref, entry] of this.progress) {
      if (now - entry.current.at.getTime() > PROGRESS_FORGET_MS) {
        this.progress.delete(ref);
        continue;
      }
      if (!waiting.has(ref) && progressDue(entry, now)) due.push(entry);
    }

    for (let i = 0; i < due.length; i += STATUS_BATCH_LIMIT) {
      const batch = due.slice(i, i + STATUS_BATCH_LIMIT);
      const bodies = batch.map((e) => progressBody(e));
      let replies: HeartfeltStatusResult[];
      try {
        replies = await this.heartfeltClient.sendStatus(bodies);
      } catch (e) {
        const message = (e as Error).message;
        if (e instanceof HeartfeltHttpError && e.status === 400) {
          // Resending the same values cannot help; wait for the next change or heartbeat
          batch.forEach((entry) => markSent(entry, now));
          this.logger.error(`Website rejected a progress batch of ${batch.length}: ${message}`);
          continue;
        }
        this.logger.warn(
          `Sending ${batch.length} progress event(s) failed; the next tick sends the current value: ${message}`,
        );
        return;
      }
      const byId = new Map(replies.filter((r) => r?.event_id).map((r) => [r.event_id!, r]));
      batch.forEach((entry, j) => {
        const reply = byId.get(bodies[j].event_id) ?? replies[j];
        if (!reply) return; // no answer: the next tick tries again with the current value
        markSent(entry, now);
        if (reply.ok) {
          result.progressSent++;
        } else {
          if (reply.error === "unknown_unit") result.unknownUnit = true;
          this.logger.warn(
            `Website rejected progress for ${entry.current.unitRef}: ${reply.error}${reply.message ? ` (${reply.message})` : ""}`,
          );
        }
      });
      this.lastSentAt = new Date();
    }
  }

  private reject(ev: HeartfeltStatusEvent, reply: HeartfeltStatusResult) {
    ev.state = "rejected";
    ev.result = reply as any;
    ev.lastError = `${reply.error ?? "rejected"}${reply.message ? `: ${reply.message}` : ""}`;
    ev.sentAt = new Date();
  }

  async summary(): Promise<StatusSyncSummary> {
    return {
      enabled: this.isEnabled(),
      pending: await this.eventRepository.count({ where: { state: "pending" } }),
      rejected: await this.eventRepository.count({ where: { state: "rejected" } }),
      lastSentAt: this.lastSentAt,
      lastError: this.lastError,
    };
  }

  /** The queue, when its oldest event was tried and the website did not take it; null while updates get through */
  async stuck(): Promise<{ waiting: number; since: number; error: string | null } | null> {
    if (!this.isEnabled()) return null;
    const [[oldest], waiting] = await this.eventRepository.findAndCount({
      where: { state: "pending" },
      order: { seq: "ASC" },
      take: 1,
    });
    return oldest?.attempts ? { waiting, since: oldest.seq, error: oldest.lastError } : null;
  }

  /** The newest event per unit, for the orders page */
  async latestByUnit(refs: string[]): Promise<Map<string, UnitWebsiteStatus>> {
    const map = new Map<string, UnitWebsiteStatus>();
    if (!refs.length) return map;
    const events = await this.eventRepository.find({
      where: { unitRef: In(refs) },
      order: { seq: "DESC" },
    });
    for (const ev of events) {
      if (map.has(ev.unitRef)) continue;
      map.set(ev.unitRef, {
        status: ev.status,
        state: ev.state,
        at: ev.at,
        stage: (ev.result as any)?.stage ?? null,
        error: ev.state === "sent" ? null : ev.lastError,
        sentAt: ev.sentAt ?? null,
        duplicate: (ev.result as any)?.duplicate === true,
        ignored: typeof (ev.result as any)?.ignored === "string" ? (ev.result as any).ignored : null,
      });
    }
    return map;
  }

  async listEvents(limit = 50): Promise<HeartfeltStatusEvent[]> {
    return this.eventRepository.find({ order: { seq: "DESC" }, take: Math.min(Math.max(limit, 1), 500) });
  }
}

/** Due on the first sample of a print, a change of printer state, a 5-point move, a 10-minute ETA move or the 5-minute heartbeat */
export function progressDue(entry: ProgressEntry, now: number): boolean {
  const { current: c, lastSent: s } = entry;
  if (!s) return true;
  if (c.at.getTime() <= s.sampledAt) return false; // nothing newer from the printer
  if (c.printerState !== s.printerState || stateMessage(c) !== s.stateMessage) return true;
  if (now - s.sentAt < PROGRESS_MIN_INTERVAL_MS) return false;
  const p = roundProgress(c.progress);
  if (p !== null && (s.progress === null || Math.abs(p - s.progress) >= PROGRESS_STEP)) return true;
  const eta = etaMs(c);
  if (eta !== null && (s.eta === null || Math.abs(eta - s.eta) >= ETA_STEP_MS)) return true;
  return now - s.sentAt >= PROGRESS_HEARTBEAT_MS;
}

function markSent(entry: ProgressEntry, now: number) {
  const c = entry.current;
  entry.lastSent = {
    progress: roundProgress(c.progress) ?? entry.lastSent?.progress ?? null,
    printerState: c.printerState,
    stateMessage: stateMessage(c),
    eta: entry.lastEta ?? null,
    sampledAt: c.at.getTime(),
    sentAt: now,
  };
}

function roundProgress(progress: number | null): number | null {
  return typeof progress === "number" && Number.isFinite(progress)
    ? Math.min(100, Math.max(0, Math.round(progress)))
    : null;
}

/** Expected finish (epoch ms) from this sample: only while printing, since a paused printer's time left stands still */
function etaMs(c: ProgressSample): number | null {
  const left = c.remainingSeconds;
  if (c.printerState !== "printing" || typeof left !== "number" || !Number.isFinite(left) || left < 0) return null;
  // Whole minutes are plenty, and keep the value steady between reads
  return Math.round((c.at.getTime() + left * 1000) / 60_000) * 60_000;
}

/** The message only belongs with a pause or an error; printing clears it on the website */
function stateMessage(c: ProgressSample): string | null {
  const text = c.printerState === "printing" ? "" : (c.stateMessage ?? "").trim();
  return text ? text.slice(0, STATE_MESSAGE_MAX) : null;
}

/**
 * A progress event: fresh event_id each time; without progress the website keeps the last percent. The ETA is the
 * newest known one, so a paused or errored print keeps showing the finish it last expected.
 */
function progressBody(entry: ProgressEntry): HeartfeltStatusEventBody {
  const c = entry.current;
  const progress = roundProgress(c.progress);
  const message = stateMessage(c);
  const eta = entry.lastEta ?? null;
  return {
    event_id: randomUUID(),
    unit_ref: c.unitRef,
    order_id: c.orderId,
    status: "progress",
    ...(progress !== null ? { progress } : {}),
    printer_state: c.printerState,
    ...(message ? { state_message: message } : {}),
    ...(eta !== null ? { eta: isoWithOffset(new Date(eta)) } : {}),
    file_version: c.fileVersion,
    printer: c.printer,
    file_name: c.fileName,
    at: isoWithOffset(c.at),
  };
}

function backoffMs(attempts: number) {
  return Math.min(BACKOFF_START_MS * 2 ** Math.max(attempts - 1, 0), BACKOFF_MAX_MS);
}

function toBody(ev: HeartfeltStatusEvent): HeartfeltStatusEventBody {
  return {
    event_id: ev.id,
    unit_ref: ev.unitRef,
    order_id: ev.orderId,
    status: ev.status as HeartfeltStatusEventBody["status"],
    file_version: ev.fileVersion,
    printer: ev.printer,
    file_name: ev.fileName,
    at: ev.at,
  };
}
