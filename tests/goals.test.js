'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { MailPulseStore } = require('../bridge/store');
const { createDefaultConfig } = require('../bridge/config');
const { getLocalDateKey, getPreviousDateKey, evaluateGoalReminder } = require('../bridge/goals');
const { buildGoalRecapPayload } = require('../bridge/teams-notifier');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'mailpulse-goals-test-'));
}

test('goals CRUD, linked-email auto-completion on done and replied, carry-over dedupe, and scorecard', () => {
  const dir = makeTempDir();
  try {
    const store = new MailPulseStore(dir, { saveDebounceMs: 10 });
    const config = createDefaultConfig();
    const now = new Date(2026, 11, 29, 14, 0, 0).getTime();
    const today = getLocalDateKey(now);
    const yesterday = getPreviousDateKey(today);

    // Sync two important emails
    store.upsertProfileBatch(
      { profileId: 'p1', name: 'Work', color: '#6366f1' },
      [
        { convId: 'e1', sender: 'Client A', subject: 'RFP sizing', preview: 'Please confirm?', unread: true },
        { convId: 'e2', sender: 'Client B', subject: 'SSO design', preview: 'Could you review?', unread: true },
      ],
      config,
      { now }
    );

    // Add yesterday unfinished goal + duplicate already in today + manual goal + two linked goals
    store.addGoal({ text: 'Finish AWS diagram', date: yesterday }, now - 86400000);
    store.addGoal({ text: 'Reply to Client A', linkedEmailId: 'p1::e1' }, now);
    store.addGoal({ text: 'Reply to Client B', linkedEmailId: 'p1::e2' }, now);
    const manualRes = store.addGoal({ text: 'Review Terraform PR' }, now);
    assert.equal(manualRes.ok, true);

    const snap1 = store.getSnapshot(config, now);
    assert.equal(snap1.goalScorecard.goalsTotal, 3);
    assert.equal(snap1.goalScorecard.goalsDone, 0);
    assert.equal(snap1.goalScorecard.yesterdayPendingCount, 1);
    assert.equal(snap1.goalScorecard.repliedToday, 0);
    assert.equal(snap1.goalScorecard.pendingReplies, 2);
    assert.equal(snap1.goalScorecard.allAchieved, false);

    // Marking e1 done auto-completes linked goal
    store.applyEmailAction('p1::e1', 'done', {}, now + 1000);
    // Replying to e2 in Outlook auto-completes linked goal
    store.upsertProfileBatch(
      { profileId: 'p1', name: 'Work', color: '#6366f1' },
      [{ convId: 'e2', sender: 'Client B', subject: 'SSO design', preview: 'Could you review?', unread: false, replied: true }],
      config,
      { now: now + 2000 }
    );

    const snap2 = store.getSnapshot(config, now + 3000);
    assert.equal(snap2.goalScorecard.goalsDone, 2);
    assert.equal(snap2.goalScorecard.repliedToday, 2);
    assert.equal(snap2.goalScorecard.pendingReplies, 0);

    // Toggle manual goal complete -> all achieved!
    store.applyGoalAction(manualRes.goal.id, 'toggle', now + 4000);
    const snap3 = store.getSnapshot(config, now + 5000);
    assert.equal(snap3.goalScorecard.goalsDone, 3);
    assert.equal(snap3.goalScorecard.allAchieved, true);

    // Carry over yesterday's unfinished goal once (second call dedupes)
    const carry1 = store.carryOverYesterdayGoals(now + 6000);
    assert.equal(carry1.carriedCount, 1);
    const carry2 = store.carryOverYesterdayGoals(now + 7000);
    assert.equal(carry2.carriedCount, 0);
    assert.equal(store.getSnapshot(config, now + 7000).goalScorecard.goalsTotal, 4);

    // Delete carried goal
    store.applyGoalAction(carry1.goals[0].id, 'delete', now + 8000);
    assert.equal(store.getSnapshot(config, now + 8000).goalScorecard.goalsTotal, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('evaluateGoalReminder schedules workday check-ins and once-per-day EOD recap separately for UI and Teams', () => {
  const cfg = {
    goals: {
      enabled: true,
      reminderIntervalMinutes: 120,
      endOfDayTime: '17:30',
      workdayStartHour: 9,
      workdayEndHour: 20,
    },
  };
  const morning = new Date(2026, 11, 29, 10, 0, 0).getTime();
  const eod = new Date(2026, 11, 29, 17, 35, 0).getTime();
  const date = getLocalDateKey(morning);
  const scorecard = { date, goalsTotal: 2, goalsDone: 1, goalsPending: 1, goalsPct: 50, repliedToday: 3, pendingReplies: 1, allAchieved: false };

  // Workday check-in due immediately when never reminded
  const r1 = evaluateGoalReminder({}, scorecard, cfg, morning, 'ui');
  assert.equal(r1.kind, 'checkin');

  // Within 120m -> not due for UI, still due for Teams (independent meta)
  const metaUiDone = { lastRemindedAt: morning };
  assert.equal(evaluateGoalReminder(metaUiDone, scorecard, cfg, morning + 60 * 60000, 'ui'), null);
  assert.equal(evaluateGoalReminder(metaUiDone, scorecard, cfg, morning + 60 * 60000, 'teams').kind, 'checkin');

  // After EOD time -> EOD recap fires once per day per channel
  const eodUi = evaluateGoalReminder(metaUiDone, scorecard, cfg, eod, 'ui');
  assert.equal(eodUi.kind, 'eod');
  const metaEodSent = { ...metaUiDone, eodSentDate: date, lastRemindedAt: eod };
  assert.equal(evaluateGoalReminder(metaEodSent, scorecard, cfg, eod + 5 * 60000, 'ui'), null);
  assert.equal(evaluateGoalReminder(metaEodSent, scorecard, cfg, eod + 5 * 60000, 'teams').kind, 'eod');
});

test('buildGoalRecapPayload produces valid Adaptive Card and simple_json payloads', () => {
  const scorecard = { date: '2026-12-29', goalsTotal: 2, goalsDone: 1, goalsPending: 1, goalsPct: 50, repliedToday: 4, pendingReplies: 1, allAchieved: false };
  const goals = [
    { text: 'Send RFP deck', done: true },
    { text: 'Review SSO architecture', done: false },
  ];
  const pending = [{ profileName: 'Client A', sender: 'Priya', subject: 'Sizing question' }];

  const card = buildGoalRecapPayload(scorecard, goals, pending, 'adaptive_card', { kind: 'eod' });
  assert.equal(card.type, 'message');
  assert.equal(card.attachments[0].content.version, '1.4');
  const serialized = JSON.stringify(card);
  assert.ok(serialized.includes('END-OF-DAY RECAP'));
  assert.ok(serialized.includes('Send RFP deck'));
  assert.ok(serialized.includes('Sizing question'));

  const simple = buildGoalRecapPayload(scorecard, goals, pending, 'simple_json', { kind: 'checkin' });
  assert.equal(simple.goalsDone, 1);
  assert.equal(simple.repliedToday, 4);
  assert.ok(simple.text.includes('DAILY GOALS CHECK-IN'));
});
