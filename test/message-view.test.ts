import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { simpleParser } from 'mailparser';
import { emailMarkup, messageView } from '../src/message-view.ts';

const mail = (html: string, image = 'aGVsbG8=') =>
  simpleParser(
    [
      'Content-Type: multipart/related; boundary=b',
      '',
      '--b',
      'Content-Type: text/html',
      '',
      html,
      '--b',
      'Content-Type: image/png',
      'Content-Id: <logo>',
      'Content-Transfer-Encoding: base64',
      '',
      image,
      '--b--',
    ].join('\r\n'),
    { keepCidLinks: true },
  );

test('the view allows exactly its own scripts and no network', () => {
  const { text } = messageView().contents[0] as { text: string };
  const csp = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(text)![1]!;
  const scripts = [...text.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(([, code]) => code!);
  assert.equal(scripts.length, 2);
  for (const code of scripts) assert.ok(csp.includes(createHash('sha256').update(code).digest('base64')));
  assert.match(csp, /^default-src 'none'/);
  assert.doesNotMatch(csp, /http|script-src[^;]*unsafe/);
});

test('embedded images are inlined', async () => {
  assert.match(emailMarkup(await mail('<img src="cid:logo">'))!.html, /src="data:image\/png;base64,aGVsbG8="/);
});

test('oversized images are left out, and oversized emails fall back to text', async () => {
  const large = emailMarkup(await mail('<p>Hi</p><img src="cid:logo">', Buffer.alloc(200_000).toString('base64')));
  assert.match(large!.html, /cid:logo/);
  assert.equal(emailMarkup(await mail('x'.repeat(130_000))), undefined);
});
