import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createApp } from '../server.mjs';

test('inbound workspace credentials enforce source permissions and brand scope', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'postbox-delegation-'));
  const dbPath = join(dir, 'test.sqlite');
  let app;
  t.after(async () => {
    try {
      if (app?.server.listening) await new Promise(resolve => app.server.close(resolve));
      await app?.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  let at = '2026-03-08T07:30:00Z';
  const config = {
    instanceId: 'fixture-source',
    brands: [
      { id: 'tide', name: 'Tide Atlas', timezone: 'UTC', buffer: { threads: 'fixture-target' } },
      { id: 'fern', name: 'Fern & Fold', timezone: 'UTC', buffer: { threads: 'other-target' } },
    ],
    users: [{ role: 'owner', name: 'Owner', tokenHash: createHash('sha256').update('fixture-owner').digest('hex') }],
  };
  app = await createApp({
    dbPath, dataDir: dir, config, admin: { claimed: () => true },
    clock: () => new Date(at),
    workspaceRequest: async () => assert.fail('Unexpected proxy request'),
    sendBuffer: async () => assert.fail('Unexpected Buffer request'),
    publish: async () => assert.fail('Unexpected publish request'),
  });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const base = `http://127.0.0.1:${app.server.address().port}/api/v1`;

  async function api(path, { token = 'fixture-owner', body, status } = {}) {
    const headers = { 'content-type': 'application/json' };
    if (token !== null) headers.authorization = `Bearer ${token}`;
    const response = await fetch(`${base}/${path}`, {
      method: body === undefined ? 'GET' : 'POST', headers, body: JSON.stringify(body),
    });
    const result = await response.json();
    if (status === undefined) assert.ok(response.ok, JSON.stringify(result));
    else assert.equal(response.status, status, JSON.stringify(result));
    return result;
  }

  async function grant(name, permissions) {
    const { code } = await api('workspaces/invite', { body: { name, brandIds: ['tide'], permissions } });
    return api('workspaces/redeem', { token: null, body: { code, instanceId: 'fixture-hub' } });
  }

  const { token: writer, agentToken } = await grant('Writing desk', ['draft', 'agent']);
  const { token: reviewer } = await grant('Review desk', ['review']);
  const { token: delivery } = await grant('Delivery desk', ['deliver']);
  const { token: observer } = await grant('Observer', []);
  const { token: publisher } = await grant('Publishing desk', ['publish']);
  assert.ok(agentToken);
  assert.deepEqual((await api('state')).workspaces, []);
  const state = await api('state', { token: writer });
  assert.equal(state.user.role, 'delegate');
  assert.match(state.user.name, /^Writing desk(?:$| )/);
  assert.deepEqual(new Set(state.user.permissions), new Set(['draft', 'agent']));
  assert.deepEqual(state.brands.map(brand => brand.id), ['tide']);
  for (const field of ['accounts', 'settingsEnabled', 'inference', 'workspaces']) {
    assert.equal(Object.hasOwn(state, field), false);
  }
  for (const path of ['summary', 'federation', 'workspaces', 'workspaces/fixture/state']) {
    await api(path, { token: writer, status: 403 });
  }
  await api('workspaces/redeem', { token: writer, body: {}, status: 403 });
  await api('inference/save', { token: writer, body: {}, status: 403 });

  const ideaInput = { brandId: 'tide', title: 'Fictional topic', expiresAt: '2026-03-08T07:40:00Z' };
  await api('ideas', { token: reviewer, body: ideaInput, status: 403 });
  await api('ideas', { token: writer, body: { ...ideaInput, brandId: 'fern' }, status: 404 });
  const { idea } = await api('ideas', { token: agentToken, body: ideaInput, status: 201 });
  assert.equal((await api('state', { token: agentToken })).user.role, 'agent');
  const draftInput = { ideaId: idea.id, channel: 'threads', text: 'Fictional copy' };
  const { draft } = await api('drafts', { token: writer, body: draftInput, status: 201 });
  assert.deepEqual(draft.allowedActions, ['edit', 'submit']);
  assert.deepEqual((await api('state', { token: observer })).drafts[0].allowedActions, []);
  await api('drafts', { token: observer, body: draftInput, status: 403 });
  const { idea: hiddenIdea } = await api('ideas', { body: { ...ideaInput, brandId: 'fern' }, status: 201 });
  await api('drafts', { token: agentToken, body: { ...draftInput, ideaId: hiddenIdea.id }, status: 404 });
  const { draft: hiddenDraft } = await api('drafts', {
    body: { ...draftInput, ideaId: hiddenIdea.id }, status: 201,
  });
  const { draft: agentDraft } = await api('drafts', { token: agentToken, body: draftInput, status: 201 });
  assert.deepEqual(agentDraft.allowedActions, []);

  const act = (draft, action, token, body, status) =>
    api(`drafts/${draft.id}/${action}`, { token, body: { version: draft.version, ...body }, status });
  await act(hiddenDraft, 'submit', writer, {}, 404);
  await act(draft, 'submit', agentToken, {}, 403);
  const { draft: review } = await act(draft, 'submit', writer);
  await act(review, 'approve', writer, {}, 403);
  const { draft: approved } = await act(review, 'approve', reviewer);
  await act(approved, 'edit', writer, { text: 'Changed copy' }, 403);
  await act(approved, 'archive', reviewer, {}, 403);
  await act(approved, 'schedule', delivery, { scheduledAt: '2026-03-08T07:35:00Z' }, 403);
  const { draft: scheduled } = await act(approved, 'schedule', reviewer, { scheduledAt: '2026-03-08T07:35:00Z' });
  await act(scheduled, 'edit', writer, { text: 'Late edit' }, 403);
  const delivered = await act(scheduled, 'handoff', delivery);
  assert.equal(delivered.draft.status, 'handed_off');
  const after = await api('state', { token: writer });
  const { user: reviewIdentity } = await api('state', { token: reviewer });
  assert.match(reviewIdentity.name, /^Review desk(?:$| )/);
  assert.equal(after.activity.find(entry => entry.action === 'approve').actor, reviewIdentity.name);

  // Seed indeterminate outcomes without calling any delivery provider.
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare('UPDATE drafts SET status = ? WHERE id = ?').run('uncertain', delivered.draft.id);
    db.prepare('UPDATE drafts SET status = ? WHERE id = ?').run('publish_uncertain', agentDraft.id);
  } finally {
    db.close();
  }
  await act(delivered.draft, 'resolve', publisher, { found: true }, 403);
  await act(agentDraft, 'resolve', delivery, { found: true }, 403);
  assert.equal((await act(delivered.draft, 'resolve', delivery, { found: true })).draft.status, 'buffer_draft');
  assert.equal((await act(agentDraft, 'resolve', publisher, { found: true })).draft.status, 'published');

  const { draft: expiring } = await api('drafts', { token: writer, body: draftInput, status: 201 });
  at = '2026-03-08T07:40:00Z';
  const expiredState = await api('state', { token: writer });
  const expiredDraft = expiredState.drafts.find(row => row.id === expiring.id);
  assert.equal(expiredDraft.expired, true);
  assert.deepEqual(expiredDraft.allowedActions, []);
  await act(expiring, 'submit', writer, {}, 403);
  const { grants } = await api('workspaces');
  const { id } = grants.find(grant => grant.name === 'Writing desk');
  await api('workspaces/revoke', { body: { id } });
  await api('state', { token: writer, status: 401 });
  await api('state', { token: agentToken, status: 401 });
  config.brands.shift();
  await api('state', { token: reviewer, status: 403 });
});
