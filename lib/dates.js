// Calendar helpers. Dates are plain YYYY-MM-DD strings, handled in UTC.

export const DAY = 86400000;

export function toDate(iso) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(iso))) return null;
  const date = new Date(`${iso}T00:00:00Z`);
  return Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== iso ? null : date;
}

export const iso = (date) => date.toISOString().slice(0, 10);
export const today = () => iso(new Date());
export const addDays = (isoDate, n) => iso(new Date(toDate(isoDate).getTime() + n * DAY));
export const weekday = (isoDate) => toDate(isoDate).getUTCDay(); // 0 Sunday .. 6 Saturday
export const isWeekend = (isoDate) => [0, 6].includes(weekday(isoDate));

export function* eachDay(start, end) {
  for (let d = start; d <= end; d = addDays(d, 1)) yield d;
}

// The next date with this weekday (1 Monday .. 5 Friday), at least `minDays` from today.
export function nextWeekday(day, minDays) {
  let d = addDays(today(), minDays);
  while (weekday(d) !== day) d = addDays(d, 1);
  return d;
}

export function formatDate(isoDate) {
  return toDate(isoDate).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}

// Easter Sunday (anonymous Gregorian algorithm).
function easter(year) {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

// Acme's public holidays. A sample list, the same every year.
export function holidays(year) {
  const e = easter(year);
  return [
    { date: `${year}-01-01`, name: "New Year's Day" },
    { date: `${year}-03-12`, name: "Founders' Day" },
    { date: addDays(e, -2), name: 'Good Friday' },
    { date: addDays(e, 1), name: 'Easter Monday' },
    { date: `${year}-05-01`, name: 'Labour Day' },
    { date: `${year}-12-24`, name: 'Christmas Eve' },
    { date: `${year}-12-25`, name: 'Christmas Day' },
    { date: `${year}-12-31`, name: "New Year's Eve" },
  ].sort((x, y) => x.date.localeCompare(y.date));
}

export function holidayOn(isoDate) {
  return holidays(Number(isoDate.slice(0, 4))).find((h) => h.date === isoDate) ?? null;
}

export function workingDaysBetween(start, end) {
  let n = 0;
  for (const d of eachDay(start, end)) if (!isWeekend(d) && !holidayOn(d)) n += 1;
  return n;
}
