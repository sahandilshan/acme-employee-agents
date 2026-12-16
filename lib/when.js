// Reads date ranges out of a sentence, for the keyword router: "March 10 to 14", "10-14 March",
// "2027-03-10 to 2027-03-14", "on 3 May". A date without a year means its next occurrence.

import { today } from './dates.js';

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MONTH = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const DAY = '(\\d{1,2})(?:st|nd|rd|th)?';
const TO = '\\s*(?:to|until|till|through|-|–|and)\\s*';

const monthIndex = (word) => MONTHS.indexOf(word.slice(0, 3).toLowerCase());
const two = (n) => String(n).padStart(2, '0');

function nextOccurrence(month, day) {
  const now = today();
  let year = Number(now.slice(0, 4));
  if (`${year}-${two(month + 1)}-${two(day)}` < now) year += 1;
  return `${year}-${two(month + 1)}-${two(day)}`;
}

function withEndAfterStart(start, end) {
  if (end >= start) return { start, end };
  return { start, end: `${Number(end.slice(0, 4)) + 1}${end.slice(4)}` };
}

export function findRange(text) {
  const s = String(text);
  let m = s.match(/(\d{4}-\d{2}-\d{2})(?:\s*(?:to|until|-|–|and)\s*(\d{4}-\d{2}-\d{2}))?/i);
  if (m) return { start: m[1], end: m[2] ?? m[1] };

  // March 10 to March 14 | March 10 to 14
  m = s.match(new RegExp(`${MONTH}\\s+${DAY}(?:${TO}(?:${MONTH}\\s+)?${DAY})?`, 'i'));
  if (m) {
    const startMonth = monthIndex(m[1]);
    const start = nextOccurrence(startMonth, Number(m[2]));
    if (!m[4]) return { start, end: start };
    const endMonth = m[3] ? monthIndex(m[3]) : startMonth;
    return withEndAfterStart(start, `${start.slice(0, 4)}-${two(endMonth + 1)}-${two(Number(m[4]))}`);
  }

  // 10 March to 14 March | 10 to 14 March | 10-14 March
  m = s.match(new RegExp(`${DAY}(?:\\s+${MONTH})?(?:${TO}${DAY})?\\s+${MONTH}`, 'i'));
  if (m) {
    const endMonth = monthIndex(m[4]);
    const startMonth = m[2] ? monthIndex(m[2]) : endMonth;
    const start = nextOccurrence(startMonth, Number(m[1]));
    if (!m[3]) return { start, end: start };
    return withEndAfterStart(start, `${start.slice(0, 4)}-${two(endMonth + 1)}-${two(Number(m[3]))}`);
  }
  return null;
}

export function findMonth(text) {
  const m = String(text).match(new RegExp(`\\b${MONTH}\\b`, 'i'));
  return m ? monthIndex(m[1]) + 1 : null;
}
