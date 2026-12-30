'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createBridgeServer } = require('../bridge/server');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'mailpulse-server-test-'));
}

test('bridge server enforces auth, origin policy, sync, versioning, actions, focus relay, masking, and SSE', async () => {
  const dir = makeTempDir();
  const teamsCalls = [];
  const mockFetch = async (url, opts) => {
    teamsCalls.push({ url, body: JSON.parse(opts.body) });
    return { ok: true, status: 202, async text() { return ''; } };
  };
  const bridge = createBridgeServer({ dataDir: dir, host: '127.0.0.1', port: 0, fetchImpl: mockFetch });
  const { host, port, token } = await bridge.start();
  const base = `http://${host}:${port}`;

  try {
    // 1. Public health endpoint returns minimal info (no email data)
    const healthResp = await fetch(`${base}/api/health`);
    assert.equal(healthResp.status, 200);
    const health = await healthResp.json();
    assert.equal(health.ok, true);
    assert.equal(health.requiresToken, true);
    assert.equal(health.emails, undefined);

    // 2. Protected endpoint rejects missing/bad token
    const unauthResp = await fetch(`${base}/api/state`);
    assert.equal(unauthResp.status, 401);
    const badTokResp = await fetch(`${base}/api/state`, {
      headers: { 'X-MailPulse-Token': 'wrong-token-1234' },
    });
    assert.equal(badTokResp.status, 401);

    // 3. Rejects arbitrary web origins (CSRF/local-site protection)
    const evilOriginResp = await fetch(`${base}/api/health`, {
      headers: { Origin: 'https://evil.example.com' },
    });
    assert.equal(evilOriginResp.status, 403);

    // Allows chrome-extension:// origin
    const extOriginResp = await fetch(`${base}/api/health`, {
      headers: { Origin: 'chrome-extension://abcdefghijklmnop' },
    });
    assert.equal(extOriginResp.status, 200);
    assert.equal(extOriginResp.headers.get('access-control-allow-origin'), 'chrome-extension://abcdefghijklmnop');

    // 4. Sync from profile A
    const headers = {
      'Content-Type': 'application/json',
      'X-MailPulse-Token': token,
    };
    const syncResp = await fetch(`${base}/api/sync`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        profile: { profileId: 'p1', name: 'Work', color: '#6366f1', accountEmail: 'user@work.com', host: 'outlook.office.com' },
        folder: 'Inbox',
        watchingInbox: true,
        messages: [{
          convId: 'c100',
          sender: 'Boss',
          senderEmail: 'boss@work.com',
          subject: 'Need status update ASAP',
          preview: 'Can you reply before 4 PM?',
          timeText: '2:15 PM',
          unread: true,
          highImportance: true,
        }],
      }),
    });
    assert.equal(syncResp.status, 200);
    const syncData = await syncResp.json();
    assert.equal(syncData.ok, true);
    assert.equal(syncData.changed, true);

    // 5. Fetch state & ack reminder -> subsequent sinceVersion check returns unchanged: true
    const state1 = await (await fetch(`${base}/api/state?sinceVersion=0&profileId=p1`, { headers })).json();
    assert.equal(state1.ok, true);
    assert.equal(state1.emails.length, 1);
    const version = state1.version;

    const ackResp = await fetch(`${base}/api/reminders/ack`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ emailIds: ['p1::c100'] }),
    });
    assert.equal(ackResp.status, 200);

    if (state1.dueGoalReminder) {
      const ackGoalResp = await fetch(`${base}/api/goals/ack`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ kind: state1.dueGoalReminder.kind }),
      });
      assert.equal(ackGoalResp.status, 200);
    }

    const stateUnchanged = await (await fetch(`${base}/api/state?sinceVersion=${version}&profileId=p1`, { headers })).json();
    assert.equal(stateUnchanged.unchanged, true);
    assert.equal(stateUnchanged.version, version);

    // 6. Focus-profile relay is delivered once to target profile
    const focusPost = await fetch(`${base}/api/focus-profile`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ profileId: 'p1', emailId: 'p1::c100' }),
    });
    assert.equal(focusPost.status, 200);
    const stateWithFocus = await (await fetch(`${base}/api/state?sinceVersion=${version}&profileId=p1`, { headers })).json();
    assert.equal(stateWithFocus.focusRequest.convId, 'c100');
    const stateAfterConsume = await (await fetch(`${base}/api/state?sinceVersion=${version}&profileId=p1`, { headers })).json();
    assert.equal(stateAfterConsume.unchanged, true);

    // 7. Settings API masks secret API keys and preserves key on blank patch
    const put1 = await (await fetch(`${base}/api/settings`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        vipSenders: ['boss@work.com'],
        summarizer: { provider: 'openai', apiKey: 'sk-supersecret-9876', model: 'gpt-4o-mini' },
      }),
    })).json();
    assert.equal(put1.ok, true);
    assert.equal(put1.settings.summarizer.apiKey, undefined);
    assert.equal(put1.settings.summarizer.hasApiKey, true);
    assert.equal(put1.settings.summarizer.apiKeyMasked, '****9876');

    const put2 = await (await fetch(`${base}/api/settings`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        urgentKeywords: ['hotfix'],
        ignoreReadEmails: false,
        maxEmailAgeHours: 48,
        summarizer: { provider: 'openai', apiKey: '' },
      }),
    })).json();
    assert.equal(put2.settings.summarizer.hasApiKey, true);
    assert.equal(put2.settings.summarizer.apiKeyMasked, '****9876');
    assert.equal(put2.settings.ignoreReadEmails, false);
    assert.equal(put2.settings.maxEmailAgeHours, 48);

    // Reset ignoreReadEmails back to default true for subsequent checks
    await fetch(`${base}/api/settings`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ ignoreReadEmails: true, maxEmailAgeHours: 24 }),
    });

    // 8. Action endpoint marks email done
    const actionResp = await (await fetch(`${base}/api/emails/${encodeURIComponent('p1::c100')}/action`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: 'done' }),
    })).json();
    assert.equal(actionResp.ok, true);
    assert.equal(actionResp.email.status, 'done');

    // 9. SSE stream emits hello event and update on action
    const sseEvents = await new Promise((resolve, reject) => {
      const req = http.get(`${base}/api/events?token=${encodeURIComponent(token)}`, (res) => {
        let buf = '';
        res.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          if (buf.includes('event: update')) {
            req.destroy();
            resolve(buf);
          }
        });
        // Trigger an update once connected
        setTimeout(() => {
          fetch(`${base}/api/emails/${encodeURIComponent('p1::c100')}/action`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ action: 'reopen' }),
          }).catch(reject);
        }, 40);
      });
      req.on('error', (err) => {
        if (err.code === 'ECONNRESET') return;
        reject(err);
      });
      setTimeout(() => {
        req.destroy();
        reject(new Error('SSE timed out'));
      }, 3000);
    });
    assert.ok(sseEvents.includes('event: hello'));
    assert.ok(sseEvents.includes('event: update'));

    // 10. mute_sender persists to ignoredSenders and immediately filters the email
    const muteResp = await (await fetch(`${base}/api/emails/${encodeURIComponent('p1::c100')}/action`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: 'mute_sender' }),
    })).json();
    assert.equal(muteResp.ok, true);
    assert.equal(muteResp.mutedSender, 'boss@work.com');

    const settingsAfterMute = await (await fetch(`${base}/api/settings`, { headers })).json();
    assert.ok(settingsAfterMute.settings.ignoredSenders.includes('boss@work.com'));

    const stateAfterMute = await (await fetch(`${base}/api/state?sinceVersion=-1`, { headers })).json();
    assert.equal(stateAfterMute.counts.filtered, 1);
    assert.equal(stateAfterMute.emails.length, 0);
    assert.equal(stateAfterMute.filtered[0].bodyExcerpt, undefined, 'snapshot should omit bodyExcerpt');
    assert.equal(stateAfterMute.filtered[0].preview, undefined, 'snapshot should omit preview');

    // 10b. Bulk dismiss-filtered clears active noise in a single call
    const dismissFltResp = await (await fetch(`${base}/api/emails/dismiss-filtered`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    })).json();
    assert.equal(dismissFltResp.ok, true);
    assert.equal(dismissFltResp.dismissedCount, 1);
    const stateAfterDismissFlt = await (await fetch(`${base}/api/state?sinceVersion=-1`, { headers })).json();
    assert.equal(stateAfterDismissFlt.counts.filtered, 0);

    // 11. Teams webhook URL masking, preservation, test-teams, and auto-dispatch on important arrival
    const putTeams = await (await fetch(`${base}/api/settings`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        summarizer: { provider: 'local' },
        teams: {
          enabled: true,
          webhookUrl: 'https://prod-01.logic.azure.com/workflows/test/invoke?sig=secret123',
          minPriority: 'needs_reply',
          payloadFormat: 'adaptive_card',
        },
      }),
    })).json();
    assert.equal(putTeams.settings.teams.webhookUrl, undefined);
    assert.equal(putTeams.settings.teams.hasWebhookUrl, true);
    assert.ok(putTeams.settings.teams.webhookUrlMasked.includes('ret123'));

    // Blank webhookUrl patch preserves saved URL
    const putTeams2 = await (await fetch(`${base}/api/settings`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ teams: { webhookUrl: '', repeatReminders: true } }),
    })).json();
    assert.equal(putTeams2.settings.teams.hasWebhookUrl, true);
    assert.equal(putTeams2.settings.teams.repeatReminders, true);

    const testTeamsResp = await (await fetch(`${base}/api/test-teams`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    })).json();
    assert.equal(testTeamsResp.ok, true);
    assert.equal(testTeamsResp.status, 202);
    assert.equal(teamsCalls.length, 1);

    // Sync a new important email -> automatically dispatches Teams notification
    const nowTimeText = new Date().toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true });
    await fetch(`${base}/api/sync`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        profile: { profileId: 'p1', name: 'Work', color: '#6366f1', host: 'outlook.office.com' },
        folder: 'Inbox',
        watchingInbox: true,
        messages: [{
          convId: 'teams-c200',
          sender: 'Customer CTO',
          senderEmail: 'cto@realclient.com',
          subject: 'Urgent architecture approval needed',
          preview: 'Can you confirm the deployment topology today?',
          timeText: nowTimeText,
          unread: true,
        }],
      }),
    });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(teamsCalls.length, 2);
    assert.equal(teamsCalls[1].body.type, 'message');
    const serializedCard = JSON.stringify(teamsCalls[1].body);
    assert.ok(serializedCard.includes('Customer CTO'));
    assert.ok(serializedCard.includes('Received'));
    assert.ok(serializedCard.includes('Why urgent') || serializedCard.includes('Why important'));

    // 12. Daily Goals CRUD, scorecard in /api/state, and send-recap to Teams
    const addGoal = await (await fetch(`${base}/api/goals`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ text: 'Finalize Azure sizing', linkedEmailId: 'p1::teams-c200' }),
    })).json();
    assert.equal(addGoal.ok, true);
    assert.equal(addGoal.scorecard.goalsTotal, 1);

    const toggleGoal = await (await fetch(`${base}/api/goals/${encodeURIComponent(addGoal.goal.id)}/action`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: 'toggle' }),
    })).json();
    assert.equal(toggleGoal.ok, true);
    assert.equal(toggleGoal.scorecard.goalsDone, 1);

    const carryGoal = await (await fetch(`${base}/api/goals/carry-over`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    })).json();
    assert.equal(carryGoal.ok, true);

    const recapResp = await (await fetch(`${base}/api/goals/send-recap`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    })).json();
    assert.equal(recapResp.ok, true);
    assert.equal(teamsCalls.length, 3);
    assert.ok(JSON.stringify(teamsCalls[2].body).includes('Finalize Azure sizing'));

    // 13. userAliases, treatCcAsFyi, and accountName propagation
    const putAliases = await (await fetch(`${base}/api/settings`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        userAliases: ['Ram', 'RJ'],
        treatCcAsFyi: true,
      }),
    })).json();
    assert.equal(putAliases.ok, true);
    assert.deepEqual(putAliases.settings.userAliases, ['ram', 'rj']);
    assert.equal(putAliases.settings.treatCcAsFyi, true);

    await fetch(`${base}/api/sync`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        profile: {
          profileId: 'p-cc',
          name: 'NSP',
          color: '#10b981',
          accountEmail: 'ramachandra.joshi@company.comview',
          accountName: 'Ramachandra Joshi',
          host: 'outlook.cloud.microsoft',
        },
        folder: 'Inbox',
        watchingInbox: true,
        messages: [{
          convId: 'cc-900',
          sender: 'VP',
          senderEmail: 'vp@client.com',
          subject: 'URGENT: Proposal update',
          preview: 'Dear Rajesh, please send today.',
          recipientRole: 'cc',
          timeText: '6:59 PM',
          unread: true,
          highImportance: true,
        }],
      }),
    });
    const stateCc = await (await fetch(`${base}/api/state?sinceVersion=-1`, { headers })).json();
    const profCc = stateCc.profiles.find((p) => p.profileId === 'p-cc');
    assert.equal(profCc.accountEmail, 'ramachandra.joshi@company.com');
    assert.equal(profCc.accountName, 'Ramachandra Joshi');
    assert.ok(!stateCc.emails.some((e) => e.id === 'p-cc::cc-900'));
    const workCc = stateCc.allUnread.find((e) => e.id === 'p-cc::cc-900');
    assert.ok(workCc);
    assert.equal(workCc.recipientRole, 'cc');
    assert.equal(workCc.isPassiveLoop, true);

    // Turning treatCcAsFyi off re-scores and surfaces the email in Reply tab
    const putToggleOff = await (await fetch(`${base}/api/settings`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ treatCcAsFyi: false }),
    })).json();
    assert.equal(putToggleOff.settings.treatCcAsFyi, false);
    const stateCcOff = await (await fetch(`${base}/api/state?sinceVersion=-1`, { headers })).json();
    assert.ok(stateCcOff.emails.some((e) => e.id === 'p-cc::cc-900'));

    // 14. userEmails setting sanitization and persistence
    const putEmails = await (await fetch(`${base}/api/settings`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        userEmails: ['joshiramachandra.joshi@company.example.com', 'ram@client.example.comview'],
        treatCcAsFyi: true,
      }),
    })).json();
    assert.equal(putEmails.ok, true);
    assert.deepEqual(putEmails.settings.userEmails, [
      'ramachandra.joshi@company.example.com',
      'ram@client.example.com',
    ]);
  } finally {
    await bridge.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
