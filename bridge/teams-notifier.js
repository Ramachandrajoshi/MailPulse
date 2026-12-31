'use strict';

const { getIntervalMinutes, isOutsideWorkdayQuietHours } = require('./reminder-engine');
const { isEmailTooOld } = require('./time-parser');

function isValidWebhookUrl(url) {
  const raw = String(url || '').trim();
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function shouldNotifyTeams(email, config = {}, now = Date.now()) {
  if (isOutsideWorkdayQuietHours(config, now)) {
    return { send: false, reason: 'quiet_hours' };
  }
  const teams = config?.teams || {};
  if (!teams.enabled || !teams.webhookUrl) {
    return { send: false, reason: 'disabled' };
  }
  if (!email || email.status !== 'active') {
    return { send: false, reason: 'inactive' };
  }
  if (email.isNoise && !email.boosted) {
    return { send: false, reason: 'noise' };
  }
  if (email.pendingLlmTriage) {
    return { send: false, reason: 'pending_llm' };
  }
  if (email.replied) {
    return { send: false, reason: 'replied' };
  }
  if (config.ignoreReadEmails !== false && !email.unread && !email.boosted) {
    return { send: false, reason: 'read' };
  }
  if (!email.boosted && isEmailTooOld(email, config.maxEmailAgeHours ?? 24, now)) {
    return { send: false, reason: 'too_old' };
  }
  if (email.snoozedUntil && email.snoozedUntil > now) {
    return { send: false, reason: 'snoozed' };
  }

  const minPriority = teams.minPriority || 'needs_reply';
  const isPassive = Boolean(email.isPassiveLoop && !email.boosted && !email.flagged);
  if (isPassive && minPriority !== 'all_work') {
    return { send: false, reason: 'passive_loop' };
  }

  let matchesPriority = false;
  if (minPriority === 'critical') {
    matchesPriority = Boolean(email.priority === 'critical' || email.boosted);
  } else if (minPriority === 'all_work') {
    matchesPriority = Boolean(!email.isNoise || email.boosted);
  } else {
    // 'needs_reply' (default): urgent, high, flagged, boosted, or needsReply
    matchesPriority = Boolean(
      email.needsReply ||
      email.priority === 'critical' ||
      email.priority === 'high' ||
      email.flagged ||
      email.boosted
    );
  }

  if (!matchesPriority) {
    return { send: false, reason: 'below_threshold' };
  }

  // Prevent flooding Teams with historical emails that existed before Teams alerts were enabled
  const effectiveReceivedAt = Number.isFinite(email.receivedAt) ? email.receivedAt : (email.firstSeenAt || 0);
  const isHistorical = Boolean(
    !email.isNewArrival &&
    teams.enabledAt &&
    effectiveReceivedAt < teams.enabledAt
  );
  if (isHistorical && !(teams.repeatReminders && email.teamsNotifiedAt)) {
    return { send: false, reason: 'historical' };
  }

  const threadFp = String(email.threadFingerprint || '');
  const neverNotifiedForThread = !email.teamsNotifiedAt || (threadFp && email.teamsNotifiedFingerprint !== threadFp);
  if (neverNotifiedForThread) {
    return { send: true, isReminder: false };
  }

  if (teams.repeatReminders) {
    const intervalMin = getIntervalMinutes(email.priority, email.boosted, config);
    const intervalMs = intervalMin * 60000;
    if (now - email.teamsNotifiedAt >= intervalMs) {
      return { send: true, isReminder: true };
    }
  }

  return { send: false, reason: 'already_notified' };
}

function buildHeaderMeta(email, options = {}) {
  const isReminder = Boolean(options.isReminder);
  const prio = String(email.priority || 'normal');
  const isActionable = Boolean(email.needsReply || email.flagged || email.boosted);
  if (isReminder) {
    if (!isActionable) {
      return {
        label: prio === 'critical' ? 'REMINDER · URGENT FYI' : 'REMINDER · FYI',
        color: prio === 'critical' ? 'Attention' : 'Accent',
      };
    }
    return {
      label: prio === 'critical' ? 'REMINDER · URGENT' : 'REMINDER · NEEDS REPLY',
      color: prio === 'critical' ? 'Attention' : 'Warning',
    };
  }
  if (prio === 'critical') {
    return isActionable
      ? { label: 'URGENT EMAIL', color: 'Attention' }
      : { label: 'URGENT · FYI', color: 'Attention' };
  }
  if (isActionable) return { label: 'NEEDS REPLY', color: 'Warning' };
  if (prio === 'high') return { label: 'IMPORTANT FYI', color: 'Accent' };
  if (email.isPassiveLoop && (email.recipientRole === 'cc' || email.involvement === 'cc_fyi')) {
    return { label: 'CC · FYI', color: 'Accent' };
  }
  if (email.isPassiveLoop && email.involvement === 'other_addressed') {
    return { label: 'FYI · IN LOOP', color: 'Accent' };
  }
  return { label: 'NEW WORK EMAIL', color: 'Accent' };
}

function buildTeamsPayload(email, payloadFormat = 'adaptive_card', options = {}) {
  const header = buildHeaderMeta(email, options);
  const account = String(email.profileName || email.accountEmail || 'Outlook').trim();
  const sender = String(email.sender || 'Unknown sender').trim();
  const senderEmail = String(email.senderEmail || '').trim();
  const fromLine = senderEmail && !sender.toLowerCase().includes(senderEmail.toLowerCase())
    ? `${sender} <${senderEmail}>`
    : sender;
  const subject = String(email.subject || '(No subject)').trim();
  const summary = String(email.summary || email.preview || '').trim();
  const actionTag = String(email.actionTag || (email.needsReply ? 'Reply requested' : 'FYI')).trim();
  const receivedDisplay = String(email.receivedDisplay || email.timeText || 'Unknown').trim();
  const whyUrgent = String(
    email.urgencyReason ||
    (Array.isArray(email.reasons) ? email.reasons.filter(Boolean).join(' · ') : '') ||
    actionTag
  ).trim();

  if (payloadFormat === 'simple_json') {
    const lines = [
      `[${header.label}] ${account} · ${sender}`,
      subject,
      `Received: ${receivedDisplay}`,
      `Why urgent: ${whyUrgent}`,
    ];
    if (summary) lines.push(summary);
    const text = lines.join('\n').trim();
    return {
      title: `${header.label} — ${account}`,
      account,
      sender,
      senderEmail,
      subject,
      summary,
      actionTag,
      receivedAt: Number.isFinite(email.receivedAt) ? email.receivedAt : null,
      receivedDisplay,
      urgencyReason: whyUrgent,
      priority: email.priority || 'normal',
      needsReply: Boolean(email.needsReply),
      isReminder: Boolean(options.isReminder),
      text,
    };
  }

  const facts = [
    { title: 'Account', value: account },
    { title: 'From', value: fromLine },
    { title: 'Subject', value: subject },
    { title: 'Received', value: receivedDisplay },
    { title: email.priority === 'critical' ? 'Why urgent' : 'Why important', value: whyUrgent },
    { title: 'Action', value: actionTag },
  ];

  const body = [
    {
      type: 'TextBlock',
      text: `${header.label}  ·  ${account}`,
      weight: 'Bolder',
      size: 'Medium',
      color: header.color,
      wrap: true,
    },
    {
      type: 'FactSet',
      facts,
      spacing: 'Small',
    },
  ];

  if (summary) {
    body.push({
      type: 'TextBlock',
      text: summary,
      wrap: true,
      spacing: 'Small',
    });
  }

  const srcNote = email.summarySource && email.summarySource !== 'local'
    ? `Summary by ${email.summarySource}`
    : 'Local summary';
  body.push({
    type: 'TextBlock',
    text: `MailPulse · ${srcNote}`,
    isSubtle: true,
    size: 'Small',
    spacing: 'Medium',
    wrap: true,
  });

  return {
    type: 'message',
    attachments: [
      {
        contentType: 'application/vnd.microsoft.card.adaptive',
        contentUrl: null,
        content: {
          $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
          type: 'AdaptiveCard',
          version: '1.4',
          msteams: { width: 'Full' },
          body,
        },
      },
    ],
  };
}

async function sendTeamsNotification(email, config = {}, fetchImpl = globalThis.fetch, options = {}) {
  const teams = config?.teams || {};
  const webhookUrl = String(teams.webhookUrl || '').trim();
  if (!isValidWebhookUrl(webhookUrl)) {
    return { ok: false, status: 0, error: 'Teams webhook URL must be a valid https:// URL.' };
  }
  if (typeof fetchImpl !== 'function') {
    return { ok: false, status: 0, error: 'fetch is unavailable' };
  }

  const payloadFormat = teams.payloadFormat || 'adaptive_card';
  const payload = buildTeamsPayload(email, payloadFormat, options);
  const timeoutMs = options.timeoutMs || 10000;
  const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(timeoutMs)
    : undefined;

  try {
    const resp = await fetchImpl(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
    });
    // Power Automate / Teams Workflows commonly return 202 Accepted with an empty body
    if (resp.ok) {
      return { ok: true, status: resp.status };
    }
    let detail = '';
    try {
      const txt = await resp.text();
      if (txt) detail = `: ${txt.slice(0, 140)}`;
    } catch {
      // Ignore body read error
    }
    return { ok: false, status: resp.status, error: `Teams HTTP ${resp.status}${detail}` };
  } catch (err) {
    return { ok: false, status: 0, error: err?.message || String(err) };
  }
}

function buildGoalRecapPayload(scorecard, goals = [], pendingEmails = [], payloadFormat = 'adaptive_card', options = {}) {
  const kind = options.kind === 'eod' ? 'eod' : 'checkin';
  const allAchieved = Boolean(scorecard?.allAchieved);
  const title = kind === 'eod'
    ? (allAchieved ? 'END-OF-DAY RECAP · ALL ACHIEVED' : 'END-OF-DAY RECAP')
    : 'DAILY GOALS CHECK-IN';
  const color = allAchieved ? 'Good' : (kind === 'eod' ? 'Warning' : 'Accent');
  const dateStr = String(scorecard?.date || '');
  const goalsSummary = scorecard?.goalsTotal > 0
    ? `${scorecard.goalsDone} / ${scorecard.goalsTotal} (${scorecard.goalsPct}%)`
    : 'No goals set yet';
  const repliesSummary = `${scorecard?.repliedToday || 0} replied today · ${scorecard?.pendingReplies || 0} pending`;

  const goalLines = (Array.isArray(goals) ? goals : []).slice(0, 12).map(
    (g) => `${g.done ? '✅' : '⬜'} ${String(g.text || '').trim()}`
  );
  const pendingLines = (Array.isArray(pendingEmails) ? pendingEmails : []).slice(0, 3).map(
    (e) => `• [${e.profileName || 'Outlook'}] ${e.sender}: ${e.subject}`
  );

  if (payloadFormat === 'simple_json') {
    const parts = [
      `[${title}] ${dateStr}`,
      `Goals: ${goalsSummary}`,
      `Replies: ${repliesSummary}`,
    ];
    if (goalLines.length > 0) parts.push('', 'Today’s Goals:', ...goalLines);
    if (pendingLines.length > 0) parts.push('', 'Still waiting on reply:', ...pendingLines);
    return {
      title,
      kind,
      date: dateStr,
      goalsDone: scorecard?.goalsDone || 0,
      goalsTotal: scorecard?.goalsTotal || 0,
      repliedToday: scorecard?.repliedToday || 0,
      pendingReplies: scorecard?.pendingReplies || 0,
      allAchieved,
      goals: (Array.isArray(goals) ? goals : []).map((g) => ({ text: g.text, done: Boolean(g.done) })),
      pendingEmails: (Array.isArray(pendingEmails) ? pendingEmails : []).slice(0, 3).map((e) => ({
        profileName: e.profileName,
        sender: e.sender,
        subject: e.subject,
      })),
      text: parts.join('\n'),
    };
  }

  const body = [
    {
      type: 'TextBlock',
      text: title,
      weight: 'Bolder',
      size: 'Medium',
      color,
      wrap: true,
    },
    {
      type: 'FactSet',
      spacing: 'Small',
      facts: [
        { title: 'Date', value: dateStr || 'Today' },
        { title: 'Goals', value: goalsSummary },
        { title: 'Replies', value: repliesSummary },
      ],
    },
  ];

  if (goalLines.length > 0) {
    body.push({
      type: 'TextBlock',
      text: `**Today’s Goals**\n${goalLines.join('\n')}`,
      wrap: true,
      spacing: 'Small',
    });
  }

  if (pendingLines.length > 0) {
    body.push({
      type: 'TextBlock',
      text: `**Still Waiting on Reply**\n${pendingLines.join('\n')}`,
      wrap: true,
      spacing: 'Small',
    });
  }

  body.push({
    type: 'TextBlock',
    text: 'MailPulse Daily Tracker',
    isSubtle: true,
    size: 'Small',
    spacing: 'Medium',
    wrap: true,
  });

  return {
    type: 'message',
    attachments: [
      {
        contentType: 'application/vnd.microsoft.card.adaptive',
        contentUrl: null,
        content: {
          $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
          type: 'AdaptiveCard',
          version: '1.4',
          msteams: { width: 'Full' },
          body,
        },
      },
    ],
  };
}

async function sendTeamsGoalRecap(scorecard, goals, pendingEmails, config = {}, fetchImpl = globalThis.fetch, options = {}) {
  const teams = config?.teams || {};
  const webhookUrl = String(teams.webhookUrl || '').trim();
  if (!isValidWebhookUrl(webhookUrl)) {
    return { ok: false, status: 0, error: 'Teams webhook URL must be a valid https:// URL.' };
  }
  if (typeof fetchImpl !== 'function') {
    return { ok: false, status: 0, error: 'fetch is unavailable' };
  }

  const payload = buildGoalRecapPayload(scorecard, goals, pendingEmails, teams.payloadFormat || 'adaptive_card', options);
  const timeoutMs = options.timeoutMs || 10000;
  const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(timeoutMs)
    : undefined;

  try {
    const resp = await fetchImpl(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
    });
    if (resp.ok) {
      return { ok: true, status: resp.status };
    }
    let detail = '';
    try {
      const txt = await resp.text();
      if (txt) detail = `: ${txt.slice(0, 140)}`;
    } catch {
      // Ignore body read error
    }
    return { ok: false, status: resp.status, error: `Teams HTTP ${resp.status}${detail}` };
  } catch (err) {
    return { ok: false, status: 0, error: err?.message || String(err) };
  }
}

module.exports = {
  isValidWebhookUrl,
  shouldNotifyTeams,
  buildTeamsPayload,
  sendTeamsNotification,
  buildGoalRecapPayload,
  sendTeamsGoalRecap,
};
