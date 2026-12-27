// Authentication: Google ID tokens, temporary share sessions and
// long-lived owner sessions.

import { FRONTEND_URL, SHARE_TTL_SECONDS } from './publicActions.js';
import { sheetReadCache_ } from './sheetRead.js';
import { meteredFetch_ } from './urlFetchMeter.js';

// --- Authentication (same scheme as the other apps: health / asset / tweet) ---
// Script Properties:
//   GOOGLE_OAUTH_CLIENT_ID: OAuth client ID used to verify ID tokens
//   AVAILABLE_GMAILS: comma-separated emails allowed to read the data
//   GOOGLE_JWKS_JSON: cached Google signing keys (managed by the
//     local JWT verification below; do not set it by hand)
// Data requests accept either a verified Google ID token (id_token
// parameter or Authorization: Bearer header) or a temporary share token
// (share_token parameter). The share token travels in the frontend URL
// hash fragment (#share=...), so it never reaches servers or referrers.
// issue_share / revoke_share actions require an ID token.
// Authentication is always required for the private actions below:
// when the two properties above are unset, token verification fails
// and the request is rejected (fail closed).

function getScriptProperty_(key) {
  return PropertiesService.getScriptProperties().getProperty(key) || '';
}

function extractIdToken_(e) {
  const headers = (e && e.headers) || {};
  const auth = headers.Authorization || headers.authorization || '';
  const bearerMatch = String(auth).match(/^Bearer\s+(.+)$/i);
  if (bearerMatch) {
    return bearerMatch[1];
  }
  return (e && e.parameter && e.parameter.id_token) || '';
}

function getAllowedEmails_() {
  return getScriptProperty_('AVAILABLE_GMAILS')
    .split(',')
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
}

// Successful ID-token verifications are cached for a few
// minutes: the /social screen fires several authenticated
// requests per load (detail, history, the blog shapes), and
// without the cache every one of them repeats the local RS256
// verification. The cache key is the SHA-256 hash of the token (the
// token itself is never stored), the entry dies with the
// token's own expiry at the latest, and the allowed-email
// list is re-checked on a hit so removing an address takes
// effect immediately. Failed verifications are never cached.
const ID_TOKEN_VERIFY_CACHE_PREFIX = 'id_token_verify_v1_';
const ID_TOKEN_VERIFY_CACHE_MAX_SECONDS = 300;

// --- Google ID token (JWT) local verification ---
// Google recommends verifying ID tokens locally with its published
// keys instead of calling tokeninfo on every sign-in (tokeninfo is
// a debugging aid). Doing so also keeps sign-in working while the
// account-wide UrlFetch quota is exhausted: the keys come from the
// GOOGLE_JWKS_JSON script property (about 1 KB), then from the
// embedded snapshot below, and UrlFetch is spent only when a token
// arrives with an unknown kid (key rotation), in which case the
// fresh JWKS is fetched once and saved back to the property. If
// that fetch fails, verification fails closed; there is no
// tokeninfo fallback.
const GOOGLE_JWKS_URL_ = 'https://www.googleapis.com/oauth2/v3/certs';
const GOOGLE_ISSUERS_ = ['accounts.google.com', 'https://accounts.google.com'];
// Public keys only (fetched 2026-12-28 JST), so a fresh deploy can
// verify sign-ins before GOOGLE_JWKS_JSON is seeded and even while
// UrlFetch is exhausted. Rotation is handled by the fetch above.
const EMBEDDED_GOOGLE_JWKS_ = {
  keys: [
    {
      kid: '943a3a5d7d919625a454e489b75c29adab57acba',
      kty: 'RSA',
      alg: 'RS256',
      use: 'sig',
      e: 'AQAB',
      n: 'pIpnzA2ezyEERJSxiqpLBmMeIqATH-V6iuBtKIibXEyYovujrx8niqTeO6RIyXT6uDUUv0V2kJ8V_iWYFxzXY1BqK9IfcAmjg0XUDoyTVkoyLsF0gj299LH-zw5vCvy8jmamFIZKAbKcQ5hpHvSittM1vl-6vVL-i2GxyGbMA9aY6Hq15NylS1t7ELTYfQimlnvxcb7_DM0cuS5U1SfbCZMCpKhh0nrSlYds240oxpCJOV2rBahs_Ea5c7tezS1nwVC9W_E-bR9TF6BHkC_fv-E8DcWfkI_6geaJzBhINNxBfjx-w1-WUp2Jz3YYFWEfeQjxMqu-Fg6cGxwk7V16uQ',
    },
    {
      kid: '9e7b714e8bfb4ef03bac2570eb322bfb7d686ee9',
      kty: 'RSA',
      alg: 'RS256',
      use: 'sig',
      e: 'AQAB',
      n: '7O_xgke58DhpSDJRmIMm-u4fcgxyybcqhkKLHesjVvRuhcxYWFUDkb4elTCgEZGH35JXHK0BDZzA1IDuNdum6wnHFC9emCtE0j781ZPVdpK40qBB_tCk05iJrBaeL92Ep4AznwgCUI0ETQkZHnRcHDn2u-XDlABu1a9nfi3ZNL-JYZEBioielRWvIST64Q7EADp8VglvLQTTNcIYXYSoySBlI4YLipMwJYlw49Skac2IunodvJB6z8Z8VcZKvM87uC00CZMfi6ZuIN7Qjval66BIgamM4sJ6W6aUHDFfCiDOuEQtsXo5ItWg70fItLeTpss1_pJdxkM0nzfx6ccmQQ',
    },
  ],
};

function base64UrlDecode_(text) {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]*$/.test(text)) return null;
  if (text.length % 4 === 1) return null;
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const bytes = [];
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < text.length; i++) {
    buffer = (buffer << 6) | alphabet.indexOf(text[i]);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >> bits) & 0xff);
    }
  }
  return bytes;
}

function decodeJwtJson_(part) {
  const bytes = base64UrlDecode_(part);
  if (!bytes) return null;
  try {
    const escaped = bytes
      .map((byte) => '%' + ('0' + byte.toString(16)).slice(-2))
      .join('');
    const parsed = JSON.parse(decodeURIComponent(escaped));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (err) {
    return null;
  }
}

function parseJwks_(raw) {
  let parsed = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      return [];
    }
  }
  const keys = parsed && Array.isArray(parsed.keys) ? parsed.keys : [];
  return keys.filter((key) => key
    && key.kty === 'RSA'
    && (key.use === undefined || key.use === 'sig')
    && (key.alg === undefined || key.alg === 'RS256')
    && typeof key.kid === 'string' && key.kid
    && typeof key.n === 'string' && key.n
    && typeof key.e === 'string' && key.e);
}

function findJwk_(keys, kid) {
  return keys.find((key) => key.kid === kid) || null;
}

function googleSigningKey_(kid) {
  const props = PropertiesService.getScriptProperties();
  const stored = findJwk_(parseJwks_(props.getProperty('GOOGLE_JWKS_JSON')), kid);
  if (stored) return stored;
  const embedded = findJwk_(parseJwks_(EMBEDDED_GOOGLE_JWKS_), kid);
  if (embedded) return embedded;
  // Unknown kid: the keys have rotated. Fetch the current JWKS
  // once (the only UrlFetch this verification ever spends) and
  // cache it in the script property for later sign-ins.
  try {
    const res = meteredFetch_(GOOGLE_JWKS_URL_, { muteHttpExceptions: true });
    if (res.getResponseCode() !== 200) return null;
    const text = res.getContentText();
    const keys = parseJwks_(text);
    if (!keys.length) return null;
    props.setProperty('GOOGLE_JWKS_JSON', text);
    return findJwk_(keys, kid);
  } catch (err) {
    return null;
  }
}

function bytesToBigInt_(bytes) {
  let value = BigInt(0);
  for (const byte of bytes) value = value * BigInt(256) + BigInt(byte);
  return value;
}

function bigIntToBytes_(value, length) {
  const bytes = new Array(length).fill(0);
  let rest = value;
  for (let i = length - 1; i >= 0 && rest > BigInt(0); i--) {
    bytes[i] = Number(rest % BigInt(256));
    rest /= BigInt(256);
  }
  return rest === BigInt(0) ? bytes : null;
}

function modPow_(base, exponent, modulus) {
  let result = BigInt(1);
  let factor = base % modulus;
  let exp = exponent;
  while (exp > BigInt(0)) {
    if (exp % BigInt(2) === BigInt(1)) result = (result * factor) % modulus;
    exp /= BigInt(2);
    if (exp > BigInt(0)) factor = (factor * factor) % modulus;
  }
  return result;
}

// RS256 = RSASSA-PKCS1-v1_5 with SHA-256. The expected encoded
// message is built in full and compared byte for byte, so padding
// tricks have nowhere to hide.
const SHA256_DIGEST_INFO_PREFIX_ = [
  0x30, 0x31, 0x30, 0x0d, 0x06, 0x09, 0x60, 0x86, 0x48, 0x01,
  0x65, 0x03, 0x04, 0x02, 0x01, 0x05, 0x00, 0x04, 0x20,
];

function verifyRs256_(signingInput, signature, key) {
  const modulusBytes = base64UrlDecode_(key.n);
  const exponentBytes = base64UrlDecode_(key.e);
  if (!modulusBytes || !exponentBytes) return false;
  if (signature.length !== modulusBytes.length) return false;
  const modulus = bytesToBigInt_(modulusBytes);
  const exponent = bytesToBigInt_(exponentBytes);
  const signatureValue = bytesToBigInt_(signature);
  if (modulus <= BigInt(0) || exponent <= BigInt(0) || signatureValue >= modulus) {
    return false;
  }
  const encoded = bigIntToBytes_(
    modPow_(signatureValue, exponent, modulus),
    modulusBytes.length,
  );
  if (!encoded) return false;
  const digest = Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_256,
    signingInput,
    Utilities.Charset.UTF_8,
  ).map((byte) => byte & 0xff);
  const tail = SHA256_DIGEST_INFO_PREFIX_.concat(digest);
  const paddingLength = modulusBytes.length - tail.length - 3;
  if (paddingLength < 8) return false;
  const expected = [0x00, 0x01]
    .concat(new Array(paddingLength).fill(0xff))
    .concat([0x00], tail);
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= encoded[i] ^ expected[i];
  return diff === 0;
}

function verifyGoogleIdTokenOrThrow_(idToken) {
  if (!idToken) {
    throw new Error('missing id token');
  }
  const oauthClientId = getScriptProperty_('GOOGLE_OAUTH_CLIENT_ID');
  if (!oauthClientId) {
    throw new Error('missing GOOGLE_OAUTH_CLIENT_ID');
  }
  const cache = sheetReadCache_();
  let cacheKey = null;
  try {
    cacheKey = cache
      ? ID_TOKEN_VERIFY_CACHE_PREFIX + hashShareToken_(idToken)
      : null;
  } catch (err) {
    cacheKey = null;
  }
  if (cacheKey) {
    let cached = null;
    try {
      cached = JSON.parse(cache.get(cacheKey) || 'null');
    } catch (err) {
      cached = null;
    }
    if (
      cached &&
      cached.email &&
      Number.isFinite(cached.exp) &&
      cached.exp > Math.floor(Date.now() / 1000)
    ) {
      if (!getAllowedEmails_().includes(cached.email)) {
        throw new Error('forbidden email');
      }
      return { email: cached.email, sub: cached.sub };
    }
  }
  const parts = String(idToken).split('.');
  const header = parts.length === 3 ? decodeJwtJson_(parts[0]) : null;
  const payload = parts.length === 3 ? decodeJwtJson_(parts[1]) : null;
  const signature = parts.length === 3 ? base64UrlDecode_(parts[2]) : null;
  if (
    !header || !payload || !signature || !signature.length ||
    header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid
  ) {
    throw new Error('token verification failed');
  }
  const validIssuer = GOOGLE_ISSUERS_.includes(payload.iss);
  if (!validIssuer) {
    throw new Error('invalid iss');
  }
  if (payload.aud !== oauthClientId) {
    throw new Error('invalid aud');
  }
  const expSeconds = payload.exp;
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (typeof expSeconds !== 'number' || expSeconds <= nowSeconds - 60) {
    throw new Error('token expired');
  }
  if (payload.nbf !== undefined &&
      (typeof payload.nbf !== 'number' || payload.nbf > nowSeconds + 60)) {
    throw new Error('token not yet valid');
  }
  if (payload.iat !== undefined &&
      (typeof payload.iat !== 'number' || payload.iat > nowSeconds + 300)) {
    throw new Error('invalid iat');
  }
  const emailVerified = payload.email_verified === true || payload.email_verified === 'true';
  if (!emailVerified) {
    throw new Error('email not verified');
  }
  const email = String(payload.email || '').toLowerCase();
  if (!email) {
    throw new Error('missing email');
  }
  if (!getAllowedEmails_().includes(email)) {
    throw new Error('forbidden email');
  }
  const key = googleSigningKey_(header.kid);
  if (!key || !verifyRs256_(parts[0] + '.' + parts[1], signature, key)) {
    throw new Error('token verification failed');
  }
  if (cacheKey) {
    try {
      cache.put(
        cacheKey,
        JSON.stringify({ email, sub: payload.sub, exp: expSeconds }),
        Math.max(
          1,
          Math.min(
            ID_TOKEN_VERIFY_CACHE_MAX_SECONDS,
            expSeconds - Math.floor(Date.now() / 1000)
          )
        )
      );
    } catch (err) {
      // Caching a verification is an optimization only; a
      // cache failure never fails the verification itself.
    }
  }
  return { email, sub: payload.sub };
}

// --- Temporary share sessions ---
// Only the SHA-256 hash and the expiry are stored, in Script Properties.
// Issuing a new token overwrites the old one, which invalidates old links.

function hashShareToken_(token) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(token))
    .map((byte) => ((byte % 256) + 256) % 256)
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

function issueShareSession_() {
  const now = new Date();
  const expires = new Date(now.getTime() + SHARE_TTL_SECONDS * 1000);
  const token = (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, '');
  const props = PropertiesService.getScriptProperties();
  props.setProperty('SHARE_TOKEN_HASH', hashShareToken_(token));
  props.setProperty('SHARE_EXPIRES_AT', expires.toISOString());
  return {
    share_token: token,
    issued_at: now.toISOString(),
    expires_at: expires.toISOString(),
    ttl_seconds: SHARE_TTL_SECONDS,
  };
}

function revokeShareSession_() {
  const props = PropertiesService.getScriptProperties();
  props.deleteProperty('SHARE_TOKEN_HASH');
  props.deleteProperty('SHARE_EXPIRES_AT');
  return { revoked: true };
}

function validateShareToken_(token) {
  if (!token) {
    return null;
  }
  const props = PropertiesService.getScriptProperties();
  const hash = props.getProperty('SHARE_TOKEN_HASH');
  if (!hash || hashShareToken_(token) !== hash) {
    return null;
  }
  const expiresAt = props.getProperty('SHARE_EXPIRES_AT');
  if (!expiresAt || expiresAt <= new Date().toISOString()) {
    return null;
  }
  return { expires_at: expiresAt };
}

// --- Owner sessions (long-lived sign-in) ---
// Google ID tokens expire after about an hour, which used to drop the
// owner back at the sign-in gate. After a Google sign-in the frontend
// exchanges the ID token for one of these 30-day owner sessions and
// uses it for all later calls. The frontend revokes only its own
// session on logout.
//
// Storage: a JSON map in the Script Property OWNER_SESSIONS, of the
// form { "<sha256 hash of token>": "<expires_at ISO>", ... }.
// Owner sessions coexist across devices and browsers: issuing a new
// one adds an entry and does NOT overwrite or revoke the others
// (unlike share sessions, where reissuing must invalidate the old
// link -- that behaviour is unchanged and lives in separate keys).
// A Script Property map is used instead of a sheet tab because this
// app's history spreadsheet is optional (SNS_HISTORY_SHEET_ID may be
// unset, in which case SpreadsheetApp is never touched), while auth
// must work regardless; share and owner sessions have always lived
// in Script Properties here. Each entry is about 100 bytes, expired
// entries are pruned on load, and the map is capped at
// OWNER_SESSIONS_MAX newest entries, so it stays far below the
// per-property size limit. The property is created by this code on
// first issue, so no manual property setup is needed.
//
// Backward compatibility: the previous single-session keys
// OWNER_TOKEN_HASH / OWNER_EXPIRES_AT are still honoured.
// loadOwnerSessions_() merges a live legacy entry into the map in
// memory, so a token issued before this change keeps working until
// its own 30-day expiry; issueOwnerSession_() then persists the
// merged map and deletes the legacy keys (the migration).

const OWNER_SESSIONS_PROPERTY = 'OWNER_SESSIONS';
const OWNER_SESSIONS_MAX = 10;

function loadOwnerSessions_(props) {
  const nowIso = new Date().toISOString();
  const sessions = {};
  try {
    const parsed = JSON.parse(props.getProperty(OWNER_SESSIONS_PROPERTY) || '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const hash of Object.keys(parsed)) {
        const expiresAt = parsed[hash];
        if (typeof expiresAt === 'string' && expiresAt > nowIso) {
          sessions[hash] = expiresAt;
        }
      }
    }
  } catch (err) {
    // A corrupt map must not lock the owner out: start from an
    // empty map; a live legacy entry below is still merged in.
  }
  const legacyHash = props.getProperty('OWNER_TOKEN_HASH');
  const legacyExpiresAt = props.getProperty('OWNER_EXPIRES_AT');
  if (
    legacyHash &&
    legacyExpiresAt &&
    legacyExpiresAt > nowIso &&
    !(legacyHash in sessions)
  ) {
    sessions[legacyHash] = legacyExpiresAt;
  }
  return sessions;
}

function saveOwnerSessions_(props, sessions) {
  let entries = Object.entries(sessions);
  if (entries.length > OWNER_SESSIONS_MAX) {
    entries.sort((a, b) => (a[1] < b[1] ? 1 : a[1] > b[1] ? -1 : 0));
    entries = entries.slice(0, OWNER_SESSIONS_MAX);
  }
  if (!entries.length) {
    props.deleteProperty(OWNER_SESSIONS_PROPERTY);
    return {};
  }
  const trimmed = {};
  for (const [hash, expiresAt] of entries) {
    trimmed[hash] = expiresAt;
  }
  props.setProperty(OWNER_SESSIONS_PROPERTY, JSON.stringify(trimmed));
  return trimmed;
}

function issueOwnerSession_() {
  const now = new Date();
  const expires = new Date(now.getTime() + SHARE_TTL_SECONDS * 1000);
  const token = (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, '');
  const props = PropertiesService.getScriptProperties();
  const sessions = loadOwnerSessions_(props);
  sessions[hashShareToken_(token)] = expires.toISOString();
  saveOwnerSessions_(props, sessions);
  // The merged map now carries any legacy session, so the old
  // single-session keys are removed (the migration step).
  props.deleteProperty('OWNER_TOKEN_HASH');
  props.deleteProperty('OWNER_EXPIRES_AT');
  return {
    session_token: token,
    issued_at: now.toISOString(),
    expires_at: expires.toISOString(),
    ttl_seconds: SHARE_TTL_SECONDS,
  };
}

function revokeOwnerSession_(token) {
  const props = PropertiesService.getScriptProperties();
  if (token) {
    const hash = hashShareToken_(token);
    const sessions = loadOwnerSessions_(props);
    if (hash in sessions) {
      delete sessions[hash];
      saveOwnerSessions_(props, sessions);
    }
    if (props.getProperty('OWNER_TOKEN_HASH') === hash) {
      props.deleteProperty('OWNER_TOKEN_HASH');
      props.deleteProperty('OWNER_EXPIRES_AT');
    }
  }
  // Without a token the session to revoke cannot be identified, so
  // no other session is touched (mirrors health-gas).
  return { revoked: true };
}

function validateOwnerToken_(token) {
  if (!token) {
    return null;
  }
  const props = PropertiesService.getScriptProperties();
  const sessions = loadOwnerSessions_(props);
  const expiresAt = sessions[hashShareToken_(token)];
  if (!expiresAt) {
    return null;
  }
  return { expires_at: expiresAt };
}

// Owner proof for owner-only actions: a valid Google ID token, or a
// live owner session token (the post-sign-in steady state).
function requireOwnerAuth_(e) {
  const sessionToken = (e && e.parameter && e.parameter.session_token) || '';
  if (sessionToken && validateOwnerToken_(sessionToken)) {
    return;
  }
  verifyGoogleIdTokenOrThrow_(extractIdToken_(e));
}

// Editor helper: issue a token and log the frontend share URL.
// Useful for bootstrapping before the frontend is deployed.
function issueShareToken() {
  const session = issueShareSession_();
  const url = FRONTEND_URL + '#share=' + session.share_token;
  console.log('Share URL (expires ' + session.expires_at + '): ' + url);
  return url;
}

export { OWNER_SESSIONS_MAX, OWNER_SESSIONS_PROPERTY, extractIdToken_, getAllowedEmails_, getScriptProperty_, hashShareToken_, issueOwnerSession_, issueShareSession_, issueShareToken, loadOwnerSessions_, requireOwnerAuth_, revokeOwnerSession_, revokeShareSession_, saveOwnerSessions_, validateOwnerToken_, validateShareToken_, verifyGoogleIdTokenOrThrow_ };
