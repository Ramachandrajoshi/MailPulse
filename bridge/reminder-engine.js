'use strict';

const PRIORITY_RANK = {
  critical: 3,
  high: 2,
  normal: 1,
  low: 0,
};

function getIntervalMinutes(priority, boosted, config) {
  const intervals = config?.reminderIntervals || {};
  if (priority === 'critical') return Number(intervals.critical) > 0 ? Number(intervals.critical) : 15;
  if (priority === 'high') return Number(intervals.high) > 0 ? Number(intervals.high) : 30;
  if (boosted) return 60;
  return 60;
}

function evaluateReminders(emails, config = {}, now = Date.now()) {
  const list = Array.isArray(emails) ? emails : Object.values(emails || {});
  const needsReplyList = [];
  const dueReminders = [];
  const snoozedList = [];
  const activeUnread = [];
  const filteredList = [];

  for (const email of list) {
    if (!email || email.status === 'done' || email.status === 'dismissed') {
      continue;
    }

    const isSnoozed = Boolean(email.snoozedUntil && email.snoozedUntil > now);
    const waitingMinutes = Math.max(0, Math.floor((now - (email.firstSeenAt || now)) / 60000));
    const enriched = { ...email, waitingMinutes };

    if (isSnoozed) {
      snoozedList.push(enriched);
      continue;
    }

    // Filtered noise stays visible only in the Filtered tab unless user pinned/boosted it
    if (email.isNoise && !email.boosted) {
      filteredList.push(enriched);
      continue;
    }

    if (email.unread) {
      activeUnread.push(enriched);
    }

    const isActionable = Boolean(
      email.needsReply ||
      email.boosted ||
      email.flagged ||
      (email.unread && (email.priority === 'critical' || email.priority === 'high'))
    );

    if (!isActionable) {
      continue;
    }

    needsReplyList.push(enriched);

    const intervalMin = getIntervalMinutes(email.priority, email.boosted, config);
    const intervalMs = intervalMin * 60000;
    const overdue = !email.lastRemindedAt || (now - email.lastRemindedAt >= intervalMs);
    if (overdue) {
      dueReminders.push({
        ...enriched,
        reminderIntervalMinutes: intervalMin,
        isFirstReminder: !email.lastRemindedAt,
      });
    }
  }

  const sortActionable = (a, b) => {
    const aBoost = a.boosted ? 1 : 0;
    const bBoost = b.boosted ? 1 : 0;
    if (aBoost !== bBoost) return bBoost - aBoost;

    const aRank = PRIORITY_RANK[a.priority] ?? 0;
    const bRank = PRIORITY_RANK[b.priority] ?? 0;
    if (aRank !== bRank) return bRank - aRank;

    const aReply = a.needsReply ? 1 : 0;
    const bReply = b.needsReply ? 1 : 0;
    if (aReply !== bReply) return bReply - aReply;

    if ((a.importanceScore || 0) !== (b.importanceScore || 0)) {
      return (b.importanceScore || 0) - (a.importanceScore || 0);
    }

    return (b.firstSeenAt || 0) - (a.firstSeenAt || 0);
  };

  needsReplyList.sort(sortActionable);
  dueReminders.sort(sortActionable);
  snoozedList.sort((a, b) => (a.snoozedUntil || 0) - (b.snoozedUntil || 0));
  filteredList.sort((a, b) => (b.lastSeenAt || b.firstSeenAt || 0) - (a.lastSeenAt || a.firstSeenAt || 0));

  const counts = {
    needsReply: needsReplyList.length,
    critical: needsReplyList.filter((e) => e.priority === 'critical').length,
    high: needsReplyList.filter((e) => e.priority === 'high').length,
    due: dueReminders.length,
    snoozed: snoozedList.length,
    unread: activeUnread.length,
    filtered: filteredList.length,
  };

  return {
    needsReplyList,
    dueReminders,
    snoozedList,
    filteredList,
    counts,
  };
}

module.exports = {
  evaluateReminders,
  getIntervalMinutes,
  PRIORITY_RANK,
};
