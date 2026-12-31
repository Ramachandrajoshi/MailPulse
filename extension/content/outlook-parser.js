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

  function stripPuaGlyphs(text) {
    return String(text || '').replace(/[\uE000-\uF8FF]/g, ' ');
  }

  function cleanText(text) {
    return stripPuaGlyphs(text).replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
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
    // Strip PUA-stripped Outlook selection/item badges (e.g. "Sent Itemsselected", "Draftsselected[1]item", "Inbox 12 unread")
    return cleaned
      .replace(/\[\d+\]\s*items?/gi, '')
      .replace(/selected\s*$/i, '')
      .replace(/\s+\d+\s*(?:unread|selected|total|items?)?$/i, '')
      .replace(/\s*\(\d+\)\s*$/, '')
      .trim();
  }

  function isNonInboxFolderName(name) {
    const lower = normalizeFolderLabel(name).toLowerCase().trim();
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

  const COMMON_TLDS = new Set([
    'com', 'net', 'org', 'edu', 'gov', 'mil', 'io', 'co', 'in', 'uk', 'us', 'de',
    'fr', 'eu', 'au', 'ca', 'jp', 'sg', 'ae', 'sa', 'ai', 'cloud', 'microsoft',
    'info', 'biz', 'me', 'dev', 'app', 'tech', 'online', 'site', 'store',
  ]);

  const TLD_BOUNDARY_RE = new RegExp(
    `(\\.(?:${Array.from(COMMON_TLDS).join('|')}))([A-Z][a-zA-Z]*)`,
    'g'
  );

  const GLUED_TLD_RE = /^(com|net|org|edu|gov|mil|io|co|in|uk|us|de|fr|eu|au|ca|jp|sg|ae|sa|ai|info|biz|me|dev|app|tech|cloud|microsoft)(view|account|manage|signout|signin|sign|profile|settings|open|close|menu|details|button|outlook|office|mail|more|switch|help|support|available|busy|away|offline|status|notifications?|preferences?|edit|add|home|click|here)\w*$/i;

  function sanitizeEmail(raw) {
    if (typeof raw !== 'string') return '';
    let s = stripPuaGlyphs(raw).trim();
    if (!s) return '';

    // Split camelCase boundary right after a TLD (e.g. "alex@company.comView" -> "alex@company.com View")
    s = s.replace(TLD_BOUNDARY_RE, '$1 $2');

    // Pull the first email-like token
    const match = s.match(EMAIL_RE);
    if (!match) return '';

    let email = match[0].toLowerCase().trim();
    email = email.replace(/^[<("'[.,;:]+|[>)"'.,;:]+$/g, '');

    const atIdx = email.indexOf('@');
    if (atIdx <= 0 || atIdx !== email.lastIndexOf('@')) return '';

    let local = email.slice(0, atIdx);
    let domain = email.slice(atIdx + 1);
    if (!local || !domain || local.length > 64 || email.length > 120) return '';
    if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) return '';
    if (!/^[a-z0-9._%+-]+$/.test(local)) return '';
    if (domain.includes('..') || domain.startsWith('.') || domain.endsWith('.')) return '';

    const labels = domain.split('.');
    if (labels.length < 2) return '';

    let tld = labels[labels.length - 1];
    const glued = tld.match(GLUED_TLD_RE);
    if (glued) {
      tld = glued[1].toLowerCase();
      labels[labels.length - 1] = tld;
      domain = labels.join('.');
    }

    for (const label of labels) {
      if (!label || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) {
        return '';
      }
    }
    if (!COMMON_TLDS.has(tld) && !/^[a-z]{2,12}$/.test(tld)) {
      return '';
    }

    // Repair legacy duplicated-surname prefix corruption (e.g. "smithalex.smith@domain" -> "alex.smith@domain")
    const localParts = local.split('.');
    if (localParts.length === 2) {
      const [first, last] = localParts;
      if (last.length >= 3 && first.startsWith(last) && first.length >= last.length + 4) {
        const repairedFirst = first.slice(last.length);
        if (/^[a-z][a-z0-9_%+-]*$/.test(repairedFirst)) {
          local = `${repairedFirst}.${last}`;
        }
      }
    }

    return `${local}@${domain}`;
  }

  function collectTextWithSpaces(rootEl) {
    const parts = [];
    function walk(node) {
      if (!node) return;
      if (node.nodeType === 3) {
        const txt = cleanText(node.nodeValue || node.textContent || '');
        if (txt) parts.push(txt);
        return;
      }
      if (node.nodeType === 1) {
        const tag = String(node.tagName || '').toUpperCase();
        if (tag === 'STYLE' || tag === 'SCRIPT' || tag === 'NOSCRIPT' || tag === 'SVG' || tag === 'PATH') return;
        const children = node.childNodes || [];
        if (children.length === 0) {
          const txt = cleanText(node.textContent || '');
          if (txt) parts.push(txt);
          return;
        }
        for (let i = 0; i < children.length; i++) {
          walk(children[i]);
        }
      }
    }
    walk(rootEl);
    return cleanText(parts.join(' '));
  }

  function detectAccountInfo(doc) {
    if (!doc) return { accountEmail: '', accountName: '' };

    const selectors = [
      '#O365_MainLink_Me',
      '[aria-label*="Account manager" i]',
      '[aria-label*="Account profile" i]',
      '[aria-label*="Profile for" i]',
      '[id*="mectrl"]',
      '#meInitialsButton',
      '[data-testid*="mectrl"]',
      'img[alt*="@"]',
    ];
    const candidates = [];
    const seen = new Set();
    for (const sel of selectors) {
      for (const el of queryAll(doc, sel)) {
        if (!seen.has(el)) {
          seen.add(el);
          candidates.push(el);
        }
      }
    }

    let accountEmail = '';
    let accountName = '';

    for (const el of candidates) {
      const attrs = [getAttr(el, 'aria-label'), getAttr(el, 'title'), getAttr(el, 'alt')];
      for (const child of queryAll(el, '[aria-label], [title], img[alt]')) {
        attrs.push(getAttr(child, 'aria-label'), getAttr(child, 'title'), getAttr(child, 'alt'));
      }
      const textSpaced = collectTextWithSpaces(el);
      const chunks = [...attrs, textSpaced].map(cleanText).filter(Boolean);

      for (const chunk of chunks) {
        if (!accountEmail) {
          const e = sanitizeEmail(chunk);
          if (e) accountEmail = e;
        }
        if (!accountName) {
          // Common M365 format: "Account manager for Jane Doe (jane@company.com)"
          const m1 = chunk.match(/account manager for\s+([^,(|]+?)(?:\s*\(|\s*,|\s*\||$)/i);
          if (m1) {
            const candidate = cleanText(m1[1]);
            if (candidate && candidate.length >= 2 && !EMAIL_RE.test(candidate)) {
              accountName = candidate;
            }
          } else {
            const m2 = chunk.match(/account\s+for\s+([^,(|]+?)(?:\s*\(|\s*,|\s*\||$)/i);
            if (m2) {
              const candidate = cleanText(m2[1]);
              if (candidate && candidate.length >= 2 && !EMAIL_RE.test(candidate)) {
                accountName = candidate;
              }
            }
          }
        }
        if (!accountName) {
          // Format: "Jane Doe, jane@company.com" or "Jane Doe (jane@company.com)"
          const m3 = chunk.match(/^([A-Za-z][A-Za-z.'-]*(?:\s+[A-Za-z][A-Za-z.'-]*){1,3})\s*[,(]\s*[a-z0-9._%+-]+@/i);
          if (m3) {
            const candidate = cleanText(m3[1]);
            if (candidate && !/^(account manager|outlook|microsoft|profile)/i.test(candidate)) {
              accountName = candidate;
            }
          }
        }
      }
    }

    if (!accountEmail && doc.title) {
      const e = sanitizeEmail(String(doc.title));
      if (e) accountEmail = e;
    }

    if (!accountEmail) {
      const href = String(
        (doc.location && doc.location.href) ||
        (typeof window !== 'undefined' && window.location && window.location.href) ||
        ''
      );
      if (href) {
        let decoded = href;
        try { decoded = decodeURIComponent(href); } catch { /* ignore */ }
        const pathMatch = decoded.match(/\/mail\/([^/?#]+@[^/?#]+)/i);
        const hintMatch = decoded.match(/[?&]login_hint=([^&#]+)/i);
        const candidateUrlEmail = sanitizeEmail((pathMatch && pathMatch[1]) || (hintMatch && hintMatch[1]) || '');
        if (candidateUrlEmail) accountEmail = candidateUrlEmail;
      }
    }

    if (!accountName && doc.title) {
      const parts = cleanText(doc.title).split(/\s+[-–—]\s+/);
      for (const p of parts) {
        const part = cleanText(p);
        if (!part || EMAIL_RE.test(part)) continue;
        const lower = part.toLowerCase();
        if (
          lower === 'mail' ||
          lower === 'outlook' ||
          lower === 'inbox' ||
          lower === 'calendar' ||
          lower === 'focused' ||
          lower === 'other' ||
          isNonInboxFolderName(part)
        ) {
          continue;
        }
        if (/^[A-Za-z][A-Za-z.'-]*(?:\s+[A-Za-z][A-Za-z.'-]*){1,3}$/.test(part)) {
          accountName = part;
          break;
        }
      }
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

  function hasBoldHeaderSpan(row, boldClassCache = null) {
    const spans = queryAll(row, 'span');
    const canGetComputed = typeof window !== 'undefined' && typeof window.getComputedStyle === 'function';
    let uncachedChecked = 0;

    for (const sp of spans) {
      if (shouldSkipElement(sp)) continue;
      // Narrow to leaf text spans (skip wrapper spans with child elements)
      if (sp.children && sp.children.length > 0) continue;
      if (Array.isArray(sp.childNodes) && sp.childNodes.some((c) => c && c.nodeType === 1)) continue;
      if (getClosest(sp, 'button, [role="button"], [role="checkbox"], [aria-hidden="true"]')) continue;
      const txt = cleanText(sp.textContent || '');
      if (txt.length < 2 || TIME_TOKEN_RE.test(txt) || ARIA_SKIP_WORDS.test(txt)) continue;

      // Fast path: check inline style before getComputedStyle
      const inlineStyle = getAttr(sp, 'style');
      if (inlineStyle && /font-weight\s*:\s*(?:bold|[6-9]\d{2})/i.test(inlineStyle)) {
        return true;
      }

      if (!canGetComputed) continue;

      const cls = getAttr(sp, 'class').trim();
      if (cls && boldClassCache && boldClassCache.has(cls)) {
        if (boldClassCache.get(cls)) return true;
        continue;
      }

      if (uncachedChecked >= 4) break;
      uncachedChecked += 1;
      try {
        const fw = window.getComputedStyle(sp).fontWeight;
        const num = fw === 'bold' ? 700 : Number(fw);
        const isBold = Number.isFinite(num) && num >= 600;
        if (cls && boldClassCache) {
          boldClassCache.set(cls, isBold);
        }
        if (isBold) return true;
      } catch {
        // Ignore style lookup errors
      }
    }
    return false;
  }

  function parseFlagsFromRow(row, ariaLabel, boldClassCache = null) {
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
    } else if (hasBoldHeaderSpan(row, boldClassCache)) {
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

    const isCcRow =
      getAttr(row, 'data-is-cc').toLowerCase() === 'true' ||
      Boolean(queryOne(row, '[data-is-cc="true"], [aria-label="Cc" i], [title="Cc" i], [aria-label*="in Cc" i], [aria-label*="copied you" i]')) ||
      /\b(?:in\s+cc|cc['’]?d|cc\s+only|cc:\s*you)\b/i.test(ariaLabel);

    return {
      unread,
      flagged,
      highImportance,
      mentioned,
      hasAttachments,
      replied,
      recipientRole: isCcRow ? 'cc' : 'unknown',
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

  function isAttachmentPillRow(sender, subject) {
    return ATTACHMENT_EXT_RE.test(cleanText(sender)) && FILE_SIZE_RE.test(cleanText(subject));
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

  function parseRow(row, boldClassCache = null) {
    const ariaLabel = collectCombinedAriaLabel(row);
    const flags = parseFlagsFromRow(row, ariaLabel, boldClassCache);
    let senderEmail = sanitizeEmail(parseSenderEmailFromRow(row));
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
      } else {
        if (!senderEmail && EMAIL_RE.test(tok)) {
          senderEmail = sanitizeEmail(tok);
        }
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
    if (isAttachmentPillRow(sender, subject)) return null;

    const cleanTimeText = cleanText(timeText).slice(0, 48);
    const cleanSubject = cleanText(subject).slice(0, 240);
    const hasConvId = Boolean(
      cleanText(getAttr(row, 'data-convid')) ||
      queryOne(row, '[data-convid]') ||
      getClosest(row, '[data-convid]')
    );
    // Reject ghost rows scraped from non-mail listboxes (e.g. Reading Pane / compose recipient suggestions)
    if (!hasConvId && !cleanTimeText && !preview && (!cleanSubject || cleanSubject === '(No subject)')) {
      return null;
    }

    const timeTitle = cleanText(extractTimeTitleFromRow(row, cleanTimeText)).slice(0, 80);
    const convId = resolveConvId(row, sender, cleanSubject, cleanTimeText);

    return {
      convId,
      sender: cleanText(sender).slice(0, 120) || 'Unknown sender',
      senderEmail,
      subject: cleanSubject || '(No subject)',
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

  const EXCLUDED_OPTION_ANCESTORS = '[aria-label*="Reading Pane" i], [data-app-section="ReadingPane"], [role="dialog"], [role="menu"], [role="combobox"]';
  const PICKER_LISTBOX_LABEL_RE = /\b(?:recipients?|people|suggestions?|contacts?|to|cc|bcc|auto-?complete|picker)\b/i;

  function isExcludedListbox(lb) {
    if (!lb) return true;
    if (getClosest(lb, EXCLUDED_OPTION_ANCESTORS)) return true;
    const aria = cleanText(getAttr(lb, 'aria-label'));
    if (aria && !/message list/i.test(aria) && PICKER_LISTBOX_LABEL_RE.test(aria)) {
      return true;
    }
    return false;
  }

  function isExcludedOption(el) {
    if (!el) return true;
    if (getClosest(el, EXCLUDED_OPTION_ANCESTORS)) return true;
    const lb = getClosest(el, '[role="listbox"]');
    if (lb && isExcludedListbox(lb)) return true;
    return false;
  }

  function extractMessagesFromDocument(doc, maxRows = 40) {
    if (!doc) return [];
    const listboxes = queryAll(doc, '[role="listbox"]').filter((lb) => !isExcludedListbox(lb));
    const mailListboxes = listboxes.filter(
      (lb) => Boolean(queryOne(lb, '[data-convid]')) || /message list/i.test(getAttr(lb, 'aria-label'))
    );
    const activeListboxes = mailListboxes.length > 0 ? mailListboxes : listboxes;

    const optionRows = [];
    for (const lb of activeListboxes) {
      for (const opt of queryAll(lb, '[role="option"]')) {
        optionRows.push(opt);
      }
    }
    const convRows = queryAll(doc, '[data-convid]').filter((cr) => !isExcludedOption(cr));

    // Prefer [role="listbox"] [role="option"] from message listboxes,
    // skip any [role="option"] nested inside another row or excluded pickers/reading pane,
    // and include any [data-convid] elements not already covered by an option row.
    const candidateRows = [];
    const seenNodes = new Set();
    for (const opt of optionRows) {
      if (isNestedRow(opt) || isExcludedOption(opt)) continue;
      if (!seenNodes.has(opt)) {
        seenNodes.add(opt);
        candidateRows.push(opt);
      }
    }
    for (const cr of convRows) {
      const enclosingOpt = getClosest(cr, '[role="option"]');
      const target = enclosingOpt && !isNestedRow(enclosingOpt) && !isExcludedOption(enclosingOpt) ? enclosingOpt : cr;
      if (target !== enclosingOpt && isNestedRow(target)) continue;
      if (!seenNodes.has(target)) {
        seenNodes.add(target);
        candidateRows.push(target);
      }
    }

    const results = [];
    const seenIds = new Set();
    const boldClassCache = new Map();
    for (let i = 0; i < candidateRows.length && results.length < maxRows; i++) {
      const parsed = parseRow(candidateRows[i], boldClassCache);
      if (!parsed) continue;
      if (seenIds.has(parsed.convId)) continue;
      seenIds.add(parsed.convId);
      results.push(parsed);
    }
    return results;
  }

  const BLOCK_TAGS = new Set(['DIV', 'P', 'BR', 'LI', 'TR', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'SECTION', 'ARTICLE', 'HEADER', 'FOOTER']);

  function isQuotedContainer(el) {
    if (!el || el.nodeType !== 1) return false;
    const tag = String(el.tagName || '').toUpperCase();
    if (tag === 'BLOCKQUOTE') return true;
    const id = getAttr(el, 'id').toLowerCase();
    if (id === 'divrplyfwdmsg' || id === 'appendonsend') return true;
    if (getAttr(el, 'data-is-quoted').toLowerCase() === 'true') return true;
    const cls = getAttr(el, 'class').toLowerCase();
    if (cls.includes('gmail_quote')) return true;
    return false;
  }

  function collectTextExcludingQuotes(rootEl) {
    const chunks = [];
    function pushNewline() {
      if (chunks.length > 0 && chunks[chunks.length - 1] !== '\n') {
        chunks.push('\n');
      }
    }
    function walk(node) {
      if (!node) return;
      if (node.nodeType === 3) {
        const val = String(node.nodeValue || node.textContent || '').replace(/\u00a0/g, ' ');
        if (val) chunks.push(val);
        return;
      }
      if (node.nodeType === 1) {
        if (shouldSkipElement(node) || isQuotedContainer(node)) return;
        const tag = String(node.tagName || '').toUpperCase();
        if (tag === 'BR') {
          pushNewline();
          return;
        }
        const isBlock = BLOCK_TAGS.has(tag);
        if (isBlock) pushNewline();
        const children = node.childNodes || [];
        if (children.length === 0) {
          const val = String(node.textContent || '').replace(/\u00a0/g, ' ');
          if (val) chunks.push(val);
        } else {
          for (let i = 0; i < children.length; i++) {
            walk(children[i]);
          }
        }
        if (isBlock) pushNewline();
      }
    }
    walk(rootEl);
    return chunks
      .join('')
      .split('\n')
      .map((line) => line.replace(/[ \t]+/g, ' ').trim())
      .filter(Boolean)
      .join('\n')
      .trim();
  }

  function isInsideNode(node, ancestor) {
    if (!node || !ancestor) return false;
    let cur = node;
    while (cur) {
      if (cur === ancestor) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  function splitRecipientString(raw) {
    const cleaned = String(raw || '').replace(/\u00a0/g, ' ').trim();
    if (!cleaned) return [];
    const out = [];
    let current = '';
    let inQuotes = false;
    let angleDepth = 0;
    for (let i = 0; i < cleaned.length; i++) {
      const ch = cleaned[i];
      if (ch === '"') inQuotes = !inQuotes;
      else if (ch === '<') angleDepth += 1;
      else if (ch === '>' && angleDepth > 0) angleDepth -= 1;
      if (!inQuotes && angleDepth === 0 && (ch === ';' || ch === ',')) {
        const piece = cleanText(current);
        if (piece) out.push(piece);
        current = '';
      } else {
        current += ch;
      }
    }
    const last = cleanText(current);
    if (last) out.push(last);
    // Merge "Last" + "First <email>" if comma split a quoted-free display name? Keep simple: skip bare single tokens only when empty
    return out;
  }

  function normalizeRecipientList(items, maxItems = 20) {
    const out = [];
    const seen = new Set();
    for (const item of items) {
      const cleaned = cleanText(item);
      if (!cleaned) continue;
      if (/^(?:to|cc|bcc|show\s+more|and\s+\d+\s+more|\+\d+\s+more|\d+\s+others?)$/i.test(cleaned)) continue;
      const key = cleaned.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(cleaned.slice(0, 140));
      if (out.length >= maxItems) break;
    }
    return out;
  }

  const UI_ACTION_BTN_RE = /^(?:reply|reply\s+all|forward|more\s+actions?|more|show\s+(?:details|more|less|original|all)|hide\s+details|expand|collapse|delete|archive|flag|unflag|pin|unpin|close|copy|print|translate|react|like|mark\s+as\s+(?:read|unread)|\+\d+\s*(?:others?|more)?|and\s+\d+\s+more)$/i;

  function isUiActionButton(el) {
    if (!el || el.nodeType !== 1) return true;
    const tag = String(el.tagName || '').toUpperCase();
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || tag === 'SVG' || tag === 'PATH' || tag === 'STYLE' || tag === 'SCRIPT' || tag === 'NOSCRIPT') {
      return true;
    }
    const role = getAttr(el, 'role').toLowerCase();
    if (role === 'checkbox' || role === 'menuitem' || role === 'toolbar') return true;
    if (getAttr(el, 'aria-hidden').toLowerCase() === 'true') return true;
    if (tag === 'BUTTON' || role === 'button') {
      const txt = cleanText(collectTextWithSpaces(el));
      const aria = cleanText(getAttr(el, 'aria-label'));
      if (UI_ACTION_BTN_RE.test(txt) || (aria && UI_ACTION_BTN_RE.test(aria))) {
        return true;
      }
    }
    return false;
  }

  function collectRecipientsFromValueNode(valueEl) {
    const found = [];
    const pillNodes = queryAll(valueEl, '[role="listitem"], [title*="@"], [aria-label*="@"], button, [role="button"], span, a');
    const usedNodes = new Set();
    for (const p of pillNodes) {
      if (isUiActionButton(p)) continue;
      if (Array.from(usedNodes).some((anc) => isInsideNode(p, anc))) continue;
      const title = cleanText(getAttr(p, 'title'));
      const aria = cleanText(getAttr(p, 'aria-label'));
      const txt = collectTextWithSpaces(p);
      const email = sanitizeEmail(`${title} ${aria} ${txt}`);
      if (email) {
        const display = cleanText(txt.replace(EMAIL_RE, '').replace(/[<>()]/g, ''));
        if (display && !display.includes('@') && display.length <= 60) {
          found.push(`${display} <${email}>`);
        } else if (title && title.includes('<') && title.includes('@')) {
          found.push(title);
        } else {
          found.push(email);
        }
        usedNodes.add(p);
      } else if (/^you$/i.test(txt) || /^you$/i.test(aria) || /^you$/i.test(title)) {
        found.push('You');
        usedNodes.add(p);
      } else if ((getAttr(p, 'role').toLowerCase() === 'listitem' || String(p.tagName || '').toUpperCase() === 'BUTTON' || getAttr(p, 'role').toLowerCase() === 'button') && txt && txt.length <= 80 && !/^(?:to|cc|bcc):?$/i.test(txt)) {
        found.push(txt);
        usedNodes.add(p);
      }
    }
    if (found.length === 0) {
      const raw = collectTextWithSpaces(valueEl).replace(/^(?:to|cc)\s*:\s*/i, '');
      found.push(...splitRecipientString(raw));
    }
    return normalizeRecipientList(found);
  }

  function extractHeaderRecipients(container, kind, bodyEl) {
    if (!container) return [];
    const label = kind === 'cc' ? 'cc' : 'to';
    const prefixRe = new RegExp(`^${label}\\s*:\\s*`, 'i');
    const exactLabelRe = new RegExp(`^${label}\\s*:?$`, 'i');
    const collected = [];

    const isInvalidNode = (n) => {
      if (!n) return true;
      if (bodyEl && (n === bodyEl || isInsideNode(n, bodyEl))) return true;
      if (isQuotedContainer(n) || getClosest(n, '#divRplyFwdMsg, #appendonsend, blockquote, [aria-label="Message body" i]')) return true;
      return false;
    };

    // Strategy 1: aria-label^="To:" / aria-label^="Cc:" (allow recipient chip buttons, skip UI action buttons)
    const ariaMatches = queryAll(container, `[aria-label^="${kind === 'cc' ? 'Cc' : 'To'}:" i]`);
    for (const el of ariaMatches) {
      if (isInvalidNode(el) || isUiActionButton(el)) continue;
      const aria = cleanText(getAttr(el, 'aria-label'));
      if (!prefixRe.test(aria)) continue;
      const rest = aria.replace(prefixRe, '').trim();
      if (rest) collected.push(...splitRecipientString(rest));
      const innerRecips = collectRecipientsFromValueNode(el);
      if (innerRecips.length > 0) collected.push(...innerRecips);
    }

    // Strategy 2: data-testid recipient wells
    if (collected.length === 0) {
      const testIdMatches = queryAll(container, `[data-testid*="${kind === 'cc' ? 'CcRecipient' : 'ToRecipient'}" i]`);
      for (const el of testIdMatches) {
        if (isInvalidNode(el)) continue;
        collected.push(...collectRecipientsFromValueNode(el));
      }
    }

    // Strategy 3: labeled header rows (e.g. <div><span>Cc:</span><div><button>You</button>...</div></div>)
    if (collected.length === 0) {
      const labelNodes = queryAll(container, 'span, div, th, dt, label');
      for (const ln of labelNodes) {
        if (isInvalidNode(ln) || shouldSkipElement(ln)) continue;
        const ownTxt = cleanText(ln.textContent || '');
        if (!exactLabelRe.test(ownTxt)) continue;
        // Skip wrapper divs that also contain child elements with the same text
        const children = (ln.childNodes || []).filter((c) => c.nodeType === 1);
        if (children.length > 0) continue;
        const parent = ln.parentElement;
        if (!parent || isInvalidNode(parent)) continue;
        const siblings = (parent.childNodes || []).filter((c) => c.nodeType === 1 && c !== ln);
        if (siblings.length > 0) {
          for (const sib of siblings) {
            if (isInvalidNode(sib)) continue;
            collected.push(...collectRecipientsFromValueNode(sib));
          }
        } else {
          const parentText = collectTextWithSpaces(parent).replace(prefixRe, '').trim();
          if (parentText) collected.push(...splitRecipientString(parentText));
        }
        if (collected.length > 0) break;
      }
    }

    return normalizeRecipientList(collected);
  }

  function resolvePreliminaryRole(toRecipients, ccRecipients, accountInfo) {
    const accEmail = sanitizeEmail(accountInfo?.accountEmail || '');
    const accName = cleanText(accountInfo?.accountName || '').toLowerCase();

    const matchesSelf = (entry) => {
      const raw = cleanText(entry);
      const lower = raw.toLowerCase();
      if (lower === 'you' || /^you\s*\(/i.test(lower)) return true;
      const e = sanitizeEmail(raw);
      if (accEmail && e && e === accEmail) return true;
      if (accEmail && lower.includes(accEmail)) return true;
      if (accName && accName.length >= 3) {
        const display = cleanText(raw.replace(/<[^>]*>/g, '').replace(EMAIL_RE, '')).toLowerCase();
        if (display && display === accName) return true;
      }
      return false;
    };

    if (toRecipients.some(matchesSelf)) return 'to';
    if (ccRecipients.some(matchesSelf)) return 'cc';
    return 'unknown';
  }

  function findLatestMessageRoot(bodyEl, pane, bodySelector) {
    if (!bodyEl || !pane || bodyEl === pane) return pane || bodyEl;
    let cur = bodyEl;
    let highest = bodyEl;
    let steps = 0;
    const sel = bodySelector || '[aria-label="Message body" i]';
    while (cur.parentElement && cur.parentElement !== pane && steps < 25) {
      const parent = cur.parentElement;
      const bodyCount = queryAll(parent, sel).length;
      if (bodyCount > 1) break;
      highest = parent;
      cur = parent;
      steps += 1;
    }
    return highest;
  }

  const EXTERNAL_BANNER_PATTERNS = [
    /^\s*\[?\s*(?:external(?:\s+email|\s+sender|\s+mail)?|ext)\s*\]?\s*[:\-–—]?\s*/i,
    /^\s*(?:caution|warning|notice|attention)\s*[:\-–—]\s*this\s+(?:email|message)\s+(?:originated|was\s+sent)\s+(?:from\s+)?outside\b[^.]*\.(?:\s*(?:do\s+not|please\s+do\s+not|be\s+cautious|verify|only\s+click)[^.]*\.)*\s*/i,
    /^\s*this\s+(?:email|message)\s+(?:originated|was\s+sent)\s+(?:from\s+)?outside\b[^.]*\.(?:\s*(?:do\s+not|please\s+do\s+not|be\s+cautious|verify|only\s+click)[^.]*\.)*\s*/i,
    /^\s*you\s+don['’]?t\s+often\s+get\s+email\s+from\s+\S+@\S+\.?\s*(?:learn\s+why\s+this\s+is\s+important\.?)?\s*/i,
    /^\s*external\s+email\s*[-–—]\s*use\s+caution\.?\s*/i,
  ];

  function stripExternalBanner(text) {
    let out = cleanText(text);
    for (let pass = 0; pass < 3; pass++) {
      let stripped = false;
      for (const re of EXTERNAL_BANNER_PATTERNS) {
        const next = out.replace(re, '').trim();
        if (next !== out) {
          out = next;
          stripped = true;
        }
      }
      if (!stripped) break;
    }
    return out;
  }

  const defaultDateOrder = (() => {
    try {
      const parts = new Intl.DateTimeFormat().formatToParts(new Date(2026, 0, 25));
      const dayIdx = parts.findIndex((p) => p.type === 'day');
      const monthIdx = parts.findIndex((p) => p.type === 'month');
      return dayIdx !== -1 && monthIdx !== -1 && dayIdx < monthIdx ? 'DMY' : 'MDY';
    } catch {
      return 'MDY';
    }
  })();

  function parseHeaderTimestampMs(raw, dateOrder = defaultDateOrder) {
    const cleaned = cleanText(raw);
    if (!cleaned || cleaned.length < 4 || cleaned.length > 80) return NaN;

    // 1. ISO 8601 / browser-parseable full dates with year or explicit time
    if (/\d{4}[-/]\d{1,2}[-/]\d{1,2}|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\b/i.test(cleaned)) {
      const parsed = Date.parse(cleaned.replace(/\b(?:mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)(?:day)?,?\s+/i, ''));
      if (Number.isFinite(parsed)) return parsed;
    }

    // 2. Numeric date + optional time: e.g. "Wed 12/30/2026 3:10 PM" or "30/12/2026 15:10"
    const numMatch = cleaned.match(/^(?:(?:mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)(?:day)?,?\s+)?(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{2,4})(?:\s+(?:at\s+)?(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([ap]m)?)?$/i);
    if (numMatch) {
      let a = Number(numMatch[1]);
      let b = Number(numMatch[2]);
      let year = Number(numMatch[3]);
      if (year < 100) year += year >= 70 ? 1900 : 2000;
      let month = a;
      let day = b;
      if (a > 12 && b <= 12) {
        day = a;
        month = b;
      } else if (b > 12 && a <= 12) {
        month = a;
        day = b;
      } else if (dateOrder === 'DMY') {
        day = a;
        month = b;
      }
      let hour = numMatch[4] ? Number(numMatch[4]) : 12;
      const min = numMatch[5] ? Number(numMatch[5]) : 0;
      const sec = numMatch[6] ? Number(numMatch[6]) : 0;
      const mer = numMatch[7] ? numMatch[7].toLowerCase() : '';
      if (mer === 'am') hour = hour === 12 ? 0 : hour;
      else if (mer === 'pm') hour = hour === 12 ? 12 : hour + 12;
      if (month >= 1 && month <= 12 && day >= 1 && day <= 31 && hour >= 0 && hour <= 23 && min >= 0 && min <= 59) {
        const dt = new Date(year, month - 1, day, hour, min, sec, 0);
        if (Number.isFinite(dt.getTime())) return dt.getTime();
      }
    }

    // 3. Today / Yesterday with optional time
    const relDay = cleaned.match(/^(today|yesterday)(?:,?\s+(?:at\s+)?(\d{1,2}):(\d{2})\s*([ap]m)?)?$/i);
    if (relDay) {
      const nowD = new Date();
      const dt = new Date(nowD.getFullYear(), nowD.getMonth(), nowD.getDate() - (relDay[1].toLowerCase() === 'yesterday' ? 1 : 0), 12, 0, 0, 0);
      if (relDay[2]) {
        let hour = Number(relDay[2]);
        const min = Number(relDay[3]);
        const mer = relDay[4] ? relDay[4].toLowerCase() : '';
        if (mer === 'am') hour = hour === 12 ? 0 : hour;
        else if (mer === 'pm') hour = hour === 12 ? 12 : hour + 12;
        dt.setHours(hour, min, 0, 0);
      }
      return dt.getTime();
    }

    // 4. Time only (e.g. "3:10 PM", "15:10")
    const clk = cleaned.match(/^(\d{1,2}):(\d{2})\s*([ap]m)?$/i);
    if (clk) {
      let hour = Number(clk[1]);
      const min = Number(clk[2]);
      const mer = clk[3] ? clk[3].toLowerCase() : '';
      if (mer === 'am') hour = hour === 12 ? 0 : hour;
      else if (mer === 'pm') hour = hour === 12 ? 12 : hour + 12;
      if (hour >= 0 && hour <= 23 && min >= 0 && min <= 59) {
        const nowD = new Date();
        return new Date(nowD.getFullYear(), nowD.getMonth(), nowD.getDate(), hour, min, 0, 0).getTime();
      }
    }

    return NaN;
  }

  function extractMessageTimestamp(rootEl, bodyEl, dateOrder = defaultDateOrder) {
    if (!rootEl) return NaN;
    const isInvalid = (n) => {
      if (!n || n.nodeType !== 1) return true;
      if (bodyEl && (n === bodyEl || isInsideNode(n, bodyEl))) return true;
      if (isQuotedContainer(n) || getClosest(n, '#divRplyFwdMsg, #appendonsend, blockquote')) return true;
      return false;
    };

    const candidates = queryAll(rootEl, 'time, [data-testid*="Timestamp" i], [data-testid*="DateTime" i], [aria-label], [title], span');
    for (const node of candidates) {
      if (isInvalid(node) || isUiActionButton(node)) continue;
      const tag = String(node.tagName || '').toUpperCase();
      if (tag === 'TIME') {
        const dtAttr = getAttr(node, 'datetime');
        const tsAttr = parseHeaderTimestampMs(dtAttr, dateOrder);
        if (Number.isFinite(tsAttr)) return tsAttr;
      }
      const attrs = [getAttr(node, 'title'), getAttr(node, 'aria-label')];
      for (const a of attrs) {
        const ts = parseHeaderTimestampMs(a, dateOrder);
        if (Number.isFinite(ts)) return ts;
      }
      const hasElemChildren = (node.childNodes || []).some((c) => c && c.nodeType === 1);
      if (!hasElemChildren) {
        const ts = parseHeaderTimestampMs(node.textContent || '', dateOrder);
        if (Number.isFinite(ts)) return ts;
      }
    }
    return NaN;
  }

  function isMessageContainerExpanded(rootEl, bodyEl) {
    const check = (el) => {
      if (!el || el.nodeType !== 1) return false;
      const tag = String(el.tagName || '').toUpperCase();
      const role = getAttr(el, 'role').toLowerCase();
      if (tag === 'BUTTON' || role === 'button' || role === 'menuitem' || role === 'combobox' || role === 'tab') {
        return false;
      }
      return (
        getAttr(el, 'aria-expanded').toLowerCase() === 'true' ||
        getAttr(el, 'data-is-expanded').toLowerCase() === 'true' ||
        getAttr(el, 'aria-selected').toLowerCase() === 'true' ||
        getAttr(el, 'aria-current').toLowerCase() === 'true' ||
        getAttr(el, 'data-active').toLowerCase() === 'true'
      );
    };
    return Boolean(
      check(rootEl) ||
      check(bodyEl) ||
      (bodyEl && bodyEl.parentElement && bodyEl.parentElement !== rootEl && check(bodyEl.parentElement))
    );
  }

  function containerHasUserReplyMarker(container, bodyText) {
    if (bodyText && /\byou replied\s+(?:on|to this message)\b/i.test(bodyText)) {
      return true;
    }
    if (!container) return false;
    const text = cleanText(collectTextExcludingQuotes(container)).toLowerCase();
    if (/\byou replied\s+(?:on|to this message)\b/i.test(text)) {
      return true;
    }
    return queryAll(container, '[aria-label*="You replied" i], [title*="You replied" i]').some((n) => !isUiActionButton(n));
  }

  function extractReadingPane(doc, options = {}) {
    if (!doc) return null;
    const dateOrder = options && (options.dateOrder === 'DMY' || options.dateOrder === 'MDY')
      ? options.dateOrder
      : defaultDateOrder;
    const pane =
      queryOne(doc, '[aria-label*="Reading Pane" i]') ||
      queryOne(doc, '[data-app-section="ReadingPane"]') ||
      queryOne(doc, '[role="main"] [role="document"]');

    if (!pane) return null;

    const subjectEl =
      queryOne(pane, '[role="heading"][aria-level="2"]') ||
      queryOne(pane, '[role="heading"]') ||
      queryOne(pane, 'h1, h2');
    const subject = cleanText(subjectEl ? subjectEl.textContent : '');

    // Try to determine convId & preview snippet of the currently selected row
    const selectedRow =
      queryOne(doc, '[data-convid][aria-selected="true"]') ||
      queryOne(doc, '[role="option"][aria-selected="true"][data-convid]') ||
      queryOne(doc, '[role="listbox"] [role="option"][aria-selected="true"]');
    const convId = selectedRow ? cleanText(getAttr(selectedRow, 'data-convid')) : '';
    const selectedPreview = selectedRow ? cleanText((parseRow(selectedRow) || {}).preview || '') : '';

    // Find ALL message body elements and pick the latest message
    let bodySelector = '[aria-label="Message body" i]';
    let bodyEls = queryAll(pane, bodySelector);
    if (bodyEls.length === 0) {
      bodySelector = '[role="document"]';
      bodyEls = queryAll(pane, bodySelector);
    }

    const bodyNoQuotes = bodyEls.map((el) => collectTextExcludingQuotes(el));
    const msgRoots = bodyEls.map((el) => findLatestMessageRoot(el, pane, bodySelector));
    const msgTimestamps = bodyEls.length > 1
      ? bodyEls.map((el, idx) => extractMessageTimestamp(msgRoots[idx], el, dateOrder))
      : [];

    let bodyEl = pane;
    let selectedIdx = 0;
    if (bodyEls.length === 1) {
      bodyEl = bodyEls[0];
      selectedIdx = 0;
    } else if (bodyEls.length > 1) {
      const normSnippet = stripExternalBanner(selectedPreview)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .trim()
        .slice(0, 40);
      let matchedIdx = -1;
      if (normSnippet.length >= 6) {
        const matchIndices = [];
        const startsWithIndices = [];
        for (let i = 0; i < bodyEls.length; i++) {
          const candidateNorm = stripExternalBanner(bodyNoQuotes[i])
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, ' ')
            .trim();
          if (candidateNorm.startsWith(normSnippet)) {
            startsWithIndices.push(i);
            matchIndices.push(i);
          } else if (candidateNorm.includes(normSnippet)) {
            matchIndices.push(i);
          }
        }
        const pool = startsWithIndices.length > 0 ? startsWithIndices : matchIndices;
        if (pool.length === 1) {
          matchedIdx = pool[0];
        } else if (pool.length > 1) {
          let bestPoolIdx = pool[pool.length - 1];
          let bestTs = -Infinity;
          let firstPoolTs = null;
          let sawDistinctTs = false;
          for (const idx of pool) {
            const ts = msgTimestamps[idx];
            if (Number.isFinite(ts)) {
              if (firstPoolTs === null) firstPoolTs = ts;
              else if (ts !== firstPoolTs) sawDistinctTs = true;
              if (ts > bestTs) {
                bestTs = ts;
                bestPoolIdx = idx;
              }
            }
          }
          matchedIdx = sawDistinctTs ? bestPoolIdx : pool[pool.length - 1];
        }
      }

      if (matchedIdx !== -1) {
        selectedIdx = matchedIdx;
      } else {
        // Fallback 1: compare parsed header timestamps if present and distinct
        let validTsCount = 0;
        let minTs = Infinity;
        let maxTs = -Infinity;
        let newestTsIdx = -1;
        for (let i = 0; i < msgTimestamps.length; i++) {
          const ts = msgTimestamps[i];
          if (!Number.isFinite(ts)) continue;
          validTsCount += 1;
          if (ts < minTs) minTs = ts;
          if (ts > maxTs) {
            maxTs = ts;
            newestTsIdx = i;
          }
        }
        if (validTsCount >= 2 && maxTs > minTs && newestTsIdx !== -1) {
          selectedIdx = newestTsIdx;
        } else {
          // Fallback 2: prefer an explicitly expanded/active container when strictly some are marked
          const expandedIndices = [];
          for (let i = 0; i < bodyEls.length; i++) {
            if (isMessageContainerExpanded(msgRoots[i], bodyEls[i])) {
              expandedIndices.push(i);
            }
          }
          if (expandedIndices.length > 0 && expandedIndices.length < bodyEls.length) {
            selectedIdx = expandedIndices[expandedIndices.length - 1];
          } else {
            selectedIdx = bodyEls.length - 1;
          }
        }
      }
      bodyEl = bodyEls[selectedIdx];
    }

    const rawBody = bodyEl ? String(bodyEl.textContent || '') : '';
    const bodyExcerpt = cleanText(rawBody).slice(0, 1500);
    const latestBodyExcerpt = (bodyEls.length > 0 ? bodyNoQuotes[selectedIdx] : collectTextExcludingQuotes(bodyEl)).slice(0, 1500);

    // Climb up to 25 ancestors to find the full container holding strictly this 1 message
    const latestMsgRoot = bodyEls.length > 0 ? msgRoots[selectedIdx] : pane;
    let toRecipients = extractHeaderRecipients(latestMsgRoot, 'to', bodyEl);
    let ccRecipients = extractHeaderRecipients(latestMsgRoot, 'cc', bodyEl);
    if (bodyEls.length <= 1 && toRecipients.length === 0 && ccRecipients.length === 0 && latestMsgRoot !== pane) {
      toRecipients = extractHeaderRecipients(pane, 'to', bodyEl);
      ccRecipients = extractHeaderRecipients(pane, 'cc', bodyEl);
    }

    const accountInfo = detectAccountInfo(doc);
    const recipientRole = resolvePreliminaryRole(toRecipients, ccRecipients, accountInfo);

    // Scope userReplied STRICTLY to the latest message container so earlier replies don't poison new unread replies
    const userReplied = containerHasUserReplyMarker(latestMsgRoot, bodyExcerpt);
    let threadHasUserReply = userReplied;
    if (!threadHasUserReply && bodyEls.length > 1) {
      for (let i = 0; i < bodyEls.length; i++) {
        if (i === selectedIdx) continue;
        const otherRoot = msgRoots[i];
        const otherText = cleanText(String(bodyEls[i].textContent || ''));
        if (containerHasUserReplyMarker(otherRoot, otherText)) {
          threadHasUserReply = true;
          break;
        }
      }
    }

    // Build compact prior-turn background context from immediately adjacent earlier messages
    let threadContext = '';
    if (bodyEls.length > 1) {
      let isNewestFirst = false;
      if (selectedIdx === 0) {
        isNewestFirst = true;
      } else if (selectedIdx === bodyEls.length - 1) {
        isNewestFirst = false;
      } else {
        // Middle selection: infer thread ordering from header timestamps when available
        let sawOrder = false;
        for (let i = 0; i < msgTimestamps.length && !sawOrder; i++) {
          if (!Number.isFinite(msgTimestamps[i])) continue;
          for (let j = i + 1; j < msgTimestamps.length; j++) {
            if (!Number.isFinite(msgTimestamps[j]) || msgTimestamps[i] === msgTimestamps[j]) continue;
            isNewestFirst = msgTimestamps[i] > msgTimestamps[j];
            sawOrder = true;
            break;
          }
        }
      }
      const priorTexts = isNewestFirst
        ? bodyNoQuotes.slice(selectedIdx + 1, selectedIdx + 3)
        : bodyNoQuotes.slice(Math.max(0, selectedIdx - 2), selectedIdx);
      const chunks = [];
      for (const rawPrior of priorTexts) {
        const snippet = String(rawPrior || '').replace(/\s+/g, ' ').trim().slice(0, 280);
        if (snippet) chunks.push(snippet);
      }
      threadContext = chunks.join('\n---\n').slice(0, 600);
    }

    if ((!bodyExcerpt || bodyExcerpt.length < 20) && toRecipients.length === 0 && ccRecipients.length === 0 && !userReplied) {
      return null;
    }

    return {
      convId,
      subject,
      bodyExcerpt,
      latestBodyExcerpt,
      toRecipients,
      ccRecipients,
      recipientRole,
      userReplied,
      threadHasUserReply,
      threadContext,
    };
  }

  const MailPulseParser = {
    COMMON_TLDS,
    GLUED_TLD_RE,
    stripPuaGlyphs,
    sanitizeEmail,
    detectActiveFolder,
    detectAccountInfo,
    extractMessagesFromDocument,
    extractReadingPane,
    stripExternalBanner,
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
