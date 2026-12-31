'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  isValidWebhookUrl,
  shouldNotifyTeams,
  buildTeamsPayload,
  sendTeamsNotification,
} = require('../bridge/teams-notifier');

test('validates Teams webhook URLs strictly as HTTPS', () => {
  assert.equal(isValidWebhookUrl('https://prod-12.westus.logic.azure.com/workflows/abc/triggers/manual/paths/invoke'), true);
  assert.equal(isValidWebhookUrl('http://insecure.example.com/hook'), false);
  assert.equal(isValidWebhookUrl('not-a-url'), false);
  assert.equal(isValidWebhookUrl(''), false);
});

test('builds valid Adaptive Card v1.4 and simple_json payloads', () => {
  const email = {
    profileName: 'Client A',
    sender: 'Priya Sharma',
    senderEmail: 'priya@clienta.com',
    subject: 'RFP architecture review',
    summary: 'Priya asks you to validate the Azure sizing before 4 PM.',
    actionTag: 'Customer query',
    priority: 'critical',
    needsReply: true,
    summarySource: 'openai',
  };

  const card = buildTeamsPayload(
    { ...email, receivedDisplay: 'Today, 3:10 PM', urgencyReason: 'Customer RFP waiting on sizing' },
    'adaptive_card'
  );
  assert.equal(card.type, 'message');
  assert.equal(card.attachments[0].contentType, 'application/vnd.microsoft.card.adaptive');
  const content = card.attachments[0].content;
  assert.equal(content.type, 'AdaptiveCard');
  assert.equal(content.version, '1.4');
  assert.ok(content.body[0].text.includes('URGENT'));
  assert.ok(content.body[1].facts.some((f) => f.title === 'From' && f.value.includes('priya@clienta.com')));
  assert.ok(content.body[1].facts.some((f) => f.title === 'Received' && f.value === 'Today, 3:10 PM'));
  assert.ok(content.body[1].facts.some((f) => f.title === 'Why urgent' && f.value.includes('RFP')));
  assert.ok(content.body[2].text.includes('Azure sizing'));

  const simple = buildTeamsPayload(
    { ...email, receivedDisplay: 'Today, 3:10 PM', urgencyReason: 'Customer RFP waiting on sizing' },
    'simple_json',
    { isReminder: true }
  );
  assert.equal(simple.isReminder, true);
  assert.ok(simple.title.includes('REMINDER'));
  assert.equal(simple.actionTag, 'Customer query');
  assert.equal(simple.receivedDisplay, 'Today, 3:10 PM');
  assert.ok(simple.text.includes('Received: Today, 3:10 PM'));
  assert.ok(simple.text.includes('Why urgent: Customer RFP waiting on sizing'));
  assert.ok(simple.text.includes('RFP architecture review'));
});

test('shouldNotifyTeams respects priority, noise, pendingLlmTriage, enabledAt, dedupe, and repeat cadence', () => {
  const t0 = 1_700_000_000_000;
  const baseCfg = {
    reminderIntervals: { critical: 15, high: 30 },
    teams: {
      enabled: true,
      webhookUrl: 'https://prod.logic.azure.com/hook',
      minPriority: 'needs_reply',
      repeatReminders: false,
      enabledAt: t0,
    },
  };

  const newWork = {
    id: 'p1::1',
    status: 'active',
    isNoise: false,
    pendingLlmTriage: false,
    unread: true,
    replied: false,
    priority: 'high',
    needsReply: true,
    isNewArrival: true,
    firstSeenAt: t0 + 1000,
    receivedAt: t0 + 1000,
    threadFingerprint: 'fp1',
    teamsNotifiedAt: null,
    teamsNotifiedFingerprint: '',
  };

  // Eligible new email -> send once
  assert.deepEqual(shouldNotifyTeams(newWork, baseCfg, t0 + 2000), { send: true, isReminder: false });

  // Noise, pendingLlmTriage, replied, read, too old, snoozed -> skip
  assert.equal(shouldNotifyTeams({ ...newWork, isNoise: true }, baseCfg, t0 + 2000).send, false);
  assert.equal(shouldNotifyTeams({ ...newWork, pendingLlmTriage: true }, baseCfg, t0 + 2000).send, false);
  assert.equal(shouldNotifyTeams({ ...newWork, replied: true }, baseCfg, t0 + 2000).send, false);
  assert.deepEqual(shouldNotifyTeams({ ...newWork, unread: false }, baseCfg, t0 + 2000), { send: false, reason: 'read' });
  assert.deepEqual(shouldNotifyTeams({ ...newWork, receivedAt: t0 - 30 * 3600000 }, baseCfg, t0 + 2000), { send: false, reason: 'too_old' });
  assert.equal(shouldNotifyTeams({ ...newWork, snoozedUntil: t0 + 60000 }, baseCfg, t0 + 2000).send, false);

  // Historical pre-enable email (even if firstSeenAt is now, receivedAt is before enabledAt) -> skip
  assert.equal(
    shouldNotifyTeams({ ...newWork, isNewArrival: false, firstSeenAt: t0 + 1000, receivedAt: t0 - 60000 }, baseCfg, t0 + 2000).send,
    false
  );

  // minPriority = critical skips high
  const critCfg = { ...baseCfg, teams: { ...baseCfg.teams, minPriority: 'critical' } };
  assert.equal(shouldNotifyTeams(newWork, critCfg, t0 + 2000).send, false);
  assert.equal(shouldNotifyTeams({ ...newWork, priority: 'critical' }, critCfg, t0 + 2000).send, true);

  // minPriority = all_work allows normal FYI
  const allCfg = { ...baseCfg, teams: { ...baseCfg.teams, minPriority: 'all_work' } };
  assert.equal(shouldNotifyTeams({ ...newWork, priority: 'normal', needsReply: false }, allCfg, t0 + 2000).send, true);

  // Dedupe: already notified for same thread -> do not resend when repeatReminders=false
  const notified = { ...newWork, teamsNotifiedAt: t0 + 2000, teamsNotifiedFingerprint: 'fp1' };
  assert.equal(shouldNotifyTeams(notified, baseCfg, t0 + 40 * 60000).send, false);

  // New reply in thread (different threadFingerprint) -> re-notify even without repeatReminders
  assert.deepEqual(
    shouldNotifyTeams({ ...notified, threadFingerprint: 'fp2' }, baseCfg, t0 + 5000),
    { send: true, isReminder: false }
  );

  // repeatReminders=true respects cadence interval (30m for high)
  const repeatCfg = { ...baseCfg, teams: { ...baseCfg.teams, repeatReminders: true } };
  assert.equal(shouldNotifyTeams(notified, repeatCfg, t0 + 10 * 60000).send, false);
  assert.deepEqual(
    shouldNotifyTeams(notified, repeatCfg, t0 + 35 * 60000),
    { send: true, isReminder: true }
  );
});

test('sendTeamsNotification handles HTTP 202 Accepted (empty body) and errors gracefully', async () => {
  const email = { profileName: 'Work', sender: 'Bob', subject: 'Need approval', summary: 'Approve by 5 PM.', priority: 'high', needsReply: true };
  const okRes = await sendTeamsNotification(
    email,
    { teams: { enabled: true, webhookUrl: 'https://prod.logic.azure.com/invoke?sig=abc', payloadFormat: 'adaptive_card' } },
    async (url, opts) => {
      assert.equal(opts.method, 'POST');
      assert.ok(url.startsWith('https://'));
      return { ok: true, status: 202, async text() { return ''; } };
    }
  );
  assert.deepEqual(okRes, { ok: true, status: 202 });

  const errRes = await sendTeamsNotification(
    email,
    { teams: { enabled: true, webhookUrl: 'https://prod.logic.azure.com/invoke?sig=bad' } },
    async () => ({ ok: false, status: 403, async text() { return 'Invalid signature'; } })
  );
  assert.equal(errRes.ok, false);
  assert.equal(errRes.status, 403);
  assert.ok(errRes.error.includes('403'));

  const badUrlRes = await sendTeamsNotification(
    email,
    { teams: { enabled: true, webhookUrl: 'http://not-https.local/hook' } }
  );
  assert.equal(badUrlRes.ok, false);
});

test('Teams notifier excludes passive-loop emails unless boosted/flagged/all_work and never mislabels FYI as NEEDS REPLY', () => {
  const t0 = 1_700_000_000_000;
  const cfg = {
    teams: {
      enabled: true,
      webhookUrl: 'https://prod.logic.azure.com/hook',
      minPriority: 'needs_reply',
      repeatReminders: false,
      enabledAt: t0,
    },
  };
  const passiveCc = {
    id: 'p1::cc1',
    status: 'active',
    isNoise: false,
    isPassiveLoop: true,
    recipientRole: 'cc',
    involvement: 'cc_fyi',
    unread: true,
    replied: false,
    priority: 'normal',
    needsReply: false,
    isNewArrival: false,
    receivedAt: t0 + 1000,
    threadFingerprint: 'fp-cc',
  };

  assert.deepEqual(shouldNotifyTeams(passiveCc, cfg, t0 + 2000), { send: false, reason: 'passive_loop' });
  assert.equal(shouldNotifyTeams({ ...passiveCc, flagged: true }, cfg, t0 + 2000).send, true);
  assert.equal(shouldNotifyTeams({ ...passiveCc, boosted: true }, cfg, t0 + 2000).send, true);

  const allWorkCfg = { ...cfg, teams: { ...cfg.teams, minPriority: 'all_work' } };
  assert.equal(shouldNotifyTeams(passiveCc, allWorkCfg, t0 + 2000).send, true);

  // Header labels must never say NEEDS REPLY when needsReply is false
  const critFyiCard = buildTeamsPayload({ ...passiveCc, priority: 'critical', needsReply: false }, 'adaptive_card');
  assert.ok(critFyiCard.attachments[0].content.body[0].text.includes('URGENT · FYI'));

  const highFyiCard = buildTeamsPayload({ ...passiveCc, priority: 'high', needsReply: false }, 'adaptive_card');
  assert.ok(highFyiCard.attachments[0].content.body[0].text.includes('IMPORTANT FYI'));
  assert.ok(!highFyiCard.attachments[0].content.body[0].text.includes('NEEDS REPLY'));

  const ccFyiCard = buildTeamsPayload(passiveCc, 'adaptive_card');
  assert.ok(ccFyiCard.attachments[0].content.body[0].text.includes('CC · FYI'));
});

test('shouldNotifyTeams honors pauseRemindersOutsideWorkday quiet hours', () => {
  const nightNow = new Date(2026, 11, 30, 22, 30, 0, 0).getTime();
  const dayNow = new Date(2026, 11, 30, 10, 30, 0, 0).getTime();
  const cfg = {
    pauseRemindersOutsideWorkday: true,
    goals: { workdayStartHour: 9, workdayEndHour: 18 },
    teams: {
      enabled: true,
      webhookUrl: 'https://prod.logic.azure.com/hook',
      minPriority: 'needs_reply',
      repeatReminders: false,
      enabledAt: dayNow - 3600000,
    },
  };
  const email = {
    id: 'p1::q1',
    status: 'active',
    isNoise: false,
    pendingLlmTriage: false,
    unread: true,
    replied: false,
    priority: 'high',
    needsReply: true,
    isNewArrival: true,
    receivedAt: nightNow - 1000,
    threadFingerprint: 'fp-q1',
  };

  assert.deepEqual(shouldNotifyTeams(email, cfg, nightNow), { send: false, reason: 'quiet_hours' });
  assert.deepEqual(shouldNotifyTeams({ ...email, receivedAt: dayNow - 1000 }, cfg, dayNow), { send: true, isReminder: false });
  assert.deepEqual(
    shouldNotifyTeams(email, { ...cfg, pauseRemindersOutsideWorkday: false }, nightNow),
    { send: true, isReminder: false }
  );
});
