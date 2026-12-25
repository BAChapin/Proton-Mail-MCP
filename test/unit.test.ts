import assert from 'node:assert/strict';
import { test } from 'node:test';
import { safeFilename } from '../src/attachments.ts';
import { loadConfig } from '../src/config.ts';
import { formatId, parseId } from '../src/message-id.ts';

const base = { PROTONMAIL_USERNAME: 'me@proton.test', PROTONMAIL_PASSWORD: 'x' };

test('config defaults to read-only access on local Bridge ports', () => {
  const config = loadConfig({ ...base, PROTONMAIL_ACCESS: '' });
  assert.equal(config.access, 'read');
  assert.deepEqual(config.imap, { host: '127.0.0.1', port: 1143, implicitTls: false });
  assert.equal(config.from, 'me@proton.test');
});

test('config refuses an unverified connection to another machine', () => {
  for (const host of ['bridge.lan', '127.evil.example', '10.0.0.5']) {
    assert.throws(() => loadConfig({ ...base, PROTONMAIL_HOST: host }), /PROTONMAIL_CERT_FILE/);
  }
});

test('config errors name the variable and never echo the password', () => {
  assert.throws(
    () => loadConfig({ PROTONMAIL_USERNAME: 'nope', PROTONMAIL_PASSWORD: 'hunter2' }),
    (error: Error) => error.message.includes('PROTONMAIL_USERNAME') && !error.message.includes('hunter2'),
  );
  assert.throws(() => loadConfig({ PROTONMAIL_USERNAME: 'me@proton.test' }), /PROTONMAIL_PASSWORD/);
  assert.throws(() => loadConfig({ ...base, PROTONMAIL_ALLOWED_RECIPIENTS: 'example.com' }), /@domain/);
});

test('message ids round-trip, including awkward mailbox names', () => {
  const ref = { mailbox: 'Folders/a@b 1-2@c', uidValidity: '1700000000', uid: 42 };
  assert.deepEqual(parseId(formatId(ref)), ref);
  for (const bad of ['42', '1-0@INBOX', '1-1:*@INBOX', '1-2@']) assert.throws(() => parseId(bad));
});

test('attachment names cannot escape the download directory', () => {
  assert.equal(safeFilename('../../etc/passwd'), 'passwd');
  assert.equal(safeFilename('..\\..\\x.exe'), 'x.exe');
  assert.equal(safeFilename('.bashrc'), 'bashrc');
  assert.equal(safeFilename('..'), 'attachment');
  assert.equal(safeFilename(undefined), 'attachment');
  assert.equal(safeFilename(`${'a'.repeat(300)}.pdf`).length, 150);
  assert.ok(safeFilename(`${'a'.repeat(300)}.pdf`).endsWith('.pdf'));
});
