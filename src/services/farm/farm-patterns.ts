/**
 * Farm fork: what keeps happening: the same fault on one printer, a printer or product that fails more than the rest,
 * a printer that keeps dropping off the network. Worked out from the print jobs and the alert history. Pure functions,
 * so they can be tested without printers. No customer names, engravings or file names in anything it says.
 */
import { createHash } from "node:crypto";
import type { FarmAlert } from "@/entities/farm-alert.entity";
import type { PrintJob } from "@/entities/print-job.entity";
import { withoutFile } from "@/services/farm-ai/farm-facts";
import type { HeartfeltOrderDto } from "@/services/heartfelt/heartfelt-sync.service";
import { figurineName, parseFileName, sameOrderNumber } from "@/services/heartfelt/unit-reference.util";
import { clock } from "./farm-alerts";
import { isStalledId } from "./silent-failures";
import type { SinceRepair } from "./farm-repairs";

const MINUTE = 60_000;
const DAY = 24 * 3600_000;

/** The days looked at, and as many before them to compare with */
export const PATTERN_DAYS = 14;
/** What has not happened for this long is over: it drops out */
export const QUIET_DAYS = 5;
/** Fewer times than this is chance */
const MIN_TIMES = 3;
/** The same fault all on one day is one bad day (one bad spool), not something that keeps happening */
const MIN_DAYS = 2;
/** Prints a printer needs before its failure rate says something, and the others together to compare with */
const MIN_PRINTS = 8;
const MIN_OTHER_PRINTS = 10;
/** Failing this many times as often as the other prints... */
const MIN_RATIO = 2;
/** ...and with at most this chance of so many failures at the others' rate, so bad luck is not reported */
const MAX_CHANCE = 0.05;
/** Worse or better means by this factor, and for a count also by 2 */
const TREND_RATIO = 1.5;
/** Prints needed in the days before to compare a failure rate with */
const MIN_PRINTS_BEFORE = 5;
/** Things this close together are one event: an alert and the failed print it is about, or printers that share a cause */
const SAME_EVENT_MS = 2 * MINUTE;
/** A printer away for longer, and not during a print, was switched off */
const SHORT_OUTAGE_MS = 30 * MINUTE;
const MAX_MESSAGE_LENGTH = 100;

export type PatternKind = "problem" | "printer" | "product" | "offline";

export interface FarmPattern {
  /** The same as long as the same thing keeps happening */
  id: string;
  kind: PatternKind;
  /** Null when it is not about one printer */
  printerId: number | null;
  printerName: string | null;
  title: string;
  detail: string;
  /** Something to check, not a diagnosis */
  check: string;
  times: number;
  firstAt: string;
  lastAt: string;
  /** Time printers stood still plus the time of the failed prints; for "offline" the time out of reach */
  minutesLost: number;
  /** Against the 14 days before; null without enough history */
  trend: "worse" | "better" | "same" | null;
  /** The last repair for it, when it has come back since */
  repair?: { doneAt: string; times: number };
}

export type PatternJob = Pick<
  PrintJob,
  "id" | "printerId" | "fileName" | "status" | "statusReason" | "startedAt" | "endedAt"
>;
export type PatternAlert = Pick<FarmAlert, "key" | "title" | "detail" | "printerId" | "startedAt" | "endedAt">;
type PatternOrder = Pick<HeartfeltOrderDto, "number" | "status" | "customerName"> & {
  units: Pick<
    HeartfeltOrderDto["units"][number],
    "ref" | "labelSeq" | "removed" | "shortName" | "sku" | "engraving" | "personalisation"
  >[];
};

export interface PatternFacts {
  now: number;
  /** The last 28 days. Jobs of every status: their file names are kept out of the printers' messages. */
  jobs: PatternJob[];
  alerts: PatternAlert[];
  /** The printers on the farm now: one that is gone needs no checking */
  printers: { id: number; name: string }[];
  orders: PatternOrder[];
  /** When the oldest job and alert on record are from; null without any */
  jobsSince: number | null;
  alertsSince: number | null;
}

// ---- What a printer's message is about ------------------------------------------------------------

interface Reason {
  key: string;
  /** In words, for the title */
  label: string;
  /** "T2", as on the Live page */
  tool: string | null;
  check: string;
  /** Happens on any toolhead in normal use, so it only counts per toolhead */
  ordinary?: boolean;
}

const KNOWN: { re: RegExp; key?: string; label?: string; check: (tool: string) => string; ordinary?: boolean }[] = [
  {
    re: /tangl/i,
    key: "tangle",
    label: "filament tangle",
    check: (t) => `Check ${t ? `the ${t} feeder` : "the feeders"} and that the spool unwinds freely`,
  },
  {
    re: /wheel[_ ]speed/i,
    key: "feeder",
    label: "feeder fault (abnormal wheel speed)",
    check: (t) => `Check ${t ? `the ${t} feeder` : "the feeders"} for a jam or wear`,
  },
  {
    re: /run[ _-]?out|ran out/i,
    key: "runout",
    label: "filament runout",
    check: (t) => `Check the spool has enough left before a long print, and ${t ? `the ${t}` : "the"} filament sensor`,
    ordinary: true,
  },
  {
    re: /spaghetti|noodle|pile-up/i,
    key: "spaghetti",
    label: "spaghetti seen by the camera",
    check: () => "Check that the bed is clean and prints stick to it",
  },
  { re: /power loss/i, check: () => "Check the plug, the cable and the power to this printer" },
  {
    re: /clog|extru(ding|sion)|air.?print/i,
    check: (t) => `Check ${t ? `the ${t} nozzle` : "the nozzle"} for a blockage`,
  },
  { re: /homing|level+ing|step loss/i, check: () => "Check the bed and the rails for dirt or something in the way" },
  { re: /communicat|\bmcu\b|disconnect|not connected/i, check: () => "Check the cables inside the printer" },
  {
    re: /heat|temperature|thermistor|\badc\b/i,
    check: (t) => `Check the heater and temperature sensor${t ? ` of ${t}` : ""}`,
  },
];

/** A person paused it, or the file asked for it */
const NOT_A_PROBLEM = /paused by the user|pause command added|^Task paused|^The task was canceled/i;
/** Says that something went wrong, not what */
const SAYS_NOTHING = /^(printer )?error$/i;
const BAMBU_CODE = /\b([0-9A-F]{4} [0-9A-F]{4})\)?$/;
/** A message that still looks like it names a file or a unit */
const NAMES_A_FILE = /\.(gcode|3mf|bgcode)\b|ORD-\d+/i;

const UNNAMED: Reason = {
  key: "unnamed",
  label: "printer error without a reason",
  tool: null,
  check: "Look at the printer's own screen the next time it happens",
};

/** The alert about it tells how far the print was, which differs each time */
const STALLED: Reason = {
  key: "stalled",
  label: "print stops moving",
  tool: null,
  check: "Check this printer's network connection, and look at it the next time before stopping the print",
};

const hash = (text: string) => createHash("sha1").update(text).digest("hex").slice(0, 10);

/**
 * The toolhead a message names. Klipper counts from 0 like the Live page: "extruder[2]", "extruder2", "e2_filament
 * runout" and a feeder message starting "2:" are all T2. "extruder" alone may be the only nozzle, so it names none.
 */
function toolIn(message: string): string | null {
  const m =
    /\bextruder\[(\d+)\]/i.exec(message) ??
    /\bextruder(\d+)\b/i.exec(message) ??
    /^e(\d+)_/i.exec(message) ??
    /\bT(\d+)\b/.exec(message) ??
    /^(\d+): The feeder/i.exec(message);
  return m && `T${Number(m[1])}`;
}

/** File names out of a message, and whether what is left may be repeated */
type Clean = (message: string) => { text: string; safe: boolean };

/** What a message is about; null when it is no problem */
function reasonOf(message: string | null, clean: Clean): Reason | null {
  const text = message?.trim();
  if (!text || SAYS_NOTHING.test(text)) return UNNAMED;
  if (NOT_A_PROBLEM.test(text)) return null;
  const code = BAMBU_CODE.exec(text)?.[1];
  // Bambu's messages come from a fixed list. In others a file name can hold any word, so it goes out first.
  const said = code ? { text, safe: true } : clean(text);
  const known = KNOWN.find((k) => k.re.test(said.text));
  const tool = toolIn(said.text);
  const check = known?.check(tool ?? "") ?? "Look up this message, and check the printer the next time it happens";
  if (known?.key) return { key: known.key, label: known.label!, tool, check, ordinary: known.ordinary };
  if (!said.safe) return { ...UNNAMED, key: "hidden", label: "printer error" };
  const words = said.text.replace(/\bextruder\[(\d+)\]/gi, "T$1");
  return {
    // Readings in a message (a temperature, a line number) differ each time
    key: code?.replace(" ", "-") ?? hash(said.text.toLowerCase().replace(/\d+(\.\d+)?/g, "#")),
    label: words.length > MAX_MESSAGE_LENGTH ? `${words.slice(0, MAX_MESSAGE_LENGTH - 1)}…` : words,
    tool,
    check,
  };
}

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Matches any of these as whole words */
const anyOf = (texts: string[]) =>
  texts.length
    ? new RegExp(`(?<![\\p{L}\\p{N}])(?:${texts.map(escaped).join("|")})(?![\\p{L}\\p{N}])`, "iu")
    : undefined;

const baseOf = (fileName: string) =>
  fileName
    .split(/[\\/]/)
    .pop()!
    .replace(/\.(gcode\.3mf|3mf|gcode|bgcode)$/i, "");

/** Not safe: a message that still names a file, customer or figurine */
function cleaner({ jobs, orders }: PatternFacts): Clean {
  const files = [...new Set(jobs.map((j) => j.fileName))]
    // A file called "a" would take every "a" out
    .filter((f) => baseOf(f).length > 2)
    .sort((a, b) => b.length - a.length)
    .map((file) => ({ file, named: anyOf([baseOf(file)])! }));
  const words = (v: unknown) => (typeof v === "string" && v.trim().length > 2 ? [v.trim()] : []);
  const secrets = [
    ...files.flatMap(({ file }) => {
      const base = baseOf(file);
      // "0040 - 3. Name (2)" is named after the figurine
      return [...words(base), ...words(base.replace(/^.*?\d+\s*[.)]\s*/, "").replace(/\s*\(\d+\)$/, ""))];
    }),
    ...orders.flatMap((o) => [
      ...o.customerName.split(/\s+/).flatMap(words),
      ...o.units.flatMap((u) => [...words(u.engraving), ...Object.values(u.personalisation ?? {}).flatMap(words)]),
    ]),
  ];
  const secret = anyOf([...new Set(secrets)]);
  return (message) => {
    const text = files.reduce((left, f) => (f.named.test(left) ? withoutFile(left, f.file)! : left), message);
    return { text, safe: !NAMES_A_FILE.test(text) && !secret?.test(text) };
  };
}

// ---- Events: what happened, each once -------------------------------------------------------------

type Span = [number, number];

interface FarmEvent {
  printerId: number | null;
  at: number;
  until: number;
  /** Null for a print that a person marked as failed */
  reason: Reason | null;
  /** The time it cost */
  spans: Span[];
  jobIds: number[];
}

interface Failure extends PatternJob {
  startedAt: Date;
  endedAt: Date;
}
/** A job that could not be sent to its printer never started: that is not a failed print */
const isFailure = (j: PatternJob): j is Failure => j.status === "FAILED" && !!j.startedAt && !!j.endedAt;
const markedByHand = (j: PatternJob) => /^Manually marked/i.test(j.statusReason ?? "");
/** A print marked by hand ended at some time before that, so it counts no time */
const jobSpan = (j: Failure): Span[] => (markedByHand(j) ? [] : [[j.startedAt.getTime(), j.endedAt.getTime()]]);

/** Faults and pauses by the printer, and failed prints. A failed print and the alert about it are one event. */
function troubles(facts: PatternFacts): FarmEvent[] {
  const clean = cleaner(facts);
  const events: FarmEvent[] = [];
  const latest = new Map<string, FarmEvent>();
  const alerts = facts.alerts
    .filter((a) => /^\d+:(error|pause-error|pause-printer):/.test(a.key) || isStalledId(a.key))
    .sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime());
  for (const a of alerts) {
    const reason = isStalledId(a.key) ? STALLED : reasonOf(a.detail, clean);
    if (!reason) continue;
    const at = a.startedAt.getTime();
    const until = a.endedAt?.getTime() ?? facts.now;
    // A pause that turns into an error says the same thing twice
    const key = `${a.printerId}|${reason.key}|${reason.tool}`;
    const before = latest.get(key);
    if (before && at - before.until <= SAME_EVENT_MS) {
      before.until = Math.max(before.until, until);
      before.spans.push([at, until]);
      continue;
    }
    const event = { printerId: a.printerId, at, until, reason, spans: [[at, until] as Span], jobIds: [] };
    latest.set(key, event);
    events.push(event);
  }

  const fromAlerts = [...events];
  for (const j of facts.jobs.filter(isFailure)) {
    const at = j.endedAt.getTime();
    const reason = markedByHand(j) ? null : reasonOf(j.statusReason, clean);
    const same = (e: FarmEvent) => (e.reason!.key === reason?.key ? 2 : e.reason!.key === UNNAMED.key ? 0 : 1);
    const [alert] = fromAlerts
      .filter((e) => e.printerId === j.printerId && e.at <= at + SAME_EVENT_MS && e.until >= at - SAME_EVENT_MS)
      .sort((a, b) => same(b) - same(a) || b.at - a.at);
    if (!alert) {
      events.push({ printerId: j.printerId, at, until: at, reason, spans: jobSpan(j), jobIds: [j.id] });
      continue;
    }
    alert.jobIds.push(j.id);
    alert.spans.push(...jobSpan(j));
    if (alert.reason!.key === UNNAMED.key && reason) alert.reason = reason;
  }
  return events;
}

/** Drops off the network, per printer, and those that hit several printers at once (printerId null) */
function outages({ alerts, now }: PatternFacts): FarmEvent[] {
  const all = alerts
    .filter((a) => a.printerId !== null && /^\d+:offline$/.test(a.key))
    .map((a) => {
      const at = a.startedAt.getTime();
      const until = a.endedAt?.getTime() ?? now;
      const printing = a.title === "Offline during a print";
      return {
        printerId: a.printerId,
        at,
        until,
        printing,
        counts: printing || (!!a.endedAt && until - at <= SHORT_OUTAGE_MS),
      };
    })
    .sort((a, b) => a.at - b.at);
  const groups: (typeof all)[] = [];
  for (const o of all) {
    const group = groups.at(-1);
    if (group && o.at - group.at(-1)!.at <= SAME_EVENT_MS) group.push(o);
    else groups.push([o]);
  }
  return groups.flatMap((group) => {
    const together = new Set(group.map((o) => o.printerId)).size > 1;
    const counted = group.filter((o) => o.counts);
    // Printers that go together while none prints were switched off, or the server restarted
    if (together ? !group.some((o) => o.printing) : !counted.length) return [];
    return [
      {
        printerId: together ? null : group[0].printerId,
        at: counted[0].at,
        until: Math.max(...counted.map((o) => o.until)),
        reason: null,
        spans: counted.map((o): Span => [o.at, o.until]),
        jobIds: [],
      },
    ];
  });
}

// ---- Counting -------------------------------------------------------------------------------------

/** Minutes covered by the spans; where they overlap, once */
function minutesOf(spans: Span[]): number {
  let total = 0;
  let end = -Infinity;
  for (const [from, to] of [...spans].sort((a, b) => a[0] - b[0])) {
    total += Math.max(0, to - Math.max(from, end));
    end = Math.max(end, to);
  }
  return Math.round(total / MINUTE);
}

const duration = (minutes: number) => (minutes < 90 ? `${minutes} min` : `${Math.round(minutes / 60)} h`);

const keepsHappening = (events: FarmEvent[], now: number) =>
  events.length >= MIN_TIMES &&
  new Set(events.map((e) => new Date(e.at).toDateString())).size >= MIN_DAYS &&
  Math.max(...events.map((e) => e.until)) > now - QUIET_DAYS * DAY;

/** How likely it is that at least `failed` of `prints` fail when each fails with chance `p` */
function chanceOf(failed: number, prints: number, p: number): number {
  let term = (1 - p) ** prints;
  let fewer = 0;
  for (let k = 0; k < failed; k++) {
    fewer += term;
    term *= ((prints - k) / (k + 1)) * (p / (1 - p));
  }
  return Math.max(0, 1 - fewer);
}

function trendOf(now: number, before: number, smallestStep: number): FarmPattern["trend"] {
  if (now - before >= smallestStep && now >= before * TREND_RATIO) return "worse";
  if (before - now >= smallestStep && before >= now * TREND_RATIO) return "better";
  return "same";
}

/** Only a change is worth words */
const trendText = (trend: FarmPattern["trend"], before: string) =>
  trend === "worse" || trend === "better" ? `, ${trend} than the ${PATTERN_DAYS} days before (${before})` : "";

const percent = (rate: number) => `${Math.round(rate * 100)}%`;
const failuresIn = (jobs: PatternJob[]) => jobs.filter((j) => j.status === "FAILED").length;
const rateOf = (jobs: PatternJob[]) => (jobs.length ? failuresIn(jobs) / jobs.length : 0);

// ---- Products -------------------------------------------------------------------------------------

interface Subject {
  key: string;
  kind: "printer" | "product";
  printerId: number | null;
  title: string;
  check: string;
}

/** What a print makes: its product, or the file itself when it has no single product */
function productOf(fileName: string, orders: PatternOrder[]): Subject {
  const { refs, legacy } = parseFileName(fileName);
  const number = refs[0]?.order ?? legacy?.order;
  const found = number ? orders.filter((o) => sameOrderNumber(o.number, number)) : [];
  const order = found.find((o) => o.status === "paid") ?? found[0];
  const units = (order?.units ?? []).filter(
    (u) =>
      !u.removed &&
      (refs.length
        ? refs.some((r) => r.seq === Number(u.ref.split("-").pop()))
        : !!legacy?.labelSeq && u.labelSeq === legacy.labelSeq),
  );
  const names = [...new Set(units.map((u) => u.shortName ?? u.sku))];
  const base = { kind: "product" as const, printerId: null };
  if (names.length === 1 && names[0]) {
    return {
      ...base,
      key: `product:${names[0]}`,
      title: `${names[0]} keeps failing`,
      check: "Check the file's supports and how it sits on the bed",
    };
  }
  return {
    ...base,
    key: `file:${hash(figurineName(fileName).toLowerCase())}`,
    title: "The same file keeps failing",
    check: "Check that file in the slicer: its supports and how it sits on the bed",
  };
}

/**
 * How often a pattern's problem happened after a moment, whether or not that is enough to call it one again. Null for an
 * id that says nothing about this farm.
 */
export function sincePattern(facts: PatternFacts, patternId: string, after: number): SinceRepair | null {
  const later = (at: number) => at > after && at <= facts.now;
  const prints = facts.jobs.filter((j) => j.endedAt && later(+j.endedAt) && (j.status === "COMPLETED" || isFailure(j)));
  const result = (times: number[], of: PatternJob[]): SinceRepair => ({
    times: times.length,
    prints: of.length,
    lastAt: times.length ? new Date(Math.max(...times)).toISOString() : null,
  });
  const on = (printerId: number | null) => prints.filter((j) => printerId === null || j.printerId === printerId);

  if (/^(product|file):/.test(patternId)) {
    const own = prints.filter((j) => productOf(j.fileName, facts.orders).key === patternId);
    return result(
      own.filter(isFailure).map((j) => +j.endedAt),
      own,
    );
  }
  const printer = /^printer:(\d+)$/.exec(patternId);
  if (printer) {
    const own = on(Number(printer[1]));
    return result(
      own.filter(isFailure).map((j) => +j.endedAt),
      own,
    );
  }
  const away = /^(farm|\d+):offline$/.exec(patternId);
  if (away) {
    const printerId = away[1] === "farm" ? null : Number(away[1]);
    const events = outages(facts).filter((e) => e.printerId === printerId && later(e.at));
    return result(
      events.map((e) => e.at),
      on(printerId),
    );
  }
  const problem = /^(\d+):(.+):(T\d+|any)$/.exec(patternId);
  if (!problem) return null;
  const [, id, reason, tool] = problem;
  const events = troubles(facts).filter(
    (e) =>
      e.printerId === Number(id) &&
      e.reason?.key === reason &&
      (tool === "any" || e.reason.tool === tool) &&
      later(e.at),
  );
  return result(
    events.map((e) => e.at),
    on(Number(id)),
  );
}

// ---- The patterns ---------------------------------------------------------------------------------

/** What keeps happening, what costs most first */
export function farmPatterns(facts: PatternFacts): FarmPattern[] {
  const { now, orders } = facts;
  const start = now - PATTERN_DAYS * DAY;
  const earlier = start - PATTERN_DAYS * DAY;
  const printerName = new Map(facts.printers.map((p) => [p.id, p.name]));
  const inWindow = (e: FarmEvent) => e.at > start && e.at <= now;
  const inEarlier = (e: FarmEvent) => e.at > earlier && e.at <= start;
  // A day of slack: a farm seldom has a record from the very first minute
  const known = (since: number | null) => since !== null && since <= earlier + DAY;
  const patterns: FarmPattern[] = [];
  /** Failed prints that a reported pattern already accounts for */
  const explained = new Set<number>();

  const common = (events: FarmEvent[]) => ({
    times: events.length,
    firstAt: new Date(Math.min(...events.map((e) => e.at))).toISOString(),
    lastAt: new Date(Math.max(...events.map((e) => e.at))).toISOString(),
    minutesLost: minutesOf(events.flatMap((e) => e.spans)),
  });
  const lastText = (lastAt: string) => `last ${clock(Date.parse(lastAt), now)}`;

  const addRepeated = (
    pattern: Pick<FarmPattern, "id" | "kind" | "printerId" | "title" | "check">,
    events: FarmEvent[],
    before: number,
  ) => {
    const c = common(events);
    const trend = known(facts.alertsSince) ? trendOf(c.times, before, 2) : null;
    const cost = c.minutesLost
      ? pattern.kind === "offline"
        ? `, offline for ${duration(c.minutesLost)}`
        : `, ${duration(c.minutesLost)} lost`
      : "";
    patterns.push({
      ...pattern,
      printerName: pattern.printerId === null ? null : printerName.get(pattern.printerId)!,
      ...c,
      trend,
      detail: `${c.times} times in ${PATTERN_DAYS} days, ${lastText(c.lastAt)}${cost}${trendText(trend, `${before}`)}`,
    });
  };

  // The same fault on one printer, by toolhead where the message names one
  const all = troubles(facts);
  const groups = new Map<string, FarmEvent[]>();
  for (const e of all) {
    if (!e.reason || e.printerId === null || !printerName.has(e.printerId) || !inWindow(e)) continue;
    const key = `${e.printerId}:${e.reason.key}`;
    groups.set(key, [...(groups.get(key) ?? []), e]);
  }
  for (const [key, events] of groups) {
    const perTool = Map.groupBy(events, (e) => e.reason!.tool);
    let sets = [...perTool].filter(([, list]) => keepsHappening(list, now));
    // Spread over the toolheads it can still be one problem of the printer
    if (!sets.length && perTool.size > 1 && !events[0].reason!.ordinary && keepsHappening(events, now))
      sets = [[null, events]];
    for (const [tool, list] of sets) {
      const reason = list.reduce((a, b) => (b.at > a.at ? b : a)).reason!;
      const tools = [...perTool.keys()].filter((t) => t !== null).sort();
      const mixed = list.some((e) => e.reason!.tool !== tool);
      const before = all.filter(
        (e) => inEarlier(e) && `${e.printerId}:${e.reason?.key}` === key && (mixed || e.reason!.tool === tool),
      ).length;
      const where = mixed ? ` on ${tools.join(", ")}` : tool && !reason.label.includes(tool) ? ` on ${tool}` : "";
      const printerId = list[0].printerId!;
      addRepeated(
        {
          id: `${key}:${tool ?? "any"}`,
          kind: "problem",
          printerId,
          title: `${printerName.get(printerId)}: ${reason.label}${where}`,
          check:
            mixed && tools.length > 1
              ? "Check what these toolheads share, such as the spools and the filament path"
              : reason.check,
        },
        list,
        before,
      );
      for (const id of list.flatMap((e) => e.jobIds)) explained.add(id);
    }
  }

  // Dropping off the network
  const away = outages(facts);
  for (const [printerId, events] of Map.groupBy(away.filter(inWindow), (e) => e.printerId)) {
    if (!keepsHappening(events, now) || (printerId !== null && !printerName.has(printerId))) continue;
    addRepeated(
      {
        id: `${printerId ?? "farm"}:offline`,
        kind: "offline",
        printerId,
        title:
          printerId === null
            ? "Several printers go offline together"
            : `${printerName.get(printerId)} keeps going offline`,
        check:
          printerId === null
            ? "Check the power and the network they share"
            : "Check its Wi-Fi signal or network cable, and its power",
      },
      events,
      away.filter((e) => inEarlier(e) && e.printerId === printerId).length,
    );
  }

  // Printers and products that fail more than the rest. The clearest one first: what it explains is taken out before
  // the others are judged, so a bad printer and the product it happened to print are not both blamed.
  const prints = facts.jobs.filter((j) => j.endedAt && (j.status === "COMPLETED" || isFailure(j)));
  const between = (from: number, to: number) => prints.filter((j) => +j.endedAt! > from && +j.endedAt! <= to);
  const recent = between(start, now);
  const previous = between(earlier, start);
  const products = new Map([...new Set(prints.map((j) => j.fileName))].map((f) => [f, productOf(f, orders)]));
  const isOf = (s: Subject) => (j: PatternJob) =>
    s.kind === "printer" ? j.printerId === s.printerId : products.get(j.fileName)!.key === s.key;
  const subjects: Subject[] = [
    ...facts.printers.map((p) => ({
      key: `printer:${p.id}`,
      kind: "printer" as const,
      printerId: p.id,
      title: `${p.name} fails more than the other printers`,
      check: "Check the basics: a clean bed, the first layer, the nozzle and the belts",
    })),
    ...new Map([...products.values()].map((p) => [p.key, p])).values(),
  ];
  const judge = (subject: Subject) => {
    const mine = isOf(subject);
    const own = recent.filter((j) => mine(j) && !explained.has(j.id));
    const others = recent.filter((j) => !mine(j));
    const failed = own.filter(isFailure);
    if (failed.length < MIN_TIMES || others.length < MIN_OTHER_PRINTS) return [];
    if (subject.kind === "printer" && own.length < MIN_PRINTS) return [];
    if (Math.max(...failed.map((j) => +j.endedAt)) <= now - QUIET_DAYS * DAY) return [];
    const otherRate = rateOf(others);
    if (rateOf(own) < otherRate * MIN_RATIO) return [];
    // No failures among 10 prints does not mean they never fail
    const chance = chanceOf(failed.length, own.length, (failuresIn(others) + 0.5) / (others.length + 1));
    return chance <= MAX_CHANCE ? [{ subject, mine, own, failed, otherRate, chance }] : [];
  };
  for (;;) {
    const [worst] = subjects.flatMap(judge).sort((a, b) => a.chance - b.chance);
    if (!worst) break;
    const { subject, mine, own, failed, otherRate } = worst;
    const jobIds = new Set(failed.map((j) => j.id));
    for (const id of jobIds) explained.add(id);
    const c = common(
      failed.map((j) => ({
        printerId: j.printerId,
        at: j.endedAt.getTime(),
        until: j.endedAt.getTime(),
        reason: null,
        // With the time the printer stood still after it
        spans: all.find((e) => e.jobIds.includes(j.id))?.spans ?? jobSpan(j),
        jobIds: [],
      })),
    );
    const nowAll = recent.filter(mine);
    const before = previous.filter(mine);
    const trend =
      known(facts.jobsSince) && before.length >= MIN_PRINTS_BEFORE
        ? trendOf(rateOf(nowAll), rateOf(before), 0.01)
        : null;
    const listed = failuresIn(nowAll) - failed.length;
    const on = [...new Set(failed.map((j) => printerName.get(j.printerId!)).filter(Boolean))];
    patterns.push({
      id: subject.key,
      kind: subject.kind,
      printerId: subject.printerId,
      printerName: subject.printerId === null ? null : printerName.get(subject.printerId)!,
      title: subject.title,
      check: subject.check,
      ...c,
      trend,
      detail: [
        `${failed.length} of ${own.length} prints failed in ${PATTERN_DAYS} days`,
        listed ? ` (${listed} more listed separately)` : "",
        `, ${percent(otherRate)} of the others, ${lastText(c.lastAt)}`,
        subject.kind === "product" && on.length ? ` (on ${on.join(", ")})` : "",
        c.minutesLost ? `, ${duration(c.minutesLost)} lost` : "",
        trendText(trend, `${percent(rateOf(before))} failed`),
      ].join(""),
    });
  }

  return patterns.sort((a, b) => b.minutesLost - a.minutesLost || b.times - a.times);
}
