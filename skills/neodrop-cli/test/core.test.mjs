import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ApiError, trpcMutation, trpcQuery } from '../lib/api.mjs';
import { slimMessage } from '../lib/chat.mjs';
import {
  clearCredentials,
  credentialsPath,
  listProfiles,
  readCredentials,
  removeProfile,
  requireCredentials,
  setProfileOverride,
  useProfile,
  writeCredentials,
} from '../lib/credentials.mjs';
import { defaultSkillDest, installSkill } from '../lib/install-skill.mjs';
import {
  inferApiOrigin,
  inferCdnOrigin,
  inferDefaultProfile,
  inferOrigins,
} from '../lib/origins.mjs';
import { channelUrl, postUrl, userUrl } from '../lib/web-urls.mjs';

test('query retries a failed connection once and unwraps JSON null', async (t) => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (url) => {
    assert.deepEqual(JSON.parse(new URL(url).searchParams.get('input')), {
      json: { id: 'a' },
    });
    if (++calls === 1) throw new Error('connection lost');
    return Response.json({ result: { data: { json: null } } });
  });
  assert.equal(
    await trpcQuery({ apiOrigin: 'http://localhost' }, 'post.get', { id: 'a' }),
    null,
  );
  assert.equal(calls, 2);
});

test('malformed success envelopes report HTTP status and expected shape', async (t) => {
  for (const body of ['', 'null', '{}', '{"result":{"data":{}}}']) {
    const mock = t.mock.method(
      globalThis,
      'fetch',
      async () => new Response(body),
    );
    await assert.rejects(
      trpcMutation({ apiOrigin: 'http://localhost' }, 'post.save'),
      (e) =>
        e instanceof ApiError &&
        e.httpStatus === 200 &&
        e.message.includes('result.data.json'),
    );
    mock.mock.restore();
  }
});

test('isolated credentials, expiry, legacy v1 backward compatibility, and multi-profile management', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'neodrop-creds-'));
  const prevPath = process.env.NEODROP_CREDENTIALS_PATH;
  const prevToken = process.env.NEODROP_TOKEN;
  const prevProfile = process.env.NEODROP_PROFILE;
  const prevApi = process.env.NEODROP_API;
  t.after(() => {
    setProfileOverride(null);
    if (prevPath === undefined) delete process.env.NEODROP_CREDENTIALS_PATH;
    else process.env.NEODROP_CREDENTIALS_PATH = prevPath;
    if (prevToken === undefined) delete process.env.NEODROP_TOKEN;
    else process.env.NEODROP_TOKEN = prevToken;
    if (prevProfile === undefined) delete process.env.NEODROP_PROFILE;
    else process.env.NEODROP_PROFILE = prevProfile;
    if (prevApi === undefined) delete process.env.NEODROP_API;
    else process.env.NEODROP_API = prevApi;
    rmSync(dir, { recursive: true, force: true });
  });

  const path = join(dir, 'nested', 'credentials.json');
  process.env.NEODROP_CREDENTIALS_PATH = path;
  delete process.env.NEODROP_TOKEN;
  delete process.env.NEODROP_PROFILE;
  assert.equal(credentialsPath(), path);
  clearCredentials();
  assert.throws(requireCredentials, /login/);

  // 1) Legacy v1 single-account JSON file is readable as profile "default"
  writeCredentials({ token: 'saved', expiresAt: '' });
  assert.equal(requireCredentials().token, 'saved');
  assert.equal(statSync(path).mode & 0o777, 0o600);

  // Overwrite raw file with authentic v1 legacy JSON shape
  writeFileSync(
    path,
    JSON.stringify({
      webOrigin: 'https://neodrop.ai',
      apiOrigin: 'https://api.neodrop.ai',
      token: 'grain_pat_legacy_v1',
      tokenId: 'tok_legacy',
      name: 'legacy-box',
      expiresAt: '',
    }),
    { mode: 0o600 },
  );
  const legacy = requireCredentials();
  assert.equal(legacy.profile, 'default');
  assert.equal(legacy.authType, 'pat');
  assert.equal(legacy.token, 'grain_pat_legacy_v1');
  assert.equal(legacy.cdnOrigin, 'https://storage.neodrop.ai');

  // 2) Adding a second profile upgrades cleanly to v2 while preserving legacy "default"
  writeCredentials(
    {
      authType: 'oauth',
      webOrigin: 'https://tipo.space',
      apiOrigin: 'https://api.tipo.space',
      cdnOrigin: 'https://cdn.tipo.space',
      clientId: 'cid_tipo',
      accessToken: 'at_tipo_secret',
      refreshToken: 'rt_tipo_secret',
      expiresAt: '2099-01-01T00:00:00.000Z',
    },
    { profile: 'tipo', setActive: true },
  );

  const listed = listProfiles();
  assert.equal(listed.activeProfile, 'tipo');
  assert.equal(listed.profiles.length, 2);
  const serialized = JSON.stringify(listed);
  assert.ok(
    !serialized.includes('grain_pat_legacy_v1'),
    'listProfiles must never leak PAT',
  );
  assert.ok(
    !serialized.includes('at_tipo_secret'),
    'listProfiles must never leak accessToken',
  );
  assert.ok(
    !serialized.includes('rt_tipo_secret'),
    'listProfiles must never leak refreshToken',
  );

  // Precedence: --profile override > NEODROP_PROFILE > activeProfile
  assert.equal(requireCredentials().profile, 'tipo');
  process.env.NEODROP_PROFILE = 'default';
  assert.equal(requireCredentials().profile, 'default');
  setProfileOverride('tipo');
  assert.equal(requireCredentials().profile, 'tipo');
  setProfileOverride(null);
  delete process.env.NEODROP_PROFILE;

  // Switch and remove profiles
  useProfile('default');
  assert.equal(requireCredentials().profile, 'default');
  const removed = removeProfile('default');
  assert.equal(removed.removed, 'default');
  assert.equal(removed.activeProfile, 'tipo');
  assert.equal(readCredentials().profile, 'tipo');

  // Expired PAT still throws; expired OAuth with refreshToken is allowed through for refresh
  writeCredentials(
    { token: 'old', expiresAt: '2000-01-01T00:00:00Z' },
    { profile: 'pat-exp', setActive: true },
  );
  assert.throws(requireCredentials, /expired.*login/);

  writeCredentials(
    {
      authType: 'oauth',
      webOrigin: 'https://neodrop.ai',
      apiOrigin: 'https://api.neodrop.ai',
      clientId: 'cid_exp',
      accessToken: 'at_exp',
      refreshToken: 'rt_valid',
      expiresAt: '2000-01-01T00:00:00Z',
    },
    { profile: 'oauth-exp', setActive: true },
  );
  assert.equal(requireCredentials().refreshToken, 'rt_valid');

  // NEODROP_TOKEN env override takes precedence over file
  process.env.NEODROP_TOKEN = 'env';
  process.env.NEODROP_API = 'http://localhost:3001';
  assert.equal(requireCredentials().token, 'env');
  assert.equal(requireCredentials().apiOrigin, process.env.NEODROP_API);
  clearCredentials();
});

test('multi-domain origin registry (neodrop.ai, tipo.space, localhost, self-host) and canonical web routes', () => {
  assert.deepEqual(inferOrigins('https://neodrop.ai'), {
    webOrigin: 'https://neodrop.ai',
    apiOrigin: 'https://api.neodrop.ai',
    cdnOrigin: 'https://storage.neodrop.ai',
    defaultProfile: 'default',
  });
  assert.deepEqual(inferOrigins('https://www.neodrop.ai/'), {
    webOrigin: 'https://www.neodrop.ai',
    apiOrigin: 'https://api.neodrop.ai',
    cdnOrigin: 'https://storage.neodrop.ai',
    defaultProfile: 'default',
  });
  assert.deepEqual(inferOrigins('https://tipo.space'), {
    webOrigin: 'https://tipo.space',
    apiOrigin: 'https://api.tipo.space',
    cdnOrigin: 'https://cdn.tipo.space',
    defaultProfile: 'tipo',
  });
  assert.deepEqual(inferOrigins('https://www.tipo.space/discover'), {
    webOrigin: 'https://www.tipo.space',
    apiOrigin: 'https://api.tipo.space',
    cdnOrigin: 'https://cdn.tipo.space',
    defaultProfile: 'tipo',
  });

  for (const [web, api, cdn, profile] of [
    [
      'https://neodrop.ai',
      'https://api.neodrop.ai',
      'https://storage.neodrop.ai',
      'default',
    ],
    [
      'https://tipo.space',
      'https://api.tipo.space',
      'https://cdn.tipo.space',
      'tipo',
    ],
    [
      'http://localhost:4001',
      'http://localhost:3001',
      'https://storage.neodrop.ai',
      'local',
    ],
    [
      'http://127.0.0.1:4001',
      'http://127.0.0.1:3001',
      'https://storage.neodrop.ai',
      'local',
    ],
    [
      'https://self.example/',
      'https://self.example',
      'https://storage.neodrop.ai',
      'self.example',
    ],
  ]) {
    assert.equal(inferApiOrigin(web), api);
    assert.equal(inferCdnOrigin(web), cdn);
    assert.equal(inferDefaultProfile(web), profile);
  }

  for (const [make, path] of [
    [postUrl, 'post'],
    [channelUrl, 'channel'],
    [userUrl, 'user'],
  ]) {
    assert.equal(
      make('https://tipo.space/', 'x'),
      `https://tipo.space/${path}/x`,
    );
  }
});

test('install-skill copies the instructions and references', (t) => {
  const dest = mkdtempSync(join(tmpdir(), 'neodrop-skill-'));
  t.after(() => rmSync(dest, { recursive: true, force: true }));
  assert.match(defaultSkillDest(), /\.claude\/skills\/neodrop-cli$/);
  assert.equal(installSkill({ dest }).target, dest);
  for (const file of ['SKILL.md', 'references/commands.md']) {
    assert.equal(
      readFileSync(join(dest, file), 'utf8'),
      readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'),
    );
  }
});

test('slimMessage removes reasoning and nested metadata without changing the input', () => {
  const message = {
    parts: [
      { type: 'reasoning' },
      { type: 'tool', result: [{ signature: 'x', value: 3 }] },
    ],
  };
  assert.deepEqual(slimMessage(message), {
    parts: [{ type: 'tool', result: [{ value: 3 }] }],
  });
  assert.equal(message.parts.length, 2);
});

test('parseNpmPackJson handles npm <=11 array and npm 12+ object output with npm notice noise', async () => {
  const checkScriptUrl = [
    new URL('../scripts/check.mjs', import.meta.url),
    new URL('../../../.github/check.mjs', import.meta.url),
  ].find((url) => existsSync(url));
  assert.ok(checkScriptUrl, 'Unable to locate check.mjs');
  const { parseNpmPackJson } = await import(checkScriptUrl.href);

  const entry = {
    id: 'neodrop-cli@2.2.0',
    files: [{ path: 'package.json' }, { path: 'bin/neodrop.mjs' }],
  };
  const legacyPayload = [entry];
  const legacyRaw = [
    'npm notice',
    'npm notice [pack] neodrop-cli@2.2.0',
    'npm notice Tarball Contents',
    JSON.stringify(legacyPayload, null, 2),
    'npm notice',
    'npm notice New major version of npm available! 11.0.0 -> 12.0.0',
    'npm notice Run [npm install -g npm@12.0.0] to update!',
    '',
  ].join('\n');

  assert.deepEqual(parseNpmPackJson(legacyRaw, 'neodrop-cli'), entry);
  assert.deepEqual(
    parseNpmPackJson(JSON.stringify(legacyPayload), 'neodrop-cli'),
    entry,
  );

  // npm 12+ top-level object keyed by package name
  const npm12Payload = { 'neodrop-cli': entry };
  const npm12Raw = [
    'npm notice',
    'npm notice [pack] {meta} neodrop-cli@2.2.0',
    JSON.stringify(npm12Payload, null, 2),
    'npm notice Run [npm install -g npm@12.2.3] to update!',
    '',
  ].join('\n');

  assert.deepEqual(parseNpmPackJson(npm12Raw, 'neodrop-cli'), entry);
  assert.deepEqual(
    parseNpmPackJson(JSON.stringify(npm12Payload), 'neodrop-cli'),
    entry,
  );
  // Falls back to the first value containing a files array when pkgName is omitted or unmatched
  assert.deepEqual(parseNpmPackJson(npm12Raw), entry);

  // Prefers matching pkgName when multiple package entries exist
  const multiPkgPayload = {
    'other-pkg': { id: 'other-pkg@1.0.0', files: [{ path: 'index.js' }] },
    'neodrop-cli': entry,
  };
  assert.deepEqual(
    parseNpmPackJson(JSON.stringify(multiPkgPayload), 'neodrop-cli'),
    entry,
  );

  for (const invalid of [
    'npm notice no json here\n',
    '[]',
    '{}',
    JSON.stringify({ 'neodrop-cli': { id: 'neodrop-cli@2.2.0' } }),
  ]) {
    assert.throws(
      () => parseNpmPackJson(invalid, 'neodrop-cli'),
      /Unexpected npm pack output/,
    );
  }
});
