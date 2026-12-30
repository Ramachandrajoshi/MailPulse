'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { analyzeEmailLocal, summarizeWithLlm, draftReplyWithLlm } = require('../bridge/summarizer');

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

  // Gemini (with fenced JSON handling, x-goog-api-key header, and default gemini-2.5-flash model)
  const geminiRes = await summarizeWithLlm(
    email,
    local,
    { summarizer: { provider: 'gemini', model: '', apiKey: 'AIzaTestKey1234', minScoreForLlm: 10 } },
    async (url, opts) => {
      assert.ok(url.includes('generativelanguage.googleapis.com'));
      assert.ok(url.includes('gemini-2.5-flash'), `expected gemini-2.5-flash default, got ${url}`);
      assert.ok(!url.includes('key='), 'API key must not be passed in URL query string');
      assert.equal(opts.headers['x-goog-api-key'], 'AIzaTestKey1234');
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

test('demotes CC-only (even VIP/highImportance/urgent) and other-addressed emails, respects manual overrides and opt-out', () => {
  const baseIdentity = {
    accountName: 'Ramachandra Joshi',
    accountEmail: 'ramachandra.joshi@company.com',
  };
  const cfg = {
    userAliases: ['Ram'],
    vipSenders: ['vip@client.com'],
    treatCcAsFyi: true,
  };

  // Pure CC with VIP + highImportance + urgent keyword + ? -> STILL capped as CC · FYI
  const ccOnly = analyzeEmailLocal({
    ...baseIdentity,
    sender: 'Client VP',
    senderEmail: 'vip@client.com',
    subject: 'URGENT: Approval needed by EOD?',
    preview: 'Dear Rajesh, please approve the rollout ASAP.',
    toRecipients: ['Rajesh Kumar'],
    ccRecipients: ['You'],
    unread: true,
    highImportance: true,
  }, cfg);
  assert.equal(ccOnly.involvement, 'cc_fyi');
  assert.equal(ccOnly.isPassiveLoop, true);
  assert.equal(ccOnly.needsReply, false);
  assert.equal(ccOnly.priority, 'normal');
  assert.ok(ccOnly.importanceScore <= 44);
  assert.equal(ccOnly.actionTag, 'CC · FYI');

  // CC with direct @mention stays actionable
  const ccMentioned = analyzeEmailLocal({
    ...baseIdentity,
    sender: 'Client VP',
    senderEmail: 'vip@client.com',
    subject: 'RFP sizing',
    preview: 'Dear Rajesh, @Ram please validate the GPU count ASAP.',
    toRecipients: ['Rajesh Kumar'],
    ccRecipients: ['You'],
    unread: true,
  }, cfg);
  assert.equal(ccMentioned.involvement, 'cc_mentioned');
  assert.equal(ccMentioned.isPassiveLoop, false);
  assert.equal(ccMentioned.needsReply, true);
  assert.ok(ccMentioned.importanceScore >= 60);

  // Flagged / boosted manual override ALWAYS wins over CC demotion
  const flaggedCc = analyzeEmailLocal({
    ...baseIdentity,
    sender: 'Client VP',
    senderEmail: 'vip@client.com',
    subject: 'Quote check',
    preview: 'Dear Rajesh, please confirm.',
    toRecipients: ['Rajesh'],
    ccRecipients: ['You'],
    unread: true,
    flagged: true,
  }, cfg);
  assert.equal(flaggedCc.isPassiveLoop, false);
  assert.equal(flaggedCc.needsReply, true);

  // treatCcAsFyi: false restores legacy scoring
  const optOutCc = analyzeEmailLocal({
    ...baseIdentity,
    sender: 'Client VP',
    senderEmail: 'vip@client.com',
    subject: 'URGENT: Approval needed?',
    preview: 'Dear Rajesh, please approve ASAP.',
    toRecipients: ['Rajesh'],
    ccRecipients: ['You'],
    unread: true,
  }, { ...cfg, treatCcAsFyi: false });
  assert.equal(optOutCc.isPassiveLoop, false);
  assert.equal(optOutCc.needsReply, true);

  // Self-sent email
  const selfSent = analyzeEmailLocal({
    ...baseIdentity,
    sender: 'Ramachandra Joshi',
    senderEmail: 'ramachandra.joshi@company.com',
    subject: 'Reminder',
    preview: 'Check prod logs tomorrow?',
    unread: true,
  }, cfg);
  assert.equal(selfSent.involvement, 'self_sent');
  assert.equal(selfSent.isPassiveLoop, true);
  assert.equal(selfSent.needsReply, false);
  assert.equal(selfSent.actionTag, 'Sent by you');
  assert.ok(selfSent.importanceScore <= 20);
});

test('LLM prompt includes identity/To/Cc and mergeLlmOutput enforces post-LLM passive-loop guardrails', async () => {
  const email = {
    accountName: 'Ramachandra Joshi',
    accountEmail: 'ramachandra.joshi@company.com',
    sender: 'Client VP',
    senderEmail: 'vp@client.com',
    subject: 'URGENT: Revised quote needed',
    preview: 'Dear Rajesh Sir, please share the revised quote today.',
    toRecipients: ['Rajesh Kumar'],
    ccRecipients: ['You'],
    unread: true,
  };
  const cfg = {
    userAliases: ['Ram'],
    summarizer: { provider: 'openai', baseUrl: 'http://127.0.0.1:9999/v1', model: 'qwen3', apiKey: 'test', minScoreForLlm: 0 },
  };
  const local = analyzeEmailLocal(email, cfg);
  let capturedPrompt = '';

  const guarded = await summarizeWithLlm(
    email,
    local,
    cfg,
    async (_url, opts) => {
      capturedPrompt = JSON.parse(opts.body).messages[1].content;
      return {
        ok: true,
        async json() {
          return {
            choices: [{
              message: {
                // Hallucinating LLM tries to mark pure CC as critical work_action
                content: JSON.stringify({
                  summary: 'VP asks Rajesh for revised quote.',
                  actionTag: 'Urgent quote',
                  needsReply: true,
                  addressedToUser: true,
                  importanceScore: 92,
                  shouldIgnore: false,
                  category: 'work_action',
                  reason: 'Urgent quote requested',
                }),
              },
            }],
          };
        },
      };
    },
    { force: true }
  );

  assert.ok(capturedPrompt.includes('User identity:'));
  assert.ok(capturedPrompt.includes('Recipient role: cc'));
  assert.ok(capturedPrompt.includes('To: Rajesh Kumar'));
  assert.ok(capturedPrompt.includes('Cc: You'));
  assert.ok(capturedPrompt.includes('addressedToUser'));

  // Deterministic guardrail overrides LLM hallucination
  assert.equal(guarded.isPassiveLoop, true);
  assert.equal(guarded.needsReply, false);
  assert.equal(guarded.priority, 'normal');
  assert.ok(guarded.importanceScore <= 44);
  assert.equal(guarded.actionTag, 'CC · FYI');

  // addressedToUser: false on direct_unknown demotes to passive FYI
  const unknownEmail = {
    accountName: 'Ramachandra Joshi',
    accountEmail: 'ramachandra.joshi@company.com',
    sender: 'PM',
    senderEmail: 'pm@company.com',
    subject: 'Status update',
    preview: 'Sharing weekly progress report.',
    unread: true,
  };
  const unknownRes = await summarizeWithLlm(
    unknownEmail,
    analyzeEmailLocal(unknownEmail, cfg),
    cfg,
    async () => ({
      ok: true,
      async json() {
        return {
          choices: [{
            message: {
              content: JSON.stringify({
                summary: 'Weekly progress report.',
                actionTag: 'Review & reply',
                needsReply: true,
                addressedToUser: false,
                importanceScore: 70,
                shouldIgnore: false,
                category: 'work_fyi',
                reason: 'General update',
              }),
            },
          }],
        };
      },
    }),
    { force: true }
  );
  assert.equal(unknownRes.isPassiveLoop, true);
  assert.equal(unknownRes.needsReply, false);
  assert.ok(unknownRes.importanceScore <= 44);

  // Weak mention in CC lets LLM semantically disambiguate indirect ask vs third-person narrative
  const weakMentionCc = {
    accountName: 'Ramachandra Joshi',
    accountEmail: 'ramachandra.joshi@company.com',
    sender: 'PM',
    senderEmail: 'pm@company.com',
    subject: 'GPU Sizing',
    preview: 'Hi Rajesh, see if Ram has thoughts on the GPU sizing before Friday.',
    toRecipients: ['Rajesh Kumar'],
    ccRecipients: ['You'],
    unread: true,
  };
  const weakLocal = analyzeEmailLocal(weakMentionCc, cfg);
  assert.equal(weakLocal.mentionStrength, 'weak');
  assert.equal(weakLocal.isPassiveLoop, true);
  const weakLlm = await summarizeWithLlm(
    weakMentionCc,
    weakLocal,
    cfg,
    async () => ({
      ok: true,
      async json() {
        return {
          choices: [{
            message: {
              content: JSON.stringify({
                summary: 'PM asks Rajesh to get Ram’s input on GPU sizing before Friday.',
                actionTag: 'Architecture input',
                needsReply: true,
                addressedToUser: true,
                importanceScore: 68,
                shouldIgnore: false,
                category: 'work_action',
                reason: 'Indirectly requests your GPU sizing thoughts',
              }),
            },
          }],
        };
      },
    }),
    { force: true }
  );
  assert.equal(weakLlm.isPassiveLoop, false);
  assert.equal(weakLlm.needsReply, true);
  assert.equal(weakLlm.priority, 'high');
});

test('scores primary To #1 active-thread reply without greeting or question mark as actionable and passes prior thread context to LLM', async () => {
  const cfg = {
    userEmails: ['ramachandra.joshi@client.example.com'],
    userAliases: ['Ram'],
    summarizer: { provider: 'openai', baseUrl: 'http://127.0.0.1:9999/v1', model: 'qwen3', apiKey: 'test', minScoreForLlm: 10 },
  };
  const threadReplyEmail = {
    sender: 'Alex Meyer',
    senderEmail: 'alex.meyer@vendor.example.com',
    subject: 'ClientA - Start - Migration',
    preview: 'I disabled RDP and restricted VPN access to the deployment server.',
    toRecipients: ['Ramachandra Joshi <ramachandra.joshi@client.example.com>', 'Rajesh Kumar <rajesh@client.example.com>'],
    unread: true,
    userParticipatedInThread: true,
    threadContext: 'Can we keep RDP open during the cutover window this weekend?',
    threadHistory: [{ sender: 'Ramachandra Joshi', preview: 'Please confirm server access plan before we deploy.', timeText: '7:10 PM' }],
  };

  const local = analyzeEmailLocal(threadReplyEmail, cfg);
  assert.equal(local.isPrimaryTo, true);
  assert.equal(local.toPosition, 0);
  assert.equal(local.isPassiveLoop, false);
  assert.equal(local.needsReply, true);
  assert.ok(local.importanceScore >= 70, `expected >=70, got ${local.importanceScore}`);
  assert.ok(local.reasons.some((r) => r.includes('Primary recipient')));
  assert.ok(local.reasons.some((r) => r.includes('Active thread reply')));

  let capturedPrompt = '';
  const llmRes = await summarizeWithLlm(
    threadReplyEmail,
    local,
    cfg,
    async (_url, opts) => {
      capturedPrompt = JSON.parse(opts.body).messages[1].content;
      return {
        ok: true,
        async json() {
          return {
            choices: [{
              message: {
                content: JSON.stringify({
                  summary: 'Alex disabled RDP and restricted VPN access to the deployment server.',
                  actionTag: 'Security update',
                  needsReply: true,
                  addressedToUser: true,
                  importanceScore: 76,
                  shouldIgnore: false,
                  category: 'work_action',
                  reason: 'Direct reply to your migration access question',
                }),
              },
            }],
          };
        },
      };
    },
    { force: true }
  );
  assert.ok(capturedPrompt.includes('User emails: ramachandra.joshi@client.example.com'));
  assert.ok(capturedPrompt.includes('To position: 1st/primary in To'));
  assert.ok(capturedPrompt.includes('Active thread participation: true'));
  assert.ok(capturedPrompt.includes('Prior thread context (background only):'));
  assert.ok(capturedPrompt.includes('cutover window'));
  assert.equal(llmRes.priority, 'critical');
  assert.equal(llmRes.needsReply, true);
  assert.equal(llmRes.isPrimaryTo, true);

  // CC-only reply on an active thread STILL stays demoted to CC · FYI
  const ccActive = analyzeEmailLocal({
    ...threadReplyEmail,
    toRecipients: ['Rajesh Kumar <rajesh@client.example.com>'],
    ccRecipients: ['Ramachandra Joshi <ramachandra.joshi@client.example.com>'],
  }, cfg);
  assert.equal(ccActive.isPassiveLoop, true);
  assert.equal(ccActive.needsReply, false);
  assert.equal(ccActive.priority, 'normal');
  assert.equal(ccActive.actionTag, 'CC · FYI');
});

test('draftReplyWithLlm rejects local provider and builds prompt with latestText, priorThreadContext, and userRoleContext', async () => {
  const email = {
    sender: 'Jordan Lee',
    senderEmail: 'jordan@client.com',
    subject: 'Rollout approval',
    bodyExcerpt: 'Can we schedule the cutover for Friday evening?\n-----Original Message-----\nFrom: Me\nSent: Yesterday\nPlease share the rollout window.',
    threadContext: 'Earlier discussion about Friday cutover readiness.',
  };

  const localRes = await draftReplyWithLlm(email, { summarizer: { provider: 'local' } });
  assert.equal(localRes.ok, false);
  assert.equal(localRes.provider, 'local');
  assert.ok(localRes.error.includes('Configure an AI provider'));

  let capturedPrompt = '';
  const okRes = await draftReplyWithLlm(
    email,
    {
      userRoleContext: 'Engineering Lead',
      summarizer: { provider: 'gemini', model: 'gemini-2.5-flash', apiKey: 'AIzaTest' },
    },
    async (url, opts) => {
      assert.equal(opts.headers['x-goog-api-key'], 'AIzaTest');
      assert.ok(!url.includes('key='));
      capturedPrompt = JSON.parse(opts.body).contents[0].parts[0].text;
      return {
        ok: true,
        async json() {
          return {
            candidates: [{
              content: {
                parts: [{
                  text: JSON.stringify({ reply: 'Hi Jordan,\n\nFriday evening works for the cutover.\n\nBest regards,' }),
                }],
              },
            }],
          };
        },
      };
    }
  );
  assert.equal(okRes.ok, true);
  assert.equal(okRes.provider, 'gemini');
  assert.ok(okRes.draft.includes('Friday evening works'));
  assert.ok(capturedPrompt.includes('Engineering Lead'));
  assert.ok(capturedPrompt.includes('Friday cutover readiness'));
});
