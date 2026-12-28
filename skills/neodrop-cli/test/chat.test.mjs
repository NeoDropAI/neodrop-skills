import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { cancelChatTurn, sendAndAwaitReply } from '../lib/chat.mjs';

const execFileAsync = promisify(execFile);
const cliBin = fileURLToPath(new URL('../bin/neodrop.mjs', import.meta.url));

async function startChatServer(t, handler) {
  const dir = mkdtempSync(join(tmpdir(), 'neodrop-chat-test-'));
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks).toString('utf8');
      await handler({ req, res, url, raw });
    } catch (err) {
      if (!res.writableEnded && !res.destroyed) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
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
  return { dir, origin };
}

test('chat SSE resumes via GET /api/chat/stream/:streamId?offset=<bytes> when stream drops', async (t) => {
  const firstChunk = 'data: {"type":"text-delta","text":"Hel"}\n\n';
  const expectedOffset = Buffer.byteLength(firstChunk, 'utf8');
  const resumeRequests = [];
  let sent = false;

  const { origin } = await startChatServer(t, async ({ req, res, url }) => {
    if (url.pathname === '/trpc/session.getMessages') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          result: {
            data: {
              json: sent
                ? [
                    {
                      id: 'm0',
                      role: 'assistant',
                      parts: [{ type: 'text', text: 'Hi' }],
                    },
                    {
                      id: 'm1',
                      role: 'user',
                      parts: [{ type: 'text', text: 'ping' }],
                    },
                    {
                      id: 'm2',
                      role: 'assistant',
                      parts: [{ type: 'text', text: 'Hello resumed' }],
                    },
                  ]
                : [
                    {
                      id: 'm0',
                      role: 'assistant',
                      parts: [{ type: 'text', text: 'Hi' }],
                    },
                  ],
            },
          },
        }),
      );
      return;
    }

    if (url.pathname === '/api/chat') {
      sent = true;
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'x-resumable-stream-id': 'stream_abc_123',
      });
      res.write(firstChunk);
      setTimeout(() => res.destroy(), 20);
      return;
    }

    if (url.pathname === '/api/chat/stream/stream_abc_123') {
      resumeRequests.push({
        method: req.method,
        offset: Number(url.searchParams.get('offset')),
        auth: req.headers.authorization,
      });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(
        'data: {"type":"text-delta","text":"lo resumed"}\n\ndata: [DONE]\n\n',
      );
      return;
    }

    if (url.pathname === '/trpc/session.getActiveChatTurn') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ result: { data: { json: null } } }));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  const result = await sendAndAwaitReply({
    apiOrigin: origin,
    token: 'grain_pat_chat',
    sessionId: 'sess_1',
    text: 'ping',
    timeoutMs: 10_000,
    pollIntervalMs: 10,
  });

  assert.equal(resumeRequests.length, 1);
  assert.equal(resumeRequests[0].method, 'GET');
  assert.equal(resumeRequests[0].offset, expectedOffset);
  assert.equal(resumeRequests[0].auth, 'Bearer grain_pat_chat');
  assert.deepEqual(result.reply, { text: 'Hello resumed' });
});

test('chat SSE handles 204 terminal resume cleanly and settles final messages', async (t) => {
  let resumeCalled = false;
  let sent = false;

  const { origin } = await startChatServer(t, async ({ res, url }) => {
    if (url.pathname === '/trpc/session.getMessages') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          result: {
            data: {
              json: sent
                ? [
                    {
                      id: 'a1',
                      role: 'assistant',
                      parts: [{ type: 'text', text: 'Done via 204' }],
                    },
                  ]
                : [],
            },
          },
        }),
      );
      return;
    }
    if (url.pathname === '/api/chat') {
      sent = true;
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'x-resumable-stream-id': 'stream_204',
      });
      res.write('data: {}\n\n');
      setTimeout(() => res.destroy(), 15);
      return;
    }
    if (url.pathname === '/api/chat/stream/stream_204') {
      resumeCalled = true;
      res.writeHead(204);
      res.end();
      return;
    }
    if (url.pathname === '/trpc/session.getActiveChatTurn') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ result: { data: { json: null } } }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const result = await sendAndAwaitReply({
    apiOrigin: origin,
    token: 'grain_pat_204',
    sessionId: 'sess_204',
    text: 'hi',
    timeoutMs: 10_000,
    pollIntervalMs: 10,
  });

  assert.equal(resumeCalled, true);
  assert.deepEqual(result.reply, { text: 'Done via 204' });
});

test('chat cancel calls POST /api/assistant/cancel/:turnId via lib and CLI', async (t) => {
  const requests = [];
  const { dir, origin } = await startChatServer(
    t,
    async ({ req, res, url, raw }) => {
      if (url.pathname.startsWith('/api/assistant/cancel/')) {
        requests.push({
          method: req.method,
          path: url.pathname,
          auth: req.headers.authorization,
          body: raw ? JSON.parse(raw) : null,
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            cancelled: true,
            turnId: url.pathname.split('/').pop(),
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    },
  );

  const libRes = await cancelChatTurn({
    apiOrigin: origin,
    token: 'grain_pat_cancel',
    turnId: 'turn_1',
    showCancelledNotice: true,
  });
  assert.equal(libRes.cancelled, true);
  assert.equal(requests[0].path, '/api/assistant/cancel/turn_1');
  assert.deepEqual(requests[0].body, { showCancelledNotice: true });

  const env = {
    ...process.env,
    NEODROP_TOKEN: 'grain_pat_cancel',
    NEODROP_API: origin,
    NEODROP_SERVER: origin,
    NEODROP_CREDENTIALS_PATH: join(dir, 'credentials.json'),
  };
  const cliRes = await execFileAsync(
    process.execPath,
    [cliBin, 'chat', 'cancel', 'turn_2', '--no-notice'],
    { env },
  );
  const parsed = JSON.parse(cliRes.stdout);
  assert.equal(parsed.turnId, 'turn_2');
  assert.equal(requests[1].path, '/api/assistant/cancel/turn_2');
  assert.deepEqual(requests[1].body, { showCancelledNotice: false });
});
