'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  inferDateOrderFromMessages,
  parseReceivedTime,
  formatReceivedDisplay,
  isEmailTooOld,
} = require('../bridge/time-parser');

// Fixed local reference: Wednesday, December 30, 2026 at 19:00 local time
const NOW = new Date(2026, 11, 30, 19, 0, 0, 0).getTime();

test('inferDateOrderFromMessages distinguishes US MDY and European DMY batches', () => {
  const usBatch = [
    { timeText: '3:01 PM' },
    { timeText: 'Mon 12/21' },
    { timeText: '10/26/2026' },
  ];
  assert.equal(inferDateOrderFromMessages(usBatch), 'MDY');

  const euBatch = [
    { timeText: '18:55' },
    { timeText: 'Tue 15:51' },
    { timeText: 'Wed 23/12' },
    { timeText: 'Mon 21/12' },
  ];
  assert.equal(inferDateOrderFromMessages(euBatch), 'DMY');

  const clock24Only = [
    { timeText: '18:55' },
    { timeText: 'Mon 11:35' },
  ];
  assert.equal(inferDateOrderFromMessages(clock24Only), 'DMY');
});

test('parseReceivedTime handles relative, clock-only, midnight rollover, weekday+time, and ISO formats', () => {
  const justNow = parseReceivedTime('just now', NOW);
  assert.equal(justNow.receivedAt, NOW);
  assert.equal(justNow.hasExactTime, true);
  assert.equal(justNow.receivedDisplay, 'Today, 7:00 PM');

  const minsAgo = parseReceivedTime('15m ago', NOW);
  assert.equal(minsAgo.receivedAt, NOW - 15 * 60000);
  assert.equal(minsAgo.hasExactTime, true);

  const todayTime = parseReceivedTime('3:01 PM', NOW);
  const td = new Date(todayTime.receivedAt);
  assert.equal(td.getFullYear(), 2026);
  assert.equal(td.getMonth(), 11);
  assert.equal(td.getDate(), 30);
  assert.equal(td.getHours(), 15);
  assert.equal(td.getMinutes(), 1);
  assert.equal(todayTime.receivedDisplay, 'Today, 3:01 PM');

  // 11:45 PM when NOW is 7:00 PM must roll back to yesterday (Dec 29)
  const rollover = parseReceivedTime('11:45 PM', NOW);
  const rd = new Date(rollover.receivedAt);
  assert.equal(rd.getDate(), 29);
  assert.equal(rd.getHours(), 23);
  assert.equal(rollover.receivedDisplay, 'Yesterday, 11:45 PM');

  // 24-hour clock
  const clock24 = parseReceivedTime('18:55', NOW);
  assert.equal(new Date(clock24.receivedAt).getHours(), 18);
  assert.equal(clock24.receivedDisplay, 'Today, 6:55 PM');

  // Weekday + time
  const tueTime = parseReceivedTime('Tue 6:11 PM', NOW);
  const tt = new Date(tueTime.receivedAt);
  assert.equal(tt.getDate(), 29);
  assert.equal(tt.getHours(), 18);
  assert.equal(tt.getMinutes(), 11);
  assert.equal(tueTime.receivedDisplay, 'Yesterday, 6:11 PM');

  const mon24 = parseReceivedTime('Mon 11:35', NOW);
  const mt = new Date(mon24.receivedAt);
  assert.equal(mt.getDate(), 28);
  assert.equal(mt.getHours(), 11);
  assert.equal(mon24.receivedDisplay, 'Mon, Dec 28 · 11:35 AM');

  // Yesterday
  const yest = parseReceivedTime('Yesterday', NOW);
  assert.equal(new Date(yest.receivedAt).getDate(), 29);
  assert.equal(yest.hasExactTime, false);
  assert.equal(yest.receivedDisplay, 'Yesterday');

  // timeTitle preferred over abbreviated timeText
  const withTitle = parseReceivedTime('Tue 6:11 PM', NOW, {
    timeTitle: 'Tuesday, December 29, 2026 6:11 PM',
  });
  assert.equal(new Date(withTitle.receivedAt).getDate(), 29);
  assert.equal(withTitle.hasExactTime, true);

  // ISO datetime with Z
  const iso = parseReceivedTime('2:00 PM', NOW, { timeTitle: '2026-12-30T10:00:00Z' });
  assert.equal(iso.receivedAt, Date.parse('2026-12-30T10:00:00Z'));
  assert.equal(iso.hasExactTime, true);
});

test('parseReceivedTime resolves numeric MDY/DMY dates accurately using >12 rule and weekday disambiguation', () => {
  // Unambiguous MDY: Mon 12/21
  const mdy1 = parseReceivedTime('Mon 12/21', NOW, { dateOrder: 'DMY' });
  assert.equal(new Date(mdy1.receivedAt).getMonth(), 11);
  assert.equal(new Date(mdy1.receivedAt).getDate(), 21);
  assert.equal(mdy1.hasExactTime, false);

  // Unambiguous DMY: Wed 23/12
  const dmy1 = parseReceivedTime('Wed 23/12', NOW, { dateOrder: 'MDY' });
  assert.equal(new Date(dmy1.receivedAt).getMonth(), 11);
  assert.equal(new Date(dmy1.receivedAt).getDate(), 23);

  // Ambiguous numeric date disambiguated by weekday: Dec 7, 2026 is Monday; Jul 12, 2026 is Sunday
  const ambig = parseReceivedTime('Mon 12/7', NOW, { dateOrder: 'DMY' });
  assert.equal(new Date(ambig.receivedAt).getMonth(), 11);
  assert.equal(new Date(ambig.receivedAt).getDate(), 7);

  // Full date: 10/7/2026
  const fullMdy = parseReceivedTime('10/7/2026', NOW, { dateOrder: 'MDY' });
  assert.equal(new Date(fullMdy.receivedAt).getMonth(), 9);
  assert.equal(new Date(fullMdy.receivedAt).getDate(), 7);

  const fullDmy = parseReceivedTime('10/7/2026', NOW, { dateOrder: 'DMY' });
  assert.equal(new Date(fullDmy.receivedAt).getMonth(), 6);
  assert.equal(new Date(fullDmy.receivedAt).getDate(), 10);

  // Month name formats
  const monFirst = parseReceivedTime('Dec 29, 2026', NOW);
  assert.equal(new Date(monFirst.receivedAt).getMonth(), 11);
  assert.equal(new Date(monFirst.receivedAt).getDate(), 29);

  const dayFirst = parseReceivedTime('29 Dec', NOW);
  assert.equal(new Date(dayFirst.receivedAt).getMonth(), 11);
  assert.equal(new Date(dayFirst.receivedAt).getDate(), 29);
});

test('formatReceivedDisplay and isEmailTooOld behave as expected', () => {
  const prevYearTs = new Date(2025, 9, 7, 12, 0, 0, 0).getTime();
  assert.equal(formatReceivedDisplay(prevYearTs, '10/7/2025', NOW, false), 'Oct 7, 2025');
  assert.equal(formatReceivedDisplay(null, 'weird label', NOW, false), 'weird label');

  const fresh = { receivedAt: NOW - 2 * 3600000, firstSeenAt: NOW };
  const old = { receivedAt: NOW - 30 * 3600000, firstSeenAt: NOW };
  const fallbackOld = { receivedAt: null, firstSeenAt: NOW - 48 * 3600000 };

  assert.equal(isEmailTooOld(fresh, 24, NOW), false);
  assert.equal(isEmailTooOld(old, 24, NOW), true);
  assert.equal(isEmailTooOld(old, 0, NOW), false);
  assert.equal(isEmailTooOld(fallbackOld, 24, NOW), true);
});

test('inferDateOrderFromMessages honors defaultOrder DMY for ambiguous 1-12 dates with 12h AM/PM', () => {
  const ambiguous12h = [
    { timeText: '02/01/2027 9:30 AM' },
    { timeText: '05/01/2027 4:15 PM' },
  ];
  assert.equal(inferDateOrderFromMessages(ambiguous12h), 'MDY');
  assert.equal(inferDateOrderFromMessages(ambiguous12h, 'DMY'), 'DMY');

  // After both Jan 2 and Feb 1 are in the past, DMY resolves 02/01/2027 -> Jan 2, 2027
  const febNow = new Date(2027, 1, 10, 12, 0, 0, 0).getTime();
  const order = inferDateOrderFromMessages(ambiguous12h, 'DMY');
  const parsed = parseReceivedTime('02/01/2027 9:30 AM', febNow, { dateOrder: order });
  const d = new Date(parsed.receivedAt);
  assert.equal(d.getFullYear(), 2027);
  assert.equal(d.getMonth(), 0);
  assert.equal(d.getDate(), 2);
  assert.equal(d.getHours(), 9);
  assert.equal(d.getMinutes(), 30);

  // Unambiguous >12 date still overrides defaultOrder
  assert.equal(inferDateOrderFromMessages([{ timeText: '12/21/2026 9:30 AM' }], 'DMY'), 'MDY');
});

test('parseReceivedTime handles Today, Today 3:05 PM, Today, 3:05 PM, and Today at 15:05', () => {
  const bare = parseReceivedTime('Today', NOW);
  assert.equal(bare.hasExactTime, false);
  assert.equal(new Date(bare.receivedAt).getDate(), 30);
  assert.equal(bare.receivedDisplay, 'Today');

  const withTime = parseReceivedTime('Today 3:05 PM', NOW);
  assert.equal(withTime.hasExactTime, true);
  assert.equal(new Date(withTime.receivedAt).getDate(), 30);
  assert.equal(new Date(withTime.receivedAt).getHours(), 15);
  assert.equal(new Date(withTime.receivedAt).getMinutes(), 5);
  assert.equal(withTime.receivedDisplay, 'Today, 3:05 PM');

  const withComma = parseReceivedTime('Today, 3:05 PM', NOW);
  assert.equal(withComma.hasExactTime, true);
  assert.equal(withComma.receivedAt, withTime.receivedAt);

  const withAt24 = parseReceivedTime('Today at 15:05', NOW);
  assert.equal(withAt24.hasExactTime, true);
  assert.equal(withAt24.receivedAt, withTime.receivedAt);
});
