import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readFederation } from '../federation.mjs';
import { createApp } from '../server.mjs';

const now = '2026-03-08T07:30:00.000Z';
const readerToken = 'fixture-reader-token-only-for-tests';
const ownerToken = 'fixture-owner-token';
const brand = { id: 'visible', name: 'Visible Fixture', due: 0, review: 0, gaps: 7, uncertain: 0 };

async function peerFile(t, peers) {
  const directory = await mkdtemp(join(tmpdir(), 'postbox-peers-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'peers.json');
  await writeFile(file, JSON.stringify(peers), { mode: 0o600 });
  return file;
}

function user(role, token, brandIds = []) {
  return { role, name: role, brandIds, tokenHash: createHash('sha256').update(token).digest('hex') };
}

async function listen(t, config, intercept) {
  const app = await createApp({ dbPath: ':memory:', config, clock: () => new Date(now) });
  t.after(async () => {
    try {
      await new Promise((resolve, reject) => app.server.close(error => error ? reject(error) : resolve()));
    } finally {
      await app.close();
    }
  });
  if (intercept) {
    const [handleRequest] = app.server.listeners('request');
    app.server.removeListener('request', handleRequest);
    app.server.on('request', (request, response) => {
      if (!intercept(request, response)) handleRequest(request, response);
    });
  }
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  return 'http://127.0.0.1:' + app.server.address().port;
}

test('federation fetches only the summary and fails softly without exposing credentials', async t => {
  const file = await peerFile(t, [
    { name: 'Good', origin: 'http://127.0.0.1:10101', token: readerToken },
    { name: 'Redirect', origin: 'http://127.0.0.1:10102', token: readerToken },
    { name: 'Malformed', origin: 'http://127.0.0.1:10103', token: readerToken },
    { name: 'Invalid origin', origin: 'http://127.0.0.1:10104/private', token: readerToken },
  ]);
  const requests = [];
  const result = await readFederation({
    file,
    async fetchImpl(url, options) {
      requests.push({ url, options });
      if (url.port === '10102') {
        return new Response(null, { status: 302, headers: { Location: 'http://127.0.0.1:10105/' } });
      }
      if (url.port === '10103') return Response.json({ instanceId: 'bad', now, brands: [{ ...brand, due: -1 }] });
      return Response.json({
        instanceId: 'fixture-peer', now, token: readerToken, privateNotes: 'fixture-only notes',
        brands: [{ ...brand, credential: readerToken }],
      });
    },
  });

  assert.deepEqual(requests.map(({ url }) => url.port), ['10101', '10102', '10103']);
  for (const { url, options } of requests) {
    assert.equal(url.pathname, '/api/v1/summary');
    assert.equal(options.redirect, 'error');
    assert.equal(options.signal instanceof AbortSignal, true);
    assert.ok(options.headers.Authorization === 'Bearer ' + readerToken, 'uses the configured reader credential');
  }
  assert.deepEqual(result.peers[0], { name: 'Good', instanceId: 'fixture-peer', now, brands: [brand] });
  const failure = 'Summary unavailable. Check the address and reader access.';
  assert.deepEqual(result.peers.slice(1), ['Redirect', 'Malformed', 'Invalid origin'].map(name => ({ name, error: failure })));
  assert.ok(!JSON.stringify(result).includes(readerToken), 'peer output omits the reader credential');
});

test('owner federation reads a separate instance using its scoped reader', async t => {
  const redirectToken = 'fixture-redirect-token-only-for-tests';
  let redirectTargetHits = 0;
  const peer = await listen(t, {
    instanceId: 'fixture-peer',
    brands: [brand, { id: 'hidden', name: 'Hidden Fixture' }].map(item => ({ ...item, timezone: 'UTC' })),
    users: [user('reader', readerToken, ['visible'])],
  }, (request, response) => {
    if (request.url === '/redirect-target') {
      redirectTargetHits++;
      response.writeHead(204).end();
      return true;
    }
    if (request.url === '/api/v1/summary' && request.headers.authorization === 'Bearer ' + redirectToken) {
      response.writeHead(302, { Location: '/redirect-target' }).end();
      return true;
    }
    return false;
  });
  const home = await listen(t, {
    instanceId: 'fixture-home',
    brands: [{ id: 'home', name: 'Home Fixture', timezone: 'UTC' }],
    users: [user('owner', ownerToken), user('editor', 'fixture-editor', ['home'])],
  });
  const file = await peerFile(t, [
    { name: 'Scoped', origin: peer, token: readerToken },
    { name: 'Denied', origin: peer, token: 'fixture-invalid-token-only-for-tests' },
    { name: 'Redirected', origin: peer, token: redirectToken },
  ]);
  const previousFile = process.env.POSTBOX_PEERS_FILE;
  process.env.POSTBOX_PEERS_FILE = file;
  t.after(() => {
    if (previousFile === undefined) delete process.env.POSTBOX_PEERS_FILE;
    else process.env.POSTBOX_PEERS_FILE = previousFile;
  });

  async function get(origin, path, token, status) {
    const response = await fetch(origin + '/api/v1/' + path, {
      headers: token ? { Authorization: 'Bearer ' + token } : {},
    });
    assert.equal(response.status, status);
    return response.json();
  }

  await get(home, 'federation', undefined, 401);
  await get(home, 'federation', 'fixture-editor', 403);
  await get(home, 'federation', readerToken, 401);
  await get(peer, 'federation', readerToken, 403);
  await get(peer, 'state', readerToken, 403);
  await get(peer, 'summary', ownerToken, 401);

  const result = await get(home, 'federation', ownerToken, 200);
  assert.deepEqual(result, { peers: [
    { name: 'Scoped', instanceId: 'fixture-peer', now, brands: [brand] },
    { name: 'Denied', error: 'Summary unavailable. Check the address and reader access.' },
    { name: 'Redirected', error: 'Summary unavailable. Check the address and reader access.' },
  ] });
  assert.equal(redirectTargetHits, 0);
  const local = await get(home, 'summary', ownerToken, 200);
  assert.equal(local.instanceId, 'fixture-home');
  assert.deepEqual(local.brands.map(({ id }) => id), ['home']);
});
