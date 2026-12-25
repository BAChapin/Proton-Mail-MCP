import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import {
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidTargetError,
  InvalidTokenError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { AuthorizationParams, OAuthServerProvider } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import type { Response } from 'express';
import type { AuthStore } from './auth-store.ts';
import { renderLogin } from './login-page.ts';

const MINUTE = 60_000;
const CODE_LIFETIME = 5 * MINUTE;
const ACCESS_LIFETIME = 60 * MINUTE;
/** Restarts with every refresh, so this is how long an unused connection survives. */
const REFRESH_LIFETIME = 30 * 24 * 60 * MINUTE;
/** A replaced refresh token keeps working briefly in case the response carrying the new one was lost. */
const REFRESH_GRACE = MINUTE;

const CLAUDE_CALLBACK = 'https://claude.ai/api/mcp/auth_callback';

/**
 * Registration is open to anyone, so where a sign-in may send its result is fixed: Claude's hosted
 * apps, or a program on the user's own computer such as Claude Code. Otherwise a stranger could
 * register their own site and send the user a genuine login page that hands over the mailbox.
 */
function isAllowedRedirect(uri: string): boolean {
  if (uri === CLAUDE_CALLBACK) return true;
  const { protocol, hostname, username, password } = new URL(uri);
  return protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(hostname) && !username && !password;
}

/**
 * Client ids are the signed registration itself. Nothing is stored, so strangers registering
 * clients cannot fill the disk or push out real ones.
 */
class SignedClients implements OAuthRegisteredClientsStore {
  #store: AuthStore;

  constructor(store: AuthStore) {
    this.#store = store;
  }

  registerClient(client: Omit<OAuthClientInformationFull, 'client_id' | 'client_id_issued_at'>): OAuthClientInformationFull {
    const redirectUris = client.redirect_uris;
    if (!redirectUris.length || redirectUris.length > 5 || !redirectUris.every(isAllowedRedirect)) {
      throw new InvalidClientMetadataError('This server only accepts redirects to Claude or to this computer.');
    }
    const payload = Buffer.from(JSON.stringify(redirectUris)).toString('base64url');
    return describe(`${payload}.${this.#store.sign('client', payload)}`, redirectUris, client.client_name);
  }

  getClient(clientId: string): OAuthClientInformationFull | undefined {
    const [payload = '', signature = ''] = clientId.split('.');
    if (!this.#store.isSigned('client', payload, signature)) return undefined;
    return describe(clientId, JSON.parse(Buffer.from(payload, 'base64url').toString()) as string[]);
  }
}

/** Every client is public: PKCE protects the exchange, so no secret is issued. */
function describe(clientId: string, redirectUris: string[], name?: string): OAuthClientInformationFull {
  return {
    client_id: clientId,
    client_name: name,
    redirect_uris: redirectUris,
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
  };
}

interface PendingCode {
  clientId: string;
  redirectUri: string;
  challenge: string;
  expiresAt: number;
}

const digest = (value: string): Buffer => createHash('sha256').update(value).digest();

/** OAuth server for exactly one user, who proves themselves with the login password. */
export class SingleUserAuth implements OAuthServerProvider {
  readonly clientsStore: OAuthRegisteredClientsStore;
  #store: AuthStore;
  #password: Buffer;
  #resource: URL;
  #access: string;
  #codes = new Map<string, PendingCode>();

  constructor(options: { store: AuthStore; loginPassword: string; resource: URL; access: string }) {
    this.#store = options.store;
    this.#password = digest(options.loginPassword);
    this.#resource = options.resource;
    this.#access = options.access;
    this.clientsStore = new SignedClients(options.store);
  }

  /** Called for both showing the form (GET) and submitting it (POST); the SDK has validated the request. */
  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    this.#assertResource(params.resource);
    const { req } = res;
    const submitted: Record<string, unknown> = (req.method === 'POST' ? req.body : req.query) ?? {};
    const attempted = req.method === 'POST' && typeof submitted.password === 'string';
    const passed = attempted && timingSafeEqual(digest(submitted.password as string), this.#password);
    const { host } = new URL(params.redirectUri);

    if (!passed) {
      if (attempted) console.error(`Sign-in failed from ${req.ip}`);
      renderLogin(res, submitted, { redirectUri: params.redirectUri, access: this.#access, failed: attempted });
      return;
    }

    console.error(`Sign-in from ${req.ip}, access given to ${host}`);
    const now = Date.now();
    for (const [code, { expiresAt }] of this.#codes) if (expiresAt <= now) this.#codes.delete(code);

    const code = randomBytes(32).toString('base64url');
    this.#codes.set(code, {
      clientId: client.client_id,
      redirectUri: params.redirectUri,
      challenge: params.codeChallenge,
      expiresAt: now + CODE_LIFETIME,
    });
    const target = new URL(params.redirectUri);
    target.searchParams.set('code', code);
    if (params.state !== undefined) target.searchParams.set('state', params.state);
    res.redirect(303, target.href);
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, code: string): Promise<string> {
    return this.#pending(client, code).challenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    code: string,
    _verifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    const pending = this.#pending(client, code);
    this.#codes.delete(code);
    if (redirectUri !== undefined && redirectUri !== pending.redirectUri) {
      throw new InvalidGrantError('redirect_uri does not match the authorization request');
    }
    this.#assertResource(resource);
    return this.#issue(client.client_id, randomBytes(16).toString('hex'));
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    _scopes?: string[],
    resource?: URL,
  ): Promise<OAuthTokens> {
    const grant = this.#store.find(refreshToken, 'refresh');
    if (!grant || grant.clientId !== client.client_id) throw new InvalidGrantError('Refresh token is not valid');
    this.#assertResource(resource);
    this.#store.expireBy(refreshToken, Date.now() + REFRESH_GRACE);
    return this.#issue(grant.clientId, grant.session);
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const grant = this.#store.find(token, 'access');
    if (!grant) throw new InvalidTokenError('Token is invalid or has expired');
    return {
      token,
      clientId: grant.clientId,
      scopes: [],
      expiresAt: Math.floor(grant.expiresAt / 1000),
      resource: this.#resource,
    };
  }

  async revokeToken(client: OAuthClientInformationFull, { token }: OAuthTokenRevocationRequest): Promise<void> {
    const grant = this.#store.find(token, 'refresh') ?? this.#store.find(token, 'access');
    if (grant?.clientId === client.client_id) this.#store.revokeSession(grant.session);
  }

  #pending(client: OAuthClientInformationFull, code: string): PendingCode {
    const pending = this.#codes.get(code);
    if (!pending || pending.expiresAt <= Date.now() || pending.clientId !== client.client_id) {
      throw new InvalidGrantError('Authorization code is not valid');
    }
    return pending;
  }

  #issue(clientId: string, session: string): OAuthTokens {
    const now = Date.now();
    const [access, refresh] = this.#store.issue([
      { kind: 'access', clientId, session, expiresAt: now + ACCESS_LIFETIME },
      { kind: 'refresh', clientId, session, expiresAt: now + REFRESH_LIFETIME },
    ]);
    return { access_token: access!, refresh_token: refresh!, token_type: 'bearer', expires_in: ACCESS_LIFETIME / 1000 };
  }

  #assertResource(resource: URL | undefined): void {
    if (resource && resource.href.replace(/\/$/, '') !== this.#resource.href) {
      throw new InvalidTargetError(`This server only issues tokens for ${this.#resource.href}`);
    }
  }
}
