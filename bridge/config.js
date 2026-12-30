'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { sanitizeAccountEmail } = require('./addressing');

const DEFAULT_DATA_DIR = path.join(__dirname, 'data');

const DEFAULT_ROLE_CONTEXT =
  'Solution Architect — prioritize real customer/client emails, presales/RFP/opportunity discussions, project or technical architecture queries, escalations, and direct official requests from colleagues. Ignore promotions, ads, newsletters, Microsoft Teams notifications, automated meeting recaps (Read AI/Otter), calendar reminders, and system/quarantine notices.';

const DEFAULT_SUMMARIZER = {
  provider: 'local', // 'local' | 'ollama' | 'gemini' | 'openai'
  baseUrl: 'http://127.0.0.1:11434',
  model: 'llama3.2',
  apiKey: '',
  minScoreForLlm: 30,
};

const DEFAULT_TEAMS = {
  enabled: false,
  webhookUrl: '',
  minPriority: 'needs_reply', // 'critical' | 'needs_reply' | 'all_work'
  repeatReminders: true,
  payloadFormat: 'adaptive_card', // 'adaptive_card' | 'simple_json'
  enabledAt: null,
};

const DEFAULT_GOALS = {
  enabled: true,
  reminderIntervalMinutes: 120,
  endOfDayTime: '17:30',
  workdayStartHour: 9,
  workdayEndHour: 20,
  sendToTeams: true,
};

function createDefaultConfig() {
  return {
    host: '127.0.0.1',
    port: 47821,
    token: crypto.randomBytes(16).toString('hex'),
    vipSenders: [],
    ignoredSenders: [],
    urgentKeywords: [],
    userAliases: [],
    userEmails: [],
    treatCcAsFyi: true,
    filterNoise: true,
    ignoreReadEmails: true,
    maxEmailAgeHours: 24,
    userRoleContext: DEFAULT_ROLE_CONTEXT,
    reminderIntervals: {
      critical: 15,
      high: 30,
    },
    summarizer: { ...DEFAULT_SUMMARIZER },
    teams: { ...DEFAULT_TEAMS },
    goals: { ...DEFAULT_GOALS },
  };
}

function normalizeStringList(input) {
  const arr = Array.isArray(input)
    ? input
    : typeof input === 'string'
      ? input.split(/[,\n;]+/)
      : [];
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    const cleaned = String(item || '').trim().toLowerCase();
    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
    }
  }
  return out;
}

function normalizeEmailList(input) {
  const arr = Array.isArray(input)
    ? input
    : typeof input === 'string'
      ? input.split(/[,\n;]+/)
      : [];
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    const cleaned = sanitizeAccountEmail(String(item || ''));
    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
    }
  }
  return out;
}

function atomicWriteJson(filePath, data, { compact = false } = {}) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  const payload = compact ? JSON.stringify(data) : JSON.stringify(data, null, 2);
  fs.writeFileSync(tmpPath, payload, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function normalizeConfig(raw, fallback = createDefaultConfig()) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const s = src.summarizer && typeof src.summarizer === 'object' ? src.summarizer : {};
  const r = src.reminderIntervals && typeof src.reminderIntervals === 'object' ? src.reminderIntervals : {};
  const t = src.teams && typeof src.teams === 'object' ? src.teams : {};
  const g = src.goals && typeof src.goals === 'object' ? src.goals : {};
  const fbGoals = fallback.goals || DEFAULT_GOALS;
  const rawEod = typeof g.endOfDayTime === 'string' ? g.endOfDayTime.trim() : '';
  const validEod = /^([01]\d|2[0-3]):[0-5]\d$/.test(rawEod) ? rawEod : fbGoals.endOfDayTime;

  const allowedProviders = new Set(['local', 'ollama', 'gemini', 'openai']);
  const provider = allowedProviders.has(s.provider) ? s.provider : fallback.summarizer.provider;
  const allowedTeamsPriorities = new Set(['critical', 'needs_reply', 'all_work']);
  const allowedTeamsFormats = new Set(['adaptive_card', 'simple_json']);
  const fbTeams = fallback.teams || DEFAULT_TEAMS;
  const teamsMinPriority = allowedTeamsPriorities.has(t.minPriority) ? t.minPriority : fbTeams.minPriority;
  const teamsFormat = allowedTeamsFormats.has(t.payloadFormat) ? t.payloadFormat : fbTeams.payloadFormat;
  const teamsEnabledAt = Number.isFinite(Number(t.enabledAt)) && Number(t.enabledAt) > 0
    ? Number(t.enabledAt)
    : (fbTeams.enabledAt || null);

  return {
    host: typeof src.host === 'string' && src.host.trim() ? src.host.trim() : fallback.host,
    port: clampInt(src.port, 0, 65535, fallback.port),
    token: typeof src.token === 'string' && src.token.trim().length >= 8 ? src.token.trim() : fallback.token,
    vipSenders: normalizeStringList(src.vipSenders !== undefined ? src.vipSenders : fallback.vipSenders),
    ignoredSenders: normalizeStringList(src.ignoredSenders !== undefined ? src.ignoredSenders : fallback.ignoredSenders),
    urgentKeywords: normalizeStringList(src.urgentKeywords !== undefined ? src.urgentKeywords : fallback.urgentKeywords),
    userAliases: normalizeStringList(src.userAliases !== undefined ? src.userAliases : fallback.userAliases),
    userEmails: normalizeEmailList(src.userEmails !== undefined ? src.userEmails : fallback.userEmails),
    treatCcAsFyi: typeof src.treatCcAsFyi === 'boolean' ? src.treatCcAsFyi : (typeof fallback.treatCcAsFyi === 'boolean' ? fallback.treatCcAsFyi : true),
    filterNoise: typeof src.filterNoise === 'boolean' ? src.filterNoise : fallback.filterNoise,
    ignoreReadEmails: typeof src.ignoreReadEmails === 'boolean' ? src.ignoreReadEmails : fallback.ignoreReadEmails,
    maxEmailAgeHours: clampInt(src.maxEmailAgeHours, 1, 720, fallback.maxEmailAgeHours),
    userRoleContext: typeof src.userRoleContext === 'string' && src.userRoleContext.trim()
      ? src.userRoleContext.trim().slice(0, 800)
      : fallback.userRoleContext,
    reminderIntervals: {
      critical: clampInt(r.critical, 1, 1440, fallback.reminderIntervals.critical),
      high: clampInt(r.high, 1, 1440, fallback.reminderIntervals.high),
    },
    summarizer: {
      provider,
      baseUrl: typeof s.baseUrl === 'string' && s.baseUrl.trim() ? s.baseUrl.trim().replace(/\/+$/, '') : fallback.summarizer.baseUrl,
      model: typeof s.model === 'string' && s.model.trim() ? s.model.trim() : fallback.summarizer.model,
      apiKey: typeof s.apiKey === 'string' ? s.apiKey.trim() : fallback.summarizer.apiKey,
      minScoreForLlm: clampInt(s.minScoreForLlm, 0, 100, fallback.summarizer.minScoreForLlm),
    },
    teams: {
      enabled: typeof t.enabled === 'boolean' ? t.enabled : Boolean(fbTeams.enabled),
      webhookUrl: typeof t.webhookUrl === 'string' ? t.webhookUrl.trim() : (fbTeams.webhookUrl || ''),
      minPriority: teamsMinPriority,
      repeatReminders: typeof t.repeatReminders === 'boolean' ? t.repeatReminders : Boolean(fbTeams.repeatReminders),
      payloadFormat: teamsFormat,
      enabledAt: teamsEnabledAt,
    },
    goals: {
      enabled: typeof g.enabled === 'boolean' ? g.enabled : Boolean(fbGoals.enabled),
      reminderIntervalMinutes: clampInt(g.reminderIntervalMinutes, 15, 720, fbGoals.reminderIntervalMinutes),
      endOfDayTime: validEod,
      workdayStartHour: clampInt(g.workdayStartHour, 0, 23, fbGoals.workdayStartHour),
      workdayEndHour: clampInt(g.workdayEndHour, 1, 24, fbGoals.workdayEndHour),
      sendToTeams: typeof g.sendToTeams === 'boolean' ? g.sendToTeams : Boolean(fbGoals.sendToTeams),
    },
  };
}

function loadConfig(dataDir = DEFAULT_DATA_DIR) {
  const filePath = path.join(dataDir, 'config.json');
  fs.mkdirSync(dataDir, { recursive: true });
  if (fs.existsSync(filePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      const cfg = normalizeConfig(parsed);
      // Persist if any required field (e.g., token) was missing or repaired
      if (!parsed.token || parsed.token.length < 8) {
        atomicWriteJson(filePath, cfg);
      }
      return { config: cfg, configPath: filePath, created: false };
    } catch {
      const cfg = createDefaultConfig();
      atomicWriteJson(filePath, cfg);
      return { config: cfg, configPath: filePath, created: true };
    }
  }
  const cfg = createDefaultConfig();
  atomicWriteJson(filePath, cfg);
  return { config: cfg, configPath: filePath, created: true };
}

function saveConfig(config, dataDir = DEFAULT_DATA_DIR) {
  const filePath = path.join(dataDir, 'config.json');
  const normalized = normalizeConfig(config);
  atomicWriteJson(filePath, normalized);
  return normalized;
}

function maskApiKey(key) {
  const k = typeof key === 'string' ? key.trim() : '';
  if (!k) return '';
  if (k.length <= 4) return '****';
  return `****${k.slice(-4)}`;
}

function maskWebhookUrl(url) {
  const u = typeof url === 'string' ? url.trim() : '';
  if (!u) return '';
  try {
    const parsed = new URL(u);
    return `${parsed.origin}/…${u.slice(-6)}`;
  } catch {
    return maskApiKey(u);
  }
}

function getPublicSettings(config) {
  const rawKey = config.summarizer?.apiKey || '';
  const rawWebhook = config.teams?.webhookUrl || '';
  return {
    host: config.host,
    port: config.port,
    vipSenders: [...(config.vipSenders || [])],
    ignoredSenders: [...(config.ignoredSenders || [])],
    urgentKeywords: [...(config.urgentKeywords || [])],
    userAliases: [...(config.userAliases || [])],
    userEmails: [...(config.userEmails || [])],
    treatCcAsFyi: config.treatCcAsFyi !== false,
    filterNoise: config.filterNoise !== false,
    ignoreReadEmails: config.ignoreReadEmails !== false,
    maxEmailAgeHours: config.maxEmailAgeHours ?? 24,
    userRoleContext: config.userRoleContext || DEFAULT_ROLE_CONTEXT,
    reminderIntervals: {
      critical: config.reminderIntervals?.critical ?? 15,
      high: config.reminderIntervals?.high ?? 30,
    },
    summarizer: {
      provider: config.summarizer?.provider || 'local',
      baseUrl: config.summarizer?.baseUrl || DEFAULT_SUMMARIZER.baseUrl,
      model: config.summarizer?.model || DEFAULT_SUMMARIZER.model,
      minScoreForLlm: config.summarizer?.minScoreForLlm ?? 30,
      hasApiKey: Boolean(rawKey),
      apiKeyMasked: maskApiKey(rawKey),
    },
    teams: {
      enabled: Boolean(config.teams?.enabled),
      minPriority: config.teams?.minPriority || DEFAULT_TEAMS.minPriority,
      repeatReminders: Boolean(config.teams?.repeatReminders),
      payloadFormat: config.teams?.payloadFormat || DEFAULT_TEAMS.payloadFormat,
      enabledAt: config.teams?.enabledAt || null,
      hasWebhookUrl: Boolean(rawWebhook),
      webhookUrlMasked: maskWebhookUrl(rawWebhook),
    },
    goals: {
      enabled: config.goals?.enabled !== false,
      reminderIntervalMinutes: config.goals?.reminderIntervalMinutes ?? DEFAULT_GOALS.reminderIntervalMinutes,
      endOfDayTime: config.goals?.endOfDayTime || DEFAULT_GOALS.endOfDayTime,
      workdayStartHour: config.goals?.workdayStartHour ?? DEFAULT_GOALS.workdayStartHour,
      workdayEndHour: config.goals?.workdayEndHour ?? DEFAULT_GOALS.workdayEndHour,
      sendToTeams: config.goals?.sendToTeams !== false,
    },
  };
}

function updateSettings(current, patch) {
  const p = patch && typeof patch === 'object' ? patch : {};
  const ps = p.summarizer && typeof p.summarizer === 'object' ? p.summarizer : {};
  const pt = p.teams && typeof p.teams === 'object' ? p.teams : {};
  const pg = p.goals && typeof p.goals === 'object' ? p.goals : {};
  const prevGoals = current.goals || DEFAULT_GOALS;

  let nextApiKey = current.summarizer?.apiKey || '';
  if (ps.clearApiKey === true) {
    nextApiKey = '';
  } else if (typeof ps.apiKey === 'string' && ps.apiKey.trim().length > 0) {
    nextApiKey = ps.apiKey.trim();
  }

  const prevTeams = current.teams || DEFAULT_TEAMS;
  let nextWebhookUrl = prevTeams.webhookUrl || '';
  if (pt.clearWebhookUrl === true) {
    nextWebhookUrl = '';
  } else if (typeof pt.webhookUrl === 'string' && pt.webhookUrl.trim().length > 0) {
    nextWebhookUrl = pt.webhookUrl.trim();
  }

  const nextTeamsEnabled = typeof pt.enabled === 'boolean' ? pt.enabled : Boolean(prevTeams.enabled);
  const nextTeamsEnabledAt = nextTeamsEnabled && !prevTeams.enabled
    ? Date.now()
    : (nextTeamsEnabled ? (prevTeams.enabledAt || Date.now()) : null);

  const nextBaseUrl = typeof ps.baseUrl === 'string' && ps.baseUrl.trim()
    ? ps.baseUrl.trim().replace(/\/+$/, '')
    : (current.summarizer?.baseUrl || DEFAULT_SUMMARIZER.baseUrl);

  const nextModel = typeof ps.model === 'string' && ps.model.trim()
    ? ps.model.trim()
    : (current.summarizer?.model || DEFAULT_SUMMARIZER.model);

  return normalizeConfig({
    ...current,
    vipSenders: p.vipSenders !== undefined ? p.vipSenders : current.vipSenders,
    ignoredSenders: p.ignoredSenders !== undefined ? p.ignoredSenders : current.ignoredSenders,
    urgentKeywords: p.urgentKeywords !== undefined ? p.urgentKeywords : current.urgentKeywords,
    userAliases: p.userAliases !== undefined ? p.userAliases : current.userAliases,
    userEmails: p.userEmails !== undefined ? p.userEmails : current.userEmails,
    treatCcAsFyi: typeof p.treatCcAsFyi === 'boolean' ? p.treatCcAsFyi : (current.treatCcAsFyi !== false),
    filterNoise: typeof p.filterNoise === 'boolean' ? p.filterNoise : current.filterNoise,
    ignoreReadEmails: typeof p.ignoreReadEmails === 'boolean' ? p.ignoreReadEmails : current.ignoreReadEmails,
    maxEmailAgeHours: p.maxEmailAgeHours !== undefined ? p.maxEmailAgeHours : current.maxEmailAgeHours,
    userRoleContext: typeof p.userRoleContext === 'string' ? p.userRoleContext : current.userRoleContext,
    reminderIntervals: p.reminderIntervals !== undefined
      ? { ...current.reminderIntervals, ...p.reminderIntervals }
      : current.reminderIntervals,
    summarizer: {
      provider: ps.provider !== undefined ? ps.provider : current.summarizer?.provider,
      baseUrl: nextBaseUrl,
      model: nextModel,
      apiKey: nextApiKey,
      minScoreForLlm: ps.minScoreForLlm !== undefined ? ps.minScoreForLlm : current.summarizer?.minScoreForLlm,
    },
    teams: {
      enabled: nextTeamsEnabled,
      webhookUrl: nextWebhookUrl,
      minPriority: pt.minPriority !== undefined ? pt.minPriority : prevTeams.minPriority,
      repeatReminders: pt.repeatReminders !== undefined ? pt.repeatReminders : prevTeams.repeatReminders,
      payloadFormat: pt.payloadFormat !== undefined ? pt.payloadFormat : prevTeams.payloadFormat,
      enabledAt: nextTeamsEnabledAt,
    },
    goals: {
      enabled: typeof pg.enabled === 'boolean' ? pg.enabled : prevGoals.enabled,
      reminderIntervalMinutes: pg.reminderIntervalMinutes !== undefined ? pg.reminderIntervalMinutes : prevGoals.reminderIntervalMinutes,
      endOfDayTime: pg.endOfDayTime !== undefined ? pg.endOfDayTime : prevGoals.endOfDayTime,
      workdayStartHour: pg.workdayStartHour !== undefined ? pg.workdayStartHour : prevGoals.workdayStartHour,
      workdayEndHour: pg.workdayEndHour !== undefined ? pg.workdayEndHour : prevGoals.workdayEndHour,
      sendToTeams: typeof pg.sendToTeams === 'boolean' ? pg.sendToTeams : prevGoals.sendToTeams,
    },
  }, current);
}

function addIgnoredSender(config, entry) {
  const cleaned = String(entry || '').trim().toLowerCase();
  if (!cleaned) return config;
  const current = Array.isArray(config.ignoredSenders) ? config.ignoredSenders : [];
  const nextIgnored = current.includes(cleaned) ? current : [...current, cleaned];
  const nextVip = (Array.isArray(config.vipSenders) ? config.vipSenders : []).filter(
    (v) => String(v || '').trim().toLowerCase() !== cleaned
  );
  return normalizeConfig({
    ...config,
    ignoredSenders: nextIgnored,
    vipSenders: nextVip,
  }, config);
}

module.exports = {
  DEFAULT_DATA_DIR,
  DEFAULT_ROLE_CONTEXT,
  DEFAULT_SUMMARIZER,
  DEFAULT_TEAMS,
  DEFAULT_GOALS,
  createDefaultConfig,
  atomicWriteJson,
  normalizeStringList,
  loadConfig,
  saveConfig,
  getPublicSettings,
  updateSettings,
  addIgnoredSender,
  maskApiKey,
  maskWebhookUrl,
};
