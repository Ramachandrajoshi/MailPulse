'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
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
} = require('../bridge/addressing');
const MailPulseParser = require('../extension/content/outlook-parser');

const RAM_EMAIL = {
  accountName: 'Ramachandra Joshi',
  accountEmail: 'ramachandra.joshi@company.com',
};

const RAM_CONFIG = {
  userAliases: ['Ram', 'RJ'],
};

test('sanitizeAccountEmail fixes glued UI text and rejects invalid addresses', () => {
  assert.equal(sanitizeAccountEmail('ramachandra.joshi@company.comview'), 'ramachandra.joshi@company.com');
  assert.equal(sanitizeAccountEmail('ram@company.comView Account'), 'ram@company.com');
  assert.equal(sanitizeAccountEmail('Account: Ram@Company.COMprofile'), 'ram@company.com');
  assert.equal(sanitizeAccountEmail('user@example.inopen'), 'user@example.in');
  assert.equal(sanitizeAccountEmail('user@acme.community'), 'user@acme.community');
  assert.equal(sanitizeAccountEmail('user@corp.company'), 'user@corp.company');
  assert.equal(sanitizeAccountEmail('not-an-email'), '');
  assert.equal(sanitizeAccountEmail('foo@.com'), '');
  assert.equal(sanitizeAccountEmail('foo@bar.c'), '');
  assert.equal(sanitizeAccountEmail(''), '');
  assert.equal(sanitizeAccountEmail(null), '');
});

test('buildUserIdentity combines accountName, accountEmail, and userAliases safely', () => {
  const id = buildUserIdentity(RAM_EMAIL, RAM_CONFIG);
  assert.equal(id.hasIdentity, true);
  assert.equal(id.accountEmail, 'ramachandra.joshi@company.com');
  assert.equal(id.firstNameLower, 'ramachandra');
  assert.ok(id.fullNames.has('ramachandra joshi'));
  assert.ok(id.aliasesLower.has('ram'));
  assert.ok(id.aliasesLower.has('rj'));

  const emptyId = buildUserIdentity({}, {});
  assert.equal(emptyId.hasIdentity, false);
});

test('stripExternalBanner removes corporate external warning headers before salutations', () => {
  const input1 = 'CAUTION: This email originated from outside of the organization. Do not click links or open attachments unless you recognize the sender and know the content is safe.\nDear Rajesh Sir,\nPlease share the BoM.';
  assert.equal(stripExternalBanner(input1), 'Dear Rajesh Sir,\nPlease share the BoM.');

  const input2 = '[EXTERNAL] You don\'t often get email from vendor@ext.com. Learn why this is important.\nHi Ivana, can you confirm?';
  assert.equal(stripExternalBanner(input2), 'Hi Ivana, can you confirm?');

  const input3 = 'External Email: Dear Sales Team, please review the deck.';
  assert.equal(stripExternalBanner(input3), 'Dear Sales Team, please review the deck.');
});

test('extractLatestMessageText strips quoted threads and signatures and falls back to preview', () => {
  const body = [
    'Hi Rajesh,',
    'Please send the revised quote today.',
    '',
    'Thanks & Regards,',
    'Ramachandra Joshi',
    'Solution Architect',
    '',
    '-----Original Message-----',
    'From: Client <client@acme.com>',
    'Sent: Monday, December 29, 2026 9:00 AM',
    'Subject: Urgent BoM',
    'Hi Ram, urgent please approve ASAP!',
  ].join('\n');

  const latest = extractLatestMessageText(body, 'fallback preview', '');
  assert.ok(latest.includes('Please send the revised quote today.'));
  assert.ok(!latest.includes('Ramachandra Joshi'));
  assert.ok(!latest.includes('urgent please approve ASAP'));

  const outlookDivider = 'FYI update attached.\n_______________\nFrom: Bob\nSent: Tue\n@Ram please check?';
  const latest2 = extractLatestMessageText(outlookDivider, '', '');
  assert.equal(latest2, 'FYI update attached.');

  const gmailQuote = 'Sounds good.\nOn Mon, Dec 29, 2026 at 10:00 AM Alice <a@b.com> wrote:\nCan you approve?';
  assert.equal(extractLatestMessageText(gmailQuote, '', ''), 'Sounds good.');

  // Blank body after stripping falls back to preview when preview has real content
  const onlyQuote = '-----Original Message-----\nFrom: Alice\nSent: Mon\nHello';
  assert.equal(extractLatestMessageText(onlyQuote, 'Short latest update', ''), 'Short latest update');

  // Legacy mismatched bodyExcerpt (older message in thread) prefers fresher preview with conflicting salutation
  const staleBody = 'Dear Sales Team, We are looking for an Industrial Rugged Edge Computing System.';
  const freshPreview = 'Dear Rajesh Sir, As per our telephonic conversation regarding the industrial rackmount pc.';
  assert.equal(extractLatestMessageText(staleBody, freshPreview, ''), freshPreview);
});

test('resolveRecipientRole recognizes You, prioritizes To over Cc, and detects DL', () => {
  const id = buildUserIdentity(RAM_EMAIL, RAM_CONFIG);

  assert.equal(
    resolveRecipientRole({ toRecipients: ['You', 'Rajesh'], ccRecipients: ['You'] }, id).recipientRole,
    'to'
  );
  assert.equal(
    resolveRecipientRole({ toRecipients: ['Rajesh Kumar'], ccRecipients: ['You'] }, id).recipientRole,
    'cc'
  );
  assert.equal(
    resolveRecipientRole({ toRecipients: ['rajesh@company.com'], ccRecipients: ['ramachandra.joshi@company.com'] }, id).recipientRole,
    'cc'
  );
  assert.equal(
    resolveRecipientRole({ toRecipients: ['Sales-DL@company.com'], ccRecipients: [] }, id).recipientRole,
    'dl'
  );
  // Without identity and without literal "You", stay unknown rather than falsely guessing dl
  assert.equal(
    resolveRecipientRole({ toRecipients: ['Sales-DL@company.com'], ccRecipients: [] }, buildUserIdentity({}, {})).recipientRole,
    'unknown'
  );
});

test('parseSalutation parses single, multi-person, honorific, group, generic, and non-name openings', () => {
  assert.deepEqual(parseSalutation('Hi Ram and Rajesh,\nPlease review.').names, ['Ram', 'Rajesh']);
  assert.deepEqual(parseSalutation('Dear Rajesh Sir,\nKindly share quote.').names, ['Rajesh']);
  assert.deepEqual(parseSalutation('Hi Venkat Sai Raju,\nCheck this.').names, ['Venkat Sai Raju']);
  assert.deepEqual(parseSalutation('Dear Ivana,\nThanks for sending.').names, ['Ivana']);
  assert.deepEqual(parseSalutation('Dr. Priya Nair & Mr. Rajesh Kumar,\nPlease align.').names, ['Priya Nair', 'Rajesh Kumar']);

  const mixed = parseSalutation('Dear Ram, Priya & Team,\nLet us sync.');
  assert.equal(mixed.type, 'named');
  assert.deepEqual(mixed.names, ['Ram', 'Priya']);
  assert.equal(mixed.hasGroup, true);

  assert.equal(parseSalutation('Dear all,\nMaintenance tonight.').type, 'group');
  assert.equal(parseSalutation('Hi All,\nStatus update.').type, 'group');
  assert.equal(parseSalutation('Hi Team,\nFYR.').type, 'group');
  assert.equal(parseSalutation('Dear Sales Team,\nPipeline summary.').type, 'group');
  assert.equal(parseSalutation('Hello everyone,\nWelcome.').type, 'group');
  assert.equal(parseSalutation('Dear colleagues,\nReminder.').type, 'group');

  assert.equal(parseSalutation('Hi,\nCould you check?').type, 'generic');
  assert.equal(parseSalutation('Hello,\nSharing the deck.').type, 'generic');
  assert.equal(parseSalutation('Hi there,\nQuick question.').type, 'generic');
  assert.equal(parseSalutation('Good morning,\nPlease review.').type, 'generic');

  assert.equal(parseSalutation('Please review the attached document.').type, 'none');
  assert.equal(parseSalutation('Thanks,\nBob').type, 'none');
  assert.equal(parseSalutation('Quick question, is this live?').type, 'none');
  assert.equal(parseSalutation('Update: rollout moved to Friday.').type, 'none');
});

test('detectUserMention enforces strict RAM hardware/all-caps/word-boundary collision guard', () => {
  const id = buildUserIdentity(RAM_EMAIL, RAM_CONFIG);

  const hwTexts = [
    'We need 64GB RAM per server for the cluster.',
    'Please quote DDR5 RAM and NVMe SSDs.',
    'Specs: CPU 32c, RAM: 128GB, GPU A100.',
    'Check VRAM utilization on node 2.',
    'This program includes a block diagram for reference.',
  ];
  for (const text of hwTexts) {
    const res = detectUserMention(text, parseSalutation(text), {}, id);
    assert.equal(res.strength, 'none', `False positive mention on: "${text}"`);
  }

  assert.equal(detectUserMention('Hi Ram,\nPlease review.', null, {}, id).strength, 'strong');
  assert.equal(detectUserMention('Ram, please share the sizing.', null, {}, id).strength, 'strong');
  assert.equal(detectUserMention('Adding @Ram to validate.', null, {}, id).strength, 'strong');
  assert.equal(detectUserMention('Thanks Ram for the help.', null, {}, id).strength, 'weak');
  assert.equal(detectUserMention('I checked with Ram yesterday; Rajesh please quote.', null, {}, id).strength, 'weak');
});

test('analyzeInvolvement covers all 18 CC, addressee, broadcast, forward, banner, and self-sent edge cases', () => {
  // #1 CC only, not mentioned
  const c1 = analyzeInvolvement({
    ...RAM_EMAIL,
    subject: 'URGENT: Need quote today?',
    preview: 'Dear Rajesh, please send the quote ASAP.',
    ccRecipients: ['You'],
    toRecipients: ['Rajesh Kumar'],
  }, RAM_CONFIG);
  assert.equal(c1.involvement, 'cc_fyi');
  assert.equal(c1.isPassiveLoop, true);

  // #2 CC, @mentioned / directly asked
  const c2a = analyzeInvolvement({
    ...RAM_EMAIL,
    subject: 'RFP Sizing',
    preview: 'Dear Rajesh, @Ramachandra please validate the GPU sizing.',
    ccRecipients: ['ramachandra.joshi@company.com'],
    toRecipients: ['rajesh@company.com'],
  }, RAM_CONFIG);
  assert.equal(c2a.involvement, 'cc_mentioned');
  assert.equal(c2a.isPassiveLoop, false);

  const c2b = analyzeInvolvement({
    ...RAM_EMAIL,
    subject: 'RFP Sizing',
    preview: 'Ram, can you check the storage tier?',
    recipientRole: 'cc',
  }, RAM_CONFIG);
  assert.equal(c2b.involvement, 'cc_mentioned');
  assert.equal(c2b.isPassiveLoop, false);

  // #3 CC, third-person narrative mention
  const c3 = analyzeInvolvement({
    ...RAM_EMAIL,
    subject: 'Client quote',
    preview: 'I spoke with Ram yesterday; Rajesh please quote today.',
    recipientRole: 'cc',
  }, RAM_CONFIG);
  assert.equal(c3.involvement, 'cc_fyi');
  assert.equal(c3.userMentioned, false);
  assert.equal(c3.isPassiveLoop, true);

  // #4 CC, mention & urgent words only in quoted history or signature
  const c4 = analyzeInvolvement({
    ...RAM_EMAIL,
    subject: 'RE: Sizing',
    recipientRole: 'cc',
    bodyExcerpt: 'Noted, thanks Rajesh.\n\nThanks & Regards,\nRamachandra\n\n-----Original Message-----\nFrom: Boss\nSent: Yesterday\n@Ram please approve ASAP?',
  }, RAM_CONFIG);
  assert.equal(c4.involvement, 'cc_fyi');
  assert.equal(c4.userMentioned, false);
  assert.equal(c4.isPassiveLoop, true);

  // #5 Unknown role or multi-To greeted to another person
  const c5 = analyzeInvolvement({
    ...RAM_EMAIL,
    subject: 'BoM Check',
    preview: 'Dear Rajesh Sir, could you confirm the pricing?',
    toRecipients: ['Rajesh', 'Ramachandra Joshi'],
  }, RAM_CONFIG);
  assert.equal(c5.involvement, 'other_addressed');
  assert.equal(c5.isPassiveLoop, true);
  assert.deepEqual(c5.addressedNames, ['Rajesh']);

  // #6 Multi-person greeting including user
  const c6a = analyzeInvolvement({
    ...RAM_EMAIL,
    subject: 'Sync',
    preview: 'Hi Rajesh and Ram, please share updates.',
    toRecipients: ['Rajesh', 'Ramachandra Joshi'],
  }, RAM_CONFIG);
  assert.equal(c6a.addressedToUser, true);
  assert.equal(c6a.involvement, 'direct_user');
  assert.equal(c6a.isPassiveLoop, false);

  const c6b = analyzeInvolvement({
    ...RAM_EMAIL,
    subject: 'Sync',
    preview: 'Dear Ram, Priya & Team, let us review.',
    toRecipients: ['Rajesh', 'Ramachandra Joshi', 'Priya'],
  }, RAM_CONFIG);
  assert.equal(c6b.addressedToUser, true);
  assert.equal(c6b.isPassiveLoop, false);

  // #7 Unopened direct email with generic / no greeting
  const c7 = analyzeInvolvement({
    ...RAM_EMAIL,
    subject: 'Approval',
    preview: 'Good morning, could you approve the SOW?',
  }, RAM_CONFIG);
  assert.equal(c7.involvement, 'direct_unknown');
  assert.equal(c7.isPassiveLoop, false);

  // #8 Group greeting without mention (not sole To)
  const c8 = analyzeInvolvement({
    ...RAM_EMAIL,
    subject: 'Office update',
    preview: 'Dear Sales Team, please review the deck.',
    toRecipients: ['Sales', 'Ramachandra Joshi'],
  }, RAM_CONFIG);
  assert.equal(c8.involvement, 'group_fyi');
  assert.equal(c8.isPassiveLoop, true);

  // #8b Sole To with group greeting stays actionable
  const c8b = analyzeInvolvement({
    ...RAM_EMAIL,
    subject: 'Update',
    preview: 'Hi Team, can you send the file?',
    toRecipients: ['You'],
  }, RAM_CONFIG);
  assert.equal(c8b.isPassiveLoop, false);

  // #9 Group greeting WITH user @mentioned
  const c9 = analyzeInvolvement({
    ...RAM_EMAIL,
    subject: 'Sizing',
    preview: 'Hi Team, @Ramachandra please own sizing.',
    toRecipients: ['Team', 'You'],
  }, RAM_CONFIG);
  assert.equal(c9.userMentioned, true);
  assert.equal(c9.isPassiveLoop, false);

  // #10 Explicit FYI without vs with direct ask
  const c10a = analyzeInvolvement({
    ...RAM_EMAIL,
    subject: 'FYI: Deployment window',
    preview: 'Hi Ram, just keeping you in the loop, no action needed.',
  }, RAM_CONFIG);
  assert.equal(c10a.involvement, 'explicit_fyi');
  assert.equal(c10a.isPassiveLoop, true);
  assert.equal(detectExplicitFyi(c10a.latestText, 'FYI: Deployment window'), true);
  assert.equal(detectExplicitFyi('No action needed from your end.', 'Update'), true);

  const c10b = analyzeInvolvement({
    ...RAM_EMAIL,
    subject: 'FYI: Deployment window',
    preview: 'Keeping you in the loop, @Ram please validate sizing.',
  }, RAM_CONFIG);
  assert.equal(c10b.isPassiveLoop, false);
  assert.equal(c10b.userMentioned, true);

  // #12 Auto-detected full name matches >=3-char prefix without explicit aliases
  const c12 = analyzeInvolvement({
    accountName: 'Ramachandra Joshi',
    accountEmail: 'ramachandra.joshi@company.com',
    subject: 'Quick check',
    preview: 'Hi Ram, please confirm the design.',
  }, { userAliases: [] });
  assert.equal(c12.addressedToUser, true);
  assert.equal(c12.addressedToOther, false);
  assert.equal(c12.isPassiveLoop, false);

  // #13 Unknown user identity never triggers other_addressed, but still honors CC and group
  const c13a = analyzeInvolvement({
    subject: 'Proposal',
    preview: 'Dear Rajesh Sir, could you confirm?',
  }, { userAliases: [] });
  assert.equal(c13a.addressedToOther, false);
  assert.equal(c13a.involvement, 'direct_unknown');

  const c13b = analyzeInvolvement({
    subject: 'Proposal',
    preview: 'Dear Rajesh Sir, could you confirm?',
    ccRecipients: ['You'],
    toRecipients: ['Rajesh'],
  }, { userAliases: [] });
  assert.equal(c13b.involvement, 'cc_fyi');
  assert.equal(c13b.isPassiveLoop, true);

  // #14 Forwarded email matching sender's name or sole To: forward is NOT other_addressed
  const c14a = analyzeInvolvement({
    ...RAM_EMAIL,
    sender: 'Rajesh Kumar',
    senderEmail: 'rajesh@company.com',
    subject: 'FW: Customer Pricing',
    preview: 'Dear Rajesh, please send the revised pricing.',
  }, RAM_CONFIG);
  assert.equal(c14a.isForwardedToUser, true);
  assert.equal(c14a.addressedToOther, false);
  assert.equal(c14a.isPassiveLoop, false);

  const c14b = analyzeInvolvement({
    ...RAM_EMAIL,
    sender: 'Boss',
    senderEmail: 'boss@company.com',
    subject: 'Fwd: Vendor Issue',
    preview: 'Dear Ivana, please handle this immediately.',
    toRecipients: ['You'],
  }, RAM_CONFIG);
  assert.equal(c14b.isForwardedToUser, true);
  assert.equal(c14b.addressedToOther, false);

  // #15 External-email warning banner stripped before salutation parsing
  const c15 = analyzeInvolvement({
    ...RAM_EMAIL,
    subject: 'Vendor quote',
    bodyExcerpt: 'CAUTION: This email originated from outside of the organization.\nDear Rajesh Sir,\nPlease review the quote.',
    toRecipients: ['Rajesh', 'Ramachandra Joshi'],
  }, RAM_CONFIG);
  assert.equal(c15.involvement, 'other_addressed');
  assert.deepEqual(c15.addressedNames, ['Rajesh']);

  // #17 Self-sent email in Inbox
  const c17 = analyzeInvolvement({
    ...RAM_EMAIL,
    sender: 'Ramachandra Joshi',
    senderEmail: 'ramachandra.joshi@company.com',
    subject: 'Note to self',
    preview: 'Check cluster sizing tomorrow?',
  }, RAM_CONFIG);
  assert.equal(c17.isSelfSent, true);
  assert.equal(c17.involvement, 'self_sent');
  assert.equal(c17.isPassiveLoop, true);
  assert.equal(detectSelfSent({ ...RAM_EMAIL, senderEmail: 'ramachandra.joshi@company.com' }), true);
});

test('repairs duplicated-surname emails, strips PUA glyphs, tracks userEmails, toPosition/isPrimaryTo, and priorThreadContext', () => {
  assert.equal(
    sanitizeAccountEmail('\uf61f joshiramachandra.joshi@company.example.com'),
    'ramachandra.joshi@company.example.com'
  );
  assert.equal(stripPuaGlyphs('\uf61f Rajesh Kumar').trim(), 'Rajesh Kumar');

  // userEmails and email-shaped userAliases feed identity.emails
  const id = buildUserIdentity(
    { accountName: 'Ramachandra Joshi' },
    { userEmails: ['ram@client.example.com'], userAliases: ['Ram', 'ramachandra.joshi@company.example.com'] }
  );
  assert.ok(id.emails.has('ram@client.example.com'));
  assert.ok(id.emails.has('ramachandra.joshi@company.example.com'));
  assert.ok(!id.aliasesLower.has('ramachandra.joshi@company.example.com'));
  assert.equal(detectSelfSent({ senderEmail: 'ram@client.example.com' }, id), true);

  // toPosition & isPrimaryTo
  const rolePrimary = resolveRecipientRole(
    { toRecipients: ['ram@client.example.com', 'bob@client.example.com'], ccRecipients: [] },
    id
  );
  assert.equal(rolePrimary.toPosition, 0);
  assert.equal(rolePrimary.isPrimaryTo, true);

  const roleSecond = resolveRecipientRole(
    { toRecipients: ['bob@client.example.com', 'ram@client.example.com'], ccRecipients: [] },
    id
  );
  assert.equal(roleSecond.toPosition, 1);
  assert.equal(roleSecond.isPrimaryTo, false);

  // Multi-To To #1 with NO greeting -> direct_user / Primary recipient (1st in To)
  const invPrimaryNoGreeting = analyzeInvolvement({
    subject: 'ClientA - Start - Migration',
    preview: 'I disabled RDP and restricted VPN access to the deployment server.',
    toRecipients: ['ram@client.example.com', 'bob@client.example.com'],
  }, { userEmails: ['ram@client.example.com'], userAliases: ['Ram'] });
  assert.equal(invPrimaryNoGreeting.involvement, 'direct_user');
  assert.equal(invPrimaryNoGreeting.isPrimaryTo, true);
  assert.equal(invPrimaryNoGreeting.isPassiveLoop, false);
  assert.equal(invPrimaryNoGreeting.involvementReason, 'Primary recipient (1st in To)');

  // Multi-To To #1 WITH explicit greeting to someone else -> STILL other_addressed!
  const invPrimaryOther = analyzeInvolvement({
    subject: 'Quote check',
    preview: 'Dear Rajesh, please send the quote today.',
    toRecipients: ['ram@client.example.com', 'rajesh@client.example.com'],
  }, { userEmails: ['ram@client.example.com'], userAliases: ['Ram'] });
  assert.equal(invPrimaryOther.involvement, 'other_addressed');
  assert.equal(invPrimaryOther.isPassiveLoop, true);

  // extractPriorThreadContext combines reading pane context, quoted body, and stored threadHistory
  const prior = extractPriorThreadContext(
    'Latest reply.\n-----Original Message-----\nFrom: Ram\nSent: 7:00 PM\nCan we lock down RDP?',
    'Latest reply.',
    [{ sender: 'Ram', preview: 'Please confirm server access plan.', timeText: '7:00 PM' }],
    'Earlier message discussing migration cutover window.'
  );
  assert.ok(prior.includes('migration cutover window'));
  assert.ok(prior.includes('lock down RDP'));
  assert.ok(prior.includes('server access plan'));
});

test('email sanitization logic stays in exact parity between bridge/addressing.js and extension/content/outlook-parser.js', () => {
  assert.deepEqual(
    Array.from(MailPulseParser.COMMON_TLDS).sort(),
    Array.from(COMMON_TLDS).sort()
  );
  assert.equal(MailPulseParser.GLUED_TLD_RE.source, GLUED_TLD_RE.source);
  assert.equal(MailPulseParser.GLUED_TLD_RE.flags, GLUED_TLD_RE.flags);

  const samples = [
    'alex@company.com',
    'alex@company.comview',
    'alex@company.comView Account',
    'Account: Alex.Smith@Company.COMprofile',
    '\uf61f smithalex.smith@company.example.com',
    'user@example.inopen',
    'user@example.co.uksettings',
    'user@acme.community',
    'user@corp.company',
    'user@vendor.microsoftdetails',
    'user@sub.domain.cloudsignout',
    'user@team.iohelp',
    'user@org.aiprofile',
    'user@dev.appmore',
    'user@site.techbutton',
    'user@foo.online',
    'user@foo.store',
    '<alex.smith@example.com>',
    '(alex@example.com);',
    'bad..local@example.com',
    '.leading@example.com',
    'trailing.@example.com',
    'bad@domain..com',
    'foo@.com',
    'foo@bar.c',
    'not-an-email',
    '',
    null,
    undefined,
  ];
  for (const s of samples) {
    assert.equal(
      MailPulseParser.sanitizeEmail(s),
      sanitizeAccountEmail(s),
      `sanitize mismatch for input: ${JSON.stringify(s)}`
    );
    assert.equal(
      MailPulseParser.stripPuaGlyphs(s),
      stripPuaGlyphs(s),
      `stripPuaGlyphs mismatch for input: ${JSON.stringify(s)}`
    );
  }
});
