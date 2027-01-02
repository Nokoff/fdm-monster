/**
 * Farm fork: the farm's facts in the form the AI gets them. Everything it is told goes through here, so this is where
 * what leaves the farm is decided: never customer names, engravings, personalisation, order notes, file names or
 * links. Pure functions, so that can be tested.
 */
import type { Assembly } from "@/services/heartfelt/assembly";
import type { WeekAhead, WhatIf } from "@/services/heartfelt/week-ahead";
import type { FarmAlert } from "@/entities/farm-alert.entity";
import type { PrintJob } from "@/entities/print-job.entity";
import type { OpenFarmAlert } from "@/services/farm/farm-alert.service";
import type { FarmPattern } from "@/services/farm/farm-patterns";
import type { LivePrinterDto } from "@/services/farm/live-status.service";
import type { WeekFigures } from "@/services/farm/weekly-report";
import type { FarmRepairDto } from "@/services/farm/farm-repair.service";
import type { DayPlan } from "@/services/heartfelt/day-plan";
import type { FilamentNeed } from "@/services/heartfelt/filament-need";
import { type HeartfeltOrderDto, PRINTED_STAGES, stageLabel } from "@/services/heartfelt/heartfelt-sync.service";
import type { NextPrintSuggestion } from "@/services/heartfelt/printer-suggestion";

/** Server time in words ("Mon 5 Jan 14:05"): the AI should not have to convert time zones */
export function when(at: Date | string | number) {
  const d = new Date(at);
  const day = d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });
  return `${day} ${d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}`;
}

const hours = (seconds: number) => Math.round(seconds / 360) / 10;

/** A printer's message can name the file, and a file is often named after the figurine */
export function withoutFile(text: string | null | undefined, fileName: string | null | undefined): string | null {
  if (!text) return null;
  const name = fileName?.split("/").pop();
  if (!name) return text;
  const base = name.replace(/\.(gcode\.3mf|3mf|gcode|bgcode)$/i, "");
  return [fileName!, name, base].filter(Boolean).reduce((t, n) => t.split(n).join("the file"), text);
}

export function printerFacts(printers: (LivePrinterDto & { alerts: OpenFarmAlert[] })[], now: number) {
  return printers.map((p) => {
    if (!p.enabled) return { name: p.name, state: "switched off in the app" };
    const order = p.order ?? p.lastPrint?.order;
    return {
      name: p.name,
      state: p.online ? p.state : "offline",
      progressPercent: p.online ? p.progress : (p.lastPrint?.progress ?? null),
      doneAt:
        p.online && p.state === "printing" && p.remainingSeconds !== null
          ? when(now + p.remainingSeconds * 1000)
          : undefined,
      lastSeen: !p.online && p.lastPrint ? when(p.lastPrint.seenAt) : undefined,
      units: order?.units.map((u) => u.ref),
      bedClear: p.state === "printing" ? undefined : p.bedClear,
      loaded: p.filaments
        .filter((f) => f.loaded)
        .map((f) => [f.label, f.type, f.name ?? f.color].filter(Boolean).join(" ")),
      needs: p.alerts.map((a) => ({
        what: a.title,
        // An offline printer's detail names the figurine it was printing
        detail: a.id.endsWith(":offline") ? undefined : (withoutFile(a.detail, p.fileName) ?? undefined),
        urgent: a.severity === "critical" || undefined,
        since: when(a.since),
        action: a.action,
        // Not the reason: a person typed it
        snoozed: a.snooze ? (a.snooze.until ? `until ${when(a.snooze.until)}` : "until it is over") : undefined,
      })),
    };
  });
}

/** Paid orders with something left to print, earliest ship-by first */
export function orderFacts(orders: HeartfeltOrderDto[], printers: Pick<LivePrinterDto, "printerId" | "name">[]) {
  const printerName = new Map(printers.map((p) => [p.printerId, p.name]));
  return orders
    .filter((o) => o.status === "paid")
    .map((o) => {
      const units = o.units.filter((u) => !u.removed);
      const toPrint = units.filter((u) => u.printStatus !== "printed" && !PRINTED_STAGES.includes(u.stage));
      return {
        order: o.number,
        shipBy: o.shipBy?.slice(0, 10) ?? null,
        express: o.priority === "express" || undefined,
        unitsPrinted: units.length - toPrint.length,
        toPrint: toPrint.map((u) => ({
          unit: u.ref,
          product: u.shortName ?? u.sku ?? undefined,
          stage: stageLabel(u.stage),
          print: u.printStatus ?? undefined,
          printHours: u.printSeconds === null ? undefined : hours(u.printSeconds),
          fileOnFarm: u.fileState === "ready",
          mustBeSliced: u.printFile?.kind === "project" || undefined,
          sentTo: u.sentToPrinterId === null ? undefined : printerName.get(u.sentToPrinterId),
        })),
      };
    })
    .filter((o) => o.toPrint.length)
    .sort((a, b) => (a.shipBy ?? "9999").localeCompare(b.shipBy ?? "9999"));
}

export function nextPrintFacts(
  next: Record<string, NextPrintSuggestion>,
  printers: Pick<LivePrinterDto, "printerId" | "name">[],
) {
  return printers.flatMap((p) => {
    const s = next[p.printerId];
    if (!s) return [];
    const spool = (f: { paletteName: string | null; color: string }) => f.paletteName ?? f.color;
    return [
      {
        printer: p.name,
        unit: s.ref,
        shipBy: s.shipBy?.slice(0, 10) ?? null,
        express: s.express || undefined,
        lateToStart: s.lateToStart || undefined,
        mustBeSliced: s.needsSlicing || undefined,
        // Not the checks themselves: a person typed them
        checksToTickFirst: s.checks?.length || undefined,
        checkFileFirst: s.fileProblems?.length ? s.fileProblems : undefined,
        coloursLoaded: s.coloursChecked ? `${s.matchedColours} of ${s.neededColours}` : "not known",
        coloursToLoad: s.missing.map(spool),
        expectedEnd: s.expectedEnd ? when(s.expectedEnd) : undefined,
        endIsRoughEstimate: s.endEstimated || undefined,
        // Until someone is there to start the next print
        hoursStandingStillAfter: s.standsStillSeconds ? hours(s.standsStillSeconds) : undefined,
      },
    ];
  });
}

export function assemblyFacts(a: Assembly) {
  return {
    readyForAssembly: a.ready.map((o) => ({
      order: o.orderNumber,
      shipBy: o.shipBy?.slice(0, 10) ?? null,
      express: o.express || undefined,
      units: o.units.length,
      lastPrintFinished: o.since ? when(o.since) : undefined,
    })),
    basesToPrint: a.bases.map((b) => ({
      unit: b.ref,
      shipBy: b.shipBy?.slice(0, 10) ?? null,
      express: b.express || undefined,
      state: b.state.replace("_", " "),
    })),
  };
}

/** What each printer prints today and the spools to change, as NextPrintService worked it out */
export function dayFacts(plan: DayPlan) {
  const spool = (f: { paletteName: string | null; color: string }) => f.paletteName ?? f.color;
  return {
    printsStartingBefore: when(plan.until),
    printers: plan.printers.map((d) => ({
      printer: d.name,
      prints: d.prints.map((p) => ({
        unit: p.ref,
        start: when(p.startsAt),
        end: when(p.endsAt),
        timeIsRoughEstimate: p.estimated || undefined,
        spoolSwaps: p.coloursKnown
          ? p.swaps.map((s) => `${s.slot}: ${s.out ? `${spool(s.out)} out, ` : ""}load ${spool(s.load)}`)
          : "not known",
      })),
    })),
  };
}

const MAX_PROBLEMS = 25;

type EndedJob = Pick<PrintJob, "printerName" | "status" | "fileName" | "statusReason" | "startedAt" | "endedAt">;

/** What ended, per printer, and the newest prints that went wrong */
export function printHistoryFacts(jobs: EndedJob[]) {
  const perPrinter = new Map<string, { finished: number; failed: number; cancelled: number; seconds: number }>();
  for (const j of jobs) {
    const name = j.printerName ?? "unknown";
    const row = perPrinter.get(name) ?? { finished: 0, failed: 0, cancelled: 0, seconds: 0 };
    if (j.status === "COMPLETED") row.finished++;
    else if (j.status === "FAILED") row.failed++;
    else row.cancelled++;
    if (j.startedAt && j.endedAt) row.seconds += (j.endedAt.getTime() - j.startedAt.getTime()) / 1000;
    perPrinter.set(name, row);
  }
  const problems = jobs
    .filter((j) => j.status !== "COMPLETED")
    .sort((a, b) => b.endedAt!.getTime() - a.endedAt!.getTime());
  return {
    perPrinter: [...perPrinter].map(([printer, { seconds, ...n }]) => ({ printer, ...n, printHours: hours(seconds) })),
    problems: problems.slice(0, MAX_PROBLEMS).map((j) => ({
      printer: j.printerName ?? "unknown",
      what: j.status.toLowerCase(),
      at: when(j.endedAt!),
      reason: withoutFile(j.statusReason, j.fileName),
    })),
    problemsNotListed: Math.max(0, problems.length - MAX_PROBLEMS) || undefined,
  };
}

/** A week's figures, hours instead of seconds */
export function weekFacts(w: WeekFigures) {
  return {
    from: when(w.from),
    to: when(w.to),
    prints: w.prints,
    ordersDue: w.orders.due,
    printedBeforeShipBy: w.orders.inTime,
    ordersNotInTime: w.orders.late,
    time: w.time
      ? {
          countedSince: w.time.since ?? undefined,
          printingHours: hours(w.time.printingSeconds),
          printingPercent: w.time.printingPercent,
          idleAtNightHours: hours(w.time.nightSeconds),
          lost: w.time.lost.map((l) => ({
            why: l.label,
            hours: hours(l.seconds),
            perPrinter: l.printers.map((p) => `${p.name} ${hours(p.seconds)} h`),
          })),
        }
      : "not counted",
  };
}

/** What keeps happening, as FarmPatternService worked it out */
export function patternFacts(patterns: FarmPattern[]) {
  return patterns.map((p) => ({
    what: p.title,
    detail: p.detail,
    times: p.times,
    first: when(p.firstAt),
    last: when(p.lastAt),
    minutesLost: p.minutesLost,
    trend: p.trend ?? "not known",
    check: p.check,
  }));
}

/** Repairs and how they turned out. What was typed about them is a note, so it is left out. */
export function repairFacts(repairs: FarmRepairDto[]) {
  return repairs.map((r) => ({
    printer: r.printerName ?? undefined,
    done: when(r.doneAt),
    for: r.problem ?? "other work",
    outcome: r.outcomeText ?? undefined,
  }));
}

export function filamentFacts(need: FilamentNeed) {
  return {
    filaments: need.filaments.map((f) => ({
      filament: [f.paletteName ?? f.color, f.type].filter(Boolean).join(" "),
      gramsNeeded: f.grams,
      units: f.units,
      unitsNotInTheGrams: f.unitsWithoutGrams || undefined,
      gramsLeftOnLoadedSpools: f.loadedGrams ?? "not known",
    })),
    unitsWithUnknownColours: need.unitsUnknown || undefined,
    stockOnTheShelf: "not known to the farm",
  };
}

export function weekAheadFacts(a: WeekAhead) {
  return {
    until: a.until,
    models: a.models.map(({ printSeconds, ...m }) => ({
      ...m,
      printHours: Math.round(printSeconds / 360) / 10,
    })),
    unitsNoWorkingPrinterCanTake: a.unitsWithoutPrinter || undefined,
  };
}

export function whatIfFacts(w: WhatIf) {
  return {
    printer: w.name,
    outOfUseNow: w.outNow,
    backInUse: w.until,
    wouldBeLate: w.late.map(({ orderNumber, express, shipBy, expectedAt, reason }) => ({
      orderNumber,
      express,
      shipBy,
      expectedAt,
      reason,
    })),
    lateAnywayAndLaterStill: w.later,
    noLongerLate: w.rescued,
    lateEitherWay: w.lateAnyway,
  };
}

const MAX_ALERT_ROWS = 40;

type PastAlert = Pick<FarmAlert, "printerName" | "title" | "startedAt" | "endedAt">;

/** How often and how long each printer needed someone, longest first */
export function alertHistoryFacts(rows: PastAlert[], now: number) {
  const groups = new Map<string, { printer: string; what: string; times: number; minutes: number; longest: number }>();
  for (const r of rows) {
    const key = `${r.printerName}|${r.title}`;
    const g = groups.get(key) ?? { printer: r.printerName, what: r.title, times: 0, minutes: 0, longest: 0 };
    const minutes = ((r.endedAt?.getTime() ?? now) - r.startedAt.getTime()) / 60_000;
    g.times++;
    g.minutes += minutes;
    g.longest = Math.max(g.longest, minutes);
    groups.set(key, g);
  }
  return [...groups.values()]
    .sort((a, b) => b.minutes - a.minutes)
    .slice(0, MAX_ALERT_ROWS)
    .map(({ minutes, longest, ...g }) => ({
      ...g,
      totalMinutes: Math.round(minutes),
      longestMinutes: Math.round(longest),
    }));
}
