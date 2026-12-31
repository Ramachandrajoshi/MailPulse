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

    // Explicit FYI: email stays in Work (allUnread) while unread and is excluded from Reply tab (emails)
    const snapUnread = store.getSnapshot(config, t0 + 1000);
    assert.equal(snapUnread.counts.unread, 2);
    assert.ok(!snapUnread.emails.some((e) => e.id === 'p1::fyi-1'), 'explicit FYI email must stay out of Reply tab');
    assert.ok(snapUnread.allUnread.some((e) => e.id === 'p1::fyi-1'), 'explicit FYI email remains visible in Work tab while unread');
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

test('excludes ancient noise from filteredList, strips bodyExcerpt/preview from snapshot, and dismissAllFiltered clears active noise', () => {
  const dir = makeTempDir();
  try {
    const store = new MailPulseStore(dir, { saveDebounceMs: 10 });
    const config = createDefaultConfig();
    const now = new Date(2026, 11, 30, 19, 0, 0, 0).getTime();

    store.upsertProfileBatch(
      { profileId: 'p1', name: 'NSP', color: '#6366f1' },
      [
        {
          convId: 'noise-fresh',
          sender: 'Promo',
          senderEmail: 'no-reply@promo.example.com',
          subject: 'Big sale today',
          preview: 'Unsubscribe anytime',
          bodyExcerpt: 'Long body text that should not bloat /api/state snapshots.',
          timeText: '5:00 PM',
          unread: true,
        },
        {
          convId: 'noise-ancient',
          sender: 'Old Promo',
          senderEmail: 'no-reply@oldpromo.example.com',
          subject: 'October conference highlights',
          preview: 'Unsubscribe anytime',
          timeText: '10/7/2026',
          unread: true,
        },
      ],
      config,
      { now, folder: 'Inbox' }
    );

    const snap = store.getSnapshot(config, now);
    assert.equal(snap.counts.filtered, 1, 'ancient noise older than maxEmailAgeHours must not appear in Flt');
    assert.equal(snap.filtered[0].id, 'p1::noise-fresh');
    assert.equal(snap.filtered[0].bodyExcerpt, undefined);
    assert.equal(snap.filtered[0].preview, undefined);

    const bulk = store.dismissAllFiltered(config, now);
    assert.equal(bulk.ok, true);
    assert.equal(bulk.dismissedCount, 1);

    const snapAfter = store.getSnapshot(config, now);
    assert.equal(snapAfter.counts.filtered, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('reading pane Cc discovery downgrades active email, new @mention escalates, and reminders exclude passive loop', () => {
  const dir = makeTempDir();
  try {
    const store = new MailPulseStore(dir, { saveDebounceMs: 10 });
    const config = { ...createDefaultConfig(), userAliases: ['Ram'] };
    const now = new Date(2026, 11, 30, 14, 0, 0, 0).getTime();

    // Baseline with malformed accountEmail -> sanitized on sync!
    store.upsertProfileBatch(
      {
        profileId: 'p1',
        name: 'Work',
        color: '#6366f1',
        accountEmail: 'ramachandra.joshi@company.comview',
        accountName: 'Ramachandra Joshi',
      },
      [{
        convId: 'init-1',
        sender: 'Colleague',
        subject: 'Welcome',
        preview: 'Hello',
        timeText: '1:00 PM',
        unread: true,
      }],
      config,
      { now, folder: 'Inbox' }
    );
    assert.equal(store.state.profiles.p1.accountEmail, 'ramachandra.joshi@company.com');
    assert.equal(store.state.profiles.p1.accountName, 'Ramachandra Joshi');

    // New urgent-looking email arrives (unknown role initially -> actionable)
    const r1 = store.upsertProfileBatch(
      { profileId: 'p1', name: 'Work', color: '#6366f1', accountEmail: 'ramachandra.joshi@company.com', accountName: 'Ramachandra Joshi' },
      [{
        convId: 'thread-1',
        sender: 'Client VP',
        senderEmail: 'vp@client.com',
        subject: 'URGENT: Rollout approval needed?',
        preview: 'Please approve the rollout ASAP.',
        timeText: '1:58 PM',
        unread: true,
      }],
      config,
      { now: now + 1000, folder: 'Inbox' }
    );
    assert.equal(r1.newArrivalCount, 1);
    let snap = store.getSnapshot(config, now + 1000);
    assert.ok(snap.emails.some((e) => e.id === 'p1::thread-1'));

    // User opens Reading Pane revealing Cc: You and greeting to Rajesh (not in batch list!) -> immediate downgrade!
    store.upsertProfileBatch(
      { profileId: 'p1', name: 'Work', color: '#6366f1', accountEmail: 'ramachandra.joshi@company.com', accountName: 'Ramachandra Joshi' },
      [],
      config,
      {
        now: now + 2000,
        folder: 'Inbox',
        readingPane: {
          convId: 'thread-1',
          subject: 'URGENT: Rollout approval needed?',
          bodyExcerpt: 'Dear Rajesh, please approve ASAP.',
          latestBodyExcerpt: 'Dear Rajesh, please approve ASAP.',
          toRecipients: ['Rajesh Kumar'],
          ccRecipients: ['You'],
          recipientRole: 'cc',
          userReplied: false,
        },
      }
    );

    snap = store.getSnapshot(config, now + 2000);
    assert.ok(!snap.emails.some((e) => e.id === 'p1::thread-1'), 'CC passive loop must be excluded from Reply tab');
    assert.ok(!snap.dueReminders.some((e) => e.id === 'p1::thread-1'), 'CC passive loop must be excluded from dueReminders');
    assert.ok(!snap.newArrivals.some((e) => e.id === 'p1::thread-1'), 'CC passive loop must clear isNewArrival');
    const workCard = snap.allUnread.find((e) => e.id === 'p1::thread-1');
    assert.ok(workCard, 'CC email stays visible in Work (allUnread) tab');
    assert.equal(workCard.recipientRole, 'cc');
    assert.equal(workCard.isPassiveLoop, true);
    assert.equal(workCard.involvement, 'cc_fyi');
    assert.equal(workCard.toRecipients, undefined, 'snapshot must omit toRecipients');
    assert.equal(workCard.ccRecipients, undefined, 'snapshot must omit ccRecipients');
    assert.equal(workCard.latestBodyExcerpt, undefined, 'snapshot must omit latestBodyExcerpt');

    // New reply arrives WITHOUT mention -> stays passive, no arrival alert
    const rNoMention = store.upsertProfileBatch(
      { profileId: 'p1', name: 'Work', color: '#6366f1', accountEmail: 'ramachandra.joshi@company.com', accountName: 'Ramachandra Joshi' },
      [{
        convId: 'thread-1',
        sender: 'Rajesh Kumar',
        senderEmail: 'rajesh@company.com',
        subject: 'URGENT: Rollout approval needed?',
        preview: 'Thanks, I will review this shortly.',
        timeText: '1:59 PM',
        unread: true,
      }],
      config,
      { now: now + 3000, folder: 'Inbox' }
    );
    assert.equal(rNoMention.newArrivalCount, 0);

    // New reply arrives WITH @Ram mention -> escalates back to actionable Reply tab & alerts!
    const rEscalated = store.upsertProfileBatch(
      { profileId: 'p1', name: 'Work', color: '#6366f1', accountEmail: 'ramachandra.joshi@company.com', accountName: 'Ramachandra Joshi' },
      [{
        convId: 'thread-1',
        sender: 'Rajesh Kumar',
        senderEmail: 'rajesh@company.com',
        subject: 'URGENT: Rollout approval needed?',
        preview: '@Ram please confirm the sizing before I approve?',
        timeText: '2:00 PM',
        unread: true,
      }],
      config,
      { now: now + 4000, folder: 'Inbox' }
    );
    assert.equal(rEscalated.newArrivalCount, 1);
    snap = store.getSnapshot(config, now + 4000);
    const escalated = snap.emails.find((e) => e.id === 'p1::thread-1');
    assert.ok(escalated, 'CC reply mentioning user must escalate to Reply tab');
    assert.equal(escalated.involvement, 'cc_mentioned');
    assert.equal(escalated.isPassiveLoop, false);

    // rescoreAllActive repairs corrupted profile accountEmail & migrates triageVersion < TRIAGE_VERSION
    store.state.profiles.p1.accountEmail = 'ramachandra.joshi@company.comview';
    store.state.emails['p1::init-1'].triageVersion = 3;
    store.state.emails['p1::init-1'].summarySource = 'openai';
    let retriaged = false;
    store.rescoreAllActive(
      { ...config, summarizer: { provider: 'openai', apiKey: 'test', minScoreForLlm: 0 } },
      now + 5000,
      { onNeedsLlm: (e) => { if (e.id === 'p1::init-1') retriaged = true; } }
    );
    assert.equal(store.state.profiles.p1.accountEmail, 'ramachandra.joshi@company.com');
    assert.equal(retriaged, true, 'triageVersion 3 must trigger re-triage on upgrade to 4');

    // Boost + unboost on a CC passive email restores needsReply: false cleanly
    store.upsertProfileBatch(
      { profileId: 'p1', name: 'Work', color: '#6366f1', accountEmail: 'ramachandra.joshi@company.com', accountName: 'Ramachandra Joshi' },
      [{
        convId: 'cc-pin-test',
        sender: 'Boss',
        senderEmail: 'boss@company.com',
        subject: 'Status',
        preview: 'Dear Rajesh, please handle this.',
        toRecipients: ['Rajesh'],
        ccRecipients: ['You'],
        recipientRole: 'cc',
        timeText: '2:01 PM',
        unread: true,
      }],
      config,
      { now: now + 6000, folder: 'Inbox' }
    );
    assert.equal(store.state.emails['p1::cc-pin-test'].needsReply, false);
    store.applyEmailAction('p1::cc-pin-test', 'boost', {}, now + 6100);
    assert.equal(store.state.emails['p1::cc-pin-test'].needsReply, true);
    store.applyEmailAction('p1::cc-pin-test', 'unboost', {}, now + 6200);
    assert.equal(store.state.emails['p1::cc-pin-test'].needsReply, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('stale replied icon on conversation thread reopens on new unread reply, preserves threadHistory, protects read state, and prunes ghost rows', () => {
  const dir = makeTempDir();
  try {
    const store = new MailPulseStore(dir, { saveDebounceMs: 10 });
    const config = {
      ...createDefaultConfig(),
      userEmails: ['ramachandra.joshi@client.example.com'],
      userAliases: ['Ram'],
    };
    const now = new Date(2026, 11, 30, 20, 15, 0, 0).getTime();

    // Baseline sync with a replied thread (turn 1 already replied by user)
    store.upsertProfileBatch(
      { profileId: 'p-cl', name: 'ClientA', color: '#10b981', accountEmail: 'joshiramachandra.joshi@client.example.com' },
      [{
        convId: 'mig-conv',
        sender: 'Ramachandra Joshi',
        senderEmail: 'ramachandra.joshi@client.example.com',
        subject: 'ClientA - Start - Migration',
        preview: 'Can we keep RDP open during the cutover window?',
        timeText: '7:00 PM',
        unread: false,
        replied: true,
      }],
      config,
      { now: now - 3600000, folder: 'Inbox' }
    );
    assert.equal(store.state.profiles['p-cl'].accountEmail, 'ramachandra.joshi@client.example.com');
    assert.equal(store.state.emails['p-cl::mig-conv'].status, 'done');

    // Brand-new unread reply arrives at 8:10 PM, while Outlook STILL shows replied: true on the row!
    const syncReply = store.upsertProfileBatch(
      { profileId: 'p-cl', name: 'ClientA', color: '#10b981', accountEmail: 'ramachandra.joshi@client.example.com' },
      [{
        convId: 'mig-conv',
        sender: 'Alex Meyer',
        senderEmail: 'alex.meyer@vendor.example.com',
        subject: 'ClientA - Start - Migration',
        preview: 'I disabled RDP and restricted VPN access to the deployment server.',
        timeText: '8:10 PM',
        unread: true,
        replied: true,
      }],
      config,
      {
        now,
        folder: 'Inbox',
        readingPane: {
          convId: 'mig-conv',
          subject: 'ClientA - Start - Migration',
          bodyExcerpt: 'I disabled RDP and restricted VPN access to the deployment server.',
          latestBodyExcerpt: 'I disabled RDP and restricted VPN access to the deployment server.',
          toRecipients: ['Ramachandra Joshi <ramachandra.joshi@client.example.com>'],
          ccRecipients: [],
          recipientRole: 'to',
          userReplied: false,
          threadHasUserReply: true,
          threadContext: 'Can we keep RDP open during the cutover window?',
        },
      }
    );

    assert.equal(syncReply.newArrivalCount, 1);
    const rec = store.state.emails['p-cl::mig-conv'];
    assert.equal(rec.status, 'active');
    assert.equal(rec.replied, false);
    assert.equal(rec.userParticipatedInThread, true);
    assert.equal(rec.isPrimaryTo, true);
    assert.ok(rec.threadHistory.length === 1 && rec.threadHistory[0].preview.includes('RDP open'));

    const snap = store.getSnapshot(config, now);
    const card = snap.emails.find((e) => e.id === 'p-cl::mig-conv');
    assert.ok(card, 'reopened active-thread reply must appear in Reply tab');
    assert.equal(card.isPrimaryTo, true);
    assert.equal(card.userParticipatedInThread, true);
    assert.equal(card.threadHistory, undefined, 'snapshot must omit threadHistory');
    assert.equal(card.threadContext, undefined, 'snapshot must omit threadContext');
    assert.ok(snap.newArrivals.some((e) => e.id === 'p-cl::mig-conv'));
    assert.ok(snap.dueReminders.some((e) => e.id === 'p-cl::mig-conv'));

    // Subsequent poll while STILL unread (and Outlook still shows stale replied: true, even if legacy repliedThreadFingerprint was empty)
    store.state.emails['p-cl::mig-conv'].repliedThreadFingerprint = '';
    store.upsertProfileBatch(
      { profileId: 'p-cl', name: 'ClientA', color: '#10b981', accountEmail: 'ramachandra.joshi@client.example.com' },
      [{
        convId: 'mig-conv',
        sender: 'Alex Meyer',
        senderEmail: 'alex.meyer@vendor.example.com',
        subject: 'ClientA - Start - Migration',
        preview: 'I disabled RDP and restricted VPN access to the deployment server.',
        timeText: '8:10 PM',
        unread: true,
        replied: true,
      }],
      config,
      { now: now + 2000, folder: 'Inbox' }
    );
    assert.equal(store.state.emails['p-cl::mig-conv'].replied, false, 'subsequent unread poll with stale icon must stay unreplied');
    assert.equal(store.state.emails['p-cl::mig-conv'].status, 'active', 'subsequent unread poll with stale icon must stay active');

    // User reads the reply (unread -> false) while Outlook row still carries stale replied: true -> must NOT falsely resolve as replied!
    store.upsertProfileBatch(
      { profileId: 'p-cl', name: 'ClientA', color: '#10b981', accountEmail: 'ramachandra.joshi@client.example.com' },
      [{
        convId: 'mig-conv',
        sender: 'Alex Meyer',
        senderEmail: 'alex.meyer@vendor.example.com',
        subject: 'ClientA - Start - Migration',
        preview: 'I disabled RDP and restricted VPN access to the deployment server.',
        timeText: '8:10 PM',
        unread: false,
        replied: true,
      }],
      config,
      { now: now + 5000, folder: 'Inbox' }
    );
    assert.equal(store.state.emails['p-cl::mig-conv'].replied, false);
    assert.equal(store.state.emails['p-cl::mig-conv'].status, 'active');

    // Ghost fp_ record pruned & corrupted email repaired in rescoreAllActive
    store.state.emails['p-cl::fp_deadbeef'] = {
      id: 'p-cl::fp_deadbeef',
      profileId: 'p-cl',
      convId: 'fp_deadbeef',
      sender: 'Alex Meyer - Alex.Meyer@vendor.example.com',
      subject: '(No subject)',
      preview: '',
      bodyExcerpt: '',
      timeText: '',
      status: 'active',
    };
    store.state.emails['p-cl::mig-conv'].accountEmail = 'joshiramachandra.joshi@client.example.com';
    store.rescoreAllActive(config, now + 6000);
    assert.equal(store.state.emails['p-cl::fp_deadbeef'], undefined);
    assert.equal(store.state.emails['p-cl::mig-conv'].accountEmail, 'ramachandra.joshi@client.example.com');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('rescoreAllActive is a no-op when nothing changed, replyArrivedRaw honors willUseLlm, and markReminded bumps version on isNewArrival clear', () => {
  const dir = makeTempDir();
  try {
    const store = new MailPulseStore(dir, { saveDebounceMs: 10 });
    const config = {
      ...createDefaultConfig(),
      summarizer: { provider: 'ollama', baseUrl: 'http://127.0.0.1:11434', model: 'llama3.2', minScoreForLlm: 10 },
    };
    const now = new Date(2026, 11, 30, 14, 0, 0, 0).getTime();

    store.upsertProfileBatch(
      { profileId: 'p1', name: 'Work', color: '#6366f1' },
      [{
        convId: 'c1',
        sender: 'Client',
        senderEmail: 'client@acme.com',
        subject: 'Architecture review',
        preview: 'Please review the proposal today?',
        timeText: '1:55 PM',
        unread: true,
      }],
      config,
      { now, folder: 'Inbox', onNeedsLlm: () => {} }
    );

    // First rescore at same timestamp with unchanged data should return false and not bump version
    const vBefore = store.state.version;
    const changed = store.rescoreAllActive(config, now);
    assert.equal(changed, false);
    assert.equal(store.state.version, vBefore);

    // New reply arriving when LLM will run sets pendingLlmTriage and does NOT increment newArrivalCount
    const replyRes = store.upsertProfileBatch(
      { profileId: 'p1', name: 'Work', color: '#6366f1' },
      [{
        convId: 'c1',
        sender: 'Client',
        senderEmail: 'client@acme.com',
        subject: 'Architecture review',
        preview: 'Urgent follow-up: can you confirm the deadline?',
        timeText: '2:00 PM',
        unread: true,
      }],
      config,
      { now: now + 5000, folder: 'Inbox', onNeedsLlm: () => {} }
    );
    assert.equal(replyRes.newArrivalCount, 0);
    assert.equal(store.state.emails['p1::c1'].isNewArrival, true);
    assert.equal(store.state.emails['p1::c1'].pendingLlmTriage, true);

    // markReminded clearing isNewArrival bumps version so clients drop stale isNewArrival
    const vBeforeAck = store.state.version;
    store.markReminded(['p1::c1'], now + 6000);
    assert.equal(store.state.version, vBeforeAck + 1);
    assert.equal(store.state.emails['p1::c1'].isNewArrival, false);

    // Subsequent markReminded when isNewArrival is already false does NOT bump version
    const vAfterAck = store.state.version;
    store.markReminded(['p1::c1'], now + 7000);
    assert.equal(store.state.version, vAfterAck);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('reading pane + inbox batch convId deduplication avoids double enrichment and duplicate LLM candidates', () => {
  const dir = makeTempDir();
  try {
    const store = new MailPulseStore(dir, { saveDebounceMs: 10 });
    const config = {
      ...createDefaultConfig(),
      summarizer: { provider: 'ollama', baseUrl: 'http://127.0.0.1:11434', model: 'llama3.2', minScoreForLlm: 10 },
    };
    const now = new Date(2026, 11, 30, 14, 0, 0, 0).getTime();

    // Baseline sync without Reading Pane body
    store.upsertProfileBatch(
      { profileId: 'p1', name: 'Work', color: '#6366f1', accountEmail: 'me@company.com' },
      [{
        convId: 'rp-dedup',
        sender: 'Sarah',
        senderEmail: 'sarah@client.com',
        subject: 'Rollout approval',
        preview: 'Could you approve the rollout today?',
        timeText: '1:55 PM',
        unread: true,
      }],
      config,
      { now, folder: 'Inbox' }
    );

    // Sync with SAME convId in both messages AND readingPane with expanded body and To recipients
    const queued = [];
    const res = store.upsertProfileBatch(
      { profileId: 'p1', name: 'Work', color: '#6366f1', accountEmail: 'me@company.com' },
      [{
        convId: 'rp-dedup',
        sender: 'Sarah',
        senderEmail: 'sarah@client.com',
        subject: 'Rollout approval',
        preview: 'Could you approve the rollout today?',
        timeText: '1:55 PM',
        unread: true,
      }],
      config,
      {
        now: now + 2000,
        folder: 'Inbox',
        readingPane: {
          convId: 'rp-dedup',
          subject: 'Rollout approval',
          bodyExcerpt: 'Hi, could you please approve the production rollout window before 5 PM today? All QA regression checks passed.',
          latestBodyExcerpt: 'Hi, could you please approve the production rollout window before 5 PM today? All QA regression checks passed.',
          toRecipients: ['Me <me@company.com>'],
          ccRecipients: [],
          recipientRole: 'to',
        },
        onNeedsLlm: (email) => queued.push(email.id),
      }
    );

    assert.equal(res.llmCandidates.length, 1, 'must push exactly one LLM candidate for a convId present in both batch and readingPane');
    assert.equal(queued.length, 1, 'must invoke onNeedsLlm once');
    assert.equal(store.state.emails['p1::rp-dedup'].recipientRole, 'to');
    assert.ok(store.state.emails['p1::rp-dedup'].bodyExcerpt.includes('All QA regression checks passed'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('rapid sender-change reply within 60s triggers threadChanged while whitespace jitter does not reopen done threads', () => {
  const dir = makeTempDir();
  try {
    const store = new MailPulseStore(dir, { saveDebounceMs: 10 });
    const config = createDefaultConfig();
    const now = new Date(2026, 11, 30, 14, 0, 0, 0).getTime();

    // Baseline sync with group thread message from Alice at 1:58 PM
    store.upsertProfileBatch(
      { profileId: 'p1', name: 'Work', color: '#6366f1' },
      [{
        convId: 'grp-1',
        sender: 'Alice',
        senderEmail: 'alice@client.com',
        subject: 'Cutover plan',
        preview: 'Sounds good, ready to proceed.',
        timeText: '1:58 PM',
        unread: true,
      }],
      config,
      { now, folder: 'Inbox' }
    );
    store.applyEmailAction('p1::grp-1', 'done', {}, now + 500);

    // Same sender, same time, only extra whitespace in preview -> must stay done
    store.upsertProfileBatch(
      { profileId: 'p1', name: 'Work', color: '#6366f1' },
      [{
        convId: 'grp-1',
        sender: 'Alice',
        senderEmail: 'alice@client.com',
        subject: 'Cutover plan',
        preview: 'Sounds   good,  ready to proceed.',
        timeText: '1:58 PM',
        unread: true,
      }],
      config,
      { now: now + 1000, folder: 'Inbox' }
    );
    assert.equal(store.state.emails['p1::grp-1'].status, 'done', 'whitespace-only jitter must not reopen done thread');

    // Different participant (Bob) replies within the same minute with identical preview -> MUST reopen & alert
    const senderChangeRes = store.upsertProfileBatch(
      { profileId: 'p1', name: 'Work', color: '#6366f1' },
      [{
        convId: 'grp-1',
        sender: 'Bob',
        senderEmail: 'bob@client.com',
        subject: 'Cutover plan',
        preview: 'Sounds good, ready to proceed.',
        timeText: '1:58 PM',
        unread: true,
      }],
      config,
      { now: now + 2000, folder: 'Inbox' }
    );
    assert.equal(senderChangeRes.newArrivalCount, 1);
    assert.equal(store.state.emails['p1::grp-1'].status, 'active');
    assert.equal(store.state.emails['p1::grp-1'].sender, 'Bob');

    // Same sender jumps forward by exactly 1 minute (60s) with same preview -> triggers threadChanged
    store.applyEmailAction('p1::grp-1', 'done', {}, now + 2500);
    const minJumpRes = store.upsertProfileBatch(
      { profileId: 'p1', name: 'Work', color: '#6366f1' },
      [{
        convId: 'grp-1',
        sender: 'Bob',
        senderEmail: 'bob@client.com',
        subject: 'Cutover plan',
        preview: 'Sounds good, ready to proceed.',
        timeText: '1:59 PM',
        unread: true,
      }],
      config,
      { now: now + 3000, folder: 'Inbox' }
    );
    assert.equal(minJumpRes.newArrivalCount, 1);
    assert.equal(store.state.emails['p1::grp-1'].status, 'active');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('idle heartbeat throttles state.json writes for 120 seconds', () => {
  const dir = makeTempDir();
  try {
    const store = new MailPulseStore(dir, { saveDebounceMs: 1000 });
    const config = createDefaultConfig();
    const t0 = Date.now();
    const msg = [{
      convId: 'hb-1',
      sender: 'Alice',
      senderEmail: 'alice@client.com',
      subject: 'Status',
      preview: 'All green',
      timeText: '10:00 AM',
      unread: false,
    }];

    store.upsertProfileBatch(
      { profileId: 'p1', name: 'Work', color: '#6366f1' },
      msg,
      config,
      { now: t0, folder: 'Inbox' }
    );
    store.flush();
    assert.ok(store._lastSavedAt > 0);

    let scheduleCalls = 0;
    const origSchedule = store._scheduleSave.bind(store);
    store._scheduleSave = () => {
      scheduleCalls += 1;
      return origSchedule();
    };

    // Idle heartbeat 20s later (changed === false) -> throttled
    const rIdle = store.upsertProfileBatch(
      { profileId: 'p1', name: 'Work', color: '#6366f1' },
      msg,
      config,
      { now: t0 + 20_000, folder: 'Inbox' }
    );
    assert.equal(rIdle.changed, false);
    assert.equal(scheduleCalls, 0);

    // After >= 120s without saving (keep lastHeartbeatAt fresh so changed stays false)
    store._lastSavedAt = t0 - 125_000;
    const rDue = store.upsertProfileBatch(
      { profileId: 'p1', name: 'Work', color: '#6366f1' },
      msg,
      config,
      { now: t0 + 25_000, folder: 'Inbox' }
    );
    assert.equal(rDue.changed, false);
    assert.equal(scheduleCalls, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pauseRemindersOutsideWorkday suppresses dueReminders outside workday hours while preserving needsReplyList', () => {
  const emails = [{
    id: 'a::quiet-1',
    priority: 'critical',
    importanceScore: 90,
    unread: true,
    needsReply: true,
    status: 'active',
    firstSeenAt: new Date(2026, 11, 30, 22, 0, 0, 0).getTime(),
    lastRemindedAt: null,
    snoozedUntil: null,
  }];
  const cfg = {
    pauseRemindersOutsideWorkday: true,
    reminderIntervals: { critical: 15, high: 30 },
    goals: { workdayStartHour: 9, workdayEndHour: 18 },
  };

  // Outside workday (22:30 local) -> needsReplyList kept, dueReminders empty
  const nightNow = new Date(2026, 11, 30, 22, 30, 0, 0).getTime();
  const nightRes = evaluateReminders(emails, cfg, nightNow);
  assert.equal(nightRes.needsReplyList.length, 1);
  assert.equal(nightRes.counts.needsReply, 1);
  assert.equal(nightRes.counts.critical, 1);
  assert.equal(nightRes.dueReminders.length, 0);
  assert.equal(nightRes.counts.due, 0);

  // Inside workday (10:30 local) -> both populated
  const dayNow = new Date(2026, 11, 30, 10, 30, 0, 0).getTime();
  const dayRes = evaluateReminders(emails, cfg, dayNow);
  assert.equal(dayRes.needsReplyList.length, 1);
  assert.equal(dayRes.dueReminders.length, 1);

  // Disabled (default) -> dueReminders populated even at night
  const offRes = evaluateReminders(emails, { ...cfg, pauseRemindersOutsideWorkday: false }, nightNow);
  assert.equal(offRes.dueReminders.length, 1);
});

test('hasPendingTimeSensitiveUpdate matches quiet hours, snoozes, and due reminders without full snapshot work', () => {
  const dir = makeTempDir();
  try {
    const store = new MailPulseStore(dir, { saveDebounceMs: 10 });
    const now = new Date(2026, 11, 30, 22, 30, 0, 0).getTime();
    const cfg = {
      ...createDefaultConfig(),
      pauseRemindersOutsideWorkday: true,
      goals: { enabled: false, workdayStartHour: 9, workdayEndHour: 18 },
    };

    store.upsertProfileBatch(
      { profileId: 'p1', name: 'Work', color: '#6366f1' },
      [{
        convId: 'q-check',
        sender: 'Client',
        senderEmail: 'client@acme.com',
        subject: 'Urgent question?',
        preview: 'Can you reply?',
        timeText: '10:25 PM',
        unread: true,
      }],
      cfg,
      { now, folder: 'Inbox' }
    );
    assert.equal(store.hasPendingTimeSensitiveUpdate(cfg, now), false, 'quiet hours suppresses due check');
    assert.equal(store.hasPendingTimeSensitiveUpdate({ ...cfg, pauseRemindersOutsideWorkday: false }, now), true);

    store.markReminded(['p1::q-check'], now);
    assert.equal(store.hasPendingTimeSensitiveUpdate({ ...cfg, pauseRemindersOutsideWorkday: false }, now), false);

    // Snooze then expire via clearExpiredSnoozes
    store.applyEmailAction('p1::q-check', 'snooze', { until: now + 60_000 }, now);
    assert.equal(store.clearExpiredSnoozes(now + 30_000), 0);
    assert.equal(store.clearExpiredSnoozes(now + 60_000), 1);
    assert.equal(store.state.emails['p1::q-check'].snoozedUntil, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('quiet hours suppresses unacked newArrivals in getSnapshot and keeps hasPendingTimeSensitiveUpdate false', () => {
  const dir = makeTempDir();
  try {
    const store = new MailPulseStore(dir, { saveDebounceMs: 10 });
    const nightNow = new Date(2026, 11, 30, 22, 30, 0, 0).getTime();
    const nextMorningNow = new Date(2026, 11, 31, 10, 30, 0, 0).getTime();
    const cfg = {
      ...createDefaultConfig(),
      pauseRemindersOutsideWorkday: true,
      goals: { enabled: false, workdayStartHour: 9, workdayEndHour: 18 },
    };

    // Baseline sync first so next unread email sets isNewArrival = true
    store.upsertProfileBatch(
      { profileId: 'p1', name: 'Work', color: '#6366f1' },
      [{
        convId: 'base-1',
        sender: 'Init',
        senderEmail: 'init@acme.com',
        subject: 'Baseline',
        preview: 'Read baseline message.',
        timeText: '10:00 PM',
        unread: false,
      }],
      cfg,
      { now: nightNow - 60_000, folder: 'Inbox' }
    );

    const arrivalRes = store.upsertProfileBatch(
      { profileId: 'p1', name: 'Work', color: '#6366f1' },
      [{
        convId: 'night-1',
        sender: 'Client',
        senderEmail: 'client@acme.com',
        subject: 'Urgent production question?',
        preview: 'Could you confirm the config?',
        timeText: '10:28 PM',
        unread: true,
      }],
      cfg,
      { now: nightNow, folder: 'Inbox' }
    );
    assert.equal(arrivalRes.newArrivalCount, 1);
    assert.equal(store.state.emails['p1::night-1'].isNewArrival, true);
    assert.equal(store.state.emails['p1::night-1'].newArrivalAcked, false);

    // Outside workday: stays in emails (needsReplyList) & counts, but newArrivals & dueReminders are empty
    const nightSnap = store.getSnapshot(cfg, nightNow);
    assert.equal(nightSnap.emails.length, 1);
    assert.equal(nightSnap.counts.needsReply, 1);
    assert.equal(nightSnap.counts.unread, 1);
    assert.equal(nightSnap.newArrivals.length, 0);
    assert.equal(nightSnap.dueReminders.length, 0);
    assert.equal(nightSnap.counts.newArrivals, 0);
    assert.equal(nightSnap.counts.due, 0);
    assert.equal(store.hasPendingTimeSensitiveUpdate(cfg, nightNow), false);

    // Next morning inside workday: arrival surfaces immediately
    const morningCfg = { ...cfg, maxEmailAgeHours: 24 };
    const daySnap = store.getSnapshot(morningCfg, nextMorningNow);
    assert.equal(daySnap.newArrivals.length, 1);
    assert.equal(daySnap.dueReminders.length, 1);
    assert.equal(store.hasPendingTimeSensitiveUpdate(morningCfg, nextMorningNow), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('senderChanged invalidates preserveLlm and re-queues LLM triage on identical preview within 60s', () => {
  const dir = makeTempDir();
  try {
    const store = new MailPulseStore(dir, { saveDebounceMs: 10 });
    const now = new Date(2026, 11, 30, 14, 0, 0, 0).getTime();
    const cfg = {
      ...createDefaultConfig(),
      summarizer: { provider: 'ollama', baseUrl: 'http://127.0.0.1:11434', model: 'llama3.2', minScoreForLlm: 10 },
    };

    store.upsertProfileBatch(
      { profileId: 'p1', name: 'Work', color: '#6366f1' },
      [{
        convId: 'llm-grp',
        sender: 'Alice',
        senderEmail: 'alice@client.com',
        subject: 'Rollout sign-off',
        preview: 'Approved',
        timeText: '1:58 PM',
        unread: true,
      }],
      cfg,
      { now, folder: 'Inbox' }
    );

    // Simulate existing Ollama summary for Alice's message
    store.updateLlmSummary('p1::llm-grp', {
      summary: 'Alice approved the rollout.',
      actionTag: 'FYI',
      needsReply: false,
      importanceScore: 40,
      priority: 'normal',
      reasons: ['Alice approved'],
      source: 'ollama',
      isNoise: false,
      triageVersion: 5,
    }, now + 500);
    assert.equal(store.state.emails['p1::llm-grp'].summarySource, 'ollama');
    assert.equal(store.state.emails['p1::llm-grp'].summary, 'Alice approved the rollout.');

    // Rapid reply from Bob within the same minute with IDENTICAL preview "Approved"
    const queued = [];
    const res = store.upsertProfileBatch(
      { profileId: 'p1', name: 'Work', color: '#6366f1' },
      [{
        convId: 'llm-grp',
        sender: 'Bob',
        senderEmail: 'bob@client.com',
        subject: 'Rollout sign-off',
        preview: 'Approved',
        timeText: '1:58 PM',
        unread: true,
      }],
      cfg,
      {
        now: now + 1000,
        folder: 'Inbox',
        onNeedsLlm: (email) => queued.push(email.id),
      }
    );

    assert.equal(res.llmCandidates.length, 1, 'senderChanged must invalidate preserveLlm and produce an LLM candidate');
    assert.deepEqual(queued, ['p1::llm-grp']);
    assert.equal(store.state.emails['p1::llm-grp'].sender, 'Bob');
    assert.equal(store.state.emails['p1::llm-grp'].summarySource, 'local');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
