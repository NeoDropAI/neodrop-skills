// OAuth 2.1 Authorization Code + PKCE S256 + Dynamic Client Registration (DCR),
// cross-process refresh file lock, token rotation deduplication, and revocation.
//
// Endpoints (aligned with Neodrop Better Auth OAuth 2.1 provider):
//   - DCR:       POST <apiOrigin>/api/auth/oauth2/register  (application/json)
//   - Authorize: GET  <apiOrigin>/api/auth/oauth2/authorize (browser redirect)
//   - Token:     POST <apiOrigin>/api/auth/oauth2/token     (application/x-www-form-urlencoded)
//   - Revoke:    POST <apiOrigin>/api/auth/oauth2/revoke    (application/x-www-form-urlencoded)

import { spawn } from 'node:child_process';
import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { dirname } from 'node:path';
import {
  credentialsPath,
  readCredentials,
  writeCredentials,
} from './credentials.mjs';
import { note } from './output.mjs';

export const CLI_OAUTH_SCOPE = 'neodrop:api offline_access';
export const REFRESH_EXPIRY_SKEW_MS = 60_000;
const DEFAULT_ACCESS_TOKEN_TTL_SECONDS = 3600;
const DEFAULT_LOCK_TIMEOUT_MS = 15_000;
const DEFAULT_LOCK_STALE_MS = 30_000;
const DEFAULT_LOCK_RETRY_MS = 35;

const { version } = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
);
const OAUTH_USER_AGENT = `neodrop-cli/${version} (+https://github.com/NeoDropAI/neodrop-skills)`;

export class OAuthRefreshError extends Error {
  constructor(message, { code = '', httpStatus = 0 } = {}) {
    super(message);
    this.name = 'OAuthRefreshError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

function stripTrailingSlashes(value) {
  return String(value || '').replace(/\/+$/, '');
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function cliApiResourceUrl(apiOrigin) {
  return new URL('/api', `${stripTrailingSlashes(apiOrigin)}/`).toString();
}

export function generatePkcePair() {
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256')
    .update(codeVerifier)
    .digest('base64url');
  return { codeVerifier, codeChallenge, codeChallengeMethod: 'S256' };
}

export function generateOAuthState() {
  return randomBytes(24).toString('base64url');
}

function timingSafeEqualString(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

async function parseOAuthJson(res, label) {
  const text = await res.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      // Fall back to raw text snippet when non-JSON.
    }
  }
  if (!res.ok) {
    const errCode =
      (data && typeof data.error === 'string' && data.error) || '';
    const desc =
      (data &&
        (data.error_description ||
          data.message ||
          (typeof data.error === 'string' ? data.error : ''))) ||
      text.slice(0, 200) ||
      `HTTP ${res.status}`;
    const err = new OAuthRefreshError(
      `${label} failed (${res.status}): ${desc}`,
      {
        code: errCode,
        httpStatus: res.status,
      },
    );
    throw err;
  }
  return data;
}

export async function registerOAuthClient({
  apiOrigin,
  clientName,
  redirectUri,
  scope = CLI_OAUTH_SCOPE,
  fetchImpl = fetch,
}) {
  const url = `${stripTrailingSlashes(apiOrigin)}/api/auth/oauth2/register`;
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
      'user-agent': OAUTH_USER_AGENT,
    },
    body: JSON.stringify({
      client_name: clientName,
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope,
    }),
    signal: AbortSignal.timeout(30_000),
  });
  const data = await parseOAuthJson(res, 'OAuth client registration');
  if (!data || typeof data.client_id !== 'string' || !data.client_id.trim()) {
    throw new Error('OAuth client registration returned no client_id.');
  }
  return data;
}

export function buildAuthorizeUrl({
  apiOrigin,
  clientId,
  redirectUri,
  state,
  codeChallenge,
  scope = CLI_OAUTH_SCOPE,
  resource,
}) {
  const url = new URL(
    '/api/auth/oauth2/authorize',
    `${stripTrailingSlashes(apiOrigin)}/`,
  );
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('scope', scope);
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge', codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('resource', resource || cliApiResourceUrl(apiOrigin));
  return url.toString();
}

export async function exchangeAuthorizationCode({
  apiOrigin,
  clientId,
  code,
  redirectUri,
  codeVerifier,
  resource,
  fetchImpl = fetch,
}) {
  const url = `${stripTrailingSlashes(apiOrigin)}/api/auth/oauth2/token`;
  const params = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: clientId,
    code,
    redirect_uri: redirectUri,
    code_verifier: codeVerifier,
    resource: resource || cliApiResourceUrl(apiOrigin),
  });
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
      'user-agent': OAUTH_USER_AGENT,
    },
    body: params.toString(),
    signal: AbortSignal.timeout(30_000),
  });
  const data = await parseOAuthJson(res, 'OAuth token exchange');
  if (!data || typeof data.access_token !== 'string' || !data.access_token) {
    throw new Error('OAuth token exchange returned no access_token.');
  }
  return data;
}

export async function exchangeRefreshToken({
  apiOrigin,
  clientId,
  refreshToken,
  resource,
  fetchImpl = fetch,
}) {
  const url = `${stripTrailingSlashes(apiOrigin)}/api/auth/oauth2/token`;
  const params = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: clientId,
    refresh_token: refreshToken,
    resource: resource || cliApiResourceUrl(apiOrigin),
  });
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
      'user-agent': OAUTH_USER_AGENT,
    },
    body: params.toString(),
    signal: AbortSignal.timeout(30_000),
  });
  const data = await parseOAuthJson(res, 'OAuth token refresh');
  if (!data || typeof data.access_token !== 'string' || !data.access_token) {
    throw new OAuthRefreshError(
      'OAuth token refresh returned no access_token.',
    );
  }
  return data;
}

export async function revokeOAuthToken({
  apiOrigin,
  clientId,
  refreshToken,
  accessToken,
  fetchImpl = fetch,
}) {
  const token = refreshToken || accessToken;
  const tokenTypeHint = refreshToken ? 'refresh_token' : 'access_token';
  if (!token || !clientId) return { revoked: false };

  const url = `${stripTrailingSlashes(apiOrigin)}/api/auth/oauth2/revoke`;
  const params = new URLSearchParams({
    client_id: clientId,
    token,
    token_type_hint: tokenTypeHint,
  });
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
      'user-agent': OAUTH_USER_AGENT,
    },
    body: params.toString(),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(
      `OAuth revoke failed (HTTP ${res.status}): ${text.slice(0, 200)}`,
    );
  }
  return { revoked: true, tokenTypeHint };
}

function escapeHtml(text) {
  return String(text || '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function callbackHtml(title, detail) {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
<style>body{font-family:system-ui,-apple-system,sans-serif;max-width:480px;margin:72px auto;padding:0 20px;color:#111;line-height:1.5}h1{font-size:20px;margin-bottom:8px}p{color:#555;font-size:14px}</style>
</head>
<body><h1>${escapeHtml(title)}</h1><p>${escapeHtml(detail)}</p></body>
</html>`;
}

export async function startLoopbackCallbackServer({
  expectedState,
  timeoutMs = 10 * 60 * 1000,
  host = '127.0.0.1',
  port = 0,
}) {
  let resolveResult;
  let rejectResult;
  let settled = false;
  let timer = null;

  const resultPromise = new Promise((resolve, reject) => {
    resolveResult = resolve;
    rejectResult = reject;
  });

  const server = createServer((req, res) => {
    const parsed = new URL(req.url || '/', `http://${host}`);
    if (req.method !== 'GET' || parsed.pathname !== '/callback') {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }

    const error = parsed.searchParams.get('error');
    const errorDescription = parsed.searchParams.get('error_description') || '';
    const state = parsed.searchParams.get('state') || '';
    const code = parsed.searchParams.get('code') || '';

    if (!timingSafeEqualString(state, expectedState)) {
      res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        callbackHtml(
          'Authorization failed',
          'Invalid OAuth state parameter. Please retry login from your terminal.',
        ),
      );
      return;
    }

    if (error) {
      res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        callbackHtml(
          'Authorization denied',
          errorDescription ||
            error ||
            'You may close this tab and retry in the terminal.',
        ),
      );
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        rejectResult(
          new Error(
            `Authorization failed (${error}${errorDescription ? `: ${errorDescription}` : ''}). Run \`npx neodrop-cli login\` again.`,
          ),
        );
      }
      return;
    }

    if (!code) {
      res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        callbackHtml('Authorization failed', 'Missing authorization code.'),
      );
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        rejectResult(
          new Error('OAuth callback did not include an authorization code.'),
        );
      }
      return;
    }

    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(
      callbackHtml(
        'Authorization complete',
        'You are signed in to Neodrop CLI. You may close this window and return to your terminal.',
      ),
    );
    if (!settled) {
      settled = true;
      clearTimeout(timer);
      resolveResult({ code, state });
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  const redirectUri = `http://${host}:${actualPort}/callback`;

  const close = () =>
    new Promise((resolve) => {
      clearTimeout(timer);
      server.closeAllConnections?.();
      server.close(() => resolve());
    });

  timer = setTimeout(() => {
    if (!settled) {
      settled = true;
      rejectResult(
        new Error(
          'Timed out waiting for browser authorization. Run `npx neodrop-cli login` again (or use `--pat` in headless/SSH environments).',
        ),
      );
    }
  }, timeoutMs);
  timer.unref?.();

  return {
    redirectUri,
    port: actualPort,
    waitForCode: () => resultPromise,
    close,
  };
}

export function tryOpenBrowser(url) {
  if (
    process.env.NEODROP_NO_BROWSER === '1' ||
    process.env.NEODROP_NO_BROWSER === 'true'
  ) {
    return false;
  }
  const platform = process.platform;
  if (
    platform === 'linux' &&
    !process.env.DISPLAY &&
    !process.env.WAYLAND_DISPLAY
  ) {
    return false;
  }
  try {
    let cmd;
    let args;
    if (platform === 'darwin') {
      cmd = 'open';
      args = [url];
    } else if (platform === 'win32') {
      cmd = 'cmd';
      args = ['/c', 'start', '', url];
    } else {
      cmd = 'xdg-open';
      args = [url];
    }
    const child = spawn(cmd, args, {
      stdio: 'ignore',
      detached: true,
    });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export function refreshLockPath(profileName = 'default') {
  const safe = String(profileName || 'default').replace(
    /[^a-zA-Z0-9._-]+/g,
    '_',
  );
  return `${credentialsPath()}.${safe}.refresh.lock`;
}

function isLockStale(lockPath, staleMs, nowMs) {
  try {
    const raw = readFileSync(lockPath, 'utf-8');
    const parsed = JSON.parse(raw);
    if (
      typeof parsed?.createdAt === 'number' &&
      nowMs - parsed.createdAt > staleMs
    ) {
      return true;
    }
  } catch {
    // Fall back to mtime if the lock file is mid-write or corrupted.
  }
  try {
    const st = statSync(lockPath);
    return nowMs - st.mtimeMs > staleMs;
  } catch {
    return false;
  }
}

export async function withRefreshFileLock(
  lockPath,
  fn,
  {
    timeoutMs = DEFAULT_LOCK_TIMEOUT_MS,
    staleMs = DEFAULT_LOCK_STALE_MS,
    retryMs = DEFAULT_LOCK_RETRY_MS,
    sleep = defaultSleep,
    now = Date.now,
  } = {},
) {
  mkdirSync(dirname(lockPath), { recursive: true });
  const ownerNonce = randomUUID();
  const deadline = now() + timeoutMs;

  for (;;) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      try {
        writeSync(
          fd,
          JSON.stringify({
            pid: process.pid,
            nonce: ownerNonce,
            createdAt: now(),
          }),
        );
      } finally {
        closeSync(fd);
      }
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      if (isLockStale(lockPath, staleMs, now())) {
        try {
          unlinkSync(lockPath);
        } catch (unlinkErr) {
          if (unlinkErr?.code !== 'ENOENT') {
            // Another process may have already replaced it.
          }
        }
        continue;
      }
      if (now() >= deadline) {
        throw new OAuthRefreshError(
          `Timed out waiting for OAuth refresh lock (${lockPath}). Retry the command or run \`npx neodrop-cli login\`.`,
        );
      }
      const jitter = Math.floor(Math.random() * 15);
      await sleep(retryMs + jitter);
    }
  }

  try {
    return await fn();
  } finally {
    try {
      const content = readFileSync(lockPath, 'utf-8');
      const parsed = JSON.parse(content);
      if (parsed?.nonce === ownerNonce) {
        unlinkSync(lockPath);
      }
    } catch {
      // Lock already removed or replaced after timeout; ignore.
    }
  }
}

export function shouldProactivelyRefresh(
  creds,
  nowMs = Date.now(),
  skewMs = REFRESH_EXPIRY_SKEW_MS,
) {
  if (!creds || creds.authType !== 'oauth' || creds.isEnvToken) return false;
  if (!creds.refreshToken || !creds.clientId) return false;
  if (!creds.expiresAt) return false;
  const expiresAtMs = Date.parse(creds.expiresAt);
  if (!Number.isFinite(expiresAtMs)) return true;
  return expiresAtMs - nowMs <= skewMs;
}

function computeExpiresAt(expiresIn, nowMs) {
  const sec =
    typeof expiresIn === 'number' && Number.isFinite(expiresIn) && expiresIn > 0
      ? expiresIn
      : DEFAULT_ACCESS_TOKEN_TTL_SECONDS;
  return new Date(nowMs + sec * 1000).toISOString();
}

/**
 * Refresh an OAuth credential under a cross-process file lock.
 *
 * Critical concurrency invariant: once the lock is acquired, we ALWAYS re-read
 * local credentials from disk before calling /api/auth/oauth2/token. If another
 * process already rotated the refresh token and persisted a fresh access token,
 * we immediately reuse the on-disk token instead of replaying the old refresh
 * token (which triggers token-family revocation on the OAuth provider).
 */
export async function refreshOAuthCredentials({
  profile,
  failedAccessToken = null,
  force = false,
  skewMs = REFRESH_EXPIRY_SKEW_MS,
  fetchImpl = fetch,
  now = Date.now,
  lockOptions = {},
} = {}) {
  const lockPath = refreshLockPath(profile || 'default');
  return withRefreshFileLock(
    lockPath,
    async () => {
      const latest = readCredentials(profile);
      if (!latest) {
        throw new OAuthRefreshError(
          'OAuth credentials were removed. Run `npx neodrop-cli login` to sign in again.',
        );
      }
      if (latest.authType !== 'oauth') {
        return { credentials: latest, refreshed: false, reusedFromDisk: true };
      }

      const currentMs = now();
      const diskIsFresh = !shouldProactivelyRefresh(latest, currentMs, skewMs);
      const tokenChangedOnDisk =
        Boolean(failedAccessToken) &&
        Boolean(latest.accessToken) &&
        latest.accessToken !== failedAccessToken;

      if (tokenChangedOnDisk && diskIsFresh) {
        return { credentials: latest, refreshed: false, reusedFromDisk: true };
      }
      if (!force && diskIsFresh) {
        return { credentials: latest, refreshed: false, reusedFromDisk: true };
      }

      if (!latest.refreshToken || !latest.clientId) {
        throw new OAuthRefreshError(
          'OAuth refresh token is missing. Run `npx neodrop-cli login` to sign in again.',
        );
      }

      let tokenRes;
      try {
        tokenRes = await exchangeRefreshToken({
          apiOrigin: latest.apiOrigin,
          clientId: latest.clientId,
          refreshToken: latest.refreshToken,
          resource: latest.resource || cliApiResourceUrl(latest.apiOrigin),
          fetchImpl,
        });
      } catch (err) {
        if (err instanceof OAuthRefreshError) {
          throw new OAuthRefreshError(
            `OAuth session expired or revoked (${err.message}). Run \`npx neodrop-cli login\` to sign in again.`,
            { code: err.code, httpStatus: err.httpStatus },
          );
        }
        throw err;
      }

      const refreshedAtMs = now();
      const updated = writeCredentials(
        {
          ...latest,
          accessToken: tokenRes.access_token,
          token: tokenRes.access_token,
          refreshToken: tokenRes.refresh_token || latest.refreshToken,
          scope: tokenRes.scope || latest.scope,
          expiresAt: computeExpiresAt(tokenRes.expires_in, refreshedAtMs),
          updatedAt: new Date(refreshedAtMs).toISOString(),
        },
        { profile: latest.profile, setActive: false },
      );

      return { credentials: updated, refreshed: true, reusedFromDisk: false };
    },
    { ...lockOptions, now },
  );
}

export async function runOAuthLoginFlow({
  webOrigin,
  apiOrigin,
  cdnOrigin,
  clientName,
  profile,
  openBrowser = true,
  timeoutMs = 10 * 60 * 1000,
  fetchImpl = fetch,
  now = Date.now,
  onAuthorizeUrl = null,
}) {
  const resource = cliApiResourceUrl(apiOrigin);
  const { codeVerifier, codeChallenge } = generatePkcePair();
  const state = generateOAuthState();

  const loopback = await startLoopbackCallbackServer({
    expectedState: state,
    timeoutMs,
  });

  try {
    const registration = await registerOAuthClient({
      apiOrigin,
      clientName,
      redirectUri: loopback.redirectUri,
      scope: CLI_OAUTH_SCOPE,
      fetchImpl,
    });
    const clientId = registration.client_id;
    const authorizeUrl = buildAuthorizeUrl({
      apiOrigin,
      clientId,
      redirectUri: loopback.redirectUri,
      state,
      codeChallenge,
      scope: CLI_OAUTH_SCOPE,
      resource,
    });

    let hookPromise = null;
    if (onAuthorizeUrl) {
      hookPromise = Promise.resolve().then(() =>
        onAuthorizeUrl({
          authorizeUrl,
          redirectUri: loopback.redirectUri,
          clientId,
        }),
      );
    } else {
      const opened = openBrowser ? tryOpenBrowser(authorizeUrl) : false;
      note('');
      if (opened) {
        note(
          'Opened your browser to authorize Neodrop CLI. If it did not open, visit:',
        );
      } else {
        note('Open this URL in your browser to authorize Neodrop CLI:');
      }
      note('');
      note(authorizeUrl);
      note('');
      note(`  Client name: "${clientName}"`);
      note(`  Callback:    ${loopback.redirectUri}`);
      note(
        '  Headless / remote SSH without local loopback? Use `npx neodrop-cli login --pat`.',
      );
      note('');
    }

    const { code } = hookPromise
      ? await Promise.race([
          loopback.waitForCode(),
          hookPromise.then(
            () => loopback.waitForCode(),
            (err) => {
              throw err;
            },
          ),
        ])
      : await loopback.waitForCode();
    if (hookPromise) await hookPromise;
    const tokenRes = await exchangeAuthorizationCode({
      apiOrigin,
      clientId,
      code,
      redirectUri: loopback.redirectUri,
      codeVerifier,
      resource,
      fetchImpl,
    });

    const issuedAtMs = now();
    const isoNow = new Date(issuedAtMs).toISOString();
    const saved = writeCredentials(
      {
        authType: 'oauth',
        webOrigin,
        apiOrigin,
        cdnOrigin,
        clientId,
        resource,
        scope: tokenRes.scope || CLI_OAUTH_SCOPE,
        accessToken: tokenRes.access_token,
        token: tokenRes.access_token,
        refreshToken: tokenRes.refresh_token || '',
        name: clientName,
        expiresAt: computeExpiresAt(tokenRes.expires_in, issuedAtMs),
        createdAt: isoNow,
        updatedAt: isoNow,
      },
      { profile, setActive: true },
    );

    return saved;
  } finally {
    await loopback.close();
  }
}
