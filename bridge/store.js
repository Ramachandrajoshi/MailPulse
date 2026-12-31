'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { atomicWriteJson, DEFAULT_DATA_DIR } = require('./config');
const { analyzeEmailLocal, buildUrgencyReason, TRIAGE_VERSION } = require('./summarizer');
const { sanitizeAccountEmail } = require('./addressing');
const { evaluateReminders, getIntervalMinutes, isOutsideWorkdayQuietHours } = require('./reminder-engine');
const { getLocalDateKey, getPreviousDateKey, computeGoalScorecard, evaluateGoalReminder } = require('./goals');
const {
  inferDateOrderFromMessages,
  parseReceivedTime,
  formatReceivedDisplay,
  isEmailTooOld,
} = require('./time-parser');

const MAX_EMAILS = 500;
const PRUNE_NON_ACTIVE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const PRUNE_GOALS_DAYS = 30;
const FOCUS_TTL_MS = 45 * 1000; // 45 seconds
const PROFILE_STALE_MS = 90 * 1000;
const PROFILE_OFFLINE_MS = 5 * 60 * 1000;
const NEW_ARRIVAL_MAX_AGE_MS = 30 * 60 * 1000; // 30 minutes

function sha1Short(text) {
  return crypto.createHash('sha1').update(String(text || '')).digest('hex').slice(0, 12);
}

function computeContentFingerprint(msg) {
  const preview = String(msg.preview || '').trim();
  const timeText = String(msg.timeText || '').trim();
  const bodyLen = String(msg.bodyExcerpt || '').trim().length;
  const role = msg.recipientRole && msg.recipientRole !== 'unknown' ? msg.recipientRole : '';
  return sha1Short(`${preview}|${timeText}|${bodyLen > 0 ? Math.min(bodyLen, 200) : 0}${role ? `|${role}` : ''}`);
}

function normalizeRecipients(input) {
  if (!Array.isArray(input)) return [];
  const out = [];
  const seen = new Set();
  for (const item of input) {
    const cleaned = String(item || '').replace(/\s+/g, ' ').trim().slice(0, 140);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= 20) break;
  }
  return out;
}

function normalizePreviewText(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

function sameStringArray(a, b) {
  const arrA = Array.isArray(a) ? a : [];
  const arrB = Array.isArray(b) ? b : [];
  if (arrA.length !== arrB.length) return false;
  for (let i = 0; i < arrA.length; i++) {
    if (arrA[i] !== arrB[i]) return false;
  }
  return true;
}

function computeThreadFingerprint(msg) {
  const preview = String(msg.preview || '').trim();
  const timeText = String(msg.timeText || '').trim();
  return sha1Short(`${preview}|${timeText}`);
}

function pushThreadHistory(history, turn) {
  const list = Array.isArray(history) ? history.filter((t) => t && typeof t === 'object').slice(-3) : [];
  const preview = String(turn?.preview || '').trim().slice(0, 260);
  const summary = String(turn?.summary || '').trim().slice(0, 180);
  if (!preview && !summary) return list;
  const last = list[list.length - 1];
  if (last && last.preview === preview) return list;
  list.push({
    sender: String(turn.sender || 'Unknown').trim().slice(0, 80),
    preview,
    summary,
    timeText: String(turn.timeText || '').trim().slice(0, 48),
    at: Number.isFinite(turn.at) ? turn.at : Date.now(),
  });
  return list.slice(-3);
}

function isGhostRecord(email) {
  if (!email || typeof email !== 'object') return false;
  const convId = String(email.convId || '');
  if (!convId.startsWith('fp_')) return false;
  const subj = String(email.subject || '').trim();
  return (
    !String(email.bodyExcerpt || '').trim() &&
    !String(email.preview || '').trim() &&
    !String(email.timeText || '').trim() &&
    (!subj || subj === '(No subject)')
  );
}

const MAX_FILTERED_SNAPSHOT = 60;

function projectEmailForSnapshot(e) {
  if (!e || typeof e !== 'object') return e;
  return {
    id: e.id,
    profileId: e.profileId,
    profileName: e.profileName,
    profileColor: e.profileColor,
    accountEmail: e.accountEmail,
    convId: e.convId,
    sender: e.sender,
    senderEmail: e.senderEmail,
    subject: e.subject,
    summary: e.summary,
    actionTag: e.actionTag,
    importanceScore: e.importanceScore,
    priority: e.priority,
    needsReply: e.needsReply,
    reasons: e.reasons,
    urgencyReason: e.urgencyReason,
    summarySource: e.summarySource,
    isNoise: e.isNoise,
    noiseReason: e.noiseReason,
    categories: e.categories,
    status: e.status,
    boosted: e.boosted,
    unread: e.unread,
    replied: e.replied,
    flagged: e.flagged,
    highImportance: e.highImportance,
    mentioned: e.mentioned,
    hasAttachments: e.hasAttachments,
    recipientRole: e.recipientRole || 'unknown',
    isPrimaryTo: Boolean(e.isPrimaryTo),
    userParticipatedInThread: Boolean(e.userParticipatedInThread),
    involvement: e.involvement || '',
    isPassiveLoop: Boolean(e.isPassiveLoop),
    snoozedUntil: e.snoozedUntil,
    firstSeenAt: e.firstSeenAt,
    lastSeenAt: e.lastSeenAt,
    lastUpdatedAt: e.lastUpdatedAt,
    receivedAt: e.receivedAt,
    hasExactTime: e.hasExactTime,
    receivedDisplay: e.receivedDisplay,
    timeText: e.timeText,
    waitingMinutes: e.waitingMinutes,
    isNewArrival: e.isNewArrival,
    lastRemindedAt: e.lastRemindedAt,
    reminderIntervalMinutes: e.reminderIntervalMinutes,
    isFirstReminder: e.isFirstReminder,
    contentFingerprint: e.contentFingerprint,
  };
}

function matchExistingEmail(raw, existing, nextProfile, { dateOrder, maxEmailAgeHours, ignoreReadEmails, now, rowIdx }) {
  const convId = String(raw.convId || '').trim();
  const profileId = nextProfile.profileId;
  const id = `${profileId}::${convId}`;
  const rawPreview = String(raw.preview || '').trim().slice(0, 400);
  const previewChangedEarly = Boolean(existing && normalizePreviewText(existing.preview) !== normalizePreviewText(rawPreview));
  const rawBody = String(raw.bodyExcerpt || '').trim().slice(0, 1500);
  const bodyExcerpt = rawBody || (previewChangedEarly ? '' : String(existing?.bodyExcerpt || '').trim().slice(0, 1500));
  const rawLatest = String(raw.latestBodyExcerpt || '').trim().slice(0, 1500);
  const latestBodyExcerpt = rawLatest || (previewChangedEarly ? '' : String(existing?.latestBodyExcerpt || '').trim().slice(0, 1500));
  const rawThreadContext = String(raw.threadContext || '').trim().slice(0, 600);
  const threadContext = rawThreadContext || String(existing?.threadContext || '').trim().slice(0, 600);
  const rawTo = normalizeRecipients(raw.toRecipients);
  const rawCc = normalizeRecipients(raw.ccRecipients);
  const toRecipients = rawTo.length > 0 ? rawTo : normalizeRecipients(existing?.toRecipients);
  const ccRecipients = rawCc.length > 0 ? rawCc : normalizeRecipients(existing?.ccRecipients);
  const rawRole = String(raw.recipientRole || '').toLowerCase().trim();
  const existingRole = String(existing?.recipientRole || '').toLowerCase().trim();
  const hasFreshRpRecipients = rawTo.length > 0 || rawCc.length > 0;
  let recipientRole = 'unknown';
  if (rawRole === 'to' || rawRole === 'cc' || rawRole === 'bcc') {
    recipientRole = (!hasFreshRpRecipients && rawRole === 'cc' && existingRole === 'to') ? 'to' : rawRole;
  } else if (existingRole === 'to' || existingRole === 'cc' || existingRole === 'bcc' || existingRole === 'dl') {
    recipientRole = existingRole;
  }
  const timeText = String(raw.timeText || existing?.timeText || '').trim().slice(0, 48);
  const timeTitle = String(raw.timeTitle || existing?.timeTitle || '').trim().slice(0, 80);

  const normalized = {
    sender: String(raw.sender || existing?.sender || 'Unknown sender').trim().slice(0, 120),
    senderEmail: sanitizeAccountEmail(raw.senderEmail || '') || String(raw.senderEmail || existing?.senderEmail || '').trim().toLowerCase().slice(0, 160),
    subject: String(raw.subject || existing?.subject || '(No subject)').trim().slice(0, 240),
    preview: rawPreview,
    bodyExcerpt,
    latestBodyExcerpt,
    threadContext,
    toRecipients,
    ccRecipients,
    recipientRole,
    timeText,
    timeTitle,
    categories: Array.isArray(raw.categories)
      ? raw.categories.map((c) => String(c || '').trim()).filter(Boolean).slice(0, 8)
      : (Array.isArray(existing?.categories) ? existing.categories : []),
    unread: Boolean(raw.unread),
    flagged: Boolean(raw.flagged),
    highImportance: Boolean(raw.highImportance),
    mentioned: Boolean(raw.mentioned),
    hasAttachments: Boolean(raw.hasAttachments),
    replied: Boolean(raw.replied),
    userParticipatedInThread: Boolean(existing?.userParticipatedInThread || raw.userParticipatedInThread),
  };

  const parsedTime = parseReceivedTime(normalized.timeText, now, {
    timeTitle: normalized.timeTitle,
    dateOrder,
  });

  let receivedAt = parsedTime.receivedAt;
  let hasExactTime = parsedTime.hasExactTime;

  // Preserve previously captured timestamp when Outlook reformats timeText (e.g. "3:01 PM" -> "Tue 3:01 PM" or "Wed 12/30")
  if (
    existing &&
    normalizePreviewText(existing.preview) === normalizePreviewText(normalized.preview) &&
    existing.subject === normalized.subject &&
    Number.isFinite(existing.receivedAt)
  ) {
    const isForwardUnreadTick = Boolean(
      normalized.unread &&
      existing.hasExactTime &&
      hasExactTime &&
      Number.isFinite(receivedAt) &&
      receivedAt - existing.receivedAt >= 60000 &&
      existing.timeText !== normalized.timeText &&
      !/\bago\b/i.test(normalized.timeText)
    );
    if (
      !Number.isFinite(receivedAt) ||
      (existing.hasExactTime && !hasExactTime) ||
      (!isForwardUnreadTick && Math.abs(receivedAt - existing.receivedAt) <= 12 * 3600000)
    ) {
      receivedAt = existing.receivedAt;
      hasExactTime = Boolean(existing.hasExactTime);
    }
  }

  const receivedDisplay = Number.isFinite(receivedAt)
    ? formatReceivedDisplay(receivedAt, normalized.timeText, now, hasExactTime)
    : (parsedTime.receivedDisplay || normalized.timeText);

  const contentFingerprint = computeContentFingerprint(normalized);
  const threadFingerprint = computeThreadFingerprint(normalized);
  const isTooOld = isEmailTooOld(
    { receivedAt, firstSeenAt: existing?.firstSeenAt || now },
    maxEmailAgeHours,
    now
  );
  const ignoreRead = ignoreReadEmails && !normalized.unread && !existing?.boosted;
  const isFreshArrival = Number.isFinite(receivedAt)
    ? (now - receivedAt <= NEW_ARRIVAL_MAX_AGE_MS)
    : (rowIdx < 3);

  return {
    id,
    convId,
    normalized,
    receivedAt,
    hasExactTime,
    receivedDisplay,
    contentFingerprint,
    threadFingerprint,
    isTooOld,
    ignoreRead,
    isFreshArrival,
  };
}

function mergeReplyState(
  existing,
  normalized,
  {
    convId,
    nextProfile,
    config,
    receivedAt,
    threadFingerprint,
    isTooOld,
    ignoreRead,
    isFreshArrival,
    hadBaselineSync,
    hadFolderBaseline,
    rpConfirmedLatestReplyConvId,
    rpConfirmedLatestReplySubject,
    onNeedsLlm,
    now,
    onAutoCompleteGoals,
  }
) {
  let changed = false;
  let newArrivalDelta = 0;

  const bodyExpanded = normalized.bodyExcerpt.length > (existing.bodyExcerpt || '').length + 20;
  const addressingChanged =
    existing.recipientRole !== normalized.recipientRole ||
    (existing.latestBodyExcerpt || '') !== normalized.latestBodyExcerpt ||
    (existing.threadContext || '') !== normalized.threadContext ||
    Boolean(existing.userParticipatedInThread) !== Boolean(normalized.userParticipatedInThread) ||
    !sameStringArray(existing.toRecipients, normalized.toRecipients) ||
    !sameStringArray(existing.ccRecipients, normalized.ccRecipients);
  const previewChanged = normalizePreviewText(existing.preview) !== normalizePreviewText(normalized.preview);
  const timeJumpedForward = Number.isFinite(receivedAt) && Number.isFinite(existing.receivedAt) && (receivedAt - existing.receivedAt >= 60000);
  const senderChanged = Boolean(
    normalized.unread &&
    existing.sender &&
    normalized.sender &&
    existing.sender.toLowerCase() !== normalized.sender.toLowerCase()
  );
  const threadChanged = previewChanged || timeJumpedForward || senderChanged;
  const newTurnAfterReply = Boolean(existing.repliedThreadFingerprint && existing.repliedThreadFingerprint !== threadFingerprint);

  const rpConfirmedLatestUserReply = Boolean(
    (rpConfirmedLatestReplyConvId && rpConfirmedLatestReplyConvId === convId) ||
    (!rpConfirmedLatestReplyConvId && rpConfirmedLatestReplySubject && rpConfirmedLatestReplySubject === normalized.subject.toLowerCase())
  );

  // Stale conversation-level replied icon recovery:
  // Outlook keeps the "replied" icon on a conversation row even after a new unread reply arrives!
  const isNewUnreadTurn = Boolean(normalized.unread && (threadChanged || newTurnAfterReply));
  let clearedStaleReplied = false;
  if (isNewUnreadTurn) {
    if (existing.replied || normalized.replied || existing.resolvedBy === 'replied') {
      existing.userParticipatedInThread = true;
      normalized.userParticipatedInThread = true;
    }
    if (normalized.replied && !rpConfirmedLatestUserReply) {
      normalized.replied = false;
      existing.staleRepliedFingerprint = threadFingerprint;
      clearedStaleReplied = true;
    }
    if (previewChanged) {
      existing.threadHistory = pushThreadHistory(existing.threadHistory, {
        sender: existing.sender,
        preview: existing.preview,
        summary: existing.summary,
        timeText: existing.timeText,
        at: existing.receivedAt || existing.lastUpdatedAt,
      });
    }
  } else if (
    normalized.replied &&
    existing.staleRepliedFingerprint === threadFingerprint &&
    !rpConfirmedLatestUserReply
  ) {
    normalized.replied = false;
  } else if (normalized.replied && (!existing.replied || rpConfirmedLatestUserReply)) {
    existing.repliedThreadFingerprint = threadFingerprint;
    existing.userParticipatedInThread = true;
    normalized.userParticipatedInThread = true;
    existing.staleRepliedFingerprint = '';
  }

  const flagsChanged =
    existing.unread !== normalized.unread ||
    existing.flagged !== normalized.flagged ||
    existing.highImportance !== normalized.highImportance ||
    existing.mentioned !== normalized.mentioned ||
    existing.replied !== normalized.replied ||
    existing.hasAttachments !== normalized.hasAttachments;

  let reopened = false;
  if (
    (existing.status === 'done' || existing.status === 'dismissed') &&
    normalized.unread &&
    !normalized.replied &&
    !isTooOld &&
    (threadChanged || newTurnAfterReply || (!existing.unread && existing.resolvedBy !== 'replied'))
  ) {
    existing.status = 'active';
    existing.snoozedUntil = null;
    existing.lastRemindedAt = null;
    existing.teamsNotifiedAt = null;
    existing.firstSeenAt = now;
    reopened = true;
    changed = true;
  }

  const replyArrivedRaw = Boolean(
    hadBaselineSync &&
    hadFolderBaseline &&
    normalized.unread &&
    !normalized.replied &&
    !isTooOld &&
    (threadChanged || newTurnAfterReply) &&
    isFreshArrival
  );
  let replyLocal = null;
  if (replyArrivedRaw) {
    replyLocal = analyzeEmailLocal({
      ...existing,
      ...normalized,
      accountEmail: nextProfile.accountEmail,
      accountName: nextProfile.accountName,
      threadHistory: existing.threadHistory || [],
    }, config);
    const isPassiveReply = Boolean(replyLocal.isPassiveLoop && !normalized.flagged && !existing.boosted);
    const skipLlmForPassiveReply = Boolean(isPassiveReply && replyLocal.mentionStrength !== 'weak');
    const willUseLlm = Boolean(
      !isTooOld &&
      !ignoreRead &&
      !replyLocal.isNoise &&
      !skipLlmForPassiveReply &&
      onNeedsLlm &&
      config.summarizer?.provider &&
      config.summarizer.provider !== 'local' &&
      replyLocal.importanceScore >= (config.summarizer.minScoreForLlm ?? 30)
    );
    if (!isPassiveReply && !replyLocal.isNoise && (!replyLocal.isAutomated || normalized.flagged || existing.boosted)) {
      existing.isNewArrival = true;
      existing.newArrivalAcked = false;
      existing.pendingLlmTriage = Boolean(willUseLlm);
      existing.lastRemindedAt = null;
      existing.teamsNotifiedAt = null;
      existing.firstSeenAt = now;
      if (!willUseLlm) newArrivalDelta = 1;
      changed = true;
    } else {
      existing.isNewArrival = false;
      existing.newArrivalAcked = true;
      existing.pendingLlmTriage = false;
      changed = true;
    }
  }

  if (existing.unread && !normalized.unread) {
    if (existing.isNewArrival || existing.pendingLlmTriage) {
      existing.isNewArrival = false;
      existing.newArrivalAcked = true;
      existing.pendingLlmTriage = false;
      changed = true;
    }
  }

  if (normalized.replied && existing.status === 'active') {
    const newlyReplied = !existing.replied;
    existing.status = 'done';
    existing.needsReply = false;
    existing.snoozedUntil = null;
    existing.isNewArrival = false;
    existing.newArrivalAcked = true;
    existing.pendingLlmTriage = false;
    existing.repliedThreadFingerprint = threadFingerprint;
    existing.userParticipatedInThread = true;
    if (newlyReplied) {
      existing.resolvedAt = now;
    }
    existing.resolvedBy = 'replied';
    existing.actionTag = 'Replied';
    existing.urgencyReason = 'Already replied';
    if (typeof onAutoCompleteGoals === 'function') {
      onAutoCompleteGoals();
    }
    changed = true;
  }

  return {
    changed,
    newArrivalDelta,
    bodyExpanded,
    addressingChanged,
    previewChanged,
    senderChanged,
    flagsChanged,
    reopened,
    clearedStaleReplied,
    replyArrivedRaw,
    replyLocal,
  };
}

function applyTriageUpdate(
  existing,
  normalized,
  {
    nextProfile,
    config,
    receivedAt,
    hasExactTime,
    receivedDisplay,
    contentFingerprint,
    threadFingerprint,
    previewChanged,
    bodyExpanded,
    addressingChanged,
    reopened,
    clearedStaleReplied,
    senderChanged = false,
    ignoreRead,
    isTooOld,
    now,
    precomputedLocal = null,
  }
) {
  Object.assign(existing, normalized, {
    accountEmail: nextProfile.accountEmail,
    accountName: nextProfile.accountName,
    receivedAt,
    hasExactTime,
    receivedDisplay,
    contentFingerprint,
    threadFingerprint,
    lastUpdatedAt: now,
  });
  const local = precomputedLocal || analyzeEmailLocal(existing, config);
  const preserveLlm = existing.summarySource && existing.summarySource !== 'local' && !previewChanged && !bodyExpanded && !addressingChanged && !senderChanged && !reopened && !clearedStaleReplied;
  existing.importanceScore = local.importanceScore;
  existing.priority = local.priority;
  existing.reasons = local.reasons;
  existing.recipientRole = local.recipientRole;
  existing.toPosition = Number.isInteger(local.toPosition) ? local.toPosition : -1;
  existing.isPrimaryTo = Boolean(local.isPrimaryTo);
  existing.userParticipatedInThread = Boolean(existing.userParticipatedInThread || local.userParticipatedInThread);
  existing.involvement = local.involvement;
  existing.isPassiveLoop = Boolean(local.isPassiveLoop);
  existing.userMentioned = Boolean(local.userMentioned);
  existing.addressedNames = Array.isArray(local.addressedNames) ? local.addressedNames : [];
  existing.triageVersion = local.triageVersion || TRIAGE_VERSION;
  if (local.isPassiveLoop && !existing.flagged && !existing.boosted) {
    existing.isNewArrival = false;
    existing.newArrivalAcked = true;
    existing.pendingLlmTriage = false;
  }
  let llmCandidate = null;
  if (local.isNoise && !existing.boosted) {
    existing.isNoise = true;
    existing.noiseReason = local.noiseReason || '';
    existing.needsReply = false;
    existing.actionTag = 'Filtered';
    existing.urgencyReason = local.noiseReason || 'Filtered noise';
    existing.isNewArrival = false;
    existing.newArrivalAcked = true;
    existing.pendingLlmTriage = false;
  } else if (!preserveLlm) {
    existing.summary = local.summary;
    existing.actionTag = local.actionTag;
    existing.needsReply = local.needsReply;
    existing.urgencyReason = local.urgencyReason;
    existing.summarySource = 'local';
    existing.isNoise = Boolean(local.isNoise);
    existing.noiseReason = local.noiseReason || '';
    if (!normalized.replied && !ignoreRead && !isTooOld && !local.isNoise && !(local.isPassiveLoop && local.mentionStrength !== 'weak' && !existing.flagged && !existing.boosted)) {
      llmCandidate = { email: { ...existing }, localResult: local };
    }
  } else if (existing.replied) {
    existing.needsReply = false;
    existing.actionTag = 'Replied';
    existing.urgencyReason = 'Already replied';
  } else if (ignoreRead) {
    existing.needsReply = false;
    existing.urgencyReason = buildUrgencyReason(existing.reasons, existing.actionTag, existing.priority, false, '');
  } else if (local.isPassiveLoop && !existing.flagged && !existing.boosted) {
    existing.needsReply = false;
    existing.actionTag = local.actionTag;
    existing.urgencyReason = local.urgencyReason;
  } else {
    existing.urgencyReason = buildUrgencyReason(existing.reasons, existing.actionTag, existing.priority, false, '');
  }
  return llmCandidate;
}

class MailPulseStore {
  constructor(dataDir = DEFAULT_DATA_DIR, options = {}) {
    this.dataDir = dataDir;
    this.statePath = path.join(dataDir, 'state.json');
    this.saveDebounceMs = options.saveDebounceMs ?? 1000;
    this._saveTimer = null;
    this._lastSavedAt = 0;
    this.state = {
      version: 1,
      profiles: {},
      emails: {},
      focusRequests: {},
      goals: {},
      goalMeta: {
        lastRemindedAt: null,
        lastTeamsRemindedAt: null,
        eodSentDate: '',
        eodTeamsSentDate: '',
      },
    };
    this._load();
  }

  _load() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    if (!fs.existsSync(this.statePath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.statePath, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        const gm = parsed.goalMeta && typeof parsed.goalMeta === 'object' ? parsed.goalMeta : {};
        this.state = {
          version: Number(parsed.version) >= 1 ? Number(parsed.version) : 1,
          profiles: parsed.profiles && typeof parsed.profiles === 'object' ? parsed.profiles : {},
          emails: parsed.emails && typeof parsed.emails === 'object' ? parsed.emails : {},
          focusRequests: parsed.focusRequests && typeof parsed.focusRequests === 'object' ? parsed.focusRequests : {},
          goals: parsed.goals && typeof parsed.goals === 'object' ? parsed.goals : {},
          goalMeta: {
            lastRemindedAt: gm.lastRemindedAt || null,
            lastTeamsRemindedAt: gm.lastTeamsRemindedAt || null,
            eodSentDate: typeof gm.eodSentDate === 'string' ? gm.eodSentDate : '',
            eodTeamsSentDate: typeof gm.eodTeamsSentDate === 'string' ? gm.eodTeamsSentDate : '',
          },
        };
      }
    } catch {
      // Corrupt state file — start clean rather than crashing the bridge
      this.state = {
        version: 1,
        profiles: {},
        emails: {},
        focusRequests: {},
        goals: {},
        goalMeta: { lastRemindedAt: null, lastTeamsRemindedAt: null, eodSentDate: '', eodTeamsSentDate: '' },
      };
    }
  }

  _bumpVersion() {
    this.state.version += 1;
    this._scheduleSave();
  }

  _scheduleSave() {
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this.flush();
    }, this.saveDebounceMs);
    if (typeof this._saveTimer.unref === 'function') {
      this._saveTimer.unref();
    }
  }

  bumpVersion() {
    this._bumpVersion();
  }

  flush() {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    try {
      atomicWriteJson(this.statePath, this.state, { compact: true });
      this._lastSavedAt = Date.now();
    } catch (err) {
      // Keep running in memory; caller logs if needed
      console.error('[MailPulse Store] Failed to persist state:', err.message);
    }
  }

  upsertProfileBatch(profileMeta, rawMessages, config, options = {}) {
    const now = options.now ?? Date.now();
    const onNeedsLlm = typeof options.onNeedsLlm === 'function' ? options.onNeedsLlm : null;
    const watchingInbox = options.watchingInbox !== false;
    const folder = typeof options.folder === 'string' ? options.folder : '';
    const readingPane = options.readingPane && typeof options.readingPane === 'object' ? options.readingPane : null;

    const profileId = String(profileMeta?.profileId || '').trim();
    if (!profileId) {
      return { changed: false, version: this.state.version, focusRequest: null, llmCandidates: [] };
    }

    let changed = false;
    const prevProfile = this.state.profiles[profileId] || {};
    const hadBaselineSync = Boolean(prevProfile.hasSyncedInbox);
    const folderKey = String(folder || 'Inbox').trim().toLowerCase() || 'inbox';
    const prevSyncedFolders = prevProfile.syncedFolders && typeof prevProfile.syncedFolders === 'object'
      ? { ...prevProfile.syncedFolders }
      : (hadBaselineSync ? { [String(prevProfile.folder || 'Inbox').trim().toLowerCase() || 'inbox']: true } : {});
    const hadFolderBaseline = Boolean(hadBaselineSync && prevSyncedFolders[folderKey]);

    const messages = Array.isArray(rawMessages) ? rawMessages : [];
    const rawLocaleOrder = String(profileMeta.localeDateOrder || '').toUpperCase().trim();
    const localeDateOrder = (rawLocaleOrder === 'DMY' || rawLocaleOrder === 'MDY')
      ? rawLocaleOrder
      : (prevProfile.localeDateOrder === 'DMY' || prevProfile.localeDateOrder === 'MDY' ? prevProfile.localeDateOrder : 'MDY');
    const inferredDateOrder = messages.length > 0 ? inferDateOrderFromMessages(messages, localeDateOrder) : '';
    const dateOrder = inferredDateOrder || prevProfile.dateOrder || localeDateOrder;

    const nextProfile = {
      profileId,
      name: String(profileMeta.name || prevProfile.name || 'Outlook Profile').trim().slice(0, 40),
      color: /^#[0-9a-f]{6}$/i.test(profileMeta.color || '') ? profileMeta.color : (prevProfile.color || '#6366f1'),
      accountEmail: sanitizeAccountEmail(profileMeta.accountEmail || '') || sanitizeAccountEmail(prevProfile.accountEmail || ''),
      accountName: String(profileMeta.accountName || prevProfile.accountName || '').trim().slice(0, 80),
      host: String(profileMeta.host || prevProfile.host || '').trim().slice(0, 120),
      folder: folder || prevProfile.folder || '',
      watchingInbox,
      status: 'online',
      lastHeartbeatAt: now,
      unreadCount: prevProfile.unreadCount || 0,
      hasSyncedInbox: hadBaselineSync,
      syncedFolders: prevSyncedFolders,
      dateOrder,
      localeDateOrder,
    };

    const metaChanged =
      prevProfile.name !== nextProfile.name ||
      prevProfile.color !== nextProfile.color ||
      prevProfile.accountEmail !== nextProfile.accountEmail ||
      prevProfile.accountName !== nextProfile.accountName ||
      prevProfile.host !== nextProfile.host ||
      prevProfile.folder !== nextProfile.folder ||
      prevProfile.watchingInbox !== nextProfile.watchingInbox ||
      prevProfile.localeDateOrder !== nextProfile.localeDateOrder ||
      !prevProfile.lastHeartbeatAt ||
      (now - prevProfile.lastHeartbeatAt > 60000);

    this.state.profiles[profileId] = nextProfile;
    if (metaChanged) changed = true;

    const llmCandidates = [];
    let newArrivalCount = 0;
    const maxEmailAgeHours = config?.maxEmailAgeHours ?? 24;
    const ignoreReadEmails = config?.ignoreReadEmails !== false;

    // Apply reading pane excerpt, To/Cc recipients, latest body, threadContext, and scoped userReplied signal
    let rpConfirmedLatestReplyConvId = '';
    let rpConfirmedLatestReplySubject = '';
    if (readingPane) {
      const rpConvId = readingPane.convId ? String(readingPane.convId).trim() : '';
      const rpSubject = String(readingPane.subject || '').trim().toLowerCase();
      const rpTo = normalizeRecipients(readingPane.toRecipients);
      const rpCc = normalizeRecipients(readingPane.ccRecipients);
      const rpLatest = String(readingPane.latestBodyExcerpt || '').trim().slice(0, 1500);
      const rpThreadContext = String(readingPane.threadContext || '').trim().slice(0, 600);
      const rpThreadHasUserReply = Boolean(readingPane.threadHasUserReply);
      const rpRole = String(readingPane.recipientRole || '').toLowerCase().trim();
      const validRpRole = rpRole === 'to' || rpRole === 'cc' || rpRole === 'bcc';
      if (readingPane.userReplied) {
        rpConfirmedLatestReplyConvId = rpConvId;
        rpConfirmedLatestReplySubject = rpSubject;
      }
      const hasRpData = Boolean(
        readingPane.bodyExcerpt || rpLatest || rpThreadContext || rpTo.length > 0 || rpCc.length > 0 ||
        validRpRole || readingPane.userReplied || rpThreadHasUserReply
      );

      let matchedRpInBatch = false;
      if (hasRpData) {
        for (const msg of messages) {
          if (!msg || typeof msg !== 'object') continue;
          const msgConvId = String(msg.convId || '').trim();
          const msgSubject = String(msg.subject || '').trim().toLowerCase();
          if ((rpConvId && msgConvId === rpConvId) || (!rpConvId && rpSubject && msgSubject === rpSubject)) {
            if (watchingInbox && msgConvId) {
              matchedRpInBatch = true;
            }
            if (readingPane.bodyExcerpt && (!msg.bodyExcerpt || msg.bodyExcerpt.length < readingPane.bodyExcerpt.length)) {
              msg.bodyExcerpt = String(readingPane.bodyExcerpt).slice(0, 1500);
            }
            if (rpLatest) {
              msg.latestBodyExcerpt = rpLatest;
            }
            if (rpThreadContext) {
              msg.threadContext = rpThreadContext;
            }
            if (rpTo.length > 0) msg.toRecipients = rpTo;
            if (rpCc.length > 0) msg.ccRecipients = rpCc;
            if (validRpRole) msg.recipientRole = rpRole;
            if (readingPane.userReplied) {
              msg.replied = true;
              msg.userParticipatedInThread = true;
            } else if (rpThreadHasUserReply) {
              msg.userParticipatedInThread = true;
            }
          }
        }
      }
      // Also enrich already-stored email if user opened it while not in the visible list batch
      if (rpConvId && !matchedRpInBatch) {
        const directId = `${profileId}::${rpConvId}`;
        const existing = this.state.emails[directId];
        if (existing) {
          if (readingPane.userReplied && existing.status === 'active') {
            existing.replied = true;
            existing.userParticipatedInThread = true;
            existing.repliedThreadFingerprint = existing.threadFingerprint || '';
            existing.staleRepliedFingerprint = '';
            existing.status = 'done';
            existing.needsReply = false;
            existing.snoozedUntil = null;
            existing.isNewArrival = false;
            existing.newArrivalAcked = true;
            existing.pendingLlmTriage = false;
            existing.resolvedAt = now;
            existing.resolvedBy = 'replied';
            existing.actionTag = 'Replied';
            existing.urgencyReason = 'Already replied';
            existing.lastUpdatedAt = now;
            this._autoCompleteLinkedGoals(directId, now);
            changed = true;
          } else {
            const rpBodyExpanded = Boolean(readingPane.bodyExcerpt && (!existing.bodyExcerpt || existing.bodyExcerpt.length < readingPane.bodyExcerpt.length));
            const rpLatestChanged = Boolean(rpLatest && rpLatest !== (existing.latestBodyExcerpt || ''));
            const rpContextChanged = Boolean(rpThreadContext && rpThreadContext !== (existing.threadContext || ''));
            const rpToChanged = Boolean(rpTo.length > 0 && !sameStringArray(existing.toRecipients, rpTo));
            const rpCcChanged = Boolean(rpCc.length > 0 && !sameStringArray(existing.ccRecipients, rpCc));
            const rpRoleChanged = Boolean(validRpRole && existing.recipientRole !== rpRole);
            const rpParticipationChanged = Boolean(rpThreadHasUserReply && !existing.userParticipatedInThread);

            if (rpBodyExpanded || rpLatestChanged || rpContextChanged || rpToChanged || rpCcChanged || rpRoleChanged || rpParticipationChanged) {
              if (rpBodyExpanded) existing.bodyExcerpt = String(readingPane.bodyExcerpt).slice(0, 1500);
              if (rpLatestChanged) existing.latestBodyExcerpt = rpLatest;
              if (rpContextChanged) existing.threadContext = rpThreadContext;
              if (rpToChanged) existing.toRecipients = rpTo;
              if (rpCcChanged) existing.ccRecipients = rpCc;
              if (rpRoleChanged) existing.recipientRole = rpRole;
              if (rpParticipationChanged) existing.userParticipatedInThread = true;
              existing.accountEmail = nextProfile.accountEmail;
              existing.accountName = nextProfile.accountName;
              existing.contentFingerprint = computeContentFingerprint(existing);

              const local = analyzeEmailLocal(existing, config);
              Object.assign(existing, {
                summary: local.summary,
                actionTag: local.actionTag,
                importanceScore: local.importanceScore,
                priority: local.priority,
                needsReply: local.needsReply,
                reasons: local.reasons,
                urgencyReason: local.urgencyReason,
                summarySource: 'local',
                isNoise: Boolean(local.isNoise && !existing.boosted),
                noiseReason: local.isNoise ? (local.noiseReason || '') : '',
                recipientRole: local.recipientRole,
                toPosition: Number.isInteger(local.toPosition) ? local.toPosition : -1,
                isPrimaryTo: Boolean(local.isPrimaryTo),
                involvement: local.involvement,
                isPassiveLoop: Boolean(local.isPassiveLoop),
                userMentioned: Boolean(local.userMentioned),
                addressedNames: Array.isArray(local.addressedNames) ? local.addressedNames : [],
                triageVersion: local.triageVersion || TRIAGE_VERSION,
                lastUpdatedAt: now,
              });
              if (local.isPassiveLoop && !existing.flagged && !existing.boosted) {
                existing.isNewArrival = false;
                existing.newArrivalAcked = true;
                existing.pendingLlmTriage = false;
              }
              changed = true;
              const skipLlm =
                existing.replied ||
                (!existing.unread && ignoreReadEmails && !existing.boosted) ||
                (!existing.boosted && isEmailTooOld(existing, maxEmailAgeHours, now)) ||
                local.isNoise ||
                (local.isPassiveLoop && local.mentionStrength !== 'weak' && !existing.flagged && !existing.boosted);
              if (!skipLlm) {
                llmCandidates.push({ email: { ...existing }, localResult: local });
              }
            }
          }
        }
      }
    }

    // Only ingest message list if the user is viewing an Inbox-like folder
    if (watchingInbox && messages.length > 0) {
      for (let rowIdx = 0; rowIdx < messages.length; rowIdx++) {
        const raw = messages[rowIdx];
        if (!raw || typeof raw !== 'object') continue;
        const convId = String(raw.convId || '').trim();
        if (!convId) continue;

        const matched = matchExistingEmail(raw, this.state.emails[`${profileId}::${String(raw.convId || '').trim()}`], nextProfile, {
          dateOrder,
          maxEmailAgeHours,
          ignoreReadEmails,
          now,
          rowIdx,
        });
        const {
          id,
          normalized,
          receivedAt,
          hasExactTime,
          receivedDisplay,
          contentFingerprint,
          threadFingerprint,
          isTooOld,
          ignoreRead,
          isFreshArrival,
        } = matched;
        const existing = this.state.emails[id];

        if (!existing) {
          const emailWithTime = {
            ...normalized,
            accountEmail: nextProfile.accountEmail,
            accountName: nextProfile.accountName,
            receivedAt,
            hasExactTime,
            receivedDisplay,
          };
          const local = analyzeEmailLocal(emailWithTime, config);

          if (normalized.replied) {
            const record = {
              id,
              profileId,
              profileName: nextProfile.name,
              profileColor: nextProfile.color,
              accountEmail: nextProfile.accountEmail,
              accountName: nextProfile.accountName,
              convId,
              ...emailWithTime,
              recipientRole: local.recipientRole,
              toPosition: Number.isInteger(local.toPosition) ? local.toPosition : -1,
              isPrimaryTo: Boolean(local.isPrimaryTo),
              userParticipatedInThread: true,
              repliedThreadFingerprint: threadFingerprint,
              staleRepliedFingerprint: '',
              threadHistory: [],
              involvement: local.involvement,
              isPassiveLoop: Boolean(local.isPassiveLoop),
              userMentioned: Boolean(local.userMentioned),
              addressedNames: Array.isArray(local.addressedNames) ? local.addressedNames : [],
              summary: local.summary,
              actionTag: 'Replied',
              importanceScore: local.importanceScore,
              priority: local.priority,
              needsReply: false,
              reasons: local.reasons,
              urgencyReason: 'Already replied',
              summarySource: 'local',
              isNoise: Boolean(local.isNoise),
              noiseReason: local.noiseReason || '',
              triageVersion: local.triageVersion || TRIAGE_VERSION,
              pendingLlmTriage: false,
              status: 'done',
              resolvedBy: 'replied',
              resolvedAt: null,
              boosted: false,
              snoozedUntil: null,
              firstSeenAt: now,
              lastSeenAt: now,
              lastUpdatedAt: now,
              lastRemindedAt: null,
              teamsNotifiedAt: null,
              teamsNotifiedFingerprint: '',
              isNewArrival: false,
              newArrivalAcked: true,
              contentFingerprint,
              threadFingerprint,
            };
            this.state.emails[id] = record;
            changed = true;
            continue;
          }

          const isPassiveDemoted = Boolean(local.isPassiveLoop && !normalized.flagged);
          const skipLlmForPassive = Boolean(isPassiveDemoted && local.mentionStrength !== 'weak');
          const skipProcessing = isTooOld || ignoreRead || Boolean(local.isNoise);
          const willUseLlm = Boolean(
            !skipProcessing &&
            !skipLlmForPassive &&
            onNeedsLlm &&
            config.summarizer?.provider &&
            config.summarizer.provider !== 'local' &&
            local.importanceScore >= (config.summarizer.minScoreForLlm ?? 30)
          );
          const shouldAlertArrival = Boolean(
            hadBaselineSync &&
            hadFolderBaseline &&
            !skipProcessing &&
            !isPassiveDemoted &&
            normalized.unread &&
            !normalized.replied &&
            (!local.isAutomated || normalized.flagged) &&
            isFreshArrival
          );
          if (shouldAlertArrival && !willUseLlm) newArrivalCount += 1;
          const record = {
            id,
            profileId,
            profileName: nextProfile.name,
            profileColor: nextProfile.color,
            accountEmail: nextProfile.accountEmail,
            accountName: nextProfile.accountName,
            convId,
            ...emailWithTime,
            recipientRole: local.recipientRole,
            toPosition: Number.isInteger(local.toPosition) ? local.toPosition : -1,
            isPrimaryTo: Boolean(local.isPrimaryTo),
            userParticipatedInThread: Boolean(local.userParticipatedInThread),
            repliedThreadFingerprint: '',
            staleRepliedFingerprint: '',
            threadHistory: [],
            involvement: local.involvement,
            isPassiveLoop: Boolean(local.isPassiveLoop),
            userMentioned: Boolean(local.userMentioned),
            addressedNames: Array.isArray(local.addressedNames) ? local.addressedNames : [],
            summary: local.summary,
            actionTag: local.actionTag,
            importanceScore: local.importanceScore,
            priority: local.priority,
            needsReply: local.needsReply,
            reasons: local.reasons,
            urgencyReason: local.urgencyReason,
            summarySource: 'local',
            isNoise: Boolean(local.isNoise),
            noiseReason: local.noiseReason || '',
            triageVersion: local.triageVersion || TRIAGE_VERSION,
            pendingLlmTriage: Boolean(willUseLlm && shouldAlertArrival),
            status: 'active',
            boosted: false,
            snoozedUntil: null,
            firstSeenAt: now,
            lastSeenAt: now,
            lastUpdatedAt: now,
            lastRemindedAt: null,
            teamsNotifiedAt: null,
            teamsNotifiedFingerprint: '',
            isNewArrival: shouldAlertArrival,
            newArrivalAcked: !shouldAlertArrival,
            contentFingerprint,
            threadFingerprint,
          };
          this.state.emails[id] = record;
          changed = true;
          if (!skipProcessing && !skipLlmForPassive) {
            llmCandidates.push({ email: { ...record }, localResult: local });
          }
          continue;
        }

        const contentChanged = existing.contentFingerprint !== contentFingerprint;
        const timeMetaChanged = existing.receivedAt !== receivedAt || existing.receivedDisplay !== receivedDisplay || existing.timeTitle !== normalized.timeTitle;
        const replyState = mergeReplyState(existing, normalized, {
          convId,
          nextProfile,
          config,
          receivedAt,
          threadFingerprint,
          isTooOld,
          ignoreRead,
          isFreshArrival,
          hadBaselineSync,
          hadFolderBaseline,
          rpConfirmedLatestReplyConvId,
          rpConfirmedLatestReplySubject,
          onNeedsLlm,
          now,
          onAutoCompleteGoals: () => this._autoCompleteLinkedGoals(id, now),
        });
        if (replyState.changed) changed = true;
        newArrivalCount += replyState.newArrivalDelta;

        // Sync profile display info if user renamed/recolored the profile
        if (
          existing.profileName !== nextProfile.name ||
          existing.profileColor !== nextProfile.color ||
          existing.accountEmail !== nextProfile.accountEmail ||
          existing.accountName !== nextProfile.accountName
        ) {
          existing.profileName = nextProfile.name;
          existing.profileColor = nextProfile.color;
          existing.accountEmail = nextProfile.accountEmail;
          existing.accountName = nextProfile.accountName;
          changed = true;
        }

        existing.lastSeenAt = now;
        if (timeMetaChanged) {
          existing.receivedAt = receivedAt;
          existing.hasExactTime = hasExactTime;
          existing.receivedDisplay = receivedDisplay;
          existing.timeTitle = normalized.timeTitle;
          changed = true;
        }

        if (
          replyState.flagsChanged ||
          contentChanged ||
          replyState.bodyExpanded ||
          replyState.addressingChanged ||
          replyState.senderChanged ||
          replyState.reopened ||
          replyState.clearedStaleReplied ||
          replyState.replyArrivedRaw
        ) {
          const candidate = applyTriageUpdate(existing, normalized, {
            nextProfile,
            config,
            receivedAt,
            hasExactTime,
            receivedDisplay,
            contentFingerprint,
            threadFingerprint,
            previewChanged: replyState.previewChanged,
            bodyExpanded: replyState.bodyExpanded,
            addressingChanged: replyState.addressingChanged,
            senderChanged: replyState.senderChanged,
            reopened: replyState.reopened,
            clearedStaleReplied: replyState.clearedStaleReplied,
            ignoreRead,
            isTooOld,
            now,
            precomputedLocal: replyState.replyLocal,
          });
          if (candidate) llmCandidates.push(candidate);
          changed = true;
        }
      }

      // Recompute profile unread count from stored active non-noise, non-replied, fresh emails
      let unreadCount = 0;
      for (const e of Object.values(this.state.emails)) {
        if (
          e.profileId === profileId &&
          e.status === 'active' &&
          e.unread &&
          !e.replied &&
          (!e.isNoise || e.boosted) &&
          (e.boosted || !isEmailTooOld(e, maxEmailAgeHours, now))
        ) {
          unreadCount += 1;
        }
      }
      if (nextProfile.unreadCount !== unreadCount) {
        nextProfile.unreadCount = unreadCount;
        changed = true;
      }
      if (!nextProfile.syncedFolders[folderKey]) {
        nextProfile.syncedFolders[folderKey] = true;
        changed = true;
      }
      if (!nextProfile.hasSyncedInbox) {
        nextProfile.hasSyncedInbox = true;
        changed = true;
      }
    }

    this._prune(now);

    if (changed) {
      this._bumpVersion();
    } else if (now - this._lastSavedAt >= 120_000) {
      // Persist heartbeat occasionally without bumping UI version unnecessarily
      this._scheduleSave();
    }

    if (onNeedsLlm && llmCandidates.length > 0) {
      for (const candidate of llmCandidates) {
        onNeedsLlm(candidate.email, candidate.localResult);
      }
    }

    const focusRequest = this.consumeFocusRequest(profileId, now);
    return {
      changed,
      version: this.state.version,
      focusRequest,
      llmCandidates,
      newArrivalCount,
      unreadCount: nextProfile.unreadCount,
      isFirstInboxSync: watchingInbox && messages.length > 0 && !hadFolderBaseline,
    };
  }

  _prune(now = Date.now()) {
    const entries = Object.entries(this.state.emails);
    let removed = false;

    for (const [id, email] of entries) {
      if ((email.status === 'done' || email.status === 'dismissed') && (now - (email.lastSeenAt || email.firstSeenAt || 0)) > PRUNE_NON_ACTIVE_MS) {
        delete this.state.emails[id];
        removed = true;
      }
    }

    const remaining = Object.values(this.state.emails);
    if (remaining.length > MAX_EMAILS) {
      remaining.sort((a, b) => {
        const aActive = a.status === 'active' ? 1 : 0;
        const bActive = b.status === 'active' ? 1 : 0;
        if (aActive !== bActive) return aActive - bActive; // drop non-active first
        return (a.lastSeenAt || a.firstSeenAt || 0) - (b.lastSeenAt || b.firstSeenAt || 0);
      });
      const toDrop = remaining.length - MAX_EMAILS;
      for (let i = 0; i < toDrop; i++) {
        delete this.state.emails[remaining[i].id];
        removed = true;
      }
    }

    return removed;
  }

  updateLlmSummary(emailId, llmResult, now = Date.now()) {
    const email = this.state.emails[emailId];
    if (!email || !llmResult) return false;
    if (!llmResult.source || llmResult.source === 'local') return false;

    email.summary = llmResult.summary;
    email.actionTag = email.replied ? 'Replied' : llmResult.actionTag;
    email.needsReply = email.replied ? false : Boolean(llmResult.needsReply);
    email.importanceScore = llmResult.importanceScore;
    email.priority = llmResult.priority;
    email.reasons = llmResult.reasons;
    email.summarySource = llmResult.source;
    email.isNoise = Boolean(llmResult.isNoise && !email.boosted);
    email.noiseReason = email.isNoise ? (llmResult.noiseReason || 'Filtered by AI') : '';
    email.urgencyReason = email.replied
      ? 'Already replied'
      : (llmResult.urgencyReason || buildUrgencyReason(email.reasons, email.actionTag, email.priority, email.isNoise, email.noiseReason));
    email.triageVersion = llmResult.triageVersion || TRIAGE_VERSION;
    if (llmResult.recipientRole !== undefined) email.recipientRole = llmResult.recipientRole;
    if (Number.isInteger(llmResult.toPosition)) email.toPosition = llmResult.toPosition;
    if (llmResult.isPrimaryTo !== undefined) email.isPrimaryTo = Boolean(llmResult.isPrimaryTo);
    if (llmResult.userParticipatedInThread !== undefined) email.userParticipatedInThread = Boolean(email.userParticipatedInThread || llmResult.userParticipatedInThread);
    if (llmResult.involvement !== undefined) email.involvement = llmResult.involvement;
    if (llmResult.isPassiveLoop !== undefined) email.isPassiveLoop = Boolean(llmResult.isPassiveLoop);
    if (llmResult.userMentioned !== undefined) email.userMentioned = Boolean(llmResult.userMentioned);
    if (Array.isArray(llmResult.addressedNames)) email.addressedNames = llmResult.addressedNames;
    email.pendingLlmTriage = false;
    if (email.isNoise || (email.isPassiveLoop && !email.flagged && !email.boosted)) {
      email.needsReply = false;
      email.isNewArrival = false;
      email.newArrivalAcked = true;
    }
    email.lastUpdatedAt = now;
    this._bumpVersion();
    return true;
  }

  clearPendingLlmTriage(emailId, now = Date.now()) {
    const email = this.state.emails[emailId];
    if (!email || !email.pendingLlmTriage) return false;
    email.pendingLlmTriage = false;
    email.lastUpdatedAt = now;
    this._bumpVersion();
    return true;
  }

  rescoreAllActive(config, now = Date.now(), options = {}) {
    const onNeedsLlm = typeof options.onNeedsLlm === 'function' ? options.onNeedsLlm : null;
    const forceLlmRetriage = Boolean(options.forceLlmRetriage);
    const ignoreReadEmails = config?.ignoreReadEmails !== false;
    const maxEmailAgeHours = config?.maxEmailAgeHours ?? 24;
    let changed = false;

    // Sanitize corrupted profile accountEmail values (e.g. ".comview")
    for (const profile of Object.values(this.state.profiles)) {
      if (!profile || !profile.accountEmail) continue;
      const cleaned = sanitizeAccountEmail(profile.accountEmail);
      if (cleaned !== profile.accountEmail) {
        profile.accountEmail = cleaned;
        changed = true;
      }
    }

    // Infer dateOrder per profile from stored active emails
    const activeByProfile = {};
    for (const email of Object.values(this.state.emails)) {
      if (email.status !== 'active') continue;
      if (!activeByProfile[email.profileId]) activeByProfile[email.profileId] = [];
      activeByProfile[email.profileId].push(email);
    }
    const dateOrderByProfile = {};
    for (const [pid, list] of Object.entries(activeByProfile)) {
      const profLocale = this.state.profiles[pid]?.localeDateOrder || 'MDY';
      const inferred = inferDateOrderFromMessages(list, profLocale);
      dateOrderByProfile[pid] = inferred || this.state.profiles[pid]?.dateOrder || profLocale;
      if (this.state.profiles[pid] && this.state.profiles[pid].dateOrder !== dateOrderByProfile[pid]) {
        this.state.profiles[pid].dateOrder = dateOrderByProfile[pid];
        changed = true;
      }
    }

    for (const email of Object.values(this.state.emails)) {
      if (isGhostRecord(email)) {
        delete this.state.emails[email.id];
        changed = true;
        continue;
      }
      if (email.status !== 'active') continue;
      const beforeSnapshot = JSON.stringify({
        receivedAt: email.receivedAt,
        hasExactTime: email.hasExactTime,
        receivedDisplay: email.receivedDisplay,
        status: email.status,
        accountEmail: email.accountEmail,
        accountName: email.accountName,
        importanceScore: email.importanceScore,
        priority: email.priority,
        recipientRole: email.recipientRole,
        toPosition: email.toPosition,
        isPrimaryTo: email.isPrimaryTo,
        userParticipatedInThread: email.userParticipatedInThread,
        involvement: email.involvement,
        isPassiveLoop: email.isPassiveLoop,
        userMentioned: email.userMentioned,
        addressedNames: email.addressedNames,
        triageVersion: email.triageVersion,
        isNewArrival: email.isNewArrival,
        newArrivalAcked: email.newArrivalAcked,
        pendingLlmTriage: email.pendingLlmTriage,
        isNoise: email.isNoise,
        noiseReason: email.noiseReason,
        summary: email.summary,
        actionTag: email.actionTag,
        needsReply: email.needsReply,
        urgencyReason: email.urgencyReason,
        summarySource: email.summarySource,
        reasons: email.reasons,
      });
      const prevTriage = Number(email.triageVersion || 0);
      const dateOrder = dateOrderByProfile[email.profileId] || 'MDY';

      // Migrate legacy records without receivedAt using the time they were observed
      if (!Number.isFinite(email.receivedAt) && email.timeText) {
        const refNow = email.lastSeenAt || email.firstSeenAt || now;
        const parsed = parseReceivedTime(email.timeText, refNow, {
          timeTitle: email.timeTitle,
          dateOrder,
        });
        if (Number.isFinite(parsed.receivedAt)) {
          email.receivedAt = parsed.receivedAt;
          email.hasExactTime = parsed.hasExactTime;
        }
      }
      email.receivedDisplay = Number.isFinite(email.receivedAt)
        ? formatReceivedDisplay(email.receivedAt, email.timeText, now, email.hasExactTime !== false)
        : (email.receivedDisplay || email.timeText || '');

      if (email.replied && !email.boosted) {
        email.status = 'done';
        email.resolvedBy = 'replied';
        email.needsReply = false;
        email.actionTag = 'Replied';
        email.urgencyReason = 'Already replied';
        email.isNewArrival = false;
        email.newArrivalAcked = true;
        email.pendingLlmTriage = false;
        email.triageVersion = TRIAGE_VERSION;
        email.lastUpdatedAt = now;
        changed = true;
        continue;
      }

      const prof = this.state.profiles[email.profileId];
      if (prof && prof.accountEmail) {
        const cleanProfEmail = sanitizeAccountEmail(prof.accountEmail);
        if (cleanProfEmail && email.accountEmail !== cleanProfEmail) {
          email.accountEmail = cleanProfEmail;
        }
        if (prof.accountName && email.accountName !== prof.accountName) {
          email.accountName = prof.accountName;
        }
      } else {
        if (prof && prof.accountName && email.accountName !== prof.accountName) {
          email.accountName = prof.accountName;
        }
        if (email.accountEmail) {
          email.accountEmail = sanitizeAccountEmail(email.accountEmail);
        }
      }

      const tooOld = !email.boosted && isEmailTooOld(email, maxEmailAgeHours, now);
      const readIgnored = ignoreReadEmails && !email.unread && !email.boosted;
      const local = analyzeEmailLocal(email, config);
      const keepLlmSummary = email.summarySource && email.summarySource !== 'local' && !forceLlmRetriage && prevTriage >= TRIAGE_VERSION;

      email.importanceScore = local.importanceScore;
      email.priority = local.priority;
      email.recipientRole = local.recipientRole;
      email.toPosition = Number.isInteger(local.toPosition) ? local.toPosition : -1;
      email.isPrimaryTo = Boolean(local.isPrimaryTo);
      email.userParticipatedInThread = Boolean(email.userParticipatedInThread || local.userParticipatedInThread);
      email.involvement = local.involvement;
      email.isPassiveLoop = Boolean(local.isPassiveLoop);
      email.userMentioned = Boolean(local.userMentioned);
      email.addressedNames = Array.isArray(local.addressedNames) ? local.addressedNames : [];
      email.triageVersion = local.triageVersion || TRIAGE_VERSION;

      if (tooOld || readIgnored || (local.isPassiveLoop && !email.flagged && !email.boosted)) {
        email.isNewArrival = false;
        email.newArrivalAcked = true;
        email.pendingLlmTriage = false;
      }

      if (local.isNoise && !email.boosted) {
        email.isNoise = true;
        email.noiseReason = local.noiseReason || '';
        email.reasons = local.reasons;
        email.urgencyReason = local.noiseReason || 'Filtered noise';
        email.needsReply = false;
        email.actionTag = 'Filtered';
        email.isNewArrival = false;
        email.newArrivalAcked = true;
        email.pendingLlmTriage = false;
      } else if (!keepLlmSummary) {
        email.isNoise = Boolean(local.isNoise && !email.boosted);
        email.noiseReason = email.isNoise ? (local.noiseReason || '') : '';
        email.summary = local.summary;
        email.actionTag = local.actionTag;
        email.needsReply = readIgnored ? false : local.needsReply;
        email.reasons = local.reasons;
        email.urgencyReason = local.urgencyReason;
        email.summarySource = 'local';
        if (onNeedsLlm && !email.isNoise && !tooOld && !readIgnored && !(local.isPassiveLoop && local.mentionStrength !== 'weak' && !email.flagged && !email.boosted) && (prevTriage < TRIAGE_VERSION || forceLlmRetriage)) {
          onNeedsLlm({ ...email }, local);
        }
      } else {
        // Keep existing AI summary & primary AI reason while refreshing urgencyReason and read-ignore
        const llmPrimaryReason = Array.isArray(email.reasons) && email.reasons[0] ? email.reasons[0] : '';
        email.reasons = llmPrimaryReason
          ? [llmPrimaryReason, ...local.reasons.filter((r) => r !== llmPrimaryReason)].slice(0, 5)
          : local.reasons;
        if (readIgnored) {
          email.needsReply = false;
        }
        email.urgencyReason = buildUrgencyReason(email.reasons, email.actionTag, email.priority, email.isNoise, email.noiseReason);
      }
      const afterSnapshot = JSON.stringify({
        receivedAt: email.receivedAt,
        hasExactTime: email.hasExactTime,
        receivedDisplay: email.receivedDisplay,
        status: email.status,
        accountEmail: email.accountEmail,
        accountName: email.accountName,
        importanceScore: email.importanceScore,
        priority: email.priority,
        recipientRole: email.recipientRole,
        toPosition: email.toPosition,
        isPrimaryTo: email.isPrimaryTo,
        userParticipatedInThread: email.userParticipatedInThread,
        involvement: email.involvement,
        isPassiveLoop: email.isPassiveLoop,
        userMentioned: email.userMentioned,
        addressedNames: email.addressedNames,
        triageVersion: email.triageVersion,
        isNewArrival: email.isNewArrival,
        newArrivalAcked: email.newArrivalAcked,
        pendingLlmTriage: email.pendingLlmTriage,
        isNoise: email.isNoise,
        noiseReason: email.noiseReason,
        summary: email.summary,
        actionTag: email.actionTag,
        needsReply: email.needsReply,
        urgencyReason: email.urgencyReason,
        summarySource: email.summarySource,
        reasons: email.reasons,
      });
      if (afterSnapshot !== beforeSnapshot) {
        email.lastUpdatedAt = now;
        changed = true;
      }
    }
    if (changed) {
      this._bumpVersion();
    }
    return changed;
  }

  applyEmailAction(emailId, action, payload = {}, now = Date.now()) {
    const email = this.state.emails[emailId];
    if (!email) {
      return { ok: false, error: 'Email not found' };
    }

    switch (action) {
      case 'done':
        email.status = 'done';
        email.snoozedUntil = null;
        email.resolvedAt = now;
        email.resolvedBy = 'done';
        this._autoCompleteLinkedGoals(emailId, now);
        break;
      case 'dismiss':
        email.status = 'dismissed';
        email.snoozedUntil = null;
        break;
      case 'reopen':
        email.status = 'active';
        email.snoozedUntil = null;
        email.lastRemindedAt = null;
        break;
      case 'snooze': {
        const until = Number(payload.until);
        const minutes = Number(payload.minutes);
        if (Number.isFinite(until) && until > now) {
          email.snoozedUntil = Math.round(until);
        } else {
          const mins = Number.isFinite(minutes) && minutes > 0 ? Math.min(minutes, 14 * 24 * 60) : 60;
          email.snoozedUntil = now + mins * 60000;
        }
        email.status = 'active';
        email.lastRemindedAt = now;
        break;
      }
      case 'unsnooze':
        email.snoozedUntil = null;
        email.status = 'active';
        email.lastRemindedAt = null;
        break;
      case 'boost':
        email.boosted = true;
        email.isNoise = false;
        email.noiseReason = '';
        email.status = 'active';
        email.snoozedUntil = null;
        if (email.priority === 'low' || email.priority === 'normal') {
          email.needsReply = true;
        }
        break;
      case 'unboost':
        email.boosted = false;
        if (email.isPassiveLoop && !email.flagged) {
          email.needsReply = false;
        }
        break;
      case 'mute_sender':
        email.isNoise = true;
        email.noiseReason = `Muted sender (${email.senderEmail || email.sender || 'sender'})`;
        email.boosted = false;
        email.needsReply = false;
        email.isNewArrival = false;
        email.newArrivalAcked = true;
        email.pendingLlmTriage = false;
        email.priority = 'low';
        email.importanceScore = 5;
        email.actionTag = 'Filtered';
        break;
      default:
        return { ok: false, error: `Unsupported action: ${action}` };
    }

    email.lastUpdatedAt = now;
    this._bumpVersion();
    return { ok: true, email: { ...email }, version: this.state.version };
  }

  dismissAllFiltered(config = {}, now = Date.now()) {
    const maxEmailAgeHours = config?.maxEmailAgeHours ?? 24;
    let dismissedCount = 0;
    for (const email of Object.values(this.state.emails)) {
      if (!email || email.status !== 'active') continue;
      if (email.snoozedUntil && email.snoozedUntil > now) continue;
      if (email.boosted || !email.isNoise) continue;
      if (isEmailTooOld(email, maxEmailAgeHours, now)) continue;
      email.status = 'dismissed';
      email.snoozedUntil = null;
      email.isNewArrival = false;
      email.newArrivalAcked = true;
      email.pendingLlmTriage = false;
      email.lastUpdatedAt = now;
      dismissedCount += 1;
    }
    if (dismissedCount > 0) {
      this._bumpVersion();
    }
    return { ok: true, dismissedCount, version: this.state.version };
  }

  markReminded(emailIds, now = Date.now()) {
    const ids = Array.isArray(emailIds) ? emailIds : [];
    let count = 0;
    let clearedNewArrival = false;
    for (const id of ids) {
      const email = this.state.emails[id];
      if (email) {
        if (email.isNewArrival === true || email.newArrivalAcked === false) {
          clearedNewArrival = true;
        }
        email.lastRemindedAt = now;
        email.isNewArrival = false;
        email.newArrivalAcked = true;
        count += 1;
      }
    }
    if (clearedNewArrival) {
      this._bumpVersion();
    } else if (count > 0) {
      this._scheduleSave();
    }
    return count;
  }

  markTeamsNotified(emailId, now = Date.now()) {
    const email = this.state.emails[emailId];
    if (!email) return false;
    email.teamsNotifiedAt = now;
    email.teamsNotifiedFingerprint = String(email.threadFingerprint || '');
    this._scheduleSave();
    return true;
  }

  _autoCompleteLinkedGoals(emailId, now = Date.now()) {
    if (!emailId || !this.state.goals) return 0;
    const today = getLocalDateKey(now);
    let completed = 0;
    for (const goal of Object.values(this.state.goals)) {
      if (goal && goal.date === today && !goal.done && goal.linkedEmailId === emailId) {
        goal.done = true;
        goal.completedAt = now;
        completed += 1;
      }
    }
    return completed;
  }

  _pruneGoals(now = Date.now()) {
    const cutoff = now - PRUNE_GOALS_DAYS * 86400000;
    for (const [gid, g] of Object.entries(this.state.goals || {})) {
      if (!g || (g.createdAt && g.createdAt < cutoff)) {
        delete this.state.goals[gid];
      }
    }
  }

  addGoal({ text, linkedEmailId = null, date = null } = {}, now = Date.now()) {
    const cleanText = String(text || '').trim().slice(0, 200);
    if (!cleanText) return { ok: false, error: 'Goal text is required' };
    const goalDate = typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : getLocalDateKey(now);
    const id = `goal_${crypto.randomBytes(6).toString('hex')}`;
    const goal = {
      id,
      date: goalDate,
      text: cleanText,
      done: false,
      completedAt: null,
      linkedEmailId: linkedEmailId ? String(linkedEmailId) : null,
      createdAt: now,
    };
    this.state.goals[id] = goal;
    this._pruneGoals(now);
    this._bumpVersion();
    return { ok: true, goal: { ...goal }, version: this.state.version };
  }

  applyGoalAction(goalId, action, now = Date.now()) {
    const goal = this.state.goals?.[goalId];
    if (!goal) return { ok: false, error: 'Goal not found' };

    switch (action) {
      case 'toggle':
        goal.done = !goal.done;
        goal.completedAt = goal.done ? now : null;
        break;
      case 'complete':
        goal.done = true;
        goal.completedAt = now;
        break;
      case 'reopen':
        goal.done = false;
        goal.completedAt = null;
        break;
      case 'delete':
        delete this.state.goals[goalId];
        this._bumpVersion();
        return { ok: true, deleted: true, version: this.state.version };
      default:
        return { ok: false, error: `Unsupported goal action: ${action}` };
    }

    this._bumpVersion();
    return { ok: true, goal: { ...goal }, version: this.state.version };
  }

  carryOverYesterdayGoals(now = Date.now()) {
    const today = getLocalDateKey(now);
    const yesterday = getPreviousDateKey(today);
    const all = Object.values(this.state.goals || {});
    const todayTexts = new Set(
      all.filter((g) => g && g.date === today).map((g) => String(g.text || '').trim().toLowerCase())
    );
    const carried = [];
    for (const g of all) {
      if (!g || g.date !== yesterday || g.done) continue;
      const key = String(g.text || '').trim().toLowerCase();
      if (!key || todayTexts.has(key)) continue;
      todayTexts.add(key);
      const id = `goal_${crypto.randomBytes(6).toString('hex')}`;
      const copy = {
        id,
        date: today,
        text: g.text,
        done: false,
        completedAt: null,
        linkedEmailId: g.linkedEmailId || null,
        createdAt: now,
      };
      this.state.goals[id] = copy;
      carried.push(copy);
    }
    if (carried.length > 0) {
      this._bumpVersion();
    }
    return { ok: true, carriedCount: carried.length, goals: carried, version: this.state.version };
  }

  markGoalReminded(kind, channel = 'ui', now = Date.now()) {
    if (!this.state.goalMeta) {
      this.state.goalMeta = { lastRemindedAt: null, lastTeamsRemindedAt: null, eodSentDate: '', eodTeamsSentDate: '' };
    }
    const today = getLocalDateKey(now);
    if (channel === 'teams') {
      if (kind === 'eod') this.state.goalMeta.eodTeamsSentDate = today;
      this.state.goalMeta.lastTeamsRemindedAt = now;
    } else {
      if (kind === 'eod') this.state.goalMeta.eodSentDate = today;
      this.state.goalMeta.lastRemindedAt = now;
    }
    this._scheduleSave();
    return true;
  }

  requestProfileFocus(profileId, emailId = null, now = Date.now()) {
    const pid = String(profileId || '').trim();
    if (!pid) return { ok: false, error: 'profileId is required' };
    const email = emailId ? this.state.emails[emailId] : null;
    const req = {
      profileId: pid,
      emailId: email ? email.id : (emailId || null),
      convId: email ? email.convId : null,
      subject: email ? email.subject : '',
      requestedAt: now,
    };
    this.state.focusRequests[pid] = req;
    this._scheduleSave();
    return { ok: true, focusRequest: req };
  }

  consumeFocusRequest(profileId, now = Date.now()) {
    const pid = String(profileId || '').trim();
    if (!pid) return null;
    const req = this.state.focusRequests[pid];
    if (!req) return null;
    delete this.state.focusRequests[pid];
    this._scheduleSave();
    if (now - (req.requestedAt || 0) > FOCUS_TTL_MS) {
      return null;
    }
    return req;
  }

  hasPendingFocusRequest(profileId, now = Date.now()) {
    const req = this.state.focusRequests[profileId];
    if (!req) return false;
    if (now - (req.requestedAt || 0) > FOCUS_TTL_MS) {
      delete this.state.focusRequests[profileId];
      return false;
    }
    return true;
  }

  clearExpiredSnoozes(now = Date.now()) {
    let count = 0;
    for (const email of Object.values(this.state.emails)) {
      if (email && email.status === 'active' && email.snoozedUntil && email.snoozedUntil <= now) {
        email.snoozedUntil = null;
        email.lastUpdatedAt = now;
        count += 1;
      }
    }
    if (count > 0) {
      this._bumpVersion();
    }
    return count;
  }

  hasPendingTimeSensitiveUpdate(config = {}, now = Date.now()) {
    const ignoreReadEmails = config?.ignoreReadEmails !== false;
    const maxEmailAgeHours = config?.maxEmailAgeHours ?? 24;
    const quietHours = isOutsideWorkdayQuietHours(config, now);
    let pendingReplies = 0;

    for (const email of Object.values(this.state.emails)) {
      if (!email || email.status === 'done' || email.status === 'dismissed') continue;
      if (email.replied && !email.boosted) continue;
      if (email.snoozedUntil && email.snoozedUntil > now) continue;
      if (!email.boosted && isEmailTooOld(email, maxEmailAgeHours, now)) continue;
      if (email.isNoise && !email.boosted) continue;
      if (ignoreReadEmails && !email.unread && !email.boosted) continue;

      if (
        !quietHours &&
        email.status === 'active' &&
        !email.replied &&
        !email.pendingLlmTriage &&
        email.isNewArrival &&
        !email.newArrivalAcked
      ) {
        return true;
      }

      const isPassive = Boolean(email.isPassiveLoop && !email.boosted && !email.flagged);
      const isActionable = Boolean(
        !isPassive && (
          email.needsReply ||
          email.boosted ||
          email.flagged ||
          (email.unread && (email.priority === 'critical' || email.priority === 'high'))
        )
      );
      if (!isActionable) continue;
      pendingReplies += 1;

      if (!quietHours && !email.pendingLlmTriage) {
        const intervalMs = getIntervalMinutes(email.priority, email.boosted, config) * 60000;
        if (!email.lastRemindedAt || (now - email.lastRemindedAt >= intervalMs)) {
          return true;
        }
      }
    }

    if (config?.goals?.enabled !== false) {
      const { scorecard } = computeGoalScorecard(this.state, pendingReplies, now);
      if (evaluateGoalReminder(this.state.goalMeta, scorecard, config, now, 'ui')) {
        return true;
      }
    }
    return false;
  }

  getProfilesWithHealth(now = Date.now()) {
    return Object.values(this.state.profiles)
      .map((p) => {
        const ageMs = now - (p.lastHeartbeatAt || 0);
        let status = 'online';
        if (ageMs > PROFILE_OFFLINE_MS) status = 'offline';
        else if (ageMs > PROFILE_STALE_MS) status = 'stale';
        return {
          ...p,
          status,
          lastSeenAgoSec: Math.max(0, Math.floor(ageMs / 1000)),
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  getSnapshot(config, now = Date.now()) {
    const allEmails = Object.values(this.state.emails);
    const evaluated = evaluateReminders(allEmails, config, now);
    const ignoreReadEmails = config?.ignoreReadEmails !== false;
    const maxEmailAgeHours = config?.maxEmailAgeHours ?? 24;
    const quietHours = isOutsideWorkdayQuietHours(config, now);

    const enrich = (e) => {
      const effectiveTs = Number.isFinite(e.receivedAt) ? e.receivedAt : (e.firstSeenAt || now);
      return {
        ...e,
        waitingMinutes: Math.max(0, Math.floor((now - effectiveTs) / 60000)),
        receivedDisplay: Number.isFinite(e.receivedAt)
          ? formatReceivedDisplay(e.receivedAt, e.timeText, now, e.hasExactTime !== false)
          : (e.receivedDisplay || e.timeText || ''),
        urgencyReason: e.urgencyReason || buildUrgencyReason(e.reasons || [], e.actionTag, e.priority, e.isNoise, e.noiseReason),
      };
    };

    const allUnread = allEmails
      .filter((e) =>
        e.status === 'active' &&
        (!e.snoozedUntil || e.snoozedUntil <= now) &&
        (!e.isNoise || e.boosted) &&
        (!e.replied || e.boosted) &&
        (e.unread || e.boosted) &&
        (e.boosted || !isEmailTooOld(e, maxEmailAgeHours, now))
      )
      .map(enrich)
      .sort((a, b) => (b.importanceScore || 0) - (a.importanceScore || 0) || (b.receivedAt || b.lastSeenAt || 0) - (a.receivedAt || a.lastSeenAt || 0));

    const newArrivals = quietHours
      ? []
      : allEmails
          .filter((e) =>
            e.status === 'active' &&
            (!e.snoozedUntil || e.snoozedUntil <= now) &&
            (!e.isNoise || e.boosted) &&
            !e.replied &&
            (!ignoreReadEmails || e.unread || e.boosted) &&
            (e.boosted || !isEmailTooOld(e, maxEmailAgeHours, now)) &&
            !e.pendingLlmTriage &&
            e.isNewArrival &&
            !e.newArrivalAcked
          )
          .map((e) => ({ ...enrich(e), isNewArrival: true }))
          .sort((a, b) => (b.receivedAt || b.firstSeenAt || 0) - (a.receivedAt || a.firstSeenAt || 0));

    // Also hold back urgent due reminders briefly while initial LLM triage runs
    const readyDueReminders = evaluated.dueReminders.filter((e) => !e.pendingLlmTriage);

    // Merge new arrivals into dueReminders (deduped by id) so both Edge notifications
    // and the Windows desktop toast pop immediately for genuine work emails.
    const dueById = new Map();
    for (const item of readyDueReminders) {
      dueById.set(item.id, item);
    }
    for (const arrival of newArrivals) {
      if (dueById.has(arrival.id)) {
        dueById.set(arrival.id, { ...dueById.get(arrival.id), isNewArrival: true });
      } else {
        dueById.set(arrival.id, arrival);
      }
    }
    const mergedDueReminders = Array.from(dueById.values());
    const { todayGoals, scorecard } = computeGoalScorecard(this.state, evaluated.needsReplyList, now);
    const dueGoalReminder = evaluateGoalReminder(this.state.goalMeta, scorecard, config, now, 'ui');

    return {
      version: this.state.version,
      generatedAt: now,
      profiles: this.getProfilesWithHealth(now),
      emails: evaluated.needsReplyList.map(projectEmailForSnapshot),
      allUnread: allUnread.map(projectEmailForSnapshot),
      snoozed: evaluated.snoozedList.map(projectEmailForSnapshot),
      filtered: evaluated.filteredList.slice(0, MAX_FILTERED_SNAPSHOT).map(projectEmailForSnapshot),
      newArrivals: newArrivals.map(projectEmailForSnapshot),
      dueReminders: mergedDueReminders.map(projectEmailForSnapshot),
      goals: todayGoals,
      goalScorecard: scorecard,
      dueGoalReminder,
      counts: {
        ...evaluated.counts,
        newArrivals: newArrivals.length,
        due: mergedDueReminders.length,
        goalsTotal: scorecard.goalsTotal,
        goalsDone: scorecard.goalsDone,
        goalsPending: scorecard.goalsPending,
      },
    };
  }
}

module.exports = {
  MailPulseStore,
  computeContentFingerprint,
  computeThreadFingerprint,
};
