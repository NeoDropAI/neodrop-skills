// Local credential store (~/.neodrop/credentials.json, chmod 0600) with multi-profile
// support and full backward compatibility with legacy single-account JSON files.
//
// Multi-profile v2 schema:
//   {
//     "version": 2,
//     "activeProfile": "default",
//     "profiles": {
//       "default": {
//         "authType": "oauth" | "pat",
//         "webOrigin": "https://neodrop.ai",
//         "apiOrigin": "https://api.neodrop.ai",
//         "cdnOrigin": "https://storage.neodrop.ai",
//         // OAuth fields:
//         "accessToken": "...",
//         "refreshToken": "...",
//         "clientId": "...",
//         "resource": "https://api.neodrop.ai/api",
//         "scope": "neodrop:api offline_access",
//         // PAT fields:
//         "token": "grain_pat_...",
//         "tokenId": "tok_...",
//         // Common metadata:
//         "name": "neodrop-cli @ host",
//         "expiresAt": "2026-12-28T09:00:00.000Z",
//         "createdAt": "2026-12-28T08:00:00.000Z",
//         "updatedAt": "2026-12-28T08:00:00.000Z"
//       }
//     }
//   }

import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { UsageError } from './errors.mjs';
import {
  DEFAULT_WEB_ORIGIN,
  inferApiOrigin,
  inferCdnOrigin,
} from './origins.mjs';

const FILE_DIR = join(homedir(), '.neodrop');
const FILE_PATH = join(FILE_DIR, 'credentials.json');
const PROFILE_NAME_RE = /^[a-zA-Z0-9._-]{1,64}$/;

let cliProfileOverride = null;

export function validateProfileName(name) {
  if (
    typeof name !== 'string' ||
    !PROFILE_NAME_RE.test(name) ||
    name === '.' ||
    name === '..'
  ) {
    throw new UsageError(
      `Invalid profile name "${name}". Use 1-64 characters matching [a-zA-Z0-9._-].`,
    );
  }
  return name;
}

export function setProfileOverride(name) {
  if (name === null || name === undefined || name === '') {
    cliProfileOverride = null;
    return;
  }
  cliProfileOverride = validateProfileName(name);
}

export function getProfileOverride() {
  return cliProfileOverride;
}

export function getExplicitProfileName(explicit) {
  if (explicit) return validateProfileName(explicit);
  if (cliProfileOverride) return cliProfileOverride;
  const fromEnv = process.env.NEODROP_PROFILE?.trim();
  if (fromEnv) return validateProfileName(fromEnv);
  return null;
}

export function credentialsPath() {
  return process.env.NEODROP_CREDENTIALS_PATH || FILE_PATH;
}

function stripTrailingSlashes(value) {
  return String(value || '').replace(/\/+$/, '');
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function inferAuthType(raw) {
  if (raw.authType === 'oauth') return 'oauth';
  if (raw.authType === 'pat') return 'pat';
  if (typeof raw.refreshToken === 'string' && raw.refreshToken.length > 0)
    return 'oauth';
  if (
    typeof raw.accessToken === 'string' &&
    raw.accessToken.length > 0 &&
    !raw.tokenId
  ) {
    return 'oauth';
  }
  return 'pat';
}

export function normalizeCredentialEntry(raw, profileName = 'default') {
  if (!isPlainObject(raw)) return null;
  const webOrigin = stripTrailingSlashes(raw.webOrigin || DEFAULT_WEB_ORIGIN);
  const apiOrigin = stripTrailingSlashes(
    raw.apiOrigin || inferApiOrigin(webOrigin),
  );
  const cdnOrigin = stripTrailingSlashes(
    raw.cdnOrigin || inferCdnOrigin(webOrigin),
  );
  const authType = inferAuthType(raw);

  if (authType === 'oauth') {
    const accessToken = String(raw.accessToken || raw.token || '');
    const resource =
      typeof raw.resource === 'string' && raw.resource.trim()
        ? raw.resource.trim()
        : new URL('/api', `${apiOrigin}/`).toString();
    return {
      profile: profileName,
      authType: 'oauth',
      webOrigin,
      apiOrigin,
      cdnOrigin,
      token: accessToken,
      accessToken,
      refreshToken:
        typeof raw.refreshToken === 'string' ? raw.refreshToken : '',
      clientId: typeof raw.clientId === 'string' ? raw.clientId : '',
      resource,
      scope:
        typeof raw.scope === 'string'
          ? raw.scope
          : 'neodrop:api offline_access',
      name: typeof raw.name === 'string' ? raw.name : '',
      expiresAt: typeof raw.expiresAt === 'string' ? raw.expiresAt : '',
      createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : '',
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
    };
  }

  return {
    profile: profileName,
    authType: 'pat',
    webOrigin,
    apiOrigin,
    cdnOrigin,
    token: typeof raw.token === 'string' ? raw.token : '',
    tokenId: typeof raw.tokenId === 'string' ? raw.tokenId : '',
    name: typeof raw.name === 'string' ? raw.name : '',
    expiresAt: typeof raw.expiresAt === 'string' ? raw.expiresAt : '',
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : '',
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
  };
}

function serializeCredentialEntry(entry) {
  const normalized = normalizeCredentialEntry(
    entry,
    entry.profile || 'default',
  );
  if (normalized.authType === 'oauth') {
    return {
      authType: 'oauth',
      webOrigin: normalized.webOrigin,
      apiOrigin: normalized.apiOrigin,
      cdnOrigin: normalized.cdnOrigin,
      clientId: normalized.clientId,
      resource: normalized.resource,
      scope: normalized.scope,
      accessToken: normalized.accessToken,
      refreshToken: normalized.refreshToken,
      name: normalized.name,
      expiresAt: normalized.expiresAt,
      createdAt: normalized.createdAt,
      updatedAt: normalized.updatedAt || normalized.createdAt,
    };
  }
  return {
    authType: 'pat',
    webOrigin: normalized.webOrigin,
    apiOrigin: normalized.apiOrigin,
    cdnOrigin: normalized.cdnOrigin,
    token: normalized.token,
    tokenId: normalized.tokenId,
    name: normalized.name,
    expiresAt: normalized.expiresAt,
    createdAt: normalized.createdAt,
    ...(normalized.updatedAt ? { updatedAt: normalized.updatedAt } : {}),
  };
}

export function readCredentialsStore() {
  const path = credentialsPath();
  if (!existsSync(path)) return null;
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf-8'));
  } catch (err) {
    throw new Error(`Failed to parse ${path}: ${err.message}`);
  }
  if (!isPlainObject(parsed)) {
    throw new Error(
      `Invalid credentials store in ${path}: expected JSON object`,
    );
  }

  // Multi-profile v2 format.
  if (isPlainObject(parsed.profiles)) {
    const profiles = {};
    for (const [name, entry] of Object.entries(parsed.profiles)) {
      if (!PROFILE_NAME_RE.test(name) || !isPlainObject(entry)) continue;
      profiles[name] = normalizeCredentialEntry(entry, name);
    }
    const names = Object.keys(profiles);
    if (names.length === 0) return null;
    const activeProfile =
      typeof parsed.activeProfile === 'string' && profiles[parsed.activeProfile]
        ? parsed.activeProfile
        : names[0];
    return { version: 2, activeProfile, profiles };
  }

  // Legacy single-account JSON format -> transparently promote to "default".
  const legacy = normalizeCredentialEntry(parsed, 'default');
  return {
    version: 2,
    activeProfile: 'default',
    profiles: { default: legacy },
  };
}

// Atomic write: temp file -> chmod 0600 -> rename so the file is never world-readable.
function writeStoreAtomic(store) {
  const path = credentialsPath();
  mkdirSync(dirname(path), { recursive: true });
  const payload = {
    version: 2,
    activeProfile: store.activeProfile,
    profiles: Object.fromEntries(
      Object.entries(store.profiles).map(([name, entry]) => [
        name,
        serializeCredentialEntry({ ...entry, profile: name }),
      ]),
    ),
  };
  const tmp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, {
    encoding: 'utf-8',
    mode: 0o600,
  });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

export function readCredentials(profileName) {
  const store = readCredentialsStore();
  if (!store) return null;
  const target = getExplicitProfileName(profileName) || store.activeProfile;
  return store.profiles[target] || null;
}

export function writeCredentials(creds, options = {}) {
  const existing = readCredentialsStore();
  const targetProfile = validateProfileName(
    options.profile ||
      creds?.profile ||
      getExplicitProfileName() ||
      existing?.activeProfile ||
      'default',
  );
  const setActive = options.setActive ?? true;
  const profiles = { ...(existing?.profiles || {}) };
  profiles[targetProfile] = normalizeCredentialEntry(creds, targetProfile);
  const activeProfile =
    setActive || !existing?.activeProfile || !profiles[existing.activeProfile]
      ? targetProfile
      : existing.activeProfile;
  writeStoreAtomic({ version: 2, activeProfile, profiles });
  return profiles[targetProfile];
}

export function clearCredentials() {
  try {
    unlinkSync(credentialsPath());
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
}

export function listProfiles() {
  const store = readCredentialsStore();
  if (!store) {
    return { activeProfile: null, profiles: [] };
  }
  const profiles = Object.entries(store.profiles).map(([name, entry]) => ({
    name,
    active: name === store.activeProfile,
    authType: entry.authType,
    webOrigin: entry.webOrigin,
    apiOrigin: entry.apiOrigin,
    cdnOrigin: entry.cdnOrigin,
    clientName: entry.name || '',
    ...(entry.authType === 'oauth'
      ? {
          clientId: entry.clientId,
          scope: entry.scope,
          resource: entry.resource,
        }
      : { tokenId: entry.tokenId }),
    expiresAt: entry.expiresAt || '',
    createdAt: entry.createdAt || '',
    updatedAt: entry.updatedAt || '',
  }));
  return {
    activeProfile: store.activeProfile,
    profiles,
  };
}

export function useProfile(profileName) {
  const target = validateProfileName(profileName);
  const store = readCredentialsStore();
  if (!store || !store.profiles[target]) {
    throw new Error(
      `Profile "${target}" not found. Run \`npx neodrop-cli profiles list\` to inspect saved profiles.`,
    );
  }
  writeStoreAtomic({
    version: 2,
    activeProfile: target,
    profiles: store.profiles,
  });
  const entry = store.profiles[target];
  return {
    ok: true,
    activeProfile: target,
    profile: {
      name: target,
      authType: entry.authType,
      webOrigin: entry.webOrigin,
      apiOrigin: entry.apiOrigin,
      cdnOrigin: entry.cdnOrigin,
      expiresAt: entry.expiresAt || '',
    },
  };
}

export function removeProfile(profileName) {
  const target = validateProfileName(profileName);
  const store = readCredentialsStore();
  if (!store || !store.profiles[target]) {
    throw new Error(
      `Profile "${target}" not found. Run \`npx neodrop-cli profiles list\` to inspect saved profiles.`,
    );
  }
  const profiles = { ...store.profiles };
  delete profiles[target];
  const remaining = Object.keys(profiles);
  if (remaining.length === 0) {
    clearCredentials();
    return { ok: true, removed: target, activeProfile: null };
  }
  const activeProfile =
    store.activeProfile === target ? remaining[0] : store.activeProfile;
  writeStoreAtomic({ version: 2, activeProfile, profiles });
  return { ok: true, removed: target, activeProfile };
}

export function requireCredentials(profileName) {
  if (process.env.NEODROP_TOKEN) {
    const webOrigin = stripTrailingSlashes(
      process.env.NEODROP_SERVER || DEFAULT_WEB_ORIGIN,
    );
    const apiOrigin = stripTrailingSlashes(
      process.env.NEODROP_API || inferApiOrigin(webOrigin),
    );
    const cdnOrigin = stripTrailingSlashes(
      process.env.NEODROP_CDN || inferCdnOrigin(webOrigin),
    );
    const token = process.env.NEODROP_TOKEN;
    return {
      profile: 'env',
      authType: token.startsWith('grain_pat_') ? 'pat' : 'bearer',
      token,
      webOrigin,
      apiOrigin,
      cdnOrigin,
      isEnvToken: true,
    };
  }

  const explicit = getExplicitProfileName(profileName);
  const store = readCredentialsStore();
  if (!store) {
    throw new Error('not logged in. Run: npx neodrop-cli login');
  }
  const target = explicit || store.activeProfile;
  const creds = store.profiles[target];
  if (!creds) {
    throw new Error(
      `Profile "${target}" not found. Run \`npx neodrop-cli login --profile ${target}\` or \`npx neodrop-cli profiles list\`.`,
    );
  }

  // OAuth credentials with a refresh token can silently refresh an expired access token.
  const canRefreshOAuth =
    creds.authType === 'oauth' &&
    Boolean(creds.refreshToken) &&
    Boolean(creds.clientId);
  if (
    creds.expiresAt &&
    !(Date.parse(creds.expiresAt) > Date.now()) &&
    !canRefreshOAuth
  ) {
    throw new Error(
      'Credential expired or invalid. Run npx neodrop-cli login again.',
    );
  }
  return creds;
}
