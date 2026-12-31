'use strict';

const http = require('node:http');
const { URL } = require('node:url');
const crypto = require('node:crypto');
const {
  DEFAULT_DATA_DIR,
  loadConfig,
  saveConfig,
  getPublicSettings,
  updateSettings,
  addIgnoredSender,
} = require('./config');
const { MailPulseStore } = require('./store');
const { analyzeEmailLocal, summarizeWithLlm, draftReplyWithLlm, testLlmConnection } = require('./summarizer');
const { shouldNotifyTeams, sendTeamsNotification, sendTeamsGoalRecap } = require('./teams-notifier');
const { evaluateGoalReminder, getLocalDateKey } = require('./goals');

const BRIDGE_VERSION = '1.0.0';
const MAX_BODY_BYTES = 1024 * 1024; // 1 MB

function isAllowedOrigin(origin) {
  if (!origin) return true; // Non-browser clients (curl, Node tests)
  return origin.startsWith('chrome-extension://') || origin.startsWith('extension://');
}

function safeTokenEqual(provided, expected) {
  const a = Buffer.from(String(provided || ''), 'utf8');
  const b = Buffer.from(String(expected || ''), 'utf8');
  if (a.length !== b.length || a.length === 0) return false;
  return crypto.timingSafeEqual(a, b);
}

function setCorsHeaders(res, origin) {
  if (origin && isAllowedOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-MailPulse-Token, X-MailPulse-Client');
  res.setHeader('Access-Control-Max-Age', '600');
}

function sendJson(res, statusCode, data) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        req.destroy();
        reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error('Invalid JSON body'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function safeDecodeParam(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw Object.assign(new Error('Malformed URI parameter'), { statusCode: 400 });
  }
}

function createBridgeServer(options = {}) {
  const dataDir = options.dataDir || DEFAULT_DATA_DIR;
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const startedAt = Date.now();
  const maxLlmConcurrency = Math.max(1, Number(options.maxLlmConcurrency) || 2);
  const teamsMaxRetries = Math.max(1, Number(options.teamsMaxRetries) || 5);
  const teamsRetryBaseMs = Math.max(10, Number(options.teamsRetryBaseMs) || 30000);
  const DESKTOP_WIDGET_TTL_MS = 45 * 1000;
  const EDGE_POLLER_TTL_MS = 75 * 1000;

  const loaded = loadConfig(dataDir);
  let config = loaded.config;
  if (options.host !== undefined) config.host = options.host;
  if (options.port !== undefined) config.port = options.port;
  if (process.env.PORT !== undefined && options.port === undefined) {
    const envPort = Number(process.env.PORT);
    if (Number.isInteger(envPort) && envPort >= 0 && envPort <= 65535) {
      config.port = envPort;
    }
  }

  const store = new MailPulseStore(dataDir, { saveDebounceMs: options.saveDebounceMs ?? 1000 });
  const sseClients = new Set();
  const desktopSseClients = new Set();
  let lastDesktopHeartbeatAt = 0;
  const edgePollerHeartbeats = new Map(); // profileId -> lastPollAt
  const inFlightLlm = new Set();
  const llmQueue = [];
  let activeLlmWorkers = 0;
  let isClosed = false;
  const inFlightTeams = new Set();
  const teamsRetryState = new Map(); // `${emailId}:${threadFp}` -> { attempts, nextRetryAt, exhausted, lastError }
  let goalTeamsInFlight = false;
  let goalTeamsRetry = { attempts: 0, nextRetryAt: 0, exhausted: false, lastError: null };
  const lastLlmStatus = { ok: null, provider: config.summarizer.provider, lastError: null, lastRunAt: null };
  const lastTeamsStatus = { ok: null, lastSentAt: null, lastError: null };

  function isClientDesktopWidget(req, url) {
    return req.headers['x-mailpulse-client'] === 'desktop-widget' ||
      url.searchParams.get('client') === 'desktop-widget';
  }

  function isDesktopWidgetActive(now = Date.now()) {
    return desktopSseClients.size > 0 ||
      (lastDesktopHeartbeatAt > 0 && (now - lastDesktopHeartbeatAt) <= DESKTOP_WIDGET_TTL_MS);
  }

  function getElectedEdgeProfileId(now = Date.now()) {
    for (const [pid, ts] of edgePollerHeartbeats.entries()) {
      if (now - ts > EDGE_POLLER_TTL_MS) {
        edgePollerHeartbeats.delete(pid);
      }
    }
    if (edgePollerHeartbeats.size > 0) {
      return Array.from(edgePollerHeartbeats.keys()).sort()[0];
    }
    const online = store.getProfilesWithHealth(now)
      .filter((p) => p.status === 'online')
      .map((p) => p.profileId)
      .sort();
    return online.length > 0 ? online[0] : null;
  }

  function recordTeamsFailure(retryKey, errorMsg, now = Date.now()) {
    const prev = teamsRetryState.get(retryKey);
    const attempts = (prev?.attempts || 0) + 1;
    const exhausted = attempts >= teamsMaxRetries;
    const backoffMs = Math.min(15 * 60000, teamsRetryBaseMs * Math.pow(2, attempts - 1));
    teamsRetryState.set(retryKey, {
      attempts,
      nextRetryAt: now + backoffMs,
      exhausted,
      lastError: errorMsg,
    });
  }

  function recordGoalTeamsFailure(errorMsg, now = Date.now()) {
    const attempts = (goalTeamsRetry.attempts || 0) + 1;
    const exhausted = attempts >= teamsMaxRetries;
    const backoffMs = Math.min(15 * 60000, teamsRetryBaseMs * Math.pow(2, attempts - 1));
    goalTeamsRetry = {
      attempts,
      nextRetryAt: now + backoffMs,
      exhausted,
      lastError: errorMsg,
    };
  }

  function dispatchTeamsGoalReminder(now = Date.now()) {
    if (!config.teams?.enabled || !config.teams?.webhookUrl) return;
    if (config.goals?.enabled === false || config.goals?.sendToTeams === false) return;
    if (goalTeamsInFlight) return;
    if (goalTeamsRetry.exhausted || now < goalTeamsRetry.nextRetryAt) return;

    const snapshot = store.getSnapshot(config, now);
    const due = evaluateGoalReminder(store.state.goalMeta, snapshot.goalScorecard, config, now, 'teams');
    if (!due) return;

    goalTeamsInFlight = true;
    sendTeamsGoalRecap(snapshot.goalScorecard, snapshot.goals, snapshot.emails, config, fetchImpl, { kind: due.kind })
      .then((res) => {
        if (res.ok) {
          goalTeamsRetry = { attempts: 0, nextRetryAt: 0, exhausted: false, lastError: null };
          lastTeamsStatus.ok = true;
          lastTeamsStatus.lastSentAt = Date.now();
          lastTeamsStatus.lastError = null;
          store.markGoalReminded(due.kind, 'teams', Date.now());
          console.log(`[MailPulse] Sent Teams ${due.kind} goal recap (${snapshot.goalScorecard.goalsDone}/${snapshot.goalScorecard.goalsTotal})`);
        } else {
          const errMsg = res.error || `HTTP ${res.status}`;
          lastTeamsStatus.ok = false;
          lastTeamsStatus.lastError = errMsg;
          recordGoalTeamsFailure(errMsg);
        }
      })
      .catch((err) => {
        const errMsg = err?.message || String(err);
        lastTeamsStatus.ok = false;
        lastTeamsStatus.lastError = errMsg;
        recordGoalTeamsFailure(errMsg);
      })
      .finally(() => {
        goalTeamsInFlight = false;
      });
  }

  function dispatchTeamsNotifications(now = Date.now()) {
    if (!config.teams?.enabled || !config.teams?.webhookUrl) return;
    for (const email of Object.values(store.state.emails)) {
      const decision = shouldNotifyTeams(email, config, now);
      if (!decision.send) continue;
      if (inFlightTeams.has(email.id)) continue;
      const retryKey = `${email.id}:${email.threadFingerprint || ''}`;
      const retry = teamsRetryState.get(retryKey);
      if (retry && (retry.exhausted || now < retry.nextRetryAt)) continue;
      inFlightTeams.add(email.id);

      const snapshotEmail = { ...email };
      sendTeamsNotification(snapshotEmail, config, fetchImpl, { isReminder: decision.isReminder })
        .then((res) => {
          if (res.ok) {
            teamsRetryState.delete(retryKey);
            lastTeamsStatus.ok = true;
            lastTeamsStatus.lastSentAt = Date.now();
            lastTeamsStatus.lastError = null;
            store.markTeamsNotified(snapshotEmail.id, Date.now());
            console.log(
              `[MailPulse] Sent Teams ${decision.isReminder ? 'reminder' : 'alert'} for "${snapshotEmail.profileName || 'Outlook'}" · ${snapshotEmail.sender}`
            );
          } else {
            const errMsg = res.error || `HTTP ${res.status}`;
            lastTeamsStatus.ok = false;
            lastTeamsStatus.lastError = errMsg;
            recordTeamsFailure(retryKey, errMsg);
            console.error(`[MailPulse] Teams webhook error: ${errMsg}`);
          }
        })
        .catch((err) => {
          const errMsg = err?.message || String(err);
          lastTeamsStatus.ok = false;
          lastTeamsStatus.lastError = errMsg;
          recordTeamsFailure(retryKey, errMsg);
        })
        .finally(() => {
          inFlightTeams.delete(snapshotEmail.id);
        });
    }
  }

  function broadcastSse(eventName, payload) {
    if (sseClients.size === 0) return;
    const msg = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(msg);
      } catch {
        sseClients.delete(res);
        desktopSseClients.delete(res);
      }
    }
  }

  function pumpLlmQueue() {
    while (!isClosed && activeLlmWorkers < maxLlmConcurrency && llmQueue.length > 0) {
      const job = llmQueue.shift();
      activeLlmWorkers += 1;
      const { email, localResult, dedupeKey } = job;

      summarizeWithLlm(email, localResult, config, fetchImpl)
        .then((result) => {
          lastLlmStatus.provider = config.summarizer.provider;
          lastLlmStatus.lastRunAt = Date.now();
          if (result.llmError) {
            lastLlmStatus.ok = false;
            lastLlmStatus.lastError = result.llmError;
            return;
          }
          if (result.source && result.source !== 'local') {
            lastLlmStatus.ok = true;
            lastLlmStatus.lastError = null;
            if (store.updateLlmSummary(email.id, result)) {
              broadcastSse('update', { version: store.state.version, emailId: email.id });
            }
          }
        })
        .catch((err) => {
          lastLlmStatus.ok = false;
          lastLlmStatus.lastError = err?.message || String(err);
        })
        .finally(() => {
          store.clearPendingLlmTriage(email.id);
          inFlightLlm.delete(dedupeKey);
          activeLlmWorkers -= 1;
          if (!isClosed) {
            dispatchTeamsNotifications();
            pumpLlmQueue();
          }
        });
    }
  }

  function scheduleLlmEnrichment(email, localResult) {
    if (isClosed) return;
    if (!config.summarizer || config.summarizer.provider === 'local') {
      if (email?.id) store.clearPendingLlmTriage(email.id);
      return;
    }
    const minScore = config.summarizer.minScoreForLlm ?? 30;
    if (localResult?.isNoise || (localResult?.importanceScore ?? 0) < minScore) {
      if (email?.id) store.clearPendingLlmTriage(email.id);
      return;
    }
    if (!email || !email.id) return;

    const dedupeKey = `${email.id}:${email.contentFingerprint}:${email.triageVersion || 0}:${config.summarizer.provider}:${config.summarizer.model || ''}`;
    if (inFlightLlm.has(dedupeKey)) return;

    const existingIdx = llmQueue.findIndex((item) => item.email.id === email.id);
    if (existingIdx !== -1) {
      inFlightLlm.delete(llmQueue[existingIdx].dedupeKey);
      llmQueue[existingIdx] = { email, localResult, dedupeKey };
    } else {
      llmQueue.push({ email, localResult, dedupeKey });
    }
    inFlightLlm.add(dedupeKey);
    pumpLlmQueue();
  }

  // Auto-migrate & clean existing emails on startup using the latest triage rules
  store.rescoreAllActive(config, Date.now(), { onNeedsLlm: scheduleLlmEnrichment });

  const server = http.createServer(async (req, res) => {
    const origin = req.headers.origin || '';
    if (origin && !isAllowedOrigin(origin)) {
      sendJson(res, 403, { ok: false, error: 'Origin not allowed' });
      return;
    }
    setCorsHeaders(res, origin);

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    let url;
    try {
      url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    } catch {
      sendJson(res, 400, { ok: false, error: 'Malformed URL' });
      return;
    }

    const pathname = url.pathname;

    // Public minimal health endpoint (no email data exposed)
    if (req.method === 'GET' && pathname === '/api/health') {
      sendJson(res, 200, {
        ok: true,
        version: BRIDGE_VERSION,
        requiresToken: true,
        uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
      });
      return;
    }

    // All remaining endpoints require the pairing token
    const token = req.headers['x-mailpulse-token'] || (pathname === '/api/events' ? url.searchParams.get('token') : '');
    if (!safeTokenEqual(token, config.token)) {
      sendJson(res, 401, { ok: false, error: 'Unauthorized: invalid or missing pairing token' });
      return;
    }

    try {
      // Server-Sent Events stream
      if (req.method === 'GET' && pathname === '/api/events') {
        const isWidgetSse = isClientDesktopWidget(req, url);
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
        });
        res.write(`event: hello\ndata: ${JSON.stringify({ version: store.state.version })}\n\n`);
        sseClients.add(res);
        if (isWidgetSse) {
          desktopSseClients.add(res);
          lastDesktopHeartbeatAt = Date.now();
        }
        req.on('close', () => {
          sseClients.delete(res);
          if (isWidgetSse) {
            desktopSseClients.delete(res);
            if (desktopSseClients.size === 0 && lastDesktopHeartbeatAt > 0) {
              lastDesktopHeartbeatAt = Math.min(lastDesktopHeartbeatAt, Date.now() - DESKTOP_WIDGET_TTL_MS + 5000);
            }
          }
        });
        return;
      }

      // Sync Outlook tab batch from a profile
      if (req.method === 'POST' && pathname === '/api/sync') {
        const body = await readJsonBody(req);
        if (!body.profile || !body.profile.profileId) {
          sendJson(res, 400, { ok: false, error: 'profile.profileId is required' });
          return;
        }
        const result = store.upsertProfileBatch(body.profile, body.messages || [], config, {
          watchingInbox: body.watchingInbox !== false,
          folder: body.folder || '',
          readingPane: body.readingPane || null,
          onNeedsLlm: scheduleLlmEnrichment,
        });
        if (result.changed || result.isFirstInboxSync || result.newArrivalCount > 0) {
          const msgCount = Array.isArray(body.messages) ? body.messages.length : 0;
          const label = body.profile.name || body.profile.profileId;
          const host = body.profile.host || 'outlook';
          const folder = body.folder || 'Inbox';
          console.log(
            `[MailPulse] Sync from "${label}" (${host} · ${folder}): ${msgCount} msgs, ${result.unreadCount ?? 0} unread, ${result.newArrivalCount ?? 0} new arrival${result.newArrivalCount === 1 ? '' : 's'}`
          );
          broadcastSse('update', { version: result.version });
        }
        dispatchTeamsNotifications();
        sendJson(res, 200, {
          ok: true,
          version: result.version,
          changed: result.changed,
          focusRequest: result.focusRequest,
        });
        return;
      }

      // Unified state endpoint with cheap version check
      if (req.method === 'GET' && pathname === '/api/state') {
        const now = Date.now();
        const sinceVersion = Number(url.searchParams.get('sinceVersion'));
        const profileId = url.searchParams.get('profileId') || '';
        if (isClientDesktopWidget(req, url)) {
          lastDesktopHeartbeatAt = now;
        } else if (profileId) {
          edgePollerHeartbeats.set(profileId, now);
        }
        const desktopWidgetActive = isDesktopWidgetActive(now);
        const notificationOwnerProfileId = getElectedEdgeProfileId(now);
        const focusRequest = profileId ? store.consumeFocusRequest(profileId, now) : null;
        if (
          Number.isFinite(sinceVersion) &&
          sinceVersion === store.state.version &&
          !focusRequest &&
          !store.hasPendingTimeSensitiveUpdate(config, now)
        ) {
          sendJson(res, 200, {
            ok: true,
            unchanged: true,
            version: store.state.version,
            desktopWidgetActive,
            notificationOwnerProfileId,
          });
          return;
        }

        const snapshot = store.getSnapshot(config, now);

        if (
          Number.isFinite(sinceVersion) &&
          sinceVersion === snapshot.version &&
          !focusRequest &&
          snapshot.dueReminders.length === 0 &&
          (!snapshot.newArrivals || snapshot.newArrivals.length === 0) &&
          !snapshot.dueGoalReminder
        ) {
          sendJson(res, 200, {
            ok: true,
            unchanged: true,
            version: snapshot.version,
            desktopWidgetActive,
            notificationOwnerProfileId,
          });
          return;
        }

        sendJson(res, 200, {
          ok: true,
          unchanged: false,
          ...snapshot,
          desktopWidgetActive,
          notificationOwnerProfileId,
          focusRequest,
          settingsSummary: {
            provider: config.summarizer.provider,
            reminderIntervals: config.reminderIntervals,
          },
        });
        return;
      }

      // Dismiss all active filtered noise emails in one call
      if (req.method === 'POST' && pathname === '/api/emails/dismiss-filtered') {
        const result = store.dismissAllFiltered(config);
        if (result.dismissedCount > 0) {
          broadcastSse('update', { version: result.version, dismissedFiltered: result.dismissedCount });
        }
        sendJson(res, 200, result);
        return;
      }

      // Draft a reply using configured LLM provider
      const draftMatch = pathname.match(/^\/api\/emails\/([^/]+)\/draft-reply$/);
      if (req.method === 'POST' && draftMatch) {
        const emailId = safeDecodeParam(draftMatch[1]);
        const email = store.state.emails[emailId];
        if (!email) {
          sendJson(res, 404, { ok: false, error: 'Email not found' });
          return;
        }
        if (!config.summarizer || config.summarizer.provider === 'local') {
          sendJson(res, 400, {
            ok: false,
            provider: 'local',
            error: 'Configure an AI provider (Ollama, Gemini, or OpenAI) in MailPulse settings to draft replies.',
          });
          return;
        }
        const draftRes = await draftReplyWithLlm(email, config, fetchImpl, { timeoutMs: 15000 });
        if (!draftRes.ok) {
          sendJson(res, 502, { ok: false, provider: draftRes.provider, error: draftRes.error || 'Draft generation failed' });
          return;
        }
        sendJson(res, 200, { ok: true, provider: draftRes.provider, draft: draftRes.draft });
        return;
      }

      // Unified shutdown endpoint (used by desktop widget Quit MailPulse)
      if (req.method === 'POST' && pathname === '/api/shutdown') {
        res.setHeader('Connection', 'close');
        sendJson(res, 200, { ok: true, shuttingDown: true });
        setImmediate(() => {
          close().then(() => {
            if (typeof options.onShutdown === 'function') {
              options.onShutdown();
            } else if (require.main === module) {
              process.exit(0);
            }
          });
        });
        return;
      }

      // Email action endpoint
      const actionMatch = pathname.match(/^\/api\/emails\/([^/]+)\/action$/);
      if (req.method === 'POST' && actionMatch) {
        const emailId = safeDecodeParam(actionMatch[1]);
        const body = await readJsonBody(req);
        if (body.action === 'mute_sender') {
          const targetEmail = store.state.emails[emailId];
          if (!targetEmail) {
            sendJson(res, 404, { ok: false, error: 'Email not found' });
            return;
          }
          const muteKey = (targetEmail.senderEmail || targetEmail.sender || '').trim().toLowerCase();
          if (muteKey) {
            config = addIgnoredSender(config, muteKey);
            saveConfig(config, dataDir);
          }
          const result = store.applyEmailAction(emailId, 'mute_sender', body);
          store.rescoreAllActive(config);
          broadcastSse('update', { version: store.state.version, emailId, muted: muteKey });
          sendJson(res, 200, { ...result, mutedSender: muteKey });
          return;
        }
        const result = store.applyEmailAction(emailId, body.action, body);
        if (!result.ok) {
          sendJson(res, 404, result);
          return;
        }
        broadcastSse('update', { version: result.version, emailId });
        sendJson(res, 200, result);
        return;
      }

      // Acknowledge reminder delivery
      if (req.method === 'POST' && pathname === '/api/reminders/ack') {
        if (req.headers['x-mailpulse-client'] === 'edge' && isDesktopWidgetActive()) {
          sendJson(res, 200, { ok: true, updated: 0, skippedForDesktopWidget: true });
          return;
        }
        const body = await readJsonBody(req);
        const updated = store.markReminded(body.emailIds || []);
        sendJson(res, 200, { ok: true, updated });
        return;
      }

      // Relay focus request to another Edge profile
      if (req.method === 'POST' && pathname === '/api/focus-profile') {
        const body = await readJsonBody(req);
        const result = store.requestProfileFocus(body.profileId, body.emailId || null);
        if (!result.ok) {
          sendJson(res, 400, result);
          return;
        }
        broadcastSse('focus', result.focusRequest);
        sendJson(res, 200, result);
        return;
      }

      // Get settings (API key and webhook URL masked)
      if (req.method === 'GET' && pathname === '/api/settings') {
        sendJson(res, 200, {
          ok: true,
          settings: getPublicSettings(config),
          llmStatus: { ...lastLlmStatus },
          teamsStatus: { ...lastTeamsStatus },
        });
        return;
      }

      // Update settings
      if (req.method === 'PUT' && pathname === '/api/settings') {
        const body = await readJsonBody(req);
        const prevRole = config.userRoleContext;
        const prevAliases = JSON.stringify(config.userAliases || []);
        const prevEmails = JSON.stringify(config.userEmails || []);
        const prevTreatCc = config.treatCcAsFyi !== false;
        const prevFilterNoise = config.filterNoise !== false;
        const prevProvider = config.summarizer?.provider || 'local';
        const prevModel = config.summarizer?.model || '';
        const prevApiKey = config.summarizer?.apiKey || '';
        const prevMinScore = config.summarizer?.minScoreForLlm ?? 30;
        const prevWebhookUrl = config.teams?.webhookUrl || '';
        config = updateSettings(config, body);
        saveConfig(config, dataDir);
        if ((config.teams?.webhookUrl || '') !== prevWebhookUrl) {
          teamsRetryState.clear();
          goalTeamsRetry = { attempts: 0, nextRetryAt: 0, exhausted: false, lastError: null };
        }
        const triageSettingsChanged =
          config.userRoleContext !== prevRole ||
          JSON.stringify(config.userAliases || []) !== prevAliases ||
          JSON.stringify(config.userEmails || []) !== prevEmails ||
          (config.treatCcAsFyi !== false) !== prevTreatCc ||
          (config.filterNoise !== false) !== prevFilterNoise ||
          (config.summarizer?.provider || 'local') !== prevProvider ||
          (config.summarizer?.model || '') !== prevModel ||
          (config.summarizer?.apiKey || '') !== prevApiKey ||
          (config.summarizer?.minScoreForLlm ?? 30) !== prevMinScore;
        store.rescoreAllActive(config, Date.now(), {
          onNeedsLlm: triageSettingsChanged ? scheduleLlmEnrichment : null,
          forceLlmRetriage: triageSettingsChanged,
        });
        broadcastSse('update', { version: store.state.version, settingsUpdated: true });
        sendJson(res, 200, {
          ok: true,
          settings: getPublicSettings(config),
          version: store.state.version,
        });
        return;
      }

      // Lightweight LLM connectivity test (merges unsaved summarizer preview fields)
      if (req.method === 'POST' && pathname === '/api/llm/test') {
        const body = await readJsonBody(req);
        const previewSummarizer = body && typeof body.summarizer === 'object' && body.summarizer
          ? body.summarizer
          : (body && typeof body.provider === 'string' ? body : null);
        const previewConfig = previewSummarizer
          ? updateSettings(config, { summarizer: previewSummarizer })
          : config;
        const result = await testLlmConnection(previewConfig, fetchImpl, { timeoutMs: 12000 });
        sendJson(res, 200, result);
        return;
      }

      // Test configured LLM summarizer with sample email
      if (req.method === 'POST' && pathname === '/api/test-llm') {
        const body = await readJsonBody(req);
        const previewConfig = body && Object.keys(body).length > 0
          ? updateSettings(config, body)
          : config;
        const sampleEmail = {
          sender: 'Sarah Chen',
          senderEmail: 'sarah@example.com',
          subject: 'Approval needed: Q1 rollout window by EOD',
          preview: 'Hi, could you please approve the production rollout window before 5 PM today? We are blocked waiting on your sign off.',
          timeText: '4:15 PM',
          receivedDisplay: 'Today, 4:15 PM',
          unread: true,
          flagged: true,
          highImportance: true,
        };
        const localResult = analyzeEmailLocal(sampleEmail, previewConfig);
        const result = await summarizeWithLlm(sampleEmail, localResult, previewConfig, fetchImpl, { force: true, timeoutMs: 12000 });
        sendJson(res, 200, {
          ok: !result.llmError,
          provider: previewConfig.summarizer.provider,
          result,
          error: result.llmError || null,
        });
        return;
      }

      // Daily Goals endpoints
      if (req.method === 'GET' && pathname === '/api/goals') {
        const snapshot = store.getSnapshot(config);
        sendJson(res, 200, {
          ok: true,
          date: snapshot.goalScorecard.date,
          goals: snapshot.goals,
          scorecard: snapshot.goalScorecard,
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/goals') {
        const body = await readJsonBody(req);
        const result = store.addGoal(body);
        if (!result.ok) {
          sendJson(res, 400, result);
          return;
        }
        broadcastSse('update', { version: result.version, goalAdded: result.goal.id });
        const snapshot = store.getSnapshot(config);
        sendJson(res, 200, { ...result, goals: snapshot.goals, scorecard: snapshot.goalScorecard });
        return;
      }

      const goalActionMatch = pathname.match(/^\/api\/goals\/([^/]+)\/action$/);
      if (req.method === 'POST' && goalActionMatch) {
        const goalId = safeDecodeParam(goalActionMatch[1]);
        const body = await readJsonBody(req);
        const result = store.applyGoalAction(goalId, body.action);
        if (!result.ok) {
          sendJson(res, 404, result);
          return;
        }
        broadcastSse('update', { version: result.version, goalId });
        const snapshot = store.getSnapshot(config);
        sendJson(res, 200, { ...result, goals: snapshot.goals, scorecard: snapshot.goalScorecard });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/goals/carry-over') {
        const result = store.carryOverYesterdayGoals();
        if (result.carriedCount > 0) {
          broadcastSse('update', { version: result.version, carriedOver: result.carriedCount });
        }
        const snapshot = store.getSnapshot(config);
        sendJson(res, 200, { ...result, goals: snapshot.goals, scorecard: snapshot.goalScorecard });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/goals/ack') {
        if (req.headers['x-mailpulse-client'] === 'edge' && isDesktopWidgetActive()) {
          sendJson(res, 200, { ok: true, skippedForDesktopWidget: true });
          return;
        }
        const body = await readJsonBody(req);
        store.markGoalReminded(body.kind === 'eod' ? 'eod' : 'checkin', 'ui');
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/goals/send-recap') {
        const snapshot = store.getSnapshot(config);
        const resTeams = await sendTeamsGoalRecap(snapshot.goalScorecard, snapshot.goals, snapshot.emails, config, fetchImpl, {
          kind: 'eod',
          timeoutMs: 10000,
        });
        if (resTeams.ok) {
          lastTeamsStatus.ok = true;
          lastTeamsStatus.lastSentAt = Date.now();
          lastTeamsStatus.lastError = null;
        } else {
          lastTeamsStatus.ok = false;
          lastTeamsStatus.lastError = resTeams.error || `HTTP ${resTeams.status}`;
        }
        sendJson(res, 200, { ok: resTeams.ok, status: resTeams.status, error: resTeams.error || null, scorecard: snapshot.goalScorecard });
        return;
      }

      // Test configured Microsoft Teams Workflow Webhook
      if (req.method === 'POST' && (pathname === '/api/test-teams' || pathname === '/api/teams/test')) {
        const body = await readJsonBody(req);
        const previewConfig = body && Object.keys(body).length > 0
          ? updateSettings(config, body)
          : config;
        const sampleEmail = {
          profileName: 'MailPulse Test',
          sender: 'Sarah Chen',
          senderEmail: 'sarah@example.com',
          subject: 'Test alert: Project review needed',
          summary: 'Your Microsoft Teams Workflow Webhook is connected! MailPulse will send important work email alerts here.',
          actionTag: 'Test OK',
          timeText: '2:45 PM',
          receivedDisplay: 'Today, 2:45 PM',
          urgencyReason: 'High importance · Project review requested before EOD',
          priority: 'high',
          needsReply: true,
          summarySource: previewConfig.summarizer?.provider || 'local',
        };
        const result = await sendTeamsNotification(sampleEmail, previewConfig, fetchImpl, { timeoutMs: 10000 });
        lastTeamsStatus.ok = result.ok;
        lastTeamsStatus.lastError = result.ok ? null : (result.error || null);
        if (result.ok) lastTeamsStatus.lastSentAt = Date.now();
        sendJson(res, 200, {
          ok: result.ok,
          status: result.status,
          error: result.error || null,
        });
        return;
      }

      sendJson(res, 404, { ok: false, error: `Route not found: ${req.method} ${pathname}` });
    } catch (err) {
      const status = err && Number.isInteger(err.statusCode) ? err.statusCode : 500;
      sendJson(res, status, { ok: false, error: err?.message || 'Internal server error' });
    }
  });

  // SSE keepalive comments every 25s
  const keepaliveTimer = setInterval(() => {
    for (const res of sseClients) {
      try {
        res.write(': keepalive\n\n');
      } catch {
        sseClients.delete(res);
      }
    }
  }, 25000);
  if (typeof keepaliveTimer.unref === 'function') {
    keepaliveTimer.unref();
  }

  // Periodic check for Teams repeat reminders & daily goal check-ins (every 60s)
  const teamsTimer = setInterval(() => {
    dispatchTeamsNotifications();
    dispatchTeamsGoalReminder();
  }, 60000);
  if (typeof teamsTimer.unref === 'function') {
    teamsTimer.unref();
  }

  // Periodic maintenance for snooze expiries and local midnight rollover (every 60s)
  let lastMaintenanceDateKey = getLocalDateKey(Date.now());
  const maintenanceTimer = setInterval(() => {
    const now = Date.now();
    const expiredCount = store.clearExpiredSnoozes(now);
    const currentDateKey = getLocalDateKey(now);
    let dateRolledOver = false;
    if (currentDateKey !== lastMaintenanceDateKey) {
      lastMaintenanceDateKey = currentDateKey;
      dateRolledOver = true;
      store.bumpVersion();
    }
    if (expiredCount > 0 || dateRolledOver) {
      broadcastSse('update', {
        version: store.state.version,
        snoozesExpired: expiredCount,
        dateRolledOver,
      });
    }
  }, 60000);
  if (typeof maintenanceTimer.unref === 'function') {
    maintenanceTimer.unref();
  }

  function start() {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.port, config.host, () => {
        server.removeListener('error', reject);
        const addr = server.address();
        resolve({
          host: addr.address,
          port: addr.port,
          token: config.token,
          dataDir,
        });
      });
    });
  }

  function close() {
    isClosed = true;
    llmQueue.length = 0;
    clearInterval(keepaliveTimer);
    clearInterval(teamsTimer);
    clearInterval(maintenanceTimer);
    for (const res of sseClients) {
      try {
        res.end();
      } catch {
        // ignore
      }
    }
    sseClients.clear();
    desktopSseClients.clear();
    store.flush();
    return new Promise((resolve) => {
      server.close(() => resolve());
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
    });
  }

  return {
    server,
    store,
    getConfig: () => config,
    isDesktopWidgetActive,
    getTeamsRetryState: () => Object.fromEntries(teamsRetryState.entries()),
    start,
    close,
  };
}

if (require.main === module) {
  const bridge = createBridgeServer();
  bridge.start()
    .then(({ host, port, token, dataDir }) => {
      console.log('');
      console.log('==========================================================');
      console.log('  MailPulse Local Bridge is running');
      console.log('==========================================================');
      console.log(`  URL           : http://${host}:${port}`);
      console.log(`  Pairing Token : ${token}`);
      console.log(`  Data Folder   : ${dataDir}`);
      console.log(`  Summarizer    : ${bridge.getConfig().summarizer.provider}`);
      console.log('----------------------------------------------------------');
      console.log('  Paste the Pairing Token into the MailPulse Edge popup');
      console.log('  in each browser profile. Keep this window running.');
      console.log('  Press Ctrl+C to stop.');
      console.log('==========================================================');
      console.log('');
    })
    .catch((err) => {
      console.error('[MailPulse] Failed to start bridge server:', err.message);
      process.exit(1);
    });

  const shutdown = () => {
    console.log('\n[MailPulse] Shutting down and saving state...');
    bridge.close().then(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = {
  createBridgeServer,
  isAllowedOrigin,
  BRIDGE_VERSION,
};
