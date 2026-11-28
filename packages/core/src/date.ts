/**
 * The starting slate dates: 3, 5 and 7 weeks from today. The OR runs Monday
 * to Friday, so a date that lands on a weekend moves on to the Monday.
 */
export function defaultSlateDates(today: Date = new Date()): string[] {
  return [21, 35, 49].map((offset) => {
    const next = new Date(today);
    next.setDate(today.getDate() + offset);
    const day = next.getDay();
    if (day === 6) next.setDate(next.getDate() + 2);
    if (day === 0) next.setDate(next.getDate() + 1);
    return toLocalDateOnly(next);
  });
}

/** The OR runs Monday to Friday. True for a Saturday or Sunday "YYYY-MM-DD". */
export function isWeekendISO(dateISO: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateISO)) return false;
  const day = new Date(`${dateISO}T00:00:00`).getDay();
  return day === 0 || day === 6;
}

export function getBlockMinutes(date: Date): number {
  const day = date.getDay(); // 0 Sun, 1 Mon, 4 Thu
  const isThursday = day === 4;
  if (isThursday) {
    const occurrence = getWeekdayOccurrenceInMonth(date);
    if (occurrence === 2 || occurrence === 4) {
      return 420; // 09:00-16:00
    }
  }
  return 480; // 08:00-16:00
}

export function getBlockStartMinutes(date: Date): number {
  const day = date.getDay();
  const isThursday = day === 4;
  if (isThursday) {
    const occurrence = getWeekdayOccurrenceInMonth(date);
    if (occurrence === 2 || occurrence === 4) {
      return 9 * 60;
    }
  }
  return 8 * 60;
}

export function formatMinutesToTime(totalMinutes: number): string {
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  const hh = String(hours).padStart(2, "0");
  const mm = String(minutes).padStart(2, "0");
  return `${hh}${mm}`;
}

export function normalizeDateOnly(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, 10);
}

export function toLocalDateOnly(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function isAvailableOnDate(unavailableUntil: string | undefined, date: Date): boolean {
  const normalized = normalizeDateOnly(unavailableUntil);
  if (!normalized) return true;
  // Compare on the local calendar date. Using toISOString() here would convert
  // to UTC and shift the day backwards in negative-offset timezones (e.g. PST),
  // producing an off-by-one on the OR date and on availability checks.
  const dateOnly = toLocalDateOnly(date);
  return normalized <= dateOnly;
}

function getWeekdayOccurrenceInMonth(date: Date): number {
  const dayOfWeek = date.getDay();
  const dayOfMonth = date.getDate();
  let count = 0;
  for (let d = 1; d <= dayOfMonth; d += 1) {
    const current = new Date(date.getFullYear(), date.getMonth(), d);
    if (current.getDay() === dayOfWeek) {
      count += 1;
    }
  }
  return count;
}

/**
 * What the apps suggest for a patient who can't come for more than a year:
 * at that range they are better off the waitlist than held on it.
 */
export const UNAVAILABLE_LIMIT_ADVICE =
  "Consider removing this patient from your waitlist and rebooking them when they are ready to proceed with surgery.";

/** The latest unavailable-until date the apps accept: a year from `today`. */
export function unavailableLimitISO(today: Date = new Date()): string {
  const limit = new Date(today);
  limit.setFullYear(limit.getFullYear() + 1);
  return toLocalDateOnly(limit);
}

/** Whether an unavailable-until date is more than a year from `today`. */
export function isUnavailableBeyondLimit(
  unavailableUntil: string | undefined,
  today: Date = new Date()
): boolean {
  const normalized = normalizeDateOnly(unavailableUntil);
  return Boolean(normalized) && normalized! > unavailableLimitISO(today);
}

/** Whole calendar days from one YYYY-MM-DD date to another (negative if earlier). */
export function daysBetween(fromISO: string, toISO: string): number {
  const from = new Date(`${fromISO}T00:00:00`);
  const to = new Date(`${toISO}T00:00:00`);
  // Rounded, so a daylight-saving change in between doesn't cost a day.
  return Math.round((to.getTime() - from.getTime()) / 86_400_000);
}

/**
 * Time to target on a given day. The waitlist's figure is as of the day the
 * list was produced (`listDateISO`); every day after that takes one off it, so
 * on an OR date five weeks later a patient 7 days from target is 28 days over.
 */
export function timeToTargetOn(
  timeToTargetDays: number,
  listDateISO: string,
  onDateISO: string
): number {
  if (!listDateISO || !onDateISO) return timeToTargetDays;
  return timeToTargetDays - daysBetween(listDateISO, onDateISO);
}

/** "28 days overdue", "due that day", "1 day to target". */
export function timeToTargetPhrase(days: number): string {
  if (days < 0) return `${-days} ${days === -1 ? "day" : "days"} overdue`;
  if (days === 0) return "due that day";
  return `${days} ${days === 1 ? "day" : "days"} to target`;
}
