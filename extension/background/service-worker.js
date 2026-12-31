/* global importScripts, MailPulseConstants */
'use strict';

importScripts('../shared/constants.js');

const C = MailPulseConstants;
const ALARM_NAME = 'mailpulse-poll';
const POLL_THROTTLE_MS = 4000;
const NOTIFY_COOLDOWN_MS = 10 * 60 * 1000; // avoid double-notifying same email inside 10 min
const TARGET_TTL_MS = 24 * 60 * 60 * 1000; // keep notification click targets for 24h
const MAX_NOTIFICATION_TARGETS = 200;
const RECENT_TTL_MS = NOTIFY_COOLDOWN_MS;
const MAX_RECENT_NOTIFICATIONS = 300;
const sessionStore = typeof chrome !== 'undefined' && chrome.storage && chrome.storage.session
  ? chrome.storage.session
  : null;

let lastPollAt = 0;
let pollInFlight = null;
const notificationTargets = new Map(); // notificationId -> { profileId, emailId, convId, createdAt }
const recentNotifications = new Map(); // emailId -> timestamp

function pruneTimestampedMap(obj, ttlMs, maxEntries, getTs, now = Date.now()) {
  const entries = Object.entries(obj && typeof obj === 'object' ? obj : {})
    .filter(([, val]) => {
      const ts = Number(getTs(val));
      return Number.isFinite(ts) && ts > 0 && (now - ts) <= ttlMs;
    })
    .sort((a, b) => Number(getTs(b[1])) - Number(getTs(a[1])))
    .slice(0, maxEntries);
  return Object.fromEntries(entries);
}

async function loadNotificationSessionState(now = Date.now()) {
  let storedTargets = {};
  let storedRecent = {};
  if (sessionStore) {
    try {
      const data = await sessionStore.get([
        C.STORAGE_KEYS.NOTIFICATION_TARGETS,
        C.STORAGE_KEYS.RECENT_NOTIFICATIONS,
      ]);
      if (data?.[C.STORAGE_KEYS.NOTIFICATION_TARGETS] && typeof data[C.STORAGE_KEYS.NOTIFICATION_TARGETS] === 'object') {
        storedTargets = data[C.STORAGE_KEYS.NOTIFICATION_TARGETS];
      }
      if (data?.[C.STORAGE_KEYS.RECENT_NOTIFICATIONS] && typeof data[C.STORAGE_KEYS.RECENT_NOTIFICATIONS] === 'object') {
        storedRecent = data[C.STORAGE_KEYS.RECENT_NOTIFICATIONS];
      }
    } catch {
      // Fallback to in-memory maps
    }
  }
  const mergedTargets = { ...storedTargets };
  for (const [k, v] of notificationTargets.entries()) {
    if (!mergedTargets[k] || (v?.createdAt || 0) >= (mergedTargets[k]?.createdAt || 0)) {
      mergedTargets[k] = v;
    }
  }
  const mergedRecent = { ...storedRecent };
  for (const [k, v] of recentNotifications.entries()) {
    if (!mergedRecent[k] || Number(v) >= Number(mergedRecent[k])) {
      mergedRecent[k] = Number(v);
    }
  }
  const targets = pruneTimestampedMap(mergedTargets, TARGET_TTL_MS, MAX_NOTIFICATION_TARGETS, (v) => v?.createdAt || 0, now);
  const recent = pruneTimestampedMap(mergedRecent, RECENT_TTL_MS, MAX_RECENT_NOTIFICATIONS, (v) => v, now);
  return { targets, recent };
}

async function saveNotificationSessionState(targets, recent, now = Date.now()) {
  const prunedTargets = pruneTimestampedMap(targets, TARGET_TTL_MS, MAX_NOTIFICATION_TARGETS, (v) => v?.createdAt || 0, now);
  const prunedRecent = pruneTimestampedMap(recent, RECENT_TTL_MS, MAX_RECENT_NOTIFICATIONS, (v) => v, now);

  notificationTargets.clear();
  for (const [k, v] of Object.entries(prunedTargets)) {
    notificationTargets.set(k, v);
  }
  recentNotifications.clear();
  for (const [k, v] of Object.entries(prunedRecent)) {
    recentNotifications.set(k, v);
  }

  if (sessionStore) {
    try {
      await sessionStore.set({
        [C.STORAGE_KEYS.NOTIFICATION_TARGETS]: prunedTargets,
        [C.STORAGE_KEYS.RECENT_NOTIFICATIONS]: prunedRecent,
      });
    } catch {
      // Best-effort persistence
    }
  }
}

async function recordNotificationTarget(nid, target) {
  const now = Date.now();
  const entry = {
    profileId: target?.profileId || null,
    emailId: target?.emailId || null,
    convId: target?.convId || null,
    createdAt: now,
  };
  notificationTargets.set(nid, entry);
  const { targets, recent } = await loadNotificationSessionState(now);
  targets[nid] = entry;
  await saveNotificationSessionState(targets, recent, now);
}

async function consumeNotificationTarget(nid) {
  const now = Date.now();
  const { targets, recent } = await loadNotificationSessionState(now);
  const found = targets[nid] || notificationTargets.get(nid) || null;
  delete targets[nid];
  notificationTargets.delete(nid);
  await saveNotificationSessionState(targets, recent, now);
  return found;
}

function randomColor() {
  const idx = Math.floor(Math.random() * C.PROFILE_COLORS.length);
  return C.PROFILE_COLORS[idx].hex;
}

function defaultLocalConfig() {
  return {
    profileId: crypto.randomUUID(),
    profileName: '',
    profileColor: randomColor(),
    accountEmailOverride: '',
    accountNameOverride: '',
    bridgeUrl: C.DEFAULT_BRIDGE_URL,
    bridgeToken: '',
    desktopNotifications: true,
    notifyWhenWidgetActive: false,
  };
}

function normalizeBridgeUrl(url) {
  const raw = String(url || '').trim().replace(/\/+$/, '');
  if (!raw) return C.DEFAULT_BRIDGE_URL;
  if (/^https?:\/\//i.test(raw)) return raw;
  return `http://${raw}`;
}

async function getLocalConfig() {
  const data = await chrome.storage.local.get(C.STORAGE_KEYS.LOCAL_CONFIG);
  const existing = data[C.STORAGE_KEYS.LOCAL_CONFIG];
  if (existing && existing.profileId) {
    return {
      ...defaultLocalConfig(),
      ...existing,
      bridgeUrl: normalizeBridgeUrl(existing.bridgeUrl),
    };
  }
  const fresh = defaultLocalConfig();
  await chrome.storage.local.set({ [C.STORAGE_KEYS.LOCAL_CONFIG]: fresh });
  return fresh;
}

async function saveLocalConfig(patch) {
  const current = await getLocalConfig();
  const next = {
    ...current,
    ...patch,
    profileId: current.profileId, // keep profile identity stable
    bridgeUrl: normalizeBridgeUrl(patch.bridgeUrl !== undefined ? patch.bridgeUrl : current.bridgeUrl),
    bridgeToken: typeof patch.bridgeToken === 'string' ? patch.bridgeToken.trim() : current.bridgeToken,
    profileName: typeof patch.profileName === 'string' ? patch.profileName.trim().slice(0, 40) : current.profileName,
    accountEmailOverride: typeof patch.accountEmailOverride === 'string'
      ? patch.accountEmailOverride.trim().toLowerCase().slice(0, 120)
      : (current.accountEmailOverride || ''),
    accountNameOverride: typeof patch.accountNameOverride === 'string'
      ? patch.accountNameOverride.trim().slice(0, 80)
      : (current.accountNameOverride || ''),
    profileColor: /^#[0-9a-f]{6}$/i.test(patch.profileColor || '') ? patch.profileColor : current.profileColor,
    notifyWhenWidgetActive: typeof patch.notifyWhenWidgetActive === 'boolean'
      ? patch.notifyWhenWidgetActive
      : Boolean(current.notifyWhenWidgetActive),
  };
  await chrome.storage.local.set({ [C.STORAGE_KEYS.LOCAL_CONFIG]: next });
  return next;
}

async function bridgeFetch(localConfig, route, options = {}) {
  const baseUrl = normalizeBridgeUrl(localConfig.bridgeUrl);
  const headers = {
    'X-MailPulse-Client': 'edge',
    ...(options.headers || {}),
  };
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  if (options.auth !== false && localConfig.bridgeToken) {
    headers['X-MailPulse-Token'] = localConfig.bridgeToken;
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), options.timeoutMs || 8000);
  try {
    const resp = await fetch(`${baseUrl}${route}`, {
      method: options.method || 'GET',
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: controller.signal,
    });
    const text = await resp.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { raw: text };
    }
    return { ok: resp.ok, status: resp.status, data };
  } finally {
    clearTimeout(timeoutId);
  }
}

async function setConnectionStatus(status, message = '') {
  await chrome.storage.local.set({
    [C.STORAGE_KEYS.CONNECTION]: {
      status, // 'connected' | 'unconfigured' | 'unauthorized' | 'offline'
      message,
      updatedAt: Date.now(),
    },
  });
}

function updateBadge(snapshot, connectionStatus) {
  if (connectionStatus === 'unauthorized' || connectionStatus === 'offline') {
    chrome.action.setBadgeText({ text: '!' });
    chrome.action.setBadgeBackgroundColor({ color: '#64748b' });
    return;
  }
  const counts = snapshot?.counts || {};
  const needsReply = Number(counts.needsReply || 0);
  const unread = Number(counts.unread || 0);
  const count = needsReply > 0 ? needsReply : unread;
  if (count <= 0) {
    chrome.action.setBadgeText({ text: '' });
    return;
  }
  const text = count > 99 ? '99+' : String(count);
  chrome.action.setBadgeText({ text });
  let color = '#6366f1';
  if (counts.critical > 0) color = '#ef4444';
  else if (needsReply > 0) color = '#f59e0b';
  chrome.action.setBadgeBackgroundColor({ color });
}

function deriveProfileName(accountEmail, host) {
  if (accountEmail && accountEmail.includes('@')) {
    const domain = accountEmail.split('@')[1].toLowerCase();
    if (domain.includes('outlook.') || domain.includes('hotmail.') || domain.includes('live.')) {
      return 'Personal Outlook';
    }
    const label = domain.split('.')[0];
    return label.charAt(0).toUpperCase() + label.slice(1);
  }
  if (host && host.includes('live.com')) return 'Personal Outlook';
  if (host && host.includes('office')) return 'Work Outlook';
  return 'Outlook Profile';
}

function isLikelyOutlookTab(tab) {
  const urlStr = String(tab?.url || '').toLowerCase();
  if (!urlStr) return false;
  try {
    const u = new URL(urlStr);
    const host = u.hostname.toLowerCase();
    if (host.endsWith('.mcas.ms')) {
      return host.includes('outlook') || String(tab?.title || '').toLowerCase().includes('outlook');
    }
    return host.includes('outlook');
  } catch {
    return urlStr.includes('outlook');
  }
}

async function findOutlookTabs() {
  try {
    const tabs = await chrome.tabs.query({ url: C.OUTLOOK_URL_PATTERNS });
    return tabs.filter(isLikelyOutlookTab);
  } catch {
    return [];
  }
}

async function focusLocalOutlookTab(convId = null) {
  const tabs = await findOutlookTabs();
  if (tabs.length === 0) {
    return { ok: false, error: 'No Outlook Web tab open in this Edge profile' };
  }
  const target = tabs[0];
  try {
    await chrome.windows.update(target.windowId, { focused: true });
    await chrome.tabs.update(target.id, { active: true });
    if (convId) {
      try {
        await chrome.tabs.sendMessage(target.id, { type: C.MSG.FOCUS_EMAIL, convId });
      } catch {
        // Tab may still be waking up; focusing it is enough
      }
    }
    return { ok: true, tabId: target.id };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

async function handleIncomingFocusRequest(focusRequest, localConfig) {
  if (!focusRequest) return;
  const tabs = await findOutlookTabs();
  if (tabs.length > 0) {
    const target = tabs[0];
    try {
      await chrome.windows.update(target.windowId, { focused: true, drawAttention: true });
      await chrome.tabs.update(target.id, { active: true });
      if (focusRequest.convId) {
        try {
          await chrome.tabs.sendMessage(target.id, { type: C.MSG.FOCUS_EMAIL, convId: focusRequest.convId });
        } catch {
          // Ignore if content script is busy
        }
      }
    } catch {
      // Fallback notification below
    }
  }
  if (localConfig.desktopNotifications) {
    const nid = `mailpulse-focus-${Date.now()}`;
    await recordNotificationTarget(nid, {
      profileId: localConfig.profileId,
      emailId: focusRequest.emailId || null,
      convId: focusRequest.convId || null,
    });
    chrome.notifications.create(nid, {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon128.png'),
      title: `MailPulse · ${localConfig.profileName || 'Outlook'}`,
      message: focusRequest.subject ? `Open email: ${focusRequest.subject}` : 'Requested email is in this Edge profile.',
      priority: 2,
    });
  }
}

async function maybeFireDesktopNotifications(dueReminders, localConfig, options = {}) {
  const shouldAck = options.shouldAck !== false;
  if (!localConfig.desktopNotifications || !Array.isArray(dueReminders) || dueReminders.length === 0) {
    return;
  }
  const now = Date.now();
  const { targets, recent } = await loadNotificationSessionState(now);
  const ackIds = [];
  let createdCount = 0;
  let sessionDirty = false;

  for (const email of dueReminders) {
    const isNewArrival = Boolean(email.isNewArrival);
    if (!isNewArrival && email.priority !== 'critical' && email.priority !== 'high' && !email.boosted) {
      continue;
    }
    const lastLocal = Number(recent[email.id] || 0);
    if (now - lastLocal < NOTIFY_COOLDOWN_MS && !email.isFirstReminder && !isNewArrival) {
      continue;
    }
    if (createdCount >= 2) {
      // Batch notifications so user isn't flooded; still ack others for this cycle
      ackIds.push(email.id);
      continue;
    }
    const nid = `mailpulse-rem-${Date.now()}-${createdCount}`;
    targets[nid] = {
      profileId: email.profileId,
      emailId: email.id,
      convId: email.convId,
      createdAt: now,
    };
    recent[email.id] = now;
    sessionDirty = true;
    ackIds.push(email.id);
    createdCount += 1;

    const isActionable = Boolean(email.needsReply || email.flagged || email.boosted);
    const prefix = email.priority === 'critical'
      ? (isActionable ? 'URGENT' : 'URGENT · FYI')
      : email.priority === 'high'
        ? (isActionable ? 'Important' : 'FYI')
        : isNewArrival
          ? 'New Email'
          : 'Reminder';
    const receivedPart = String(email.receivedDisplay || email.timeText || '').trim();
    const whyPart = String(
      email.urgencyReason ||
      (Array.isArray(email.reasons) ? email.reasons[0] : '') ||
      ''
    ).trim();
    const msgLines = [email.subject || '(No subject)'];
    if (receivedPart) msgLines.push(`Received: ${receivedPart}`);
    if (whyPart) msgLines.push(`Why: ${whyPart}`);
    if (email.summary) msgLines.push(email.summary);
    chrome.notifications.create(nid, {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon128.png'),
      title: `[${prefix}] ${email.profileName || 'Outlook'} · ${email.sender}`,
      message: msgLines.join('\n').trim().slice(0, 240),
      priority: email.priority === 'critical' ? 2 : 1,
    });
  }

  if (sessionDirty) {
    await saveNotificationSessionState(targets, recent, now);
  }

  if (shouldAck && ackIds.length > 0) {
    try {
      await bridgeFetch(localConfig, '/api/reminders/ack', {
        method: 'POST',
        body: { emailIds: ackIds },
      });
    } catch {
      // Best-effort ack
    }
  }
}

function sanitizeCachedNewArrivals(cachedState) {
  if (!cachedState || typeof cachedState !== 'object') return null;
  let dirty = false;
  const next = { ...cachedState };

  if (Array.isArray(next.newArrivals) && next.newArrivals.length > 0) {
    next.newArrivals = [];
    dirty = true;
  }
  if (Array.isArray(next.dueReminders) && next.dueReminders.length > 0) {
    next.dueReminders = [];
    dirty = true;
  }
  if (next.dueGoalReminder) {
    next.dueGoalReminder = null;
    dirty = true;
  }
  for (const key of ['emails', 'allUnread', 'snoozed', 'filtered']) {
    if (!Array.isArray(next[key])) continue;
    let listChanged = false;
    const updatedList = next[key].map((e) => {
      if (e && e.isNewArrival) {
        listChanged = true;
        return { ...e, isNewArrival: false };
      }
      return e;
    });
    if (listChanged) {
      next[key] = updatedList;
      dirty = true;
    }
  }
  return dirty ? next : null;
}

async function pollBridgeState(options = {}) {
  const force = Boolean(options.force);
  const now = Date.now();
  if (!force && pollInFlight) return pollInFlight;
  if (!force && now - lastPollAt < POLL_THROTTLE_MS) {
    const cached = await chrome.storage.local.get([C.STORAGE_KEYS.STATE, C.STORAGE_KEYS.CONNECTION]);
    return {
      ok: true,
      cached: true,
      state: cached[C.STORAGE_KEYS.STATE] || null,
      connection: cached[C.STORAGE_KEYS.CONNECTION] || null,
    };
  }

  lastPollAt = now;
  const run = (async () => {
    const localConfig = await getLocalConfig();
    if (!localConfig.bridgeToken) {
      await setConnectionStatus('unconfigured', 'Paste the Pairing Token from the bridge window into the MailPulse popup.');
      updateBadge(null, 'unconfigured');
      return { ok: false, reason: 'unconfigured' };
    }

    const stored = await chrome.storage.local.get([C.STORAGE_KEYS.LAST_SYNC_VERSION, C.STORAGE_KEYS.STATE]);
    const sinceVersion = force ? -1 : Number(stored[C.STORAGE_KEYS.LAST_SYNC_VERSION] ?? -1);

    try {
      const qs = new URLSearchParams({
        sinceVersion: String(sinceVersion),
        profileId: localConfig.profileId,
      });
      const res = await bridgeFetch(localConfig, `/api/state?${qs.toString()}`);

      if (res.status === 401) {
        await setConnectionStatus('unauthorized', 'Pairing Token rejected. Copy the token from start-bridge.bat and save again.');
        updateBadge(null, 'unauthorized');
        return { ok: false, reason: 'unauthorized' };
      }
      if (!res.ok) {
        await setConnectionStatus('offline', `Bridge returned HTTP ${res.status}`);
        updateBadge(null, 'offline');
        return { ok: false, reason: 'http_error', status: res.status };
      }

      await setConnectionStatus('connected', 'Connected to local MailPulse bridge');

      if (res.data.unchanged) {
        const sanitized = sanitizeCachedNewArrivals(stored[C.STORAGE_KEYS.STATE]);
        if (sanitized) {
          await chrome.storage.local.set({ [C.STORAGE_KEYS.STATE]: sanitized });
        }
        updateBadge(sanitized || stored[C.STORAGE_KEYS.STATE], 'connected');
        return { ok: true, unchanged: true, version: res.data.version };
      }

      await chrome.storage.local.set({
        [C.STORAGE_KEYS.STATE]: res.data,
        [C.STORAGE_KEYS.LAST_SYNC_VERSION]: res.data.version,
      });
      updateBadge(res.data, 'connected');

      if (res.data.focusRequest) {
        await handleIncomingFocusRequest(res.data.focusRequest, localConfig);
      }

      const widgetActive = Boolean(res.data.desktopWidgetActive);
      const isElectedProfile = !res.data.notificationOwnerProfileId ||
        res.data.notificationOwnerProfileId === localConfig.profileId;
      const shouldFireEdgeNotifs =
        options.allowNotifications !== false &&
        localConfig.desktopNotifications &&
        isElectedProfile &&
        (!widgetActive || Boolean(localConfig.notifyWhenWidgetActive));
      const shouldAckFromEdge = !widgetActive && isElectedProfile;

      if (shouldFireEdgeNotifs && Array.isArray(res.data.dueReminders)) {
        await maybeFireDesktopNotifications(res.data.dueReminders, localConfig, { shouldAck: shouldAckFromEdge });
      }
      if (shouldFireEdgeNotifs && res.data.dueGoalReminder) {
        const gr = res.data.dueGoalReminder;
        const sc = gr.scorecard || {};
        const nid = `mailpulse-goal-${gr.kind}-${gr.date}-${Date.now()}`;
        chrome.notifications.create(nid, {
          type: 'basic',
          iconUrl: chrome.runtime.getURL('icons/icon128.png'),
          title: gr.title || 'MailPulse · Daily Goals',
          message: `Goals: ${sc.goalsDone || 0}/${sc.goalsTotal || 0} achieved · Replies: ${sc.repliedToday || 0} done, ${sc.pendingReplies || 0} pending`,
          priority: 1,
        });
        if (shouldAckFromEdge) {
          try {
            await bridgeFetch(localConfig, '/api/goals/ack', { method: 'POST', body: { kind: gr.kind } });
          } catch {
            // Best-effort ack
          }
        }
      }

      return { ok: true, unchanged: false, state: res.data };
    } catch (err) {
      await setConnectionStatus('offline', 'Local bridge is not running. Start start-bridge.bat.');
      updateBadge(null, 'offline');
      return { ok: false, reason: 'offline', error: err?.message || String(err) };
    }
  })();

  pollInFlight = run;
  try {
    return await run;
  } finally {
    pollInFlight = null;
  }
}

async function handleOutlookBatch(payload) {
  const localConfig = await getLocalConfig();

  // Persist Outlook tab health locally for popup display
  const effectiveEmail = localConfig.accountEmailOverride || payload.accountEmail || '';
  const effectiveName = localConfig.accountNameOverride || payload.accountName || '';
  const nextName = localConfig.profileName || deriveProfileName(effectiveEmail, payload.host);
  if (!localConfig.profileName && nextName) {
    localConfig.profileName = nextName;
    await saveLocalConfig({ profileName: nextName });
  }

  await chrome.storage.local.set({
    [C.STORAGE_KEYS.OUTLOOK_STATUS]: {
      host: payload.host || '',
      folder: payload.folder || 'Inbox',
      watchingInbox: payload.watchingInbox !== false,
      accountEmail: effectiveEmail,
      accountName: effectiveName,
      messageCount: Array.isArray(payload.messages) ? payload.messages.length : 0,
      lastScanAt: Date.now(),
    },
  });

  if (!localConfig.bridgeToken) {
    await setConnectionStatus('unconfigured', 'Outlook detected! Now paste your Pairing Token to start syncing.');
    return { ok: false, reason: 'unconfigured' };
  }

  try {
    const res = await bridgeFetch(localConfig, '/api/sync', {
      method: 'POST',
      body: {
        profile: {
          profileId: localConfig.profileId,
          name: localConfig.profileName || nextName,
          color: localConfig.profileColor,
          accountEmail: effectiveEmail,
          accountName: effectiveName,
          host: payload.host || '',
          localeDateOrder: payload.localeDateOrder || '',
        },
        folder: payload.folder || '',
        watchingInbox: payload.watchingInbox !== false,
        messages: payload.messages || [],
        readingPane: payload.readingPane || null,
      },
    });

    if (res.status === 401) {
      await setConnectionStatus('unauthorized', 'Pairing Token rejected by local bridge.');
      updateBadge(null, 'unauthorized');
      return { ok: false, reason: 'unauthorized' };
    }
    if (!res.ok) {
      await setConnectionStatus('offline', `Bridge sync error (HTTP ${res.status})`);
      return { ok: false, reason: 'sync_error' };
    }

    await setConnectionStatus('connected', 'Syncing with local MailPulse bridge');

    if (res.data.focusRequest) {
      await handleIncomingFocusRequest(res.data.focusRequest, localConfig);
    }

    if (res.data.changed) {
      await pollBridgeState({ force: true, allowNotifications: true });
    }

    return { ok: true, version: res.data.version, focusEmail: res.data.focusRequest?.convId || null };
  } catch (err) {
    await setConnectionStatus('offline', 'Local bridge is not running. Start start-bridge.bat.');
    updateBadge(null, 'offline');
    return { ok: false, reason: 'offline', error: err?.message || String(err) };
  }
}

async function ensureWatcherInjectedAndScan(tabId) {
  try {
    await chrome.tabs.sendMessage(tabId, { type: C.MSG.TRIGGER_SCAN });
    return { ok: true, injected: false };
  } catch {
    // Tab was likely already open before extension install/reload — inject watcher now
    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        files: [
          'shared/constants.js',
          'content/outlook-parser.js',
          'content/outlook-watcher.js',
        ],
      });
      await new Promise((resolve) => setTimeout(resolve, 400));
      try {
        await chrome.tabs.sendMessage(tabId, { type: C.MSG.TRIGGER_SCAN });
      } catch {
        // Script will run its own 800ms initial scan
      }
      return { ok: true, injected: true };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  }
}

async function triggerOutlookTabsScan() {
  const tabs = await findOutlookTabs();
  const results = [];
  for (const tab of tabs) {
    results.push(await ensureWatcherInjectedAndScan(tab.id));
  }
  return results;
}

async function ensureAlarm() {
  const existing = await chrome.alarms.get(ALARM_NAME);
  if (!existing) {
    chrome.alarms.create(ALARM_NAME, { periodInMinutes: 0.5 });
  }
}

chrome.runtime.onInstalled.addListener(() => {
  ensureAlarm();
  getLocalConfig().then(async () => {
    await triggerOutlookTabsScan();
    await pollBridgeState({ force: true, allowNotifications: false });
  });
});

chrome.runtime.onStartup.addListener(() => {
  ensureAlarm();
  triggerOutlookTabsScan();
  pollBridgeState({ force: true, allowNotifications: false });
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== ALARM_NAME) return;
  triggerOutlookTabsScan();
  pollBridgeState({ force: false, allowNotifications: true });
});

chrome.notifications.onClicked.addListener(async (notificationId) => {
  const target = await consumeNotificationTarget(notificationId);
  chrome.notifications.clear(notificationId);

  const localConfig = await getLocalConfig();
  if (!target || target.profileId === localConfig.profileId) {
    await focusLocalOutlookTab(target?.convId || null);
    return;
  }
  try {
    await bridgeFetch(localConfig, '/api/focus-profile', {
      method: 'POST',
      body: { profileId: target.profileId, emailId: target.emailId || null },
    });
  } catch {
    // Ignore if bridge offline
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || !message.type) return false;

  const handle = async () => {
    switch (message.type) {
      case C.MSG.OUTLOOK_BATCH:
        return handleOutlookBatch(message.payload || {});

      case C.MSG.WIDGET_POLL:
        return pollBridgeState({ force: Boolean(message.force), allowNotifications: true });

      case C.MSG.EMAIL_ACTION: {
        const localConfig = await getLocalConfig();
        if (!localConfig.bridgeToken) return { ok: false, error: 'Bridge token not configured' };
        const encodedId = encodeURIComponent(message.emailId || '');
        const res = await bridgeFetch(localConfig, `/api/emails/${encodedId}/action`, {
          method: 'POST',
          body: {
            action: message.action,
            minutes: message.minutes,
            until: message.until,
          },
        });
        if (res.ok) {
          await pollBridgeState({ force: true, allowNotifications: false });
        }
        return { ok: res.ok, data: res.data, status: res.status };
      }

      case C.MSG.FOCUS_EMAIL_OR_PROFILE: {
        const localConfig = await getLocalConfig();
        const email = message.email || {};
        if (!email.profileId || email.profileId === localConfig.profileId) {
          return focusLocalOutlookTab(email.convId || null);
        }
        const res = await bridgeFetch(localConfig, '/api/focus-profile', {
          method: 'POST',
          body: { profileId: email.profileId, emailId: email.id || null },
        });
        return { ok: res.ok, relayed: true, targetProfile: email.profileName || email.profileId, data: res.data };
      }

      case C.MSG.GET_LOCAL_CONFIG: {
        const localConfig = await getLocalConfig();
        const stored = await chrome.storage.local.get([
          C.STORAGE_KEYS.CONNECTION,
          C.STORAGE_KEYS.OUTLOOK_STATUS,
          C.STORAGE_KEYS.STATE,
        ]);
        const tabs = await findOutlookTabs();
        return {
          ok: true,
          localConfig,
          connection: stored[C.STORAGE_KEYS.CONNECTION] || { status: 'unconfigured', message: '' },
          outlookStatus: stored[C.STORAGE_KEYS.OUTLOOK_STATUS] || null,
          outlookTabCount: tabs.length,
          stateCounts: stored[C.STORAGE_KEYS.STATE]?.counts || null,
        };
      }

      case C.MSG.SAVE_LOCAL_CONFIG: {
        const next = await saveLocalConfig(message.config || {});
        const pollResult = await pollBridgeState({ force: true, allowNotifications: false });
        triggerOutlookTabsScan();
        return { ok: true, localConfig: next, pollResult };
      }

      case C.MSG.TEST_CONNECTION: {
        const cfg = message.config
          ? { ...(await getLocalConfig()), ...message.config, bridgeUrl: normalizeBridgeUrl(message.config.bridgeUrl) }
          : await getLocalConfig();
        try {
          const health = await bridgeFetch(cfg, '/api/health', { auth: false, timeoutMs: 4000 });
          if (!health.ok) {
            return { ok: false, stage: 'health', error: `Bridge returned HTTP ${health.status}` };
          }
          if (!cfg.bridgeToken) {
            return { ok: false, stage: 'token', error: 'Bridge is reachable! Please enter your Pairing Token.' };
          }
          const settings = await bridgeFetch(cfg, '/api/settings', { timeoutMs: 4000 });
          if (settings.status === 401) {
            return { ok: false, stage: 'auth', error: 'Invalid Pairing Token. Check the token shown by start-bridge.bat.' };
          }
          if (!settings.ok) {
            return { ok: false, stage: 'auth', error: `HTTP ${settings.status}` };
          }
          return { ok: true, health: health.data, settings: settings.data.settings };
        } catch (err) {
          return { ok: false, stage: 'network', error: `Cannot reach ${cfg.bridgeUrl}. Start start-bridge.bat first.` };
        }
      }

      case C.MSG.GET_BRIDGE_SETTINGS: {
        const localConfig = await getLocalConfig();
        if (!localConfig.bridgeToken) return { ok: false, error: 'Pairing Token not configured' };
        const res = await bridgeFetch(localConfig, '/api/settings');
        return { ok: res.ok, status: res.status, data: res.data };
      }

      case C.MSG.SAVE_BRIDGE_SETTINGS: {
        const localConfig = await getLocalConfig();
        if (!localConfig.bridgeToken) return { ok: false, error: 'Pairing Token not configured' };
        const res = await bridgeFetch(localConfig, '/api/settings', {
          method: 'PUT',
          body: message.settings || {},
        });
        if (res.ok) {
          await pollBridgeState({ force: true, allowNotifications: false });
        }
        return { ok: res.ok, status: res.status, data: res.data };
      }

      case C.MSG.TEST_LLM: {
        const localConfig = await getLocalConfig();
        if (!localConfig.bridgeToken) return { ok: false, error: 'Pairing Token not configured' };
        const res = await bridgeFetch(localConfig, '/api/test-llm', {
          method: 'POST',
          body: message.settings || {},
          timeoutMs: 16000,
        });
        return { ok: res.ok && res.data?.ok !== false, data: res.data };
      }

      case C.MSG.TEST_TEAMS: {
        const localConfig = await getLocalConfig();
        if (!localConfig.bridgeToken) return { ok: false, error: 'Pairing Token not configured' };
        const res = await bridgeFetch(localConfig, '/api/test-teams', {
          method: 'POST',
          body: message.settings || {},
          timeoutMs: 12000,
        });
        return { ok: res.ok && res.data?.ok !== false, data: res.data };
      }

      case C.MSG.GOAL_ADD: {
        const localConfig = await getLocalConfig();
        if (!localConfig.bridgeToken) return { ok: false, error: 'Pairing Token not configured' };
        const res = await bridgeFetch(localConfig, '/api/goals', {
          method: 'POST',
          body: { text: message.text, linkedEmailId: message.linkedEmailId || null },
        });
        if (res.ok) await pollBridgeState({ force: true, allowNotifications: false });
        return { ok: res.ok, data: res.data };
      }

      case C.MSG.GOAL_ACTION: {
        const localConfig = await getLocalConfig();
        if (!localConfig.bridgeToken) return { ok: false, error: 'Pairing Token not configured' };
        const gid = encodeURIComponent(message.goalId || '');
        const res = await bridgeFetch(localConfig, `/api/goals/${gid}/action`, {
          method: 'POST',
          body: { action: message.action },
        });
        if (res.ok) await pollBridgeState({ force: true, allowNotifications: false });
        return { ok: res.ok, data: res.data };
      }

      case C.MSG.GOAL_CARRY_OVER: {
        const localConfig = await getLocalConfig();
        if (!localConfig.bridgeToken) return { ok: false, error: 'Pairing Token not configured' };
        const res = await bridgeFetch(localConfig, '/api/goals/carry-over', { method: 'POST', body: {} });
        if (res.ok) await pollBridgeState({ force: true, allowNotifications: false });
        return { ok: res.ok, data: res.data };
      }

      case C.MSG.GOAL_SEND_RECAP: {
        const localConfig = await getLocalConfig();
        if (!localConfig.bridgeToken) return { ok: false, error: 'Pairing Token not configured' };
        const res = await bridgeFetch(localConfig, '/api/goals/send-recap', { method: 'POST', body: {}, timeoutMs: 12000 });
        return { ok: res.ok && res.data?.ok !== false, data: res.data };
      }

      case C.MSG.GOAL_ACK: {
        const localConfig = await getLocalConfig();
        if (!localConfig.bridgeToken) return { ok: false, error: 'Pairing Token not configured' };
        const res = await bridgeFetch(localConfig, '/api/goals/ack', { method: 'POST', body: { kind: message.kind || 'checkin' } });
        return { ok: res.ok, data: res.data };
      }

      case C.MSG.FORCE_SYNC: {
        await triggerOutlookTabsScan();
        await new Promise((resolve) => setTimeout(resolve, 600));
        return pollBridgeState({ force: true, allowNotifications: true });
      }

      default:
        return { ok: false, error: `Unknown message type: ${message.type}` };
    }
  };

  handle()
    .then((result) => sendResponse(result))
    .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
  return true; // keep channel open for async response
});

ensureAlarm();
