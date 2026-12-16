import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { demoBrands, newInstance, provision } from '../config.mjs';
import { createApp } from '../server.mjs';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'growth-catalog-'));
  const dbPath = join(dir, 'catalog.sqlite');
  const config = newInstance(demoBrands);
  const owner = provision(config, 'owner', 'owner', []);
  const editor = provision(config, 'editor', 'editor', ['fern']);
  const sent = [];
  const discover = async ({ remoteId, provider }) => {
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
    app = createApp({ dbPath, config, discover, sendBuffer });
    app.server.listen(0, '127.0.0.1');
    await once(app.server, 'listening');
  }
  async function stop() {
    await new Promise(resolve => app.server.close(resolve));
    app.close();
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
  return { api, editor, account, sent, restart: start };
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
  const post = { ideaId: idea.id, text: '港'.repeat(167), channel: channel.id };
  const { draft } = await api('drafts', post, 201);
  const act = async (item, action, extra = {}, status = 200) =>
    (await api('drafts/' + item.id + '/' + action, { version: item.version, ...extra }, status)).draft;
  const review = await act(draft, 'submit');
  await act(review, 'approve', {}, 400);
  assert.equal(sent.length, 0);
  const edited = await act(review, 'edit', { text: '港'.repeat(166) + 'ab' });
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
