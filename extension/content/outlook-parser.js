(function (root) {
  'use strict';

  const NON_INBOX_FOLDERS = [
    'sent items',
    'sent mail',
    'sent',
    'drafts',
    'deleted items',
    'deleted',
    'trash',
    'bin',
    'junk email',
    'junk',
    'spam',
    'archive',
    'outbox',
    'snoozed',
    'scheduled',
    'notes',
    'conversation history',
    'sync issues',
    'rss feeds',
    'clutter',
  ];

  const SKIP_TAGS = new Set(['BUTTON', 'SVG', 'PATH', 'STYLE', 'SCRIPT', 'NOSCRIPT', 'INPUT', 'SELECT', 'TEXTAREA']);
  const TIME_TOKEN_RE = /^(?:just now|\d{1,2}:\d{2}(?:\s?[ap]m)?|(?:mon|tue|wed|thu|fri|sat|sun)(?:day)?(?:\s+\d{1,2}:\d{2}(?:\s?[ap]m)?)?|(?:mon|tue|wed|thu|fri|sat|sun)(?:day)?\s+\d{1,2}\/\d{1,2}(?:\/\d{2,4})?|\d{1,2}\/\d{1,2}(?:\/\d{2,4})?|\d{1,2}[.-]\d{1,2}[.-]\d{2,4}|\d{4}-\d{2}-\d{2}|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\s+\d{1,2}(?:,?\s+\d{2,4})?|\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*(?:\s+\d{2,4})?|yesterday|\d{1,2}\s?(?:m|h|d|min|hr)\s+ago)$/i;
  const EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i;
  const ARIA_SKIP_WORDS = /^(?:unread|collapsed|expanded|flagged|has attachments?|replied|forwarded|high importance|important|pinned|external|mentioned|selected)$/i;
  const KNOWN_CATEGORIES = new Set([
    'promotions',
    'updates',
    'social',
    'forums',
    'newsletters',
    'newsletter',
    'purchases',
    'travel',
    'advertising',
    'marketing',
    'finance',
    'other',
  ]);
  const ATTACHMENT_EXT_RE = /\.(pdf|docx?|xlsx?|pptx?|png|jpe?g|gif|zip|rar|7z|csv|txt|mp4|msg|eml)$/i;
  const FILE_SIZE_RE = /^\d+(?:\.\d+)?\s*(?:B|KB|MB|GB)$/i;

  function cleanText(text) {
    return String(text || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
  }

  function stableHash(str) {
    let h = 2166136261;
    const s = String(str || '');
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return `fp_${(h >>> 0).toString(16)}`;
  }

  function getAttr(el, name) {
    if (!el || typeof el.getAttribute !== 'function') return '';
    return String(el.getAttribute(name) || '');
  }

  function queryOne(rootEl, selector) {
    if (!rootEl || typeof rootEl.querySelector !== 'function') return null;
    try {
      return rootEl.querySelector(selector);
    } catch {
      return null;
    }
  }

  function queryAll(rootEl, selector) {
    if (!rootEl || typeof rootEl.querySelectorAll !== 'function') return [];
    try {
      return Array.from(rootEl.querySelectorAll(selector));
    } catch {
      return [];
    }
  }

  function normalizeFolderLabel(raw) {
    const cleaned = cleanText(raw);
    if (!cleaned) return '';
    // Strip trailing unread count numbers (e.g. "Inbox 12", "Inbox (5)", "Sent Items 2 unread")
    return cleaned
      .replace(/\s+\d+\s*(unread|selected|total)?$/i, '')
      .replace(/\s*\(\d+\)\s*$/, '')
      .trim();
  }

  function isNonInboxFolderName(name) {
    const lower = String(name || '').toLowerCase().trim();
    if (!lower) return false;
    return NON_INBOX_FOLDERS.some((bad) => lower === bad || lower.startsWith(`${bad} `));
  }

  function detectActiveFolder(doc) {
    if (!doc) return { folderName: '', isInboxLike: true };

    // 1. Check Outlook left-rail selected treeitem
    const selectedItems = queryAll(doc, '[role="treeitem"][aria-selected="true"]');
    for (const item of selectedItems) {
      const aria = normalizeFolderLabel(getAttr(item, 'aria-label'));
      const text = normalizeFolderLabel(item.textContent);
      const label = aria || text;
      if (!label) continue;
      const lower = label.toLowerCase();
      if (lower.includes('inbox') || lower === 'focused' || lower === 'other') {
        return { folderName: 'Inbox', isInboxLike: true };
      }
      if (isNonInboxFolderName(label)) {
        return { folderName: label, isInboxLike: false };
      }
      return { folderName: label, isInboxLike: true };
    }

    // 2. Fallback: Outlook tab/document title e.g. "Mail - Sent Items - Outlook" or "Inbox - user@company.com - Outlook"
    const title = cleanText(doc.title || '');
    if (title) {
      const parts = title.split(/\s+[-–—]\s+/);
      for (const p of parts) {
        const lower = p.toLowerCase();
        if (lower.includes('inbox')) {
          return { folderName: 'Inbox', isInboxLike: true };
        }
        if (isNonInboxFolderName(p)) {
          return { folderName: p, isInboxLike: false };
        }
      }
    }

    // 3. Check Focused/Other tab button if present — implies Inbox
    const focusedTab = queryOne(doc, '[role="tab"][aria-selected="true"]');
    if (focusedTab) {
      const tabText = cleanText(focusedTab.textContent || getAttr(focusedTab, 'aria-label')).toLowerCase();
      if (tabText === 'focused' || tabText === 'other') {
        return { folderName: `Inbox (${tabText})`, isInboxLike: true };
      }
    }

    return { folderName: 'Inbox', isInboxLike: true };
  }

  function detectAccountInfo(doc) {
    if (!doc) return { accountEmail: '', accountName: '' };

    const candidates = [
      queryOne(doc, '#O365_MainLink_Me'),
      queryOne(doc, '[aria-label*="Account manager" i]'),
      queryOne(doc, '[id*="mectrl"]'),
      queryOne(doc, '#meInitialsButton'),
    ].filter(Boolean);

    let accountEmail = '';
    let accountName = '';

    for (const el of candidates) {
      const combined = cleanText(`${getAttr(el, 'aria-label')} ${getAttr(el, 'title')} ${el.textContent || ''}`);
      if (!combined) continue;
      const emailMatch = combined.match(EMAIL_RE);
      if (emailMatch && !accountEmail) {
        accountEmail = emailMatch[0].toLowerCase();
      }
      // Common M365 format: "Account manager for Jane Doe"
      const nameMatch = combined.match(/account manager for\s+([^,(]+?)(?:\s*\(|\s*,|$)/i);
      if (nameMatch && !accountName) {
        accountName = cleanText(nameMatch[1]);
      }
    }

    if (!accountEmail && doc.title) {
      const match = String(doc.title).match(EMAIL_RE);
      if (match) accountEmail = match[0].toLowerCase();
    }

    return { accountEmail, accountName };
  }

  function shouldSkipElement(el) {
    if (!el) return true;
    const tag = String(el.tagName || '').toUpperCase();
    if (SKIP_TAGS.has(tag)) return true;
    const role = getAttr(el, 'role').toLowerCase();
    if (role === 'button' || role === 'checkbox' || role === 'menuitem' || role === 'toolbar') return true;
    if (getAttr(el, 'aria-hidden').toLowerCase() === 'true') return true;
    return false;
  }

  function collectVisibleTextTokens(rootEl) {
    const tokens = [];
    const seen = new Set();

    function pushToken(text) {
      const cleaned = cleanText(text);
      if (!cleaned) return;
      if (cleaned.length <= 1 && !/\d/.test(cleaned)) return;
      // Skip common hover-action / checkbox aria leaks
      if (/^(select a conversation|delete|flag|unflag|archive|pin|unpin|mark as read|mark as unread|keep this message)$/i.test(cleaned)) {
        return;
      }
      if (!seen.has(cleaned)) {
        seen.add(cleaned);
        tokens.push(cleaned);
      }
    }

    function walk(node) {
      if (!node) return;
      // Text node (nodeType === 3)
      if (node.nodeType === 3) {
        pushToken(node.nodeValue || node.textContent || '');
        return;
      }
      // Element node (nodeType === 1)
      if (node.nodeType === 1) {
        if (shouldSkipElement(node)) return;
        const children = node.childNodes || [];
        if (children.length === 0) {
          pushToken(node.textContent || '');
          return;
        }
        for (let i = 0; i < children.length; i++) {
          walk(children[i]);
        }
      }
    }

    walk(rootEl);
    return tokens;
  }

  function getClosest(el, selector) {
    if (!el || typeof el.closest !== 'function') return null;
    try {
      return el.closest(selector);
    } catch {
      return null;
    }
  }

  function hasBoldHeaderSpan(row) {
    if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') {
      return false;
    }
    const spans = queryAll(row, 'span');
    let checked = 0;
    for (const sp of spans) {
      if (checked >= 8) break;
      if (shouldSkipElement(sp)) continue;
      if (getClosest(sp, 'button, [role="button"], [role="checkbox"], [aria-hidden="true"]')) continue;
      const txt = cleanText(sp.textContent || '');
      if (txt.length < 2) continue;
      checked += 1;
      try {
        const fw = window.getComputedStyle(sp).fontWeight;
        const num = fw === 'bold' ? 700 : Number(fw);
        if (Number.isFinite(num) && num >= 600) {
          return true;
        }
      } catch {
        // Ignore style lookup errors
      }
    }
    return false;
  }

  function parseFlagsFromRow(row, ariaLabel) {
    const lowerAria = ariaLabel.toLowerCase();
    // Strip "mark as unread" / "mark unread" action phrases so read messages don't false-positive as unread
    const sanitizedAria = lowerAria.replace(/\bmark\s+(?:as\s+)?unread\b/g, '');
    const hasChild = (sel) => Boolean(queryOne(row, sel));

    // Unread detection (ordered from strongest signals to visual bold fallback)
    const readAttr = getAttr(row, 'data-is-unread').toLowerCase();
    const hasExplicitUnread = /\bunread\b/.test(sanitizedAria) ||
      readAttr === 'true' ||
      hasChild('[data-is-unread="true"]') ||
      hasChild('[aria-label="Unread" i], [title="Unread" i]') ||
      hasChild('[aria-label="Mark as read" i], [title="Mark as read" i]');

    const hasExplicitRead = !hasExplicitUnread && (
      readAttr === 'false' ||
      hasChild('[data-is-unread="false"]') ||
      hasChild('[aria-label="Mark as unread" i], [title="Mark as unread" i]')
    );

    let unread = false;
    if (hasExplicitUnread) {
      unread = true;
    } else if (hasExplicitRead) {
      unread = false;
    } else if (hasBoldHeaderSpan(row)) {
      unread = true;
    }

    // Flagged detection (ignore "unflagged" / "not flagged")
    const flagged = (/\bflagged\b/.test(lowerAria) && !/\b(unflagged|not flagged)\b/.test(lowerAria)) ||
      hasChild('[aria-label*="Flagged" i], [title*="Flagged" i], [data-icon-name="FlagSolid"]');

    // High importance detection
    const highImportance = /\bhigh importance\b/.test(lowerAria) ||
      hasChild('[aria-label*="High importance" i], [title*="High importance" i], [data-icon-name="Important"]');

    // @Mentioned detection
    const mentioned = /\bmentioned\b/.test(lowerAria) ||
      hasChild('[aria-label*="mentioned you" i], [title*="mentioned" i], [data-icon-name="Accounts"]');

    // Attachments detection
    const hasAttachments = /\bhas attachments?\b|\battachment\b/.test(lowerAria) ||
      hasChild('[aria-label*="attachment" i], [data-icon-name="Attach"]');

    // Replied detection (ignore interactive buttons like "Reply" / "Reply all")
    const repliedLabelHit = queryAll(row, '[aria-label*="replied" i], [title*="replied" i]').some((n) => {
      if (shouldSkipElement(n)) return false;
      if (getClosest(n, 'button, [role="button"], [role="checkbox"], [role="menuitem"], [role="toolbar"]')) return false;
      return true;
    });
    const replied = /\b(?:you\s+)?replied\b/i.test(lowerAria) ||
      hasChild('[aria-label*="You replied" i], [title*="You replied" i], [data-icon-name="MailReply"], [data-icon-name="MailReplyAll"], [data-icon-name="ArrowReply"], [data-icon-name="ArrowReplyAll"]') ||
      repliedLabelHit;

    return {
      unread,
      flagged,
      highImportance,
      mentioned,
      hasAttachments,
      replied,
    };
  }

  function parseSenderEmailFromRow(row) {
    const emailEl = queryOne(row, '[title*="@"], [aria-label*="@"]');
    if (emailEl) {
      const m = `${getAttr(emailEl, 'title')} ${getAttr(emailEl, 'aria-label')}`.match(EMAIL_RE);
      if (m) return m[0].toLowerCase();
    }
    const ownText = `${getAttr(row, 'aria-label')} ${getAttr(row, 'title')}`;
    const m2 = ownText.match(EMAIL_RE);
    return m2 ? m2[0].toLowerCase() : '';
  }

  function parseFieldsFromAriaFallback(ariaLabel) {
    const cleaned = cleanText(ariaLabel);
    if (!cleaned) return { sender: '', subject: '', timeText: '', preview: '' };

    // Remove leading status adjectives Outlook prepends ("Unread Flagged Has attachments External Jane Doe Subject ...")
    let parts = cleaned.split(/\s{2,}|\s+\|\s+/).map((p) => p.trim()).filter(Boolean);
    if (parts.length === 1) {
      // Fall back to stripping known leading tokens
      let rest = cleaned;
      const prefixRe = /^(?:unread|collapsed|expanded|flagged|unflagged|has attachments?|replied|forwarded|high importance|important|pinned|external|mentioned|selected)\b[,;\s]*/i;
      while (prefixRe.test(rest)) {
        rest = rest.replace(prefixRe, '').trim();
      }
      parts = [rest];
    }

    const filtered = parts.filter((p) => !ARIA_SKIP_WORDS.test(p));
    let timeText = '';
    const nonTime = [];
    for (const p of filtered) {
      if (!timeText && TIME_TOKEN_RE.test(p)) {
        timeText = p;
      } else {
        nonTime.push(p);
      }
    }

    return {
      sender: nonTime[0] || '',
      subject: nonTime[1] || '',
      preview: nonTime.slice(2).join(' '),
      timeText,
    };
  }

  function collectCombinedAriaLabel(row) {
    const parts = [];
    const seen = new Set();
    const push = (val) => {
      const cleaned = cleanText(val);
      if (cleaned && !seen.has(cleaned)) {
        seen.add(cleaned);
        parts.push(cleaned);
      }
    };

    push(getAttr(row, 'aria-label'));
    const parentOpt = getClosest(row, '[role="option"]');
    if (parentOpt && parentOpt !== row) {
      push(getAttr(parentOpt, 'aria-label'));
    }
    const childOpt = queryOne(row, '[role="option"][aria-label]');
    if (childOpt) {
      push(getAttr(childOpt, 'aria-label'));
    } else if (parts.length === 0) {
      const innerLabeled = queryAll(row, '[aria-label]').find((n) => cleanText(getAttr(n, 'aria-label')).length > 15 && !shouldSkipElement(n));
      if (innerLabeled) push(getAttr(innerLabeled, 'aria-label'));
    }
    return parts.join(' ');
  }

  function resolveConvId(row, sender, subject, timeText) {
    let convId = cleanText(getAttr(row, 'data-convid'));
    if (!convId) {
      const inner = queryOne(row, '[data-convid]');
      if (inner) convId = cleanText(getAttr(inner, 'data-convid'));
    }
    if (!convId) {
      const outer = getClosest(row, '[data-convid]');
      if (outer) convId = cleanText(getAttr(outer, 'data-convid'));
    }
    if (!convId) {
      convId = stableHash(`${sender}|${subject}|${timeText}`);
    }
    return convId;
  }

  function extractCategoriesFromRow(row, rawTokens) {
    const categories = [];
    const seen = new Set();
    const addCat = (c) => {
      const cleaned = cleanText(c);
      const lower = cleaned.toLowerCase();
      if (cleaned && !seen.has(lower)) {
        seen.add(lower);
        categories.push(cleaned);
      }
    };

    const catNodes = queryAll(row, '[aria-label*="Category" i], [title*="Category" i]');
    for (const node of catNodes) {
      const txt = cleanText(node.textContent || getAttr(node, 'aria-label').replace(/category[:\s]*/i, ''));
      if (txt && txt.length <= 24) addCat(txt);
    }

    const filteredTokens = [];
    for (let i = 0; i < rawTokens.length; i++) {
      const tok = rawTokens[i];
      const lower = tok.toLowerCase();
      if (i <= 2 && KNOWN_CATEGORIES.has(lower) && rawTokens.length >= 3) {
        addCat(tok);
        continue;
      }
      filteredTokens.push(tok);
    }

    return { categories, filteredTokens };
  }

  function isAttachmentPillRow(sender, subject, preview) {
    const s = cleanText(sender);
    const subj = cleanText(subject);
    if (ATTACHMENT_EXT_RE.test(s) && FILE_SIZE_RE.test(subj)) {
      return true;
    }
    if (ATTACHMENT_EXT_RE.test(s) && !preview && FILE_SIZE_RE.test(subj)) {
      return true;
    }
    return false;
  }

  function extractTimeTitleFromRow(row, timeText) {
    const cleanTime = cleanText(timeText);
    const candidates = queryAll(row, 'time, span[title], span[aria-label], div[title]');
    let fallbackTitle = '';

    for (const node of candidates) {
      if (shouldSkipElement(node)) continue;
      if (getClosest(node, 'button, [role="button"], [role="checkbox"], [role="menuitem"], [role="toolbar"]')) continue;
      const tag = String(node.tagName || '').toUpperCase();
      const dtAttr = tag === 'TIME' ? cleanText(getAttr(node, 'datetime')) : '';
      if (dtAttr) return dtAttr;

      const title = cleanText(getAttr(node, 'title') || getAttr(node, 'aria-label'));
      if (!title || title.length <= cleanTime.length) continue;

      const nodeText = cleanText(node.textContent || '');
      if (cleanTime && nodeText === cleanTime) {
        return title;
      }
      if (!fallbackTitle && tag === 'TIME') {
        fallbackTitle = title;
      }
    }
    return fallbackTitle;
  }

  function parseRow(row) {
    const ariaLabel = collectCombinedAriaLabel(row);
    const flags = parseFlagsFromRow(row, ariaLabel);
    const senderEmail = parseSenderEmailFromRow(row);
    const tokens = collectVisibleTextTokens(row);

    let sender = '';
    let subject = '';
    let timeText = '';
    let previewParts = [];

    // Filter out pure status badges or sender initial circles (2 uppercase letters like "SC")
    const baseTokens = tokens.filter((t, idx) => {
      if (idx === 0 && /^[A-Z]{1,2}$/.test(t) && tokens.length >= 3) return false;
      if (ARIA_SKIP_WORDS.test(t)) return false;
      return true;
    });

    // Extract leading Outlook category chips (e.g. "Promotions", "Updates", "Social")
    const { categories, filteredTokens: contentTokens } = extractCategoriesFromRow(row, baseTokens);

    const nonTimeTokens = [];
    for (const tok of contentTokens) {
      if (!timeText && TIME_TOKEN_RE.test(tok)) {
        timeText = tok;
      } else if (!senderEmail && EMAIL_RE.test(tok)) {
        nonTimeTokens.push(tok);
      } else {
        nonTimeTokens.push(tok);
      }
    }

    if (nonTimeTokens.length >= 1) sender = nonTimeTokens[0];
    if (nonTimeTokens.length >= 2) subject = nonTimeTokens[1];
    if (nonTimeTokens.length >= 3) previewParts = nonTimeTokens.slice(2);

    // Fallback to aria-label if visible DOM tokens are sparse
    if (!sender || !subject) {
      const fallback = parseFieldsFromAriaFallback(ariaLabel);
      if (!sender) sender = fallback.sender;
      if (!subject) subject = fallback.subject;
      if (!timeText) timeText = fallback.timeText;
      if (previewParts.length === 0 && fallback.preview) previewParts = [fallback.preview];
    }

    const preview = cleanText(previewParts.join(' ')).slice(0, 400);
    if (!sender && !subject && !preview) return null;
    if (isAttachmentPillRow(sender, subject, preview)) return null;

    const cleanTimeText = cleanText(timeText).slice(0, 48);
    const timeTitle = cleanText(extractTimeTitleFromRow(row, cleanTimeText)).slice(0, 80);
    const convId = resolveConvId(row, sender, subject, cleanTimeText);

    return {
      convId,
      sender: cleanText(sender).slice(0, 120) || 'Unknown sender',
      senderEmail,
      subject: cleanText(subject).slice(0, 240) || '(No subject)',
      preview,
      timeText: cleanTimeText,
      timeTitle,
      categories,
      ...flags,
    };
  }

  function isNestedRow(el) {
    if (!el || typeof el.parentElement === 'object' && el.parentElement === null) {
      // Fall through if parentElement is not tracked in minimal mocks
    }
    if (!el || typeof el.closest !== 'function') return false;
    const parent = el.parentElement;
    if (!parent || typeof parent.closest !== 'function') return false;
    return Boolean(parent.closest('[role="option"], [data-convid]'));
  }

  function extractMessagesFromDocument(doc, maxRows = 40) {
    if (!doc) return [];
    const optionRows = queryAll(doc, '[role="listbox"] [role="option"]');
    const convRows = queryAll(doc, '[data-convid]');

    // Prefer [role="listbox"] [role="option"] (which usually holds the full aria-label),
    // skip any [role="option"] nested inside another row (e.g. inline attachment pills),
    // and include any [data-convid] elements not already covered by an option row.
    const candidateRows = [];
    const seenNodes = new Set();
    for (const opt of optionRows) {
      if (isNestedRow(opt)) continue;
      if (!seenNodes.has(opt)) {
        seenNodes.add(opt);
        candidateRows.push(opt);
      }
    }
    for (const cr of convRows) {
      const enclosingOpt = getClosest(cr, '[role="option"]');
      const target = enclosingOpt && !isNestedRow(enclosingOpt) ? enclosingOpt : cr;
      if (target !== enclosingOpt && isNestedRow(target)) continue;
      if (!seenNodes.has(target)) {
        seenNodes.add(target);
        candidateRows.push(target);
      }
    }

    const results = [];
    const seenIds = new Set();
    for (let i = 0; i < candidateRows.length && results.length < maxRows; i++) {
      const parsed = parseRow(candidateRows[i]);
      if (!parsed) continue;
      if (seenIds.has(parsed.convId)) continue;
      seenIds.add(parsed.convId);
      results.push(parsed);
    }
    return results;
  }

  function extractReadingPane(doc) {
    if (!doc) return null;
    const pane =
      queryOne(doc, '[aria-label*="Reading Pane" i]') ||
      queryOne(doc, '[data-app-section="ReadingPane"]') ||
      queryOne(doc, '[role="main"] [role="document"]');

    if (!pane) return null;

    const subjectEl =
      queryOne(pane, '[role="heading"][aria-level="2"]') ||
      queryOne(pane, '[role="heading"]') ||
      queryOne(pane, 'h1, h2');
    const bodyEl =
      queryOne(pane, '[aria-label="Message body" i]') ||
      queryOne(pane, '[role="document"]') ||
      pane;

    const subject = cleanText(subjectEl ? subjectEl.textContent : '');
    const rawBody = bodyEl ? String(bodyEl.innerText || bodyEl.textContent || '') : '';
    const bodyExcerpt = cleanText(rawBody).slice(0, 1500);
    if (!bodyExcerpt || bodyExcerpt.length < 20) return null;

    // Detect if reading pane shows that the user already replied (check rawBody and full pane since block textContent can concatenate without spaces)
    const paneText = cleanText(String(pane.innerText || pane.textContent || '')).toLowerCase();
    const userReplied = /\byou replied\s+(?:on|to this message)\b/i.test(bodyExcerpt) ||
      /you replied\s+(?:on|to this message)\b/i.test(paneText) ||
      Boolean(queryOne(pane, '[aria-label*="You replied" i], [title*="You replied" i]'));

    // Try to determine convId of the currently selected row
    const selectedRow =
      queryOne(doc, '[data-convid][aria-selected="true"]') ||
      queryOne(doc, '[role="option"][aria-selected="true"][data-convid]');
    const convId = selectedRow ? cleanText(getAttr(selectedRow, 'data-convid')) : '';

    return {
      convId,
      subject,
      bodyExcerpt,
      userReplied,
    };
  }

  const MailPulseParser = {
    detectActiveFolder,
    detectAccountInfo,
    extractMessagesFromDocument,
    extractReadingPane,
    parseRow,
    collectVisibleTextTokens,
    isNonInboxFolderName,
    cleanText,
    stableHash,
  };

  root.MailPulseParser = MailPulseParser;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = MailPulseParser;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
