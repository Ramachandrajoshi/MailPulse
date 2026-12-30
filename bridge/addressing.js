'use strict';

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

const GENERIC_LOCAL_TOKENS = new Set([
  'info', 'sales', 'support', 'admin', 'administrator', 'contact', 'hello',
  'team', 'noreply', 'no-reply', 'donotreply', 'billing', 'help', 'office',
  'mail', 'inbox', 'hr', 'careers', 'marketing', 'news', 'newsletter',
  'notifications', 'notification', 'alerts', 'service', 'services', 'enquiries',
  'enquiry', 'feedback', 'general', 'accounts', 'finance', 'ops', 'it', 'dev',
]);

const GENERIC_NAME_WORDS = new Set([
  'mr', 'ms', 'mrs', 'dr', 'prof', 'sir', 'madam', "ma'am", 'ji', 'shri', 'smt',
  'the', 'team', 'all', 'everyone', 'everybody', 'admin', 'support', 'info',
  'sales', 'mail', 'user', 'you', 'account', 'manager', 'outlook', 'microsoft',
  'profile', 'there', 'again', 'folks', 'guys', 'colleagues', 'members',
  'stakeholders', 'partners', 'group', 'concern', 'whom', 'dear', 'respected',
]);

const NON_NAME_SALUTATION_WORDS = new Set([
  'please', 'pls', 'plz', 'kindly', 'thanks', 'thank', 'quick', 'question',
  'update', 'updates', 'fyi', 'note', 'reminder', 'urgent', 'important',
  'action', 'required', 'needed', 'attached', 'attachment', 'following', 'just',
  'hope', 'hoping', 'greetings', 'welcome', 'congrats', 'congratulations',
  'sorry', 'apologies', 're', 'fw', 'fwd', 'as', 'per', 'regarding', 'reg',
  'gentle', 'hello', 'hi', 'hey', 'good', 'morning', 'afternoon', 'evening',
  'we', 'i', 'our', 'your', 'this', 'that', 'the', 'here', 'there', 'below',
  'above', 'today', 'tomorrow', 'yesterday', 'yes', 'no', 'ok', 'okay', 'sure',
  'happy', 'great', 'nice', 'glad', 'pleased', 'status', 'meeting', 'call',
  'demo', 'review', 'proposal', 'rfp', 'rfq', 'invoice', 'order', 'report',
  'summary', 'subject', 'for', 'in', 'on', 'at', 'with', 'from', 'to', 'you',
  'they', 'it', 'sharing', 'sending', 'checking', 'wanted', 'need', 'can',
  'could', 'would', 'should', 'will', 'shall', 'have', 'has', 'had', 'do',
  'does', 'did', 'is', 'are', 'was', 'were', 'not', 'all', 'everyone',
  'everybody', 'team', 'folks', 'guys', 'colleagues', 'members', 'stakeholders',
  'partners', 'group', 'leadership', 'management', 'both', 'concerned', 'whom',
  'may', 'concern', 'friend', 'friends', 'again', 'sir', 'madam', "ma'am",
  'ji', 'mr', 'ms', 'mrs', 'dr', 'prof', 'shri', 'smt', 'distro', 'dept',
  'department', 'committee', 'board', 'dear', 'respected',
]);

const GROUP_SINGLE_TOKENS = new Set([
  'all', 'everyone', 'everybody', 'team', 'folks', 'guys', 'colleagues',
  'members', 'stakeholders', 'partners', 'group', 'distro', 'leadership',
  'management', 'both', 'every1', 'all concerned', 'all members', 'all team',
  'everyone on the team', 'team members', 'project members', 'all stakeholders',
]);

const GROUP_SUFFIX_RE = /\b(?:team|group|dept|department|committee|board|members|colleagues|stakeholders|partners|everyone|everybody|folks|guys|all)\s*$/i;

const HONORIFIC_RE = /\b(?:mr|ms|mrs|dr|prof|smt)\.?\s+|\b(?:sir|ma'?am|madam|ji|shri|respected|dear)\b\.?\s*/gi;

const EXTERNAL_BANNER_PATTERNS = [
  /^\s*\[\s*(?:external(?:\s+e?-?mail|\s+sender)?|ext)\s*\]\s*[-–—:]*\s*/i,
  /^\s*(?:external(?:\s+e?-?mail|\s+sender)?)\s*[-–—:]+\s*(?:use\s+caution\.?\s*)?/i,
  /^\s*(?:caution|warning)\s*[:\-–—]\s*this\s+(?:e?-?mail|message)\s+originated\s+from\s+outside(?:\s+(?:of\s+)?(?:the|our)\s+\w+)?[^.\n]*\.?(?:\s*do\s+not\s+click\s+links\s+or\s+open\s+attachments[^.\n]*\.?)?\s*/i,
  /^\s*(?:caution|warning)\s*[:\-–—]\s*external\s+(?:e?-?mail|sender)[^.\n]*\.?\s*/i,
  /^\s*you\s+don'?t\s+often\s+get\s+e?-?mail\s+from\s+[^\n]{3,160}?\.\s*learn\s+why\s+this\s+is\s+important\.?\s*/i,
  /^\s*some\s+people\s+who\s+received\s+this\s+message\s+don'?t\s+often\s+get\s+e?-?mail\s+from\s+[^\n]{3,160}?\.\s*learn\s+why\s+this\s+is\s+important\.?\s*/i,
  /^\s*this\s+(?:e?-?mail|message)\s+(?:is|was)\s+sent\s+from\s+an\s+external\s+sender[^.\n]*\.?\s*/i,
];

const FLATTENED_BODY_VERBS_RE = /^(?:please|pls|plz|kindly|can|could|would|will|we|i|hope|just|this|that|attached|sharing|sending|checking|following|thank|thanks|fyi|quick|sorry|wanted|reaching|per|as|regarding|gentle|note|reminder|here|below|above|there|are|is|was|were|have|has|need|needed|urgent|important)\b/i;

const HARDWARE_BEFORE_RE = /(?:\d+\s*(?:gb|mb|tb|kb|g|m|mhz|ghz)?\s*|ddr\d*[a-z]*\s+|lpddr\d*\s+|ecc\s+|vram\s+|rdimm\s+|udimm\s+|dimm\s+|sodimm\s+|server\s+|memory\s+|system\s+|total\s+|free\s+|available\s+|installed\s+|upgrade\s+|expand\s+|more\s+|less\s+|cpu\s*[,/&+]\s*|gpu\s*[,/&+]\s*|storage\s*[,/&+]\s*)$/i;

const HARDWARE_AFTER_RE = /^\s*(?::\s*\d|[-=]\s*\d|\d+\s*(?:gb|mb|tb|kb|mhz|ghz)|memory\b|modules?\b|slots?\b|sticks?\b|speed\b|capacity\b|utilization\b|usage\b|upgrades?\b|allocation\b|requirements?\b|specs?\b|size\b|sized\b|config\b|chip\b|bandwidth\b|channels?\b|per\s+(?:node|server|vm|host)\b|ddr\d*\b|ecc\b|rdimm\b|dimm\b|\/(?:cpu|gpu|storage|ssd|hdd|nvme|disk|rom)\b|\s*(?:and|&|\/)\s*(?:cpu|gpu|vram|ssd|hdd|nvme|storage|disk|rom|nic|cores?|vcpus?)\b)/i;

const THIRD_PERSON_BEFORE_RE = /(?:spoke|checked|discussed|talked|met|aligned|synced|confirmed|reviewed|shared|worked|coordinated|connected|chatted|caught\s+up|followed\s+up|escalated|consulted|verified|touched\s+base|spoken|had\s+a\s+call|had\s+a\s+chat)\s+(?:with|to|by|from)\s*$/i;
const THIRD_PERSON_DIRECT_BEFORE_RE = /(?:told|asked|emailed|called|pinged|messaged|updated|informed|notified|reminded|briefed|cc'?d|copied|looped\s+in|looping\s+in|looping|keeping|putting|adding|per|as\s+per|according\s+to|via|unlike)\s*$/i;
const THIRD_PERSON_AFTER_RE = /^\s+(?:had|has|have|was|were|already|mentioned|confirmed|shared|sent|agreed|approved|reviewed|completed|finished|provided|said|noted|checked|tested|raised|logged|replied|suggested|recommended|told|asked|flagged|updated|responded|joined|left|is\s+in\s+(?:the\s+)?loop|is\s+on\s+cc|in\s+(?:the\s+)?loop|on\s+cc|yesterday|last\s+week)\b/i;

const DIRECT_ASK_AFTER_RE = /^\s*[,:-]?\s*(?:please|pls|plz|kindly|can\s+you|could\s+you|would\s+you|will\s+you|do\s+you|are\s+you|did\s+you|have\s+you|to\s+(?:review|check|confirm|validate|approve|share|send|provide|update|own|lead|handle|size|prepare|join|look|verify|follow\s+up|respond|reply|take\s+a\s+look|help|advise|support|revert|coordinate|work|sign\s+off|finalize|draft|quote|submit)|needs?\s+to|should\s+(?:review|check|confirm|validate|approve|share|send|provide|update|own|lead|handle|size|prepare|look|verify|respond|reply))\b/i;
const DIRECT_ASK_BEFORE_RE = /(?:over\s+to|waiting\s+on|waiting\s+for|pending\s+with|pending\s+on|assigned\s+to|action(?:\s+item)?\s*(?:for|:|-)|owner\s*:|requesting|asking|need)\s+$/i;

const QUOTE_MARKERS = [
  /(?:^|\n)\s*-{3,}\s*(?:original\s+message|forwarded\s+message)\s*-{3,}/i,
  /-{5,}\s*(?:original\s+message|forwarded\s+message)\s*-{5,}/i,
  /(?:^|\n)\s*_{5,}\s*(?:\n|$)/,
  /(?:^|\s)_{8,}(?:\s|$)/,
  /(?:^|\n)\s*from\s*:\s*[^\n]{2,140}\n\s*(?:sent|date)\s*:/i,
  /\bfrom\s*:\s*[^:\n]{2,120}\s+(?:sent|date)\s*:\s*/i,
  /(?:^|\n)\s*on\s+(?:(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*,?\s+)?(?:\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}|[a-z]{3,9}\s+\d{1,2},?\s+\d{4}|\d{1,2}\s+[a-z]{3,9}\s+\d{4})[^\n]{0,140}\bwrote\s*:/i,
  /(?:^|\n|[.!?]\s+)on\s+[^\n.]{5,110}\bwrote\s*:/i,
];

function stripPuaGlyphs(text) {
  return String(text || '').replace(/[\uE000-\uF8FF]/g, ' ');
}

function escapeRegExp(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function sanitizeAccountEmail(raw) {
  if (typeof raw !== 'string') return '';
  let s = stripPuaGlyphs(raw).trim();
  if (!s) return '';

  // Split camelCase boundary right after a TLD (e.g. "alex@company.comView" -> "alex@company.com View")
  s = s.replace(TLD_BOUNDARY_RE, '$1 $2');

  // Pull the first email-like token
  const match = s.match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i);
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

function normalizeAliasesInput(rawAliases) {
  const arr = Array.isArray(rawAliases)
    ? rawAliases
    : typeof rawAliases === 'string'
      ? rawAliases.split(/[,\n;]+/)
      : [];
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    const cleaned = String(item || '').replace(/\s+/g, ' ').trim();
    const lower = cleaned.toLowerCase();
    if (cleaned && lower.length >= 2 && !seen.has(lower)) {
      seen.add(lower);
      out.push(cleaned);
    }
  }
  return out;
}

function buildUserIdentity(email = {}, config = {}) {
  const rawAccountEmail = sanitizeAccountEmail(email.accountEmail || '');
  const accountName = stripPuaGlyphs(email.accountName || '').replace(/\s+/g, ' ').trim();
  const rawAliases = normalizeAliasesInput(config.userAliases);
  const rawEmails = normalizeAliasesInput(config.userEmails);

  const emails = new Set();
  const aliases = [];
  if (rawAccountEmail) emails.add(rawAccountEmail);
  for (const e of rawEmails) {
    const clean = sanitizeAccountEmail(e);
    if (clean) emails.add(clean);
  }
  for (const alias of rawAliases) {
    const maybeEmail = sanitizeAccountEmail(alias);
    if (maybeEmail && alias.includes('@')) {
      emails.add(maybeEmail);
    } else {
      aliases.push(alias);
    }
  }

  const accountEmail = rawAccountEmail || Array.from(emails)[0] || '';
  const fullNames = new Set();
  const aliasesLower = new Set();
  const nameTokens = new Set();
  const lastNameTokens = new Set();

  let firstName = '';
  let firstNameLower = '';
  let emailLocal = '';

  const isUsefulName = (val) => {
    const lower = val.toLowerCase().trim();
    if (!lower || lower.length < 2) return false;
    if (GENERIC_NAME_WORDS.has(lower)) return false;
    if (/^(account manager|outlook|mail|inbox|profile)/i.test(lower)) return false;
    return true;
  };

  if (accountName && isUsefulName(accountName)) {
    const lowerFull = accountName.toLowerCase();
    fullNames.add(lowerFull);
    const parts = accountName
      .replace(/[^a-zA-Z0-9\s'-]/g, ' ')
      .split(/\s+/)
      .map((p) => p.trim())
      .filter((p) => p.length >= 2 && !GENERIC_NAME_WORDS.has(p.toLowerCase()));
    if (parts.length > 0) {
      firstName = parts[0];
      firstNameLower = parts[0].toLowerCase();
      nameTokens.add(firstNameLower);
      for (let i = 1; i < parts.length; i++) {
        const tok = parts[i].toLowerCase();
        nameTokens.add(tok);
        lastNameTokens.add(tok);
      }
    }
  }

  for (const em of emails) {
    const loc = em.split('@')[0];
    if (!emailLocal && em === accountEmail) emailLocal = loc;
    const parts = loc
      .split(/[._+-]+/)
      .map((p) => p.replace(/\d+$/g, '').trim())
      .filter((p) => p.length >= 3 && !GENERIC_LOCAL_TOKENS.has(p) && !GENERIC_NAME_WORDS.has(p));
    if (parts.length > 0) {
      if (!firstNameLower) {
        firstName = parts[0];
        firstNameLower = parts[0].toLowerCase();
      }
      if (parts.length >= 2) {
        const joined = parts.join(' ').toLowerCase();
        if (isUsefulName(joined)) fullNames.add(joined);
      }
      for (let i = 0; i < parts.length; i++) {
        const tok = parts[i].toLowerCase();
        nameTokens.add(tok);
        if (i > 0) lastNameTokens.add(tok);
      }
    }
  }

  for (const alias of aliases) {
    const lower = alias.toLowerCase();
    if (!isUsefulName(lower)) continue;
    aliasesLower.add(lower);
    if (lower.includes(' ')) {
      fullNames.add(lower);
      for (const p of lower.split(/\s+/)) {
        if (p.length >= 2 && !GENERIC_NAME_WORDS.has(p)) {
          nameTokens.add(p);
        }
      }
    } else {
      nameTokens.add(lower);
      if (!firstNameLower && lower.length >= 3) {
        firstName = alias;
        firstNameLower = lower;
      }
    }
  }

  const hasIdentity = Boolean(
    emails.size > 0 ||
    fullNames.size > 0 ||
    aliasesLower.size > 0 ||
    nameTokens.size > 0 ||
    firstNameLower.length >= 2
  );

  return {
    accountEmail,
    emails,
    accountName,
    emailLocal,
    aliases,
    aliasesLower,
    fullNames,
    nameTokens,
    lastNameTokens,
    firstName,
    firstNameLower,
    hasIdentity,
  };
}

function stripExternalBanner(text) {
  let out = String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\u00a0/g, ' ');
  for (let pass = 0; pass < 4; pass++) {
    const before = out;
    for (const re of EXTERNAL_BANNER_PATTERNS) {
      out = out.replace(re, '');
    }
    out = out.trimStart();
    if (out === before) break;
  }
  return out.trim();
}

function findFirstQuoteIndex(text) {
  let cutIdx = text.length;
  for (const re of QUOTE_MARKERS) {
    const m = re.exec(text);
    if (m && m.index < cutIdx) {
      cutIdx = m.index;
    }
  }
  return cutIdx;
}

function stripQuotedAndSignature(raw) {
  if (!raw) return '';
  let text = stripExternalBanner(raw);
  if (!text) return '';

  // Find earliest quoted thread boundary
  const cutIdx = findFirstQuoteIndex(text);
  text = text.slice(0, cutIdx);

  // Drop trailing `> ...` quoted lines
  const lines = text.split('\n');
  while (lines.length > 0 && /^\s*>/.test(lines[lines.length - 1])) {
    lines.pop();
  }
  text = lines.join('\n').trim();
  if (!text) return '';

  // Strip trailing signature / mobile footer / disclaimer
  const sigMarkers = [
    /\n\s*--\s*(?:\n|$)/,
    /(?:^|\n)\s*(?:sent\s+from\s+(?:my\s+)?(?:iphone|ipad|android|outlook|mobile|mail|galaxy|pixel)|get\s+outlook\s+for\s+(?:ios|android))\b/i,
    /\s+sent\s+from\s+(?:my\s+)?(?:iphone|ipad|android|outlook\s+for\s+(?:ios|android)|samsung|pixel)\b[^\n]{0,60}$/i,
    /(?:^|\n)\s*(?:thanks\s*(?:&|and)\s*regards|warm\s+regards|best\s+regards|kind\s+regards|with\s+regards|sincerely|yours\s+(?:truly|sincerely|faithfully)|best\s+wishes|cheers|regards)\s*[,!.]?\s*(?:\n|$)/i,
    /(?:^|\n)\s*(?:many\s+thanks|thanks\s+in\s+advance|thank\s+you|thanks)\s*[,!.]?\s*\n\s*[A-Z][a-zA-Z.'-]*(?:\s+[A-Z][a-zA-Z.'-]*){0,3}\s*(?:\n|$)/,
    /\s+(?:thanks\s*(?:&|and)\s*regards|warm\s+regards|best\s+regards|kind\s+regards|with\s+regards|best\s+wishes|sincerely|yours\s+(?:truly|sincerely)|regards)\s*[,!]\s*[A-Z][^?!]{0,160}$/i,
    /(?:^|\n)\s*(?:confidentiality\s+notice|disclaimer|this\s+e?-?mail\s+and\s+any\s+attachments)\b/i,
  ];

  let sigCut = text.length;
  for (const re of sigMarkers) {
    const m = re.exec(text);
    if (m && m.index < sigCut) {
      // Only cut if meaningful text precedes the signature OR it is a mobile footer
      const before = text.slice(0, m.index).trim();
      if (before.length >= 3 || m.index === 0) {
        sigCut = m.index;
      }
    }
  }
  text = text.slice(0, sigCut);

  // Normalize horizontal whitespace while keeping line breaks
  return text
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
    .trim();
}

function extractLatestMessageText(bodyExcerpt = '', preview = '', latestBodyExcerpt = '') {
  const cleanLatest = stripQuotedAndSignature(latestBodyExcerpt);
  if (cleanLatest.length >= 8) return cleanLatest;

  const cleanBody = stripQuotedAndSignature(bodyExcerpt);
  const cleanPreview = stripQuotedAndSignature(preview);

  if (cleanBody.length >= 8) {
    // Guard against legacy or stale bodyExcerpt captured from an older message in the thread
    // when preview clearly starts with a different message/salutation.
    if (cleanPreview.length >= 30 && !/^no preview is available\.?$/i.test(cleanPreview)) {
      const prevSal = parseSalutation(cleanPreview);
      const bodySal = parseSalutation(cleanBody);
      const normPrevHead = cleanPreview.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 28);
      const normBody = cleanBody.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
      const conflictingSalutations =
        prevSal.type !== 'none' &&
        bodySal.type !== 'none' &&
        prevSal.raw.toLowerCase() !== bodySal.raw.toLowerCase();
      if (conflictingSalutations && normPrevHead.length >= 16 && !normBody.includes(normPrevHead)) {
        return cleanPreview;
      }
    }
    return cleanBody;
  }

  return cleanLatest || cleanBody || cleanPreview || '';
}

function extractPriorThreadContext(bodyExcerpt = '', latestText = '', threadHistory = [], readingPaneThreadContext = '') {
  const parts = [];
  const seenNorm = new Set();
  const normLatest = String(latestText || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 60);

  const pushChunk = (rawChunk, maxLen = 400) => {
    const cleaned = stripPuaGlyphs(rawChunk).replace(/\s+/g, ' ').trim().slice(0, maxLen);
    if (!cleaned || cleaned.length < 10) return;
    const norm = cleaned.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 60);
    if (!norm || seenNorm.has(norm) || (normLatest && norm === normLatest)) return;
    seenNorm.add(norm);
    parts.push(cleaned);
  };

  // 1. Reading pane context from earlier messages in the conversation
  if (readingPaneThreadContext) {
    pushChunk(readingPaneThreadContext, 450);
  }

  // 2. Quoted reply portion after the first quote divider in bodyExcerpt
  if (bodyExcerpt) {
    const stripped = stripExternalBanner(bodyExcerpt);
    const quoteIdx = findFirstQuoteIndex(stripped);
    if (quoteIdx < stripped.length) {
      pushChunk(stripped.slice(quoteIdx), 350);
    }
  }

  // 3. Stored compact thread history from previous sync turns
  if (Array.isArray(threadHistory) && threadHistory.length > 0) {
    for (const turn of threadHistory.slice(-3)) {
      if (!turn || typeof turn !== 'object') continue;
      const snippet = String(turn.summary || turn.preview || '').replace(/\s+/g, ' ').trim();
      if (!snippet) continue;
      const sender = String(turn.sender || 'Participant').trim();
      const when = String(turn.timeText || '').trim();
      pushChunk(`${when ? `[${when}] ` : ''}${sender}: ${snippet}`, 220);
    }
  }

  return parts.join('\n').slice(0, 600).trim();
}

function parseRecipientEntry(rawItem) {
  if (!rawItem) return null;
  if (typeof rawItem === 'object') {
    const name = stripPuaGlyphs(rawItem.name || '').replace(/\s+/g, ' ').trim();
    const email = sanitizeAccountEmail(rawItem.email || '');
    const raw = `${name} ${email}`.trim();
    if (!raw) return null;
    return { raw, name: name.toLowerCase(), email };
  }
  const raw = stripPuaGlyphs(rawItem).replace(/\s+/g, ' ').trim();
  if (!raw) return null;
  const email = sanitizeAccountEmail(raw);
  let name = raw
    .replace(/<[^>]*>/g, '')
    .replace(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/ig, '')
    .replace(/["'()\[\]]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  if (!name && email) {
    name = '';
  }
  return { raw, name, email };
}

function recipientMatchesUser(entry, identity) {
  if (!entry) return false;
  const rawLower = entry.raw.toLowerCase().trim();
  if (rawLower === 'you' || /^you\s*\(/i.test(rawLower) || entry.name === 'you') {
    return true;
  }
  if (!identity || !identity.hasIdentity) return false;

  const userEmails = identity.emails instanceof Set ? identity.emails : new Set(identity.accountEmail ? [identity.accountEmail] : []);
  if (entry.email && userEmails.has(entry.email)) return true;
  for (const em of userEmails) {
    if (em && rawLower.includes(em)) return true;
  }
  if (entry.name) {
    if (identity.fullNames.has(entry.name)) return true;
    if (identity.aliasesLower.has(entry.name)) return true;
    const parts = entry.name.split(/\s+/).filter(Boolean);
    if (parts.length === 1 && parts[0].length >= 3 && identity.firstNameLower) {
      if (parts[0] === identity.firstNameLower) return true;
    }
  }
  return false;
}

function resolveRecipientRole(email = {}, identity = null) {
  const id = identity || buildUserIdentity(email, {});
  const toList = (Array.isArray(email.toRecipients) ? email.toRecipients : [])
    .map(parseRecipientEntry)
    .filter(Boolean);
  const ccList = (Array.isArray(email.ccRecipients) ? email.ccRecipients : [])
    .map(parseRecipientEntry)
    .filter(Boolean);

  const toPosition = toList.findIndex((r) => recipientMatchesUser(r, id));
  const inTo = toPosition !== -1;
  const isPrimaryTo = toPosition === 0;
  const inCc = ccList.some((r) => recipientMatchesUser(r, id));
  const explicitRole = String(email.recipientRole || '').toLowerCase().trim();

  let recipientRole = 'unknown';
  if (inTo) {
    recipientRole = 'to';
  } else if (inCc) {
    recipientRole = 'cc';
  } else if (explicitRole === 'to' || explicitRole === 'cc' || explicitRole === 'bcc') {
    recipientRole = explicitRole;
  } else if (toList.length > 0 && id.hasIdentity) {
    recipientRole = 'dl';
  } else if (explicitRole === 'dl') {
    recipientRole = 'dl';
  }

  return {
    recipientRole,
    toCount: toList.length,
    ccCount: ccList.length,
    inTo,
    inCc,
    toPosition,
    isPrimaryTo,
  };
}

function isGroupSegment(seg) {
  const lower = String(seg || '').replace(/[.,!;:]+$/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
  if (!lower) return false;
  if (GROUP_SINGLE_TOKENS.has(lower)) return true;
  if (GROUP_SUFFIX_RE.test(lower)) {
    const words = lower.split(/\s+/);
    if (words.length <= 5) return true;
  }
  return false;
}

function cleanSalutationPersonName(rawSeg) {
  let s = String(rawSeg || '').replace(/[.,!;:]+$/g, '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  s = s.replace(HONORIFIC_RE, ' ').replace(/\s+/g, ' ').trim();
  s = s.replace(/^@/, '').trim();
  if (!s || s.length < 2 || s.length > 40) return '';
  if (/\d/.test(s)) return '';
  if (/[@#$%^*()_+={}[\]|\\<>?/]/.test(s)) return '';

  const words = s.split(/\s+/).filter(Boolean);
  if (words.length === 0 || words.length > 4) return '';

  // Reject if first word is a known non-name opener
  const firstLower = words[0].toLowerCase().replace(/[.'-]/g, '');
  if (NON_NAME_SALUTATION_WORDS.has(firstLower)) return '';

  // Reject if every word is a stopword or invalid
  for (const w of words) {
    const cleanW = w.replace(/[.'-]/g, '');
    if (!cleanW || !/^[a-zA-Z]+$/.test(cleanW)) return '';
    if (NON_NAME_SALUTATION_WORDS.has(cleanW.toLowerCase()) && words.length === 1) return '';
  }

  return s;
}

function parseSalutation(text) {
  const stripped = stripExternalBanner(text);
  if (!stripped) {
    return { type: 'none', names: [], hasGroup: false, raw: '' };
  }

  // Examine first 220 chars across lines
  const head = stripped.slice(0, 220);
  const greetMatch = head.match(
    /^\s*(hi|hello|hey|dear|greetings|namaste|respected|good\s+(?:morning|afternoon|evening))\b/i
  );
  let afterGreet = '';
  let greetPrefix = '';
  if (greetMatch) {
    greetPrefix = greetMatch[0].trim();
    afterGreet = head.slice(greetMatch[0].length);
  } else {
    // Allow direct honorific opening like "Dr. Priya Nair & Mr. Rajesh Kumar,"
    const honMatch = head.match(/^\s*((?:mr|ms|mrs|dr|prof)\.\s+[A-Za-z][^,!:\n]{1,90})[,!:\n]/i);
    if (!honMatch) {
      return { type: 'none', names: [], hasGroup: false, raw: '' };
    }
    greetPrefix = '';
    afterGreet = ` ${honMatch[0]}`;
  }

  // Immediately followed by punctuation or newline (e.g. "Hi," / "Good morning!" / "Hello\n...")
  if (/^\s*[,!:\n]/.test(afterGreet) || afterGreet.trim().length === 0) {
    return {
      type: 'generic',
      names: [],
      hasGroup: false,
      raw: greetPrefix,
    };
  }

  // Require whitespace after greeting word before target phrase
  if (!/^\s+/.test(afterGreet)) {
    return { type: 'none', names: [], hasGroup: false, raw: '' };
  }

  const targetChunk = afterGreet.trimStart();
  let target = '';
  const firstLine = targetChunk.split('\n')[0];
  const hasLineTerminator = targetChunk.includes('\n');
  let pos = 0;
  let foundTerminator = false;
  while (pos < firstLine.length && pos < 95) {
    const rest = firstLine.slice(pos);
    const segMatch = rest.match(/^((?:(?:mr|ms|mrs|dr|prof|smt|[a-z])\.\s*|[^,!:\n?.])+?)([,!:\n]|$)/i);
    if (!segMatch) break;
    const segText = segMatch[1];
    const delim = segMatch[2];
    pos += segMatch[0].length;
    if (delim === ',') {
      const afterComma = firstLine.slice(pos).trimStart();
      // Continue past comma if followed by another name/group item in a greeting list
      // e.g. "Alex, Jordan & Team," or "Alex, Jordan, and Priya,"
      const nextWordMatch = afterComma.match(/^([A-Za-z][A-Za-z.'-]*)/);
      const nextWord = nextWordMatch ? nextWordMatch[1].toLowerCase().replace(/[.'-]/g, '') : '';
      const looksLikeListContinuation = Boolean(
        afterComma &&
        !NON_NAME_SALUTATION_WORDS.has(nextWord) &&
        !FLATTENED_BODY_VERBS_RE.test(afterComma) &&
        /^(?:(?:mr|ms|mrs|dr|prof|smt)\.\s+)?[A-Z][A-Za-z.'-]*(?:\s+[A-Za-z.'-]+){0,2}\s*(?:,|&|\band\b|!|:|$)/i.test(afterComma)
      );
      const nextIsAndName = /^(?:and|&)\s+(?:(?:mr|ms|mrs|dr|prof|smt)\.\s+)?[A-Za-z]/i.test(afterComma);
      const nextIsGroup = /^(?:team|all|everyone|everybody|folks|colleagues)\s*(?:,|!|:|$)/i.test(afterComma);
      if (looksLikeListContinuation || nextIsAndName || nextIsGroup) {
        target += `${segText}, `;
        continue;
      }
      target += segText;
      foundTerminator = true;
      break;
    }
    target += segText;
    if (delim === '!' || delim === ':') {
      foundTerminator = true;
      break;
    }
    if (delim === '' && hasLineTerminator) {
      foundTerminator = true;
    }
    break;
  }
  target = target.trim();

  if (!foundTerminator && !target) {
    // Handle Outlook flattened preview without comma, e.g. "Hi Rajesh Sir please share..."
    const tokens = targetChunk.split(/\s+/).slice(0, 8);
    const collected = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (i > 0 && FLATTENED_BODY_VERBS_RE.test(tok)) {
        break;
      }
      if (/[.?!]/.test(tok)) {
        collected.push(tok.replace(/[.?!].*$/, ''));
        break;
      }
      collected.push(tok);
      if (collected.length >= 5) break;
    }
    target = collected.join(' ').trim();
    // Avoid misreading prose like "Hello from the engineering team"
    if (/^(?:from|to|just|hope|i|we|this|that|it|as|per|please|thank|thanks|quick|sorry)\b/i.test(target)) {
      return { type: 'generic', names: [], hasGroup: false, raw: greetPrefix };
    }
  } else if (!foundTerminator && target) {
    // Unpunctuated single line: trim off trailing prose verbs (e.g. "Hi Rajesh Sir please share")
    const tokens = target.split(/\s+/).slice(0, 8);
    const collected = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (i > 0 && FLATTENED_BODY_VERBS_RE.test(tok)) break;
      collected.push(tok);
      if (collected.length >= 5) break;
    }
    target = collected.join(' ').trim();
    if (/^(?:from|to|just|hope|i|we|this|that|it|as|per|please|thank|thanks|quick|sorry)\b/i.test(target)) {
      return { type: 'generic', names: [], hasGroup: false, raw: greetPrefix };
    }
  }

  if (!target) {
    return { type: 'generic', names: [], hasGroup: false, raw: greetPrefix };
  }

  const rawGreeting = `${greetPrefix} ${target}`.trim();
  const targetLower = target.toLowerCase().replace(/[.,!;:]+$/g, '').trim();

  if (/^(?:there|again|sir|madam|ma'?am|sir\s*\/\s*ma'?am|sir\s*\/\s*madam|friend|friends|to\s+whom\s+it\s+may\s+concern)$/i.test(targetLower)) {
    return { type: 'generic', names: [], hasGroup: false, raw: rawGreeting };
  }

  // Split multi-recipient greetings: "Alex, Jordan & Team", "Alex and Jordan", "Dr. A / Mr. B"
  const rawParts = target
    .split(/\s*(?:,|&|;|\band\b|\bplus\b)\s*/i)
    .map((p) => p.trim())
    .filter(Boolean);

  const names = [];
  let hasGroup = false;

  for (const part of rawParts) {
    if (/^(?:there|again|sir|madam|ma'?am|sir\s*\/\s*ma'?am|sir\s*\/\s*madam)$/i.test(part)) {
      continue;
    }
    if (isGroupSegment(part)) {
      hasGroup = true;
      continue;
    }
    const person = cleanSalutationPersonName(part);
    if (person) {
      names.push(person);
    }
  }

  if (names.length > 0) {
    return { type: 'named', names, hasGroup, raw: rawGreeting };
  }
  if (hasGroup) {
    return { type: 'group', names: [], hasGroup: true, raw: rawGreeting };
  }

  // If target failed name validation (e.g. "Hi please review..."), treat as generic rather than named
  return { type: 'generic', names: [], hasGroup: false, raw: greetPrefix };
}

function nameMatchesUser(salutationName, identity) {
  if (!salutationName || !identity || !identity.hasIdentity) return false;
  const clean = String(salutationName).replace(/\s+/g, ' ').trim();
  if (!clean) return false;
  // Guard all-caps hardware token "RAM"
  if (clean === 'RAM') return false;

  const lower = clean.toLowerCase();
  if (identity.fullNames.has(lower) || identity.aliasesLower.has(lower)) return true;

  const parts = lower.split(/\s+/).filter(Boolean);
  if (parts.length === 1) {
    const tok = parts[0];
    if (identity.nameTokens.has(tok)) return true;
    // >=3 char prefix match of user's first name (e.g. "Alex" -> "Alexander")
    if (
      tok.length >= 3 &&
      identity.firstNameLower.length >= 3 &&
      !NON_NAME_SALUTATION_WORDS.has(tok) &&
      identity.firstNameLower.startsWith(tok)
    ) {
      return true;
    }
    return false;
  }

  // Multi-word name: require first token match AND overlap with user's remaining name tokens
  if (parts.length >= 2 && identity.firstNameLower) {
    const first = parts[0];
    const firstMatches =
      first === identity.firstNameLower ||
      identity.aliasesLower.has(first) ||
      (first.length >= 3 && identity.firstNameLower.startsWith(first));
    if (firstMatches && identity.lastNameTokens.size > 0) {
      const restMatches = parts.slice(1).some((p) => identity.lastNameTokens.has(p));
      if (restMatches) return true;
    }
  }
  return false;
}

function nameMatchesPerson(salutationName, personName, personEmail) {
  const cleanSal = String(salutationName || '').replace(/\s+/g, ' ').trim();
  if (!cleanSal) return false;
  const syntheticIdentity = buildUserIdentity({
    accountName: personName || '',
    accountEmail: personEmail || '',
  }, {});
  return nameMatchesUser(cleanSal, syntheticIdentity);
}

function isHardwareCollision(text, startIdx, endIdx, matchedStr, tokenLower) {
  // Exact all-caps "RAM" in prose is always hardware memory
  if (tokenLower === 'ram' && matchedStr === 'RAM') {
    return true;
  }

  const before = text.slice(Math.max(0, startIdx - 32), startIdx);
  const after = text.slice(endIdx, Math.min(text.length, endIdx + 32));

  if (tokenLower.length <= 4) {
    if (HARDWARE_BEFORE_RE.test(before) || HARDWARE_AFTER_RE.test(after)) {
      return true;
    }
    // Reject short all-caps tokens (e.g. "SAN", "DEV", "OPS", "CPU", "RAM") unless followed by direct ask
    if (
      matchedStr.length <= 4 &&
      matchedStr === matchedStr.toUpperCase() &&
      /^[A-Z]+$/.test(matchedStr) &&
      !DIRECT_ASK_AFTER_RE.test(after)
    ) {
      return true;
    }
  }
  return false;
}

function detectUserMention(latestText, salutation, email = {}, identity = null) {
  const id = identity || buildUserIdentity(email, {});
  const text = String(latestText || '');

  const sal = salutation || parseSalutation(text);
  const salutationMatched = Boolean(
    sal.type === 'named' && sal.names.some((n) => nameMatchesUser(n, id))
  );

  // Rule 1: Outlook native @Mention flag
  if (email.mentioned === true) {
    return {
      mentioned: true,
      strength: 'strong',
      inBodyStrong: true,
      reason: 'Outlook @Mention',
    };
  }

  if (!id.hasIdentity) {
    return { mentioned: false, strength: 'none', inBodyStrong: false, reason: '' };
  }

  // Rule 2: Explicit @Name mention in latest text (avoid emails like foo@ram.com)
  const atRe = /(?:^|[\s(,\[{;])@([a-zA-Z][a-zA-Z0-9._-]{1,35}(?:\s+[a-zA-Z][a-zA-Z]{1,25})?)/g;
  let atMatch;
  while ((atMatch = atRe.exec(text)) !== null) {
    const rawCandidate = atMatch[1].trim();
    const parts = rawCandidate.split(/\s+/);
    const candidates = parts.length === 2 ? [rawCandidate, parts[0]] : [rawCandidate];
    for (const cand of candidates) {
      const lower = cand.toLowerCase();
      if (
        (id.emailLocal && lower === id.emailLocal) ||
        nameMatchesUser(cand === 'RAM' ? 'ram' : cand, id)
      ) {
        return {
          mentioned: true,
          strength: 'strong',
          inBodyStrong: true,
          reason: '@Mentioned in latest message',
        };
      }
    }
  }

  // Rule 3: Body prose mentions (excluding the greeting span itself)
  const bodyAfterGreeting = sal.raw && text.toLowerCase().startsWith(sal.raw.toLowerCase())
    ? text.slice(sal.raw.length)
    : text;

  const candidateTokens = new Set();
  for (const fn of id.fullNames) {
    if (fn.length >= 3) candidateTokens.add(fn);
  }
  for (const al of id.aliasesLower) {
    if (al.length >= 3 && !NON_NAME_SALUTATION_WORDS.has(al)) candidateTokens.add(al);
  }
  if (id.firstNameLower.length >= 3 && !NON_NAME_SALUTATION_WORDS.has(id.firstNameLower)) {
    candidateTokens.add(id.firstNameLower);
  }

  // Longer phrases first so full name matches before first name
  const sortedTokens = Array.from(candidateTokens).sort((a, b) => b.length - a.length);
  let sawWeak = false;
  let sawDirectAsk = false;

  for (const tok of sortedTokens) {
    const re = new RegExp(`(?<![a-zA-Z0-9_@])${escapeRegExp(tok)}(?![a-zA-Z0-9_])`, 'gi');
    let m;
    while ((m = re.exec(bodyAfterGreeting)) !== null) {
      const start = m.index;
      const end = start + m[0].length;
      if (isHardwareCollision(bodyAfterGreeting, start, end, m[0], tok)) {
        continue;
      }

      const before = bodyAfterGreeting.slice(Math.max(0, start - 42), start);
      const after = bodyAfterGreeting.slice(end, Math.min(bodyAfterGreeting.length, end + 80));
      const clauseAfter = after.split(/[.!\n]/)[0];

      const isThirdPerson =
        THIRD_PERSON_BEFORE_RE.test(before) ||
        THIRD_PERSON_DIRECT_BEFORE_RE.test(before) ||
        THIRD_PERSON_AFTER_RE.test(after);

      const isCourtesy = /\b(?:thanks|thank\s+you|thx|tx|kudos|cheers)\s*$/i.test(before);
      const isStrongAsk = !isThirdPerson && (
        DIRECT_ASK_AFTER_RE.test(clauseAfter) ||
        DIRECT_ASK_BEFORE_RE.test(before) ||
        ((/(?:^|[.!\n]\s*)$/.test(before) || isCourtesy) && /^\s*,\s*(?:please|pls|can|could|would|will|quick|thoughts|any\s+update|do\s+you|are\s+you|also\b)/i.test(clauseAfter)) ||
        (/^\s*[,:-]?\s*[^.!\n]{0,45}\?/.test(clauseAfter) && !isCourtesy)
      );

      if (isStrongAsk) {
        sawDirectAsk = true;
        break;
      }
      sawWeak = true;
    }
    if (sawDirectAsk) break;
  }

  if (sawDirectAsk) {
    return {
      mentioned: true,
      strength: 'strong',
      inBodyStrong: true,
      reason: 'Directly asked in latest message',
    };
  }

  if (salutationMatched) {
    return {
      mentioned: true,
      strength: 'strong',
      inBodyStrong: false,
      reason: 'Addressed in greeting',
    };
  }

  if (sawWeak) {
    return {
      mentioned: false,
      strength: 'weak',
      inBodyStrong: false,
      reason: 'Indirect mention only',
    };
  }

  return { mentioned: false, strength: 'none', inBodyStrong: false, reason: '' };
}

function detectExplicitFyi(latestText = '', subject = '') {
  const subj = String(subject || '').trim();
  const body = String(latestText || '').trim();

  if (
    /^\s*(?:fyi|for\s+your\s+info(?:rmation)?)\s*[:\-–—]/i.test(subj) ||
    /\bfor\s+your\s+(?:info(?:rmation)?|reference|awareness)\b/i.test(subj) ||
    /\bno\s+action\s+(?:needed|required)\b/i.test(subj)
  ) {
    return true;
  }

  if (!body) return false;
  return (
    /\bno\s+action\s+(?:is\s+)?(?:needed|required)(?:\s+(?:from|on)\s+(?:your\s+end|you|your\s+side))?\b/i.test(body) ||
    /\b(?:just\s+)?(?:keeping|looping|putting|adding|cc'?ing|copying)\s+(?:you|all|everyone|team)\s+(?:in|on)\s+(?:the\s+)?loop\b/i.test(body) ||
    /\bfor\s+your\s+(?:information|info|awareness|reference|records|visibility)(?:\s+only)?\b/i.test(body) ||
    /\bfor\s+visibility\b/i.test(body) ||
    /\bfyi\s+only\b/i.test(body) ||
    /^\s*fyi\b[,:!\s-]/i.test(body) ||
    /\bnothing\s+(?:needed|required)\s+from\s+(?:you|your\s+end|your\s+side)\b/i.test(body) ||
    /\bjust\s+(?:an|a\s+quick)\s+(?:fyi|heads[- ]?up|update)\b/i.test(body) ||
    /\bno\s+(?:reply|response)\s+(?:needed|required)\b/i.test(body)
  );
}

function detectSelfSent(email = {}, identity = null) {
  const id = identity || buildUserIdentity(email, {});
  const userEmails = id.emails instanceof Set ? id.emails : new Set(id.accountEmail ? [id.accountEmail] : []);
  if (userEmails.size === 0) return false;
  const senderEmail = sanitizeAccountEmail(email.senderEmail || '');
  return Boolean(senderEmail && userEmails.has(senderEmail));
}

function analyzeInvolvement(email = {}, config = {}) {
  const identity = buildUserIdentity(email, config);
  const latestText = extractLatestMessageText(
    email.bodyExcerpt || '',
    email.preview || '',
    email.latestBodyExcerpt || ''
  );
  const priorThreadContext = extractPriorThreadContext(
    email.bodyExcerpt || '',
    latestText,
    email.threadHistory || [],
    email.threadContext || ''
  );
  const subject = String(email.subject || '').trim();
  const isForwarded = /^\s*(?:fw|fwd)\s*:/i.test(subject);

  const salutation = parseSalutation(latestText);
  const roleInfo = resolveRecipientRole(email, identity);
  const mention = detectUserMention(latestText, salutation, email, identity);
  const isExplicitFyi = detectExplicitFyi(latestText, subject);
  const isSelfSent = detectSelfSent(email, identity);

  const addressedNames = salutation.type === 'named' ? salutation.names : [];
  const addressedToGroup = salutation.type === 'group';
  const addressedToUser = Boolean(
    salutation.type === 'named' && salutation.names.some((n) => nameMatchesUser(n, identity))
  );

  // Forwarded email guard: blank forward where greeting matches sender, or sole To: forward
  const senderMatchesGreeting = Boolean(
    isForwarded &&
    addressedNames.length > 0 &&
    addressedNames.every((n) => nameMatchesPerson(n, email.sender, email.senderEmail))
  );
  const isSoleToForward = Boolean(isForwarded && roleInfo.recipientRole === 'to' && roleInfo.toCount === 1);
  const isForwardedToUser = Boolean(senderMatchesGreeting || isSoleToForward);

  const isSoleToRecipient = roleInfo.recipientRole === 'to' && roleInfo.toCount === 1;
  const addressedToOther = Boolean(
    identity.hasIdentity &&
    salutation.type === 'named' &&
    addressedNames.length > 0 &&
    !addressedToUser &&
    !isForwardedToUser &&
    !isSoleToRecipient
  );

  const userMentioned = mention.strength === 'strong';
  let involvement = 'direct_unknown';
  let isPassiveLoop = false;
  let involvementReason = '';

  if (isSelfSent) {
    involvement = 'self_sent';
    isPassiveLoop = true;
    involvementReason = 'Sent by you';
  } else if (roleInfo.recipientRole === 'cc') {
    if (userMentioned) {
      involvement = 'cc_mentioned';
      isPassiveLoop = false;
      involvementReason = mention.reason || 'CC · Directly mentioned';
    } else {
      involvement = 'cc_fyi';
      isPassiveLoop = true;
      involvementReason = mention.strength === 'weak' ? 'CC (indirect mention only)' : 'You are in CC';
    }
  } else if (addressedToOther && !userMentioned) {
    involvement = 'other_addressed';
    isPassiveLoop = true;
    involvementReason = `Addressed to ${addressedNames.slice(0, 2).join(', ')}`;
  } else if (roleInfo.isPrimaryTo && !isExplicitFyi) {
    involvement = 'direct_user';
    isPassiveLoop = false;
    involvementReason = roleInfo.toCount === 1 ? 'Direct email to you' : 'Primary recipient (1st in To)';
  } else if (addressedToGroup && !userMentioned && !isSoleToRecipient) {
    involvement = 'group_fyi';
    isPassiveLoop = true;
    involvementReason = 'Group greeting';
  } else if (isExplicitFyi && !mention.inBodyStrong) {
    involvement = 'explicit_fyi';
    isPassiveLoop = true;
    involvementReason = 'Marked FYI / no action needed';
  } else if (roleInfo.recipientRole === 'dl' && !userMentioned) {
    involvement = 'group_fyi';
    isPassiveLoop = true;
    involvementReason = 'Sent to distribution list';
  } else if (addressedToUser || roleInfo.recipientRole === 'to' || (userMentioned && (addressedToGroup || isExplicitFyi))) {
    involvement = 'direct_user';
    isPassiveLoop = false;
    involvementReason = addressedToUser
      ? 'Addressed to you'
      : mention.inBodyStrong
        ? mention.reason
        : 'In To field';
  }

  return {
    recipientRole: roleInfo.recipientRole,
    toCount: roleInfo.toCount,
    ccCount: roleInfo.ccCount,
    toPosition: roleInfo.toPosition,
    isPrimaryTo: roleInfo.isPrimaryTo,
    addressedToUser,
    addressedToOther,
    addressedToGroup,
    addressedNames,
    userMentioned,
    mentionStrength: mention.strength,
    isExplicitFyi,
    isSelfSent,
    isForwardedToUser,
    isPassiveLoop,
    involvement,
    involvementReason,
    latestText,
    priorThreadContext,
  };
}

module.exports = {
  COMMON_TLDS,
  GLUED_TLD_RE,
  stripPuaGlyphs,
  sanitizeAccountEmail,
  buildUserIdentity,
  stripExternalBanner,
  extractLatestMessageText,
  extractPriorThreadContext,
  resolveRecipientRole,
  parseSalutation,
  detectUserMention,
  detectExplicitFyi,
  detectSelfSent,
  analyzeInvolvement,
};
