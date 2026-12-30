'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { MailPulseStore } = require('../bridge/store');
const { evaluateReminders } = require('../bridge/reminder-engine');
const { createDefaultConfig } = require('../bridge/config');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'mailpulse-store-test-'));
}

test('aggregates emails from multiple profiles and tracks done + auto-reopen on new reply', () => {
  const dir = makeTempDir();
  try {
    const store = new MailPulseStore(dir, { saveDebounceMs: 10 });
    const config = createDefaultConfig();
    const t0 = 1_700_000_000_000;

    store.upsertProfileBatch(
      { profileId: 'prof-a', name: 'Client A', color: '#6366f1', accountEmail: 'me@clienta.com' },
      [{
        convId: 'conv-1',
        sender: 'Priya',
        senderEmail: 'priya@clienta.com',
        subject: 'Urgent API blocker',
        preview: 'Could you please check the 500 error ASAP?',
        timeText: '10:05 AM',
        unread: true,
        highImportance: true,
      }],
      config,
      { now: t0 }
    );

    store.upsertProfileBatch(
      { profileId: 'prof-b', name: 'Client B', color: '#10b981', accountEmail: 'me@clientb.com' },
      [{
        convId: 'conv-2',
        sender: 'Daniel',
        senderEmail: 'daniel@clientb.com',
        subject: 'Budget approval needed',
        preview: 'Waiting on your sign off before EOD.',
        timeText: '10:10 AM',
        unread: true,
      }],
      config,
      { now: t0 + 1000 }
    );

    const snap1 = store.getSnapshot(config, t0 + 2000);
    assert.equal(snap1.profiles.length, 2);
    assert.equal(snap1.emails.length, 2);
    assert.equal(snap1.counts.needsReply, 2);

    // Mark conv-1 done
    const actionRes = store.applyEmailAction('prof-a::conv-1', 'done', {}, t0 + 3000);
    assert.equal(actionRes.ok, true);
    const snap2 = store.getSnapshot(config, t0 + 4000);
    assert.equal(snap2.emails.length, 1);
    assert.equal(snap2.emails[0].id, 'prof-b::conv-2');

    // Same preview re-synced should stay done
    store.upsertProfileBatch(
      { profileId: 'prof-a', name: 'Client A', color: '#6366f1' },
      [{
        convId: 'conv-1',
        sender: 'Priya',
        subject: 'Urgent API blocker',
        preview: 'Could you please check the 500 error ASAP?',
        timeText: '10:05 AM',
        unread: true,
        highImportance: true,
      }],
      config,
      { now: t0 + 5000 }
    );
    assert.equal(store.getSnapshot(config, t0 + 5000).emails.length, 1);

    // New unread reply arrives in conv-1 -> auto-reopens!
    store.upsertProfileBatch(
      { profileId: 'prof-a', name: 'Client A', color: '#6366f1' },
      [{
        convId: 'conv-1',
        sender: 'Priya',
        subject: 'Urgent API blocker',
        preview: 'Following up — production is still impacted, can you respond?',
        timeText: '10:25 AM',
        unread: true,
        highImportance: true,
      }],
      config,
      { now: t0 + 6000 }
    );
    const snap3 = store.getSnapshot(config, t0 + 6000);
    assert.equal(snap3.emails.length, 2);
    const reopened = snap3.emails.find((e) => e.id === 'prof-a::conv-1');
    assert.equal(reopened.status, 'active');
    assert.equal(reopened.lastRemindedAt, null);

    // Flush and reload from disk
    store.flush();
    const reloaded = new MailPulseStore(dir);
    assert.equal(reloaded.getSnapshot(config, t0 + 6000).emails.length, 2);
    assert.equal(reloaded.state.profiles['prof-a'].name, 'Client A');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('snooze suppresses reminder until expiry and respects cadence intervals', () => {
  const t0 = 1_700_000_000_000;
  const config = { reminderIntervals: { critical: 15, high: 30 } };
  const emails = [
    {
      id: 'a::1',
      priority: 'critical',
      importanceScore: 90,
      unread: true,
      needsReply: true,
      status: 'active',
      firstSeenAt: t0,
      lastRemindedAt: t0,
      snoozedUntil: null,
    },
    {
      id: 'b::2',
      priority: 'high',
      importanceScore: 65,
      unread: true,
      needsReply: true,
      status: 'active',
      firstSeenAt: t0,
      lastRemindedAt: null,
      snoozedUntil: t0 + 20 * 60000,
    },
  ];

  // At +10m: critical not due yet (15m interval), high is snoozed
  const r1 = evaluateReminders(emails, config, t0 + 10 * 60000);
  assert.equal(r1.dueReminders.length, 0);
  assert.equal(r1.snoozedList.length, 1);
  assert.equal(r1.needsReplyList.length, 1);

  // At +16m: critical is due, high still snoozed
  const r2 = evaluateReminders(emails, config, t0 + 16 * 60000);
  assert.equal(r2.dueReminders.length, 1);
  assert.equal(r2.dueReminders[0].id, 'a::1');

  // At +25m: high snooze expired -> both due
  const r3 = evaluateReminders(emails, config, t0 + 25 * 60000);
  assert.equal(r3.dueReminders.length, 2);
  assert.equal(r3.snoozedList.length, 0);
});

test('baseline sync does not flood newArrivals, but subsequent normal unread email triggers immediate arrival alert', () => {
  const dir = makeTempDir();
  try {
    const store = new MailPulseStore(dir, { saveDebounceMs: 10 });
    const config = createDefaultConfig();
    const t0 = new Date(2026, 11, 30, 18, 15, 0, 0).getTime();

    // 1. Initial baseline sync with an existing normal unread email -> NO new arrival alert
    const res1 = store.upsertProfileBatch(
      { profileId: 'p-live', name: 'Work', color: '#6366f1' },
      [{
        convId: 'old-1',
        sender: 'Old Sender',
        senderEmail: 'old@example.com',
        subject: 'Old status note',
        preview: 'Everything is running smoothly.',
        timeText: '10:00 AM',
        unread: true,
      }],
      config,
      { now: t0 }
    );
    assert.equal(res1.isFirstInboxSync, true);
    assert.equal(res1.newArrivalCount, 0);
    const snap1 = store.getSnapshot(config, t0);
    assert.equal(snap1.newArrivals.length, 0);
    assert.equal(snap1.counts.unread, 1);

    // 2. Subsequent sync brings a brand-new normal unread email -> appears in newArrivals & dueReminders!
    const res2 = store.upsertProfileBatch(
      { profileId: 'p-live', name: 'Work', color: '#6366f1' },
      [
        {
          convId: 'new-2',
          sender: 'Fresh Sender',
          senderEmail: 'fresh@example.com',
          subject: 'Hello from a colleague',
          preview: 'Sharing the updated deck for tomorrow.',
          timeText: '6:14 PM',
          unread: true,
        },
        {
          convId: 'old-1',
          sender: 'Old Sender',
          senderEmail: 'old@example.com',
          subject: 'Old status note',
          preview: 'Everything is running smoothly.',
          timeText: '10:00 AM',
          unread: true,
        },
      ],
      config,
      { now: t0 + 10000 }
    );
    assert.equal(res2.isFirstInboxSync, false);
    assert.equal(res2.newArrivalCount, 1);
    const snap2 = store.getSnapshot(config, t0 + 10000);
    assert.equal(snap2.newArrivals.length, 1);
    assert.equal(snap2.newArrivals[0].id, 'p-live::new-2');
    assert.ok(snap2.dueReminders.some((e) => e.id === 'p-live::new-2' && e.isNewArrival === true));

    // 3. Acknowledging clears newArrivals
    store.markReminded(['p-live::new-2'], t0 + 11000);
    const snap3 = store.getSnapshot(config, t0 + 11000);
    assert.equal(snap3.newArrivals.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('separates filtered noise, holds pendingLlmTriage before alerting, and auto-migrates stale triageVersion', () => {
  const dir = makeTempDir();
  try {
    const store = new MailPulseStore(dir, { saveDebounceMs: 10 });
    const config = {
      ...createDefaultConfig(),
      summarizer: { provider: 'openai', baseUrl: 'http://127.0.0.1:9999/v1', model: 'qwen3', apiKey: 'test', minScoreForLlm: 10 },
    };
    const t0 = 1_700_000_000_000;

    // Baseline sync with one noise email (quarantine) and one work email
    store.upsertProfileBatch(
      { profileId: 'p1', name: 'NSP', color: '#6366f1' },
      [
        {
          convId: 'q1',
          sender: 'Microsoft',
          senderEmail: 'quarantine@messaging.microsoft.com',
          subject: 'Microsoft 365 security: You have messages in quarantine',
          preview: 'Review within 30 days.',
          unread: true,
        },
        {
          convId: 'w1',
          sender: 'Customer A',
          senderEmail: 'buyer@customer.com',
          subject: 'Architecture query',
          preview: 'Could you confirm the SSO design?',
          unread: true,
        },
      ],
      config,
      { now: t0, onNeedsLlm: () => {} }
    );

    const snap1 = store.getSnapshot(config, t0);
    assert.equal(snap1.counts.filtered, 1);
    assert.equal(snap1.filtered[0].id, 'p1::q1');
    assert.equal(snap1.counts.unread, 1, 'filtered noise must not inflate work unread count');
    assert.equal(snap1.allUnread[0].id, 'p1::w1');

    // New unread email arrives while LLM is enabled -> held by pendingLlmTriage until LLM returns
    store.upsertProfileBatch(
      { profileId: 'p1', name: 'NSP', color: '#6366f1' },
      [
        {
          convId: 'pr1',
          sender: 'SAF Association',
          senderEmail: 'secretary@safassociation.com',
          subject: 'SAF Industry Newsletter',
          preview: 'Milestone update.',
          unread: true,
        },
      ],
      config,
      { now: t0 + 1000, onNeedsLlm: () => {} }
    );
    const snapHeld = store.getSnapshot(config, t0 + 1000);
    assert.equal(snapHeld.newArrivals.length, 0, 'must hold alert while LLM triage is pending');

    // LLM marks it as noise -> stays out of alerts and moves to filtered
    store.updateLlmSummary('p1::pr1', {
      summary: 'Association newsletter',
      actionTag: 'Filtered',
      needsReply: false,
      importanceScore: 10,
      priority: 'low',
      reasons: ['PR blast'],
      source: 'openai',
      isNoise: true,
      noiseReason: 'PR blast',
      triageVersion: 2,
    });
    const snapAfter = store.getSnapshot(config, t0 + 2000);
    assert.equal(snapAfter.newArrivals.length, 0);
    assert.equal(snapAfter.counts.filtered, 2);

    // Rescuing with boost moves it back into Needs Reply
    store.applyEmailAction('p1::pr1', 'boost');
    const snapRescued = store.getSnapshot(config, t0 + 3000);
    assert.equal(snapRescued.counts.filtered, 1);
    assert.ok(snapRescued.emails.some((e) => e.id === 'p1::pr1'));

    // Auto-migration: simulate old triageVersion=1 quarantine email wrongly marked high
    store.state.emails['p1::q1'].triageVersion = 1;
    store.state.emails['p1::q1'].isNoise = false;
    store.state.emails['p1::q1'].priority = 'high';
    store.rescoreAllActive(config, t0 + 4000);
    assert.equal(store.state.emails['p1::q1'].isNoise, true);
    assert.equal(store.state.emails['p1::q1'].priority, 'low');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('reading an FYI email clears it automatically, while unread needsReply stays until read or replied', () => {
  const dir = makeTempDir();
  try {
    const store = new MailPulseStore(dir, { saveDebounceMs: 10 });
    const config = createDefaultConfig();
    const t0 = new Date(2026, 11, 30, 10, 10, 0, 0).getTime();

    // Baseline sync with an unread FYI email and an unread needsReply email.
    store.upsertProfileBatch(
      { profileId: 'p1', name: 'Work', color: '#6366f1' },
      [
        {
          convId: 'fyi-1',
          sender: 'Ops Team',
          senderEmail: 'ops@company.com',
          subject: 'FYI: Planned maintenance window this Sunday',
          preview: 'Maintenance window scheduled from 2 AM to 4 AM.',
          timeText: '10:00 AM',
          unread: true,
          highImportance: true,
        },
        {
          convId: 'ask-1',
          sender: 'Customer',
          senderEmail: 'buyer@client.com',
          subject: 'Architecture question',
          preview: 'Could you confirm the SSO setup before EOD?',
          timeText: '10:05 AM',
          unread: true,
        },
      ],
      config,
      { now: t0 }
    );

    // Override fyi-1 to simulate LLM classifying it as high-score work_fyi (needsReply: false)
    store.state.emails['p1::fyi-1'].needsReply = false;
    store.state.emails['p1::fyi-1'].priority = 'high';

    const snapUnread = store.getSnapshot(config, t0 + 1000);
    assert.equal(snapUnread.counts.unread, 2);
    assert.ok(snapUnread.emails.some((e) => e.id === 'p1::fyi-1'), 'unread high-priority FYI shows while unread');
    assert.ok(snapUnread.emails.some((e) => e.id === 'p1::ask-1'), 'unread needsReply email shows');

    // User reads BOTH emails in Edge (ignoreReadEmails=true by default) -> both clear!
    store.upsertProfileBatch(
      { profileId: 'p1', name: 'Work', color: '#6366f1' },
      [
        {
          convId: 'fyi-1',
          sender: 'Ops Team',
          senderEmail: 'ops@company.com',
          subject: 'FYI: Planned maintenance window this Sunday',
          preview: 'Maintenance window scheduled from 2 AM to 4 AM.',
          timeText: '10:00 AM',
          unread: false,
          highImportance: true,
          replied: false,
        },
        {
          convId: 'ask-1',
          sender: 'Customer',
          senderEmail: 'buyer@client.com',
          subject: 'Architecture question',
          preview: 'Could you confirm the SSO setup before EOD?',
          timeText: '10:05 AM',
          unread: false,
          replied: false,
        },
      ],
      config,
      { now: t0 + 2000 }
    );
    store.state.emails['p1::fyi-1'].needsReply = false;
    store.state.emails['p1::fyi-1'].priority = 'high';

    const snapReadDefault = store.getSnapshot(config, t0 + 2000);
    assert.equal(snapReadDefault.counts.unread, 0, 'both are read now');
    assert.ok(!snapReadDefault.emails.some((e) => e.id === 'p1::fyi-1'), 'read FYI email must auto-clear');
    assert.ok(!snapReadDefault.emails.some((e) => e.id === 'p1::ask-1'), 'read email must auto-clear when ignoreReadEmails=true');

    // When ignoreReadEmails=false (opt-out), read needsReply email stays until replied/done
    const optOutCfg = { ...config, ignoreReadEmails: false };
    store.rescoreAllActive(optOutCfg, t0 + 2500);
    // Keep fyi-1 as simulated LLM work_fyi (needsReply: false)
    store.state.emails['p1::fyi-1'].needsReply = false;
    store.state.emails['p1::fyi-1'].priority = 'high';
    const snapOptOut = store.getSnapshot(optOutCfg, t0 + 2500);
    assert.ok(!snapOptOut.emails.some((e) => e.id === 'p1::fyi-1'), 'read FYI email stays cleared');
    assert.ok(snapOptOut.emails.some((e) => e.id === 'p1::ask-1'), 'read needsReply stays when ignoreReadEmails=false');

    // Now user replies to ask-1 in Outlook (replied -> true) -> auto-completes!
    store.upsertProfileBatch(
      { profileId: 'p1', name: 'Work', color: '#6366f1' },
      [
        {
          convId: 'ask-1',
          sender: 'Customer',
          senderEmail: 'buyer@client.com',
          subject: 'Architecture question',
          preview: 'Could you confirm the SSO setup before EOD?',
          timeText: '10:05 AM',
          unread: false,
          replied: true,
        },
      ],
      optOutCfg,
      { now: t0 + 3000 }
    );
    const snapReplied = store.getSnapshot(optOutCfg, t0 + 3000);
    assert.ok(!snapReplied.emails.some((e) => e.id === 'p1::ask-1'), 'replied email must auto-clear');
    assert.equal(store.state.emails['p1::ask-1'].status, 'done');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ignores old scrolled emails, new-folder baseline, already-replied on first sight, timeText rollover, and migrates legacy state', () => {
  const dir = makeTempDir();
  try {
    const store = new MailPulseStore(dir, { saveDebounceMs: 10 });
    const config = createDefaultConfig();
    // Wed Dec 30, 2026 19:00 local
    const now = new Date(2026, 11, 30, 19, 0, 0, 0).getTime();

    // 1. Baseline Inbox sync with one fresh unread email
    store.upsertProfileBatch(
      { profileId: 'p1', name: 'NSP', color: '#6366f1' },
      [{
        convId: 'fresh-1',
        sender: 'Sarah',
        senderEmail: 'sarah@client.com',
        subject: 'Rollout approval',
        preview: 'Can you approve the rollout today?',
        timeText: '6:55 PM',
        unread: true,
      }],
      config,
      { now, folder: 'Inbox' }
    );

    // 2. Scroll reveals old unread email (10/7/2026) and already-replied email -> NEVER alert!
    const llmQueued = [];
    const scrollRes = store.upsertProfileBatch(
      { profileId: 'p1', name: 'NSP', color: '#6366f1' },
      [
        {
          convId: 'old-1',
          sender: 'Old Client',
          senderEmail: 'old@client.com',
          subject: 'URGENT: Old proposal',
          preview: 'Please review ASAP',
          timeText: '10/7/2026',
          unread: true,
        },
        {
          convId: 'replied-1',
          sender: 'Colleague',
          senderEmail: 'col@company.com',
          subject: 'Quick question?',
          preview: 'Can you send the deck?',
          timeText: '6:58 PM',
          unread: true,
          replied: true,
        },
      ],
      config,
      { now: now + 5000, folder: 'Inbox', onNeedsLlm: (e) => llmQueued.push(e.id) }
    );
    assert.equal(scrollRes.newArrivalCount, 0);
    assert.equal(llmQueued.length, 0);
    assert.equal(store.state.emails['p1::replied-1'].status, 'done');
    assert.equal(store.state.emails['p1::replied-1'].resolvedAt, null, 'must not inflate repliedToday');

    const snapAfterScroll = store.getSnapshot(config, now + 5000);
    assert.equal(snapAfterScroll.newArrivals.length, 0);
    assert.equal(snapAfterScroll.emails.length, 1);
    assert.equal(snapAfterScroll.emails[0].id, 'p1::fresh-1');
    assert.equal(snapAfterScroll.goalScorecard.repliedToday, 0);

    // 3. Opening a newly visited folder establishes its own baseline (no arrival flood)
    const folderRes = store.upsertProfileBatch(
      { profileId: 'p1', name: 'NSP', color: '#6366f1' },
      [{
        convId: 'sub-1',
        sender: 'Boss',
        senderEmail: 'boss@company.com',
        subject: 'Subfolder urgent item',
        preview: 'Please review ASAP',
        timeText: '6:59 PM',
        unread: true,
      }],
      config,
      { now: now + 6000, folder: 'Client Projects' }
    );
    assert.equal(folderRes.isFirstInboxSync, true);
    assert.equal(folderRes.newArrivalCount, 0);

    // 4. Outlook midnight rollover: "6:55 PM" reformats to "Wed 6:55 PM" with same preview -> NO false replyArrived
    const rolloverRes = store.upsertProfileBatch(
      { profileId: 'p1', name: 'NSP', color: '#6366f1' },
      [{
        convId: 'fresh-1',
        sender: 'Sarah',
        senderEmail: 'sarah@client.com',
        subject: 'Rollout approval',
        preview: 'Can you approve the rollout today?',
        timeText: 'Wed 6:55 PM',
        unread: true,
      }],
      config,
      { now: now + 7000, folder: 'Inbox' }
    );
    assert.equal(rolloverRes.newArrivalCount, 0);

    // 5. Legacy record without receivedAt is migrated using lastSeenAt/firstSeenAt during rescoreAllActive
    store.state.emails['p1::legacy-old'] = {
      id: 'p1::legacy-old',
      profileId: 'p1',
      profileName: 'NSP',
      convId: 'legacy-old',
      sender: 'Legacy',
      subject: 'Old urgent email',
      preview: 'Please approve ASAP',
      timeText: 'Mon 12/7',
      unread: true,
      replied: false,
      status: 'active',
      firstSeenAt: now - 3 * 86400000,
      lastSeenAt: now - 3 * 86400000,
      triageVersion: 2,
      priority: 'critical',
      needsReply: true,
    };
    store.rescoreAllActive(config, now);
    const legacy = store.state.emails['p1::legacy-old'];
    assert.ok(Number.isFinite(legacy.receivedAt));
    assert.ok(!store.getSnapshot(config, now).emails.some((e) => e.id === 'p1::legacy-old'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
