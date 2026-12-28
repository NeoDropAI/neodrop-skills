// Minimal tRPC 11 HTTP client (superjson transformer) + OAuth 2.1 transparent refresh.
//
// URL layout:
//   - query:    GET  /trpc/<proc>?input=<urlencoded {json:<input>}>
//   - mutation: POST /trpc/<proc>  body = {json:<input>}
//
// OAuth 2.1 transparent refresh:
//   - When opts.creds is an OAuth credential expiring within <=60s, acquires a cross-process
//     refresh lock, re-reads local credentials, and refreshes if needed before sending.
//   - On HTTP 401 or tRPC UNAUTHORIZED, refreshes once under the cross-process lock and
//     retries the request exactly once.
//   - Legacy { apiOrigin, token } callers without opts.creds work unchanged.

import { readFileSync } from 'node:fs';
import {
  refreshOAuthCredentials,
  shouldProactivelyRefresh,
} from './auth-oauth.mjs';

export class ApiError extends Error {
  constructor(message, code = '', httpStatus = 0) {
    super(code ? `[${code}] ${message}` : message);
    this.name = 'ApiError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

function buildUrl(apiOrigin, proc, inputValue) {
  const base = `${apiOrigin.replace(/\/+$/, '')}/trpc/${proc}`;
  if (inputValue === undefined) return base;
  const qs = new URLSearchParams({
    input: JSON.stringify({ json: inputValue }),
  });
  return `${base}?${qs.toString()}`;
}

const { version } = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
);
export const USER_AGENT = `neodrop-cli/${version} (+https://github.com/NeoDropAI/neodrop-skills)`;

function isRefreshableOAuth(opts) {
  const creds = opts?.creds;
  return Boolean(
    creds &&
      creds.authType === 'oauth' &&
      !creds.isEnvToken &&
      creds.refreshToken &&
      creds.clientId,
  );
}

async function resolveBearerToken(opts) {
  if (!isRefreshableOAuth(opts)) {
    return opts?.token ?? null;
  }
  const creds = opts.creds;
  if (shouldProactivelyRefresh(creds)) {
    const refreshFn = opts.refreshOAuth || refreshOAuthCredentials;
    const result = await refreshFn({
      profile: creds.profile,
      failedAccessToken: creds.accessToken || creds.token,
      force: false,
    });
    opts.creds = result.credentials;
    opts.token = result.credentials.token;
    return opts.token;
  }
  return creds.accessToken || creds.token || opts.token || null;
}

async function refreshAfterUnauthorized(opts, failedToken) {
  if (!isRefreshableOAuth(opts)) return null;
  const refreshFn = opts.refreshOAuth || refreshOAuthCredentials;
  const result = await refreshFn({
    profile: opts.creds.profile,
    failedAccessToken: failedToken,
    force: true,
  });
  opts.creds = result.credentials;
  opts.token = result.credentials.token;
  return opts.token;
}

async function doRequest({
  method,
  url,
  token,
  body,
  headers: extraHeaders,
  signal,
  fetchImpl = fetch,
}) {
  const headers = {
    'content-type': 'application/json',
    'user-agent': USER_AGENT,
    accept: 'application/json',
    ...(extraHeaders || {}),
  };
  if (token) headers.authorization = `Bearer ${token}`;

  // Only reads can be replayed after an ambiguous transport failure.
  const attempts = method === 'GET' ? 2 : 1;
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fetchImpl(url, {
        method,
        headers,
        body,
        signal: signal || AbortSignal.timeout(30_000),
      });
    } catch (err) {
      lastErr = err;
    }
  }
  const cause = lastErr?.cause;
  const detail =
    cause?.code || cause?.message || lastErr?.message || String(lastErr);
  throw new Error(`connection failed: ${detail}`);
}

async function handleResponse(res) {
  const text = await res.text();
  let body = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      throw new ApiError(
        `Non-JSON response (HTTP ${res.status}): ${text.slice(0, 200)}`,
        '',
        res.status,
      );
    }
  }

  if (res.status >= 400 || (body && body.error)) {
    const err = (body && body.error) || {};
    const errJson = err.json || {};
    const msg = errJson.message || err.message || `HTTP ${res.status}`;
    const code = (errJson.data && errJson.data.code) || err.code || '';
    throw new ApiError(msg, code, res.status);
  }

  if (!Object.hasOwn(body?.result?.data ?? {}, 'json')) {
    throw new ApiError(
      `Invalid tRPC response (HTTP ${res.status}): expected result.data.json`,
      '',
      res.status,
    );
  }
  return body.result.data.json;
}

function isUnauthorizedError(err) {
  return (
    err instanceof ApiError &&
    (err.httpStatus === 401 || err.code === 'UNAUTHORIZED')
  );
}

async function executeTrpc(opts, { method, url, body }) {
  const token = await resolveBearerToken(opts);
  const res = await doRequest({
    method,
    url,
    token,
    body,
    fetchImpl: opts.fetchImpl,
  });
  try {
    return await handleResponse(res);
  } catch (err) {
    if (isUnauthorizedError(err) && isRefreshableOAuth(opts)) {
      const freshToken = await refreshAfterUnauthorized(opts, token);
      if (freshToken) {
        const retryRes = await doRequest({
          method,
          url,
          token: freshToken,
          body,
          fetchImpl: opts.fetchImpl,
        });
        return handleResponse(retryRes);
      }
    }
    throw err;
  }
}

export async function trpcQuery(opts, proc, inputValue) {
  const url = buildUrl(opts.apiOrigin, proc, inputValue);
  return executeTrpc(opts, { method: 'GET', url });
}

export async function trpcMutation(opts, proc, inputValue) {
  const url = buildUrl(opts.apiOrigin, proc);
  const body = JSON.stringify({
    json: inputValue === undefined ? null : inputValue,
  });
  return executeTrpc(opts, { method: 'POST', url, body });
}

/**
 * Authenticated HTTP fetch for non-tRPC REST/SSE endpoints (e.g. /api/chat,
 * /api/chat/stream/:id, /api/assistant/cancel/:turnId) with OAuth proactive refresh
 * and single 401 transparent retry.
 */
export async function authedFetch(opts, url, init = {}) {
  const fetchImpl = opts.fetchImpl || fetch;
  const runOnce = async (token) => {
    const headers = {
      'user-agent': USER_AGENT,
      ...(init.headers || {}),
    };
    if (token) headers.authorization = `Bearer ${token}`;
    return fetchImpl(url, { ...init, headers });
  };

  const token = await resolveBearerToken(opts);
  const res = await runOnce(token);
  if (res.status === 401 && isRefreshableOAuth(opts)) {
    const freshToken = await refreshAfterUnauthorized(opts, token);
    if (freshToken) {
      return runOnce(freshToken);
    }
  }
  return res;
}
