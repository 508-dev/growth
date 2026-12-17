import assert from 'node:assert/strict';
import test from 'node:test';
import { discoverSocial, publishSocial } from '../native-social.mjs';

const member = { provider: 'linkedin', remoteId: 'Member_1', targetId: 'Member_1' };
const mastodon = { provider: 'mastodon', remoteId: '42@social.example', targetId: '42@social.example' };
const bluesky = { provider: 'bluesky', remoteId: 'writer.bsky.social', targetId: 'did:plc:testwriter' };
const token = 'mock-credential';
const draft = { token, draftId: 'draft-1', version: 3, text: 'Hello @[reader] #tag \\ 🌱' };
const profile = { sub: member.remoteId, name: 'Test Writer' };
const session = { did: bluesky.targetId, handle: bluesky.remoteId, accessJwt: 'mock.session.jwt' };
const share = () => new Response(null, { status: 201, headers: { 'x-restli-id': 'urn:li:share:123' } });

function mock(...steps) {
  let calls = 0;
  return {
    calls: () => calls,
    fetchImpl: async (url, options) => {
      const step = steps[calls++];
      assert.ok(step, 'Unexpected provider request');
      assert.equal(options.redirect, 'error');
      assert.equal(options.signal.aborted, false);
      return step(url, options);
    },
  };
}

test('LinkedIn discovers the OIDC member and creates a plaintext person post', async () => {
  const userinfo = (url, options) => {
    assert.equal(url, 'https://api.linkedin.com/v2/userinfo');
    assert.equal(options.headers.Authorization, `Bearer ${token}`);
    return Response.json(profile);
  };
  assert.deepEqual(await discoverSocial({ ...member, token, ...mock(userinfo) }),
    [{ id: member.remoteId, name: profile.name, network: 'linkedin' }]);
  const provider = mock(userinfo, (url, options) => {
    assert.equal(url, 'https://api.linkedin.com/rest/posts');
    assert.equal(options.method, 'POST');
    assert.equal(options.headers['LinkedIn-Version'], '202608');
    assert.equal(options.headers['X-Restli-Protocol-Version'], '2.0.0');
    assert.deepEqual(JSON.parse(options.body), {
      author: 'urn:li:person:Member_1',
      commentary: 'Hello \\@\\[reader\\] \\#tag \\\\ 🌱',
      visibility: 'PUBLIC',
      distribution: { feedDistribution: 'MAIN_FEED' },
      lifecycleState: 'PUBLISHED',
    });
    return share();
  });
  assert.deepEqual(await publishSocial({ ...member, ...draft, ...provider }),
    { status: 'success', id: 'urn:li:share:123' });
  assert.equal(provider.calls(), 2);
});

test('Mastodon discovers the exact host and keys writes by draft and version', async t => {
  const previous = process.env.POSTBOX_MASTODON_HOSTS;
  process.env.POSTBOX_MASTODON_HOSTS = 'other.example, social.example';
  t.after(() => {
    if (previous === undefined) delete process.env.POSTBOX_MASTODON_HOSTS;
    else process.env.POSTBOX_MASTODON_HOSTS = previous;
  });

  const verify = (url, options) => {
    assert.equal(url, 'https://social.example/api/v1/accounts/verify_credentials');
    assert.equal(options.headers.Authorization, `Bearer ${token}`);
    return Response.json({ id: '42', display_name: 'Test Writer' });
  };
  assert.deepEqual(await discoverSocial({ ...mastodon, token, ...mock(verify) }),
    [{ id: mastodon.remoteId, name: 'Test Writer', network: 'mastodon' }]);
  const keys = [];
  for (const version of [3, 3, 4]) {
    const provider = mock(verify, (url, options) => {
      assert.equal(url, 'https://social.example/api/v1/statuses');
      assert.equal(options.headers.Authorization, `Bearer ${token}`);
      assert.deepEqual(JSON.parse(options.body), { status: draft.text, visibility: 'public' });
      keys.push(options.headers['Idempotency-Key']);
      return Response.json({ id: '456' });
    });
    assert.deepEqual(await publishSocial({ ...mastodon, ...draft, version, ...provider }),
      { status: 'success', id: '456' });
  }
  assert.match(keys[0], /^[a-f0-9]{64}$/);
  assert.equal(keys[0], keys[1]);
  assert.notEqual(keys[0], keys[2]);

  process.env.POSTBOX_MASTODON_HOSTS += ',127.0.0.1,0x7f.0.0.1';
  for (const host of ['social.example.evil.test', 'social.example:443', 'social.example/path',
    'social.example@evil.test', 'Social.example', 'social.example.', '127.0.0.1',
    '0x7f.0.0.1', '[::1]', 'social.example\n']) {
    const provider = mock();
    await assert.rejects(discoverSocial({ ...mastodon, remoteId: `42@${host}`, token, ...provider }),
      { message: 'Check the configured profile, token, and permissions.' });
    assert.equal(provider.calls(), 0);
  }
  const revoked = mock((...args) => {
    delete process.env.POSTBOX_MASTODON_HOSTS;
    return verify(...args);
  });
  assert.equal((await publishSocial({ ...mastodon, ...draft, ...revoked })).status, 'rejected');
  assert.equal(revoked.calls(), 1);
});

test('Bluesky verifies the session handle and writes a plain feed record to its DID', async () => {
  const login = (url, options) => {
    assert.equal(url, 'https://bsky.social/xrpc/com.atproto.server.createSession');
    assert.deepEqual(JSON.parse(options.body), { identifier: bluesky.remoteId, password: token });
    assert.equal(options.headers.Authorization, undefined);
    return Response.json(session);
  };
  assert.deepEqual(await discoverSocial({ ...bluesky, token, ...mock(login) }),
    [{ id: bluesky.targetId, name: bluesky.remoteId, network: 'bluesky' }]);
  const uri = `at://${bluesky.targetId}/app.bsky.feed.post/3test`;
  const provider = mock(login, (url, options) => {
    assert.equal(url, 'https://bsky.social/xrpc/com.atproto.repo.createRecord');
    assert.equal(options.headers.Authorization, `Bearer ${session.accessJwt}`);
    const { record: { createdAt, ...record }, ...body } = JSON.parse(options.body);
    assert.ok(Number.isFinite(Date.parse(createdAt)));
    assert.deepEqual(body, { repo: bluesky.targetId, collection: 'app.bsky.feed.post' });
    assert.deepEqual(record, { $type: 'app.bsky.feed.post', text: draft.text });
    return Response.json({ uri });
  });
  assert.deepEqual(await publishSocial({ ...bluesky, ...draft, ...provider }), { status: 'success', id: uri });
  const wrongUri = mock(login, () => Response.json({ uri: uri.replace('testwriter', 'other') }));
  assert.equal((await publishSocial({ ...bluesky, ...draft, ...wrongUri })).status, 'uncertain');
});

test('identity failures and target mismatches stop before publishing', async () => {
  for (const [account, identity] of [
    [member, { ...profile, sub: 'other' }],
    [{ ...member, targetId: 'other' }, profile],
    [bluesky, { ...session, handle: 'other.bsky.social' }],
    [{ ...bluesky, targetId: 'did:plc:old' }, session],
    [bluesky, { ...session, accessJwt: 'bad\nheader' }],
  ]) {
    const provider = mock(() => Response.json(identity));
    assert.equal((await publishSocial({ ...account, ...draft, ...provider })).status, 'rejected');
    assert.equal(provider.calls(), 1);
  }
});

test('provider errors use fixed messages and writes are never retried', async () => {
  const failure = () => { throw new Error(token); };
  await assert.rejects(discoverSocial({ ...member, token, ...mock(failure) }),
    { message: 'Check the configured profile, token, and permissions.' });
  for (const [write, status] of [
    [failure, 'uncertain'],
    [() => new Response(token, { status: 503 }), 'uncertain'],
    [() => new Response(token, { status: 408 }), 'uncertain'],
    [() => new Response(token, { status: 429 }), 'rejected'],
    [() => new Response(token, { status: 201 }), 'uncertain'],
    [() => Response.redirect('https://other.example'), 'uncertain'],
  ]) {
    const provider = mock(() => Response.json(profile), write);
    const result = await publishSocial({ ...member, ...draft, ...provider });
    assert.equal(result.status, status);
    assert.equal(result.message, status === 'uncertain'
      ? 'The provider may have received the post. Check the destination for it before retrying.'
      : 'The post was rejected. Check the configured profile, token, and publishing permissions.');
    assert.equal(provider.calls(), 2);
  }
});

test('oversized or malformed JSON is rejected before writing and uncertain after writing', async () => {
  for (const body of ['{bad-json', JSON.stringify({ value: 'x'.repeat(65_536) })]) {
    const before = mock(() => new Response(body));
    assert.equal((await publishSocial({ ...bluesky, ...draft, ...before })).status, 'rejected');
    assert.equal(before.calls(), 1);
    const after = mock(() => Response.json(session), () => new Response(body));
    assert.equal((await publishSocial({ ...bluesky, ...draft, ...after })).status, 'uncertain');
    assert.equal(after.calls(), 2);
  }
});

test('deadlines cover a stalled connection and a stalled write body', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stalled = mock(() => new Promise(() => {}));
  const discovery = discoverSocial({ ...member, token, ...stalled });
  const rejected = assert.rejects(discovery, { message: 'Check the configured profile, token, and permissions.' });
  t.mock.timers.tick(5000);
  await rejected;

  let cancelled = false;
  let writeSignal;
  let writeStarted;
  const started = new Promise(resolve => { writeStarted = resolve; });
  const provider = mock(() => Response.json(session), (_url, options) => {
    writeSignal = options.signal;
    return new Response(new ReadableStream({
      pull() { writeStarted(); },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 }));
  });
  const published = publishSocial({ ...bluesky, ...draft, ...provider });
  await started;
  t.mock.timers.tick(5000);
  assert.equal((await published).status, 'uncertain');
  assert.equal(writeSignal.aborted, true);
  assert.equal(cancelled, true);
  assert.equal(provider.calls(), 2);
});

test('empty bodies fail safely and oversized streams are cancelled and unlocked', async () => {
  const empty = mock(() => new Response(null));
  await assert.rejects(discoverSocial({ ...member, token, ...empty }),
    { message: 'Check the configured profile, token, and permissions.' });
  const emptyWrite = mock(() => Response.json(session), () => new Response(null));
  assert.equal((await publishSocial({ ...bluesky, ...draft, ...emptyWrite })).status, 'uncertain');

  for (const advertised of [true, false]) {
    let cancelled = false;
    const body = new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(65_537)); },
      cancel() { cancelled = true; },
    });
    const headers = advertised ? { 'Content-Length': '65537' } : {};
    const provider = mock(() => new Response(body, { headers }));
    await assert.rejects(discoverSocial({ ...member, token, ...provider }),
      { message: 'Check the configured profile, token, and permissions.' });
    assert.equal(cancelled, true);
    assert.equal(body.locked, false);
  }
});
