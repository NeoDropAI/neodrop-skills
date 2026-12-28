import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { trpcQuery } from '../lib/api.mjs';
import {
  buildAuthorizeUrl,
  CLI_OAUTH_SCOPE,
  cliApiResourceUrl,
  generatePkcePair,
  OAuthRefreshError,
  refreshLockPath,
  refreshOAuthCredentials,
  revokeOAuthToken,
  runOAuthLoginFlow,
} from '../lib/auth-oauth.mjs';
import {
  readCredentials,
  requireCredentials,
  writeCredentials,
} from '../lib/credentials.mjs';

const execFileAsync = promisify(execFile);
const cliBin = fileURLToPath(new URL('../bin/neodrop.mjs', import.meta.url));

function parseFormBody(raw) {
  return Object.fromEntries(new URLSearchParams(raw).entries());
}

async function startOAuthFixture(t, handlers) {
  const dir = mkdtempSync(join(tmpdir(), 'neodrop-oauth-test-'));
  const credsFile = join(dir, 'credentials.json');
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks).toString('utf8');
      await handlers({ req, res, url, raw });
    } catch (err) {
      if (!res.writableEnded) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            error: 'server_error',
            error_description: err.message,
          }),
        );
      }
    }
  });
  await new Promise((resolve, reject) =>
    server.once('error', reject).listen(0, '127.0.0.1', resolve),
  );
  const origin = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, credsFile, origin };
}

test('PKCE S256 pair and authorize URL match OAuth 2.1 contract', () => {
  const pair = generatePkcePair();
  assert.equal(pair.codeChallengeMethod, 'S256');
  const expected = createHash('sha256')
    .update(pair.codeVerifier)
    .digest('base64url');
  assert.equal(pair.codeChallenge, expected);

  const url = new URL(
    buildAuthorizeUrl({
      apiOrigin: 'https://api.neodrop.ai',
      clientId: 'cid_123',
      redirectUri: 'http://127.0.0.1:43210/callback',
      state: 'st_abc',
      codeChallenge: pair.codeChallenge,
    }),
  );
  assert.equal(url.origin, 'https://api.neodrop.ai');
  assert.equal(url.pathname, '/api/auth/oauth2/authorize');
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('client_id'), 'cid_123');
  assert.equal(
    url.searchParams.get('redirect_uri'),
    'http://127.0.0.1:43210/callback',
  );
  assert.equal(url.searchParams.get('scope'), CLI_OAUTH_SCOPE);
  assert.equal(url.searchParams.get('state'), 'st_abc');
  assert.equal(url.searchParams.get('code_challenge'), pair.codeChallenge);
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('resource'), 'https://api.neodrop.ai/api');
  assert.equal(
    cliApiResourceUrl('https://api.tipo.space/'),
    'https://api.tipo.space/api',
  );
});

test('runOAuthLoginFlow executes DCR + PKCE S256 + loopback callback + token exchange + revoke', async (t) => {
  let registeredBody = null;
  let capturedChallenge = null;
  let tokenRequest = null;
  let revokeRequest = null;

  const { credsFile, origin } = await startOAuthFixture(
    t,
    async ({ req, res, url, raw }) => {
      if (url.pathname === '/api/auth/oauth2/register') {
        assert.equal(req.method, 'POST');
        assert.match(req.headers['content-type'] || '', /application\/json/);
        registeredBody = JSON.parse(raw);
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ client_id: 'dyn_client_1' }));
        return;
      }
      if (url.pathname === '/api/auth/oauth2/token') {
        assert.equal(req.method, 'POST');
        assert.match(
          req.headers['content-type'] || '',
          /application\/x-www-form-urlencoded/,
        );
        tokenRequest = parseFormBody(raw);
        const computed = createHash('sha256')
          .update(tokenRequest.code_verifier)
          .digest('base64url');
        assert.equal(computed, capturedChallenge, 'PKCE verifier mismatch');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: 'oauth_at_1',
            refresh_token: 'neodrop_oauth_rt_1',
            token_type: 'Bearer',
            expires_in: 3600,
            scope: CLI_OAUTH_SCOPE,
          }),
        );
        return;
      }
      if (url.pathname === '/api/auth/oauth2/revoke') {
        assert.equal(req.method, 'POST');
        assert.match(
          req.headers['content-type'] || '',
          /application\/x-www-form-urlencoded/,
        );
        revokeRequest = parseFormBody(raw);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({}));
        return;
      }
      res.writeHead(404);
      res.end('not found');
    },
  );

  const prevCredsPath = process.env.NEODROP_CREDENTIALS_PATH;
  const prevToken = process.env.NEODROP_TOKEN;
  process.env.NEODROP_CREDENTIALS_PATH = credsFile;
  delete process.env.NEODROP_TOKEN;
  t.after(() => {
    if (prevCredsPath === undefined)
      delete process.env.NEODROP_CREDENTIALS_PATH;
    else process.env.NEODROP_CREDENTIALS_PATH = prevCredsPath;
    if (prevToken === undefined) delete process.env.NEODROP_TOKEN;
    else process.env.NEODROP_TOKEN = prevToken;
  });

  const saved = await runOAuthLoginFlow({
    webOrigin: 'https://tipo.space',
    apiOrigin: origin,
    cdnOrigin: 'https://cdn.tipo.space',
    clientName: 'test-agent',
    profile: 'tipo',
    openBrowser: false,
    onAuthorizeUrl: async ({ authorizeUrl }) => {
      const parsed = new URL(authorizeUrl);
      capturedChallenge = parsed.searchParams.get('code_challenge');
      assert.equal(parsed.searchParams.get('resource'), `${origin}/api`);
      assert.equal(parsed.searchParams.get('scope'), CLI_OAUTH_SCOPE);

      const callback = new URL(parsed.searchParams.get('redirect_uri'));
      // First verify wrong state is rejected (HTTP 400) without aborting the listener.
      const badState = new URL(callback.toString());
      badState.searchParams.set('code', 'auth_code_bad');
      badState.searchParams.set('state', 'wrong_state');
      const badRes = await fetch(badState);
      assert.equal(badRes.status, 400);

      // Now send valid callback.
      callback.searchParams.set('code', 'auth_code_ok');
      callback.searchParams.set('state', parsed.searchParams.get('state'));
      const okRes = await fetch(callback);
      assert.equal(okRes.status, 200);
    },
  });

  assert.deepEqual(registeredBody.grant_types, [
    'authorization_code',
    'refresh_token',
  ]);
  assert.equal(registeredBody.scope, CLI_OAUTH_SCOPE);
  assert.equal(registeredBody.token_endpoint_auth_method, 'none');
  assert.equal(tokenRequest.grant_type, 'authorization_code');
  assert.equal(tokenRequest.code, 'auth_code_ok');
  assert.equal(tokenRequest.client_id, 'dyn_client_1');
  assert.equal(tokenRequest.resource, `${origin}/api`);

  assert.equal(saved.authType, 'oauth');
  assert.equal(saved.profile, 'tipo');
  assert.equal(saved.token, 'oauth_at_1');
  assert.equal(saved.refreshToken, 'neodrop_oauth_rt_1');
  assert.equal(saved.cdnOrigin, 'https://cdn.tipo.space');
  assert.equal(statSync(credsFile).mode & 0o777, 0o600);

  const loaded = readCredentials('tipo');
  assert.equal(loaded.clientId, 'dyn_client_1');
  assert.equal(loaded.accessToken, 'oauth_at_1');

  const revokeRes = await revokeOAuthToken({
    apiOrigin: origin,
    clientId: loaded.clientId,
    refreshToken: loaded.refreshToken,
    accessToken: loaded.accessToken,
  });
  assert.equal(revokeRes.revoked, true);
  assert.equal(revokeRequest.client_id, 'dyn_client_1');
  assert.equal(revokeRequest.token, 'neodrop_oauth_rt_1');
  assert.equal(revokeRequest.token_type_hint, 'refresh_token');
});

test('proactive refresh within 60s skew and transparent retry on HTTP 401 and tRPC UNAUTHORIZED', async (t) => {
  let tokenRefreshes = 0;
  let currentAccess = 'at_initial';
  let forceUnauthorizedOnce = false;
  let apiCalls = 0;

  const { credsFile, origin } = await startOAuthFixture(
    t,
    async ({ req, res, url, raw }) => {
      if (url.pathname === '/api/auth/oauth2/token') {
        const form = parseFormBody(raw);
        assert.equal(form.grant_type, 'refresh_token');
        assert.equal(form.resource, `${origin}/api`);
        tokenRefreshes += 1;
        currentAccess = `at_refreshed_${tokenRefreshes}`;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: currentAccess,
            refresh_token: `rt_${tokenRefreshes}`,
            expires_in: 3600,
            scope: CLI_OAUTH_SCOPE,
          }),
        );
        return;
      }
      if (url.pathname === '/trpc/user.getMe') {
        apiCalls += 1;
        if (forceUnauthorizedOnce) {
          forceUnauthorizedOnce = false;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              error: {
                json: { message: 'Expired', data: { code: 'UNAUTHORIZED' } },
              },
            }),
          );
          return;
        }
        if (req.headers.authorization !== `Bearer ${currentAccess}`) {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'unauthorized' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            result: { data: { json: { id: 'u_1', tokenSeen: currentAccess } } },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    },
  );

  const prevCredsPath = process.env.NEODROP_CREDENTIALS_PATH;
  const prevToken = process.env.NEODROP_TOKEN;
  process.env.NEODROP_CREDENTIALS_PATH = credsFile;
  delete process.env.NEODROP_TOKEN;
  t.after(() => {
    if (prevCredsPath === undefined)
      delete process.env.NEODROP_CREDENTIALS_PATH;
    else process.env.NEODROP_CREDENTIALS_PATH = prevCredsPath;
    if (prevToken === undefined) delete process.env.NEODROP_TOKEN;
    else process.env.NEODROP_TOKEN = prevToken;
  });

  // 1) Expiring within 30s (<= 60s skew) -> proactive refresh BEFORE calling API
  writeCredentials(
    {
      authType: 'oauth',
      webOrigin: 'https://neodrop.ai',
      apiOrigin: origin,
      clientId: 'cid_1',
      accessToken: 'at_expiring',
      refreshToken: 'rt_0',
      scope: CLI_OAUTH_SCOPE,
      resource: `${origin}/api`,
      expiresAt: new Date(Date.now() + 30_000).toISOString(),
    },
    { profile: 'default', setActive: true },
  );

  const creds1 = requireCredentials();
  const res1 = await trpcQuery(
    { apiOrigin: origin, token: creds1.token, creds: creds1 },
    'user.getMe',
  );
  assert.equal(res1.tokenSeen, 'at_refreshed_1');
  assert.equal(tokenRefreshes, 1);
  assert.equal(apiCalls, 1);

  // 2) Server rejects current token with HTTP 401 -> reactive refresh + retry once
  currentAccess = 'at_server_rotated_out';
  const creds2 = requireCredentials();
  const res2 = await trpcQuery(
    { apiOrigin: origin, token: creds2.token, creds: creds2 },
    'user.getMe',
  );
  assert.equal(res2.tokenSeen, 'at_refreshed_2');
  assert.equal(tokenRefreshes, 2);

  // 3) Server returns HTTP 200 with tRPC UNAUTHORIZED -> reactive refresh + retry once
  forceUnauthorizedOnce = true;
  const creds3 = requireCredentials();
  const res3 = await trpcQuery(
    { apiOrigin: origin, token: creds3.token, creds: creds3 },
    'user.getMe',
  );
  assert.equal(res3.tokenSeen, 'at_refreshed_3');
  assert.equal(tokenRefreshes, 3);
});

test('cross-process file lock serializes concurrent OAuth refreshes and prevents old RT replay revocation', async (t) => {
  let activeRefreshToken = 'rt_gen_0';
  const usedRefreshTokens = new Set();
  let familyRevoked = false;
  let refreshCount = 0;
  let activeAccessToken = 'at_expired_0';

  const { credsFile, origin } = await startOAuthFixture(
    t,
    async ({ req, res, url, raw }) => {
      if (url.pathname === '/api/auth/oauth2/token') {
        const form = parseFormBody(raw);
        const presentedRt = form.refresh_token;
        // Simulate Better Auth refresh token family revocation on replay of rotated RT.
        if (
          familyRevoked ||
          usedRefreshTokens.has(presentedRt) ||
          presentedRt !== activeRefreshToken
        ) {
          familyRevoked = true;
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              error: 'invalid_grant',
              error_description:
                'Refresh token already used; token family revoked',
            }),
          );
          return;
        }
        // Small delay so concurrent processes genuinely contend on the lock file.
        await new Promise((resolve) => setTimeout(resolve, 120));
        usedRefreshTokens.add(presentedRt);
        refreshCount += 1;
        activeRefreshToken = `rt_gen_${refreshCount}`;
        activeAccessToken = `at_fresh_${refreshCount}`;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: activeAccessToken,
            refresh_token: activeRefreshToken,
            expires_in: 3600,
            scope: CLI_OAUTH_SCOPE,
          }),
        );
        return;
      }

      if (url.pathname === '/trpc/user.getMe') {
        if (req.headers.authorization !== `Bearer ${activeAccessToken}`) {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'expired' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            result: { data: { json: { id: 'u_concurrent', ok: true } } },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    },
  );

  // Seed already-expired access token on disk with valid refresh token.
  const prevCredsPath = process.env.NEODROP_CREDENTIALS_PATH;
  process.env.NEODROP_CREDENTIALS_PATH = credsFile;
  writeCredentials(
    {
      authType: 'oauth',
      webOrigin: 'https://neodrop.ai',
      apiOrigin: origin,
      clientId: 'cid_concurrent',
      accessToken: 'at_expired_0',
      refreshToken: 'rt_gen_0',
      scope: CLI_OAUTH_SCOPE,
      resource: `${origin}/api`,
      expiresAt: new Date(Date.now() - 5_000).toISOString(),
    },
    { profile: 'default', setActive: true },
  );
  if (prevCredsPath === undefined) delete process.env.NEODROP_CREDENTIALS_PATH;
  else process.env.NEODROP_CREDENTIALS_PATH = prevCredsPath;

  const childEnv = { ...process.env, NEODROP_CREDENTIALS_PATH: credsFile };
  delete childEnv.NEODROP_TOKEN;

  // Spawn 4 concurrent child CLI processes hitting `me` at the exact same time.
  const results = await Promise.all(
    Array.from({ length: 4 }, () =>
      execFileAsync(process.execPath, [cliBin, 'me'], {
        env: childEnv,
        timeout: 15_000,
      }),
    ),
  );

  for (const r of results) {
    assert.deepEqual(JSON.parse(r.stdout), { id: 'u_concurrent', ok: true });
  }
  assert.equal(familyRevoked, false, 'Token family must NOT be revoked');
  assert.equal(
    refreshCount,
    1,
    'Refresh endpoint must be called exactly once across 4 concurrent processes',
  );

  const persisted = JSON.parse(readFileSync(credsFile, 'utf8'));
  assert.equal(persisted.profiles.default.accessToken, 'at_fresh_1');
  assert.equal(persisted.profiles.default.refreshToken, 'rt_gen_1');
});

test('reclaims stale refresh lock file and surfaces clear re-login error when refresh token fails', async (t) => {
  let failRefresh = false;

  const { credsFile, origin } = await startOAuthFixture(
    t,
    async ({ res, url }) => {
      if (url.pathname === '/api/auth/oauth2/token') {
        if (failRefresh) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              error: 'invalid_grant',
              error_description: 'Refresh token revoked',
            }),
          );
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: 'at_after_stale',
            refresh_token: 'rt_after_stale',
            expires_in: 3600,
            scope: CLI_OAUTH_SCOPE,
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    },
  );

  const prevCredsPath = process.env.NEODROP_CREDENTIALS_PATH;
  const prevToken = process.env.NEODROP_TOKEN;
  process.env.NEODROP_CREDENTIALS_PATH = credsFile;
  delete process.env.NEODROP_TOKEN;
  t.after(() => {
    if (prevCredsPath === undefined)
      delete process.env.NEODROP_CREDENTIALS_PATH;
    else process.env.NEODROP_CREDENTIALS_PATH = prevCredsPath;
    if (prevToken === undefined) delete process.env.NEODROP_TOKEN;
    else process.env.NEODROP_TOKEN = prevToken;
  });

  const seeded = writeCredentials(
    {
      authType: 'oauth',
      webOrigin: 'https://neodrop.ai',
      apiOrigin: origin,
      clientId: 'cid_stale',
      accessToken: 'at_old',
      refreshToken: 'rt_old',
      scope: CLI_OAUTH_SCOPE,
      resource: `${origin}/api`,
      expiresAt: new Date(Date.now() - 10_000).toISOString(),
    },
    { profile: 'default', setActive: true },
  );

  // Create a stale lock file backdated by 60 seconds.
  const lockFile = refreshLockPath('default');
  writeFileSync(
    lockFile,
    JSON.stringify({
      pid: 999999,
      nonce: 'dead',
      createdAt: Date.now() - 60_000,
    }),
  );
  const past = new Date(Date.now() - 60_000);
  utimesSync(lockFile, past, past);

  const refreshed = await refreshOAuthCredentials({
    profile: seeded.profile,
    force: true,
  });
  assert.equal(refreshed.refreshed, true);
  assert.equal(refreshed.credentials.accessToken, 'at_after_stale');

  // Now simulate revoked RT -> clear re-login guidance.
  failRefresh = true;
  await assert.rejects(
    () => refreshOAuthCredentials({ profile: seeded.profile, force: true }),
    (err) =>
      err instanceof OAuthRefreshError &&
      /expired or revoked/i.test(err.message) &&
      /npx neodrop-cli login/i.test(err.message),
  );
});

test('logout revokes OAuth token via /api/auth/oauth2/revoke and removes profile', async (t) => {
  let revokedForm = null;
  const { credsFile, origin } = await startOAuthFixture(
    t,
    async ({ req, res, url, raw }) => {
      if (url.pathname === '/api/auth/oauth2/revoke') {
        assert.equal(req.method, 'POST');
        revokedForm = parseFormBody(raw);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
        return;
      }
      res.writeHead(404);
      res.end();
    },
  );

  const prevCredsPath = process.env.NEODROP_CREDENTIALS_PATH;
  process.env.NEODROP_CREDENTIALS_PATH = credsFile;
  writeCredentials(
    {
      authType: 'oauth',
      webOrigin: 'https://neodrop.ai',
      apiOrigin: origin,
      clientId: 'cid_logout',
      accessToken: 'at_logout',
      refreshToken: 'rt_logout',
      scope: CLI_OAUTH_SCOPE,
      resource: `${origin}/api`,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    },
    { profile: 'default', setActive: true },
  );
  if (prevCredsPath === undefined) delete process.env.NEODROP_CREDENTIALS_PATH;
  else process.env.NEODROP_CREDENTIALS_PATH = prevCredsPath;

  const env = { ...process.env, NEODROP_CREDENTIALS_PATH: credsFile };
  delete env.NEODROP_TOKEN;
  const { stdout } = await execFileAsync(process.execPath, [cliBin, 'logout'], {
    env,
  });
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.revoked, true);
  assert.equal(parsed.authType, 'oauth');
  assert.equal(revokedForm.client_id, 'cid_logout');
  assert.equal(revokedForm.token, 'rt_logout');
  assert.equal(revokedForm.token_type_hint, 'refresh_token');
});
