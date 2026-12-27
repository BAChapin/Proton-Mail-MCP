import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, before, beforeEach, describe, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { SMTPServer } from 'smtp-server';
import { loadConfig } from '../src/config.ts';
import { Mailbox } from '../src/mailbox.ts';
import { createServer } from '../src/server.ts';

const simDir = join(import.meta.dirname, 'bridge-sim');
const hasGo = spawnSync('go', ['version']).status === 0;

// Bridge syncs newest first, so 01 is the newest message and gets the lowest UID.
const FIXTURES: Record<string, string[]> = {
  '01-newest': [
    'Date: Wed, 10 Jun 2026 10:00:00 +0000',
    'From: Alice <alice@example.com>',
    'To: me@proton.test',
    'Subject: =?UTF-8?B?UsOpc3Vtw6kgYXR0YWNoZWQ=?=',
    'Message-Id: <newest@example.com>',
    'References: <root@example.com>',
    'Content-Type: multipart/mixed; boundary=b',
    '',
    '--b',
    'Content-Type: text/plain',
    '',
    'Please see the file. The code word is marzipan.',
    '--b',
    'Content-Type: text/plain; name="notes.txt"',
    'Content-Disposition: attachment; filename="../notes.txt"',
    '',
    'attached text',
    '--b--',
    '',
  ],
  '02-middle': [
    'Date: Mon, 01 Jun 2026 10:00:00 +0000',
    'From: Shop <billing@shop.example>',
    'To: me@proton.test',
    'Subject: Receipt 1234',
    'Message-Id: <middle@shop.example>',
    'X-Test-Label: Labels/Receipts',
    'Content-Type: text/html',
    '',
    '<p>Total: <b>10 CHF</b></p>',
  ],
  '03-oldest': [
    'Date: Fri, 01 May 2026 10:00:00 +0000',
    'From: Bob <bob@example.com>',
    'To: Team <team@example.com>',
    'Cc: me@proton.test',
    'Subject: Old news',
    'Message-Id: <oldest@example.com>',
    '',
    'Nothing much.',
  ],
};

const HTML_WITH_IMAGE = [
  'Date: Mon, 01 Jun 2026 10:00:00 +0000',
  'From: News <news@example.com>',
  'Subject: Newsletter',
  'Content-Type: multipart/related; boundary=b',
  '',
  '--b',
  'Content-Type: text/html; charset=utf-8',
  '',
  '<p>Caf\u00e9 <b>news</b></p><img src="cid:logo">',
  '--b',
  'Content-Type: image/png',
  'Content-Id: <logo>',
  '',
  'image',
  '--b--',
].join('\r\n');

interface Harness {
  /** Calls a tool, returning parsed JSON (or raw text) and failing on tool errors. */
  call(name: string, args?: object): Promise<any>;
  /** Calls a tool that is expected to report an error. */
  fail(name: string, args?: object): Promise<string>;
  client: Client;
  close(): Promise<void>;
}

describe('against the IMAP engine used by Bridge', { skip: hasGo ? false : 'Go is not installed' }, () => {
  let dir: string;
  let sim: ChildProcess;
  let env: Record<string, string>;
  let smtp: SMTPServer;
  let sent: { from: string; to: string[]; source: string }[];
  let bridge: Harness;

  before(() => {
    const build = spawnSync('go', ['build', '-o', 'bridge-sim', '.'], { cwd: simDir, encoding: 'utf8' });
    assert.equal(build.status, 0, build.stderr);
  });

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'bridge-sim-'));
    for (const [name, lines] of Object.entries(FIXTURES)) writeFileSync(join(dir, `${name}.eml`), lines.join('\r\n'));
    sim = spawn(join(simDir, 'bridge-sim'), [dir], { stdio: ['pipe', 'pipe', 'ignore'] });
    const [port] = await once(sim.stdout!, 'data');

    sent = [];
    smtp = new SMTPServer({
      onAuth: ({ username, password }, _session, done) =>
        done(username === 'me@proton.test' && password === 'bridge-password' ? null : new Error('bad login'), { user: username }),
      onData: (stream, session, done) => {
        const chunks: Buffer[] = [];
        stream.on('data', (chunk) => chunks.push(chunk));
        stream.on('end', () => {
          const { mailFrom, rcptTo } = session.envelope;
          sent.push({
            from: mailFrom ? mailFrom.address : '',
            to: rcptTo.map(({ address }) => address),
            source: Buffer.concat(chunks).toString(),
          });
          done();
        });
      },
    });
    smtp.on('error', () => {});
    await new Promise<void>((done) => smtp.listen(0, '127.0.0.1', done));

    env = {
      PROTONMAIL_USERNAME: 'me@proton.test',
      PROTONMAIL_PASSWORD: 'bridge-password',
      PROTONMAIL_CERT_FILE: join(dir, 'cert.pem'),
      PROTONMAIL_IMAP_PORT: String(port).trim(),
      PROTONMAIL_SMTP_PORT: String((smtp.server.address() as AddressInfo).port),
      PROTONMAIL_ACCESS: 'send',
    };
    bridge = await connect();
  });

  afterEach(async () => {
    await bridge.close();
    await new Promise<void>((done) => smtp.close(() => done()));
    sim.kill();
    rmSync(dir, { recursive: true, force: true });
  });

  async function connect(overrides: Record<string, string> = {}): Promise<Harness> {
    const config = loadConfig({ ...env, ...overrides });
    const mailbox = new Mailbox(config);
    const server = createServer(config, mailbox);
    const client = new Client({ name: 'test', version: '0' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    const text = async (name: string, args: object, isError: boolean) => {
      const result: any = await client.callTool({ name, arguments: args as Record<string, unknown> });
      assert.equal(Boolean(result.isError), isError, JSON.stringify(result));
      return result.content[0].text as string;
    };
    return {
      client,
      call: async (name, args = {}) => {
        const value = await text(name, args, false);
        try {
          return JSON.parse(value);
        } catch {
          return value;
        }
      },
      fail: (name, args = {}) => text(name, args, true),
      close: async () => {
        await client.close();
        await mailbox.close();
      },
    };
  }

  const subjects = async (args: object, from = bridge) =>
    (await from.call('search_messages', args)).messages.map(({ subject }: { subject: string }) => subject);
  const find = async (args: object) => (await bridge.call('search_messages', args)).messages[0].id as string;
  /** The simulator applies server-side changes asynchronously, as Bridge does. */
  const eventually = async (check: () => Promise<void>) => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await check();
      } catch (error) {
        if (attempt === 40) throw error;
        await new Promise((done) => setTimeout(done, 50));
      }
    }
  };

  test('lists mailboxes with counts', async () => {
    const mailboxes = await bridge.call('list_mailboxes');
    assert.deepEqual(mailboxes.find((m: any) => m.mailbox === 'INBOX'), { mailbox: 'INBOX', messages: 3, unread: 3 });
    assert.ok(mailboxes.some((m: any) => m.mailbox === 'Folders/Work'));
    assert.ok(!mailboxes.some((m: any) => m.mailbox === 'Folders'), 'placeholder parents are hidden');
  });

  test('searches newest first and pages', async () => {
    assert.deepEqual(await subjects({}), ['Résumé attached', 'Receipt 1234', 'Old news']);
    const page = await bridge.call('search_messages', { limit: 1, offset: 1 });
    assert.equal(page.total, 3);
    assert.deepEqual(page.messages.map((m: any) => m.subject), ['Receipt 1234']);
  });

  test('applies each filter', async () => {
    assert.deepEqual(await subjects({ subject: 'résumé' }), ['Résumé attached'], 'encoded subject');
    assert.deepEqual(await subjects({ from: 'BOB' }), ['Old news']);
    assert.deepEqual(await subjects({ to: 'me@proton.test', from: 'bob' }), ['Old news'], 'cc counts as recipient');
    assert.deepEqual(await subjects({ since: '2026-06-01' }), ['Résumé attached', 'Receipt 1234']);
    assert.deepEqual(await subjects({ before: '2026-06-01' }), ['Old news']);
    assert.deepEqual(await subjects({ text: 'marzipan' }), ['Résumé attached']);
    assert.deepEqual(await subjects({ mailbox: 'Labels/Receipts' }), ['Receipt 1234']);
    assert.deepEqual(await subjects({ from: 'nobody' }), []);
    assert.match(await bridge.fail('search_messages', { mailbox: 'Nope' }), /list_mailboxes/);
  });

  test('reads a message without marking it read, in slices', async () => {
    const id = await find({ from: 'alice' });
    const message = await bridge.call('get_message', { id, max_chars: 10 });
    assert.equal(message.subject, 'Résumé attached');
    assert.equal(message.body, 'Please see');
    assert.equal(message.next_offset, 10);
    const rest = await bridge.call('get_message', { id, offset: 10 });
    assert.match(rest.body, /^ the file.*marzipan/);
    assert.equal(rest.truncated, undefined);
    assert.equal((await subjects({ unread: true })).length, 3);

    const html = await bridge.call('get_message', { id: await find({ from: 'shop' }) });
    assert.match(html.body, /Total: 10 CHF/);
  });

  test('shows a message in a view, with its markup kept out of what the model reads', async () => {
    const { tools } = await bridge.client.listTools();
    const uri = (tools.find(({ name }) => name === 'show_message')!._meta!.ui as { resourceUri: string }).resourceUri;
    const [view]: any[] = (await bridge.client.readResource({ uri })).contents;
    assert.equal(view.mimeType, 'text/html;profile=mcp-app');
    assert.doesNotMatch(view.text, /\{\{(csp|purify|view)\}\}/);

    const show = async (from: string): Promise<any> =>
      bridge.client.callTool({ name: 'show_message', arguments: { id: await find({ from }) } });
    const html = await show('shop');
    assert.match(html._meta['proton-mail/email'].html, /<b>10 CHF<\/b>/);
    assert.equal(html.structuredContent.subject, 'Receipt 1234');
    assert.doesNotMatch(html.content[0].text, /<b>/);
    assert.equal((await show('bob'))._meta['proton-mail/email'].plain, true);
    assert.equal((await subjects({ unread: true })).length, 3);
  });

  test('reads HTML that is bundled with images', async (t) => {
    // Appended straight to a mailbox, as another mail client would.
    const mailbox = new Mailbox(loadConfig(env));
    t.after(() => mailbox.close());
    const id = await mailbox.saveDraft(Buffer.from(HTML_WITH_IMAGE));
    assert.match((await bridge.call('get_message', { id })).body, /Caf\u00e9 news/);
  });

  test('returns attachments inline, or saves them without overwriting', async () => {
    const id = await find({ from: 'alice' });
    assert.equal(await bridge.call('get_attachment', { id, index: 0 }), 'attached text');
    assert.match(await bridge.fail('get_attachment', { id, index: 5 }), /no attachment 5/);

    const downloads = join(dir, 'downloads');
    const saving = await connect({ PROTONMAIL_DOWNLOAD_DIR: downloads });
    await saving.call('get_attachment', { id, index: 0 });
    const { saved_to } = await saving.call('get_attachment', { id, index: 0 });
    await saving.close();
    assert.deepEqual(readdirSync(downloads).sort(), ['notes (1).txt', 'notes.txt']);
    assert.equal(readFileSync(saved_to, 'utf8'), 'attached text');
  });

  test('marks read and starred', async () => {
    const id = await find({ from: 'bob' });
    await bridge.call('mark_messages', { ids: [id], read: true, starred: true });
    assert.deepEqual(await subjects({ unread: false, starred: true }), ['Old news']);
    await bridge.call('mark_messages', { ids: [id], read: false, starred: false });
    await eventually(async () => assert.equal((await subjects({ unread: true, starred: false })).length, 3));
  });

  test('moves between folders and returns a usable new id', async () => {
    const id = await find({ from: 'bob' });
    const { results } = await bridge.call('move_messages', { ids: [id], destination: 'Folders/Work' });
    assert.equal((await bridge.call('get_message', { id: results[0].new_id })).subject, 'Old news');
    assert.ok(!(await subjects({})).includes('Old news'));
    assert.match(await bridge.fail('move_messages', { ids: [id], destination: 'Trash' }), /No longer exists/);
  });

  test('moves out of All Mail and labels, where Bridge refuses or mangles MOVE', async () => {
    await bridge.call('move_messages', { ids: [await find({ mailbox: 'All Mail', from: 'alice' })], destination: 'Archive' });
    await bridge.call('move_messages', { ids: [await find({ mailbox: 'Labels/Receipts' })], destination: 'Folders/Work' });
    await eventually(async () => {
      assert.deepEqual(await subjects({}), ['Old news']);
      assert.deepEqual(await subjects({ mailbox: 'Archive' }), ['Résumé attached']);
      assert.deepEqual(await subjects({ mailbox: 'Folders/Work' }), ['Receipt 1234']);
      assert.deepEqual(await subjects({ mailbox: 'Labels/Receipts' }), ['Receipt 1234'], 'label survives');
    });
  });

  test('refuses unsuitable move destinations', async () => {
    const id = await find({});
    for (const destination of ['Labels/Receipts', 'All Mail', 'Sent']) {
      assert.match(await bridge.fail('move_messages', { ids: [id], destination }), /Cannot move/);
    }
    assert.match(await bridge.fail('move_messages', { ids: [id], destination: 'Folders/Nope' }), /no mailbox/);
  });

  test('adds and removes labels without touching the folder', async () => {
    const inbox = await find({ from: 'bob' });
    await bridge.call('label_messages', { ids: [inbox], label: 'Receipts', action: 'add' });
    assert.deepEqual(await subjects({ mailbox: 'Labels/Receipts' }), ['Receipt 1234', 'Old news']);

    // Only an id from the label mailbox may be expunged.
    assert.match(await bridge.fail('label_messages', { ids: [inbox], label: 'Receipts', action: 'remove' }), /pass ids found/);
    assert.equal((await subjects({})).length, 3);

    const labelled = await find({ mailbox: 'Labels/Receipts', from: 'bob' });
    await bridge.call('label_messages', { ids: [labelled], label: 'Labels/Receipts', action: 'remove' });
    assert.deepEqual(await subjects({ mailbox: 'Labels/Receipts' }), ['Receipt 1234']);
    assert.equal((await subjects({})).length, 3);
  });

  test('reports per-message results when only some ids are valid', async () => {
    const good = await find({ from: 'bob' });
    const stale = good.replace(/^\d+/, '1');
    const missing = good.replace(/-\d+@/, '-999@');
    const { results } = JSON.parse(await bridge.fail('mark_messages', { ids: [good, stale, missing], read: true }));
    const outcome = Object.fromEntries(results.map((r: any) => [r.id, r.ok]));
    assert.deepEqual(outcome, { [good]: true, [stale]: false, [missing]: false });
    assert.match(await bridge.fail('get_message', { id: stale }), /renumbered/);
  });

  test('saves a threaded draft, keeping Bcc, without sending', async () => {
    const { id } = await bridge.call('create_draft', {
      to: ['alice@example.com'],
      bcc: ['hidden@example.com'],
      body: 'Thanks',
      reply_to_id: await find({ from: 'alice' }),
    });
    const draft = await bridge.call('get_message', { id });
    assert.equal(draft.subject, 'Re: Résumé attached');
    assert.equal(draft.bcc, 'hidden@example.com');
    assert.equal(draft.body.trim(), 'Thanks');
    assert.equal(sent.length, 0);
  });

  // The stand-in SMTP server has its own certificate, so these skip pinning (loopback only).
  test('sends a threaded reply', async () => {
    const sender = await connect({ PROTONMAIL_CERT_FILE: '' });
    await sender.call('send_message', {
      to: ['alice@example.com'],
      bcc: ['hidden@example.com'],
      body: 'Thanks',
      reply_to_id: await find({ from: 'alice' }),
    });
    await sender.close();
    assert.deepEqual(sent[0]!.to, ['alice@example.com', 'hidden@example.com']);
    assert.match(sent[0]!.source, /In-Reply-To: <newest@example.com>/);
    assert.match(sent[0]!.source, /References: <root@example.com> <newest@example.com>/);
    assert.doesNotMatch(sent[0]!.source, /hidden@example.com/);
  });

  test('enforces the recipient allowlist across to, cc and bcc', async () => {
    const limited = await connect({ PROTONMAIL_CERT_FILE: '', PROTONMAIL_ALLOWED_RECIPIENTS: 'alice@example.com, @proton.test' });
    const message = { subject: 's', body: 'b' };
    for (const extra of [{ to: ['eve@evil.test'] }, { to: ['alice@example.com'], bcc: ['x@notproton.test'] }]) {
      assert.match(await limited.fail('send_message', { ...message, ...extra }), /Not sent/);
    }
    assert.equal(sent.length, 0);
    await limited.call('send_message', { ...message, to: ['Alice@example.com'], cc: ['any@proton.test'] });
    await limited.close();
    assert.equal(sent.length, 1);
  });

  test('offers only the tools the access level allows', async () => {
    const names = async (access: string) => {
      const harness = await connect({ PROTONMAIL_ACCESS: access });
      const { tools } = await harness.client.listTools();
      await harness.close();
      return tools.map(({ name }) => name);
    };
    const read = ['list_mailboxes', 'search_messages', 'get_message', 'show_message', 'get_attachment'];
    const write = [...read, 'mark_messages', 'move_messages', 'label_messages', 'create_draft'];
    assert.deepEqual(await names('read'), read);
    assert.deepEqual(await names('write'), write);
    assert.deepEqual(await names('send'), [...write, 'send_message']);
  });

  test('explains login, certificate and connection failures', async () => {
    const wrongPassword = await connect({ PROTONMAIL_PASSWORD: 'account-password' });
    const message = await wrongPassword.fail('list_mailboxes');
    assert.match(message, /mailbox password shown in Bridge/);
    assert.doesNotMatch(message, /account-password/);
    await wrongPassword.close();

    const down = await connect({ PROTONMAIL_IMAP_PORT: '1' });
    assert.match(await down.fail('list_mailboxes'), /Is Proton Mail Bridge running/);
    await down.close();

    const other = join(dir, 'other.pem');
    writeFileSync(other, readFileSync(join(import.meta.dirname, 'other-cert.pem')));
    const wrongCert = await connect({ PROTONMAIL_CERT_FILE: other });
    assert.match(await wrongCert.fail('list_mailboxes'), /certificate/i);
    await wrongCert.close();
  });

  test('handles parallel calls and sees changes made elsewhere', async () => {
    assert.equal((await subjects({ unread: true })).length, 3);
    const other = await connect();
    await other.call('mark_messages', { ids: [await find({ from: 'bob' })], read: true });
    await other.close();
    await eventually(async () => {
      const results = await Promise.all([subjects({ unread: true }), subjects({ mailbox: 'All Mail' }), subjects({ from: 'shop' })]);
      assert.deepEqual(results.map((r) => r.length), [2, 3, 1]);
    });
  });
});
