/** Farm fork: when someone is there to start a print, and what that means for a print that ends at night. */

/** Clearing the bed, swapping spools and starting the next print */
export const TURNAROUND_SECONDS = 15 * 60;
/** Standing still for less than this before opening is as good as printing through the night */
const NEARLY_OPENING_SECONDS = 3600;

/** The hours of the day (server time) in which someone can clear a bed and start a print */
export interface AttendedHours {
  from: number;
  to: number;
}

export function isAttended(at: number, hours: AttendedHours) {
  const h = new Date(at).getHours();
  return h >= hours.from && h < hours.to;
}

/** The first moment from `at` on when someone is there */
export function nextAttended(at: number, hours: AttendedHours) {
  if (isAttended(at, hours)) return at;
  const d = new Date(at);
  if (d.getHours() >= hours.to) d.setDate(d.getDate() + 1);
  d.setHours(hours.from, 0, 0, 0);
  return d.getTime();
}

/** When the working day that `at` falls in ends; null when someone is always there */
export function closingTime(at: number, hours: AttendedHours) {
  return hours.from === 0 && hours.to === 24 ? null : new Date(at).setHours(hours.to, 0, 0, 0);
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
