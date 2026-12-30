(function (root) {
  'use strict';

  const MailPulseConstants = {
    DEFAULT_BRIDGE_URL: 'http://127.0.0.1:47821',
    DEFAULT_POLL_INTERVAL_MS: 8000,
    OUTLOOK_HOSTS: [
      'outlook.office.com',
      'outlook.office365.com',
      'outlook.cloud.microsoft',
      'outlook.live.com',
    ],
    OUTLOOK_URL_PATTERNS: [
      'https://outlook.office.com/*',
      'https://outlook.office365.com/*',
      'https://outlook.cloud.microsoft/*',
      'https://outlook.live.com/*',
      'https://*.outlook.office.com/*',
      'https://*.outlook.office365.com/*',
      'https://*.outlook.cloud.microsoft/*',
      'https://*.outlook.live.com/*',
      'https://outlook.microsoft.com/*',
      'https://*.mcas.ms/*',
    ],
    PROFILE_COLORS: [
      { id: 'indigo', hex: '#6366f1', label: 'Indigo' },
      { id: 'emerald', hex: '#10b981', label: 'Emerald' },
      { id: 'amber', hex: '#f59e0b', label: 'Amber' },
      { id: 'rose', hex: '#f43f5e', label: 'Rose' },
      { id: 'sky', hex: '#0ea5e9', label: 'Sky' },
      { id: 'violet', hex: '#8b5cf6', label: 'Violet' },
      { id: 'teal', hex: '#14b8a6', label: 'Teal' },
      { id: 'orange', hex: '#f97316', label: 'Orange' },
    ],
    SNOOZE_PRESETS: [
      { id: '15m', label: '15m', minutes: 15 },
      { id: '1h', label: '1h', minutes: 60 },
      { id: '3h', label: '3h', minutes: 180 },
      { id: 'tomorrow', label: 'Tomorrow', minutes: null },
    ],
    MSG: {
      OUTLOOK_BATCH: 'OUTLOOK_BATCH',
      TRIGGER_SCAN: 'TRIGGER_SCAN',
      FOCUS_EMAIL: 'FOCUS_EMAIL',
      WIDGET_POLL: 'WIDGET_POLL',
      EMAIL_ACTION: 'EMAIL_ACTION',
      FOCUS_EMAIL_OR_PROFILE: 'FOCUS_EMAIL_OR_PROFILE',
      GET_LOCAL_CONFIG: 'GET_LOCAL_CONFIG',
      SAVE_LOCAL_CONFIG: 'SAVE_LOCAL_CONFIG',
      GET_BRIDGE_SETTINGS: 'GET_BRIDGE_SETTINGS',
      SAVE_BRIDGE_SETTINGS: 'SAVE_BRIDGE_SETTINGS',
      TEST_CONNECTION: 'TEST_CONNECTION',
      TEST_LLM: 'TEST_LLM',
      TEST_TEAMS: 'TEST_TEAMS',
      GOAL_ADD: 'GOAL_ADD',
      GOAL_ACTION: 'GOAL_ACTION',
      GOAL_CARRY_OVER: 'GOAL_CARRY_OVER',
      GOAL_SEND_RECAP: 'GOAL_SEND_RECAP',
      GOAL_ACK: 'GOAL_ACK',
      FORCE_SYNC: 'FORCE_SYNC',
    },
    STORAGE_KEYS: {
      LOCAL_CONFIG: 'mailpulseLocalConfig',
      STATE: 'mailpulseState',
      CONNECTION: 'mailpulseConnection',
      OUTLOOK_STATUS: 'mailpulseOutlookStatus',
      LAST_SYNC_VERSION: 'mailpulseLastVersion',
      NOTIFICATION_TARGETS: 'mailpulseNotifTargets',
      RECENT_NOTIFICATIONS: 'mailpulseRecentNotifs',
    },
  };

  root.MailPulseConstants = MailPulseConstants;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = MailPulseConstants;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
