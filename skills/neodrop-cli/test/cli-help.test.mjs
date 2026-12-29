import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI_BIN = join(HERE, '..', 'bin', 'neodrop.mjs');

function runCli(args, env = {}) {
  return spawnSync(process.execPath, [CLI_BIN, ...args], {
    encoding: 'utf-8',
    env: { ...process.env, ...env },
  });
}

function runCliAsync(args, env = {}) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [CLI_BIN, ...args],
      { encoding: 'utf-8', env: { ...process.env, ...env } },
      (err, stdout, stderr) => {
        resolve({
          status: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
          stdout,
          stderr,
        });
      },
    );
  });
}

describe('CLI English help & usage validation', () => {
  it('prints English top-level and subcommand help with exit code 0 and no CJK characters', () => {
    const cases = [
      {
        args: ['--help'],
        patterns: [
          /channels update <channelId>/,
          /channels pause <channelId>/,
          /channels resume <channelId>/,
          /publishport status \[--refresh\]/,
          /publishport publish <postId>/,
          /publishport rules save/,
          /publishport rules test <ruleId>/,
          /publishport logs list/,
          /publishport logs get <logId>/,
          /autopublish targets list/,
          /autopublish rules create/,
          /autopublish calendar/,
          /connectors list/,
          /profiles list/,
          /chat cancel <turnId>/,
        ],
      },
      {
        args: ['profiles', '--help'],
        patterns: [/list/, /use <name>/, /remove <name>/],
      },
      {
        args: ['channels', '--help'],
        patterns: [
          /pause <channelId>/,
          /resume <channelId>/,
          /update <channelId>/,
        ],
      },
      {
        args: ['channels', 'update', '--help'],
        patterns: [/--prompt-profile/, /--schedule/, /--public-requirement/],
      },
      {
        args: ['publishport', '--help'],
        patterns: [
          /status \[--refresh\]/,
          /publish <postId>.*--profile <browserProfile>/,
          /rules <list\|save/,
          /logs <list\|get>/,
        ],
      },
      {
        args: ['publishport', 'rules', '--help'],
        patterns: [/enable <ruleId>/, /disable <ruleId>/, /test <ruleId>/],
      },
      {
        args: ['publishport', 'rules', 'save', '--help'],
        patterns: [
          /--platform <platformId>/,
          /--start-from/,
          /--cadence/,
          /--schedule-time/,
          /--profile <name>/,
          /--clear-profile/,
        ],
      },
      {
        args: ['publishport', 'logs', '--help'],
        patterns: [/list \[--rule <ruleId>\]/, /get <logId>/],
      },
      {
        args: ['autopublish', '--help'],
        patterns: [
          /targets <list\|platforms/,
          /rules <list\|create/,
          /calendar/,
        ],
      },
      {
        args: ['autopublish', 'targets', '--help'],
        patterns: [/start-oauth/, /connect-manual/, /test-dispatch/],
      },
      {
        args: ['autopublish', 'rules', '--help'],
        patterns: [/create/, /update <ruleId>/, /test <ruleId>/],
      },
      {
        args: ['connectors', '--help'],
        patterns: [
          /list/,
          /catalog/,
          /enable <connectorId>/,
          /disable <connectorId>/,
          /set-enabled/,
        ],
      },
      {
        args: ['chat', 'cancel', '--help'],
        patterns: [/Usage: neodrop chat cancel <turnId>/],
      },
    ];

    for (const tc of cases) {
      const res = runCli(tc.args);
      assert.equal(
        res.status,
        0,
        `Expected exit 0 for ${tc.args.join(' ')}, got ${res.status}`,
      );
      assert.equal(
        res.stdout,
        '',
        `Expected empty stdout for ${tc.args.join(' ')}`,
      );
      assert.doesNotMatch(
        res.stderr,
        /[\u4e00-\u9fff]/,
        `Help output for ${tc.args.join(' ')} must be English only`,
      );
      for (const re of tc.patterns) {
        assert.match(res.stderr, re);
      }
    }
  });

  it('exits with code 2 and English errors on missing args or unsupported prompt flag', () => {
    const cases = [
      {
        args: ['channels', 'pause'],
        pattern: /Usage: neodrop channels pause <channelId>/,
      },
      {
        args: ['channels', 'resume'],
        pattern: /Usage: neodrop channels resume <channelId>/,
      },
      {
        args: ['channels', 'update'],
        pattern: /Usage: neodrop channels update <channelId>/,
      },
      {
        args: ['publishport', 'rules', 'toggle', 'r_1'],
        pattern: /Specify exactly one of --enabled or --disabled/,
      },
      {
        args: ['publishport', 'rules', 'test'],
        pattern: /Usage: neodrop publishport rules test <ruleId>/,
      },
      {
        args: ['publishport', 'logs', 'get'],
        pattern: /Usage: neodrop publishport logs get <logId>/,
      },
    ];

    for (const tc of cases) {
      const res = runCli(tc.args);
      assert.equal(res.status, 2, `Expected exit 2 for ${tc.args.join(' ')}`);
      assert.match(res.stderr, tc.pattern);
      assert.doesNotMatch(res.stderr, /[\u4e00-\u9fff]/);
    }
  });
});

describe('CLI end-to-end against local mock tRPC server', () => {
  let server;
  let apiOrigin;
  let tmpHome;
  const requests = [];

  before(async () => {
    tmpHome = mkdtempSync(join(tmpdir(), 'neodrop-cli-e2e-'));
    server = createServer(async (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      const proc = url.pathname.replace(/^\/trpc\//, '');
      let input;
      if (req.method === 'GET') {
        const raw = url.searchParams.get('input');
        input = raw ? JSON.parse(raw).json : undefined;
      } else {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = Buffer.concat(chunks).toString('utf-8');
        input = body ? JSON.parse(body).json : undefined;
      }
      requests.push({
        method: req.method,
        proc,
        input,
        auth: req.headers.authorization,
      });

      const respond = (json) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ result: { data: { json } } }));
      };

      switch (proc) {
        case 'channel.setPaused':
          return respond({ success: true, paused: input.paused });
        case 'channel.requirement.get':
          return respond({
            headSha: 'sha_1',
            version: 1,
            requirement: {
              public: { whitelist: [], blacklist: [], whitelistOnly: false },
            },
          });
        case 'channel.requirement.updateSchedule':
          return respond({ headSha: 'sha_2', version: 2 });
        case 'publishport.status':
          return respond({
            configured: true,
            connection: {
              id: 'conn_1',
              status: 'ACTIVE',
              online: true,
              platformStatuses: {},
            },
          });
        case 'publishport.rules.list':
          return respond([
            {
              id: 'rule_1',
              platformId: 'twitter',
              name: 'X Auto',
              enabled: true,
              config: { linkedChannelIds: ['ch_1'], publishMode: 'immediate' },
            },
          ]);
        case 'publishport.rules.toggle':
          return respond({ ok: true });
        case 'publishport.rules.run':
          return respond({ logId: 'log_run_1' });
        case 'publishport.logs.get':
          return respond({
            id: input.id,
            status: 'SUCCESS',
            summary: 'Published OK',
          });
        default:
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              error: { json: { message: `Unknown proc ${proc}` } },
            }),
          );
      }
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    apiOrigin = `http://127.0.0.1:${addr.port}`;

    const credDir = join(tmpHome, '.neodrop');
    mkdirSync(credDir, { recursive: true });
    writeFileSync(
      join(credDir, 'credentials.json'),
      JSON.stringify({
        webOrigin: 'https://neodrop.ai',
        apiOrigin,
        token: 'grain_pat_testtoken',
        tokenId: 'tok_test',
        name: 'test-cli',
        expiresAt: '2099-01-01T00:00:00.000Z',
        createdAt: '2026-01-01T00:00:00.000Z',
      }),
    );
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    rmSync(tmpHome, { recursive: true, force: true });
  });

  it('executes channels pause/resume/update and publishport commands end-to-end', async () => {
    const pauseRes = await runCliAsync(['channels', 'pause', 'ch_1'], {
      HOME: tmpHome,
    });
    assert.equal(pauseRes.status, 0, pauseRes.stderr);
    assert.deepEqual(JSON.parse(pauseRes.stdout), {
      success: true,
      paused: true,
    });

    const resumeRes = await runCliAsync(['channels', 'resume', 'ch_1'], {
      HOME: tmpHome,
    });
    assert.equal(resumeRes.status, 0, resumeRes.stderr);
    assert.deepEqual(JSON.parse(resumeRes.stdout), {
      success: true,
      paused: false,
    });

    const updateRes = await runCliAsync(
      [
        'channels',
        'update',
        'ch_1',
        '--schedule',
        '{"kind":"times","days":{"kind":"everyDay"},"times":["09:00"],"timezone":"UTC"}',
      ],
      { HOME: tmpHome },
    );
    assert.equal(updateRes.status, 0, updateRes.stderr);
    const updateJson = JSON.parse(updateRes.stdout);
    assert.equal(updateJson.ok, true);
    assert.deepEqual(updateJson.updated, ['schedule']);
    assert.equal(updateJson.headSha, 'sha_2');

    const promptErr = await runCliAsync(
      ['channels', 'update', 'ch_1', '--prompt', 'Focus on robotics'],
      { HOME: tmpHome },
    );
    assert.equal(promptErr.status, 2);
    assert.match(
      promptErr.stderr,
      /Direct free-text channel prompt updates are not supported/i,
    );

    const statusRes = await runCliAsync(['publishport', 'status'], {
      HOME: tmpHome,
    });
    assert.equal(statusRes.status, 0, statusRes.stderr);
    assert.equal(JSON.parse(statusRes.stdout).connection.status, 'ACTIVE');

    const testRes = await runCliAsync(
      [
        'publishport',
        'rules',
        'test',
        'rule_1',
        '--wait',
        '--interval',
        '0.01',
        '--timeout',
        '5',
      ],
      { HOME: tmpHome },
    );
    assert.equal(testRes.status, 0, testRes.stderr);
    const testJson = JSON.parse(testRes.stdout);
    assert.equal(testJson.status, 'SUCCESS');
    assert.equal(testJson.logId, 'log_run_1');

    const toggleRes = await runCliAsync(
      ['publishport', 'rules', 'disable', 'rule_1'],
      {
        HOME: tmpHome,
      },
    );
    assert.equal(toggleRes.status, 0, toggleRes.stderr);
    assert.deepEqual(JSON.parse(toggleRes.stdout), { ok: true });

    assert.ok(requests.every((r) => r.auth === 'Bearer grain_pat_testtoken'));
  });
});
