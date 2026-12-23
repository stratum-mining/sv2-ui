import assert from 'node:assert/strict';
import test from 'node:test';
import { isTranslatorReady } from './translator-ready.js';

const BASE_URL = 'http://sv2-translator:9092';

/** Ask a Translator that answers every request with `answer`. */
async function ask(answer: () => Response | Promise<Response>): Promise<{ ready: boolean; urls: string[] }> {
  const urls: string[] = [];
  const ready = await isTranslatorReady(BASE_URL, (async (url: string) => {
    urls.push(url);
    return answer();
  }) as typeof fetch);
  return { ready, urls };
}

test('a Translator that reports it is ready accepts miners', async () => {
  const { ready, urls } = await ask(() => Response.json({
    ready: true, reason: null, message: null, since: 1797431449,
  }));
  assert.equal(ready, true);
  assert.deepEqual(urls, [`${BASE_URL}/api/v1/state`]);
});

test('a Translator that answers while it has no upstream is not ready', async () => {
  for (const reason of ['starting', 'no_server_available', 'a_code_added_later']) {
    const { ready } = await ask(() => Response.json({
      ready: false, reason, message: 'No configured upstream can be used for now, see the log', since: 1797431449,
    }));
    assert.equal(ready, false, reason);
  }
});

test('an image without the state endpoint is ready whenever its API answers', async () => {
  const { ready, urls } = await ask(() => new Response(null, { status: 404 }));
  assert.equal(ready, true);
  assert.equal(urls.length, 1);
});

test('a Translator whose API does not answer is not ready', async () => {
  const { ready } = await ask(() => Promise.reject(new TypeError('fetch failed')));
  assert.equal(ready, false);
});

test('an answer that does not say it is ready is not taken for ready', async () => {
  assert.equal((await ask(() => new Response(null, { status: 500 }))).ready, false);
  assert.equal((await ask(() => new Response('not json'))).ready, false);
  assert.equal((await ask(() => Response.json(null))).ready, false);
  assert.equal((await ask(() => Response.json({ ready: 'true' }))).ready, false);
  assert.equal((await ask(() => Response.json({ ready: true, message: 'x'.repeat(64 * 1024) }))).ready, false);
});
