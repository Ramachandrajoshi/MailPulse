'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createBridgeServer } = require('../bridge/server');
const { atomicWriteJson, loadConfig } = require('../bridge/config');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'mailpulse-server-test-'));
}

test('bridge server enforces auth, origin policy, sync, versioning, actions, focus relay, masking, and SSE', async () => {
  const dir = makeTempDir();
  const teamsCalls = [];
  const mockFetch = async (url, opts) => {
    if (String(url).includes('logic.azure.com')) {
      teamsCalls.push({ url, body: JSON.parse(opts.body) });
      return { ok: true, status: 202, async text() { return ''; } };
    }
    return { ok: false, status: 503, async text() { return 'unused'; } };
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

test('atomicWriteJson retries transient Windows locks and cleans tmp on failure; loadConfig backs up corrupt JSON without wiping on lock', () => {
  const dir = makeTempDir();
  try {
    const target = path.join(dir, 'sample.json');
    let attempts = 0;
    const flakyFs = {
      ...fs,
      renameSync(src, dest) {
        attempts += 1;
        if (attempts < 3) {
          const err = new Error('busy');
          err.code = attempts === 1 ? 'EBUSY' : 'EPERM';
          throw err;
        }
        return fs.renameSync(src, dest);
      },
    };
    atomicWriteJson(target, { ok: true }, { fsImpl: flakyFs, retries: 5, retryDelayMs: 5 });
    assert.equal(attempts, 3);
    assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), { ok: true });

    // Exhausted retries must clean up .tmp file and throw
    const alwaysBusyFs = {
      ...fs,
      renameSync() {
        const err = new Error('locked');
        err.code = 'EACCES';
        throw err;
      },
    };
    assert.throws(() => atomicWriteJson(target, { bad: true }, { fsImpl: alwaysBusyFs, retries: 2, retryDelayMs: 5 }));
    const leftovers = fs.readdirSync(dir).filter((f) => f.endsWith('.tmp'));
    assert.equal(leftovers.length, 0);

    // loadConfig on read lock error must NOT overwrite existing config.json
    const cfgPath = path.join(dir, 'config.json');
    const original = JSON.stringify({ token: 'keep-this-token-1234', vipSenders: ['vip@acme.com'] });
    fs.writeFileSync(cfgPath, original, 'utf8');
    const lockedReadFs = {
      ...fs,
      readFileSync() {
        const err = new Error('locked');
        err.code = 'EBUSY';
        throw err;
      },
    };
    const lockRes = loadConfig(dir, { fsImpl: lockedReadFs, retries: 2, retryDelayMs: 5 });
    assert.ok(lockRes.error);
    assert.equal(fs.readFileSync(cfgPath, 'utf8'), original);

    // loadConfig on truly corrupt JSON backs up to config.json.corrupt.<ts>
    fs.writeFileSync(cfgPath, '{corrupt json!!!', 'utf8');
    const corruptRes = loadConfig(dir, { retries: 2, retryDelayMs: 5 });
    assert.equal(corruptRes.recoveredFromCorrupt, true);
    assert.ok(corruptRes.backupPath && fs.existsSync(corruptRes.backupPath));
    assert.equal(fs.readFileSync(corruptRes.backupPath, 'utf8'), '{corrupt json!!!');
    assert.ok(corruptRes.config.token.length >= 8);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bounded LLM queue, Teams retry backoff, expanded triageSettingsChanged, malformed URI 400, and desktopWidgetActive ack guard', async () => {
  const dir = makeTempDir();
  let activeLlm = 0;
  let maxObservedLlm = 0;
  let llmCalls = 0;
  let teamsAttempts = 0;
  let shouldFailTeams = true;

  const mockFetch = async (url) => {
    if (String(url).includes('/api/chat')) {
      llmCalls += 1;
      activeLlm += 1;
      maxObservedLlm = Math.max(maxObservedLlm, activeLlm);
      await new Promise((r) => setTimeout(r, 40));
      activeLlm -= 1;
      return {
        ok: true,
        async json() {
          return {
            message: {
              content: JSON.stringify({
                summary: 'AI summary',
                actionTag: 'Review',
                needsReply: true,
                importanceScore: 70,
                shouldIgnore: false,
                category: 'work_action',
                reason: 'Work item',
              }),
            },
          };
        },
      };
    }
    if (String(url).includes('logic.azure.com')) {
      teamsAttempts += 1;
      if (shouldFailTeams) {
        return { ok: false, status: 500, async text() { return 'Server error'; } };
      }
      return { ok: true, status: 202, async text() { return ''; } };
    }
    return { ok: true, status: 200, async text() { return ''; } };
  };

  const bridge = createBridgeServer({
    dataDir: dir,
    host: '127.0.0.1',
    port: 0,
    fetchImpl: mockFetch,
    maxLlmConcurrency: 2,
    teamsMaxRetries: 2,
    teamsRetryBaseMs: 5000,
  });
  const { host, port, token } = await bridge.start();
  const base = `http://${host}:${port}`;
  const headers = { 'Content-Type': 'application/json', 'X-MailPulse-Token': token };

  try {
    // 1. Malformed URI returns HTTP 400 instead of 500
    const badEmailUri = await fetch(`${base}/api/emails/%E0%A4%A/action`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: 'done' }),
    });
    assert.equal(badEmailUri.status, 400);
    const badGoalUri = await fetch(`${base}/api/goals/%E0%A4%A/action`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: 'toggle' }),
    });
    assert.equal(badGoalUri.status, 400);

    // 2. Baseline sync + enable Ollama + Teams (failing webhook)
    await fetch(`${base}/api/sync`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        profile: { profileId: 'p1', name: 'Work', color: '#6366f1' },
        folder: 'Inbox',
        watchingInbox: true,
        messages: [],
      }),
    });
    // Establish baseline for Inbox
    await fetch(`${base}/api/sync`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        profile: { profileId: 'p1', name: 'Work', color: '#6366f1' },
        folder: 'Inbox',
        watchingInbox: true,
        messages: [{
          convId: 'base-0',
          sender: 'Init',
          senderEmail: 'init@client.com',
          subject: 'Welcome note',
          preview: 'Baseline message.',
          timeText: '9:00 AM',
          unread: false,
        }],
      }),
    });
    await fetch(`${base}/api/settings`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        summarizer: { provider: 'ollama', baseUrl: 'http://127.0.0.1:11434', model: 'llama3.2', minScoreForLlm: 10 },
        teams: { enabled: true, webhookUrl: 'https://prod.logic.azure.com/hook1', minPriority: 'needs_reply' },
      }),
    });

    // 3. Sync 6 work emails -> bounded LLM queue never exceeds maxLlmConcurrency=2
    const nowTimeText = new Date().toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true });
    const messages = Array.from({ length: 6 }, (_, i) => ({
      convId: `q-${i}`,
      sender: `Client ${i}`,
      senderEmail: `c${i}@client.com`,
      subject: `Urgent architecture question ${i}?`,
      preview: 'Could you please review this today?',
      timeText: nowTimeText,
      unread: true,
    }));
    await fetch(`${base}/api/sync`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        profile: { profileId: 'p1', name: 'Work', color: '#6366f1' },
        folder: 'Inbox',
        watchingInbox: true,
        messages,
      }),
    });
    // Wait for all 6 queued LLM requests (3 waves of 2 * 40ms)
    await new Promise((r) => setTimeout(r, 350));
    assert.equal(llmCalls, 6);
    assert.ok(maxObservedLlm <= 2, `expected <= 2 concurrent LLM calls, got ${maxObservedLlm}`);

    // Teams backoff prevented immediate retry storm on subsequent syncs
    const attemptsAfterFirst = teamsAttempts;
    assert.ok(attemptsAfterFirst >= 1);
    await fetch(`${base}/api/sync`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        profile: { profileId: 'p1', name: 'Work', color: '#6366f1' },
        folder: 'Inbox',
        watchingInbox: true,
        messages,
      }),
    });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(teamsAttempts, attemptsAfterFirst, 'Teams retry backoff must suppress immediate retries');

    // 4. Changing summarizer.model re-triggers LLM enrichment; updating webhookUrl clears backoff
    const callsBeforeModelChange = llmCalls;
    shouldFailTeams = false;
    await fetch(`${base}/api/settings`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        summarizer: { model: 'llama3.3' },
        teams: { webhookUrl: 'https://prod.logic.azure.com/hook2' },
      }),
    });
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(llmCalls > callsBeforeModelChange, 'changing summarizer.model must re-trigger LLM enrichment');

    // 5. Desktop widget heartbeat sets desktopWidgetActive=true & blocks Edge ack theft
    const edge1State = await (await fetch(`${base}/api/state?sinceVersion=-1&profileId=edge-b`, {
      headers: { ...headers, 'X-MailPulse-Client': 'edge' },
    })).json();
    assert.equal(edge1State.desktopWidgetActive, false);
    assert.equal(edge1State.notificationOwnerProfileId, 'edge-b');

    const edge2State = await (await fetch(`${base}/api/state?sinceVersion=-1&profileId=edge-a`, {
      headers: { ...headers, 'X-MailPulse-Client': 'edge' },
    })).json();
    assert.equal(edge2State.notificationOwnerProfileId, 'edge-a', 'lexicographically smallest active Edge profile elected');

    const widgetState = await (await fetch(`${base}/api/state?sinceVersion=-1`, {
      headers: { ...headers, 'X-MailPulse-Client': 'desktop-widget' },
    })).json();
    assert.equal(widgetState.desktopWidgetActive, true);

    const edgeAck = await (await fetch(`${base}/api/reminders/ack`, {
      method: 'POST',
      headers: { ...headers, 'X-MailPulse-Client': 'edge' },
      body: JSON.stringify({ emailIds: ['p1::q-0'] }),
    })).json();
    assert.equal(edgeAck.skippedForDesktopWidget, true);
    assert.equal(edgeAck.updated, 0);

    const widgetAck = await (await fetch(`${base}/api/reminders/ack`, {
      method: 'POST',
      headers: { ...headers, 'X-MailPulse-Client': 'desktop-widget' },
      body: JSON.stringify({ emailIds: ['p1::q-0'] }),
    })).json();
    assert.equal(widgetAck.updated, 1);

    const edgeGoalAck = await (await fetch(`${base}/api/goals/ack`, {
      method: 'POST',
      headers: { ...headers, 'X-MailPulse-Client': 'edge' },
      body: JSON.stringify({ kind: 'checkin' }),
    })).json();
    assert.equal(edgeGoalAck.skippedForDesktopWidget, true);
  } finally {
    await bridge.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('draft-reply endpoint, clearApiKey/clearWebhookUrl flags, and /api/shutdown', async () => {
  const dir = makeTempDir();
  let shutdownCalled = false;
  const mockFetch = async (url) => {
    if (String(url).includes('/chat/completions')) {
      return {
        ok: true,
        async json() {
          return {
            choices: [{ message: { content: JSON.stringify({ reply: 'Hi there, thanks for the update — confirming receipt.' }) } }],
          };
        },
      };
    }
    return { ok: true, status: 202, async text() { return ''; } };
  };
  const bridge = createBridgeServer({
    dataDir: dir,
    host: '127.0.0.1',
    port: 0,
    fetchImpl: mockFetch,
    onShutdown: () => { shutdownCalled = true; },
  });
  const { host, port, token } = await bridge.start();
  const base = `http://${host}:${port}`;
  const headers = { 'Content-Type': 'application/json', 'X-MailPulse-Token': token };

  try {
    await fetch(`${base}/api/sync`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        profile: { profileId: 'p1', name: 'Work', color: '#6366f1' },
        folder: 'Inbox',
        watchingInbox: true,
        messages: [{
          convId: 'draft-1',
          sender: 'Alex',
          senderEmail: 'alex@client.com',
          subject: 'Proposal feedback',
          preview: 'Could you confirm receipt of the proposal?',
          timeText: '10:00 AM',
          unread: true,
        }],
      }),
    });

    // Local provider returns 400 with helpful error
    const localDraft = await fetch(`${base}/api/emails/${encodeURIComponent('p1::draft-1')}/draft-reply`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(localDraft.status, 400);
    const localBody = await localDraft.json();
    assert.equal(localBody.ok, false);
    assert.equal(localBody.provider, 'local');

    // Missing email returns 404, malformed URI returns 400
    const missingDraft = await fetch(`${base}/api/emails/missing/draft-reply`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(missingDraft.status, 404);
    const badDraftUri = await fetch(`${base}/api/emails/%E0%A4%A/draft-reply`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(badDraftUri.status, 400);

    // Configure OpenAI + Teams secrets
    await fetch(`${base}/api/settings`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        summarizer: { provider: 'openai', apiKey: 'sk-abc-1234', model: 'gpt-4o-mini' },
        teams: { enabled: true, webhookUrl: 'https://prod.logic.azure.com/hook' },
      }),
    });

    const okDraft = await fetch(`${base}/api/emails/${encodeURIComponent('p1::draft-1')}/draft-reply`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(okDraft.status, 200);
    const okDraftBody = await okDraft.json();
    assert.equal(okDraftBody.ok, true);
    assert.ok(okDraftBody.draft.includes('confirming receipt'));

    // clearApiKey and clearWebhookUrl remove secrets cleanly
    const cleared = await (await fetch(`${base}/api/settings`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        summarizer: { clearApiKey: true },
        teams: { clearWebhookUrl: true },
      }),
    })).json();
    assert.equal(cleared.settings.summarizer.hasApiKey, false);
    assert.equal(cleared.settings.teams.hasWebhookUrl, false);

    // /api/shutdown triggers clean close callback
    const shutResp = await fetch(`${base}/api/shutdown`, { method: 'POST', headers });
    assert.equal(shutResp.status, 200);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(shutdownCalled, true);
  } finally {
    if (!shutdownCalled) {
      await bridge.close();
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('POST /api/llm/test: local, mocked providers with preview merge, and error case', async () => {
  const dir = makeTempDir();
  const recorded = [];
  let failOllama = false;

  const mockFetch = async (url, opts) => {
    recorded.push({
      url: String(url),
      headers: opts?.headers || {},
      body: opts?.body ? JSON.parse(opts.body) : null,
    });
    if (String(url).includes('/api/chat')) {
      if (failOllama) {
        return { ok: false, status: 500, async text() { return 'Ollama crashed'; } };
      }
      return {
        ok: true,
        async json() {
          return { message: { content: '{"ok":true}' } };
        },
      };
    }
    if (String(url).includes('generativelanguage.googleapis.com')) {
      return {
        ok: true,
        async json() {
          return { candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }] };
        },
      };
    }
    if (String(url).includes('/chat/completions')) {
      return {
        ok: true,
        async json() {
          return { choices: [{ message: { content: '{"ok":true}' } }] };
        },
      };
    }
    return { ok: false, status: 404, async text() { return 'unexpected'; } };
  };

  const bridge = createBridgeServer({ dataDir: dir, host: '127.0.0.1', port: 0, fetchImpl: mockFetch });
  const { host, port, token } = await bridge.start();
  const base = `http://${host}:${port}`;
  const headers = { 'Content-Type': 'application/json', 'X-MailPulse-Token': token };

  try {
    // 1. Missing token rejected with 401
    const unauth = await fetch(`${base}/api/llm/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(unauth.status, 401);

    // 2. Local mode returns immediate offline success with zero fetch calls
    const localRes = await (await fetch(`${base}/api/llm/test`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    })).json();
    assert.equal(localRes.ok, true);
    assert.equal(localRes.provider, 'local');
    assert.equal(localRes.message, 'Local heuristic mode active (offline).');
    assert.equal(recorded.length, 0);

    // 3. Unsaved Ollama preview works and does not persist to config
    const ollamaRes = await (await fetch(`${base}/api/llm/test`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        summarizer: { provider: 'ollama', baseUrl: 'http://127.0.0.1:11434', model: 'llama3.2' },
      }),
    })).json();
    assert.equal(ollamaRes.ok, true);
    assert.equal(ollamaRes.provider, 'ollama');
    assert.equal(ollamaRes.model, 'llama3.2');
    assert.equal(typeof ollamaRes.latencyMs, 'number');
    assert.equal(ollamaRes.error, null);
    assert.equal(recorded[0].url, 'http://127.0.0.1:11434/api/chat');

    const settingsAfterOllama = await (await fetch(`${base}/api/settings`, { headers })).json();
    assert.equal(settingsAfterOllama.settings.summarizer.provider, 'local');

    // 4. Saved Gemini apiKey is preserved when omitted from preview body
    await fetch(`${base}/api/settings`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ summarizer: { provider: 'gemini', apiKey: 'gm-secret-1234', model: 'gemini-2.5-flash' } }),
    });
    const geminiRes = await (await fetch(`${base}/api/llm/test`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ summarizer: { provider: 'gemini', model: 'gemini-2.5-flash' } }),
    })).json();
    assert.equal(geminiRes.ok, true);
    assert.equal(geminiRes.provider, 'gemini');
    assert.equal(recorded[1].headers['x-goog-api-key'], 'gm-secret-1234');

    // 5. OpenAI preview uses unsaved apiKey without overwriting saved key
    const openaiRes = await (await fetch(`${base}/api/llm/test`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        summarizer: { provider: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', apiKey: 'sk-preview-9999' },
      }),
    })).json();
    assert.equal(openaiRes.ok, true);
    assert.equal(openaiRes.provider, 'openai');
    assert.equal(recorded[2].headers.Authorization, 'Bearer sk-preview-9999');

    const settingsAfterPreview = await (await fetch(`${base}/api/settings`, { headers })).json();
    assert.equal(settingsAfterPreview.settings.summarizer.apiKeyMasked, '****1234');

    // 6. Provider error case returns HTTP 200 with ok: false and error message
    failOllama = true;
    const failResp = await fetch(`${base}/api/llm/test`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        summarizer: { provider: 'ollama', baseUrl: 'http://127.0.0.1:11434', model: 'llama3.2' },
      }),
    });
    assert.equal(failResp.status, 200);
    const failBody = await failResp.json();
    assert.equal(failBody.ok, false);
    assert.equal(failBody.provider, 'ollama');
    assert.match(failBody.error, /Ollama HTTP 500/);

    // 7. POST /api/teams/test alias responds with HTTP 200 and boolean ok
    const teamsResp = await fetch(`${base}/api/teams/test`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(teamsResp.status, 200);
    const teamsBody = await teamsResp.json();
    assert.equal(typeof teamsBody.ok, 'boolean');
  } finally {
    await bridge.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
