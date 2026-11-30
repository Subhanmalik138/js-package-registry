/**
 * Scoped auth tokens.
 *
 * Tokens look like `rl_<32 hex chars>`. Only a SHA-256 hash is ever stored;
 * the plaintext token is shown once, at creation. Verification uses a
 * timing-safe comparison so token guessing cannot be sped up by timing.
 */
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';

export const TOKEN_PREFIX = 'rl_';

function hashToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * Create a token. `scope` is "publish" (read + write) or "read".
 * Returns { token, record } — `token` is the only time the secret is visible.
 */
export function createToken(store, { scope = 'publish', label = '' } = {}) {
  if (!['publish', 'read'].includes(scope)) {
    throw new Error(`Invalid token scope: ${scope}`);
  }
  const token = TOKEN_PREFIX + randomBytes(16).toString('hex');
  const record = {
    id: randomBytes(8).toString('hex'),
    hash: hashToken(token),
    scope,
    label,
    createdAt: new Date().toISOString(),
    lastUsedAt: null,
  };
  const tokens = store.readTokens();
  tokens.push(record);
  store.writeTokens(tokens);
  return { token, record };
}

/** Verify a presented token string. Returns the record, or null. */
export function verifyToken(store, presented) {
  if (typeof presented !== 'string' || !presented.startsWith(TOKEN_PREFIX)) return null;
  const hash = hashToken(presented);
  const tokens = store.readTokens();
  const match = tokens.find((t) => {
    if (t.hash.length !== hash.length) return false;
    return timingSafeEqual(Buffer.from(t.hash), Buffer.from(hash));
  });
  if (!match) return null;
  return match;
}

/** Record a successful use (updates lastUsedAt). */
export function touchToken(store, record) {
  const tokens = store.readTokens();
  const found = tokens.find((t) => t.id === record.id);
  if (found) {
    found.lastUsedAt = new Date().toISOString();
    store.writeTokens(tokens);
  }
}

/** Revoke a token by id. Returns true when a token was removed. */
export function revokeToken(store, id) {
  const tokens = store.readTokens();
  const kept = tokens.filter((t) => t.id !== id);
  if (kept.length === tokens.length) return false;
  store.writeTokens(kept);
  return true;
}

/** Public view of tokens (hashes never leave the store). */
export function listTokens(store) {
  return store.readTokens().map(({ hash, ...rest }) => rest);
}

/** Extract a Bearer token from request headers. */
export function bearerToken(headers) {
  const auth = headers.authorization || headers.Authorization;
  if (!auth || !auth.startsWith('Bearer ')) return null;
  return auth.slice('Bearer '.length).trim();
}
