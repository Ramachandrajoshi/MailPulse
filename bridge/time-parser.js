'use strict';

const WEEKDAY_MAP = {
  sun: 0,
  sunday: 0,
  mon: 1,
  monday: 1,
  tue: 2,
  tues: 2,
  tuesday: 2,
  wed: 3,
  wednesday: 3,
  thu: 4,
  thur: 4,
  thurs: 4,
  thursday: 4,
  fri: 5,
  friday: 5,
  sat: 6,
  saturday: 6,
};

const MONTH_MAP = {
  jan: 0,
  january: 0,
  feb: 1,
  february: 1,
  mar: 2,
  march: 2,
  apr: 3,
  april: 3,
  may: 4,
  jun: 5,
  june: 5,
  jul: 6,
  july: 6,
  aug: 7,
  august: 7,
  sep: 8,
  sept: 8,
  september: 8,
  oct: 9,
  october: 9,
  nov: 10,
  november: 10,
  dec: 11,
  december: 11,
};

const SHORT_WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const FUTURE_GRACE_MS = 10 * 60 * 1000;
const DAY_FUTURE_GRACE_MS = 24 * 60 * 60 * 1000;

function normalizeYear(rawYear) {
  const y = Number(rawYear);
  if (!Number.isFinite(y)) return null;
  if (y < 100) return y >= 70 ? 1900 + y : 2000 + y;
  return y;
}

function parseClockTime(str) {
  if (!str) return null;
  const m = String(str).trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([ap]m)?$/i);
  if (!m) return null;
  let hour = Number(m[1]);
  const minute = Number(m[2]);
  const second = m[3] ? Number(m[3]) : 0;
  const mer = m[4] ? m[4].toLowerCase() : '';

  if (minute < 0 || minute > 59 || second < 0 || second > 59) return null;
  if (mer) {
    if (hour < 1 || hour > 12) return null;
    if (mer === 'am') hour = hour === 12 ? 0 : hour;
    else hour = hour === 12 ? 12 : hour + 12;
  } else if (hour < 0 || hour > 23) {
    return null;
  }
  return { hour, minute, second };
}

function isValidLocalDate(year, monthIdx, day) {
  if (!Number.isInteger(year) || !Number.isInteger(monthIdx) || !Number.isInteger(day)) return false;
  if (monthIdx < 0 || monthIdx > 11 || day < 1 || day > 31) return false;
  const d = new Date(year, monthIdx, day, 12, 0, 0, 0);
  return d.getFullYear() === year && d.getMonth() === monthIdx && d.getDate() === day;
}

function buildLocalMs(year, monthIdx, day, clock) {
  if (!isValidLocalDate(year, monthIdx, day)) return null;
  const hour = clock ? clock.hour : 12;
  const minute = clock ? clock.minute : 0;
  const second = clock ? clock.second : 0;
  const d = new Date(year, monthIdx, day, hour, minute, second, 0);
  return Number.isFinite(d.getTime()) ? d.getTime() : null;
}

function resolveNumericMonthDay(a, b, opts = {}) {
  const { year = null, weekday = null, now = Date.now(), dateOrder = 'MDY' } = opts;
  const nowDate = new Date(now);
  const baseYear = year !== null ? year : nowDate.getFullYear();

  const tryPair = (month1, day) => {
    const monthIdx = month1 - 1;
    if (year !== null) {
      const ts = buildLocalMs(year, monthIdx, day, opts.clock || null);
      if (ts === null) return null;
      return { year, monthIdx, day, ts, matchesWeekday: weekday === null || new Date(ts).getDay() === weekday };
    }
    let candidateYear = baseYear;
    let ts = buildLocalMs(candidateYear, monthIdx, day, opts.clock || null);
    if (ts !== null && ts > now + DAY_FUTURE_GRACE_MS) {
      candidateYear = baseYear - 1;
      ts = buildLocalMs(candidateYear, monthIdx, day, opts.clock || null);
    }
    if (ts === null) return null;
    return { year: candidateYear, monthIdx, day, ts, matchesWeekday: weekday === null || new Date(ts).getDay() === weekday };
  };

  if (a > 12 && b <= 12) return tryPair(b, a);
  if (b > 12 && a <= 12) return tryPair(a, b);
  if (a > 12 && b > 12) return null;

  const mdy = tryPair(a, b);
  const dmy = tryPair(b, a);

  if (!mdy && !dmy) return null;
  if (mdy && !dmy) return mdy;
  if (dmy && !mdy) return dmy;

  // Weekday disambiguation for ambiguous dates like "Mon 12/7" vs "Thu 12/10"
  if (weekday !== null) {
    if (mdy.matchesWeekday && !dmy.matchesWeekday) return mdy;
    if (dmy.matchesWeekday && !mdy.matchesWeekday) return dmy;
  }

  // If year was given and only one interpretation is in the past, prefer the past date
  if (year !== null) {
    const mdyPast = mdy.ts <= now + DAY_FUTURE_GRACE_MS;
    const dmyPast = dmy.ts <= now + DAY_FUTURE_GRACE_MS;
    if (mdyPast && !dmyPast) return mdy;
    if (dmyPast && !mdyPast) return dmy;
  }

  return dateOrder === 'DMY' ? dmy : mdy;
}

function inferDateOrderFromMessages(messages, defaultOrder = 'MDY') {
  const fallback = defaultOrder === 'DMY' ? 'DMY' : 'MDY';
  if (!Array.isArray(messages) || messages.length === 0) return fallback;

  let dmyScore = 0;
  let mdyScore = 0;
  let sawDmyDate = false;
  let sawMdyDate = false;
  let saw24h = false;
  let saw12h = false;

  const numericDateRe = /\b(\d{1,2})[\/.\-](\d{1,2})(?:[\/.\-](\d{2,4}))?\b/g;
  const time24Re = /\b([01]?\d|2[0-3]):([0-5]\d)\b(?!\s*[ap]m\b)/gi;
  const time12Re = /\b\d{1,2}:\d{2}\s*[ap]m\b/i;

  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    const samples = [msg.timeText, msg.timeTitle].filter(Boolean);
    for (const raw of samples) {
      const text = String(raw).trim();
      if (!text) continue;

      // Skip ISO YYYY-MM-DD when scoring numeric day/month order
      const withoutIso = text.replace(/\b\d{4}-\d{2}-\d{2}\b/g, ' ');
      let m;
      numericDateRe.lastIndex = 0;
      while ((m = numericDateRe.exec(withoutIso)) !== null) {
        const a = Number(m[1]);
        const b = Number(m[2]);
        if (a > 12 && b >= 1 && b <= 12) {
          dmyScore += 10;
          sawDmyDate = true;
        } else if (b > 12 && a >= 1 && a <= 12) {
          mdyScore += 10;
          sawMdyDate = true;
        }
      }

      time24Re.lastIndex = 0;
      if (time24Re.test(text)) {
        dmyScore += 1;
        saw24h = true;
      }
      if (time12Re.test(text)) {
        saw12h = true;
      }
    }
  }

  if (sawDmyDate && !sawMdyDate) return 'DMY';
  if (sawMdyDate && !sawDmyDate) return 'MDY';
  if (dmyScore > mdyScore) return 'DMY';
  if (saw12h && !saw24h && dmyScore === 0) return fallback;
  return fallback;
}

function parseSingleTimestamp(raw, now, dateOrder) {
  const cleaned = String(raw || '')
    .replace(/\u00a0/g, ' ')
    .replace(/,/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;

  const nowDate = new Date(now);
  const lower = cleaned.toLowerCase();

  // 1. "just now"
  if (lower === 'just now') {
    return { receivedAt: now, hasExactTime: true };
  }

  // 2. Relative: "5m ago", "2 hrs ago", "3 days ago"
  const relMatch = lower.match(/^(\d{1,3})\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)\s+ago$/);
  if (relMatch) {
    const qty = Number(relMatch[1]);
    const unit = relMatch[2];
    const mult = unit.startsWith('m') ? 60000 : unit.startsWith('h') ? 3600000 : 86400000;
    return { receivedAt: now - qty * mult, hasExactTime: !unit.startsWith('d') };
  }

  // 3. ISO 8601 date / datetime (e.g. "2026-12-29", "2026-12-29T18:11:00Z", "2026-12-29 18:11")
  const isoFull = cleaned.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T\s](\d{1,2}:\d{2}(?::\d{2})?(?:\s*[ap]m)?)(Z|[+-]\d{2}:?\d{2})?)?$/i);
  if (isoFull) {
    const year = Number(isoFull[1]);
    const monthIdx = Number(isoFull[2]) - 1;
    const day = Number(isoFull[3]);
    const timePart = isoFull[4];
    const tzPart = isoFull[5];
    if (tzPart) {
      const parsed = Date.parse(cleaned.replace(/\s+/, 'T'));
      if (Number.isFinite(parsed)) return { receivedAt: parsed, hasExactTime: true };
    }
    const clock = timePart ? parseClockTime(timePart) : null;
    const ts = buildLocalMs(year, monthIdx, day, clock);
    if (ts !== null) return { receivedAt: ts, hasExactTime: Boolean(clock) };
  }

  // 4. "Today" (with optional time)
  const todayMatch = lower.match(/^today(?:\s+(?:at\s+)?(\d{1,2}:\d{2}(?::\d{2})?\s*(?:[ap]m)?))?$/i);
  if (todayMatch) {
    const d = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate(), 12, 0, 0, 0);
    const clock = todayMatch[1] ? parseClockTime(todayMatch[1]) : null;
    if (clock) d.setHours(clock.hour, clock.minute, clock.second, 0);
    return { receivedAt: d.getTime(), hasExactTime: Boolean(clock) };
  }

  // 4b. "Yesterday" (with optional time)
  const yestMatch = lower.match(/^yesterday(?:\s+(?:at\s+)?(\d{1,2}:\d{2}(?::\d{2})?\s*(?:[ap]m)?))?$/i);
  if (yestMatch) {
    const d = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() - 1, 12, 0, 0, 0);
    const clock = yestMatch[1] ? parseClockTime(yestMatch[1]) : null;
    if (clock) d.setHours(clock.hour, clock.minute, clock.second, 0);
    return { receivedAt: d.getTime(), hasExactTime: Boolean(clock) };
  }

  // 5. Time only: "3:01 PM", "9:07 AM", "18:55"
  const clockOnly = parseClockTime(cleaned);
  if (clockOnly) {
    const d = new Date(
      nowDate.getFullYear(),
      nowDate.getMonth(),
      nowDate.getDate(),
      clockOnly.hour,
      clockOnly.minute,
      clockOnly.second,
      0
    );
    if (d.getTime() > now + FUTURE_GRACE_MS) {
      d.setDate(d.getDate() - 1);
    }
    return { receivedAt: d.getTime(), hasExactTime: true };
  }

  // 6. Optional leading weekday token
  const wdRe = /^(sun|sunday|mon|monday|tue|tues|tuesday|wed|wednesday|thu|thur|thurs|thursday|fri|friday|sat|saturday)\b\s*(.*)$/i;
  const wdMatch = cleaned.match(wdRe);
  const weekday = wdMatch ? WEEKDAY_MAP[wdMatch[1].toLowerCase()] : null;
  const rest = wdMatch ? wdMatch[2].trim() : cleaned;

  // 6a. Weekday only (e.g. "Tue", "Monday")
  if (weekday !== null && !rest) {
    let diff = (nowDate.getDay() - weekday + 7) % 7;
    if (diff === 0) diff = 7;
    const d = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() - diff, 12, 0, 0, 0);
    return { receivedAt: d.getTime(), hasExactTime: false };
  }

  // 6b. Weekday + time (e.g. "Tue 6:11 PM", "Mon 11:35")
  if (weekday !== null) {
    const wdClock = parseClockTime(rest);
    if (wdClock) {
      let diff = (nowDate.getDay() - weekday + 7) % 7;
      let d = new Date(
        nowDate.getFullYear(),
        nowDate.getMonth(),
        nowDate.getDate() - diff,
        wdClock.hour,
        wdClock.minute,
        wdClock.second,
        0
      );
      if (d.getTime() > now + FUTURE_GRACE_MS) {
        d.setDate(d.getDate() - 7);
      }
      return { receivedAt: d.getTime(), hasExactTime: true };
    }
  }

  // 7. Numeric date (with optional leading weekday and optional trailing time)
  const numMatch = rest.match(/^(\d{1,2})[\/.\-](\d{1,2})(?:[\/.\-](\d{2,4}))?(?:\s+(?:at\s+)?(\d{1,2}:\d{2}(?::\d{2})?\s*(?:[ap]m)?))?$/i);
  if (numMatch) {
    const a = Number(numMatch[1]);
    const b = Number(numMatch[2]);
    const year = numMatch[3] ? normalizeYear(numMatch[3]) : null;
    const clock = numMatch[4] ? parseClockTime(numMatch[4]) : null;
    const resolved = resolveNumericMonthDay(a, b, { year, weekday, now, dateOrder, clock });
    if (resolved) {
      return { receivedAt: resolved.ts, hasExactTime: Boolean(clock) };
    }
  }

  // 8. Month name first: "Dec 29", "December 29 2026 6:11 PM"
  const mdyText = rest.match(/^([a-z]{3,9})\s+(\d{1,2})(?:\s+(\d{2,4}))?(?:\s+(?:at\s+)?(\d{1,2}:\d{2}(?::\d{2})?\s*(?:[ap]m)?))?$/i);
  if (mdyText && Object.prototype.hasOwnProperty.call(MONTH_MAP, mdyText[1].toLowerCase())) {
    const monthIdx = MONTH_MAP[mdyText[1].toLowerCase()];
    const day = Number(mdyText[2]);
    const year = mdyText[3] ? normalizeYear(mdyText[3]) : null;
    const clock = mdyText[4] ? parseClockTime(mdyText[4]) : null;
    let useYear = year !== null ? year : nowDate.getFullYear();
    let ts = buildLocalMs(useYear, monthIdx, day, clock);
    if (year === null && ts !== null && ts > now + DAY_FUTURE_GRACE_MS) {
      useYear -= 1;
      ts = buildLocalMs(useYear, monthIdx, day, clock);
    }
    if (ts !== null) return { receivedAt: ts, hasExactTime: Boolean(clock) };
  }

  // 9. Day first with month name: "29 Dec", "29 December 2026 18:11"
  const dmyText = rest.match(/^(\d{1,2})\s+([a-z]{3,9})(?:\s+(\d{2,4}))?(?:\s+(?:at\s+)?(\d{1,2}:\d{2}(?::\d{2})?\s*(?:[ap]m)?))?$/i);
  if (dmyText && Object.prototype.hasOwnProperty.call(MONTH_MAP, dmyText[2].toLowerCase())) {
    const day = Number(dmyText[1]);
    const monthIdx = MONTH_MAP[dmyText[2].toLowerCase()];
    const year = dmyText[3] ? normalizeYear(dmyText[3]) : null;
    const clock = dmyText[4] ? parseClockTime(dmyText[4]) : null;
    let useYear = year !== null ? year : nowDate.getFullYear();
    let ts = buildLocalMs(useYear, monthIdx, day, clock);
    if (year === null && ts !== null && ts > now + DAY_FUTURE_GRACE_MS) {
      useYear -= 1;
      ts = buildLocalMs(useYear, monthIdx, day, clock);
    }
    if (ts !== null) return { receivedAt: ts, hasExactTime: Boolean(clock) };
  }

  return null;
}

function formatClock12h(date) {
  let h = date.getHours();
  const m = String(date.getMinutes()).padStart(2, '0');
  const suffix = h >= 12 ? 'PM' : 'AM';
  h = h % 12 || 12;
  return `${h}:${m} ${suffix}`;
}

function formatReceivedDisplay(receivedAt, timeText, now = Date.now(), hasExactTime = true) {
  if (!Number.isFinite(receivedAt)) {
    return String(timeText || '').trim();
  }
  const msgDate = new Date(receivedAt);
  const nowDate = new Date(now);

  const todayStart = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate()).getTime();
  const msgDayStart = new Date(msgDate.getFullYear(), msgDate.getMonth(), msgDate.getDate()).getTime();
  const dayDiff = Math.round((todayStart - msgDayStart) / 86400000);

  const clockStr = hasExactTime ? formatClock12h(msgDate) : '';
  const wd = SHORT_WEEKDAYS[msgDate.getDay()];
  const mon = SHORT_MONTHS[msgDate.getMonth()];
  const day = msgDate.getDate();
  const year = msgDate.getFullYear();

  if (dayDiff === 0) {
    return clockStr ? `Today, ${clockStr}` : 'Today';
  }
  if (dayDiff === 1) {
    return clockStr ? `Yesterday, ${clockStr}` : 'Yesterday';
  }
  if (year === nowDate.getFullYear()) {
    return clockStr ? `${wd}, ${mon} ${day} · ${clockStr}` : `${wd}, ${mon} ${day}`;
  }
  return clockStr ? `${mon} ${day}, ${year} · ${clockStr}` : `${mon} ${day}, ${year}`;
}

function parseReceivedTime(timeText, now = Date.now(), options = {}) {
  const rawTimeText = String(timeText || '').trim();
  const timeTitle = String(options.timeTitle || '').trim();
  const dateOrder = options.dateOrder === 'DMY' ? 'DMY' : 'MDY';

  let parsed = null;
  if (timeTitle) {
    parsed = parseSingleTimestamp(timeTitle, now, dateOrder);
  }
  if (!parsed && rawTimeText) {
    parsed = parseSingleTimestamp(rawTimeText, now, dateOrder);
  }

  if (!parsed) {
    return {
      receivedAt: null,
      hasExactTime: false,
      receivedDisplay: rawTimeText,
      rawTimeText,
    };
  }

  return {
    receivedAt: parsed.receivedAt,
    hasExactTime: parsed.hasExactTime,
    receivedDisplay: formatReceivedDisplay(parsed.receivedAt, rawTimeText, now, parsed.hasExactTime),
    rawTimeText,
  };
}

function isEmailTooOld(email, maxEmailAgeHours = 24, now = Date.now()) {
  const hours = Number(maxEmailAgeHours);
  if (!Number.isFinite(hours) || hours <= 0) return false;
  const ts = Number.isFinite(email?.receivedAt)
    ? email.receivedAt
    : (Number.isFinite(email?.firstSeenAt) ? email.firstSeenAt : null);
  if (ts === null) return false;
  return (now - ts) > hours * 3600000;
}

module.exports = {
  inferDateOrderFromMessages,
  parseReceivedTime,
  formatReceivedDisplay,
  isEmailTooOld,
};
