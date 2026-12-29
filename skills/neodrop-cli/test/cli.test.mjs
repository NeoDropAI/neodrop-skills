import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const bin = fileURLToPath(new URL('../bin/neodrop.mjs', import.meta.url));
async function fixture(t, handle) {
  const dir = mkdtempSync(join(tmpdir(), 'neodrop-cli-'));
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw =
        Buffer.concat(chunks).toString() || url.searchParams.get('input');
      const body = raw && JSON.parse(raw);
      const data = await handle(
        url.pathname,
        url.pathname === '/api/chat' ? body : body?.json,
        req,
        res,
      );
      if (!res.writableEnded && !res.destroyed)
        res.end(JSON.stringify({ result: { data: { json: data } } }));
    } catch (error) {
      res.writeHead(500);
      res.end(JSON.stringify({ error: { message: error.message } }));
    }
  });
  await new Promise((resolve, reject) =>
    server.once('error', reject).listen(0, '127.0.0.1', resolve),
  );
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const path = join(dir, 'credentials.json');
  const env = {
    ...process.env,
    NEODROP_TOKEN: 'test-pat',
    NEODROP_API: origin,
    NEODROP_SERVER: origin,
    NEODROP_CREDENTIALS_PATH: path,
  };
  const run = (...args) =>
    exec(process.execPath, [bin, ...args], { env, timeout: 12000 });
  return { run, env, dir, path };
}

test('leaf and group help exit successfully, unknown subcommands exit 2', async () => {
  for (const args of [
    ['channels'],
    ['channels', 'run'],
    ['chat', 'history'],
    ['login'],
  ]) {
    const { stderr } = await exec(process.execPath, [bin, ...args, '--help']);
    assert.ok(stderr.includes(args.join(' ')));
  }
  await assert.rejects(exec(process.execPath, [bin, 'posts', 'absent']), {
    code: 2,
  });
});

for (const state of ['APPROVED', 'DENIED', 'EXPIRED', 'alreadyClaimed']) {
  test(`login --pat handles PENDING then ${state}`, async (t) => {
    let polls = 0;
    const { run, env, path } = await fixture(t, (route, input, req) => {
      if (route === '/trpc/cliToken.startSession') {
        assert.equal(req.method, 'POST');
        return {
          sessionId: 's',
          pollSecret: 'claim-secret',
          verificationUrl: 'https://example.org/approve?session=s',
          pollIntervalSeconds: 1,
        };
      }
      if (route === '/trpc/cliToken.pollSession') {
        assert.deepEqual(input, { sessionId: 's', pollSecret: 'claim-secret' });
        if (++polls === 1) return { status: 'PENDING' };
        if (state === 'alreadyClaimed')
          return { status: 'APPROVED', alreadyClaimed: true };
        return { status: state, token: 'issued', tokenId: 'id' };
      }
      assert.equal(route, '/trpc/user.getMe');
      assert.equal(req.headers.authorization, 'Bearer issued');
      return { id: 'me' };
    });
    delete env.NEODROP_TOKEN;
    if (state === 'APPROVED') {
      const { stdout, stderr } = await run('login', '--pat');
      assert.equal(JSON.parse(stdout).user.id, 'me');
      const savedStore = JSON.parse(readFileSync(path, 'utf8'));
      assert.equal(savedStore.version, 2);
      assert.equal(
        savedStore.profiles[savedStore.activeProfile].token,
        'issued',
      );
      assert.doesNotMatch(stderr + stdout, /claim-secret/);
      assert.equal(JSON.parse((await run('whoami')).stdout).tokenId, 'id');
      const profilesOut = JSON.parse((await run('profiles', 'list')).stdout);
      assert.equal(profilesOut.activeProfile, savedStore.activeProfile);
    } else {
      await assert.rejects(
        run('login', '--pat'),
        (error) => error.code === 1 && error.stderr.includes('login'),
      );
      assert.equal(existsSync(path), false);
    }
    assert.equal(polls, 2);
  });
}

test('HTTP 401 and tRPC UNAUTHORIZED both prompt for a new login', async (t) => {
  const { run } = await fixture(t, (route, input, req, res) => {
    if (route.endsWith('getMe')) {
      res.writeHead(401);
      res.end('Login required');
    } else
      res.end(
        JSON.stringify({
          error: {
            json: { message: 'expired', data: { code: 'UNAUTHORIZED' } },
          },
        }),
      );
  });
  for (const args of [['me'], ['chat', 'sessions']]) {
    await assert.rejects(
      run(...args),
      (error) => error.code === 1 && error.stderr.includes('neodrop-cli login'),
    );
  }
});

test('mutation with a lost response is sent only once', async (t) => {
  let calls = 0;
  const { run } = await fixture(t, (route, input, req, res) => {
    assert.equal(req.method, 'POST');
    calls++;
    res.destroy();
  });
  await assert.rejects(run('api', 'channel.subscribe', '--mutation'), {
    code: 1,
  });
  assert.equal(calls, 1);
});

for (const channel of [false, true]) {
  test(`chat settles a ${channel ? 'disconnected channel' : 'global'} stream and reads the final message`, async (t) => {
    let sent = false;
    let polls = 0;
    const reply = {
      id: 'a',
      role: 'assistant',
      parts: [{ type: 'reasoning' }, { type: 'text', text: 'Ready' }],
    };
    const { run } = await fixture(t, async (route, input, req, res) => {
      assert.equal(req.headers.authorization, 'Bearer test-pat');
      if (
        route ===
        (channel
          ? '/trpc/session.getOrCreateCategorySession'
          : '/trpc/session.create')
      ) {
        assert.deepEqual(
          input,
          channel
            ? { category: 'content', channelId: 'c' }
            : { category: 'discovery' },
        );
        return { id: 's' };
      }
      if (route === '/api/chat') {
        assert.equal(input.sessionId, 's');
        assert.deepEqual(input.message.parts, [
          { type: 'text', text: 'hello' },
        ]);
        assert.equal(sent, false);
        sent = true;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: {}\n\n');
        if (channel) {
          await new Promise((resolve) => setTimeout(resolve, 50));
          res.destroy();
        } else res.end('data: [DONE]\n\n');
        return;
      }
      if (route === '/trpc/session.getActiveChatTurn')
        return ++polls === 1 ? { id: 'turn', status: 'RUNNING' } : null;
      if (route === '/trpc/session.list') return { items: [{ id: 's' }] };
      assert.equal(route, '/trpc/session.getMessages');
      assert.deepEqual(input, { sessionId: 's' });
      return sent
        ? [{ id: 'old' }, { id: 'u', role: 'user' }, reply]
        : [{ id: 'old' }];
    });
    const result = await run(
      'chat',
      'hello',
      '--poll-interval',
      '0.01',
      ...(channel ? ['--channel', 'c'] : []),
    );
    assert.equal(polls, 2);
    if (channel) assert.match(result.stderr, /SSE connection dropped/);
    const json = JSON.parse(result.stdout);
    assert.deepEqual(json.reply, { text: 'Ready' });
    assert.deepEqual(
      json.newMessages.map((m) => m.id),
      ['a'],
    );
    assert.doesNotMatch(
      (await run('chat', 'history', '--session', 's')).stdout,
      /reasoning/,
    );
    assert.equal(
      JSON.parse((await run('chat', 'sessions')).stdout).items[0].id,
      's',
    );
  });
}

test('chat selects an explicit assistant category for a new session', async (t) => {
  let category;
  const { run } = await fixture(t, (route, input, req, res) => {
    assert.equal(route, '/trpc/session.create');
    category = input.category;
    res.writeHead(401);
    res.end();
  });
  await assert.rejects(run('chat', 'hello', '--category', 'creation'), {
    code: 1,
  });
  assert.equal(category, 'creation');
  await assert.rejects(
    run('chat', 'hello', '--session', 's', '--category', 'creation'),
    { code: 2 },
  );
});

test('channel run --wait follows logs and posts export writes the resulting post', async (t) => {
  let triggered = false;
  const { run, dir } = await fixture(t, (route, input) => {
    if (route === '/trpc/channel.getLogs')
      return {
        items: triggered
          ? [{ id: 'run', status: 'SUCCESS', grains: [{ id: 'p' }] }]
          : [],
      };
    if (route === '/trpc/channel.triggerRun') {
      assert.deepEqual(input, { channelId: 'c' });
      triggered = true;
      return { jobId: 'j' };
    }
    assert.equal(route, '/trpc/grain.getById');
    assert.deepEqual(input, { id: 'p' });
    return { id: 'p', title: 'An article' };
  });
  const output = JSON.parse(
    (await run('channels', 'run', 'c', '--wait', '--interval', '0.01')).stdout,
  );
  assert.equal(output.status, 'SUCCESS');
  assert.equal(
    JSON.parse((await run('channels', 'logs', 'c')).stdout).items[0].id,
    'run',
  );
  const bundle = join(dir, 'bundle');
  await run(
    'posts',
    'export',
    output.posts[0].id,
    '--out',
    bundle,
    '--no-media',
  );
  assert.match(readFileSync(join(bundle, 'content.md'), 'utf8'), /An article/);
  assert.equal(
    JSON.parse(readFileSync(join(bundle, 'manifest.json'))).postId,
    'p',
  );
});

test('publishport publish --wait and multi-profile switching work end-to-end', async (t) => {
  let pollStep = 0;
  let seenProfileFlag = null;
  const seenAuthHeaders = [];
  const { run, env, path } = await fixture(t, (route, input, req) => {
    seenAuthHeaders.push(req.headers.authorization);
    if (route === '/trpc/publishport.publishGrain') {
      assert.deepEqual(input, {
        grainId: 'post_99',
        platformId: 'twitter',
        includeCover: false,
        includeSourceLink: true,
        extraInstructions: 'Add hashtags',
      });
      return { logId: 'plog_direct_99' };
    }
    if (route === '/trpc/publishport.logs.get') {
      assert.deepEqual(input, { id: 'plog_direct_99' });
      return ++pollStep === 1
        ? { id: 'plog_direct_99', status: 'RUNNING' }
        : { id: 'plog_direct_99', status: 'SUCCESS', summary: 'Posted' };
    }
    if (route === '/trpc/channel.triggerRun') {
      seenProfileFlag = input.promptProfile;
      return { jobId: 'job_pro' };
    }
    if (route === '/trpc/user.getMe') {
      return {
        id:
          req.headers.authorization === 'Bearer tok_tipo'
            ? 'user_tipo'
            : 'user_default',
      };
    }
    throw new Error(`Unexpected route ${route}`);
  });

  // 1) publishport publish --wait
  const pubOut = JSON.parse(
    (
      await run(
        'publishport',
        'publish',
        'post_99',
        '--platform',
        'twitter',
        '--no-cover',
        '--include-source-link',
        '--instructions',
        'Add hashtags',
        '--wait',
        '--interval',
        '0.01',
      )
    ).stdout,
  );
  assert.equal(pubOut.status, 'SUCCESS');
  assert.equal(pubOut.logId, 'plog_direct_99');
  assert.equal(pollStep, 2);

  // 2) Multi-profile storage + global --profile coexisting with channels run --profile pro
  delete env.NEODROP_TOKEN;
  const apiOrigin = env.NEODROP_API;
  const { writeFileSync } = await import('node:fs');
  writeFileSync(
    path,
    JSON.stringify({
      version: 2,
      activeProfile: 'default',
      profiles: {
        default: {
          authType: 'pat',
          webOrigin: 'https://neodrop.ai',
          apiOrigin,
          cdnOrigin: 'https://storage.neodrop.ai',
          token: 'tok_default',
          tokenId: 'tid_default',
          expiresAt: '',
        },
        tipo: {
          authType: 'pat',
          webOrigin: 'https://tipo.space',
          apiOrigin,
          cdnOrigin: 'https://cdn.tipo.space',
          token: 'tok_tipo',
          tokenId: 'tid_tipo',
          expiresAt: '',
        },
      },
    }),
  );

  assert.equal(JSON.parse((await run('me')).stdout).id, 'user_default');
  assert.equal(
    JSON.parse((await run('--profile', 'tipo', 'me')).stdout).id,
    'user_tipo',
  );

  // Pre-command --profile selects account profile "tipo"; post-command --profile selects promptProfile "pro".
  const triggerOut = JSON.parse(
    (
      await run(
        '--profile',
        'tipo',
        'channels',
        'run',
        'ch_1',
        '--profile',
        'pro',
      )
    ).stdout,
  );
  assert.equal(triggerOut.jobId, 'job_pro');
  assert.equal(seenProfileFlag, 'pro');
  assert.equal(seenAuthHeaders.at(-1), 'Bearer tok_tipo');

  const useRes = JSON.parse((await run('profiles', 'use', 'tipo')).stdout);
  assert.equal(useRes.activeProfile, 'tipo');
  assert.equal(JSON.parse((await run('me')).stdout).id, 'user_tipo');

  const rmRes = JSON.parse((await run('profiles', 'remove', 'tipo')).stdout);
  assert.equal(rmRes.removed, 'tipo');
  assert.equal(rmRes.activeProfile, 'default');
});

test('global --profile coexists with publishport publish and rules save --profile / --clear-profile', async (t) => {
  const seen = [];
  const { run, env, path } = await fixture(t, (route, input, req) => {
    seen.push({ route, input, auth: req.headers.authorization });
    if (route === '/trpc/publishport.publishGrain') {
      return { logId: 'plog_prof_1' };
    }
    if (route === '/trpc/publishport.rules.list') {
      return [
        {
          id: 'rule_1',
          platformId: 'xiaohongshu',
          name: 'Visual',
          config: {
            linkedChannelIds: ['ch_1'],
            includeCover: true,
            includeSourceLink: false,
            publishMode: 'immediate',
            profile: 'b3',
          },
        },
      ];
    }
    if (route === '/trpc/publishport.rules.save') {
      return { id: input.id ?? 'rule_saved', ...input };
    }
    throw new Error(`Unexpected route ${route}`);
  });

  delete env.NEODROP_TOKEN;
  const apiOrigin = env.NEODROP_API;
  const { writeFileSync } = await import('node:fs');
  writeFileSync(
    path,
    JSON.stringify({
      version: 2,
      activeProfile: 'default',
      profiles: {
        default: {
          authType: 'pat',
          webOrigin: 'https://neodrop.ai',
          apiOrigin,
          cdnOrigin: 'https://storage.neodrop.ai',
          token: 'tok_default',
          tokenId: 'tid_default',
          expiresAt: '',
        },
        tipo: {
          authType: 'pat',
          webOrigin: 'https://tipo.space',
          apiOrigin,
          cdnOrigin: 'https://cdn.tipo.space',
          token: 'tok_tipo',
          tokenId: 'tid_tipo',
          expiresAt: '',
        },
      },
    }),
  );

  // Global --profile tipo + publishport publish --profile b3
  const direct = JSON.parse(
    (
      await run(
        '--profile',
        'tipo',
        'publishport',
        'publish',
        'post_1',
        '--platform',
        'xiaohongshu',
        '--profile',
        'b3',
      )
    ).stdout,
  );
  assert.equal(direct.logId, 'plog_prof_1');
  assert.equal(seen.at(-1).auth, 'Bearer tok_tipo');
  assert.equal(seen.at(-1).input.profile, 'b3');

  // Edit rule preserving existing profile, then clearing via --clear-profile and --profile ""
  await run(
    '--profile',
    'tipo',
    'publishport',
    'rules',
    'save',
    '--id',
    'rule_1',
    '--name',
    'Updated',
  );
  assert.equal(seen.at(-1).auth, 'Bearer tok_tipo');
  assert.equal(seen.at(-1).input.config.profile, 'b3');

  await run(
    'publishport',
    'rules',
    'save',
    '--id',
    'rule_1',
    '--clear-profile',
  );
  assert.equal(seen.at(-1).auth, 'Bearer tok_default');
  assert.equal('profile' in seen.at(-1).input.config, false);

  await run('publishport', 'rules', 'save', '--id', 'rule_1', '--profile', '');
  assert.equal('profile' in seen.at(-1).input.config, false);
});
