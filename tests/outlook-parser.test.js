'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  detectActiveFolder,
  detectAccountInfo,
  extractMessagesFromDocument,
  extractReadingPane,
} = require('../extension/content/outlook-parser');

// Minimal DOM mock implementing tagName, nodeType, attributes, childNodes, querySelector(All), textContent, innerText
function el(tag, attrs = {}, children = []) {
  const node = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    attrs: { ...attrs },
    childNodes: [],
    parentElement: null,
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null;
    },
    matches(sel) {
      return sel.split(',').map((s) => s.trim()).some((simple) => {
        let rest = simple;
        const tagMatch = rest.match(/^([a-z0-9]+)/i);
        if (tagMatch) {
          if (this.tagName !== tagMatch[1].toUpperCase()) return false;
          rest = rest.slice(tagMatch[1].length);
        }
        const attrRe = /\[([a-zA-Z0-9_-]+)(?:([*$^]?=)"([^"]*)"(?:\s*([iI]))?)?\]/g;
        let m;
        let consumed = '';
        while ((m = attrRe.exec(rest)) !== null) {
          consumed += m[0];
          const [, attrName, op, val, flag] = m;
          const actual = this.getAttribute(attrName);
          if (actual === null) return false;
          if (!op) continue;
          const a = flag ? actual.toLowerCase() : actual;
          const b = flag ? val.toLowerCase() : val;
          if (op === '=' && a !== b) return false;
          if (op === '*=' && !a.includes(b)) return false;
        }
        return consumed.length === rest.length;
      });
    },
    closest(sel) {
      let cur = this;
      while (cur && cur.nodeType === 1) {
        if (cur.matches(sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    get textContent() {
      return this.childNodes.map((c) => (c.nodeType === 3 ? c.nodeValue : c.textContent)).join('');
    },
    get innerText() {
      return this.textContent;
    },
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    },
    querySelectorAll(sel) {
      const results = [];
      const selectors = sel.split(',').map((s) => s.trim());
      function matchesSimple(n, simple) {
        if (!n || n.nodeType !== 1) return false;
        // Handle descendant combinators by matching last segment and checking ancestors inside this search
        let rest = simple;
        const tagMatch = rest.match(/^([a-z0-9]+)/i);
        if (tagMatch) {
          if (n.tagName !== tagMatch[1].toUpperCase()) return false;
          rest = rest.slice(tagMatch[1].length);
        }
        const idMatch = rest.match(/^#([a-zA-Z0-9_-]+)/);
        if (idMatch) {
          if (n.getAttribute('id') !== idMatch[1]) return false;
          rest = rest.slice(idMatch[0].length);
        }
        const attrRe = /\[([a-zA-Z0-9_-]+)(?:([*$^]?=)"([^"]*)"(?:\s*([iI]))?)?\]/g;
        let m;
        let consumed = '';
        while ((m = attrRe.exec(rest)) !== null) {
          consumed += m[0];
          const [, attrName, op, val, flag] = m;
          const actual = n.getAttribute(attrName);
          if (actual === null) return false;
          if (!op) continue;
          const a = flag ? actual.toLowerCase() : actual;
          const b = flag ? val.toLowerCase() : val;
          if (op === '=' && a !== b) return false;
          if (op === '*=' && !a.includes(b)) return false;
          if (op === '^=' && !a.startsWith(b)) return false;
          if (op === '$=' && !a.endsWith(b)) return false;
        }
        return consumed.length === rest.length;
      }
      function matchesCompound(n, ancestors, compound) {
        const parts = compound.match(/(?:[^\s[\]]+|\[[^\]]*\])+/g) || [];
        if (parts.length === 0) return false;
        if (!matchesSimple(n, parts[parts.length - 1])) return false;
        let ancIdx = ancestors.length - 1;
        for (let i = parts.length - 2; i >= 0; i--) {
          let found = false;
          while (ancIdx >= 0) {
            if (matchesSimple(ancestors[ancIdx], parts[i])) {
              found = true;
              ancIdx -= 1;
              break;
            }
            ancIdx -= 1;
          }
          if (!found) return false;
        }
        return true;
      }
      function walk(curr, ancestors) {
        for (const child of curr.childNodes) {
          if (child.nodeType !== 1) continue;
          if (selectors.some((s) => matchesCompound(child, ancestors, s))) {
            results.push(child);
          }
          walk(child, [...ancestors, child]);
        }
      }
      walk(this, []);
      return results;
    },
  };
  for (const ch of children) {
    if (typeof ch === 'string') node.childNodes.push({ nodeType: 3, nodeValue: ch, textContent: ch });
    else if (ch) {
      ch.parentElement = node;
      node.childNodes.push(ch);
    }
  }
  return node;
}

function makeDoc(title, bodyChildren) {
  const body = el('body', {}, bodyChildren);
  return {
    title,
    body,
    querySelector: (sel) => body.querySelector(sel),
    querySelectorAll: (sel) => body.querySelectorAll(sel),
  };
}

test('extracts Outlook M365 rows while skipping hover action buttons and checkboxes', () => {
  const doc = makeDoc('Mail - Inbox - user@company.com - Outlook', [
    el('div', { id: 'O365_MainLink_Me', 'aria-label': 'Account manager for Ramu K (ramu@company.com)' }),
    el('div', { role: 'treeitem', 'aria-selected': 'true', 'aria-label': 'Inbox 14 unread' }),
    el('div', {
      'data-convid': 'AAQkAGI2TG93AAA=',
      'aria-selected': 'true',
      'aria-label': 'Unread Flagged High importance Jane Doe Deployment approval needed 10:42 AM Could you approve the release?',
    }, [
      el('div', { role: 'checkbox', 'aria-label': 'Select a conversation' }),
      el('div', { 'aria-hidden': 'true' }, ['JD']),
      el('span', { title: 'jane@client.com' }, ['Jane Doe']),
      el('span', {}, ['Deployment approval needed']),
      el('span', {}, ['10:42 AM']),
      el('span', {}, ['Could you approve the release?']),
      el('button', {}, ['Delete']),
      el('button', {}, ['Flag']),
      el('button', {}, ['Archive']),
      el('div', { role: 'button' }, ['Mark as read']),
    ]),
    el('div', { 'aria-label': 'Reading Pane' }, [
      el('div', { role: 'heading', 'aria-level': '2' }, ['Deployment approval needed']),
      el('div', { 'aria-label': 'Message body', role: 'document' }, [
        'Hi Ramu, could you please approve the production release before 5 PM today? QA passed all regression checks.',
      ]),
    ]),
  ]);

  const folder = detectActiveFolder(doc);
  assert.equal(folder.isInboxLike, true);
  assert.equal(folder.folderName, 'Inbox');

  const account = detectAccountInfo(doc);
  assert.equal(account.accountEmail, 'ramu@company.com');
  assert.equal(account.accountName, 'Ramu K');

  const msgs = extractMessagesFromDocument(doc);
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].convId, 'AAQkAGI2TG93AAA=');
  assert.equal(msgs[0].sender, 'Jane Doe');
  assert.equal(msgs[0].senderEmail, 'jane@client.com');
  assert.equal(msgs[0].subject, 'Deployment approval needed');
  assert.equal(msgs[0].timeText, '10:42 AM');
  assert.equal(msgs[0].preview, 'Could you approve the release?');
  assert.ok(!msgs[0].preview.includes('Delete'), 'must ignore button text');
  assert.ok(!msgs[0].preview.includes('Mark as read'), 'must ignore role=button text');
  assert.equal(msgs[0].unread, true);
  assert.equal(msgs[0].flagged, true);
  assert.equal(msgs[0].highImportance, true);

  const pane = extractReadingPane(doc);
  assert.ok(pane);
  assert.equal(pane.convId, 'AAQkAGI2TG93AAA=');
  assert.ok(pane.bodyExcerpt.includes('approve the production release'));
});

test('falls back to role=listbox role=option for outlook.live.com style rows', () => {
  const doc = makeDoc('Mail - me@outlook.com - Outlook', [
    el('div', { role: 'listbox' }, [
      el('div', { role: 'option', 'aria-label': 'Unread Mark Evans Invoice reminder Yesterday Please confirm receipt' }, [
        el('span', {}, ['Mark Evans']),
        el('span', {}, ['Invoice reminder']),
        el('span', {}, ['Yesterday']),
        el('span', {}, ['Please confirm receipt']),
      ]),
    ]),
  ]);

  const msgs = extractMessagesFromDocument(doc);
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].sender, 'Mark Evans');
  assert.equal(msgs[0].subject, 'Invoice reminder');
  assert.equal(msgs[0].timeText, 'Yesterday');
  assert.equal(msgs[0].unread, true);
  assert.ok(msgs[0].convId.startsWith('fp_'));
});

test('detects non-Inbox folders so Sent/Junk/Deleted are not ingested', () => {
  for (const name of ['Sent Items 2', 'Junk Email', 'Deleted Items', 'Drafts', 'Archive']) {
    const doc = makeDoc(`Mail - ${name} - Outlook`, [
      el('div', { role: 'treeitem', 'aria-selected': 'true', 'aria-label': name }),
    ]);
    const folder = detectActiveFolder(doc);
    assert.equal(folder.isInboxLike, false, `Expected ${name} to be non-inbox`);
  }
});

test('handles nested role=option/data-convid and distinguishes Mark as unread vs Mark as read buttons', () => {
  const doc = makeDoc('Mail - Inbox - Outlook', [
    el('div', { role: 'listbox' }, [
      // 1. Read email whose hover button says "Mark as unread" MUST be unread: false
      el('div', { role: 'option', 'aria-label': 'Alice Smith Weekly notes 9:00 AM Here are the notes' }, [
        el('div', { 'data-convid': 'conv-read' }, [
          el('span', {}, ['Alice Smith']),
          el('span', {}, ['Weekly notes']),
          el('span', {}, ['9:00 AM']),
          el('span', {}, ['Here are the notes']),
          el('button', { 'aria-label': 'Mark as unread' }, []),
        ]),
      ]),
      // 2. Unread email with no "Unread" aria-label, only hover button "Mark as read" -> unread: true
      el('div', { role: 'option', 'aria-label': 'Bob Jones New update 9:15 AM Just checking in' }, [
        el('div', { 'data-convid': 'conv-unread-btn' }, [
          el('span', {}, ['Bob Jones']),
          el('span', {}, ['New update']),
          el('span', {}, ['9:15 AM']),
          el('span', {}, ['Just checking in']),
          el('button', { 'aria-label': 'Mark as read' }, []),
        ]),
      ]),
      // 3. Unread email where "Unread" is on outer role=option wrapping data-convid
      el('div', { role: 'option', 'aria-label': 'Unread Carol Lee Test email 9:30 AM Hello there' }, [
        el('div', { 'data-convid': 'conv-outer-aria' }, [
          el('span', {}, ['Carol Lee']),
          el('span', {}, ['Test email']),
          el('span', {}, ['9:30 AM']),
          el('span', {}, ['Hello there']),
        ]),
      ]),
    ]),
  ]);

  const msgs = extractMessagesFromDocument(doc);
  assert.equal(msgs.length, 3);
  const byId = Object.fromEntries(msgs.map((m) => [m.convId, m]));
  assert.equal(byId['conv-read'].unread, false, 'Mark as unread button must NOT mark email unread');
  assert.equal(byId['conv-unread-btn'].unread, true, 'Mark as read button MUST mark email unread');
  assert.equal(byId['conv-outer-aria'].unread, true, 'Unread on outer option MUST mark email unread');
});

test('extracts Outlook category chips and skips nested attachment pills', () => {
  const doc = makeDoc('Mail - Inbox - Outlook', [
    el('div', { role: 'listbox' }, [
      el('div', { role: 'option', 'aria-label': 'Unread Promotions Read Assistant; Manoj Kumar via Read AI Meeting report' }, [
        el('div', { 'data-convid': 'conv-cat' }, [
          el('span', {}, ['Promotions']),
          el('span', {}, ['Read Assistant; Manoj Kumar via Read AI']),
          el('span', {}, ['Meeting report']),
          el('span', {}, ['10:00 AM']),
          el('span', {}, ['View your meeting report now']),
          // Nested attachment pill inside the row that used to leak as a fake email
          el('div', { role: 'option' }, [
            el('span', {}, ['Datasheet_GM-1100.pdf']),
            el('span', {}, ['3 MB']),
          ]),
        ]),
      ]),
      // Standalone fake attachment pill fallback check
      el('div', { role: 'option' }, [
        el('span', {}, ['Datasheet_GM-1100.pdf']),
        el('span', {}, ['3 MB']),
      ]),
    ]),
  ]);

  const msgs = extractMessagesFromDocument(doc);
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].sender, 'Read Assistant; Manoj Kumar via Read AI');
  assert.equal(msgs[0].subject, 'Meeting report');
  assert.ok(msgs[0].categories.includes('Promotions'));
});

test('extracts timeTitle, enforces explicit read over bold fallback, detects replied icons and reading pane userReplied', () => {
  const doc = makeDoc('Mail - Inbox - Outlook', [
    el('div', { role: 'listbox' }, [
      el('div', { role: 'option', 'aria-label': 'You replied Alex Kim Rollout status 11:20 AM Thanks, sent!' }, [
        el('div', { 'data-convid': 'conv-replied', 'data-is-unread': 'false' }, [
          el('span', {}, ['Alex Kim']),
          el('span', {}, ['Rollout status']),
          el('time', { datetime: '2026-12-30T11:20:00Z' }, ['11:20 AM']),
          el('span', {}, ['Thanks, sent!']),
          el('div', { 'data-icon-name': 'ArrowReply' }, []),
          el('button', { 'aria-label': 'Mark as unread' }, []),
        ]),
      ]),
      el('div', { role: 'option', 'aria-label': 'Nina Patel Budget 2:15 PM Please review' }, [
        el('div', { 'data-convid': 'conv-title' }, [
          el('span', {}, ['Nina Patel']),
          el('span', {}, ['Budget']),
          el('span', { title: 'Wednesday, December 30, 2026 2:15 PM' }, ['2:15 PM']),
          el('span', {}, ['Please review']),
          // Hover "Reply" button MUST NOT mark email as replied
          el('button', { 'aria-label': 'Reply' }, ['Reply']),
        ]),
      ]),
    ]),
    el('div', { 'aria-label': 'Reading Pane' }, [
      el('div', { role: 'heading', 'aria-level': '2' }, ['Rollout status']),
      el('div', { 'aria-label': 'Message body', role: 'document' }, [
        'You replied on 12/30/2026 11:20 AM. Thanks for sharing the rollout plan with the team.',
      ]),
    ]),
  ]);

  const msgs = extractMessagesFromDocument(doc);
  assert.equal(msgs.length, 2);
  const byId = Object.fromEntries(msgs.map((m) => [m.convId, m]));

  assert.equal(byId['conv-replied'].replied, true);
  assert.equal(byId['conv-replied'].unread, false);
  assert.equal(byId['conv-replied'].timeTitle, '2026-12-30T11:20:00Z');

  assert.equal(byId['conv-title'].replied, false, 'hover Reply button must NOT trigger replied=true');
  assert.equal(byId['conv-title'].timeTitle, 'Wednesday, December 30, 2026 2:15 PM');

  const pane = extractReadingPane(doc);
  assert.ok(pane);
  assert.equal(pane.userReplied, true);
});

test('detectAccountInfo separates adjacent DOM text nodes and fixes glued email suffixes', () => {
  const doc = makeDoc('Mail - Inbox - Outlook', [
    el('button', { 'data-testid': 'mectrl_headerPicture', 'aria-label': 'Account manager for Ramachandra Joshi' }, [
      el('span', {}, ['ramachandra.joshi@company.com']),
      el('span', {}, ['View account']),
    ]),
  ]);

  const info = detectAccountInfo(doc);
  assert.equal(info.accountEmail, 'ramachandra.joshi@company.com');
  assert.equal(info.accountName, 'Ramachandra Joshi');
});

test('extractReadingPane picks latest message in thread, strips quoted subtrees, and extracts To/Cc headers', () => {
  const doc = makeDoc('Mail - Inbox - Outlook', [
    el('div', { id: 'O365_MainLink_Me', 'aria-label': 'Account manager for Ramachandra Joshi (ram@company.com)' }),
    el('div', { role: 'listbox' }, [
      el('div', { role: 'option', 'aria-selected': 'true', 'data-convid': 'conv-multi' }, [
        el('span', {}, ['Rajesh Kumar']),
        el('span', {}, ['RE: Cluster quote']),
        el('span', {}, ['3:10 PM']),
        el('span', {}, ['Dear Ivana, please send updated quote for 64GB RAM nodes.']),
      ]),
    ]),
    el('div', { 'aria-label': 'Reading Pane' }, [
      el('div', { role: 'heading', 'aria-level': '2' }, ['RE: Cluster quote']),
      // Message 1 (older)
      el('div', { class: 'msg-card' }, [
        el('div', { 'aria-label': 'To: Ramachandra Joshi <ram@company.com>' }),
        el('div', { 'aria-label': 'Message body', role: 'document' }, [
          'Hi Ram, can you review the initial sizing?',
        ]),
      ]),
      // Message 2 (latest, matching preview, with user in CC and quoted history)
      el('div', { class: 'msg-card' }, [
        el('div', { 'aria-label': 'To: Ivana Smith <ivana@vendor.com>' }),
        el('div', { 'aria-label': 'Cc: You, Suresh MJ <suresh@company.com>' }),
        el('div', { 'aria-label': 'Message body', role: 'document' }, [
          el('div', {}, ['Dear Ivana, please send updated quote for 64GB RAM nodes.']),
          el('div', { id: 'divRplyFwdMsg' }, ['From: Old sender Sent: Yesterday @Ram please approve ASAP!']),
          el('blockquote', {}, ['Earlier quoted text asking Ram?']),
        ]),
      ]),
    ]),
  ]);

  const pane = extractReadingPane(doc);
  assert.ok(pane);
  assert.equal(pane.convId, 'conv-multi');
  assert.equal(pane.recipientRole, 'cc');
  assert.ok(pane.toRecipients.some((r) => r.includes('Ivana Smith')));
  assert.ok(pane.ccRecipients.some((r) => r === 'You'));
  assert.ok(pane.latestBodyExcerpt.includes('Dear Ivana'));
  assert.ok(!pane.latestBodyExcerpt.includes('@Ram please approve ASAP'), 'must exclude #divRplyFwdMsg');
  assert.ok(!pane.latestBodyExcerpt.includes('Earlier quoted text'), 'must exclude blockquote');
  assert.ok(pane.bodyExcerpt.includes('Dear Ivana'));
});

test('parseRow detects explicit CC badge without false-positive on 2-letter CC initials circle', () => {
  const doc = makeDoc('Mail - Inbox - Outlook', [
    el('div', { role: 'listbox' }, [
      el('div', { role: 'option', 'aria-label': 'Unread Chris Carter Budget approval 10:00 AM Please review' }, [
        el('div', { 'data-convid': 'conv-initials' }, [
          el('div', { 'aria-hidden': 'true' }, ['CC']),
          el('span', {}, ['Chris Carter']),
          el('span', {}, ['Budget approval']),
          el('span', {}, ['10:00 AM']),
          el('span', {}, ['Please review']),
        ]),
      ]),
      el('div', { role: 'option', 'aria-label': 'Unread In Cc Boss Update 10:05 AM FYI only' }, [
        el('div', { 'data-convid': 'conv-cc-row' }, [
          el('span', { 'aria-label': 'Cc' }, ['CC']),
          el('span', {}, ['Boss']),
          el('span', {}, ['Update']),
          el('span', {}, ['10:05 AM']),
          el('span', {}, ['FYI only']),
        ]),
      ]),
    ]),
  ]);

  const msgs = extractMessagesFromDocument(doc);
  const byId = Object.fromEntries(msgs.map((m) => [m.convId, m]));
  assert.equal(byId['conv-initials'].recipientRole, 'unknown');
  assert.equal(byId['conv-cc-row'].recipientRole, 'cc');
});

test('detectAccountInfo falls back to document.title display name when header has only initials', () => {
  const doc = makeDoc('Mail - Ramachandra Joshi - Outlook', [
    el('button', { id: 'O365_MainLink_Me' }, ['RJ']),
  ]);
  const info = detectAccountInfo(doc);
  assert.equal(info.accountName, 'Ramachandra Joshi');
  assert.equal(info.accountEmail, '');

  const folderDoc = makeDoc('Mail - Inbox - Outlook', []);
  assert.equal(detectAccountInfo(folderDoc).accountName, '');
});

test('strips PUA glyphs from folder labels so Sent Items and Drafts are non-inbox', () => {
  const sentDoc = makeDoc('Mail - Outlook', [
    el('div', { role: 'treeitem', 'aria-selected': 'true', 'aria-label': '\ueff6\ueff7Sent Itemsselected' }),
  ]);
  const sentFolder = detectActiveFolder(sentDoc);
  assert.equal(sentFolder.isInboxLike, false);
  assert.equal(sentFolder.folderName, 'Sent Items');

  const draftDoc = makeDoc('Mail - Outlook', [
    el('div', { role: 'treeitem', 'aria-selected': 'true', 'aria-label': '\ue7dc\ue7ddDraftsselected[1]item' }),
  ]);
  const draftFolder = detectActiveFolder(draftDoc);
  assert.equal(draftFolder.isInboxLike, false);
  assert.equal(draftFolder.folderName, 'Drafts');
});

test('extractReadingPane climbs deep Fluent UI tree, reads button persona pills, scopes userReplied, and builds threadContext', () => {
  function wrapDeep(child, depth) {
    let cur = child;
    for (let i = 0; i < depth; i++) {
      cur = el('div', { class: `fluent-${i}` }, [cur]);
    }
    return cur;
  }

  const msg1 = el('div', { class: 'turn-1' }, [
    el('div', { 'aria-label': 'You replied on 12/30/2026 7:00 PM' }),
    wrapDeep(el('div', { 'aria-label': 'Message body', role: 'document' }, [
      'Can we enable RDP and VPN access before migration cutover?',
    ]), 9),
  ]);

  const msg2 = el('div', { class: 'turn-2' }, [
    el('div', {}, [
      el('span', {}, ['To:']),
      el('div', {}, [
        el('button', { title: 'ramachandra.joshi@company.example.com' }, ['\uf61f Ramachandra Joshi']),
        el('button', { title: 'rajesh@company.example.com' }, ['\uf61f Rajesh Kumar']),
        el('button', {}, ['Reply all']),
        el('button', {}, ['Show details']),
      ]),
    ]),
    wrapDeep(el('div', { 'aria-label': 'Message body', role: 'document' }, [
      'I disabled RDP and restricted VPN access to the deployment server.',
    ]), 10),
  ]);

  const doc = makeDoc('Mail - Inbox - Outlook', [
    el('div', { id: 'O365_MainLink_Me', 'aria-label': 'Account manager for Ramachandra Joshi (joshiramachandra.joshi@company.example.com)' }),
    el('div', { role: 'listbox', 'aria-label': 'Message list' }, [
      el('div', { role: 'option', 'aria-selected': 'true', 'data-convid': 'conv-deep' }, [
        el('span', {}, ['Alex Meyer']),
        el('span', {}, ['ClientA - Start - Migration']),
        el('span', {}, ['8:10 PM']),
        el('span', {}, ['I disabled RDP and restricted VPN access to the deployment server.']),
      ]),
    ]),
    el('div', { 'aria-label': 'Reading Pane' }, [
      el('div', { role: 'heading', 'aria-level': '2' }, ['ClientA - Start - Migration']),
      msg1,
      msg2,
    ]),
  ]);

  const account = detectAccountInfo(doc);
  assert.equal(account.accountEmail, 'ramachandra.joshi@company.example.com');

  const pane = extractReadingPane(doc);
  assert.ok(pane);
  assert.equal(pane.convId, 'conv-deep');
  assert.equal(pane.userReplied, false, 'userReplied must be scoped strictly to latest message');
  assert.equal(pane.threadHasUserReply, true, 'earlier reply marker must set threadHasUserReply');
  assert.equal(pane.recipientRole, 'to');
  assert.equal(pane.toRecipients.length, 2);
  assert.ok(pane.toRecipients[0].includes('Ramachandra Joshi') && !pane.toRecipients[0].includes('\uf61f'));
  assert.ok(pane.toRecipients[1].includes('Rajesh Kumar') && !pane.toRecipients[1].includes('\uf61f'));
  assert.ok(!pane.toRecipients.some((r) => /reply all|show details/i.test(r)));
  assert.ok(pane.threadContext.includes('RDP and VPN access before migration cutover'));
});

test('extractMessagesFromDocument ignores Reading Pane and compose picker ghost options', () => {
  const doc = makeDoc('Mail - Inbox - Outlook', [
    el('div', { role: 'listbox', 'aria-label': 'Message list' }, [
      el('div', { role: 'option', 'data-convid': 'real-1' }, [
        el('span', {}, ['Alex Meyer']),
        el('span', {}, ['ClientA - Start - Migration']),
        el('span', {}, ['8:10 PM']),
        el('span', {}, ['Please review server access.']),
      ]),
    ]),
    el('div', { 'aria-label': 'Reading Pane' }, [
      el('div', { role: 'listbox' }, [
        el('div', { role: 'option' }, ['Alex Meyer - Alex.Meyer@vendor.example.com']),
      ]),
    ]),
    el('div', { role: 'listbox', 'aria-label': 'To recipients' }, [
      el('div', { role: 'option' }, ['Someone Else']),
    ]),
  ]);

  const msgs = extractMessagesFromDocument(doc);
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].convId, 'real-1');
});

test('detectAccountInfo reads img[alt*="@"] and URL login_hint fallback', () => {
  const doc = makeDoc('Mail - Inbox - Outlook', [
    el('img', { alt: 'ramachandra.joshi@client.example.com' }),
  ]);
  assert.equal(detectAccountInfo(doc).accountEmail, 'ramachandra.joshi@client.example.com');

  const urlDoc = {
    ...makeDoc('Mail - Inbox - Outlook', []),
    location: { href: 'https://outlook.cloud.microsoft/mail/?login_hint=ram%40client.example.com' },
  };
  assert.equal(detectAccountInfo(urlDoc).accountEmail, 'ram@client.example.com');
});

test('hasBoldHeaderSpan caches fontWeight lookups by CSS class across rows and parseRow extracts senderEmail from visible token', () => {
  const prevWindow = globalThis.window;
  let styleCalls = 0;
  globalThis.window = {
    getComputedStyle(node) {
      styleCalls += 1;
      return { fontWeight: node.getAttribute('class') === 'sender-bold' ? '700' : '400' };
    },
  };
  try {
    const doc = makeDoc('Mail - Inbox - Outlook', [
      el('div', { role: 'listbox', 'aria-label': 'Message list' }, [
        el('div', { role: 'option', 'data-convid': 'c-bold-1' }, [
          el('span', { class: 'sender-bold' }, ['alex@vendor.example.com']),
          el('span', { class: 'subj' }, ['First email']),
          el('span', {}, ['10:00 AM']),
          el('span', {}, ['Quick question']),
        ]),
        el('div', { role: 'option', 'data-convid': 'c-bold-2' }, [
          el('span', { class: 'sender-bold' }, ['Jordan Lee']),
          el('span', { class: 'subj' }, ['Second email']),
          el('span', {}, ['10:05 AM']),
          el('span', {}, ['Another note']),
        ]),
        el('div', { role: 'option', 'data-convid': 'c-bold-3' }, [
          el('span', { class: 'sender-bold' }, ['Sam Patel']),
          el('span', { class: 'subj' }, ['Third email']),
          el('span', {}, ['10:10 AM']),
          el('span', {}, ['Following up']),
        ]),
      ]),
    ]);

    const msgs = extractMessagesFromDocument(doc);
    assert.equal(msgs.length, 3);
    assert.equal(msgs[0].unread, true);
    assert.equal(msgs[1].unread, true);
    assert.equal(msgs[2].unread, true);
    assert.equal(styleCalls, 1, 'expected getComputedStyle to be cached by class name across all 3 rows');
    assert.equal(msgs[0].senderEmail, 'alex@vendor.example.com');
  } finally {
    globalThis.window = prevWindow;
  }
});

test('extractReadingPane handles short previews (<15 chars), strips external banners, and avoids innerText', () => {
  const mkNoInnerTextBody = (text) => {
    const node = el('div', { 'aria-label': 'Message body', role: 'document' }, [text]);
    Object.defineProperty(node, 'innerText', {
      get() {
        throw new Error('innerText must not be accessed inside extractReadingPane');
      },
    });
    return node;
  };

  const doc = makeDoc('Mail - Inbox - Outlook', [
    el('div', { role: 'listbox', 'aria-label': 'Message list' }, [
      el('div', { role: 'option', 'aria-selected': 'true', 'data-convid': 'conv-short' }, [
        el('span', {}, ['Vendor VP']),
        el('span', {}, ['RE: PO']),
        el('span', {}, ['2:05 PM']),
        el('span', {}, ['[EXTERNAL] Approved']),
      ]),
    ]),
    el('div', { 'aria-label': 'Reading Pane' }, [
      el('div', { role: 'heading', 'aria-level': '2' }, ['RE: PO']),
      el('div', { class: 'msg-card' }, [
        mkNoInnerTextBody('CAUTION: This email originated from outside of the organization. Do not click links. Approved'),
      ]),
      el('div', { class: 'msg-card' }, [
        mkNoInnerTextBody('Earlier message asking for purchase order approval before Friday.'),
      ]),
    ]),
  ]);

  const pane = extractReadingPane(doc);
  assert.ok(pane);
  assert.equal(pane.convId, 'conv-short');
  assert.ok(pane.latestBodyExcerpt.includes('Approved'));
  assert.ok(pane.threadContext.includes('Earlier message asking for purchase order approval'));
});

test('extractReadingPane handles newest-on-top threads via timestamps, expanded state, and pulls earlier turns for threadContext', () => {
  // Case 1: Preview misses (image-only reply), header timestamps identify index 0 as newest
  const docByTs = makeDoc('Mail - Inbox - Outlook', [
    el('div', { role: 'listbox', 'aria-label': 'Message list' }, [
      el('div', { role: 'option', 'aria-selected': 'true', 'data-convid': 'conv-newest-top' }, [
        el('span', {}, ['Alice']),
        el('span', {}, ['Design review']),
        el('span', {}, ['4:00 PM']),
        el('span', {}, ['[image]']),
      ]),
    ]),
    el('div', { 'aria-label': 'Reading Pane' }, [
      el('div', { role: 'heading', 'aria-level': '2' }, ['Design review']),
      el('div', { class: 'msg-card' }, [
        el('time', { datetime: '2026-12-30T16:00:00Z' }, ['4:00 PM']),
        el('div', { 'aria-label': 'Message body', role: 'document' }, ['Newest reply at top confirming final layout.']),
      ]),
      el('div', { class: 'msg-card' }, [
        el('time', { datetime: '2026-12-30T15:00:00Z' }, ['3:00 PM']),
        el('div', { 'aria-label': 'Message body', role: 'document' }, ['Middle reply discussing color contrast.']),
      ]),
      el('div', { class: 'msg-card' }, [
        el('time', { datetime: '2026-12-30T14:00:00Z' }, ['2:00 PM']),
        el('div', { 'aria-label': 'Message body', role: 'document' }, ['Oldest message kicking off design review.']),
      ]),
    ]),
  ]);

  const paneTs = extractReadingPane(docByTs);
  assert.ok(paneTs);
  assert.ok(paneTs.latestBodyExcerpt.includes('Newest reply at top'));
  assert.ok(paneTs.threadContext.includes('Middle reply discussing color contrast'));
  assert.ok(paneTs.threadContext.includes('Oldest message kicking off design review'));

  // Case 2: Middle message selected in newest-first thread -> threadContext pulls OLDER turn (index 2), NOT newer (index 0)
  const docMid = makeDoc('Mail - Inbox - Outlook', [
    el('div', { role: 'listbox', 'aria-label': 'Message list' }, [
      el('div', { role: 'option', 'aria-selected': 'true', 'data-convid': 'conv-mid' }, [
        el('span', {}, ['Alice']),
        el('span', {}, ['Design review']),
        el('span', {}, ['3:00 PM']),
        el('span', {}, ['Middle reply discussing']),
      ]),
    ]),
    el('div', { 'aria-label': 'Reading Pane' }, [
      el('div', { role: 'heading', 'aria-level': '2' }, ['Design review']),
      el('div', { class: 'msg-card' }, [
        el('time', { datetime: '2026-12-30T16:00:00Z' }, ['4:00 PM']),
        el('div', { 'aria-label': 'Message body', role: 'document' }, ['Newest reply at top confirming final layout.']),
      ]),
      el('div', { class: 'msg-card' }, [
        el('time', { datetime: '2026-12-30T15:00:00Z' }, ['3:00 PM']),
        el('div', { 'aria-label': 'Message body', role: 'document' }, ['Middle reply discussing color contrast.']),
      ]),
      el('div', { class: 'msg-card' }, [
        el('time', { datetime: '2026-12-30T14:00:00Z' }, ['2:00 PM']),
        el('div', { 'aria-label': 'Message body', role: 'document' }, ['Oldest message kicking off design review.']),
      ]),
    ]),
  ]);

  const paneMid = extractReadingPane(docMid);
  assert.ok(paneMid);
  assert.ok(paneMid.latestBodyExcerpt.includes('Middle reply discussing color contrast'));
  assert.ok(paneMid.threadContext.includes('Oldest message kicking off design review'));
  assert.ok(!paneMid.threadContext.includes('Newest reply at top'), 'threadContext must pull earlier turns, not newer ones');

  // Case 3: No matching snippet and no timestamps -> picks explicitly expanded container
  const docExpanded = makeDoc('Mail - Inbox - Outlook', [
    el('div', { role: 'listbox', 'aria-label': 'Message list' }, [
      el('div', { role: 'option', 'aria-selected': 'true', 'data-convid': 'conv-exp' }, [
        el('span', {}, ['Alice']),
        el('span', {}, ['Check attachment']),
        el('span', {}, ['5:00 PM']),
        el('span', {}, ['[img]']),
      ]),
    ]),
    el('div', { 'aria-label': 'Reading Pane' }, [
      el('div', { role: 'heading', 'aria-level': '2' }, ['Check attachment']),
      el('div', { class: 'msg-card', 'aria-expanded': 'true' }, [
        el('div', { 'aria-label': 'Message body', role: 'document' }, ['Expanded latest turn inside newest-on-top thread.']),
      ]),
      el('div', { class: 'msg-card', 'aria-expanded': 'false' }, [
        el('div', { 'aria-label': 'Message body', role: 'document' }, ['Collapsed earlier turn at bottom.']),
      ]),
    ]),
  ]);

  const paneExp = extractReadingPane(docExpanded);
  assert.ok(paneExp);
  assert.ok(paneExp.latestBodyExcerpt.includes('Expanded latest turn'));
  assert.ok(paneExp.threadContext.includes('Collapsed earlier turn'));
});

test('extractReadingPane respects DMY dateOrder across month boundary in newest-on-top thread', () => {
  const doc = makeDoc('Mail - Inbox - Outlook', [
    el('div', { role: 'listbox', 'aria-label': 'Message list' }, [
      el('div', { role: 'option', 'aria-selected': 'true', 'data-convid': 'conv-dmy-boundary' }, [
        el('span', {}, ['Priya']),
        el('span', {}, ['Quarter close']),
        el('span', {}, ['9:15 AM']),
        el('span', {}, ['[img]']),
      ]),
    ]),
    el('div', { 'aria-label': 'Reading Pane' }, [
      el('div', { role: 'heading', 'aria-level': '2' }, ['Quarter close']),
      el('div', { class: 'msg-card' }, [
        el('span', {}, ['01/04/2026 9:15 AM']),
        el('div', { 'aria-label': 'Message body', role: 'document' }, ['April first latest turn confirming numbers.']),
      ]),
      el('div', { class: 'msg-card' }, [
        el('span', {}, ['31/03/2026 4:40 PM']),
        el('div', { 'aria-label': 'Message body', role: 'document' }, ['March thirty-first earlier turn requesting review.']),
      ]),
    ]),
  ]);

  const paneDmy = extractReadingPane(doc, { dateOrder: 'DMY' });
  assert.ok(paneDmy);
  assert.ok(paneDmy.latestBodyExcerpt.includes('April first latest turn'));
  assert.ok(paneDmy.threadContext.includes('March thirty-first earlier turn'));
});
