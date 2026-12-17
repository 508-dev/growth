import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAdmin } from '../admin.mjs';
import { demoBrands, newInstance, provision } from '../config.mjs';
import { createApp } from '../server.mjs';

async function fixture(t, admin, discoverFixture) {
  const dir = await mkdtemp(join(tmpdir(), 'postbox-catalog-'));
  const dbPath = join(dir, 'catalog.sqlite');
  const config = newInstance(demoBrands);
  const owner = provision(config, 'owner', 'owner', []);
  const editor = provision(config, 'editor', 'editor', ['fern']);
  if (typeof admin === 'function') admin = admin({ dir, config });
  const sent = [];
  const discoveredTokens = [];
  const discover = async ({ remoteId, provider, token }) => {
    discoveredTokens.push(token);
    if (discoverFixture) return discoverFixture({ provider, remoteId });
    if (provider === 'metricool') return [{ id: '42', name: 'Studio', network: null }];
    return Array.from({ length: 4 }, (_, i) => ({
      id: remoteId + i, name: 'Feed ' + i, network: 'threads',
    }));
  };
  const sendBuffer = async options => {
    sent.push(options);
    return { status: 'success', id: 'new-draft' };
  };
  let app;
  async function start() {
    if (app) await stop();
    app = await createApp({ dbPath, config, admin, discover, sendBuffer });
    app.server.listen(0, '127.0.0.1');
    await once(app.server, 'listening');
  }
  async function stop() {
    await new Promise(resolve => app.server.close(resolve));
    await app.close();
  }
  t.after(async () => {
    await stop();
    await rm(dir, { recursive: true });
  });
  await start();
  const api = async (path, body, status = 200, key = owner) => {
    const response = await fetch(`http://127.0.0.1:${app.server.address().port}/api/v1/${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await response.json();
    assert.equal(response.status, status, path + ' ' + (data.error?.message ?? ''));
    return data;
  };
  const account = async (id, provider = 'buffer', plan = 'free') => {
    const { account } = await api('accounts', {
      id, name: 'The ' + id, provider, plan, remoteId: provider === 'buffer' ? id : '123',
    });
    const prior = process.env[account.env];
    process.env[account.env] = 'mock-' + id;
    t.after(() => {
      if (prior === undefined) delete process.env[account.env];
      else process.env[account.env] = prior;
    });
    await api('accounts/' + id + '/discover', {});
  };
  return { api, editor, account, sent, discoveredTokens, restart: start };
}

test('owner manages unlimited named destinations without changing scoped API access', async t => {
  const { api, editor, account } = await fixture(t);
  await api('accounts', {}, 403, editor);
  await api('channels', {}, 403, editor);
  await api('accounts', { id: '../bad' }, 400);
  await account('metrics', 'metricool');
  await api('accounts/metrics/discover', {}, 403, editor);
  const custom = { brandId: 'tide', network: 'custom', limit: 40 };
  for (let i = 0; i < 12; i++) {
    await api('channels', { ...custom, name: 'Newsletter ' + i });
  }
  await api('channels', { ...custom, name: 'Invalid', network: 'unknown' }, 400);
  const { channel } = await api('channels', {
    ...custom, accountId: 'metrics', targetId: '42', name: 'Studio notes',
  });
  assert.equal(channel.provider, 'metricool');
  assert.equal(channel.targetName, 'Studio');
  assert.equal(channel.canBuffer, false);
  const owner = await api('state');
  assert.equal(owner.brands[0].channels.length, 20);
  const scoped = await api('state', undefined, 200, editor);
  assert.equal(scoped.accounts, undefined);
  assert.ok(!JSON.stringify(scoped).includes('Studio notes'));
  const { idea } = await api('ideas', { brandId: 'fern', title: 'Test story' }, 201);
  await api('drafts', { ideaId: idea.id, text: 'Draft', channel: channel.id }, 400, editor);
});

test('Buffer quotas span brands per account, bindings persist and approval gates delivery', async t => {
  const { api, account, sent, restart } = await fixture(t);
  await account('first');
  await account('other-team', 'buffer', 'paid');
  const bind = async (id, i, status = 200) => (await api('channels', {
    brandId: i === 1 ? 'fern' : 'tide', accountId: id, network: 'threads',
    name: id + ' feed ' + i, targetId: id + i,
  }, status)).channel;
  for (let i = 0; i < 3; i++) await bind('first', i);
  await bind('first', 3, 409);
  for (let i = 0; i < 3; i++) await bind('other-team', i);
  const channel = await bind('other-team', 3);
  await api('accounts/other-team/archive', {}, 409);
  await api('channels', { brandId: 'tide', network: 'linkedin', name: 'Wrong service',
    accountId: 'other-team', targetId: 'other-team3' }, 400);
  await restart();
  const state = await api('state');
  assert.deepEqual(state.accounts[0].targets.map(t => t.assigned), [true, true, true, false]);
  assert.deepEqual(state.accounts.map(a => a.count), [3, 4]);
  assert.ok(!JSON.stringify(state).includes('mock-other-team'));
  const { idea } = await api('ideas', { brandId: 'tide', title: 'A harbour' }, 201);
  const post = { ideaId: idea.id, text: '港'.repeat(501), channel: channel.id };
  const { draft } = await api('drafts', post, 201);
  const act = async (item, action, extra = {}, status = 200) =>
    (await api('drafts/' + item.id + '/' + action, { version: item.version, ...extra }, status)).draft;
  const review = await act(draft, 'submit');
  await act(review, 'approve', {}, 400);
  assert.equal(sent.length, 0);
  const edited = await act(review, 'edit', { text: '港'.repeat(498) + '💡' });
  const approved = await act(await act(edited, 'submit'), 'approve');
  assert.equal((await act(approved, 'buffer')).status, 'buffer_draft');
  assert.equal(sent.length, 1);
  assert.ok(sent[0].token === 'mock-other-team');
  assert.equal(sent[0].channelId, 'other-team3');
  assert.equal(sent[0].network, 'threads');
  await api('channels/' + channel.id + '/archive', {});
  await api('drafts', post, 400);
  const archived = (await api('state')).brands[0].channels.find(c => c.id === channel.id);
  assert.equal(archived.archived, true);
  assert.equal(archived.canBuffer, false);
});

for (const provider of ['buffer', 'metricool']) {
  test(`Postbox account token takes precedence for ${provider} and blank disables the legacy fallback`, async t => {
    const { api, discoveredTokens, sent } = await fixture(t);
    const suffix = provider.toUpperCase() + '_TOKEN_COMPAT';
    const preferred = 'POSTBOX_' + suffix;
    const legacy = 'GROWTH_' + suffix;
    for (const key of [preferred, legacy]) {
      const prior = process.env[key];
      t.after(() => {
        if (prior === undefined) delete process.env[key];
        else process.env[key] = prior;
      });
      delete process.env[key];
    }

    const id = 'token-compat';
    const { account } = await api('accounts', {
      id, name: 'Fixture account', provider, plan: 'free', remoteId: provider === 'buffer' ? 'org-fixture' : '123',
    });
    assert.equal(account.env, preferred);
    assert.equal(account.ready, false);

    const discover = status => api(`accounts/${id}/discover`, {}, status);
    const state = () => api('state');
    process.env[legacy] = '  fixture-old  ';
    await discover(200);
    assert.equal((await state()).accounts[0].ready, true);

    let channel;
    if (provider === 'buffer') {
      ({ channel } = await api('channels', {
        brandId: 'tide', network: 'threads', name: 'Fixture feed', accountId: id, targetId: 'org-fixture0',
      }));
      assert.equal(channel.canBuffer, true);
    }

    process.env[preferred] = '  ';
    await discover(400);
    const disabled = await state();
    assert.equal(disabled.accounts[0].ready, false);
    if (channel) assert.equal(disabled.brands[0].channels.find(item => item.id === channel.id).canBuffer, false);

    process.env[preferred] = '  fixture-new  ';
    await discover(200);
    delete process.env[legacy];
    await discover(200);
    const enabled = await state();
    assert.equal(enabled.accounts[0].ready, true);
    assert.deepEqual(discoveredTokens, ['fixture-old', 'fixture-new', 'fixture-new']);
    if (channel) {
      assert.equal(enabled.brands[0].channels.find(item => item.id === channel.id).canBuffer, true);
      const { idea } = await api('ideas', { brandId: 'tide', title: 'Fixture idea' }, 201);
      let { draft } = await api('drafts', { ideaId: idea.id, channel: channel.id, text: 'Fixture draft' }, 201);
      for (const action of ['submit', 'approve', 'buffer']) {
        ({ draft } = await api(`drafts/${draft.id}/${action}`, { version: draft.version }));
      }
      assert.equal(draft.status, 'buffer_draft');
      assert.equal(sent[0].token, 'fixture-new');
    }
  });
}

test('owner manages file tokens and environment variables take precedence even when blank', async t => {
  const tokens = new Map();
  const admin = {
    claimed: () => true,
    getToken: (provider, id) => tokens.get(`${provider}/${id}`),
    setToken(provider, id, token) {
      const key = `${provider}/${id}`;
      if (token === null) tokens.delete(key);
      else tokens.set(key, token.trim());
    },
  };
  const { api, editor, discoveredTokens } = await fixture(t, admin);
  const id = 'file-token-fixture';
  const endpoint = `accounts/${id}/token`;
  const { account } = await api('accounts', {
    id, name: 'Fixture account', provider: 'buffer', plan: 'free', remoteId: 'fixture-org',
  });
  const legacy = account.env.replace(/^POSTBOX_/, 'GROWTH_');
  for (const key of [account.env, legacy]) {
    const previous = process.env[key];
    delete process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  const accountState = async () => (await api('state')).accounts.find(item => item.id === id);
  assert.equal((await accountState()).tokenSource, null);
  await api(endpoint, { token: 'fixture-file' }, 403, editor);
  await api(endpoint, { token: 42 }, 400);
  assert.deepEqual(await api(endpoint, { token: ' fixture-file ' }), { ok: true });
  assert.equal((await accountState()).tokenSource, 'file');
  assert.equal((await accountState()).ready, true);
  assert.ok(!JSON.stringify(await accountState()).includes('fixture-file'));
  await api(`accounts/${id}/discover`, {});

  process.env[legacy] = ' fixture-legacy ';
  assert.equal((await accountState()).tokenSource, 'env');
  await api(endpoint, { token: null }, 409);
  await api(`accounts/${id}/discover`, {});
  process.env[account.env] = '';
  const disabled = await accountState();
  assert.equal(disabled.tokenSource, 'env');
  assert.equal(disabled.ready, false);
  await api(endpoint, { token: 'fixture-replace' }, 409);
  await api(`accounts/${id}/discover`, {}, 400);
  assert.deepEqual(discoveredTokens, ['fixture-file', 'fixture-legacy']);

  delete process.env[account.env];
  delete process.env[legacy];
  assert.equal((await accountState()).tokenSource, 'file');
  await api(endpoint, { token: null });
  assert.equal((await accountState()).tokenSource, null);
  await api(endpoint, { token: 'fixture-file' });
  const { channel } = await api('channels', {
    brandId: 'tide', name: 'Fixture destination', network: 'threads', accountId: id, targetId: 'fixture-org0',
  });
  process.env[account.env] = 'fixture-override';
  await api(`accounts/${id}/archive`, {}, 403, editor);
  await api(`accounts/${id}/archive`, {}, 409);
  assert.equal(tokens.get(`buffer/${id}`), 'fixture-file');
  assert.equal((await accountState()).archived, false);
  await api(`channels/${channel.id}/archive`, {});
  await api(`accounts/${id}/archive`, {});
  assert.equal(tokens.has(`buffer/${id}`), false);
  assert.equal(process.env[account.env], 'fixture-override');
  assert.equal((await accountState()).archived, true);
  await api(endpoint, { token: 'fixture-file' }, 404);
});

test('native destinations require verification, reject duplicate bindings, and stay pinned after DID changes', async t => {
  let did = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa';
  let verified = false;
  for (const name of ['POSTBOX_ENABLE_PUBLISH', 'POSTBOX_BLUESKY_NATIVE_ONE', 'GROWTH_BLUESKY_NATIVE_ONE',
    'POSTBOX_BLUESKY_NATIVE_TWO', 'GROWTH_BLUESKY_NATIVE_TWO']) {
    const previous = process.env[name];
    delete process.env[name];
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
  const { api, editor } = await fixture(t, createAdmin, ({ provider }) =>
    verified ? [{ id: did, name: 'Fixture feed', network: provider }] : []);
  const setup = (id, remoteId, status = 200) => api('accounts', {
    id, remoteId, name: id, provider: 'bluesky',
  }, status);

  await setup('native-invalid', '@fixture.test', 400);
  await setup('native-one', 'fixture.test');
  await api('accounts/native-one/token', { token: 'fixture-native-token' });
  await api('accounts/native-one/discover', {}, 502);
  const bind = (body, status = 200) => api('channels', {
    brandId: 'tide', name: 'Native fixture', network: 'bluesky', accountId: 'native-one', targetId: did, ...body,
  }, status);
  await bind({}, 400);
  verified = true;
  await api('accounts/native-one/discover', {}, 403, editor);
  await api('accounts/native-one/discover', {});
  await bind({ network: 'threads' }, 400);
  const { channel } = await bind({});
  assert.equal(channel.provider, 'bluesky');
  assert.equal(channel.targetName, 'Fixture feed');
  assert.equal(channel.canBuffer, false);
  assert.equal(channel.canPublish, false);

  process.env.POSTBOX_ENABLE_PUBLISH = '1';
  const channelState = async () => (await api('state')).brands[0].channels.find(item => item.id === channel.id);
  assert.equal((await channelState()).canPublish, true);
  await setup('native-two', 'second.test');
  await api('accounts/native-two/token', { token: 'fixture-second-token' });
  await api('accounts/native-two/discover', {});
  await bind({ brandId: 'fern', accountId: 'native-two' }, 409);
  const state = await api('state');
  assert.equal(state.accounts[1].targets[0].assigned, true);
  assert.ok(!JSON.stringify(state).includes('fixture-native-token'));

  did = 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb';
  await api('accounts/native-one/discover', {});
  assert.equal((await channelState()).canPublish, false);
  await api(`channels/${channel.id}/archive`, {});
  assert.equal((await channelState()).canPublish, false);
});
