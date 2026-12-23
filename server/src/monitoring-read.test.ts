import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { readMonitoringJson } from './monitoring-read.js';

const read = (url: string, fetchImpl?: typeof fetch) =>
  readMonitoringJson(url, { signal: AbortSignal.timeout(2_000), maxBytes: 1024, fetchImpl });

async function listen(handler: http.RequestListener): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

test('a redirect is a failed read, and the address it names is never contacted', async () => {
  let hits = 0;
  const elsewhere = await listen((_req, res) => {
    hits += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ready: true, secret: 'not for the dashboard' }));
  });
  const monitoring = await listen((_req, res) => {
    res.writeHead(302, { Location: `${elsewhere.url}/api/v1/state` });
    res.end();
  });

  try {
    assert.equal(await read(`${monitoring.url}/api/v1/state`), null);
    assert.equal(hits, 0);
  } finally {
    await monitoring.close();
    await elsewhere.close();
  }
});

test('a 2xx answer comes back parsed, another status without its body', async () => {
  const answer = (status: number, body: string) =>
    read('http://monitoring.test/api/v1/state', (async () => new Response(body, { status })) as typeof fetch);

  assert.deepEqual(await answer(200, '{"ready":true}'), { status: 200, ok: true, body: { ready: true } });
  assert.deepEqual(await answer(404, '{"error":"State not available"}'), { status: 404, ok: false, body: null });
  assert.deepEqual(await answer(500, 'oops'), { status: 500, ok: false, body: null });
});

test('there is nothing to read from a service that fails, or that answers too much or not in JSON', async () => {
  const failing = (async () => {
    throw new TypeError('fetch failed');
  }) as typeof fetch;
  assert.equal(await read('http://monitoring.test/api/v1/state', failing), null);
  assert.equal(
    await read('http://monitoring.test/api/v1/state', (async () => new Response('not json')) as typeof fetch),
    null,
  );
  assert.equal(
    await read('http://monitoring.test/api/v1/state', (async () => new Response(`"${'x'.repeat(2048)}"`)) as typeof fetch),
    null,
  );
});
