'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { analyzeEmailLocal, summarizeWithLlm } = require('../bridge/summarizer');

test('scores VIP urgent direct-question email as critical and needsReply', () => {
  const email = {
    sender: 'Alex Rivera',
    senderEmail: 'alex@acme-client.com',
    subject: 'URGENT: Production outage approval needed by EOD',
    preview: 'Hi Ramu, hope you are doing well. Could you please approve the rollback plan ASAP? We are blocked waiting on your sign off.',
    unread: true,
    flagged: true,
    highImportance: true,
    mentioned: true,
    replied: false,
  };
  const config = { vipSenders: ['acme-client.com'], urgentKeywords: ['rollback'] };
  const result = analyzeEmailLocal(email, config);

  assert.equal(result.priority, 'critical');
  assert.ok(result.importanceScore >= 80, `expected >=80, got ${result.importanceScore}`);
  assert.equal(result.needsReply, true);
  assert.equal(result.actionTag, 'Approval needed');
  assert.ok(result.summary.length > 10 && result.summary.length <= 170);
  assert.ok(!/^hi ramu/i.test(result.summary), 'should strip greeting from summary');
  assert.ok(result.reasons.some((r) => r.includes('VIP')));
});

test('demotes automated newsletter messages even if unread', () => {
  const email = {
    sender: 'Weekly Digest',
    senderEmail: 'no-reply@newsletter.example.com',
    subject: 'Your weekly tech digest',
    preview: 'Top stories this week. Click here to unsubscribe at any time.',
    unread: true,
    flagged: false,
    highImportance: false,
    mentioned: false,
    replied: false,
  };
  const result = analyzeEmailLocal(email, {});
  assert.equal(result.priority, 'low');
  assert.equal(result.needsReply, false);
  assert.equal(result.isAutomated, true);
});

test('demotes already-replied email so it no longer needs reply', () => {
  const email = {
    sender: 'Maya Lin',
    senderEmail: 'maya@partner.com',
    subject: 'Can you share the updated timeline?',
    preview: 'Could you please send the timeline today?',
    unread: false,
    flagged: false,
    replied: true,
  };
  const result = analyzeEmailLocal(email, {});
  assert.equal(result.needsReply, false);
  assert.equal(result.actionTag, 'Replied');
});

test('flagged email triggers needsReply when unread or when ignoreReadEmails is disabled', () => {
  const email = {
    sender: 'Billing System',
    senderEmail: 'noreply@billing.example.com',
    subject: 'Invoice #1042',
    preview: 'Your invoice is ready.',
    unread: false,
    flagged: true,
  };
  assert.equal(analyzeEmailLocal(email, {}).needsReply, false, 'read flagged email ignored when ignoreReadEmails=true (default)');
  assert.equal(analyzeEmailLocal({ ...email, unread: true }, {}).needsReply, true);
  assert.equal(analyzeEmailLocal(email, { ignoreReadEmails: false }).needsReply, true);
});

test('summarizeWithLlm supports Ollama, Gemini, and OpenAI mocks', async () => {
  const email = {
    sender: 'Sarah',
    senderEmail: 'sarah@client.com',
    subject: 'Confirm meeting time',
    preview: 'Can we move our call to 3 PM today?',
    unread: true,
  };
  const local = analyzeEmailLocal(email, {});

  // Ollama
  const ollamaRes = await summarizeWithLlm(
    email,
    local,
    { summarizer: { provider: 'ollama', baseUrl: 'http://127.0.0.1:11434', model: 'llama3.2', minScoreForLlm: 10 } },
    async (url) => {
      assert.equal(url, 'http://127.0.0.1:11434/api/chat');
      return {
        ok: true,
        async json() {
          return {
            message: {
              content: JSON.stringify({
                summary: 'Sarah asks to move today’s call to 3 PM.',
                actionTag: 'Schedule call',
                needsReply: true,
                importanceScore: 72,
                reason: 'Direct scheduling ask',
              }),
            },
          };
        },
      };
    }
  );
  assert.equal(ollamaRes.source, 'ollama');
  assert.equal(ollamaRes.actionTag, 'Schedule call');
  assert.equal(ollamaRes.priority, 'high');

  // Gemini (with fenced JSON handling)
  const geminiRes = await summarizeWithLlm(
    email,
    local,
    { summarizer: { provider: 'gemini', model: 'gemini-2.0-flash', apiKey: 'AIzaTestKey1234', minScoreForLlm: 10 } },
    async (url) => {
      assert.ok(url.includes('generativelanguage.googleapis.com'));
      return {
        ok: true,
        async json() {
          return {
            candidates: [{
              content: {
                parts: [{
                  text: '```json\n{"summary":"Move call to 3 PM.","actionTag":"Confirm time","needsReply":true,"importanceScore":80,"reason":"Same-day change"}\n```',
                }],
              },
            }],
          };
        },
      };
    }
  );
  assert.equal(geminiRes.source, 'gemini');
  assert.equal(geminiRes.priority, 'critical');

  // OpenAI
  const openaiRes = await summarizeWithLlm(
    email,
    local,
    { summarizer: { provider: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', apiKey: 'sk-test-5678', minScoreForLlm: 10 } },
    async (url, opts) => {
      assert.equal(url, 'https://api.openai.com/v1/chat/completions');
      assert.equal(opts.headers.Authorization, 'Bearer sk-test-5678');
      return {
        ok: true,
        async json() {
          return {
            choices: [{
              message: {
                content: JSON.stringify({
                  summary: 'Confirm rescheduling call to 3 PM today.',
                  actionTag: 'Reply requested',
                  needsReply: true,
                  importanceScore: 68,
                  reason: 'Needs confirmation',
                }),
              },
            }],
          };
        },
      };
    }
  );
  assert.equal(openaiRes.source, 'openai');
  assert.equal(openaiRes.importanceScore, 68);
});

test('summarizeWithLlm gracefully falls back to local on HTTP error or timeout', async () => {
  const email = { sender: 'Bob', subject: 'Need update ASAP?', preview: 'Can you reply today?', unread: true };
  const local = analyzeEmailLocal(email, {});
  const res = await summarizeWithLlm(
    email,
    local,
    { summarizer: { provider: 'ollama', baseUrl: 'http://127.0.0.1:11434', model: 'llama3.2', minScoreForLlm: 0 } },
    async () => { throw new Error('Connection refused'); }
  );
  assert.equal(res.source, 'local');
  assert.equal(res.summary, local.summary);
  assert.ok(res.llmError.includes('Connection refused'));
});

test('filters out promotions, Teams alerts, Read AI recaps, SharePoint expiry, quarantine notices, and muted senders', () => {
  const noisyCases = [
    { sender: 'Microsoft', senderEmail: 'quarantine@messaging.microsoft.com', subject: 'Microsoft 365 security: You have messages in quarantine', preview: 'Review within 30 days.', unread: true },
    { sender: 'Manoj Kumar in Teams', senderEmail: 'no-reply@teams.mail.microsoft', subject: 'Manoj Kumar sent a message', preview: 'Missed activity in Teams', unread: true },
    { sender: 'Read Assistant; Manoj Kumar via Read AI', senderEmail: '', subject: 'Technical Proposal Presentation', preview: 'View your meeting report', unread: true },
    { sender: 'SharePoint Online', senderEmail: 'no-reply@sharepointonline.com', subject: 'Your Teams meeting recording has expired', preview: 'Recording deleted.', unread: true },
    { sender: 'EMQ', senderEmail: 'noreply@mail2.emqx.com', subject: 'Webinar invite', preview: 'Register now', categories: ['Promotions'], unread: true },
    { sender: 'Noise Corp', senderEmail: 'hello@noisecorp.com', subject: 'Random note', preview: 'Hi there', unread: true },
  ];

  const cfg = { ignoredSenders: ['noisecorp.com'], filterNoise: true };
  for (const c of noisyCases) {
    const r = analyzeEmailLocal(c, cfg);
    assert.equal(r.isNoise, true, `Expected noise for ${c.sender} / ${c.subject}`);
    assert.equal(r.needsReply, false);
    assert.equal(r.priority, 'low');
    assert.equal(r.actionTag, 'Filtered');
  }

  // VIP override bypasses noise filter
  const vipOverride = analyzeEmailLocal(
    { sender: 'VIP', senderEmail: 'vip@noisecorp.com', subject: 'Urgent architecture review', preview: 'Can you review?', unread: true },
    { ignoredSenders: ['noisecorp.com'], vipSenders: ['vip@noisecorp.com'], filterNoise: true }
  );
  assert.equal(vipOverride.isNoise, false);
  assert.equal(vipOverride.needsReply, true);
});

test('LLM shouldIgnore marks PR/newsletter noise, and work_action boosts customer opportunity', async () => {
  const prEmail = {
    sender: 'SAF Association',
    senderEmail: 'secretary@safassociation.com',
    subject: 'India’s SAF Journey Takes Flight',
    preview: 'Celebrating a landmark milestone in aviation fuel.',
    unread: true,
  };
  const prLocal = analyzeEmailLocal(prEmail, {});
  const prRes = await summarizeWithLlm(
    prEmail,
    prLocal,
    { summarizer: { provider: 'openai', baseUrl: 'http://127.0.0.1:9999/v1', model: 'qwen3', apiKey: 'test', minScoreForLlm: 10 } },
    async () => ({
      ok: true,
      async json() {
        return {
          choices: [{
            message: {
              content: JSON.stringify({
                summary: 'Industry association newsletter blast.',
                actionTag: 'Filtered',
                needsReply: false,
                importanceScore: 10,
                shouldIgnore: true,
                category: 'noise',
                reason: 'Industry newsletter / PR',
              }),
            },
          }],
        };
      },
    })
  );
  assert.equal(prRes.isNoise, true);
  assert.equal(prRes.needsReply, false);
  assert.equal(prRes.priority, 'low');
  assert.equal(prRes.actionTag, 'Filtered');

  const workEmail = {
    sender: 'Suresh MJ',
    senderEmail: 'suresh@company.com',
    subject: 'Upcoming AI Opportunity – INNOVANA, Saudi Arabia',
    preview: 'Please review the RFP architecture sizing before our customer call.',
    unread: true,
  };
  const workLocal = analyzeEmailLocal(workEmail, {});
  const workRes = await summarizeWithLlm(
    workEmail,
    workLocal,
    { summarizer: { provider: 'openai', baseUrl: 'http://127.0.0.1:9999/v1', model: 'qwen3', apiKey: 'test', minScoreForLlm: 10 } },
    async () => ({
      ok: true,
      async json() {
        return {
          choices: [{
            message: {
              content: JSON.stringify({
                summary: 'Suresh asks you to review RFP architecture sizing for INNOVANA before the customer call.',
                actionTag: 'Customer query',
                needsReply: true,
                importanceScore: 80,
                shouldIgnore: false,
                category: 'work_action',
                reason: 'Presales customer opportunity',
              }),
            },
          }],
        };
      },
    })
  );
  assert.equal(workRes.isNoise, false);
  assert.equal(workRes.needsReply, true);
  assert.equal(workRes.priority, 'critical');
  assert.ok(workRes.urgencyReason.includes('Presales customer opportunity'));
});

test('respects ignoreReadEmails default and opt-out, includes Received in LLM prompt, and keeps 140-char reason', async () => {
  const readAsk = {
    sender: 'Client VP',
    senderEmail: 'vp@client.com',
    subject: 'Can you confirm the rollout?',
    preview: 'Could you please confirm before EOD?',
    unread: false,
    flagged: false,
    replied: false,
    receivedDisplay: 'Yesterday, 4:00 PM',
  };

  // Default: ignoreReadEmails=true -> needsReply is false
  const localIgnored = analyzeEmailLocal(readAsk, {});
  assert.equal(localIgnored.needsReply, false);
  assert.ok(localIgnored.urgencyReason.length > 0);

  // Explicit opt-out: ignoreReadEmails=false -> needsReply is true
  const localIncluded = analyzeEmailLocal(readAsk, { ignoreReadEmails: false });
  assert.equal(localIncluded.needsReply, true);

  const longReason = 'Customer VP requesting rollout sign-off before EOD because production cutover depends on your confirmation tonight.';
  let capturedPrompt = '';
  const llmRes = await summarizeWithLlm(
    { ...readAsk, unread: true },
    analyzeEmailLocal({ ...readAsk, unread: true }, {}),
    { summarizer: { provider: 'openai', baseUrl: 'http://127.0.0.1:9999/v1', model: 'qwen3', apiKey: 'test', minScoreForLlm: 10 } },
    async (_url, opts) => {
      capturedPrompt = JSON.parse(opts.body).messages[1].content;
      return {
        ok: true,
        async json() {
          return {
            choices: [{
              message: {
                content: JSON.stringify({
                  summary: 'VP asks for rollout confirmation before EOD.',
                  actionTag: 'Approval needed',
                  needsReply: true,
                  importanceScore: 85,
                  shouldIgnore: false,
                  category: 'work_action',
                  reason: longReason,
                }),
              },
            }],
          };
        },
      };
    }
  );
  assert.ok(capturedPrompt.includes('Received: Yesterday, 4:00 PM'));
  assert.ok(llmRes.urgencyReason.length > 60 && llmRes.urgencyReason.includes('production cutover'));
});
