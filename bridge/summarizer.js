'use strict';

const {
  buildUserIdentity,
  extractLatestMessageText,
  extractPriorThreadContext,
  analyzeInvolvement,
} = require('./addressing');

const TRIAGE_VERSION = 5;

const BUILTIN_URGENT_KEYWORDS = [
  'urgent',
  'asap',
  'eod',
  'end of day',
  'deadline',
  'action required',
  'please respond',
  'please confirm',
  'blocker',
  'blocked',
  'outage',
  'incident',
  'escalation',
  'escalated',
  'approval',
  'approve',
  'sign off',
  'waiting on',
  'follow up',
  'reminder',
  'sev1',
  'sev 1',
  'p0',
  'p1',
  'critical',
  'overdue',
  'immediately',
  'time sensitive',
];

const ASK_PHRASES = [
  'could you',
  'can you',
  'would you',
  'let me know',
  'please share',
  'please review',
  'please provide',
  'please send',
  'please check',
  'please update',
  'please confirm',
  'please approve',
  'need your',
  'your thoughts',
  'thoughts?',
  'confirm',
  'reply',
  'feedback',
  'when can you',
  'are you available',
  'any update',
];

const AUTOMATED_PATTERNS = [
  'noreply',
  'no-reply',
  'donotreply',
  'do-not-reply',
  'promo.',
  'promotions@',
  'marketing@',
  'newsletter',
  'news@',
  'digest@',
  'updates@',
  'notifications@',
  'notification@',
  'unsubscribe',
  'view in browser',
  'manage preferences',
  'opt out',
  'limited time',
  'register now',
  '% off',
  'webinar',
  'automated message',
  'auto-generated',
  'mailer-daemon',
  'postmaster@',
];

const NOISE_CATEGORIES = new Set([
  'promotions',
  'social',
  'newsletters',
  'newsletter',
  'forums',
  'advertising',
  'marketing',
]);

const TEAMS_SHAREPOINT_PATTERNS = [
  'teams.mail.microsoft',
  'in teams',
  'sent a message',
  'missed activity',
  'sharepointonline.com',
  'recording has expired',
  'shared a file with you',
  'yammer.com',
  'viva@',
];

const MEETING_BOT_PATTERNS = [
  'read ai',
  'via read ai',
  'read assistant',
  'read.ai',
  'otter.ai',
  'fireflies.ai',
  'fathom.video',
  'gong.io',
  'meeting report',
  'meeting recap',
  'meeting summary',
  'ai companion summary',
];

const SYSTEM_SECURITY_PATTERNS = [
  'quarantine@',
  'messaging.microsoft.com',
  'messages in quarantine',
  'microsoft 365 security',
  'mailer-daemon',
  'postmaster@',
  'calendar-notification',
];

const AUTOMATED_SUBJECT_PREFIX_RE = /^(accepted|declined|tentative|canceled|cancelled|reminder|out of office|automatic reply)\s*:/i;

const WORK_SIGNAL_KEYWORDS = [
  'proposal',
  'rfp',
  'rfq',
  'opportunity',
  'architecture',
  'solution',
  'poc',
  'demo',
  'customer',
  'client',
  'deployment',
  'production',
  'access',
  'query',
  'review',
  'sow',
  'estimate',
  'sizing',
  'design',
  'migration',
  'security review',
  'deploy',
  'security',
  'vpn',
  'rdp',
  'server',
  'infrastructure',
];

function detectNoise(email, config = {}) {
  const sender = cleanWhitespace(email.sender);
  const senderEmail = cleanWhitespace(email.senderEmail).toLowerCase();
  const subject = cleanWhitespace(email.subject);
  const preview = cleanWhitespace(email.preview);
  const bodyExcerpt = cleanWhitespace(email.bodyExcerpt);
  const lowerSender = `${sender} ${senderEmail}`.toLowerCase();
  const lowerSubj = subject.toLowerCase();
  const combined = `${lowerSender} ${lowerSubj} ${preview.toLowerCase()} ${bodyExcerpt.toLowerCase()}`;

  // User overrides always win: VIP, Flagged, or Boosted/Pinned
  const vipSenders = Array.isArray(config.vipSenders) ? config.vipSenders : [];
  const isVip = vipSenders.some((v) => v && lowerSender.includes(String(v).toLowerCase().trim()));
  if (isVip || email.flagged || email.boosted) {
    return { isNoise: false, reason: '' };
  }

  // 1. Explicitly muted senders
  const ignoredSenders = Array.isArray(config.ignoredSenders) ? config.ignoredSenders : [];
  const matchedIgnored = ignoredSenders.find((v) => v && lowerSender.includes(String(v).toLowerCase().trim()));
  if (matchedIgnored) {
    return { isNoise: true, reason: `Muted sender (${matchedIgnored})` };
  }

  // 2. Outlook category tags (Promotions, Social, Newsletters, etc.)
  const categories = Array.isArray(email.categories) ? email.categories : [];
  const noiseCat = categories.find((c) => NOISE_CATEGORIES.has(String(c || '').toLowerCase().trim()));
  if (noiseCat) {
    return { isNoise: true, reason: `Outlook category: ${noiseCat}` };
  }

  // 3. Teams / SharePoint / Viva notifications
  if (TEAMS_SHAREPOINT_PATTERNS.some((p) => combined.includes(p))) {
    return { isNoise: true, reason: 'Teams / SharePoint notification' };
  }

  // 4. Automated meeting bots & recaps (Read AI, Otter, Fireflies, etc.)
  if (MEETING_BOT_PATTERNS.some((p) => combined.includes(p))) {
    return { isNoise: true, reason: 'Meeting bot / automated recap' };
  }

  // 5. System, quarantine, bounce, and calendar reminder automation
  if (SYSTEM_SECURITY_PATTERNS.some((p) => combined.includes(p)) || AUTOMATED_SUBJECT_PREFIX_RE.test(subject)) {
    return { isNoise: true, reason: 'System / calendar notice' };
  }

  // 6. Promotions, ads, newsletters & bulk no-reply mail
  if (AUTOMATED_PATTERNS.some((p) => lowerSender.includes(p) || combined.includes(p))) {
    return { isNoise: true, reason: 'Promotion / newsletter / no-reply' };
  }

  return { isNoise: false, reason: '' };
}

function cleanWhitespace(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

function stripSubjectPrefixes(subject) {
  return cleanWhitespace(subject).replace(/^((re|fw|fwd)\s*:\s*)+/i, '').trim();
}

function stripGreeting(text) {
  let out = cleanWhitespace(text);
  // Strip common opening salutations at the start of an excerpt
  out = out.replace(
    /^(hi|hello|hey|dear|good\s+(morning|afternoon|evening))\b[^,.!:\n]{0,45}[,.!:]\s*/i,
    ''
  );
  // Strip "Hope you are doing well." style filler
  out = out.replace(/^i?\s*hope\s+(you('re|\s+are)\s+(doing\s+)?well|this\s+(email\s+)?finds\s+you\s+well)[.!]\s*/i, '');
  return out.trim();
}

function truncateText(text, maxLen = 170) {
  const clean = cleanWhitespace(text);
  if (clean.length <= maxLen) return clean;
  const cut = clean.slice(0, maxLen - 1);
  const lastSpace = cut.lastIndexOf(' ');
  return `${(lastSpace > maxLen * 0.6 ? cut.slice(0, lastSpace) : cut).trim()}…`;
}

function splitSentences(text) {
  const cleaned = stripGreeting(text);
  if (!cleaned) return [];
  const raw = cleaned
    .replace(/\r\n/g, '\n')
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => cleanWhitespace(s))
    .filter((s) => s.length >= 12);
  return raw;
}

function scoreSentenceForSummary(sentence, keywords) {
  const lower = sentence.toLowerCase();
  let score = 0;
  if (sentence.includes('?')) score += 4;
  for (const kw of keywords) {
    if (lower.includes(kw)) score += 3;
  }
  for (const phrase of ASK_PHRASES) {
    if (lower.includes(phrase)) score += 2.5;
  }
  if (/\b(today|tomorrow|eod|deadline|by\s+\d|monday|tuesday|wednesday|thursday|friday|asap)\b/i.test(lower)) {
    score += 3;
  }
  // Prefer crisp, informative sentences
  if (sentence.length >= 30 && sentence.length <= 160) score += 1.5;
  if (lower.startsWith('thanks') || lower.startsWith('thank you') || lower.startsWith('best regards') || lower.startsWith('kind regards') || lower.startsWith('sent from')) {
    score -= 5;
  }
  return score;
}

function buildExtractiveSummary(subject, bodyExcerpt, preview, allUrgentKeywords) {
  const source = cleanWhitespace(bodyExcerpt) || cleanWhitespace(preview);
  const cleanSubj = stripSubjectPrefixes(subject);

  if (!source) {
    return truncateText(cleanSubj || 'New message (no preview available).', 170);
  }

  const sentences = splitSentences(source);
  if (sentences.length === 0) {
    const cleaned = stripGreeting(source);
    return truncateText(cleaned || cleanSubj || source, 170);
  }

  if (sentences.length === 1) {
    return truncateText(sentences[0], 170);
  }

  const ranked = sentences
    .map((text, index) => ({
      text,
      index,
      score: scoreSentenceForSummary(text, allUrgentKeywords) + (index === 0 ? 0.5 : 0),
    }))
    .sort((a, b) => b.score - a.score || a.index - b.index);

  const chosen = [ranked[0]];
  if (ranked[1] && ranked[0].text.length < 115 && ranked[1].score >= 0) {
    chosen.push(ranked[1]);
  }
  chosen.sort((a, b) => a.index - b.index);

  const joined = chosen.map((c) => c.text).join(' ');
  return truncateText(joined, 170);
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchesKeyword(lowerText, kw) {
  const clean = kw.trim().toLowerCase();
  if (!clean) return false;
  if (clean.includes(' ') || clean.length >= 5) {
    return lowerText.includes(clean);
  }
  const re = new RegExp(`\\b${escapeRegExp(clean)}\\b`, 'i');
  return re.test(lowerText);
}

function buildUrgencyReason(reasons, actionTag, priority, isNoise = false, noiseReason = '') {
  if (isNoise) {
    return truncateText(noiseReason || 'Filtered noise', 160);
  }
  const rawList = Array.isArray(reasons) ? reasons : [];
  const informative = rawList
    .map((r) => cleanWhitespace(r))
    .filter(Boolean)
    .filter((r) => {
      const lower = r.toLowerCase();
      return lower !== 'unread' && lower !== 'already replied';
    });

  const seen = new Set();
  const deduped = [];
  for (const r of informative) {
    const key = r.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      deduped.push(r);
    }
  }

  if (deduped.length > 0) {
    return truncateText(deduped.slice(0, 3).join(' · '), 160);
  }
  if (actionTag && actionTag !== 'FYI' && actionTag !== 'Replied') {
    return truncateText(actionTag, 160);
  }
  return 'Unread work email';
}

function analyzeEmailLocal(email, config = {}) {
  const sender = cleanWhitespace(email.sender);
  const senderEmail = cleanWhitespace(email.senderEmail).toLowerCase();
  const subject = cleanWhitespace(email.subject);
  const preview = cleanWhitespace(email.preview);
  const bodyExcerpt = cleanWhitespace(email.bodyExcerpt);

  const unread = Boolean(email.unread);
  const flagged = Boolean(email.flagged);
  const highImportance = Boolean(email.highImportance);
  const mentioned = Boolean(email.mentioned);
  const replied = Boolean(email.replied);
  const ignoreReadEmails = config.ignoreReadEmails !== false;

  const lowerSender = `${sender} ${senderEmail}`.toLowerCase();

  const vipSenders = Array.isArray(config.vipSenders) ? config.vipSenders : [];
  const customKeywords = Array.isArray(config.urgentKeywords) ? config.urgentKeywords : [];
  const allKeywords = [...BUILTIN_URGENT_KEYWORDS, ...customKeywords.filter(Boolean).map((k) => k.toLowerCase())];

  const noise = detectNoise(email, config);
  const treatCcAsFyi = config.treatCcAsFyi !== false;
  const inv = analyzeInvolvement(email, config);
  const latestText = inv.latestText || '';
  const combinedText = `${subject} ${latestText}`.toLowerCase();
  const askText = `${subject} ${latestText.slice(0, 600)}`.toLowerCase();

  if (noise.isNoise && config.filterNoise !== false) {
    return {
      summary: buildExtractiveSummary(subject, latestText || bodyExcerpt, latestText ? '' : preview, allKeywords),
      actionTag: 'Filtered',
      importanceScore: 5,
      priority: 'low',
      needsReply: false,
      reasons: [noise.reason],
      urgencyReason: noise.reason,
      source: 'local',
      hasAsk: false,
      isAutomated: true,
      isNoise: true,
      noiseReason: noise.reason,
      recipientRole: inv.recipientRole,
      toPosition: inv.toPosition,
      isPrimaryTo: Boolean(inv.isPrimaryTo),
      userParticipatedInThread: Boolean(email.userParticipatedInThread),
      involvement: inv.involvement,
      isPassiveLoop: false,
      userMentioned: inv.userMentioned,
      mentionStrength: inv.mentionStrength,
      addressedNames: inv.addressedNames,
      involvementReason: inv.involvementReason,
      triageVersion: TRIAGE_VERSION,
    };
  }

  let score = 25;
  const reasons = [];

  if (unread) {
    score += 15;
    reasons.push('Unread');
  }
  if (flagged) {
    score += 25;
    reasons.push('Flagged');
  }
  if (highImportance) {
    score += 25;
    reasons.push('High importance');
  }
  if (mentioned) {
    score += 20;
    reasons.push('@Mentioned');
  } else if (inv.involvement === 'cc_mentioned' && inv.userMentioned) {
    score += 20;
    reasons.push(inv.involvementReason || 'Mentioned in CC');
  }

  const matchedVip = vipSenders.find((v) => v && lowerSender.includes(String(v).toLowerCase().trim()));
  if (matchedVip) {
    score += 30;
    reasons.push(`VIP (${matchedVip})`);
  }

  const matchedKeywords = [];
  for (const kw of allKeywords) {
    if (matchesKeyword(combinedText, kw)) {
      if (!matchedKeywords.includes(kw)) matchedKeywords.push(kw);
    }
  }
  if (matchedKeywords.length === 1) {
    score += 15;
    reasons.push(`Keyword: ${matchedKeywords[0]}`);
  } else if (matchedKeywords.length >= 2) {
    score += 25;
    reasons.push(`Keywords: ${matchedKeywords.slice(0, 2).join(', ')}`);
  }

  // Subtle boost for genuine project / work signals from non-noise senders
  const matchedWorkKw = WORK_SIGNAL_KEYWORDS.filter((kw) => matchesKeyword(combinedText, kw));
  if (!noise.isNoise && matchedWorkKw.length > 0) {
    score += matchedWorkKw.length >= 2 ? 12 : 8;
    reasons.push(`Work signal: ${matchedWorkKw.slice(0, 2).join(', ')}`);
  }

  const hasQuestionMark = /\?/.test(subject) || /\?/.test(latestText.slice(0, 500));
  const matchedAskPhrase = ASK_PHRASES.find((p) => askText.includes(p));
  const hasAsk = Boolean(hasQuestionMark || matchedAskPhrase);
  if (hasAsk) {
    score += 15;
    reasons.push('Direct question / request');
  }

  const isAutomated = AUTOMATED_PATTERNS.some((p) => lowerSender.includes(p) || combinedText.includes('unsubscribe'));
  if (isAutomated && !matchedVip && !flagged) {
    score -= 35;
    reasons.push('Automated / bulk');
  }

  if (replied) {
    score -= 30;
    reasons.push('Already replied');
  }

  const participated = Boolean(email.userParticipatedInThread);
  if (!replied && inv.isPrimaryTo) {
    score += 15;
    reasons.push(inv.toCount === 1 ? 'Direct email to you' : 'Primary recipient (To #1)');
  } else if (!replied && inv.recipientRole === 'to') {
    score += 8;
    reasons.push('Direct recipient (To)');
  }
  if (!replied && participated) {
    score += 15;
    reasons.push('Active thread reply');
  }

  score = Math.max(0, Math.min(100, Math.round(score)));

  let priority = 'low';
  if (score >= 75) priority = 'critical';
  else if (score >= 50) priority = 'high';
  else if (score >= 25) priority = 'normal';

  let needsReply = replied
    ? false
    : (!unread && ignoreReadEmails && !email.boosted)
      ? false
      : (flagged || (!isAutomated && (hasAsk || highImportance || mentioned || (inv.involvement === 'cc_mentioned' && inv.userMentioned) || inv.isPrimaryTo || (participated && score >= 50) || score >= 55)));

  let actionTag = 'FYI';
  if (replied) {
    actionTag = 'Replied';
  } else if (matchedKeywords.some((k) => /approv|sign off/i.test(k))) {
    actionTag = 'Approval needed';
  } else if (matchedKeywords.some((k) => /urgent|asap|eod|deadline|outage|incident|sev|p0|p1|overdue|escalat|blocker/i.test(k))) {
    actionTag = 'Deadline / Urgent';
  } else if (flagged) {
    actionTag = 'Flagged';
  } else if (mentioned || (inv.involvement === 'cc_mentioned' && inv.userMentioned)) {
    actionTag = 'Mentioned';
  } else if (hasAsk) {
    actionTag = 'Reply requested';
  } else if (needsReply) {
    actionTag = 'Review & reply';
  }

  const effectivePassive = Boolean(treatCcAsFyi && inv.isPassiveLoop && !flagged && !email.boosted);
  if (effectivePassive && !replied) {
    needsReply = false;
    if (inv.involvement === 'self_sent') {
      score = Math.min(score, 20);
      priority = 'low';
      actionTag = 'Sent by you';
    } else {
      score = Math.min(score, 44);
      priority = 'normal';
      actionTag = inv.involvement === 'cc_fyi'
        ? 'CC · FYI'
        : inv.involvement === 'other_addressed'
          ? 'FYI · In loop'
          : 'FYI';
    }
    if (inv.involvementReason) {
      reasons.unshift(inv.involvementReason);
    }
  }

  const urgencyReason = replied
    ? 'Already replied'
    : effectivePassive && inv.involvementReason
      ? inv.involvementReason
      : buildUrgencyReason(reasons, actionTag, priority, false, '');

  const summary = buildExtractiveSummary(subject, latestText, '', allKeywords);

  return {
    summary,
    actionTag,
    importanceScore: score,
    priority,
    needsReply,
    reasons,
    urgencyReason,
    source: 'local',
    hasAsk,
    isAutomated,
    isNoise: false,
    noiseReason: '',
    recipientRole: inv.recipientRole,
    toPosition: inv.toPosition,
    isPrimaryTo: Boolean(inv.isPrimaryTo),
    userParticipatedInThread: participated,
    involvement: inv.involvement,
    isPassiveLoop: effectivePassive,
    userMentioned: inv.userMentioned,
    mentionStrength: inv.mentionStrength,
    addressedNames: inv.addressedNames,
    involvementReason: inv.involvementReason,
    triageVersion: TRIAGE_VERSION,
  };
}

function parseJsonLoose(text) {
  const raw = String(text || '').trim();
  if (!raw) throw new Error('Empty LLM response');
  try {
    return JSON.parse(raw);
  } catch {
    const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced) {
      return JSON.parse(fenced[1].trim());
    }
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start !== -1 && end > start) {
      return JSON.parse(raw.slice(start, end + 1));
    }
    throw new Error('Could not parse JSON from LLM response');
  }
}

function buildLlmPrompt(email, localResult, config = {}) {
  const identity = buildUserIdentity(email, config);
  const latestText = extractLatestMessageText(email.bodyExcerpt, email.preview, email.latestBodyExcerpt);
  const priorThreadContext = extractPriorThreadContext(
    email.bodyExcerpt,
    latestText,
    email.threadHistory,
    email.threadContext
  );
  const body = cleanWhitespace(latestText || email.preview).slice(0, 1400);
  const latestPreview = cleanWhitespace(email.preview).slice(0, 400);
  const roleContext = cleanWhitespace(config.userRoleContext) ||
    'Prioritize direct client or stakeholder emails, project deliverables, technical queries, escalations, approvals, and direct official requests from colleagues.';
  const cats = Array.isArray(email.categories) && email.categories.length > 0 ? email.categories.join(', ') : 'none';
  const toList = Array.isArray(email.toRecipients) && email.toRecipients.length > 0 ? email.toRecipients.slice(0, 8).join(', ') : 'unknown';
  const ccList = Array.isArray(email.ccRecipients) && email.ccRecipients.length > 0 ? email.ccRecipients.slice(0, 8).join(', ') : 'none';
  const userNames = Array.from(identity.fullNames);
  const userEmails = identity.emails instanceof Set ? Array.from(identity.emails) : (identity.accountEmail ? [identity.accountEmail] : []);
  const userIdentityLine = identity.hasIdentity
    ? `names=[${userNames.join(', ') || 'none'}], aliases=[${identity.aliases.join(', ') || 'none'}], emails=[${userEmails.join(', ') || 'none'}]`
    : 'unknown';
  const addressedNames = Array.isArray(localResult.addressedNames) && localResult.addressedNames.length > 0
    ? localResult.addressedNames.join(', ')
    : 'none';
  const toPositionLabel = localResult.isPrimaryTo
    ? '1st/primary in To'
    : (Number.isInteger(localResult.toPosition) && localResult.toPosition >= 0 ? `#${localResult.toPosition + 1} in To` : 'unknown');

  return [
    'You are an executive email triage assistant filtering noise aggressively so the user is only reminded about genuinely important work.',
    `User role & triage criteria: ${roleContext}`,
    '',
    'Classification rules:',
    '- Mark "shouldIgnore": true and "category": "noise" (with "importanceScore" <= 15, "needsReply": false, "addressedToUser": false) for ANY promotion, ad, newsletter, PR/industry association blast, webinar invite, Microsoft Teams notification, SharePoint alert, automated meeting bot recap (Read AI, Otter, Fireflies), calendar reminder, or security/quarantine digest.',
    '- Mark "shouldIgnore": false, "category": "work_fyi", "addressedToUser": false, "needsReply": false, and "importanceScore" <= 40 when:',
    '  * The user is only in CC and NOT directly asked or @mentioned in the latest message.',
    '  * The latest message explicitly greets/addresses someone else (e.g. "Dear Jordan,", "Dear Taylor,") and does not ask THIS user to act.',
    '  * The latest message is a group/broadcast greeting (e.g. "Dear all,", "Hi Team,") without directly asking THIS user.',
    '  * The user is only mentioned in third-person narrative (e.g. "I spoke with Alex yesterday; Jordan please send the quote").',
    '  * The email says FYI / no action needed / keeping you in the loop.',
    '- Ignore quoted history and signatures when deciding whether a CC user is mentioned.',
    '- IMPORTANT: Direct replies where the user is 1st/primary in To OR previously participated in the conversation thread — even WITHOUT a greeting, name, or "?" — ARE "addressedToUser": true and should be scored >= 60 ("work_action" or important direct reply) when they communicate technical decisions, security/access changes, timelines, or follow-ups relevant to the user\'s work. Use "Prior thread context" strictly as background to understand what the latest reply is about.',
    '- Mark "shouldIgnore": false, "category": "work_action", "addressedToUser": true (with "needsReply": true and "importanceScore" >= 60) for real customer/client emails, project or technical architecture queries, presales/RFP/opportunity discussions, approvals, or direct colleague requests needing THIS user to respond.',
    '',
    'Return ONLY a valid JSON object with keys:',
    '- "summary": concise 1-sentence summary (max 170 chars), focus on what is being asked or decided.',
    '- "actionTag": short 2-3 word label (e.g. "Approval needed", "Customer query", "Reply requested", "CC · FYI", "FYI · In loop", "FYI", "Filtered").',
    '- "needsReply": boolean.',
    '- "addressedToUser": boolean.',
    '- "importanceScore": integer 0 to 100.',
    '- "shouldIgnore": boolean.',
    '- "category": "work_action" | "work_fyi" | "noise".',
    '- "reason": concise explanation of WHY this email is urgent/important or why it is FYI/ignored (max 140 chars).',
    '',
    `User identity: ${userIdentityLine}`,
    `User emails: ${userEmails.length > 0 ? userEmails.join(', ') : 'none'}`,
    `Recipient role: ${localResult.recipientRole || email.recipientRole || 'unknown'}`,
    `To position: ${toPositionLabel}`,
    `Active thread participation: ${Boolean(email.userParticipatedInThread || localResult.userParticipatedInThread)}`,
    `To: ${toList}`,
    `Cc: ${ccList}`,
    `Addressing analysis: involvement=${localResult.involvement || 'unknown'}, userMentioned=${Boolean(localResult.userMentioned)}, addressedNames=[${addressedNames}], reason=${localResult.involvementReason || 'none'}`,
    `From: ${email.sender || 'Unknown'} ${email.senderEmail ? `<${email.senderEmail}>` : ''}`,
    `Subject: ${email.subject || '(no subject)'}`,
    `Received: ${email.receivedDisplay || email.timeText || 'unknown'}`,
    `Outlook categories: ${cats}`,
    `Flags: unread=${Boolean(email.unread)}, flagged=${Boolean(email.flagged)}, highImportance=${Boolean(email.highImportance)}, mentioned=${Boolean(email.mentioned)}, replied=${Boolean(email.replied)}`,
    `Heuristic baseline score: ${localResult.importanceScore}`,
    `Latest preview: ${latestPreview || '(none)'}`,
    `Latest body: ${body || '(no preview)'}`,
    `Prior thread context (background only): ${priorThreadContext || '(none)'}`,
  ].join('\n');
}

function priorityFromScore(score) {
  if (score >= 75) return 'critical';
  if (score >= 50) return 'high';
  if (score >= 25) return 'normal';
  return 'low';
}

function mergeLlmOutput(parsed, localResult, provider, email = {}, config = {}) {
  const summary = typeof parsed.summary === 'string' && parsed.summary.trim()
    ? truncateText(parsed.summary, 180)
    : localResult.summary;
  let actionTag = typeof parsed.actionTag === 'string' && parsed.actionTag.trim()
    ? truncateText(parsed.actionTag, 32)
    : localResult.actionTag;
  let needsReply = typeof parsed.needsReply === 'boolean'
    ? parsed.needsReply
    : localResult.needsReply;
  let score = Number.isFinite(Number(parsed.importanceScore))
    ? Math.max(0, Math.min(100, Math.round(Number(parsed.importanceScore))))
    : localResult.importanceScore;
  const reason = typeof parsed.reason === 'string' && parsed.reason.trim()
    ? truncateText(parsed.reason, 140)
    : null;

  const lowerSender = `${email.sender || ''} ${email.senderEmail || ''}`.toLowerCase();
  const vipSenders = Array.isArray(config.vipSenders) ? config.vipSenders : [];
  const isManualOverride = Boolean(email.flagged || email.boosted);
  const isProtected = Boolean(isManualOverride || vipSenders.some((v) => v && lowerSender.includes(String(v).toLowerCase().trim())));

  const llmCategory = typeof parsed.category === 'string' ? parsed.category.trim().toLowerCase() : '';
  const shouldIgnore = !isProtected && config.filterNoise !== false && (parsed.shouldIgnore === true || llmCategory === 'noise');

  let isNoise = false;
  let noiseReason = '';
  let isPassiveLoop = Boolean(localResult.isPassiveLoop && !isManualOverride);
  const treatCcAsFyi = config.treatCcAsFyi !== false;

  if (shouldIgnore) {
    isNoise = true;
    noiseReason = reason || 'Filtered by AI';
    needsReply = false;
    score = Math.min(score, 15);
    actionTag = 'Filtered';
    isPassiveLoop = false;
  } else if (treatCcAsFyi && !isManualOverride && !email.replied) {
    const noMentionAtAll = !localResult.userMentioned && !email.mentioned && localResult.mentionStrength !== 'weak';
    if (localResult.involvement === 'cc_fyi' && noMentionAtAll) {
      needsReply = false;
      score = Math.min(score, 44);
      isPassiveLoop = true;
      actionTag = 'CC · FYI';
    } else if (localResult.involvement === 'other_addressed' && noMentionAtAll) {
      needsReply = false;
      score = Math.min(score, 44);
      isPassiveLoop = true;
      actionTag = 'FYI · In loop';
    } else if (localResult.involvement === 'self_sent') {
      needsReply = false;
      score = Math.min(score, 20);
      isPassiveLoop = true;
      actionTag = 'Sent by you';
    } else if (parsed.addressedToUser === false || (llmCategory === 'work_fyi' && localResult.isPassiveLoop)) {
      isPassiveLoop = true;
      needsReply = false;
      score = Math.min(score, 44);
      if (localResult.involvement === 'cc_fyi') actionTag = 'CC · FYI';
      else if (localResult.involvement === 'other_addressed') actionTag = 'FYI · In loop';
      else if (!/fyi|sent by you/i.test(actionTag)) actionTag = 'FYI';
    } else if (llmCategory === 'work_action' && needsReply) {
      isPassiveLoop = false;
      score = Math.max(score, 55);
    } else if (!isPassiveLoop && (localResult.isPrimaryTo || email.userParticipatedInThread) && parsed.addressedToUser === true && score >= 55) {
      isPassiveLoop = false;
      if (parsed.needsReply !== false) needsReply = true;
    }
  } else if (llmCategory === 'work_action' && needsReply && !email.replied) {
    score = Math.max(score, 55);
  }

  const ignoreReadEmails = config.ignoreReadEmails !== false;
  if (email.replied || (!email.unread && ignoreReadEmails && !email.boosted)) {
    needsReply = false;
    if (email.replied) actionTag = 'Replied';
  }

  const reasons = reason
    ? [reason, ...localResult.reasons.filter((r) => r !== reason)].slice(0, 5)
    : localResult.reasons;

  const nextPriority = isPassiveLoop && !isNoise && !email.replied
    ? (localResult.involvement === 'self_sent' ? 'low' : 'normal')
    : priorityFromScore(score);
  const urgencyReason = email.replied
    ? 'Already replied'
    : (isPassiveLoop && !reason && localResult.involvementReason)
      ? localResult.involvementReason
      : buildUrgencyReason(reasons, actionTag, nextPriority, isNoise, noiseReason);

  return {
    ...localResult,
    summary,
    actionTag,
    needsReply,
    importanceScore: score,
    priority: nextPriority,
    reasons,
    urgencyReason,
    source: provider,
    isNoise,
    noiseReason,
    recipientRole: localResult.recipientRole || email.recipientRole || 'unknown',
    toPosition: Number.isInteger(localResult.toPosition) ? localResult.toPosition : -1,
    isPrimaryTo: Boolean(localResult.isPrimaryTo),
    userParticipatedInThread: Boolean(email.userParticipatedInThread || localResult.userParticipatedInThread),
    involvement: localResult.involvement || 'direct_unknown',
    isPassiveLoop,
    userMentioned: Boolean(localResult.userMentioned),
    mentionStrength: localResult.mentionStrength || 'none',
    addressedNames: Array.isArray(localResult.addressedNames) ? localResult.addressedNames : [],
    triageVersion: TRIAGE_VERSION,
    llmError: undefined,
  };
}

async function callLlmRaw(prompt, config = {}, fetchImpl = globalThis.fetch, options = {}) {
  const summarizer = config.summarizer || {};
  const provider = summarizer.provider || 'local';
  const timeoutMs = options.timeoutMs || 15000;
  const systemPrompt = options.systemPrompt || 'Respond strictly with valid JSON.';
  const temperature = Number.isFinite(options.temperature) ? options.temperature : 0.1;
  const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(timeoutMs)
    : undefined;

  if (provider === 'ollama') {
    const baseUrl = (summarizer.baseUrl || 'http://127.0.0.1:11434').replace(/\/+$/, '');
    const model = summarizer.model || 'llama3.2';
    const resp = await fetchImpl(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        stream: false,
        format: 'json',
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: prompt },
        ],
      }),
      signal,
    });
    if (!resp.ok) throw new Error(`Ollama HTTP ${resp.status}`);
    const data = await resp.json();
    return data?.message?.content || data?.response || '';
  }

  if (provider === 'gemini') {
    const apiKey = summarizer.apiKey || '';
    if (!apiKey) throw new Error('Gemini API key is not configured');
    const model = summarizer.model || 'gemini-2.5-flash';
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const resp = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          responseMimeType: 'application/json',
          temperature,
        },
      }),
      signal,
    });
    if (!resp.ok) throw new Error(`Gemini HTTP ${resp.status}`);
    const data = await resp.json();
    return data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
  }

  if (provider === 'openai') {
    const apiKey = summarizer.apiKey || '';
    if (!apiKey) throw new Error('OpenAI API key is not configured');
    const rawBase = (summarizer.baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
    const baseUrl = rawBase.includes('11434') ? 'https://api.openai.com/v1' : rawBase;
    const model = summarizer.model || 'gpt-4o-mini';
    const resp = await fetchImpl(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: prompt },
        ],
      }),
      signal,
    });
    if (!resp.ok) throw new Error(`OpenAI HTTP ${resp.status}`);
    const data = await resp.json();
    return data?.choices?.[0]?.message?.content || '';
  }

  throw new Error(`Unknown LLM provider: ${provider}`);
}

function buildDraftReplyPrompt(email, config = {}) {
  const identity = buildUserIdentity(email, config);
  const latestText = extractLatestMessageText(email.bodyExcerpt, email.preview, email.latestBodyExcerpt);
  const priorThreadContext = extractPriorThreadContext(
    email.bodyExcerpt,
    latestText,
    email.threadHistory,
    email.threadContext
  );
  const roleContext = cleanWhitespace(config.userRoleContext) ||
    'Professional knowledge worker replying concisely and clearly.';
  const senderName = cleanWhitespace(email.sender || 'Sender');
  const senderEmail = cleanWhitespace(email.senderEmail || '');
  const subject = cleanWhitespace(email.subject || '(no subject)');
  const userName = identity.accountName || identity.firstName || '';

  return [
    'Draft a concise, polite, ready-to-send email reply on behalf of the user.',
    `User role & context: ${roleContext}`,
    userName ? `User name for sign-off: ${userName}` : 'Do not invent a name for sign-off; end cleanly with "Best regards,".',
    '',
    'Guidelines:',
    '- Address the sender directly and answer/acknowledge their specific question or action item.',
    '- Keep it concise (typically 2-5 short sentences), professional, and concrete.',
    '- Do not fabricate commitments, dates, pricing, or approvals not supported by the email; use brief [brackets] if a detail needs user confirmation.',
    '- Return ONLY a valid JSON object with a single key: {"reply": "<email reply body>"}.',
    '',
    `From: ${senderName}${senderEmail ? ` <${senderEmail}>` : ''}`,
    `Subject: ${subject}`,
    `Latest message:\n${cleanWhitespace(latestText || email.preview || email.summary || '').slice(0, 1400)}`,
    priorThreadContext ? `Prior thread context (background only):\n${priorThreadContext}` : '',
  ].filter(Boolean).join('\n');
}

async function draftReplyWithLlm(email, config = {}, fetchImpl = globalThis.fetch, options = {}) {
  const summarizer = config.summarizer || {};
  const provider = summarizer.provider || 'local';
  if (provider === 'local') {
    return {
      ok: false,
      provider: 'local',
      error: 'Configure an AI provider (Ollama, Gemini, or OpenAI) in MailPulse settings to draft replies.',
    };
  }
  if (typeof fetchImpl !== 'function') {
    return { ok: false, provider, error: 'fetch is unavailable' };
  }

  const prompt = buildDraftReplyPrompt(email, config);
  try {
    const rawText = await callLlmRaw(prompt, config, fetchImpl, {
      timeoutMs: options.timeoutMs || 15000,
      temperature: 0.3,
      systemPrompt: 'Respond strictly with valid JSON containing a "reply" string.',
    });
    let draft = '';
    try {
      const parsed = parseJsonLoose(rawText);
      if (typeof parsed?.reply === 'string') {
        draft = parsed.reply.trim();
      }
    } catch {
      draft = String(rawText || '').trim();
    }
    if (!draft) {
      return { ok: false, provider, error: 'LLM returned an empty reply draft' };
    }
    return { ok: true, provider, draft };
  } catch (err) {
    return { ok: false, provider, error: err && err.message ? err.message : String(err) };
  }
}

async function summarizeWithLlm(email, localResult, config = {}, fetchImpl = globalThis.fetch, options = {}) {
  const summarizer = config.summarizer || {};
  const provider = summarizer.provider || 'local';
  const minScore = summarizer.minScoreForLlm ?? 30;

  if (provider === 'local') {
    return { ...localResult, source: 'local' };
  }
  if (!options.force && localResult.isNoise) {
    return { ...localResult, source: 'local' };
  }
  if (!options.force && localResult.importanceScore < minScore) {
    return { ...localResult, source: 'local' };
  }
  if (typeof fetchImpl !== 'function') {
    return { ...localResult, source: 'local', llmError: 'fetch is unavailable' };
  }

  const prompt = buildLlmPrompt(email, localResult, config);
  try {
    const rawText = await callLlmRaw(prompt, config, fetchImpl, {
      timeoutMs: options.timeoutMs || 15000,
      temperature: 0.1,
      systemPrompt: 'Respond strictly with valid JSON.',
    });
    const parsed = parseJsonLoose(rawText);
    return mergeLlmOutput(parsed, localResult, provider, email, config);
  } catch (err) {
    return {
      ...localResult,
      source: 'local',
      llmError: err && err.message ? err.message : String(err),
    };
  }
}

async function testLlmConnection(config = {}, fetchImpl = globalThis.fetch, options = {}) {
  const summarizer = config.summarizer || {};
  const provider = summarizer.provider || 'local';
  if (provider === 'local') {
    return {
      ok: true,
      provider: 'local',
      model: null,
      latencyMs: 0,
      error: null,
      message: 'Local heuristic mode active (offline).',
    };
  }
  const defaultModels = {
    ollama: 'llama3.2',
    gemini: 'gemini-2.5-flash',
    openai: 'gpt-4o-mini',
  };
  const model = summarizer.model || defaultModels[provider] || null;
  if (typeof fetchImpl !== 'function') {
    return {
      ok: false,
      provider,
      model,
      latencyMs: 0,
      error: 'fetch is unavailable',
    };
  }
  const started = Date.now();
  try {
    const rawText = await callLlmRaw(
      'Reply with exactly this JSON object: {"ok": true}',
      config,
      fetchImpl,
      {
        timeoutMs: options.timeoutMs || 12000,
        temperature: 0,
        systemPrompt: 'Respond strictly with valid JSON.',
      }
    );
    const latencyMs = Date.now() - started;
    if (!String(rawText || '').trim()) {
      return {
        ok: false,
        provider,
        model,
        latencyMs,
        error: 'Empty response from provider',
      };
    }
    return {
      ok: true,
      provider,
      model,
      latencyMs,
      error: null,
    };
  } catch (err) {
    return {
      ok: false,
      provider,
      model,
      latencyMs: Date.now() - started,
      error: err && err.message ? err.message : String(err),
    };
  }
}

module.exports = {
  TRIAGE_VERSION,
  BUILTIN_URGENT_KEYWORDS,
  detectNoise,
  buildUrgencyReason,
  analyzeEmailLocal,
  summarizeWithLlm,
  testLlmConnection,
  buildDraftReplyPrompt,
  draftReplyWithLlm,
  stripSubjectPrefixes,
  stripGreeting,
  truncateText,
  parseJsonLoose,
  priorityFromScore,
};
