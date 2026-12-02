/**
 * Timezone-aware calendar date helpers.
 *
 * All helpers operate on plain `YYYY-MM-DD` calendar dates. They never depend
 * on the host's local timezone unless a timeZone is explicitly requested, and
 * day arithmetic is performed at UTC noon so no DST edge can shift a date.
 */

const DATE_STRING_RE = /^\d{4}-\d{2}-\d{2}$/;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Format a Date as `YYYY-MM-DD` in the given IANA timezone (defaults to the
 * host timezone when omitted). If the provided timeZone is invalid and
 * `Intl.DateTimeFormat` throws, gracefully fall back to UTC instead of
 * propagating the error.
 */
export function formatDateInTimezone(date: Date, timeZone?: string): string {
  const format = (tz?: string): string => {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(date);
    const part = (type: Intl.DateTimeFormatPartTypes): string =>
      parts.find((p) => p.type === type)?.value ?? "";
    return `${part("year")}-${part("month")}-${part("day")}`;
  };

  try {
    return format(timeZone);
  } catch {
    // Invalid timeZone (e.g. "Not/AZone") — degrade to UTC, never throw.
    return format("UTC");
  }
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year: number, month: number): number {
  const table = [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return table[month - 1] ?? 0;
}

/**
 * Strictly validate a `YYYY-MM-DD` string: exact shape AND a real calendar
 * date (rejects `2026-02-31`, `2026-13-01`, `../etc`, `2026-1-1`, ...).
 */
export function isValidDateString(value: string): boolean {
  if (typeof value !== "string" || !DATE_STRING_RE.test(value)) return false;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  if (month < 1 || month > 12 || day < 1) return false;
  return day <= daysInMonth(year, month);
}

/**
 * Add (or subtract, with a negative delta) whole days to a `YYYY-MM-DD`
 * string using UTC-noon arithmetic and return a new `YYYY-MM-DD` string.
 * Throws on invalid input dates or non-integer deltas.
 */
export function addDaysToDateString(dateStr: string, deltaDays: number): string {
  if (!isValidDateString(dateStr)) {
    throw new Error(`Invalid date string "${dateStr}": expected a real YYYY-MM-DD calendar date`);
  }
  if (!Number.isInteger(deltaDays)) {
    throw new Error(`deltaDays must be an integer, got: ${deltaDays}`);
  }
  const year = Number(dateStr.slice(0, 4));
  const month = Number(dateStr.slice(5, 7));
  const day = Number(dateStr.slice(8, 10));

  // UTC noon keeps the arithmetic far from any midnight/DST boundary.
  const base = new Date(Date.UTC(year, month - 1, day, 12, 0, 0, 0));
  // Date.UTC maps years 0-99 onto 1900-1999; restore the literal year.
  if (year >= 0 && year <= 99) base.setUTCFullYear(year);
  const shifted = new Date(base.getTime() + deltaDays * MS_PER_DAY);
  if (!Number.isFinite(shifted.getTime())) {
    throw new Error(`Date arithmetic out of range for "${dateStr}" + ${deltaDays} days`);
  }
  const y = String(shifted.getUTCFullYear()).padStart(4, "0");
  const m = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const d = String(shifted.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}
