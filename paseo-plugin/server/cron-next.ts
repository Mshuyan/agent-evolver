const minuteMs = 60_000;
const dayMs = 24 * 60 * minuteMs;
const monthNames = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const dayNames = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

function field(text: string, min: number, max: number, label: string, names?: readonly string[], sundaySeven = false) {
  const values = new Set<number>();
  function number(token: string): number {
    const name = names?.indexOf(token.toLowerCase()) ?? -1;
    const value = name >= 0 ? name + min : /^\d+$/.test(token) ? Number(token) : NaN;
    if (!Number.isInteger(value) || value < min || value > max) throw new Error("无效的 cron " + label);
    return value;
  }
  for (const item of text.split(",")) {
    const [range, stepToken, extra] = item.split("/");
    const step = stepToken === undefined ? 1 : /^\d+$/.test(stepToken) ? Number(stepToken) : NaN;
    if (extra !== undefined || !range || !Number.isSafeInteger(step) || step <= 0) throw new Error("无效的 cron " + label);
    const [start, end, excess] = range.split("-");
    if (!start || excess !== undefined) throw new Error("无效的 cron " + label);
    const first = range === "*" ? min : number(start);
    const last = range === "*" || (end === undefined && stepToken !== undefined) ? max : end === undefined ? first : number(end);
    if (first > last) throw new Error("无效的 cron " + label);
    for (let value = first; value <= last; value += step) values.add(sundaySeven && value === 7 ? 0 : value);
  }
  return { values, wildcard: text.startsWith("*") };
}

function wallTime(fmt: Intl.DateTimeFormat, time: number): number {
  const parts = fmt.formatToParts(time);
  const get = (key: Intl.DateTimeFormatPartTypes) => Number(parts.find((part) => part.type === key)?.value);
  return Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
}

/** Schedule matching is wall-clock based. Gaps have no run; repeated minutes have two real instants. */
export function createCronSchedule(expression: string, timezone: string): (after: number) => number | null {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) throw new Error("定时表达式必须有 5 段");
  const minute = field(fields[0]!, 0, 59, "分钟");
  const hour = field(fields[1]!, 0, 23, "小时");
  const date = field(fields[2]!, 1, 31, "日期");
  const month = field(fields[3]!, 1, 12, "月份", monthNames);
  const weekday = field(fields[4]!, 0, 7, "星期", dayNames, true);
  let fmt: Intl.DateTimeFormat;
  try {
    fmt = new Intl.DateTimeFormat("en-GB", {
      timeZone: timezone, calendar: "gregory", numberingSystem: "latn", hourCycle: "h23",
      year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric",
    });
  } catch { throw new Error("无效的定时时区"); }
  const times = [...hour.values].sort((a, b) => a - b).flatMap((h) =>
    [...minute.values].sort((a, b) => a - b).map((m) => (h * 60 + m) * minuteMs));
  return (after) => {
    if (!Number.isFinite(after)) return null;
    const localDay = Math.floor(wallTime(fmt, after) / dayMs) * dayMs;
    // Search calendar days rather than formatting every minute during sparse schedules.
    // Nine years covers the longest Gregorian leap-day gap around century boundaries.
    const limit = localDay + 366 * 9 * dayMs;
    let next = Infinity;
    for (let day = localDay - dayMs; day < limit && day - 36 * 60 * minuteMs < next; day += dayMs) {
      const calendar = new Date(day);
      if (!month.values.has(calendar.getUTCMonth() + 1)) continue;
      const dom = date.values.has(calendar.getUTCDate());
      const dow = weekday.values.has(calendar.getUTCDay());
      if (date.wildcard || weekday.wildcard ? !dom || !dow : !dom && !dow) continue;
      const offsets = new Set<number>();
      // Sample on both sides of a transition and round-trip every actual candidate.
      for (let hours = -36; hours <= 48; hours += 6) {
        const sample = day + hours * 60 * minuteMs;
        offsets.add(wallTime(fmt, sample) - sample);
      }
      for (const offset of offsets) {
        for (const time of times) {
          const local = day + time;
          const candidate = local - offset;
          if (candidate <= after) continue;
          if (candidate >= next) break;
          if (wallTime(fmt, candidate) === local) {
            next = candidate;
            break;
          }
        }
      }
    }
    return Number.isFinite(next) ? next : null;
  };
}
