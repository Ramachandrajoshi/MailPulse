(function () {
  'use strict';

  // Top frame only, never inject twice
  if (window.top !== window.self) return;
  if (document.getElementById('mailpulse-corner-root')) return;

  const C = globalThis.MailPulseConstants;
  if (!C) return;

  const WIDGET_POLL_MS = 8000;
  const TOAST_AUTO_HIDE_MS = 18000;

  let hostEl = null;
  let shadow = null;
  let pollTimer = null;
  let toastTimer = null;
  let stopped = false;

  const ui = {
    expanded: false,
    hiddenForTab: false,
    activeTab: 'needsReply', // 'needsReply' | 'goals' | 'allUnread' | 'snoozed' | 'filtered'
    profileFilter: null,
    openSnoozeEmailId: null,
    goalDraft: '',
    bottomOffsetPx: 20,
    toastEmail: null,
    seenToastKeys: new Set(),
    statusNotice: '',
    statusNoticeTimer: null,
    localConfig: null,
    connection: { status: 'unconfigured', message: '' },
    state: null,
  };

  function isContextInvalidated(err) {
    const msg = String(err?.message || err || '');
    return msg.includes('Extension context invalidated') || msg.includes('context invalidated');
  }

  function cleanup() {
    stopped = true;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
    if (hostEl && hostEl.parentNode) {
      hostEl.parentNode.removeChild(hostEl);
    }
  }

  function sendMsg(message, cb) {
    if (stopped) return;
    try {
      if (!chrome?.runtime?.id) {
        cleanup();
        return;
      }
      chrome.runtime.sendMessage(message, (res) => {
        if (chrome.runtime.lastError) {
          if (isContextInvalidated(chrome.runtime.lastError.message)) cleanup();
          return;
        }
        if (typeof cb === 'function') cb(res);
      });
    } catch (err) {
      if (isContextInvalidated(err)) cleanup();
    }
  }

  function el(tag, attrs = {}, children = []) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') node.className = v;
      else if (k === 'text') node.textContent = v;
      else if (k === 'style') node.setAttribute('style', v);
      else if (k.startsWith('on') && typeof v === 'function') {
        node.addEventListener(k.slice(2).toLowerCase(), v);
      } else {
        node.setAttribute(k, String(v));
      }
    }
    const list = Array.isArray(children) ? children : [children];
    for (const child of list) {
      if (child === null || child === undefined || child === false) continue;
      if (typeof child === 'string') node.appendChild(document.createTextNode(child));
      else node.appendChild(child);
    }
    return node;
  }

  function formatWait(mins) {
    const m = Math.max(0, Number(mins || 0));
    if (m < 1) return 'now';
    if (m < 60) return `${m}m`;
    const h = Math.floor(m / 60);
    if (h < 24) return `${h}h`;
    const d = Math.floor(h / 24);
    return `${d}d`;
  }

  function formatSnoozeRemaining(until) {
    const diffMin = Math.max(0, Math.round((until - Date.now()) / 60000));
    if (diffMin < 60) return `in ${diffMin}m`;
    const d = new Date(until);
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  function tomorrowMorningMs() {
    const d = new Date();
    d.setDate(d.getDate() + 1);
    d.setHours(9, 0, 0, 0);
    return d.getTime();
  }

  function showNotice(text) {
    ui.statusNotice = text;
    if (ui.statusNoticeTimer) clearTimeout(ui.statusNoticeTimer);
    ui.statusNoticeTimer = setTimeout(() => {
      ui.statusNotice = '';
      render();
    }, 3000);
    render();
  }

  function performAction(emailId, action, extra = {}) {
    ui.openSnoozeEmailId = null;
    if (ui.toastEmail && ui.toastEmail.id === emailId) {
      ui.toastEmail = null;
      if (toastTimer) clearTimeout(toastTimer);
    }
    sendMsg({
      type: C.MSG.EMAIL_ACTION,
      emailId,
      action,
      ...extra,
    }, (res) => {
      if (!res || !res.ok) {
        showNotice('Action failed — check bridge connection');
      } else if (action === 'done') {
        showNotice('Marked done');
      } else if (action === 'snooze') {
        showNotice('Snoozed');
      } else if (action === 'mute_sender') {
        showNotice('Muted sender');
      } else if (action === 'boost') {
        showNotice('Kept in Needs Reply');
      }
    });
    render();
  }

  function openEmail(email) {
    if (ui.toastEmail && ui.toastEmail.id === email.id) {
      ui.toastEmail = null;
    }
    sendMsg({ type: C.MSG.FOCUS_EMAIL_OR_PROFILE, email }, (res) => {
      if (!res) return;
      if (res.relayed) {
        showNotice(`Opening in ${res.targetProfile || 'other profile'}…`);
      } else if (!res.ok) {
        showNotice(res.error || 'Could not focus Outlook tab');
      }
    });
    render();
  }

  function maybeShowToastFromState(state) {
    if (ui.expanded || ui.hiddenForTab || !state) return;
    const due = Array.isArray(state.dueReminders) ? state.dueReminders : [];
    const candidate = due.find((e) => (e.isNewArrival || e.priority === 'critical' || e.priority === 'high' || e.boosted));
    if (!candidate) return;
    const toastKey = `${candidate.id}:${candidate.lastRemindedAt || 'first'}:${candidate.contentFingerprint || ''}`;
    if (ui.seenToastKeys.has(toastKey)) return;
    ui.seenToastKeys.add(toastKey);
    if (ui.seenToastKeys.size > 100) {
      const first = ui.seenToastKeys.values().next().value;
      ui.seenToastKeys.delete(first);
    }
    ui.toastEmail = candidate;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      ui.toastEmail = null;
      render();
    }, TOAST_AUTO_HIDE_MS);
  }

  const STYLES = `
    :host {
      all: initial;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
      color: #f1f5f9;
    }
    * {
      box-sizing: border-box;
    }
    .mp-anchor {
      position: fixed;
      z-index: 2147483647;
      display: flex;
      flex-direction: column;
      gap: 10px;
      pointer-events: none;
      max-width: 390px;
    }
    .mp-anchor.right {
      right: 18px;
      align-items: flex-end;
    }
    .mp-anchor.left {
      left: 18px;
      align-items: flex-start;
    }
    .mp-anchor > * {
      pointer-events: auto;
    }

    /* Compact Pill */
    .mp-pill {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      height: 38px;
      padding: 0 12px 0 11px;
      border-radius: 999px;
      background: rgba(15, 23, 42, 0.92);
      backdrop-filter: blur(12px);
      -webkit-backdrop-filter: blur(12px);
      border: 1px solid rgba(148, 163, 184, 0.25);
      box-shadow: 0 10px 28px rgba(0, 0, 0, 0.35), 0 0 0 1px rgba(255, 255, 255, 0.04) inset;
      cursor: pointer;
      user-select: none;
      font-size: 12.5px;
      font-weight: 600;
      color: #f8fafc;
      transition: transform 0.15s ease, border-color 0.15s ease, background 0.15s ease;
    }
    .mp-pill:hover {
      background: rgba(30, 41, 59, 0.96);
      border-color: rgba(129, 140, 248, 0.55);
      transform: translateY(-1px);
    }
    .mp-dot {
      width: 9px;
      height: 9px;
      border-radius: 50%;
      flex-shrink: 0;
    }
    .mp-dot.critical {
      background: #ef4444;
      box-shadow: 0 0 0 0 rgba(239, 68, 68, 0.7);
      animation: mp-pulse 1.8s infinite;
    }
    .mp-dot.high { background: #f59e0b; }
    .mp-dot.unread { background: #6366f1; }
    .mp-dot.ok { background: #10b981; }
    .mp-dot.offline { background: #64748b; }
    @keyframes mp-pulse {
      0% { box-shadow: 0 0 0 0 rgba(239, 68, 68, 0.65); }
      70% { box-shadow: 0 0 0 7px rgba(239, 68, 68, 0); }
      100% { box-shadow: 0 0 0 0 rgba(239, 68, 68, 0); }
    }
    .mp-profile-dots {
      display: inline-flex;
      align-items: center;
      margin-left: 2px;
    }
    .mp-mini-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      margin-left: -2px;
      border: 1px solid #0f172a;
    }
    .mp-pill-hide {
      border: none;
      background: transparent;
      color: #94a3b8;
      font-size: 14px;
      line-height: 1;
      padding: 2px 3px;
      margin-left: 2px;
      border-radius: 4px;
      cursor: pointer;
    }
    .mp-pill-hide:hover {
      color: #f8fafc;
      background: rgba(255, 255, 255, 0.1);
    }

    /* Reminder Toast */
    .mp-toast {
      width: 340px;
      border-radius: 14px;
      background: rgba(15, 23, 42, 0.96);
      backdrop-filter: blur(14px);
      border: 1px solid rgba(248, 113, 113, 0.45);
      box-shadow: 0 16px 38px rgba(0, 0, 0, 0.45);
      padding: 12px;
      animation: mp-slide 0.2s ease-out;
    }
    .mp-toast.high {
      border-color: rgba(245, 158, 11, 0.45);
    }
    .mp-toast.new {
      border-color: rgba(99, 102, 241, 0.55);
    }
    @keyframes mp-slide {
      from { opacity: 0; transform: translateY(8px); }
      to { opacity: 1; transform: translateY(0); }
    }

    /* Expanded Drawer */
    .mp-drawer {
      width: 374px;
      max-height: 520px;
      display: flex;
      flex-direction: column;
      border-radius: 16px;
      background: rgba(15, 23, 42, 0.96);
      backdrop-filter: blur(16px);
      -webkit-backdrop-filter: blur(16px);
      border: 1px solid rgba(148, 163, 184, 0.24);
      box-shadow: 0 22px 52px rgba(0, 0, 0, 0.52);
      overflow: hidden;
    }
    .mp-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 11px 13px;
      border-bottom: 1px solid rgba(148, 163, 184, 0.14);
      background: rgba(30, 41, 59, 0.65);
    }
    .mp-brand {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: 13.5px;
      font-weight: 700;
      letter-spacing: -0.01em;
    }
    .mp-logo {
      width: 20px;
      height: 20px;
      border-radius: 6px;
      background: linear-gradient(135deg, #6366f1, #4338ca);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-size: 11px;
      color: #fff;
      font-weight: 800;
    }
    .mp-hdr-btns {
      display: flex;
      align-items: center;
      gap: 4px;
    }
    .mp-icon-btn {
      border: none;
      background: transparent;
      color: #cbd5e1;
      width: 26px;
      height: 26px;
      border-radius: 7px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-size: 13px;
    }
    .mp-icon-btn:hover {
      background: rgba(148, 163, 184, 0.18);
      color: #fff;
    }

    /* Profile Chips */
    .mp-profiles {
      display: flex;
      flex-wrap: wrap;
      gap: 5px;
      padding: 8px 12px;
      border-bottom: 1px solid rgba(148, 163, 184, 0.12);
    }
    .mp-chip {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 3px 8px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 500;
      background: rgba(51, 65, 85, 0.65);
      color: #e2e8f0;
      border: 1px solid transparent;
      cursor: pointer;
    }
    .mp-chip.active {
      border-color: #818cf8;
      background: rgba(99, 102, 241, 0.25);
      color: #fff;
    }
    .mp-chip-dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
    }
    .mp-chip-status {
      font-size: 9px;
      opacity: 0.78;
    }

    /* Filter Tabs */
    .mp-tabs {
      display: flex;
      gap: 4px;
      padding: 7px 12px;
      border-bottom: 1px solid rgba(148, 163, 184, 0.12);
    }
    .mp-tab {
      flex: 1;
      border: none;
      background: transparent;
      color: #94a3b8;
      font-size: 11.5px;
      font-weight: 600;
      padding: 5px 6px;
      border-radius: 8px;
      cursor: pointer;
      white-space: nowrap;
    }
    .mp-tab:hover {
      color: #e2e8f0;
      background: rgba(148, 163, 184, 0.1);
    }
    .mp-tab.active {
      color: #fff;
      background: rgba(99, 102, 241, 0.3);
    }

    /* Scroll Area */
    .mp-body {
      overflow-y: auto;
      padding: 10px 11px;
      display: flex;
      flex-direction: column;
      gap: 8px;
      max-height: 365px;
    }
    .mp-body::-webkit-scrollbar { width: 6px; }
    .mp-body::-webkit-scrollbar-thumb {
      background: rgba(148, 163, 184, 0.3);
      border-radius: 4px;
    }

    /* Email Card */
    .mp-card {
      background: rgba(30, 41, 59, 0.72);
      border: 1px solid rgba(148, 163, 184, 0.16);
      border-radius: 11px;
      padding: 9px 10px;
      display: flex;
      flex-direction: column;
      gap: 5px;
    }
    .mp-card.critical { border-left: 3px solid #ef4444; }
    .mp-card.high { border-left: 3px solid #f59e0b; }
    .mp-card.normal { border-left: 3px solid #6366f1; }
    .mp-card-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
    }
    .mp-badges {
      display: flex;
      align-items: center;
      gap: 5px;
      flex-wrap: wrap;
      min-width: 0;
    }
    .mp-profile-tag {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      font-size: 10px;
      font-weight: 600;
      padding: 1.5px 6px;
      border-radius: 999px;
      color: #f8fafc;
      background: rgba(51, 65, 85, 0.9);
    }
    .mp-prio {
      font-size: 9.5px;
      font-weight: 700;
      letter-spacing: 0.03em;
      padding: 1.5px 5px;
      border-radius: 5px;
      text-transform: uppercase;
    }
    .mp-prio.critical { background: rgba(239, 68, 68, 0.22); color: #fca5a5; }
    .mp-prio.high { background: rgba(245, 158, 11, 0.22); color: #fcd34d; }
    .mp-prio.normal { background: rgba(99, 102, 241, 0.22); color: #c7d2fe; }
    .mp-prio.low { background: rgba(100, 116, 139, 0.25); color: #cbd5e1; }
    .mp-wait {
      font-size: 10.5px;
      color: #94a3b8;
      white-space: nowrap;
      flex-shrink: 0;
    }
    .mp-sender {
      font-size: 11.5px;
      font-weight: 600;
      color: #e2e8f0;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .mp-subject {
      font-size: 12.5px;
      font-weight: 700;
      color: #f8fafc;
      line-height: 1.3;
    }
    .mp-summary {
      font-size: 11.5px;
      color: #cbd5e1;
      line-height: 1.38;
    }
    .mp-meta-row {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
      margin-top: 1px;
    }
    .mp-action-tag {
      font-size: 10px;
      font-weight: 600;
      color: #a5b4fc;
      background: rgba(99, 102, 241, 0.16);
      border: 1px solid rgba(129, 140, 248, 0.25);
      border-radius: 5px;
      padding: 1px 6px;
    }
    .mp-ai-tag {
      font-size: 9.5px;
      color: #6ee7b7;
      opacity: 0.9;
    }
    .mp-actions {
      display: flex;
      align-items: center;
      gap: 4px;
      margin-top: 3px;
      flex-wrap: wrap;
    }
    .mp-btn {
      border: 1px solid rgba(148, 163, 184, 0.22);
      background: rgba(51, 65, 85, 0.55);
      color: #e2e8f0;
      font-size: 10.5px;
      font-weight: 600;
      padding: 3.5px 8px;
      border-radius: 6px;
      cursor: pointer;
    }
    .mp-btn:hover {
      background: rgba(71, 85, 105, 0.85);
      color: #fff;
    }
    .mp-btn.primary {
      background: rgba(99, 102, 241, 0.35);
      border-color: rgba(129, 140, 248, 0.45);
      color: #e0e7ff;
    }
    .mp-btn.primary:hover { background: rgba(99, 102, 241, 0.55); }
    .mp-btn.done {
      background: rgba(16, 185, 129, 0.18);
      border-color: rgba(52, 211, 153, 0.35);
      color: #a7f3d0;
    }
    .mp-btn.done:hover { background: rgba(16, 185, 129, 0.32); }
    .mp-snooze-menu {
      display: flex;
      gap: 4px;
      flex-wrap: wrap;
      padding-top: 3px;
    }

    /* Empty & Banner States */
    .mp-empty {
      padding: 24px 14px;
      text-align: center;
      color: #94a3b8;
      font-size: 12px;
      line-height: 1.5;
    }
    .mp-banner {
      background: rgba(245, 158, 11, 0.14);
      border: 1px solid rgba(245, 158, 11, 0.35);
      border-radius: 10px;
      padding: 9px 10px;
      font-size: 11.5px;
      line-height: 1.45;
      color: #fde68a;
    }
    .mp-notice {
      font-size: 11px;
      text-align: center;
      color: #a5b4fc;
      padding: 5px 10px;
      border-top: 1px solid rgba(148, 163, 184, 0.12);
      background: rgba(30, 41, 59, 0.5);
    }
  `;

  function buildEmailCard(email, mode = 'active') {
    const prio = email.priority || 'normal';
    const card = el('div', { class: `mp-card ${prio}` });

    const profileTag = el('span', { class: 'mp-profile-tag' }, [
      el('span', { class: 'mp-chip-dot', style: `background:${email.profileColor || '#6366f1'}` }),
      email.profileName || 'Outlook',
    ]);

    const prioLabel = prio === 'critical' ? 'URGENT' : prio.toUpperCase();
    const badges = el('div', { class: 'mp-badges' }, [
      profileTag,
      el('span', { class: `mp-prio ${prio}`, text: email.boosted ? 'PINNED' : prioLabel }),
    ]);

    const rightTime = mode === 'snoozed' && email.snoozedUntil
      ? formatSnoozeRemaining(email.snoozedUntil)
      : formatWait(email.waitingMinutes);

    card.appendChild(el('div', { class: 'mp-card-top' }, [
      badges,
      el('span', { class: 'mp-wait', text: rightTime }),
    ]));

    card.appendChild(el('div', { class: 'mp-sender', text: email.sender || 'Unknown sender' }));
    card.appendChild(el('div', { class: 'mp-subject', text: email.subject || '(No subject)' }));
    if (email.summary) {
      card.appendChild(el('div', { class: 'mp-summary', text: email.summary }));
    }

    const metaChildren = [];
    if (mode === 'filtered' && email.noiseReason) {
      metaChildren.push(el('span', { class: 'mp-action-tag', text: email.noiseReason }));
    } else if (email.actionTag) {
      metaChildren.push(el('span', { class: 'mp-action-tag', text: email.actionTag }));
    }
    if (email.summarySource && email.summarySource !== 'local') {
      metaChildren.push(el('span', { class: 'mp-ai-tag', text: `AI (${email.summarySource})` }));
    }
    if (metaChildren.length > 0) {
      card.appendChild(el('div', { class: 'mp-meta-row' }, metaChildren));
    }

    const actions = el('div', { class: 'mp-actions' });
    actions.appendChild(el('button', {
      class: 'mp-btn primary',
      text: 'Open',
      onClick: () => openEmail(email),
    }));

    if (mode === 'filtered') {
      actions.appendChild(el('button', {
        class: 'mp-btn done',
        text: 'Keep',
        title: 'Rescue into Needs Reply',
        onClick: () => performAction(email.id, 'boost'),
      }));
      actions.appendChild(el('button', {
        class: 'mp-btn',
        text: '✕',
        title: 'Dismiss',
        onClick: () => performAction(email.id, 'dismiss'),
      }));
    } else {
      if (mode === 'snoozed') {
        actions.appendChild(el('button', {
          class: 'mp-btn',
          text: 'Unsnooze',
          onClick: () => performAction(email.id, 'unsnooze'),
        }));
      } else {
        actions.appendChild(el('button', {
          class: 'mp-btn',
          text: 'Snooze',
          onClick: () => {
            ui.openSnoozeEmailId = ui.openSnoozeEmailId === email.id ? null : email.id;
            render();
          },
        }));
      }

      actions.appendChild(el('button', {
        class: 'mp-btn done',
        text: 'Done ✓',
        onClick: () => performAction(email.id, 'done'),
      }));

      actions.appendChild(el('button', {
        class: 'mp-btn',
        text: 'Mute',
        title: 'Mute this sender permanently',
        onClick: () => performAction(email.id, 'mute_sender'),
      }));

      actions.appendChild(el('button', {
        class: 'mp-btn',
        text: '+Goal',
        title: 'Add as a linked daily goal',
        onClick: () => {
          sendMsg({
            type: C.MSG.GOAL_ADD,
            text: `Reply: ${email.sender || 'Contact'} — ${email.subject || 'email'}`.slice(0, 140),
            linkedEmailId: email.id,
          }, (res) => {
            showNotice(res?.ok ? 'Added to today’s goals!' : 'Failed to add goal');
          });
        },
      }));

      actions.appendChild(el('button', {
        class: 'mp-btn',
        text: '✕',
        title: 'Dismiss reminder',
        onClick: () => performAction(email.id, 'dismiss'),
      }));

      if (mode === 'allUnread') {
        actions.appendChild(el('button', {
          class: 'mp-btn',
          text: email.boosted ? 'Unpin' : 'Pin',
          title: 'Pin to Needs Reply reminders',
          onClick: () => performAction(email.id, email.boosted ? 'unboost' : 'boost'),
        }));
      }
    }

    card.appendChild(actions);

    if (ui.openSnoozeEmailId === email.id) {
      const menu = el('div', { class: 'mp-snooze-menu' }, [
        el('button', { class: 'mp-btn', text: '15m', onClick: () => performAction(email.id, 'snooze', { minutes: 15 }) }),
        el('button', { class: 'mp-btn', text: '1h', onClick: () => performAction(email.id, 'snooze', { minutes: 60 }) }),
        el('button', { class: 'mp-btn', text: '3h', onClick: () => performAction(email.id, 'snooze', { minutes: 180 }) }),
        el('button', { class: 'mp-btn', text: 'Tomorrow 9am', onClick: () => performAction(email.id, 'snooze', { until: tomorrowMorningMs() }) }),
      ]);
      card.appendChild(menu);
    }

    return card;
  }

  function buildToast(email) {
    const isCritical = email.priority === 'critical';
    const isHigh = email.priority === 'high';
    const toastCls = isCritical ? '' : isHigh ? 'high' : 'new';
    const badgeLabel = isCritical ? 'URGENT' : (email.isNewArrival && !isHigh ? 'NEW EMAIL' : 'NEEDS REPLY');
    return el('div', { class: `mp-toast ${toastCls}` }, [
      el('div', { class: 'mp-card-top' }, [
        el('div', { class: 'mp-badges' }, [
          el('span', { class: 'mp-profile-tag' }, [
            el('span', { class: 'mp-chip-dot', style: `background:${email.profileColor || '#6366f1'}` }),
            email.profileName || 'Outlook',
          ]),
          el('span', { class: `mp-prio ${email.priority || 'normal'}`, text: badgeLabel }),
        ]),
        el('button', {
          class: 'mp-icon-btn',
          text: '×',
          title: 'Close toast',
          onClick: () => {
            ui.toastEmail = null;
            if (toastTimer) clearTimeout(toastTimer);
            render();
          },
        }),
      ]),
      el('div', { class: 'mp-sender', style: 'margin-top:4px', text: email.sender || 'Unknown sender' }),
      el('div', { class: 'mp-subject', text: email.subject || '(No subject)' }),
      email.summary ? el('div', { class: 'mp-summary', style: 'margin-top:3px', text: email.summary }) : null,
      el('div', { class: 'mp-actions', style: 'margin-top:7px' }, [
        el('button', { class: 'mp-btn primary', text: 'Open', onClick: () => openEmail(email) }),
        el('button', { class: 'mp-btn', text: 'Snooze 30m', onClick: () => performAction(email.id, 'snooze', { minutes: 30 }) }),
        el('button', { class: 'mp-btn done', text: 'Done ✓', onClick: () => performAction(email.id, 'done') }),
      ]),
    ]);
  }

  function attachVerticalDrag(pillEl) {
    let dragging = false;
    let startY = 0;
    let startOffset = 0;
    let moved = false;

    pillEl.addEventListener('pointerdown', (e) => {
      if (e.target && e.target.closest('.mp-pill-hide')) return;
      dragging = true;
      moved = false;
      startY = e.clientY;
      startOffset = ui.bottomOffsetPx;
      pillEl.setPointerCapture(e.pointerId);
    });

    pillEl.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const delta = startY - e.clientY;
      if (Math.abs(delta) > 4) moved = true;
      if (moved) {
        const maxBottom = Math.max(80, window.innerHeight - 80);
        ui.bottomOffsetPx = Math.max(12, Math.min(maxBottom, startOffset + delta));
        const anchor = shadow.querySelector('.mp-anchor');
        if (anchor) anchor.style.bottom = `${ui.bottomOffsetPx}px`;
      }
    });

    pillEl.addEventListener('pointerup', (e) => {
      if (!dragging) return;
      dragging = false;
      try { pillEl.releasePointerCapture(e.pointerId); } catch {}
      if (!moved) {
        ui.expanded = true;
        ui.toastEmail = null;
        if (toastTimer) clearTimeout(toastTimer);
        sendMsg({ type: C.MSG.WIDGET_POLL, force: true });
        render();
      }
    });
  }

  function render() {
    if (stopped || !shadow) return;
    if (ui.hiddenForTab || (ui.localConfig && ui.localConfig.widgetEnabled === false)) {
      shadow.innerHTML = '';
      return;
    }

    const posClass = ui.localConfig?.widgetPosition === 'bottom-left' ? 'left' : 'right';
    const connStatus = ui.connection?.status || 'unconfigured';
    const counts = ui.state?.counts || { needsReply: 0, critical: 0, high: 0, snoozed: 0, unread: 0 };
    const profiles = Array.isArray(ui.state?.profiles) ? ui.state.profiles : [];

    const container = el('div', { class: `mp-anchor ${posClass}`, style: `bottom:${ui.bottomOffsetPx}px` });

    if (!ui.expanded) {
      if (ui.toastEmail) {
        container.appendChild(buildToast(ui.toastEmail));
      }

      let dotClass = 'ok';
      let label = 'All clear';
      if (connStatus !== 'connected') {
        dotClass = 'offline';
        label = connStatus === 'unconfigured' ? 'Setup MailPulse' : 'Bridge offline';
      } else if (counts.critical > 0) {
        dotClass = 'critical';
        label = `${counts.needsReply} to reply`;
      } else if (counts.needsReply > 0) {
        dotClass = 'high';
        label = `${counts.needsReply} to reply`;
      } else if (counts.unread > 0) {
        dotClass = 'unread';
        label = `${counts.unread} work unread`;
      } else if (counts.goalsPending > 0) {
        dotClass = 'unread';
        label = `${counts.goalsPending} goal${counts.goalsPending === 1 ? '' : 's'} left`;
      }

      const miniDots = profiles.slice(0, 4).map((p) =>
        el('span', { class: 'mp-mini-dot', style: `background:${p.color || '#6366f1'}` })
      );

      const pill = el('div', { class: 'mp-pill', title: 'MailPulse — drag vertically or click to expand' }, [
        el('span', { class: `mp-dot ${dotClass}` }),
        el('span', { text: label }),
        miniDots.length > 0 ? el('span', { class: 'mp-profile-dots' }, miniDots) : null,
        el('button', {
          class: 'mp-pill-hide',
          text: '×',
          title: 'Hide on this tab',
          onClick: (e) => {
            e.stopPropagation();
            ui.hiddenForTab = true;
            render();
          },
        }),
      ]);
      attachVerticalDrag(pill);
      container.appendChild(pill);
    } else {
      const drawer = el('div', { class: 'mp-drawer' });

      // Header
      drawer.appendChild(el('div', { class: 'mp-header' }, [
        el('div', { class: 'mp-brand' }, [
          el('span', { class: 'mp-logo', text: 'M' }),
          el('span', { text: 'MailPulse' }),
        ]),
        el('div', { class: 'mp-hdr-btns' }, [
          el('button', {
            class: 'mp-icon-btn',
            text: '↻',
            title: 'Refresh now',
            onClick: () => {
              sendMsg({ type: C.MSG.FORCE_SYNC });
              showNotice('Refreshing…');
            },
          }),
          el('button', {
            class: 'mp-icon-btn',
            text: '−',
            title: 'Collapse to pill',
            onClick: () => {
              ui.expanded = false;
              render();
            },
          }),
        ]),
      ]));

      // Profile health chips
      if (profiles.length > 0) {
        const chips = el('div', { class: 'mp-profiles' });
        chips.appendChild(el('button', {
          class: `mp-chip ${ui.profileFilter === null ? 'active' : ''}`,
          text: 'All',
          onClick: () => {
            ui.profileFilter = null;
            render();
          },
        }));
        for (const p of profiles) {
          const healthLabel = p.status === 'online'
            ? (p.watchingInbox === false ? ` · ${p.folder || 'Other'}` : '')
            : (p.status === 'stale' ? ' · sleeping?' : ' · offline');
          chips.appendChild(el('button', {
            class: `mp-chip ${ui.profileFilter === p.profileId ? 'active' : ''}`,
            title: `${p.accountEmail || p.name} (${p.status}, last seen ${p.lastSeenAgoSec || 0}s ago)`,
            onClick: () => {
              ui.profileFilter = ui.profileFilter === p.profileId ? null : p.profileId;
              render();
            },
          }, [
            el('span', { class: 'mp-chip-dot', style: `background:${p.status === 'offline' ? '#64748b' : (p.color || '#6366f1')}` }),
            el('span', { text: p.name }),
            healthLabel ? el('span', { class: 'mp-chip-status', text: healthLabel }) : null,
          ]));
        }
        drawer.appendChild(chips);
      }

      // Tabs
      drawer.appendChild(el('div', { class: 'mp-tabs' }, [
        el('button', {
          class: `mp-tab ${ui.activeTab === 'needsReply' ? 'active' : ''}`,
          text: `Reply (${counts.needsReply || 0})`,
          onClick: () => { ui.activeTab = 'needsReply'; render(); },
        }),
        el('button', {
          class: `mp-tab ${ui.activeTab === 'goals' ? 'active' : ''}`,
          text: `Goals (${counts.goalsDone || 0}/${counts.goalsTotal || 0})`,
          onClick: () => { ui.activeTab = 'goals'; render(); },
        }),
        el('button', {
          class: `mp-tab ${ui.activeTab === 'allUnread' ? 'active' : ''}`,
          text: `Work (${counts.unread || 0})`,
          onClick: () => { ui.activeTab = 'allUnread'; render(); },
        }),
        el('button', {
          class: `mp-tab ${ui.activeTab === 'snoozed' ? 'active' : ''}`,
          text: `Snoozed (${counts.snoozed || 0})`,
          onClick: () => { ui.activeTab = 'snoozed'; render(); },
        }),
        el('button', {
          class: `mp-tab ${ui.activeTab === 'filtered' ? 'active' : ''}`,
          text: `Filter (${counts.filtered || 0})`,
          onClick: () => { ui.activeTab = 'filtered'; render(); },
        }),
      ]));

      // Body
      const body = el('div', { class: 'mp-body' });
      if (connStatus !== 'connected') {
        body.appendChild(el('div', { class: 'mp-banner' }, [
          connStatus === 'unconfigured'
            ? 'Run start-bridge.bat, then click the MailPulse toolbar icon to paste your Pairing Token.'
            : (ui.connection?.message || 'Local bridge is offline. Start start-bridge.bat to resume syncing.'),
        ]));
      }

      if (ui.activeTab === 'goals') {
        const sc = ui.state?.goalScorecard || { goalsDone: 0, goalsTotal: 0, repliedToday: 0, pendingReplies: 0, yesterdayPendingCount: 0 };
        const goals = Array.isArray(ui.state?.goals) ? ui.state.goals : [];

        body.appendChild(el('div', { class: 'mp-card normal' }, [
          el('div', { class: 'mp-subject', text: `Today: ${sc.goalsDone}/${sc.goalsTotal} goals · ${sc.repliedToday} replied · ${sc.pendingReplies} pending` }),
          el('div', { class: 'mp-actions', style: 'margin-top:6px' }, [
            el('button', {
              class: 'mp-btn primary',
              text: 'Send Recap to Teams',
              onClick: () => {
                sendMsg({ type: C.MSG.GOAL_SEND_RECAP }, (res) => {
                  showNotice(res?.ok ? 'Sent recap to Teams!' : (res?.data?.error || 'Teams recap failed'));
                });
              },
            }),
            sc.yesterdayPendingCount > 0 ? el('button', {
              class: 'mp-btn',
              text: `Carry over (${sc.yesterdayPendingCount})`,
              onClick: () => {
                sendMsg({ type: C.MSG.GOAL_CARRY_OVER }, (res) => {
                  showNotice(res?.ok ? 'Carried over yesterday’s goals' : 'Carry-over failed');
                });
              },
            }) : null,
          ]),
        ]));

        const inputEl = el('input', {
          type: 'text',
          placeholder: 'Add a daily goal…',
          value: ui.goalDraft,
          style: 'flex:1;min-width:0;background:#1e293b;color:#f8fafc;border:1px solid rgba(148,163,184,.3);border-radius:7px;padding:6px 8px;font-size:11.5px;',
        });
        inputEl.addEventListener('input', (e) => { ui.goalDraft = e.target.value; });
        const submitGoal = () => {
          const text = (inputEl.value || '').trim();
          if (!text) return;
          ui.goalDraft = '';
          sendMsg({ type: C.MSG.GOAL_ADD, text }, (res) => {
            showNotice(res?.ok ? 'Goal added' : 'Failed to add goal');
          });
        };
        inputEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') submitGoal(); });

        body.appendChild(el('div', { style: 'display:flex;gap:6px;align-items:center;' }, [
          inputEl,
          el('button', { class: 'mp-btn primary', text: '+ Add', onClick: submitGoal }),
        ]));

        if (goals.length === 0) {
          body.appendChild(el('div', { class: 'mp-empty', text: 'No goals for today yet. Add one above or click +Goal on any work email!' }));
        } else {
          for (const g of goals) {
            body.appendChild(el('div', {
              class: `mp-card ${g.done ? '' : 'normal'}`,
              style: 'flex-direction:row;align-items:center;justify-content:space-between;gap:8px;',
            }, [
              el('button', {
                class: `mp-btn ${g.done ? 'done' : ''}`,
                text: g.done ? '✓' : '○',
                title: g.done ? 'Reopen goal' : 'Mark achieved',
                onClick: () => sendMsg({ type: C.MSG.GOAL_ACTION, goalId: g.id, action: 'toggle' }),
              }),
              el('span', {
                text: `${g.linkedEmailId ? '✉ ' : ''}${g.text}`,
                style: `flex:1;font-size:11.5px;${g.done ? 'text-decoration:line-through;color:#94a3b8;' : 'color:#f8fafc;'}`,
              }),
              el('button', {
                class: 'mp-btn',
                text: '×',
                title: 'Delete goal',
                onClick: () => sendMsg({ type: C.MSG.GOAL_ACTION, goalId: g.id, action: 'delete' }),
              }),
            ]));
          }
        }
      } else {
        let list = [];
        let mode = 'active';
        if (ui.activeTab === 'needsReply') {
          list = ui.state?.emails || [];
          mode = 'active';
        } else if (ui.activeTab === 'allUnread') {
          list = ui.state?.allUnread || [];
          mode = 'allUnread';
        } else if (ui.activeTab === 'filtered') {
          list = ui.state?.filtered || [];
          mode = 'filtered';
        } else {
          list = ui.state?.snoozed || [];
          mode = 'snoozed';
        }

        if (ui.profileFilter) {
          list = list.filter((e) => e.profileId === ui.profileFilter);
        }

        if (list.length === 0) {
          const emptyText = connStatus !== 'connected'
            ? 'Waiting for bridge connection…'
            : ui.activeTab === 'needsReply'
              ? 'All clear! No important work emails waiting on a reply.'
              : ui.activeTab === 'allUnread'
                ? 'No unread work emails right now.'
                : ui.activeTab === 'filtered'
                  ? 'No filtered noise emails yet.'
                  : 'No snoozed reminders.';
          body.appendChild(el('div', { class: 'mp-empty', text: emptyText }));
        } else {
          for (const email of list.slice(0, 40)) {
            body.appendChild(buildEmailCard(email, mode));
          }
        }
      }

      drawer.appendChild(body);

      if (ui.statusNotice) {
        drawer.appendChild(el('div', { class: 'mp-notice', text: ui.statusNotice }));
      }

      container.appendChild(drawer);
    }

    shadow.innerHTML = '';
    const styleEl = document.createElement('style');
    styleEl.textContent = STYLES;
    shadow.appendChild(styleEl);
    shadow.appendChild(container);
  }

  function loadInitialStorage() {
    try {
      chrome.storage.local.get(
        [C.STORAGE_KEYS.LOCAL_CONFIG, C.STORAGE_KEYS.STATE, C.STORAGE_KEYS.CONNECTION],
        (data) => {
          if (chrome.runtime.lastError) return;
          ui.localConfig = data[C.STORAGE_KEYS.LOCAL_CONFIG] || null;
          ui.state = data[C.STORAGE_KEYS.STATE] || null;
          ui.connection = data[C.STORAGE_KEYS.CONNECTION] || { status: 'unconfigured', message: '' };
          maybeShowToastFromState(ui.state);
          render();
        }
      );
    } catch (err) {
      if (isContextInvalidated(err)) cleanup();
    }
  }

  function mount() {
    const parent = document.documentElement || document.body;
    if (!parent) return;

    hostEl = document.createElement('div');
    hostEl.id = 'mailpulse-corner-root';
    shadow = hostEl.attachShadow({ mode: 'open' });
    parent.appendChild(hostEl);

    loadInitialStorage();
    sendMsg({ type: C.MSG.WIDGET_POLL });

    try {
      chrome.storage.onChanged.addListener((changes, areaName) => {
        if (areaName !== 'local') return;
        let touched = false;
        if (changes[C.STORAGE_KEYS.LOCAL_CONFIG]) {
          ui.localConfig = changes[C.STORAGE_KEYS.LOCAL_CONFIG].newValue || null;
          touched = true;
        }
        if (changes[C.STORAGE_KEYS.CONNECTION]) {
          ui.connection = changes[C.STORAGE_KEYS.CONNECTION].newValue || { status: 'unconfigured', message: '' };
          touched = true;
        }
        if (changes[C.STORAGE_KEYS.STATE]) {
          ui.state = changes[C.STORAGE_KEYS.STATE].newValue || null;
          maybeShowToastFromState(ui.state);
          touched = true;
        }
        if (touched) render();
      });
    } catch (err) {
      if (isContextInvalidated(err)) cleanup();
    }

    pollTimer = setInterval(() => {
      if (document.visibilityState === 'visible') {
        sendMsg({ type: C.MSG.WIDGET_POLL });
      }
    }, WIDGET_POLL_MS);

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && !stopped) {
        sendMsg({ type: C.MSG.WIDGET_POLL });
      }
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mount, { once: true });
  } else {
    mount();
  }
})();
