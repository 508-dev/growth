import assert from 'node:assert/strict';
import test from 'node:test';
import { discoverMeta, publishMeta } from '../native-meta.mjs';

const token = 'fictional-meta-token';
const remoteId = '123456789';
const text = 'A note from the fictional print desk.';
const imageUrl = 'https://media.example.test/print.jpeg';
const profile = {
  instagram: { id: '999', user_id: remoteId, username: 'print_desk' },
  threads: { id: remoteId, username: 'print_desk' },
  facebook_page: { id: remoteId, name: 'Print Desk', category: 'Publisher' },
};

function fixture(responses) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    const response = responses[calls.length - 1];
    if (response instanceof Error) throw response;
    if (response instanceof Response) return response;
    return Response.json(response);
  };
  return { calls, fetchImpl };
}

for (const [provider, origin, version, suffix, body, statusField, finalId] of [
  ['threads', 'https://graph.threads.com', 'v1.0', 'threads', { media_type: 'TEXT', text }, 'status', '456'],
  ['instagram', 'https://graph.instagram.com', 'v26.0', 'media', { image_url: imageUrl, caption: text }, 'status_code', '456'],
  ['facebook_page', 'https://graph.facebook.com', 'v26.0', 'feed', { message: text }, null, remoteId + '_456'],
]) {
  test(provider + ' discovers and verifies identity again before publishing exactly once', async () => {
    const responses = [profile[provider], profile[provider]];
    if (statusField) responses.push({ id: '321' }, { id: '321', [statusField]: 'FINISHED' });
    responses.push({ id: finalId });
    const { fetchImpl, calls } = fixture(responses);
    const args = { provider, remoteId, targetId: remoteId, token, text, imageUrl, fetchImpl };
    assert.deepEqual(await discoverMeta(args), [{ id: remoteId, name: profile[provider].name ?? 'print_desk', network: provider }]);
    assert.deepEqual(await publishMeta(args), { status: 'success', id: finalId });

    const expected = ['me', 'me', remoteId + '/' + suffix];
    if (statusField) expected.push('321', remoteId + '/' + suffix + '_publish');
    assert.deepEqual(calls.map(({ url }) => url.pathname), expected.map(path => '/' + version + '/' + path));
    for (const { url, init } of calls) {
      assert.equal(url.origin, origin);
      assert.equal(url.href.includes(token), false);
      assert.equal(init.headers.Authorization === 'Bearer ' + token, true);
      assert.equal(init.redirect, 'error');
      assert.ok(init.signal instanceof AbortSignal);
    }
    assert.equal(calls[2].init.method, 'POST');
    assert.deepEqual(Object.fromEntries(calls[2].init.body), body);
    assert.equal(calls[2].url.search, '');
    if (statusField) {
      assert.equal(calls[3].url.searchParams.get('fields'), statusField);
      assert.deepEqual(Object.fromEntries(calls[4].init.body), { creation_id: '321' });
    }
  });
}

test('rejects identity mismatches, user tokens in place of Page tokens, and unsafe image schemes', async () => {
  for (const [provider, identity] of [
    ['instagram', { id: remoteId, user_id: '777' }],
    ['facebook_page', { id: remoteId, name: 'Fictional user' }],
    ['threads', { id: '777', username: 'print_desk' }],
  ]) {
    const { fetchImpl, calls } = fixture([identity, identity]);
    const args = { provider, remoteId, targetId: remoteId, token, text, imageUrl, fetchImpl };
    await assert.rejects(discoverMeta(args), /Could not verify the Meta account/);
    assert.equal((await publishMeta(args)).status, 'rejected');
    assert.ok(calls.every(({ init }) => init.method === 'GET'));
  }
  const { fetchImpl, calls } = fixture([]);
  const args = { provider: 'instagram', remoteId, targetId: remoteId, token, text, fetchImpl };
  assert.equal((await publishMeta({ ...args, imageUrl: 'http://media.example.test/image.jpeg' })).status, 'rejected');
  assert.equal((await publishMeta({ ...args, imageUrl, targetId: '777' })).status, 'rejected');
  assert.equal(calls.length, 0);
});

test('rejects pre-publication errors and sanitizes discovery failures and names', async () => {
  const { fetchImpl, calls } = fixture([
    { id: remoteId, username: token },
    new Error('private ' + token),
    profile.threads,
    { id: '321' },
    { id: '321', status: 'ERROR', error_message: token },
  ]);
  const args = { provider: 'threads', remoteId, targetId: remoteId, token, text, fetchImpl };
  assert.deepEqual(await discoverMeta(args), [{ id: remoteId, name: 'Threads', network: 'threads' }]);
  await assert.rejects(discoverMeta(args), { message: 'Could not verify the Meta account. Check its ID, token and permissions.' });
  const result = await publishMeta(args);
  assert.equal(result.status, 'rejected');
  assert.equal(result.message.includes(token), false);
  assert.equal(calls.filter(({ init }) => init.method === 'POST').length, 1);
});

test('classifies final responses conservatively and never retries a publish', async () => {
  for (const [response, expected] of [
    [Response.json({ error: { code: 190, message: token } }, { status: 401 }), 'rejected'],
    [Response.json({ error: { code: 1 } }, { status: 503 }), 'uncertain'],
    [Response.json({ error: { code: 1, is_transient: true } }, { status: 400 }), 'uncertain'],
    [Response.json({}), 'uncertain'],
    [new Response('malformed'), 'uncertain'],
    [new Response('x'.repeat(65537)), 'uncertain'],
    [new Error('connection lost'), 'uncertain'],
    [Response.redirect('https://elsewhere.example.test/'), 'uncertain'],
  ]) {
    const provider = 'facebook_page';
    const { fetchImpl, calls } = fixture([profile[provider], response]);
    const result = await publishMeta({ provider, remoteId, targetId: remoteId, token, text, fetchImpl });
    assert.equal(result.status, expected);
    assert.equal(result.message.includes(token), false);
    assert.equal(calls.length, 2);
  }
});

test('polls a processing container before submitting the final publish once', async () => {
  const provider = 'threads';
  const { fetchImpl, calls } = fixture([
    profile[provider], { id: '321' }, { id: '321', status: 'IN_PROGRESS' },
    { id: '321', status: 'FINISHED' }, { id: '456' },
  ]);
  const result = await publishMeta({ provider, remoteId, targetId: remoteId, token, text, fetchImpl });
  assert.deepEqual(result, { status: 'success', id: '456' });
  assert.deepEqual(calls.map(({ init }) => init.method), ['GET', 'POST', 'GET', 'GET', 'POST']);
});

test('times out a stalled final response body and treats the outcome as uncertain', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const entered = Promise.withResolvers();
  const provider = 'facebook_page';
  const { fetchImpl } = fixture([
    profile[provider],
    new Response(new ReadableStream({ pull() { entered.resolve(); } }, { highWaterMark: 0 })),
  ]);
  const result = publishMeta({ provider, remoteId, targetId: remoteId, token, text, fetchImpl });
  await entered.promise;
  t.mock.timers.tick(5000);
  assert.equal((await result).status, 'uncertain');
});

test('matches direct Instagram image URL checks before issuing any request', async () => {
  const { fetchImpl, calls } = fixture([]);
  const args = { provider: 'instagram', remoteId, targetId: remoteId, token, text, fetchImpl };
  for (const imageUrl of [
    'https://127.0.0.1/example.jpeg',
    'https://[::1]/example.jpeg',
    'https://192.0.2.1/example.jpeg',
    'https://singlelabel/example.jpeg',
    'https://media.localhost./example.jpeg',
    'https://media.local/example.jpeg',
    'https://media.internal/example.jpeg',
    'https://media.home.arpa/example.jpeg',
    'https://user@media.example.test/example.jpeg',
    'https://@media.example.test/example.jpeg',
    'https://media.example.test/example.jpeg#',
    'https://media.example.test/example image.jpeg',
    'https://media.example.test/' + 'a'.repeat(2048),
  ]) {
    assert.equal((await publishMeta({ ...args, imageUrl })).status, 'rejected', imageUrl);
  }
  assert.equal(calls.length, 0);
});

test('compares large numeric Instagram user IDs without rounding', async () => {
  const exact = '9007199254740993';
  const rounded = '9007199254740992';
  const identity = () => new Response(`{"id":"123","user_id":${exact},"username":"print_desk"}`);
  const { fetchImpl, calls } = fixture([identity(), identity(), identity()]);
  const args = { provider: 'instagram', token, text, imageUrl, fetchImpl };
  assert.deepEqual(await discoverMeta({ ...args, remoteId: exact }), [
    { id: exact, name: 'print_desk', network: 'instagram' },
  ]);
  await assert.rejects(discoverMeta({ ...args, remoteId: rounded }), /Could not verify the Meta account/);
  assert.equal((await publishMeta({ ...args, remoteId: rounded, targetId: rounded })).status, 'rejected');
  assert.ok(calls.every(({ init }) => init.method === 'GET'));
});
