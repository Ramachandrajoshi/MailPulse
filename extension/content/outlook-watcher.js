(function () {
  'use strict';

  const hostLower = (window.location.hostname || '').toLowerCase();
  if (hostLower.endsWith('.mcas.ms')) {
    const titleLower = (document.title || '').toLowerCase();
    if (!hostLower.includes('outlook') && !titleLower.includes('outlook')) {
      return;
    }
  }

  if (window.__mailpulseWatcherActive) return;
  window.__mailpulseWatcherActive = true;

  const C = globalThis.MailPulseConstants;
  const P = globalThis.MailPulseParser;
  if (!C || !P) {
    window.__mailpulseWatcherActive = false;
    return;
  }

  const DEBOUNCE_MS = 1500;
  const PERIODIC_MS = 20000;
  const MAX_ROWS = 40;

  const localeDateOrder = (() => {
    try {
      const parts = new Intl.DateTimeFormat().formatToParts(new Date(2026, 0, 25));
      const dayIdx = parts.findIndex((p) => p.type === 'day');
      const monthIdx = parts.findIndex((p) => p.type === 'month');
      return dayIdx !== -1 && monthIdx !== -1 && dayIdx < monthIdx ? 'DMY' : 'MDY';
    } catch {
      return 'MDY';
    }
  })();

  let observer = null;
  let observedRoot = null;
  let periodicTimer = null;
  let debounceTimer = null;
  let stopped = false;
  let deferredWhileComposing = false;
  let lastPayloadSig = '';
  let lastHeartbeatAt = 0;
  let lastReadingPaneSig = '';
  let lastReadingPane = null;

  function computeReadingPaneSig(doc) {
    const pane =
      doc.querySelector('[aria-label*="Reading Pane" i]') ||
      doc.querySelector('[data-app-section="ReadingPane"]') ||
      doc.querySelector('[role="main"] [role="document"]');
    if (!pane) return 'none';
    const selectedRow =
      doc.querySelector('[data-convid][aria-selected="true"]') ||
      doc.querySelector('[role="option"][aria-selected="true"][data-convid]') ||
      doc.querySelector('[role="listbox"] [role="option"][aria-selected="true"]');
    const convId = selectedRow ? String(selectedRow.getAttribute('data-convid') || '').trim() : '';
    const selKey = convId || (selectedRow ? String(selectedRow.getAttribute('aria-label') || '').slice(0, 60) : '');
    const textLen = String(pane.textContent || '').length;
    const childCount = pane.childElementCount ?? (pane.children ? pane.children.length : 0);
    const bodyCount = typeof pane.querySelectorAll === 'function'
      ? pane.querySelectorAll('[aria-label="Message body" i], [role="document"]').length
      : 0;
    return `${selKey}|${textLen}|${childCount}|${bodyCount}`;
  }

  function findObserveRoot() {
    return (
      document.querySelector('[role="main"]') ||
      document.querySelector('#MainModule') ||
      document.querySelector('[data-app-section="MailModule"]') ||
      document.body
    );
  }

  function isComposingReply() {
    const active = document.activeElement;
    if (!active) return false;
    if (active.isContentEditable) return true;
    const attr = typeof active.getAttribute === 'function'
      ? String(active.getAttribute('contenteditable') || '').toLowerCase()
      : '';
    if (attr === 'true' || attr === '') {
      if (typeof active.hasAttribute === 'function' && active.hasAttribute('contenteditable')) return true;
    }
    if (typeof active.closest === 'function' && active.closest('[contenteditable="true"]')) {
      return true;
    }
    return false;
  }

  function attachObserver() {
    if (!observer || !document.body) return;
    const target = findObserveRoot();
    if (!target) return;
    if (observedRoot === target && observedRoot.isConnected !== false) return;
    try {
      observer.disconnect();
    } catch {}
    observer.observe(target, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['aria-label', 'aria-selected', 'data-is-unread'],
    });
    observedRoot = target;
  }

  function onFocusOut() {
    if (!deferredWhileComposing || stopped) return;
    setTimeout(() => {
      if (!stopped && deferredWhileComposing && !isComposingReply()) {
        deferredWhileComposing = false;
        scheduleDebouncedScan();
      }
    }, 50);
  }

  function isContextInvalidated(err) {
    const msg = String(err?.message || err || '');
    return msg.includes('Extension context invalidated') || msg.includes('context invalidated');
  }

  function cleanup() {
    stopped = true;
    window.__mailpulseWatcherActive = false;
    if (observer) {
      try { observer.disconnect(); } catch {}
      observer = null;
      observedRoot = null;
    }
    try { document.removeEventListener('focusout', onFocusOut, true); } catch {}
    if (periodicTimer) {
      clearInterval(periodicTimer);
      periodicTimer = null;
    }
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
  }

  function safeSendMessage(message) {
    if (stopped) return;
    try {
      if (!chrome?.runtime?.id) {
        cleanup();
        return;
      }
      chrome.runtime.sendMessage(message, (response) => {
        if (chrome.runtime.lastError) {
          if (isContextInvalidated(chrome.runtime.lastError.message)) {
            cleanup();
          }
          return;
        }
        if (response && response.focusEmail) {
          focusEmailInDom(response.focusEmail);
        }
      });
    } catch (err) {
      if (isContextInvalidated(err)) {
        cleanup();
      }
    }
  }

  function focusEmailInDom(convId) {
    if (!convId) return false;
    const rows = document.querySelectorAll('[data-convid]');
    for (const row of rows) {
      if (row.getAttribute('data-convid') === convId) {
        try {
          row.scrollIntoView({ behavior: 'smooth', block: 'center' });
          row.click();
          const prevOutline = row.style.outline;
          row.style.outline = '2px solid #6366f1';
          setTimeout(() => {
            row.style.outline = prevOutline;
          }, 2200);
          return true;
        } catch {
          return false;
        }
      }
    }
    return false;
  }

  function scanAndSend(force = false) {
    if (stopped || !document.body) return;
    attachObserver();
    if (!force && isComposingReply()) {
      deferredWhileComposing = true;
      return;
    }
    deferredWhileComposing = false;
    const now = Date.now();
    const folderInfo = P.detectActiveFolder(document);
    const accountInfo = P.detectAccountInfo(document);
    const messages = folderInfo.isInboxLike ? P.extractMessagesFromDocument(document, MAX_ROWS) : [];
    let readingPane = null;
    if (folderInfo.isInboxLike) {
      const rpSig = computeReadingPaneSig(document);
      if (!force && rpSig === lastReadingPaneSig) {
        readingPane = lastReadingPane;
      } else {
        readingPane = rpSig === 'none' ? null : P.extractReadingPane(document);
        lastReadingPaneSig = rpSig;
        lastReadingPane = readingPane;
      }
    } else {
      lastReadingPaneSig = '';
      lastReadingPane = null;
    }

    // Lightweight signature to avoid spamming identical DOM scans every 1.5s
    const sig = [
      folderInfo.folderName,
      folderInfo.isInboxLike ? '1' : '0',
      accountInfo.accountEmail,
      accountInfo.accountName || '',
      readingPane
        ? [
            readingPane.convId,
            readingPane.recipientRole || 'unknown',
            (readingPane.toRecipients || []).length,
            (readingPane.ccRecipients || []).length,
            readingPane.userReplied ? 1 : 0,
            readingPane.threadHasUserReply ? 1 : 0,
            (readingPane.threadContext || '').length,
            (readingPane.bodyExcerpt || '').length,
            (readingPane.latestBodyExcerpt || '').length,
            P.stableHash(readingPane.latestBodyExcerpt || ''),
          ].join(':')
        : '',
      messages.map((m) => `${m.convId}:${m.unread ? 1 : 0}${m.flagged ? 1 : 0}${m.replied ? 1 : 0}${m.highImportance ? 1 : 0}${m.recipientRole === 'cc' ? 'c' : ''}${m.timeText}`).join('|'),
    ].join('||');

    if (!force && sig === lastPayloadSig && (now - lastHeartbeatAt) < PERIODIC_MS) {
      return;
    }

    lastPayloadSig = sig;
    lastHeartbeatAt = now;

    safeSendMessage({
      type: C.MSG.OUTLOOK_BATCH,
      payload: {
        host: window.location.hostname,
        url: window.location.href,
        folder: folderInfo.folderName,
        watchingInbox: folderInfo.isInboxLike,
        accountEmail: accountInfo.accountEmail,
        accountName: accountInfo.accountName,
        localeDateOrder,
        messages,
        readingPane,
        scannedAt: now,
      },
    });
  }

  function scheduleDebouncedScan() {
    if (stopped) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      scanAndSend(false);
    }, DEBOUNCE_MS);
  }

  function start() {
    if (!document.body) {
      window.addEventListener('DOMContentLoaded', start, { once: true });
      return;
    }

    // Initial scan quickly after load or programmatic injection, then again as SPA settles
    setTimeout(() => scanAndSend(true), 800);
    setTimeout(() => scanAndSend(false), 2500);
    setTimeout(() => scanAndSend(false), 6000);

    observer = new MutationObserver(() => {
      if (isComposingReply()) {
        deferredWhileComposing = true;
        return;
      }
      scheduleDebouncedScan();
    });
    attachObserver();
    document.addEventListener('focusout', onFocusOut, true);

    periodicTimer = setInterval(() => {
      scanAndSend(false);
    }, PERIODIC_MS);

    try {
      chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
        if (!message || !message.type) return false;
        if (message.type === C.MSG.TRIGGER_SCAN) {
          scanAndSend(true);
          sendResponse({ ok: true });
          return false;
        }
        if (message.type === C.MSG.FOCUS_EMAIL) {
          const ok = focusEmailInDom(message.convId);
          sendResponse({ ok });
          return false;
        }
        return false;
      });
    } catch (err) {
      if (isContextInvalidated(err)) cleanup();
    }
  }

  start();
})();
