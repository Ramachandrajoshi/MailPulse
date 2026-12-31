/* global MailPulseConstants */
'use strict';

(function () {
  const C = MailPulseConstants;
  let selectedColor = C.PROFILE_COLORS[0].hex;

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

  async function loadProfileTab() {
    const res = await sendMsg({ type: C.MSG.GET_LOCAL_CONFIG });
    if (!res.ok) return;

    const cfg = res.localConfig;
    $('profileName').value = cfg.profileName || '';
    $('accountNameOverride').value = cfg.accountNameOverride || '';
    $('accountEmailOverride').value = cfg.accountEmailOverride || '';
    selectedColor = cfg.profileColor || C.PROFILE_COLORS[0].hex;
    $('bridgeUrl').value = cfg.bridgeUrl || C.DEFAULT_BRIDGE_URL;
    $('bridgeToken').value = cfg.bridgeToken || '';
    $('desktopNotifications').checked = cfg.desktopNotifications !== false;
    $('notifyWhenWidgetActive').checked = Boolean(cfg.notifyWhenWidgetActive);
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

  async function loadGlobalSummary() {
    const providerEl = $('globalProvider');
    const teamsEl = $('globalTeams');
    if (!providerEl || !teamsEl) return;

    const res = await sendMsg({ type: C.MSG.GET_BRIDGE_SETTINGS });
    if (!res.ok || !res.data?.settings) {
      providerEl.textContent = 'Connect to bridge to view';
      teamsEl.textContent = 'Connect to bridge to view';
      return;
    }

    const s = res.data.settings;
    const prov = s.summarizer?.provider || 'local';
    const model = s.summarizer?.model || '';
    const labels = {
      local: 'Local heuristic (offline)',
      ollama: model ? `Ollama · ${model}` : 'Ollama',
      gemini: model ? `Gemini · ${model}` : 'Gemini',
      openai: model ? `OpenAI · ${model}` : 'OpenAI',
    };
    providerEl.textContent = labels[prov] || prov;

    if (s.teams?.enabled) {
      teamsEl.textContent = s.teams?.hasWebhookUrl ? 'Enabled' : 'Enabled (no webhook)';
    } else {
      teamsEl.textContent = 'Disabled';
    }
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
      });
    });
  }

  document.addEventListener('DOMContentLoaded', () => {
    initTabs();
    renderSwatches();
    loadProfileTab();
    loadGlobalSummary();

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
          accountNameOverride: $('accountNameOverride').value.trim(),
          accountEmailOverride: $('accountEmailOverride').value.trim(),
          profileColor: selectedColor,
          bridgeUrl: $('bridgeUrl').value.trim(),
          bridgeToken: $('bridgeToken').value.trim(),
          desktopNotifications: $('desktopNotifications').checked,
          notifyWhenWidgetActive: $('notifyWhenWidgetActive').checked,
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
        loadGlobalSummary();
      } else {
        setMsg('profileMsg', res.error || 'Failed to save profile', 'err');
      }
    });
  });
})();
