import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export type TokenKind = 'access' | 'refresh';

export interface Grant {
  kind: TokenKind;
  clientId: string;
  /** Shared by every token descended from one sign-in, so they can be revoked together. */
  session: string;
  /** Milliseconds since the epoch. */
  expiresAt: number;
}

interface State {
  salt: string;
  grants: Record<string, Grant>;
}

/**
 * Keeps sign-ins across restarts. Tokens are stored only as HMACs, under a key derived from the
 * login password, so the file cannot be used to sign in and changing the password voids it.
 */
export class AuthStore {
  #file: string;
  #state: State;
  #key: Buffer;

  constructor(file: string, loginPassword: string) {
    this.#file = file;
    this.#state = readState(file) ?? { salt: randomBytes(16).toString('hex'), grants: {} };
    this.#key = scryptSync(loginPassword, this.#state.salt, 32);
    // Also proves at startup, rather than at first sign-in, that the file is writable.
    this.#save();
  }

  sign(purpose: string, value: string): string {
    return createHmac('sha256', this.#key).update(`${purpose}\0${value}`).digest('base64url');
  }

  isSigned(purpose: string, value: string, signature: string): boolean {
    const expected = Buffer.from(this.sign(purpose, value));
    const actual = Buffer.from(signature);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  }

  issue(grants: Grant[]): string[] {
    const tokens = grants.map((grant) => {
      const token = randomBytes(32).toString('base64url');
      this.#state.grants[this.sign('token', token)] = grant;
      return token;
    });
    this.#save();
    return tokens;
  }

  find(token: string, kind: TokenKind): Grant | undefined {
    const grant = this.#state.grants[this.sign('token', token)];
    return grant?.kind === kind && grant.expiresAt > Date.now() ? grant : undefined;
  }

  expireBy(token: string, time: number): void {
    const grant = this.#state.grants[this.sign('token', token)];
    if (!grant) return;
    grant.expiresAt = Math.min(grant.expiresAt, time);
    this.#save();
  }

  revokeSession(session: string): void {
    for (const [key, grant] of Object.entries(this.#state.grants)) {
      if (grant.session === session) delete this.#state.grants[key];
    }
    this.#save();
  }

  #save(): void {
    for (const [key, grant] of Object.entries(this.#state.grants)) {
      if (grant.expiresAt <= Date.now()) delete this.#state.grants[key];
    }
    mkdirSync(dirname(this.#file), { recursive: true, mode: 0o700 });
    // Rename is atomic, so a crash cannot leave a half-written file.
    const temporary = `${this.#file}.tmp`;
    writeFileSync(temporary, JSON.stringify(this.#state), { mode: 0o600 });
    renameSync(temporary, this.#file);
  }
}

function readState(file: string): State | undefined {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as State;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new Error(`Could not read ${file}. Fix its permissions, or delete it to sign everyone out.`, { cause: error });
  }
}
