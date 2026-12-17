import assert from 'node:assert/strict';
import test from 'node:test';
import { discoverNative, publishNative, validNativeId } from '../native.mjs';
import { measureText } from '../public/text-length.js';

test('direct copy counts the full link, with no Buffer shortening', () => {
  const text = 'https://example.test/' + 'a'.repeat(300);
  for (const [provider, unit] of [['bluesky', 'graphemes'], ['linkedin', 'UTF-16 units']]) {
    const measured = measureText(text, { provider, unit, network: provider });
    assert.deepEqual(measured, { count: text.length, bytes: text.length, links: 0 });
  }
});

test('disabled publishing, invalid hosts and oversized posts fail before any provider request', async t => {
  const env = { ...process.env };
  t.after(() => {
    for (const key of ['POSTBOX_ENABLE_PUBLISH', 'POSTBOX_MASTODON_HOSTS']) {
      if (env[key] === undefined) delete process.env[key];
      else process.env[key] = env[key];
    }
  });
  let calls = 0;
  const request = { token: 'test-only', provider: 'mastodon', remoteId: '42@social.example',
    targetId: '42@social.example', text: 'Hello', fetchImpl: async () => { calls++; throw new Error(); } };
  delete process.env.POSTBOX_ENABLE_PUBLISH;
  process.env.POSTBOX_MASTODON_HOSTS = 'social.example';
  assert.equal(validNativeId('mastodon', request.remoteId), true);
  for (const id of ['42@social.example/path', '42@another.example', '42@social.example:443', '42@social.example@elsewhere.test']) {
    await assert.rejects(discoverNative({ ...request, remoteId: id }));
  }
  assert.equal((await publishNative(request)).status, 'rejected');
  process.env.POSTBOX_ENABLE_PUBLISH = '1';
  assert.equal((await publishNative({ ...request, text: 'a'.repeat(501) })).status, 'rejected');
  assert.equal((await publishNative({ ...request, provider: 'bluesky', remoteId: 'tide.example', text: 'https://example.test/' + 'b'.repeat(300) })).status, 'rejected');
  assert.equal(calls, 0);
});
