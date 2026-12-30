/* global MailPulseConstants */
'use strict';

(function () {
  const C = MailPulseConstants;
  let selectedColor = C.PROFILE_COLORS[0].hex;
  let clearApiKeyRequested = false;
  let clearWebhookRequested = false;

  const $ = (id) => document.getElementById(id);

  function sendMsg(message) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage(message, (res) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: chrome.runtime.lastError.message });
          return;
        }
        resolve(res || { ok: false });
      });
    });
  }

  function setMsg(id, text, kind = 'info') {
    const el = $(id);
    if (!el) return;
    el.textContent = text || '';
    el.className = `msg ${text ? kind : ''}`;
  }

  function renderConnectionBadge(status) {
    const badge = $('connBadge');
    const labels = {
      connected: 'Connected',
      unconfigured: 'Setup needed',
      unauthorized: 'Bad token',
      offline: 'Offline',
    };
    const cls = labels[status] ? status : 'offline';
    badge.className = `badge ${cls}`;
    badge.textContent = labels[cls];
  }

  function renderSwatches() {
    const host = $('colorSwatches');
    host.innerHTML = '';
    for (const c of C.PROFILE_COLORS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `swatch ${selectedColor.toLowerCase() === c.hex.toLowerCase() ? 'selected' : ''}`;
      btn.style.background = c.hex;
      btn.title = c.label;
      btn.addEventListener('click', () => {
        selectedColor = c.hex;
        renderSwatches();
      });
      host.appendChild(btn);
    }
  }

  function updateLlmVisibility() {
    const provider = $('llmProvider').value;
    const fields = $('llmFields');
    const baseUrlField = $('baseUrlField');
    const apiKeyField = $('apiKeyField');
    const modelInput = $('llmModel');
    const baseUrlInput = $('llmBaseUrl');

    if (provider === 'local') {
      fields.classList.add('hidden');
      return;
    }
    fields.classList.remove('hidden');

    if (provider === 'ollama') {
      baseUrlField.style.display = 'block';
      apiKeyField.style.display = 'none';
      if (!baseUrlInput.value || baseUrlInput.value.includes('api.openai.com')) {
        baseUrlInput.value = 'http://127.0.0.1:11434';
      }
      if (!modelInput.value || modelInput.value.startsWith('gemini') || modelInput.value.startsWith('gpt')) {
        modelInput.value = 'llama3.2';
      }
    } else if (provider === 'gemini') {
      baseUrlField.style.display = 'none';
      apiKeyField.style.display = 'block';
      if (!modelInput.value || modelInput.value === 'llama3.2' || modelInput.value.startsWith('gpt')) {
        modelInput.value = 'gemini-2.5-flash';
      }
    } else if (provider === 'openai') {
      baseUrlField.style.display = 'block';
      apiKeyField.style.display = 'block';
      if (!baseUrlInput.value || baseUrlInput.value.includes('11434')) {
        baseUrlInput.value = 'https://api.openai.com/v1';
      }
      if (!modelInput.value || modelInput.value === 'llama3.2' || modelInput.value.startsWith('gemini')) {
        modelInput.value = 'gpt-4o-mini';
      }
    }
  }

  async function loadProfileTab() {
    const res = await sendMsg({ type: C.MSG.GET_LOCAL_CONFIG });
    if (!res.ok) return;

    const cfg = res.localConfig;
    $('profileName').value = cfg.profileName || '';
    $('accountEmailOverride').value = cfg.accountEmailOverride || '';
    selectedColor = cfg.profileColor || C.PROFILE_COLORS[0].hex;
    $('bridgeUrl').value = cfg.bridgeUrl || C.DEFAULT_BRIDGE_URL;
    $('bridgeToken').value = cfg.bridgeToken || '';
    $('desktopNotifications').checked = cfg.desktopNotifications !== false;
    renderSwatches();

    renderConnectionBadge(res.connection?.status || 'unconfigured');

    $('outlookTabStatus').textContent = res.outlookTabCount > 0
      ? `${res.outlookTabCount} tab${res.outlookTabCount === 1 ? '' : 's'} open`
      : 'No Outlook tab open';

    const os = res.outlookStatus;
    $('outlookAccount').textContent = os?.accountEmail || (os?.host ? os.host : 'Not scanned yet');
    $('outlookFolder').textContent = os
      ? (os.watchingInbox ? `${os.folder || 'Inbox'} (${os.messageCount || 0} msgs)` : `${os.folder} (paused)`)
      : '—';

    const counts = res.stateCounts;
    $('pendingCounts').textContent = counts
      ? `${counts.needsReply || 0} to reply · ${counts.unread || 0} unread`
      : '0';
  }

  async function loadAiTab() {
    const res = await sendMsg({ type: C.MSG.GET_BRIDGE_SETTINGS });
    if (!res.ok || !res.data?.settings) {
      setMsg('aiMsg', 'Connect to the local bridge first (Status & Profile tab).', 'info');
      return;
    }
    const s = res.data.settings;
    $('llmProvider').value = s.summarizer?.provider || 'local';
    $('llmBaseUrl').value = s.summarizer?.baseUrl || 'http://127.0.0.1:11434';
    $('llmModel').value = s.summarizer?.model || 'llama3.2';
    $('minScoreForLlm').value = String(s.summarizer?.minScoreForLlm ?? 30);
    $('apiKeyStatus').textContent = s.summarizer?.hasApiKey
      ? `(saved: ${s.summarizer.apiKeyMasked})`
      : '(none saved)';
    $('llmApiKey').value = '';
    clearApiKeyRequested = false;

    $('userRoleContext').value = s.userRoleContext || '';
    $('userAliases').value = (s.userAliases || []).join(', ');
    $('userEmails').value = (s.userEmails || []).join(', ');
    $('treatCcAsFyi').checked = s.treatCcAsFyi !== false;
    $('filterNoise').checked = s.filterNoise !== false;
    $('ignoreReadEmails').checked = s.ignoreReadEmails !== false;
    $('maxEmailAgeHours').value = String(s.maxEmailAgeHours ?? 24);
    $('vipSenders').value = (s.vipSenders || []).join(', ');
    $('ignoredSenders').value = (s.ignoredSenders || []).join(', ');
    $('urgentKeywords').value = (s.urgentKeywords || []).join(', ');
    $('critInterval').value = String(s.reminderIntervals?.critical ?? 15);
    $('highInterval').value = String(s.reminderIntervals?.high ?? 30);

    $('teamsEnabled').checked = Boolean(s.teams?.enabled);
    $('teamsMinPriority').value = s.teams?.minPriority || 'needs_reply';
    $('teamsPayloadFormat').value = s.teams?.payloadFormat || 'adaptive_card';
    $('teamsRepeatReminders').checked = Boolean(s.teams?.repeatReminders);
    $('teamsUrlStatus').textContent = s.teams?.hasWebhookUrl
      ? `(saved: ${s.teams.webhookUrlMasked})`
      : '(none saved)';
    $('teamsWebhookUrl').value = '';
    clearWebhookRequested = false;

    $('goalsEnabled').checked = s.goals?.enabled !== false;
    $('goalsInterval').value = String(s.goals?.reminderIntervalMinutes ?? 120);
    $('goalsEodTime').value = s.goals?.endOfDayTime || '17:30';
    $('goalsSendToTeams').checked = s.goals?.sendToTeams !== false;

    updateLlmVisibility();
    setMsg('aiMsg', '');
  }

  function buildAiPayload() {
    const apiKeyVal = $('llmApiKey').value.trim();
    const webhookVal = $('teamsWebhookUrl').value.trim();
    const summarizer = {
      provider: $('llmProvider').value,
      baseUrl: $('llmBaseUrl').value.trim(),
      model: $('llmModel').value.trim(),
      apiKey: apiKeyVal,
      minScoreForLlm: Number($('minScoreForLlm').value),
    };
    if (clearApiKeyRequested && !apiKeyVal) {
      summarizer.clearApiKey = true;
    }
    const teams = {
      enabled: $('teamsEnabled').checked,
      webhookUrl: webhookVal,
      minPriority: $('teamsMinPriority').value,
      payloadFormat: $('teamsPayloadFormat').value,
      repeatReminders: $('teamsRepeatReminders').checked,
    };
    if (clearWebhookRequested && !webhookVal) {
      teams.clearWebhookUrl = true;
    }
    return {
      userRoleContext: $('userRoleContext').value.trim(),
      userAliases: $('userAliases').value,
      userEmails: $('userEmails').value,
      treatCcAsFyi: $('treatCcAsFyi').checked,
      filterNoise: $('filterNoise').checked,
      ignoreReadEmails: $('ignoreReadEmails').checked,
      maxEmailAgeHours: Number($('maxEmailAgeHours').value) || 24,
      vipSenders: $('vipSenders').value,
      ignoredSenders: $('ignoredSenders').value,
      urgentKeywords: $('urgentKeywords').value,
      reminderIntervals: {
        critical: Number($('critInterval').value) || 15,
        high: Number($('highInterval').value) || 30,
      },
      summarizer,
      teams,
      goals: {
        enabled: $('goalsEnabled').checked,
        reminderIntervalMinutes: Number($('goalsInterval').value) || 120,
        endOfDayTime: $('goalsEodTime').value.trim() || '17:30',
        sendToTeams: $('goalsSendToTeams').checked,
      },
    };
  }

  function initTabs() {
    const buttons = document.querySelectorAll('.tab');
    buttons.forEach((btn) => {
      btn.addEventListener('click', () => {
        buttons.forEach((b) => b.classList.remove('active'));
        document.querySelectorAll('.panel').forEach((p) => p.classList.remove('active'));
        btn.classList.add('active');
        const target = $(`tab-${btn.dataset.tab}`);
        if (target) target.classList.add('active');
        if (btn.dataset.tab === 'ai') loadAiTab();
      });
    });
  }

  document.addEventListener('DOMContentLoaded', () => {
    initTabs();
    renderSwatches();
    updateLlmVisibility();
    loadProfileTab();

    $('llmProvider').addEventListener('change', updateLlmVisibility);
    $('llmApiKey').addEventListener('input', () => {
      if ($('llmApiKey').value.trim()) clearApiKeyRequested = false;
    });
    $('teamsWebhookUrl').addEventListener('input', () => {
      if ($('teamsWebhookUrl').value.trim()) clearWebhookRequested = false;
    });

    $('clearApiKeyBtn').addEventListener('click', async () => {
      clearApiKeyRequested = true;
      $('llmApiKey').value = '';
      setMsg('aiMsg', 'Clearing saved API key…', 'info');
      const res = await sendMsg({
        type: C.MSG.SAVE_BRIDGE_SETTINGS,
        settings: { summarizer: { clearApiKey: true } },
      });
      if (res.ok) {
        clearApiKeyRequested = false;
        $('apiKeyStatus').textContent = '(none saved)';
        setMsg('aiMsg', 'Saved API key cleared.', 'ok');
      } else {
        setMsg('aiMsg', res.data?.error || res.error || 'Failed to clear API key', 'err');
      }
    });

    $('clearWebhookBtn').addEventListener('click', async () => {
      clearWebhookRequested = true;
      $('teamsWebhookUrl').value = '';
      setMsg('aiMsg', 'Clearing saved Teams webhook URL…', 'info');
      const res = await sendMsg({
        type: C.MSG.SAVE_BRIDGE_SETTINGS,
        settings: { teams: { clearWebhookUrl: true } },
      });
      if (res.ok) {
        clearWebhookRequested = false;
        $('teamsUrlStatus').textContent = '(none saved)';
        setMsg('aiMsg', 'Saved Teams webhook URL cleared.', 'ok');
      } else {
        setMsg('aiMsg', res.data?.error || res.error || 'Failed to clear Teams webhook URL', 'err');
      }
    });

    $('scanNowBtn').addEventListener('click', async () => {
      setMsg('profileMsg', 'Injecting watcher & scanning open Outlook tabs…', 'info');
      const res = await sendMsg({ type: C.MSG.FORCE_SYNC });
      await loadProfileTab();
      if (res.ok) {
        setMsg('profileMsg', 'Scan triggered! Check status above.', 'ok');
      } else {
        setMsg('profileMsg', res.error || res.reason || 'Scan could not reach bridge', 'err');
      }
    });

    $('testConnBtn').addEventListener('click', async () => {
      setMsg('profileMsg', 'Testing bridge connection…', 'info');
      const res = await sendMsg({
        type: C.MSG.TEST_CONNECTION,
        config: {
          bridgeUrl: $('bridgeUrl').value.trim(),
          bridgeToken: $('bridgeToken').value.trim(),
        },
      });
      if (res.ok) {
        renderConnectionBadge('connected');
        setMsg('profileMsg', 'Connected! Click "Save Profile" to apply.', 'ok');
      } else {
        const badge = res.stage === 'auth' ? 'unauthorized' : res.stage === 'token' ? 'unconfigured' : 'offline';
        renderConnectionBadge(badge);
        setMsg('profileMsg', res.error || 'Connection failed', 'err');
      }
    });

    $('saveProfileBtn').addEventListener('click', async () => {
      setMsg('profileMsg', 'Saving…', 'info');
      const res = await sendMsg({
        type: C.MSG.SAVE_LOCAL_CONFIG,
        config: {
          profileName: $('profileName').value.trim(),
          accountEmailOverride: $('accountEmailOverride').value.trim(),
          profileColor: selectedColor,
          bridgeUrl: $('bridgeUrl').value.trim(),
          bridgeToken: $('bridgeToken').value.trim(),
          desktopNotifications: $('desktopNotifications').checked,
        },
      });
      if (res.ok) {
        const pr = res.pollResult;
        if (pr && pr.ok) {
          renderConnectionBadge('connected');
          setMsg('profileMsg', 'Saved and connected!', 'ok');
        } else {
          renderConnectionBadge(pr?.reason === 'unauthorized' ? 'unauthorized' : pr?.reason === 'unconfigured' ? 'unconfigured' : 'offline');
          setMsg('profileMsg', `Saved locally (${pr?.reason || 'bridge offline'}).`, 'info');
        }
        loadProfileTab();
      } else {
        setMsg('profileMsg', res.error || 'Failed to save profile', 'err');
      }
    });

    $('testLlmBtn').addEventListener('click', async () => {
      setMsg('aiMsg', 'Running test summary…', 'info');
      const res = await sendMsg({
        type: C.MSG.TEST_LLM,
        settings: buildAiPayload(),
      });
      if (res.ok && res.data?.result) {
        const r = res.data.result;
        setMsg('aiMsg', `OK (${r.source}): "${r.summary}" [${r.actionTag}]`, 'ok');
      } else {
        setMsg('aiMsg', res.data?.error || res.error || 'AI test failed', 'err');
      }
    });

    $('testTeamsBtn').addEventListener('click', async () => {
      setMsg('aiMsg', 'Sending test card to Microsoft Teams…', 'info');
      const res = await sendMsg({
        type: C.MSG.TEST_TEAMS,
        settings: buildAiPayload(),
      });
      if (res.ok) {
        setMsg('aiMsg', `Teams test sent! Check your Teams chat (HTTP ${res.data?.status || 202}).`, 'ok');
      } else {
        setMsg('aiMsg', res.data?.error || res.error || 'Teams test failed', 'err');
      }
    });

    $('saveAiBtn').addEventListener('click', async () => {
      setMsg('aiMsg', 'Saving AI & priority rules…', 'info');
      const res = await sendMsg({
        type: C.MSG.SAVE_BRIDGE_SETTINGS,
        settings: buildAiPayload(),
      });
      if (res.ok) {
        setMsg('aiMsg', 'Saved! Active emails re-scored.', 'ok');
        loadAiTab();
      } else {
        setMsg('aiMsg', res.data?.error || res.error || 'Failed to save settings', 'err');
      }
    });
  });
})();
