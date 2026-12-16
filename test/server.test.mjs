import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createApp } from '../server.mjs';

const config = {
  instanceId: 'fictional-instance',
  brands: [
    { id: 'tide', name: 'Tide Atlas', timezone: 'America/Los_Angeles', buffer: { threads: 'fixture-target' } },
    { id: 'fern', name: 'Fern & Fold', timezone: 'Europe/London' },
  ],
  users: ['owner', 'editor', 'agent', 'reader'].map(role => ({
    role, name: role, brandIds: ['tide'], tokenHash: createHash('sha256').update(role).digest('hex'),
  })),
};

async function fixture(t, sendBuffer) {
  const path = await mkdtemp(join(tmpdir(), 'editorial-http-'));
  const dbPath = join(path, 'test.sqlite');
  let at = '2026-03-08T07:30:00.000Z';
  let app, base;

  async function stop() {
    if (!app) return;
    await new Promise((resolve, reject) => app.server.close(error => error ? reject(error) : resolve()));
    app.close();
    app = undefined;
  }

  async function start() {
    app = createApp({ dbPath, config, clock: () => new Date(at), sendBuffer });
    app.server.listen(0, '127.0.0.1');
    await once(app.server, 'listening');
    base = `http://127.0.0.1:${app.server.address().port}`;
  }

  t.after(async () => {
    try { await stop(); } finally { await rm(path, { recursive: true, force: true }); }
  });
  await start();

  async function api(path, { role = 'owner', body, status = 200 } = {}) {
    const response = await fetch(`${base}/api/v1/${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${role}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const data = await response.json();
    assert.equal(response.status, status, JSON.stringify(data));
    return data;
  }

  const idea = async (body = {}, role) => (await api('ideas', {
    body: { brandId: 'tide', title: 'A fictional topic', ...body }, role, status: 201,
  })).idea;
  const draft = async (idea, role, channel = 'threads') => (await api('drafts', {
    body: { ideaId: idea.id, channel, text: 'A fictional draft' }, role, status: 201,
  })).draft;
  const act = async (draft, action, body = {}, options = {}) => {
    const result = await api(`drafts/${draft.id}/${action}`, { body: { version: draft.version, ...body }, ...options });
    return result.draft ?? result.error;
  };
  async function scheduled(item) {
    const review = await act(await draft(item ?? await idea()), 'submit');
    return act(await act(review, 'approve'), 'schedule', { scheduledAt: '2026-03-09T06:30:00Z' });
  }
  return { api, idea, draft, act, scheduled, setTime: value => { at = value; }, start, stop, dbPath };
}

test('scopes IDs, actions, summaries, activity, and automation', async t => {
  const { api, idea, draft, act } = await fixture(t);
  await api('state', { role: 'unknown', status: 401 });
  await api('state', { role: 'reader', status: 403 });
  const hidden = await idea({ brandId: 'fern' });
  const hiddenDraft = await draft(hidden);
  await api('drafts', { role: 'editor', body: { ideaId: hidden.id, channel: 'threads', text: 'Draft' }, status: 404 });
  await act(hiddenDraft, 'edit', { text: 'Attempt' }, { role: 'editor', status: 404 });
  const visible = await draft(await idea({}, 'agent'), 'agent');
  assert.deepEqual(visible.allowedActions, []);
  await act(visible, 'submit', {}, { role: 'agent', status: 403 });
  const review = await act(visible, 'submit', {}, { role: 'editor' });
  await act(review, 'approve', {}, { role: 'editor', status: 403 });
  const state = await api('state', { role: 'editor' });
  assert.deepEqual(state.brands.map(brand => brand.id), ['tide']);
  assert.deepEqual(state.drafts.map(draft => draft.id), [visible.id]);
  assert.ok(state.activity.every(event => event.draftId === visible.id));
  assert.deepEqual((await api('summary', { role: 'reader' })).brands, [
    { id: 'tide', name: 'Tide Atlas', due: 0, review: 1, gaps: 7, uncertain: 0 },
  ]);
});

test('checks revisions and follows review, schedule, edit and handoff transitions', async t => {
  const { api, idea, draft, act } = await fixture(t);
  const original = await draft(await idea());
  const review = await act(original, 'submit');
  assert.equal((await act(original, 'edit', { text: 'Stale' }, { status: 409 })).code, 'revision_conflict');
  const changes = await act(review, 'request_changes', { note: 'Shorten the opening.' });
  assert.equal(changes.note, 'Shorten the opening.');
  const approved = await act(await act(changes, 'submit'), 'approve');
  const scheduled = await act(approved, 'schedule', { scheduledAt: '2026-03-09T06:30:00Z' });
  await act(scheduled, 'edit', { text: 'Forbidden' }, { role: 'editor', status: 403 });
  const rescheduled = await act(scheduled, 'schedule', { scheduledAt: '2026-03-09T07:30:00Z' });
  const edited = await act(rescheduled, 'edit', { text: 'New text' });
  assert.equal(edited.status, 'draft');
  assert.equal(edited.scheduledAt, null);
  const approvedAgain = await act(await act(edited, 'submit'), 'approve');
  const next = await act(approvedAgain, 'schedule', { scheduledAt: '2026-03-09T07:30:00Z' });
  const result = await act(next, 'handoff');
  assert.equal(result.status, 'handed_off');
  assert.deepEqual(result.allowedActions, []);
  assert.equal((await api('state')).activity[0].action, 'handoff');
});

test('deduplicates per brand, validates input, and derives expiry and DST-aware gaps', async t => {
  const { api, idea, draft, act, scheduled, setTime, start, stop } = await fixture(t);
  const event = { source: 'fixture', externalId: 'event', expiresAt: '2026-03-09T07:00:00Z' };
  await api('ideas', { body: { brandId: 'tide', title: 'An event', ...event, externalId: 'event\u0000suffix' }, status: 400 });
  const item = await idea(event);
  assert.notEqual((await idea({ ...event, brandId: 'fern' })).id, item.id);
  await api('drafts', { body: { ideaId: item.id, channel: 'threads', text: 'Prefix\u0000Suffix' }, status: 400 });
  const slot = await scheduled(item);
  assert.equal(slot.scheduledDate, '2026-03-08');
  await act(slot, 'schedule', { scheduledAt: event.expiresAt }, { status: 400 });
  const state = await api('state');
  const tideGaps = state.gaps.filter(gap => gap.brandId === 'tide').map(gap => gap.date);
  assert.deepEqual(tideGaps, ['2026-03-07', '2026-03-09', '2026-03-10', '2026-03-11', '2026-03-12', '2026-03-13']);
  setTime('2026-03-09T06:45:00.000Z');
  assert.equal((await api('summary')).brands[0].due, 1);
  setTime('2026-03-09T07:00:00.000Z');
  await stop();
  await start();
  const repeat = await api('ideas', { body: { brandId: 'tide', title: 'Changed title', ...event } });
  assert.equal(repeat.duplicate, true);
  assert.equal(repeat.idea.id, item.id);
  assert.equal(repeat.idea.title, item.title);
  assert.equal(repeat.idea.expired, true);
  await api('drafts', { body: { ideaId: item.id, channel: 'linkedin', text: 'Expired' }, status: 409 });
  await act(slot, 'handoff', {}, { status: 403 });
  assert.equal((await api('summary')).brands[0].due, 0);
  assert.equal((await act(slot, 'archive')).status, 'archived');
});

test('omits Buffer capability without a token and reserves delivery before provider IO', async t => {
  const previousToken = process.env.BUFFER_TOKEN;
  delete process.env.BUFFER_TOKEN;
  t.after(() => {
    if (previousToken === undefined) delete process.env.BUFFER_TOKEN;
    else process.env.BUFFER_TOKEN = previousToken;
  });
  const entered = Promise.withResolvers();
  const deliver = Promise.withResolvers();
  let calls = 0;
  const { api, scheduled, act, dbPath } = await fixture(t, async ({ channelId }) => {
    calls++;
    entered.resolve(channelId);
    return deliver.promise;
  });
  const slot = await scheduled();
  const before = await api('state');
  assert.deepEqual(before.brands[0].bufferChannels, []);
  assert.ok(!before.drafts[0].allowedActions.includes('buffer'));
  await act(slot, 'buffer', {}, { status: 403 });
  assert.equal(calls, 0);

  process.env.BUFFER_TOKEN = 'fictional-test-token';
  const delivery = act(slot, 'buffer');
  try {
    assert.equal(await Promise.race([entered.promise, delivery]), 'fixture-target');
    const sending = (await api('state')).drafts[0];
    assert.equal(sending.status, 'sending');
    assert.deepEqual(sending.allowedActions, []);
    await act(slot, 'buffer', {}, { status: 409 });
    await act(sending, 'edit', { text: 'In flight' }, { status: 403 });

    // Take a database copy while the send is pending to model process loss.
    const observer = new DatabaseSync(dbPath);
    const recoveredPath = join(dbPath, '..', 'recovered.sqlite');
    try {
      observer.prepare('VACUUM INTO ?').run(recoveredPath);
    } finally {
      observer.close();
    }
    const recovered = createApp({ dbPath: recoveredPath, config });
    try {
      const reader = new DatabaseSync(recoveredPath);
      try {
        const row = reader.prepare('SELECT status, version FROM drafts WHERE id = ?').get(slot.id);
        assert.equal(row.status, 'uncertain');
        assert.equal(row.version, sending.version + 1);
      } finally {
        reader.close();
      }
    } finally {
      recovered.close();
    }
  } finally {
    deliver.resolve({ status: 'uncertain' });
    await delivery;
  }

  const uncertain = await delivery;
  assert.equal(uncertain.status, 'uncertain');
  await act(uncertain, 'buffer', {}, { status: 403 });
  assert.equal(calls, 1);
  assert.equal((await act(uncertain, 'resolve', { found: false })).status, 'scheduled');
});

test('returns to scheduled on explicit rejection and records a successful Buffer draft', async t => {
  const previousToken = process.env.BUFFER_TOKEN;
  process.env.BUFFER_TOKEN = 'fictional-test-token';
  t.after(() => {
    if (previousToken === undefined) delete process.env.BUFFER_TOKEN;
    else process.env.BUFFER_TOKEN = previousToken;
  });
  let sent = false;
  const { api, scheduled, act } = await fixture(t, async () => {
    if (sent) return { status: 'success', id: 'fictional-draft-id' };
    sent = true;
    return { status: 'rejected', message: 'Fixture rejection' };
  });
  const rejected = await act(await scheduled(), 'buffer');
  assert.equal(rejected.status, 'scheduled');
  const completed = await act(rejected, 'buffer');
  assert.equal(completed.status, 'buffer_draft');
  assert.equal(completed.bufferId, 'fictional-draft-id');
  assert.deepEqual(completed.allowedActions, []);
  const state = await api('state');
  assert.deepEqual(state.brands[0].bufferChannels, ['threads']);
  assert.ok(!JSON.stringify(state).includes('fixture-target'));
});
