/** Farm fork: when someone is there to start a print, and what that means for a print that ends at night. */

/** Clearing the bed, swapping spools and starting the next print */
export const TURNAROUND_SECONDS = 15 * 60;
/** Standing still for less than this before opening is as good as printing through the night */
const NEARLY_OPENING_SECONDS = 3600;

/** Whole hours of the day, `to` up to 24 */
export interface DayHours {
  from: number;
  to: number;
}

/** When someone can clear a bed and start a print: the usual hours, and the days that differ */
export interface AttendedHours extends DayHours {
  /** Weekdays (0 = Sunday) with other hours; null = nobody is there */
  days?: Record<string, DayHours | null>;
  /** Dates nobody is there, "2027-01-15" */
  daysOff?: string[];
}

const DAY_MS = 24 * 3600_000;
/** Far enough for a long holiday. Settings that leave no day at all are refused. */
const SEARCH_DAYS = 400;

export const isoDay = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** The hours of this day; null when nobody is there */
export function hoursOn(at: number, hours: AttendedHours): DayHours | null {
  const d = new Date(at);
  if (hours.daysOff?.includes(isoDay(d))) return null;
  const day = hours.days?.[d.getDay()];
  return day === undefined ? hours : day;
}

export function isAttended(at: number, hours: AttendedHours) {
  const day = hoursOn(at, hours);
  const h = new Date(at).getHours();
  return !!day && h >= day.from && h < day.to;
}

/** Midnight at the start of the day `days` after this one. By date, so a change of the clocks does not shift it. */
export function dayAfter(at: number, days: number) {
  const d = new Date(at);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + days).getTime();
}

/** `at` itself when someone is there then, else the next opening */
export function nextAttended(at: number, hours: AttendedHours) {
  if (isAttended(at, hours)) return at;
  for (let i = 0; i < SEARCH_DAYS; i++) {
    const midnight = dayAfter(at, i);
    const day = hoursOn(midnight, hours);
    if (!day) continue;
    const opens = new Date(midnight).setHours(day.from, 0, 0, 0);
    if (opens > at) return opens;
  }
  return dayAfter(at, SEARCH_DAYS);
}

/** The first opening of a later day */
export const nextDayOpening = (at: number, hours: AttendedHours) => nextAttended(dayAfter(at, 1), hours);

/**
 * When the last person leaves, for a time someone is there. Days that run into each other at midnight (0 to 24) count
 * as one; null when that goes on for a week, as someone is always there then.
 */
export function closingTime(at: number, hours: AttendedHours) {
  for (let i = 0; i < 8; i++) {
    const midnight = dayAfter(at, i);
    const day = hoursOn(midnight, hours);
    // Closed from midnight, or opens later: the day before was the last one
    if (i && (!day || day.from > 0)) return midnight;
    if (!day) return midnight;
    if (day.to < 24) return new Date(midnight).setHours(day.to, 0, 0, 0);
  }
  return null;
}

/** The last day up to and including this one that someone is there; the day itself when there is none for long */
export function lastOpenDay(midnight: number, hours: AttendedHours) {
  for (let i = 0; i < SEARCH_DAYS; i++) if (hoursOn(dayAfter(midnight, -i), hours)) return dayAfter(midnight, -i);
  return midnight;
}

const hoursLabel = (d: DayHours | null) => (d ? `${d.from}:00 to ${d.to}:00` : "nobody there");
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** "7:00 to 21:00 every day, except Sunday: nobody there. Days off: Fri 15 Jan", with the days off of the next month */
export function hoursText(hours: AttendedHours, now: number) {
  const other = [1, 2, 3, 4, 5, 6, 0].flatMap((d) =>
    hours.days?.[d] === undefined ? [] : [`${WEEKDAYS[d]}: ${hoursLabel(hours.days[d])}`],
  );
  const off = (hours.daysOff ?? [])
    .filter((day) => day >= isoDay(new Date(now)) && day <= isoDay(new Date(now + 31 * DAY_MS)))
    .map((day) => {
      const at = new Date(`${day}T12:00:00`);
      return at.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });
    });
  return [
    `${hoursLabel(hours)} every day${other.length ? `, except ${other.join(", ")}` : ""}`,
    ...(off.length ? [`Days off: ${off.join(", ")}`] : []),
  ].join(". ");
}

/**
 * How long a printer whose print ends at `end` waits for someone to be there, in seconds. 0 when the next print can
 * start straight away. A print that ends too shortly before closing to turn the printer around waits all night too.
 */
export function standsStillSeconds(end: number, hours: AttendedHours) {
  const canStart = isAttended(end, hours) ? end + TURNAROUND_SECONDS * 1000 : end;
  const next = nextAttended(canStart, hours);
  return next === canStart ? 0 : Math.round((next - end) / 1000);
}

/** Whether a print goes on after closing and ends by opening time or later, so the night is not lost */
export function runsThroughNight(start: number, end: number, hours: AttendedHours) {
  const closing = closingTime(start, hours);
  return closing !== null && end > closing && standsStillSeconds(end, hours) < NEARLY_OPENING_SECONDS;
}
