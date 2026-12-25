import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import express from 'express';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import type { Mailbox } from '../src/mailbox.ts';

const PASSWORD = 'correct-horse-battery-staple';
const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
const mailbox = { list: async () => [{ mailbox: 'INBOX', messages: 1, unread: 0 }] } as unknown as Mailbox;

let dir: string;
let stateFile: string;
let listener: Server;
let base: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'mcp-http-'));
  stateFile = join(dir, 'state', 'auth.json');
  await start(PASSWORD);
});
afterEach(async () => {
  await stop();
  rmSync(dir, { recursive: true, force: true });
});

async function start(loginPassword: string) {
  const config = loadConfig({ PROTONMAIL_USERNAME: 'me@proton.test', PROTONMAIL_PASSWORD: 'x' });
  // The app needs its own public address, which is only known once a port has been assigned.
  let app: express.Express | undefined;
  const outer = express().use((req, res) => app!(req, res));
  listener = outer.listen(0, '127.0.0.1');
  await new Promise((done) => listener.once('listening', done));
  const actual = (listener.address() as AddressInfo).port;
  base = `http://127.0.0.1:${actual}`;
  app = createHttpApp(config, { publicUrl: new URL(base), port: actual, loginPassword, stateFile }, mailbox);
}
async function stop() {
  listener.closeAllConnections();
  await new Promise((done) => listener.close(done));
}

const register = (redirect_uris: string[]) =>
  fetch(`${base}/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ redirect_uris, client_name: 'Claude', token_endpoint_auth_method: 'none' }),
  });
const newClient = async (redirect = CALLBACK) => ((await (await register([redirect])).json()) as any).client_id as string;

const verifier = randomBytes(32).toString('base64url');
const request = (client_id: string, extra: Record<string, string> = {}) => ({
  response_type: 'code',
  client_id,
  redirect_uri: CALLBACK,
  code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  code_challenge_method: 'S256',
  state: 'xyz',
  resource: `${base}/mcp`,
  ...extra,
});
const post = (path: string, body: Record<string, string>, headers = {}) =>
  fetch(base + path, { method: 'POST', body: new URLSearchParams(body), redirect: 'manual', headers });
const token = async (body: Record<string, string>) => {
  const response = await post('/token', body);
  return { status: response.status, body: (await response.json()) as any };
};
async function signInCode(client_id: string) {
  const response = await post('/authorize', { ...request(client_id), password: PASSWORD });
  assert.equal(response.status, 303);
  return new URL(response.headers.get('location')!);
}
async function signIn() {
  const client_id = await newClient();
  const code = (await signInCode(client_id)).searchParams.get('code')!;
  const { body } = await token({ grant_type: 'authorization_code', client_id, code, code_verifier: verifier, redirect_uri: CALLBACK });
  return { client_id, ...body } as { client_id: string; access_token: string; refresh_token: string };
}
const mcp = (accessToken?: string) =>
  fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });

test('discovery leads from a 401 to the sign-in endpoints', async () => {
  const denied = await mcp();
  assert.equal(denied.status, 401);
  const metadataUrl = /resource_metadata="([^"]+)"/.exec(denied.headers.get('www-authenticate')!)![1]!;
  const metadata: any = await (await fetch(metadataUrl)).json();
  assert.equal(metadata.resource, `${base}/mcp`);
  const issuer: any = await (await fetch(new URL('/.well-known/oauth-authorization-server', metadata.authorization_servers[0]))).json();
  assert.ok(issuer.registration_endpoint);
  assert.deepEqual(issuer.code_challenge_methods_supported, ['S256']);
  assert.ok(issuer.token_endpoint_auth_methods_supported.includes('none'));
});

test('a full sign-in gives a real MCP client access', async () => {
  const { access_token } = await signIn();
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${access_token}` } } }),
  );
  const [first, second]: any[] = await Promise.all([client.callTool({ name: 'list_mailboxes' }), client.callTool({ name: 'list_mailboxes' })]);
  assert.match(first.content[0].text, /INBOX/);
  assert.deepEqual(first, second);
  await client.close();
});

test('only Claude and loopback redirects can be registered', async () => {
  for (const uri of [
    'https://evil.example/cb',
    'https://claude.ai.evil.example/api/mcp/auth_callback',
    'https://claude.ai/other',
    'https://claude.ai/api/mcp/auth_callback?next=evil',
    'http://localhost@evil.example/',
    'https://localhost/cb',
  ]) {
    assert.equal((await register([uri])).status, 400, uri);
    assert.equal((await register([CALLBACK, uri])).status, 400, uri);
  }
  const registered = await register(['http://localhost/callback']);
  assert.equal(registered.status, 201);
  assert.equal(((await registered.json()) as any).client_secret, undefined);

  // Claude Code picks a new port each time.
  const client_id = await newClient('http://localhost/callback');
  const page = await fetch(`${base}/authorize?${new URLSearchParams(request(client_id, { redirect_uri: 'http://localhost:3118/callback' }))}`);
  assert.equal(page.status, 200);
});

test('client ids cannot be forged', async () => {
  const [, signature] = (await newClient()).split('.');
  const payload = Buffer.from(JSON.stringify(['https://evil.example/cb'])).toString('base64url');
  for (const forged of [`${payload}.${signature}`, `${payload}.`, payload, 'x']) {
    const response = await fetch(`${base}/authorize?${new URLSearchParams(request(forged, { redirect_uri: 'https://evil.example/cb' }))}`, { redirect: 'manual' });
    assert.equal(response.status, 400);
  }
});

test('the login page escapes input, cannot be framed, and keeps state', async () => {
  const state = '"><script>alert(1)</script>';
  const response = await fetch(`${base}/authorize?${new URLSearchParams(request(await newClient(), { state }))}`);
  const html = await response.text();
  assert.ok(!html.includes('<script>'));
  assert.ok(html.includes('claude.ai'));
  assert.match(response.headers.get('content-security-policy')!, /frame-ancestors 'none'/);
  assert.match(response.headers.get('cache-control')!, /no-store/);
});

test('a wrong or missing password yields no code', async () => {
  const client_id = await newClient();
  for (const extra of [{ password: 'wrong' }, { password: '' }, {}] as Record<string, string>[]) {
    const response = await post('/authorize', { ...request(client_id), ...extra });
    assert.equal(response.headers.get('location'), null);
  }
  // A password in the URL must not count: URLs end up in logs and history.
  const viaUrl = await fetch(`${base}/authorize?${new URLSearchParams({ ...request(client_id), password: PASSWORD })}`, { redirect: 'manual' });
  assert.equal(viaUrl.headers.get('location'), null);
  assert.ok(!(await viaUrl.text()).includes(PASSWORD));
});

test('password attempts are limited per address', async () => {
  const client_id = await newClient();
  const attempt = (ip: string, password: string) =>
    post('/authorize', { ...request(client_id), password }, { 'x-forwarded-for': ip });
  for (let i = 0; i < 20; i++) assert.equal((await attempt('203.0.113.1', 'wrong')).status, 401);
  assert.equal((await attempt('203.0.113.1', PASSWORD)).status, 429);
  assert.equal((await attempt('203.0.113.2', PASSWORD)).status, 303);
});

test('codes are single use and bound to client, verifier and redirect', async () => {
  const client_id = await newClient();
  const other = await newClient('http://localhost/callback');
  const location = await signInCode(client_id);
  assert.equal(location.origin + location.pathname, CALLBACK);
  assert.equal(location.searchParams.get('state'), 'xyz');
  const code = location.searchParams.get('code')!;
  const good = { grant_type: 'authorization_code', client_id, code, code_verifier: verifier, redirect_uri: CALLBACK };

  assert.equal((await token({ ...good, client_id: other })).body.error, 'invalid_grant');
  assert.equal((await token({ ...good, code_verifier: 'x'.repeat(43) })).body.error, 'invalid_grant');
  assert.equal((await token(good)).status, 200);
  assert.equal((await token(good)).body.error, 'invalid_grant');
});

test('refreshing rotates tokens, with a short grace period', async (t) => {
  const { client_id, refresh_token, access_token } = await signIn();
  const refresh = (refresh_token: string) => token({ grant_type: 'refresh_token', client_id, refresh_token });
  assert.equal((await refresh(access_token)).body.error, 'invalid_grant', 'an access token cannot refresh');
  assert.equal((await mcp(refresh_token)).status, 401, 'a refresh token cannot be used for access');

  const next = await refresh(refresh_token);
  assert.equal((await mcp(next.body.access_token)).status, 200);
  assert.equal((await refresh(refresh_token)).status, 200, 'retry after a lost response');

  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 61_000 });
  assert.equal((await refresh(refresh_token)).body.error, 'invalid_grant');
  assert.equal((await refresh(next.body.refresh_token)).status, 200);
  t.mock.timers.setTime(Date.now() + 3_600_000);
  assert.equal((await mcp(next.body.access_token)).status, 401, 'access tokens expire');
});

test('revoking ends the whole sign-in', async () => {
  const { client_id, refresh_token, access_token } = await signIn();
  const unrelated = await signIn();
  await post('/revoke', { client_id, token: refresh_token });
  assert.equal((await mcp(access_token)).status, 401);
  assert.equal((await mcp(unrelated.access_token)).status, 200);
});

test('sign-ins survive a restart but not a password change, and are not stored in the clear', async () => {
  const { access_token, refresh_token } = await signIn();
  const stored = readFileSync(stateFile, 'utf8');
  for (const secret of [access_token, refresh_token, PASSWORD]) assert.ok(!stored.includes(secret));
  assert.equal(statSync(stateFile).mode & 0o777, 0o600);

  await stop();
  await start(PASSWORD);
  assert.equal((await mcp(access_token)).status, 200);
  await stop();
  await start('a-completely-different-password');
  assert.equal((await mcp(access_token)).status, 401);
});

test('tokens are only issued for this server', async () => {
  const response = await post('/authorize', { ...request(await newClient()), resource: 'https://other.example/mcp', password: PASSWORD });
  const location = new URL(response.headers.get('location')!);
  assert.equal(location.searchParams.get('error'), 'invalid_target');
  assert.equal(location.searchParams.get('code'), null);
});

test('malformed requests reveal nothing', async () => {
  const { access_token } = await signIn();
  const response = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${access_token}` },
    body: '{',
  });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: 'invalid_request' });
  assert.equal((await fetch(`${base}/mcp`, { headers: { authorization: `Bearer ${access_token}` } })).status, 405);
});
