// CSRF tokens for gateway-verified human browser writes.
//
// A token is `<expiry>.<mac>`: the expiry in Unix seconds and
// base64url(HMAC-SHA256(key, "agora-csrf/v2", origin, subject, expiry)). It is
// bound to the request's origin and the verified user, not to a login session,
// because gateways do not expose one. The key is 32 random bytes generated when
// the app starts and is never logged or persisted, so every token dies on
// restart; the UI fetches a fresh token before each write. A token for another
// origin or user fails verification.

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const CSRF_HEADER = 'x-csrf-token';
export const CSRF_TTL_MS = 60 * 60 * 1000;
const TOKEN = /^([1-9][0-9]{0,11})\.([A-Za-z0-9_-]{43})$/;
const DOMAIN = 'agora-csrf/v2';

/** What a token is bound to: the request's origin and the verified user. */
export interface CsrfBinding {
  origin: string;
  subject: string;
}

export class CsrfTokens {
  readonly #key = randomBytes(32);
  readonly #now: () => number;

  constructor(now: () => number) {
    this.#now = now;
  }

  #mac(binding: CsrfBinding, expiry: number): Buffer {
    const input = JSON.stringify([DOMAIN, binding.origin, binding.subject, expiry]);
    return createHmac('sha256', this.#key).update(input, 'utf8').digest();
  }

  issue(binding: CsrfBinding): { token: string; expiresAt: number } {
    const expiry = Math.floor((this.#now() + CSRF_TTL_MS) / 1000);
    return { token: `${expiry}.${this.#mac(binding, expiry).toString('base64url')}`, expiresAt: expiry * 1000 };
  }

  /** True only for an unexpired token issued by this process for exactly this binding. */
  verify(token: string | undefined, binding: CsrfBinding): boolean {
    const match = token === undefined ? null : TOKEN.exec(token);
    if (!match) return false;
    const expiry = Number(match[1]);
    const now = this.#now();
    if (expiry * 1000 <= now || expiry * 1000 > now + CSRF_TTL_MS + 1000) return false;
    const presented = Buffer.from(match[2]!, 'base64url');
    if (presented.toString('base64url') !== match[2]) return false;
    const expected = this.#mac(binding, expiry);
    return presented.length === expected.length && timingSafeEqual(presented, expected);
  }
}
