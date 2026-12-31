'use strict';

function pad2(n) {
  return String(n).padStart(2, '0');
}

function getLocalDateKey(now = Date.now()) {
  const d = new Date(now);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function getPreviousDateKey(dateKey) {
  const parts = String(dateKey || '').split('-').map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) {
    return getLocalDateKey(Date.now() - 86400000);
  }
  const d = new Date(parts[0], parts[1] - 1, parts[2], 12, 0, 0, 0);
  d.setDate(d.getDate() - 1);
  return getLocalDateKey(d.getTime());
}

function parseEndOfDayMinutes(hhmm) {
  const m = String(hhmm || '17:30').match(/^([01]\d|2[0-3]):([0-5]\d)$/);
  if (!m) return 17 * 60 + 30;
  return Number(m[1]) * 60 + Number(m[2]);
}

function computeGoalScorecard(state, needsReplyList = [], now = Date.now()) {
  const today = getLocalDateKey(now);
  const yesterday = getPreviousDateKey(today);
  const allGoals = Object.values(state?.goals || {});
  const allEmails = Object.values(state?.emails || {});

  const todayGoals = allGoals
    .filter((g) => g && g.date === today)
    .sort((a, b) => {
      if (Boolean(a.done) !== Boolean(b.done)) return a.done ? 1 : -1;
      return (a.createdAt || 0) - (b.createdAt || 0);
    });

  const goalsTotal = todayGoals.length;
  const goalsDone = todayGoals.filter((g) => g.done).length;
  const goalsPending = goalsTotal - goalsDone;
  const goalsPct = goalsTotal > 0 ? Math.round((goalsDone / goalsTotal) * 100) : 0;

  const todayTexts = new Set(todayGoals.map((g) => String(g.text || '').trim().toLowerCase()));
  const yesterdayPendingCount = allGoals.filter(
    (g) => g && g.date === yesterday && !g.done && !todayTexts.has(String(g.text || '').trim().toLowerCase())
  ).length;

  let repliedToday = 0;
  for (const e of allEmails) {
    if (!e || !e.resolvedAt) continue;
    if ((e.status === 'done' || e.replied) && getLocalDateKey(e.resolvedAt) === today) {
      repliedToday += 1;
    }
  }

  const pendingReplies = Array.isArray(needsReplyList)
    ? needsReplyList.length
    : Math.max(0, Number(needsReplyList) || 0);
  const allAchieved = (goalsTotal > 0 ? goalsPending === 0 : true) && pendingReplies === 0;

  return {
    todayGoals,
    scorecard: {
      date: today,
      goalsTotal,
      goalsDone,
      goalsPending,
      goalsPct,
      repliedToday,
      pendingReplies,
      yesterdayPendingCount,
      allAchieved,
    },
  };
}

function evaluateGoalReminder(goalMeta = {}, scorecard = {}, config = {}, now = Date.now(), channel = 'ui') {
  const gCfg = config?.goals || {};
  if (gCfg.enabled === false) return null;

  const today = scorecard.date || getLocalDateKey(now);
  const d = new Date(now);
  const curMinutes = d.getHours() * 60 + d.getMinutes();
  const eodMinutes = parseEndOfDayMinutes(gCfg.endOfDayTime || '17:30');
  const startHour = Number.isFinite(Number(gCfg.workdayStartHour)) ? Number(gCfg.workdayStartHour) : 9;
  const endHour = Number.isFinite(Number(gCfg.workdayEndHour)) ? Number(gCfg.workdayEndHour) : 20;
  const intervalMin = Number(gCfg.reminderIntervalMinutes) >= 15 ? Number(gCfg.reminderIntervalMinutes) : 120;

  const lastRemindedAt = channel === 'teams' ? (goalMeta.lastTeamsRemindedAt || null) : (goalMeta.lastRemindedAt || null);
  const eodSentDate = channel === 'teams' ? (goalMeta.eodTeamsSentDate || '') : (goalMeta.eodSentDate || '');

  const hasActivity = Boolean(
    (scorecard.goalsTotal || 0) > 0 ||
    (scorecard.repliedToday || 0) > 0 ||
    (scorecard.pendingReplies || 0) > 0
  );

  // 1. End-of-Day recap once per local day after endOfDayTime
  if (curMinutes >= eodMinutes && eodSentDate !== today && hasActivity) {
    return {
      kind: 'eod',
      date: today,
      scorecard,
      title: scorecard.allAchieved ? 'End-of-Day Recap: All achieved!' : 'End-of-Day Recap',
    };
  }

  // 2. Periodic workday check-in when goals or replies are still pending
  const inWorkday = d.getHours() >= startHour && d.getHours() < endHour;
  const hasPending = (scorecard.goalsPending || 0) > 0 || (scorecard.pendingReplies || 0) > 0;
  if (inWorkday && hasPending) {
    const due = !lastRemindedAt || (now - lastRemindedAt >= intervalMin * 60000);
    if (due) {
      return {
        kind: 'checkin',
        date: today,
        scorecard,
        title: 'Daily Goals & Replies Check-in',
      };
    }
  }

  return null;
}

module.exports = {
  getLocalDateKey,
  getPreviousDateKey,
  parseEndOfDayMinutes,
  computeGoalScorecard,
  evaluateGoalReminder,
};
