import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createGrants } from '../grants.mjs';

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    Object.assign(this, { status, code });
  }
}

const digest = token => createHash('sha256').update(token).digest('hex');
const responseFrom = remote => (_, stage) => stage === 'inspect' ? { instanceId: remote.instanceId } : remote;
const origin = 'https://studio.example';
const owner = { role: 'owner' };
const agent = { role: 'agent', name: 'fixture-agent', tokenHash: digest('fixture-agent') };
const invitation = { name: 'Alex via Studio', brandIds: ['fixture'], permissions: ['review', 'agent'] };

function fixture(t, instanceId) {
  const dir = mkdtempSync(join(tmpdir(), 'postbox-grants-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = { instanceId, users: [owner, agent], brands: [{ id: 'fixture' }] };
  let now = Date.parse('2026-12-19T00:00:00Z');
  const open = () => createGrants({ dir, config, clock: () => new Date(now), HttpError });
  return { store: open(), path: join(dir, 'workspaces.json'), open, advance: ms => { now += ms; } };
}

test('redeems once, binds the hub agent to its local identity, and revokes across restart', async t => {
  const source = fixture(t, 'source');
  const hub = fixture(t, 'hub');
  const { code, expiresAt } = source.store.invite(invitation);
  assert.equal(expiresAt, '2026-12-19T00:15:00.000Z');
  assert.equal(source.store.info(owner).grants[0].status, 'pending');
  let credentials;
  const { link } = await hub.store.connect({ name: 'Studio', origin, code, agentName: agent.name }, (body, stage) => {
    if (stage === 'inspect') return source.store.inspect(body);
    assert.deepEqual(body, { code, instanceId: 'hub', requireAgent: true, expectedInstanceId: 'source' });
    credentials = source.store.redeem(body);
    return credentials;
  });
  assert.deepEqual(link, {
    id: link.id, name: 'Studio', origin, instanceId: 'source', brandIds: ['fixture'],
    permissions: ['review', 'agent'], agentName: agent.name,
  });
  const grant = source.open().info(owner).grants[0];
  assert.equal(grant.status, 'active');
  assert.throws(() => source.open().redeem({ code, instanceId: 'hub' }), { code: 'invalid_code' });
  assert.equal(statSync(source.path).mode & 0o777, 0o600);
  assert.equal(statSync(hub.path).mode & 0o777, 0o600);
  const sourceData = readFileSync(source.path, 'utf8');
  assert.equal(JSON.parse(sourceData).grants[0].hubInstanceId, 'hub');
  for (const value of [code, credentials.token, credentials.agentToken]) assert.ok(!sourceData.includes(value));
  assert.deepEqual(hub.open().info(agent), { links: [link] });
  assert.deepEqual(hub.store.info({ ...agent, tokenHash: digest('rotated') }), { links: [] });
  assert.deepEqual(hub.store.info({ ...agent, name: 'wrong-name' }), { links: [] });
  assert.throws(() => hub.store.access({ ...agent, delegated: true }, link.id), { status: 404 });
  assert.deepEqual(hub.store.access(owner, link.id), {
    origin, token: credentials.token, instanceId: 'source', brandIds: ['fixture'], permissions: ['review', 'agent'],
  });
  assert.deepEqual(hub.store.access(agent, link.id), {
    origin, token: credentials.agentToken, instanceId: 'source', brandIds: ['fixture'], permissions: [],
  });
  assert.deepEqual(source.store.authenticate(digest(credentials.token)), {
    name: 'Alex via Studio', role: 'delegate', brandIds: ['fixture'], permissions: ['review', 'agent'], delegated: true,
  });
  assert.deepEqual(source.store.authenticate(digest(credentials.agentToken)), {
    name: 'Alex via Studio (agent)', role: 'agent', brandIds: ['fixture'], permissions: [], delegated: true,
  });
  assert.deepEqual(hub.open().unlink({ id: link.id }), { ok: true });
  assert.throws(() => hub.store.access(owner, link.id), { status: 404 });
  assert.ok(source.store.authenticate(digest(credentials.token)));
  assert.deepEqual(source.open().revoke({ id: grant.id }), { ok: true });
  for (const token of [credentials.token, credentials.agentToken]) assert.equal(source.store.authenticate(digest(token)), null);
});

test('rejects malformed invitations, expires pending grants, and throttles guesses globally', t => {
  const { store, advance } = fixture(t, 'source');
  for (const fields of [{ permissions: ['archive'] }, { permissions: ['agent', 'agent'] }, { brandIds: ['missing'] }, { brandIds: [] }]) {
    assert.throws(() => store.invite({ ...invitation, ...fields }), { status: 400 });
  }
  for (const name of ['System', 'SYSTEM', 'Fixture-Agent', 'Alex (agent)', 'Alex (Agent)']) {
    assert.throws(() => store.invite({ ...invitation, name }), { status: 400 });
  }
  const old = store.invite(invitation);
  advance(15 * 60_000);
  assert.deepEqual(store.info(owner).grants, []);
  assert.throws(() => store.redeem({ code: old.code, instanceId: 'hub' }), { code: 'invalid_code' });
  const valid = store.invite({ ...invitation, permissions: [] });
  advance(15 * 60_000 - 1);
  assert.throws(() => store.inspect({ code: 'bad', instanceId: 'hub' }), { code: 'invalid_code' });
  for (let i = 0; i < 19; i++) {
    assert.throws(() => store.redeem({ code: 'bad', instanceId: `hub-${i}` }), { code: 'invalid_code' });
  }
  const guess = { code: randomBytes(32).toString('base64url'), instanceId: 'hub' };
  assert.throws(() => store.redeem(guess), { status: 429 });
  assert.deepEqual(store.inspect({ code: valid.code, instanceId: 'hub' }), { instanceId: 'source' });
  assert.deepEqual(store.redeem({ code: valid.code, instanceId: 'hub' }).permissions, []);
  assert.throws(() => store.redeem({ code: valid.code, instanceId: 'hub' }), { status: 429 });
  const another = store.invite(invitation);
  assert.ok(store.redeem({ code: another.code, instanceId: 'hub' }).token);
  assert.throws(() => store.inspect(guess), { status: 429 });
  advance(60_000);
  assert.throws(() => store.redeem(guess), { code: 'invalid_code' });
});

test('validates requests and responses before persisting and refuses duplicate and self links', async t => {
  const { store } = fixture(t, 'hub');
  const token = () => randomBytes(32).toString('base64url');
  const body = { name: 'Studio', origin, code: token() };
  const remote = { instanceId: 'source', brandIds: ['fixture'], permissions: [], token: token() };
  const unused = () => assert.fail('exchange must not run');
  await assert.rejects(store.connect({ ...body, agentName: 'unknown' }, unused), { status: 400 });
  await assert.rejects(store.connect({ ...body, origin: 'http://studio.example' }, unused), { status: 400 });
  await assert.rejects(store.connect({ ...body, agentName: agent.name }, responseFrom(remote)), { code: 'agent_not_granted' });
  for (const fields of [{ token: 'short' }, { brandIds: ['fixture', 'fixture'] }, { permissions: ['agent'] }, { agentToken: token() }]) {
    await assert.rejects(store.connect(body, responseFrom({ ...remote, ...fields })), { code: 'invalid_workspace_response' });
  }
  await assert.rejects(store.connect(body, responseFrom({ ...remote, instanceId: 'hub' })), { status: 409 });
  assert.deepEqual(store.info(owner).links, []);
  assert.equal((await store.connect(body, responseFrom(remote))).link.agentName, null);
  await assert.rejects(store.connect(body, unused), { status: 409 });
  await assert.rejects(store.connect({ ...body, origin: 'https://alias.example' }, responseFrom(remote)), { status: 409 });
});

test('reserves the origin and last link slot during exchange', async t => {
  const { store } = fixture(t, 'hub');
  const token = randomBytes(32).toString('base64url');
  const body = { name: 'Studio', code: token, origin };
  const remote = { instanceId: 'source', brandIds: ['fixture'], permissions: [], token };
  for (let i = 0; i < 7; i++) {
    await store.connect({ ...body, origin: `https://source-${i}.example` }, responseFrom({ ...remote, instanceId: `source-${i}` }));
  }
  const exchange = Promise.withResolvers();
  const pending = store.connect(body, (_, stage) => stage === 'inspect' ? { instanceId: remote.instanceId } : exchange.promise);
  const unused = () => assert.fail('exchange must not run');
  await assert.rejects(store.connect(body, unused), { status: 409 });
  await assert.rejects(store.connect({ ...body, origin: 'https://other.example' }, unused), { status: 409 });
  exchange.resolve(remote);
  await pending;
  assert.equal(store.info(owner).links.length, 8);
});

test('refuses an agent mismatch before consuming the invitation and preserves sanitized exchange errors', async t => {
  const source = fixture(t, 'source');
  const hub = fixture(t, 'hub');
  const { code } = source.store.invite({ ...invitation, permissions: ['draft'] });
  const body = { name: 'Studio', origin, code };
  let refusal;
  await assert.rejects(hub.store.connect({ ...body, agentName: agent.name }, (request, stage) => {
    assert.equal(stage, 'inspect');
    assert.deepEqual(request, { code, instanceId: 'hub', requireAgent: true });
    try {
      return source.store.inspect(request);
    } catch (error) {
      refusal = error;
      throw error;
    }
  }), error => error === refusal && error.status === 403 && error.code === 'agent_not_granted');
  assert.equal(source.store.info(owner).grants[0].status, 'pending');
  assert.deepEqual(hub.store.info(owner).links, []);
  const { link } = await hub.store.connect(body, (request, stage) => {
    if (stage === 'inspect') return source.store.inspect(request);
    assert.deepEqual(request, { code, instanceId: 'hub', expectedInstanceId: 'source' });
    return source.store.redeem(request);
  });
  assert.equal(link.agentName, null);
  assert.equal(source.store.info(owner).grants[0].status, 'active');
});

test('preserves configured IDs exactly and reserves source identity across concurrent aliases', async t => {
  const source = fixture(t, 'studio ');
  const hub = fixture(t, ' studio');
  const exchange = (request, stage) => source.store[stage](request);
  const first = { name: 'First', origin, code: source.store.invite(invitation).code };
  const second = { name: 'Second', origin: 'https://alias.example', code: source.store.invite(invitation).code };
  const [a, b] = await Promise.allSettled([hub.store.connect(first, exchange), hub.store.connect(second, exchange)]);
  assert.equal(a.status, 'fulfilled');
  assert.equal(a.value.link.instanceId, 'studio ');
  assert.equal(b.reason.code, 'workspace_conflict');
  assert.equal(JSON.parse(readFileSync(source.path, 'utf8')).grants[0].hubInstanceId, ' studio');
  await assert.rejects(hub.store.connect(second, exchange), { status: 409 });
  assert.deepEqual(source.store.info(owner).grants.map(g => g.status), ['active', 'pending']);
  hub.store.unlink({ id: a.value.link.id });
  assert.throws(() => source.store.redeem({ ...second, instanceId: ' studio', expectedInstanceId: 'studio' }), { status: 409 });
  assert.equal((await hub.store.connect(second, exchange)).link.origin, second.origin);
});
