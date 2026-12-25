import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ConnectionOptions } from 'node:tls';
import { z } from 'zod';

export const ACCESS_LEVELS = ['read', 'write', 'send'] as const;
export type Access = (typeof ACCESS_LEVELS)[number];

export interface Endpoint {
  host: string;
  port: number;
  /** true: TLS from the first byte ("SSL" in Bridge). false: mandatory STARTTLS. */
  implicitTls: boolean;
}

export interface Config {
  username: string;
  password: string;
  from: string;
  imap: Endpoint;
  smtp: Endpoint;
  tls: ConnectionOptions;
  access: Access;
  /** Lower-case addresses or "@domain" entries. Undefined means no restriction. */
  allowedRecipients?: string[];
  downloadDir?: string;
  /** Present when serving over HTTP rather than stdio. */
  http?: HttpConfig;
}

export interface HttpConfig {
  /** Address clients use, e.g. https://mail.example.com. TLS is terminated by a reverse proxy. */
  publicUrl: URL;
  port: number;
  loginPassword: string;
  stateFile: string;
}

/** The login guards the whole mailbox from the internet, so it has to be out of guessing range. */
const MIN_LOGIN_PASSWORD = 20;

const port = z.coerce.number().int().min(1).max(65535);
const security = z.enum(['starttls', 'ssl']).default('starttls');

const envSchema = z.object({
  PROTONMAIL_USERNAME: z.email(),
  PROTONMAIL_PASSWORD: z.string().optional(),
  PROTONMAIL_PASSWORD_FILE: z.string().optional(),
  PROTONMAIL_FROM: z.email().optional(),
  PROTONMAIL_HOST: z.string().default('127.0.0.1'),
  PROTONMAIL_IMAP_PORT: port.default(1143),
  PROTONMAIL_SMTP_PORT: port.default(1025),
  PROTONMAIL_IMAP_SECURITY: security,
  PROTONMAIL_SMTP_SECURITY: security,
  PROTONMAIL_CERT_FILE: z.string().optional(),
  PROTONMAIL_ACCESS: z.enum(ACCESS_LEVELS).default('read'),
  PROTONMAIL_ALLOWED_RECIPIENTS: z.string().optional(),
  PROTONMAIL_DOWNLOAD_DIR: z.string().optional(),
  PROTONMAIL_PUBLIC_URL: z.url({ protocol: /^https$/ }).optional(),
  PROTONMAIL_HTTP_PORT: port.default(3000),
  PROTONMAIL_LOGIN_PASSWORD: z.string().optional(),
  PROTONMAIL_LOGIN_PASSWORD_FILE: z.string().optional(),
  PROTONMAIL_STATE_FILE: z.string().default(join(homedir(), '.local', 'state', 'proton-mail-mcp', 'auth.json')),
});

function isLoopback(host: string): boolean {
  return host === 'localhost' || host === '::1' || (isIP(host) === 4 && host.startsWith('127.'));
}

function tlsOptions(host: string, certFile: string | undefined): ConnectionOptions {
  if (certFile) {
    return {
      ca: readFileSync(certFile),
      rejectUnauthorized: true,
      // Trust is pinned to Bridge's own certificate, which only ever names 127.0.0.1,
      // so a host name check adds nothing and breaks Bridge in a container.
      checkServerIdentity: () => undefined,
    };
  }
  if (!isLoopback(host)) {
    throw new Error(
      `PROTONMAIL_HOST is "${host}", which is not this machine. Export Bridge's TLS certificate and set PROTONMAIL_CERT_FILE so the connection can be verified.`,
    );
  }
  // Bridge generates a self-signed certificate; over loopback there is no network to tap.
  return { rejectUnauthorized: false };
}

function secret(value: string | undefined, file: string | undefined): string {
  return value ?? (file ? readFileSync(file, 'utf8').trim() : '');
}

function httpConfig(env: z.infer<typeof envSchema>, bridgePassword: string): HttpConfig | undefined {
  if (!env.PROTONMAIL_PUBLIC_URL) return undefined;

  const publicUrl = new URL(env.PROTONMAIL_PUBLIC_URL);
  if (publicUrl.href !== `${publicUrl.origin}/`) {
    throw new Error('PROTONMAIL_PUBLIC_URL must be only a scheme and host, such as https://mail.example.com.');
  }
  const loginPassword = secret(env.PROTONMAIL_LOGIN_PASSWORD, env.PROTONMAIL_LOGIN_PASSWORD_FILE);
  if (loginPassword.length < MIN_LOGIN_PASSWORD) {
    throw new Error(
      `Set PROTONMAIL_LOGIN_PASSWORD or PROTONMAIL_LOGIN_PASSWORD_FILE to a random password of at least ${MIN_LOGIN_PASSWORD} characters, for example from "openssl rand -base64 24".`,
    );
  }
  if (loginPassword === bridgePassword) {
    throw new Error('The login password must not be the Bridge password.');
  }
  if (env.PROTONMAIL_DOWNLOAD_DIR) {
    throw new Error('PROTONMAIL_DOWNLOAD_DIR would save files on the server, not your device. Unset it when using PROTONMAIL_PUBLIC_URL.');
  }
  return { publicUrl, port: env.PROTONMAIL_HTTP_PORT, loginPassword, stateFile: env.PROTONMAIL_STATE_FILE };
}

export function loadConfig(source: NodeJS.ProcessEnv = process.env): Config {
  // MCP clients often pass unset options through as empty strings.
  const present = Object.fromEntries(Object.entries(source).filter(([, value]) => value?.trim()));
  const parsed = envSchema.safeParse(present);
  if (!parsed.success) {
    throw new Error(`Invalid configuration:\n${z.prettifyError(parsed.error)}`);
  }
  const env = parsed.data;

  const password = secret(env.PROTONMAIL_PASSWORD, env.PROTONMAIL_PASSWORD_FILE);
  if (!password) {
    throw new Error(
      'Set PROTONMAIL_PASSWORD or PROTONMAIL_PASSWORD_FILE to the mailbox password shown in Bridge (not your Proton account password).',
    );
  }

  const allowedRecipients = env.PROTONMAIL_ALLOWED_RECIPIENTS?.split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  const invalid = allowedRecipients?.find((entry) => !/^[^@\s]*@[^@\s]+$/.test(entry));
  if (invalid) {
    throw new Error(`PROTONMAIL_ALLOWED_RECIPIENTS: "${invalid}" is neither an address nor "@domain".`);
  }

  return {
    username: env.PROTONMAIL_USERNAME,
    password,
    from: env.PROTONMAIL_FROM ?? env.PROTONMAIL_USERNAME,
    imap: {
      host: env.PROTONMAIL_HOST,
      port: env.PROTONMAIL_IMAP_PORT,
      implicitTls: env.PROTONMAIL_IMAP_SECURITY === 'ssl',
    },
    smtp: {
      host: env.PROTONMAIL_HOST,
      port: env.PROTONMAIL_SMTP_PORT,
      implicitTls: env.PROTONMAIL_SMTP_SECURITY === 'ssl',
    },
    tls: tlsOptions(env.PROTONMAIL_HOST, env.PROTONMAIL_CERT_FILE),
    access: env.PROTONMAIL_ACCESS,
    allowedRecipients,
    downloadDir: env.PROTONMAIL_DOWNLOAD_DIR,
    http: httpConfig(env, password),
  };
}

export function allows(config: Config, needed: Access): boolean {
  return ACCESS_LEVELS.indexOf(config.access) >= ACCESS_LEVELS.indexOf(needed);
}
