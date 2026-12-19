import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAdmin } from '../admin.mjs';
import { newInstance, provision } from '../config.mjs';
import { createApp } from '../server.mjs';

const sourceOrigin = 'https://studio.example';
const hubOrigin = 'https://hub.example';
const agentName = 'fixture-writer';
const grantName = 'Guest Editorial Desk';
const initialTime = '2026-03-08T07:30:00.000Z';
const scheduledAt = '2026-03-09T07:30:00.000Z';

async function fixture(t, sourceOptions = {}) {
  const endpoints = new Map();
  const forwarded = [];
  let now = Date.parse(initialTime);
  const clock = () => new Date(now);

  async function request(base, path, body, token) {
    const response = await fetch(base + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: 'Bearer ' + token } : {}),
      },
      body: JSON.stringify(body),
      redirect: 'error',
    });
    return { status: response.status, body: await response.json() };
  }

  async function workspaceRequest({ origin, path, body, token }) {
    assert.ok(endpoints.has(origin), 'Only registered fixture origins can be reached');
    assert.ok(path.startsWith('/api/v1/'));
    const result = await request(endpoints.get(origin), path, body, token);
    forwarded.push({ origin, path, token, result });
    return result;
  }

  async function instance(origin, brands, options = {}) {
    const dir = await mkdtemp(join(tmpdir(), 'postbox-workspaces-'));
    let app;
    t.after(async () => {
      try {
        if (app?.server.listening) {
          await new Promise((resolve, reject) => app.server.close(error => error ? reject(error) : resolve()));
        }
        await app?.close();
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
    const config = newInstance(brands);
    const credentials = {
      owner: provision(config, 'fixture-owner', 'owner', []),
      agent: provision(config, agentName, 'agent', [brands[0].id]),
      otherAgent: provision(config, 'other-fixture-writer', 'agent', [brands[0].id]),
    };
    const admin = createAdmin({ dir, config, clock: () => now });
    app = await createApp({
      config, admin, dataDir: dir, dbPath: join(dir, 'test.sqlite'), clock, workspaceRequest,
      sendBuffer: async () => assert.fail('Unexpected Buffer request'),
      discover: async () => assert.fail('Unexpected provider discovery'),
      publish: async () => assert.fail('Unexpected public publish request'),
      ...options,
    });
    app.server.listen(0, '127.0.0.1');
    await once(app.server, 'listening');
    const base = 'http://127.0.0.1:' + app.server.address().port;
    endpoints.set(origin, base);

    function raw(path, { body, role = 'owner', token = credentials[role] } = {}) {
      return request(base, '/api/v1/' + path, body, token);
    }
    async function api(path, { status = 200, ...options } = {}) {
      const result = await raw(path, options);
      assert.equal(result.status, status, path + ' (' + (result.body.error?.code ?? 'response') + ')');
      return result.body;
    }
    return { api, raw, dir, instanceId: config.instanceId };
  }

  const source = await instance(sourceOrigin, [
    { id: 'studio', name: 'Fictional Studio', timezone: 'UTC', buffer: { threads: 'fixture-buffer-target' } },
    { id: 'hidden', name: 'Hidden Fixture Brand', timezone: 'UTC' },
  ], sourceOptions);
  const hub = await instance(hubOrigin, [{ id: 'hub', name: 'Fictional Hub', timezone: 'UTC' }]);
  const invite = (permissions, overrides = {}) => source.api('workspaces/invite', {
    body: { name: grantName, brandIds: ['studio'], permissions }, ...overrides,
  });
  const connect = (code, body = {}, options = {}) => hub.api('workspaces/connect', {
    body: { name: 'Hub Workspace Label', origin: sourceOrigin, code, ...body }, ...options,
  });
  return { source, hub, invite, connect, forwarded, instance, setTime: value => { now = Date.parse(value); } };
}

function remote(hub, link, role = 'owner') {
  return (path, options) => hub.api('workspaces/' + link.id + '/' + path, { role, ...options });
}

async function idea(api, brandId = 'studio') {
  return (await api('ideas', { status: 201, body: { brandId, title: 'Fictional pitch for ' + brandId } })).idea;
}

async function draft(api, item, channel = 'threads') {
  return (await api('drafts', { status: 201, body: { ideaId: item.id, channel, text: 'Fictional copy' } })).draft;
}

function action(api, row, name, body = {}, status = 200) {
  return api('drafts/' + row.id + '/' + name, { status, body: { version: row.version, ...body } });
}

async function separateWorkspace(instance, invite, permissions) {
  const receiver = await instance('https://' + permissions[0] + '.example', [
    { id: 'hub', name: 'Fictional Hub', timezone: 'UTC' },
  ]);
  const { code } = await invite(permissions);
  const { link } = await receiver.api('workspaces/connect', {
    body: { name: 'Fixture Workspace', origin: sourceOrigin, code },
  });
  return remote(receiver, link);
}

async function denied(instance, path, options) {
  const { status, body } = await instance.raw(path, options);
  assert.ok([401, 403, 404].includes(status), path + ' unexpectedly returned ' + status);
  assert.ok(body.error?.code);
}

test('pairs once, revokes access, and unlinks locally without revoking the source grant', async t => {
  const { source, hub, invite, connect, forwarded, setTime } = await fixture(t);
  const { code, expiresAt } = await invite([]);
  const insecure = await hub.raw('workspaces/connect', {
    body: { name: 'Insecure fixture', origin: 'http://studio.example', code },
  });
  assert.equal(insecure.status, 400);
  assert.equal(forwarded.length, 0);
  assert.equal(Date.parse(expiresAt) - Date.parse(initialTime), 15 * 60_000);
  const pending = await source.api('workspaces');
  assert.deepEqual(pending.links, []);
  assert.deepEqual(pending.grants, [{
    id: pending.grants[0]?.id, name: grantName, brandIds: ['studio'], permissions: [],
    createdAt: initialTime, expiresAt, status: 'pending',
  }]);
  assert.ok(pending.grants[0].id);
  const { link } = await connect(code);
  assert.deepEqual(link, {
    id: link.id, name: 'Hub Workspace Label', origin: sourceOrigin, instanceId: source.instanceId,
    brandIds: ['studio'], permissions: [], agentName: link.agentName,
  });
  assert.ok(link.id);
  assert.ok(link.agentName == null || link.agentName === '');
  const exchange = forwarded.find(entry => entry.path === '/api/v1/workspaces/redeem');
  assert.equal(exchange.origin, sourceOrigin);
  assert.equal(exchange.token, undefined);
  assert.deepEqual(Object.keys(exchange.result.body).sort(), ['brandIds', 'instanceId', 'permissions', 'token']);
  assert.deepEqual((await hub.api('state')).workspaces, [link]);
  assert.deepEqual((await hub.api('workspaces')).links, [link]);
  assert.equal((await source.api('workspaces')).grants[0].status, 'active');
  await remote(hub, link)('state');

  const redeem = (instanceId = hub.instanceId) => source.raw('workspaces/redeem', {
    role: 'anonymous', body: { code, instanceId },
  });
  for (const result of [await redeem(), await redeem('another-fictional-instance')]) {
    assert.ok(result.status >= 400 && result.status < 500);
    assert.ok(!Object.hasOwn(result.body, 'token'));
  }
  assert.deepEqual(await source.api('workspaces/revoke', { body: { id: pending.grants[0].id } }), { ok: true });
  await denied(hub, 'workspaces/' + link.id + '/state');
  assert.ok([400, 401, 403, 404, 409, 410].includes((await redeem()).status));
  assert.deepEqual(await hub.api('workspaces/unlink', { body: { id: link.id } }), { ok: true });

  const second = await invite([]);
  const next = (await connect(second.code)).link;
  const count = forwarded.length;
  await hub.api('workspaces/unlink', { body: { id: next.id } });
  assert.equal(forwarded.length, count);
  assert.deepEqual((await hub.api('workspaces')).links, []);
  assert.equal((await source.api('workspaces')).grants.filter(grant => grant.status === 'active').length, 1);
  await denied(hub, 'workspaces/' + next.id + '/state');

  const expiring = await invite([]);
  setTime(expiring.expiresAt);
  const expired = await source.raw('workspaces/redeem', {
    role: 'anonymous', body: { code: expiring.code, instanceId: hub.instanceId },
  });
  assert.ok(expired.status >= 400 && expired.status < 500);
});

test('scopes read-only snapshots and rejects delegated writes, administration and onward proxying', async t => {
  const { source, hub, invite, connect, forwarded } = await fixture(t);
  const visible = await draft(source.api, await idea(source.api));
  const hidden = await draft(source.api, await idea(source.api, 'hidden'));
  await idea(hub.api, 'hub');

  const reverse = await hub.api('workspaces/invite', { body: { name: 'Reverse fixture', brandIds: ['hub'], permissions: [] } });
  const upstream = (await source.api('workspaces/connect', {
    body: { name: 'Upstream fixture', origin: hubOrigin, code: reverse.code },
  })).link;
  const { code } = await invite([]);
  const { link } = await connect(code);
  const snapshot = await remote(hub, link)('state');
  assert.deepEqual(snapshot.user, { role: 'delegate', name: grantName, permissions: [] });
  assert.deepEqual(snapshot.brands.map(brand => brand.id), ['studio']);
  assert.deepEqual(snapshot.ideas.map(item => item.id), [visible.ideaId]);
  assert.deepEqual(snapshot.drafts.map(row => row.id), [visible.id]);
  assert.ok(snapshot.activity.every(entry => entry.draftId === visible.id));
  assert.ok(snapshot.gaps.every(gap => gap.brandId === 'studio'));
  assert.deepEqual(snapshot.drafts[0].allowedActions, []);
  for (const key of ['accounts', 'settingsEnabled', 'inference', 'workspaces']) assert.ok(!Object.hasOwn(snapshot, key), key);
  for (const value of ['fixture-buffer-target', 'Hidden Fixture Brand', 'Fictional Hub', code]) {
    assert.ok(!JSON.stringify(snapshot).includes(value));
  }

  const { token } = forwarded.findLast(entry => entry.origin === sourceOrigin && entry.path === '/api/v1/state');
  assert.ok(token);
  for (const path of ['workspaces', 'federation', 'workspaces/' + upstream.id + '/state']) {
    await denied(source, path, { token });
  }
  for (const path of ['brands', 'accounts', 'channels', 'inference/generate', 'workspaces/invite', 'workspaces/connect']) {
    await denied(source, path, { token, body: {} });
    await denied(hub, 'workspaces/' + link.id + '/' + path, { body: {} });
  }
  await denied(source, 'ideas', { token, body: { brandId: 'studio', title: 'Forbidden pitch' } });
  await denied(source, 'drafts/' + hidden.id + '/edit', { token, body: { version: hidden.version, text: 'Forbidden edit' } });
  await denied(hub, 'state', { token });
  assert.deepEqual((await hub.api('state')).ideas.map(item => item.brandId), ['hub']);
});

test('requires explicit agent assignment and uses a separate creation-only credential', async t => {
  const { source, hub, invite, connect, forwarded } = await fixture(t);
  assert.deepEqual((await hub.api('workspaces')).agents.toSorted(), ['fixture-writer', 'other-fixture-writer']);
  const withoutAgent = await invite(['draft']);
  const refused = await hub.raw('workspaces/connect', {
    body: { name: 'Refused assignment', origin: sourceOrigin, code: withoutAgent.code, agentName },
  });
  assert.equal(refused.status, 403);
  assert.equal(refused.body.error.code, 'agent_not_granted');
  assert.deepEqual((await hub.api('workspaces')).links, []);

  const unassigned = (await connect((await invite(['agent'])).code)).link;
  assert.deepEqual(await hub.api('workspaces', { role: 'agent' }), { links: [] });
  await denied(hub, 'workspaces/' + unassigned.id + '/state', { role: 'agent' });
  await hub.api('workspaces/unlink', { body: { id: unassigned.id } });
  const permissions = ['draft', 'review', 'deliver', 'publish', 'agent'];
  const assigned = (await connect((await invite(permissions)).code, { agentName })).link;
  assert.equal(assigned.agentName, agentName);
  assert.deepEqual(await hub.api('workspaces', { role: 'agent' }), { links: [assigned] });
  assert.deepEqual(await hub.api('workspaces', { role: 'otherAgent' }), { links: [] });
  await denied(hub, 'workspaces/' + assigned.id + '/state', { role: 'otherAgent' });
  await denied(hub, 'workspaces/invite', { role: 'agent', body: {} });

  const humanState = await remote(hub, assigned)('state');
  assert.equal(humanState.user.role, 'delegate');
  const humanToken = forwarded.at(-1).token;
  const exchange = forwarded.findLast(entry => entry.path === '/api/v1/workspaces/redeem');
  assert.equal(humanToken, exchange.result.body.token);
  const agentApi = remote(hub, assigned, 'agent');
  const state = await agentApi('state');
  assert.equal(state.user.role, 'agent');
  const agentToken = forwarded.at(-1).token;
  assert.ok(agentToken);
  assert.notEqual(agentToken, humanToken);
  assert.equal(agentToken, exchange.result.body.agentToken);
  assert.ok(!Object.hasOwn(state, 'workspaces'));
  const item = await idea(agentApi);
  const row = await draft(agentApi, item);
  assert.deepEqual(row.allowedActions, []);
  await action(agentApi, row, 'submit', {}, 403);
  await action(agentApi, row, 'edit', { text: 'Forbidden edit' }, 403);
  const review = (await action(remote(hub, assigned), row, 'submit')).draft;
  await action(agentApi, review, 'approve', {}, 403);
  await denied(source, 'workspaces', { token: agentToken });
});

function testEnv(t, name, value) {
  const previous = process.env[name];
  process.env[name] = value;
  t.after(() => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  });
}

test('delegates editorial transitions, manual and Buffer delivery with source-side attribution', async t => {
  testEnv(t, 'BUFFER_TOKEN', 'fictional-buffer-token');
  const deliveries = [];
  const { source, invite, instance } = await fixture(t, {
    sendBuffer: async request => {
      deliveries.push(request);
      return deliveries.length === 1
        ? { status: 'uncertain', message: 'Fictional uncertain delivery' }
        : { status: 'success', id: 'fixture-buffer-draft' };
    },
  });

  const author = await separateWorkspace(instance, invite, ['draft']);
  const reviewer = await separateWorkspace(instance, invite, ['review']);
  const deliverer = await separateWorkspace(instance, invite, ['deliver']);
  const pitch = await idea(author);
  const original = await draft(author, pitch);
  await author('ideas', { status: 404, body: { brandId: 'hidden', title: 'Out of scope' } });
  const review = (await action(author, original, 'submit')).draft;
  await action(author, review, 'approve', {}, 403);
  const stale = await action(author, original, 'edit', { text: 'Stale copy' }, 409);
  assert.equal(stale.error.code, 'revision_conflict');
  await action(author, review, 'edit', { version: 'invalid', text: 'Invalid version' }, 400);
  // Editing a draft in review returns it to draft status and requires resubmission.
  const editedInReview = (await action(author, review, 'edit', { text: 'Updated in review' })).draft;
  assert.equal(editedInReview.status, 'draft');
  const returnedToReview = (await action(author, editedInReview, 'submit')).draft;
  const revised = (await action(reviewer, returnedToReview, 'request_changes', { note: 'Shorten the opening.' })).draft;
  assert.equal(revised.note, 'Shorten the opening.');
  const edited = (await action(author, revised, 'edit', { text: 'Edited fixture copy' })).draft;
  const submitted = (await action(author, edited, 'submit')).draft;
  const approved = (await action(reviewer, submitted, 'approve')).draft;
  assert.equal(approved.status, 'approved');
  await action(author, approved, 'edit', { text: 'Late edit' }, 403);
  await action(reviewer, approved, 'archive', {}, 404);
  await action(deliverer, approved, 'schedule', { scheduledAt }, 403);
  const scheduled = (await action(reviewer, approved, 'schedule', { scheduledAt })).draft;
  assert.equal(scheduled.status, 'scheduled');
  assert.equal(scheduled.scheduledAt, scheduledAt);
  await action(reviewer, scheduled, 'handoff', {}, 403);
  const manual = (await action(deliverer, scheduled, 'handoff')).draft;
  assert.equal(manual.status, 'handed_off');

  const bufferDraft = await draft(author, pitch);
  const forBuffer = (await action(author, bufferDraft, 'submit')).draft;
  const ready = (await action(reviewer, forBuffer, 'approve')).draft;
  await action(reviewer, ready, 'buffer', {}, 403);
  const uncertain = (await action(deliverer, ready, 'buffer')).draft;
  assert.equal(uncertain.status, 'uncertain');
  await action(reviewer, uncertain, 'resolve', { found: false }, 403);
  const resolved = (await action(deliverer, uncertain, 'resolve', { found: false })).draft;
  assert.equal(resolved.status, 'approved');
  const sent = (await action(deliverer, resolved, 'buffer')).draft;
  assert.equal(sent.status, 'buffer_draft');
  assert.equal(sent.bufferId, 'fixture-buffer-draft');
  assert.deepEqual(deliveries.map(({ channelId, network, text }) => ({ channelId, network, text })), [
    { channelId: 'fixture-buffer-target', network: 'threads', text: ready.text },
    { channelId: 'fixture-buffer-target', network: 'threads', text: ready.text },
  ]);
  const sourceState = await source.api('state');
  for (const [row, name] of [[manual, 'approve'], [manual, 'schedule'], [manual, 'handoff'], [sent, 'resolve_absent']]) {
    assert.equal(sourceState.activity.find(entry => entry.draftId === row.id && entry.action === name)?.actor, grantName);
  }
});

test('requires separate publish permission and explicit confirmation for mocked public delivery', async t => {
  testEnv(t, 'POSTBOX_ENABLE_PUBLISH', '1');
  testEnv(t, 'POSTBOX_INSTAGRAM_FIXTURE_NATIVE', 'fictional-publish-token');
  const target = { id: '12345', name: 'Fictional profile', network: 'instagram' };
  const publishes = [];
  const { source, invite, instance } = await fixture(t, {
    discover: async () => [target],
    publish: async request => {
      publishes.push(request);
      return { status: 'unknown', message: 'Fictional public delivery outcome' };
    },
  });
  await source.api('accounts', {
    body: { id: 'fixture-native', name: 'Fictional account', provider: 'instagram', remoteId: target.id },
  });
  await source.api('accounts/fixture-native/discover', { body: {} });
  const { channel } = await source.api('channels', {
    body: { brandId: 'studio', name: 'Fictional destination', network: 'instagram', accountId: 'fixture-native', targetId: target.id },
  });
  const item = await idea(source.api);
  const { draft: native } = await source.api('drafts', {
    status: 201,
    body: { ideaId: item.id, channel: channel.id, text: 'Fictional caption', imageUrl: 'https://media.example/photo.jpg' },
  });
  const review = (await action(source.api, native, 'submit')).draft;
  const approved = (await action(source.api, review, 'approve')).draft;
  const deliverer = await separateWorkspace(instance, invite, ['deliver']);
  const publisher = await separateWorkspace(instance, invite, ['publish']);
  await action(deliverer, approved, 'publish', { confirm: true }, 403);
  await action(publisher, approved, 'publish', { confirm: false }, 400);
  assert.equal(publishes.length, 0);
  const uncertain = (await action(publisher, approved, 'publish', { confirm: true })).draft;
  assert.equal(uncertain.status, 'publish_uncertain');
  await action(deliverer, uncertain, 'resolve', { found: true }, 403);
  const resolved = (await action(publisher, uncertain, 'resolve', { found: true })).draft;
  assert.equal(resolved.status, 'published');
  assert.equal(publishes.length, 1);
  assert.equal(publishes[0].draftId, native.id);
  const state = await source.api('state');
  assert.equal(state.activity.find(entry => entry.action === 'publish_resolve_found')?.actor, grantName);
});

test('hub rejects inconsistent remote data and never repeats an unconfirmed mutation', async t => {
  const { source, invite, instance } = await fixture(t);
  const item = await idea(source.api);
  const row = await draft(source.api, item);
  let transform = () => {};
  let mutations = 0;
  const hub = await instance('https://planner.example', [{ id: 'local', name: 'Home', timezone: 'UTC' }], {
    async workspaceRequest({ path, token, body }) {
      const result = await source.raw(path.slice('/api/v1/'.length), { token, role: 'anonymous', body });
      if (path.endsWith('/state')) transform(result.body);
      if (path.endsWith('/submit')) {
        mutations++;
        throw new Error('Response lost');
      }
      return result;
    },
  });
  const { code } = await invite(['draft']);
  const { link } = await hub.api('workspaces/connect', {
    body: { name: 'Partner', origin: sourceOrigin, code },
  });
  const api = remote(hub, link);
  assert.equal((await api('state')).drafts[0].id, row.id);
  for (const change of [
    state => { state.instanceId = 'replaced'; },
    state => { state.user.role = 'owner'; },
    state => { state.user.permissions.push('publish'); },
    state => { state.brands.push({ ...state.brands[0], id: 'hidden' }); },
    state => { state.brands[0].channels[0].unit = 'unknown'; },
    state => { state.drafts[0].channel = 'absent'; },
    state => { state.drafts[0].scheduledDate = '2030-01-01'; },
    state => { state.activity[0].at = 'not a date'; },
  ]) {
    transform = change;
    const { error } = await api('state', { status: 502 });
    assert.equal(error.code, 'workspace_unavailable');
  }
  const { error } = await action(api, row, 'submit', {}, 502);
  assert.match(error.message, /before trying again/);
  assert.equal(mutations, 1);
  assert.equal((await source.api('state')).drafts[0].status, 'review');
});

test('inspection requires the invitation alone and discloses only the source ID', async t => {
  const { source, hub, invite, connect, forwarded } = await fixture(t);
  const { code } = await invite(['review']);
  const body = { code, instanceId: hub.instanceId };
  await source.api('workspaces/inspect', { body, status: 403 });
  await source.api('workspaces/inspect', { body: { ...body, code: 'invalid' }, token: null, status: 400 });
  assert.deepEqual(await source.api('workspaces/inspect', { body, token: null }), { instanceId: source.instanceId });
  assert.equal((await source.api('workspaces')).grants[0].status, 'pending');
  await connect(code);
  assert.deepEqual(forwarded.map(r => r.path), ['/api/v1/workspaces/inspect', '/api/v1/workspaces/redeem']);
  assert.ok(forwarded.every(r => !r.token));
  await source.api('workspaces/inspect', { body, token: null, status: 400 });
});

test('pairing distinguishes setup from generic refusals without echoing remote messages', async t => {
  const { invite, instance } = await fixture(t);
  let reason = 'setup_required';
  const hub = await instance('https://client.example', [{ id: 'local', name: 'Home', timezone: 'UTC' }], {
    async workspaceRequest() {
      return { status: 403, body: { error: { code: reason, message: 'private fixture details' } } };
    },
  });
  const body = { name: 'Studio', origin: sourceOrigin, code: (await invite([])).code };
  for (const [code, pattern] of [['setup_required', /setting up/], ['pairing_forbidden', /refused pairing/]]) {
    const result = await hub.api('workspaces/connect', { body, status: 403 });
    assert.equal(result.error.code, code);
    assert.match(result.error.message, pattern);
    assert.doesNotMatch(result.error.message, /agent|private/);
    reason = 'unexpected';
  }
});

test('damaged storage leaves local drafts usable but blocks delegated access and forwarding until restored', async t => {
  const { source, hub, invite, connect, forwarded } = await fixture(t);
  const { link } = await connect((await invite(['draft'])).code);
  const token = forwarded.at(-1).result.body.token;
  for (const host of [source, hub]) {
    const row = await draft(host.api, await idea(host.api, host === hub ? 'hub' : 'studio'));
    const file = join(host.dir, 'workspaces.json');
    const original = await readFile(file);
    await rename(file, file + '.saved');
    for (const damaged of ['{', JSON.stringify({ instanceId: host.instanceId, links: [null], grants: [] }), null]) {
      if (damaged === null) await mkdir(file);
      else await writeFile(file, damaged, { mode: 0o600 });
      const snapshot = await host.api('state');
      assert.equal(snapshot.drafts[0].id, row.id);
      assert.equal(snapshot.workspaceError.code, 'workspace_storage_unavailable');
      assert.ok(!Object.hasOwn(snapshot, 'workspaces'));
      assert.ok(!JSON.stringify(snapshot).includes(host.dir));
      await host.api('workspaces', { status: 503 });
      if (host === source) {
        await source.api('state', { token, status: 503 });
        await source.api('workspaces/redeem', { token: null, body: {}, status: 503 });
      } else {
        const count = forwarded.length;
        await remote(hub, link)('state', { status: 503 });
        assert.equal(forwarded.length, count);
      }
      if (damaged === null) await rmdir(file);
      else await rm(file);
    }
    await rename(file + '.saved', file);
    assert.deepEqual(await readFile(file), original);
    assert.equal((await host.api('state')).workspaceError, undefined);
    assert.equal((await remote(hub, link)('state')).instanceId, source.instanceId);
  }
});
