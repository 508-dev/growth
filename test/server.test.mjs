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
    { id: 'fern', name: 'Fern & Fold', timezone: 'Europe/London', overview: false },
  ],
  users: ['owner', 'editor', 'agent', 'reader'].map(role => ({
    role, name: role, brandIds: ['tide'], tokenHash: createHash('sha256').update(role).digest('hex'),
  })),
};

async function fixture(t, sendBuffer, discover, appOptions = {}) {
  const path = await mkdtemp(join(tmpdir(), 'editorial-http-'));
  const dbPath = join(path, 'test.sqlite');
  let at = '2026-03-08T07:30:00.000Z';
  let app, base;

  async function stop() {
    if (!app) return;
    await new Promise((resolve, reject) => app.server.close(error => error ? reject(error) : resolve()));
    await app.close();
    app = undefined;
  }

  async function start() {
    app = await createApp({ dbPath, config, clock: () => new Date(at), sendBuffer, discover, ...appOptions });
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
  async function approved(item, channel) {
    const review = await act(await draft(item ?? await idea(), undefined, channel), 'submit');
    return act(review, 'approve');
  }
  async function scheduled(item) {
    return act(await approved(item), 'schedule', { scheduledAt: '2026-03-09T06:30:00Z' });
  }
  return { api, idea, draft, act, approved, scheduled, setTime: value => { at = value; }, start, stop, dbPath };
}

test('keeps the API locked until setup and reads new owner and brand settings immediately', async t => {
  const pending = { instanceId: 'fictional-pending', brands: [], users: [] };
  const admin = {
    claimed: () => pending.users.length > 0,
    setup({ code, id, name, timezone }, HttpError) {
      if (code !== 'fixture-code') throw new HttpError(403, 'invalid_code', 'Invalid setup code.');
      pending.brands.push({ id, name, timezone });
      pending.users.push(config.users[0]);
      return { token: 'owner' };
    },
    saveBrand({ id, name, timezone }) {
      const brand = { id, name, timezone };
      pending.brands.push(brand);
      return { brand };
    },
  };
  const { api } = await fixture(t, undefined, undefined, { config: pending, admin });
  assert.deepEqual(await api('health', { role: 'anonymous' }), { ok: true });
  assert.deepEqual(await api('setup/status', { role: 'anonymous' }), { required: true });
  await api('state', { status: 403 });
  const body = { code: 'fixture-code', id: 'garden', name: 'Fictional Garden', timezone: 'UTC' };
  await api('setup', { role: 'anonymous', body: { ...body, code: 'wrong' }, status: 403 });
  assert.deepEqual(await api('setup', { role: 'anonymous', body }), { token: 'owner' });
  await api('setup', { role: 'anonymous', body, status: 409 });
  assert.deepEqual(await api('setup/status', { role: 'anonymous' }), { required: false });
  await api('state', { role: 'anonymous', status: 401 });
  const brand = { id: 'studio', name: 'Fictional Studio', timezone: 'Asia/Tokyo' };
  assert.deepEqual(await api('brands', { body: brand }), { brand });
  const state = await api('state');
  assert.equal(state.settingsEnabled, true);
  assert.deepEqual(state.brands.map(({ id, timezone }) => ({ id, timezone })), [
    { id: 'garden', timezone: 'UTC' }, { id: 'studio', timezone: 'Asia/Tokyo' },
  ]);
  await api('federation', { role: 'anonymous', status: 401 });
});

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
  const manual = await idea({ body: null, source: null, externalId: null, expiresAt: null });
  for (const field of ['body', 'source', 'externalId', 'expiresAt']) assert.equal(manual[field], null);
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
  const delivery = api(`drafts/${slot.id}/buffer`, { body: { version: slot.version } });
  try {
    assert.equal(await Promise.race([entered.promise, delivery]), 'fixture-target');
    const sending = (await api('state')).drafts[0];
    assert.equal(sending.status, 'sending');
    assert.deepEqual(sending.allowedActions, []);
    assert.equal((await api('summary')).brands[0].gaps, 6);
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
    const recovered = await createApp({ dbPath: recoveredPath, config });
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
      await recovered.close();
    }
  } finally {
    deliver.resolve({ status: 'uncertain', message: 'Check Buffer before retrying.' });
    await delivery;
  }

  const { draft: uncertain, message } = await delivery;
  assert.equal(message, 'Check Buffer before retrying.');
  assert.equal((await api('summary')).brands[0].gaps, 6);
  assert.equal(uncertain.status, 'uncertain');
  await act(uncertain, 'buffer', {}, { status: 403 });
  assert.equal(calls, 1);
  assert.equal((await act(uncertain, 'resolve', { found: false })).status, 'scheduled');
  assert.equal((await api('state')).activity[0].action, 'resolve_absent');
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
  const slot = await scheduled();
  const { draft: rejected, message } = await api(`drafts/${slot.id}/buffer`, { body: { version: slot.version } });
  assert.equal(message, 'Fixture rejection');
  assert.equal(rejected.status, 'scheduled');
  const completed = await act(rejected, 'buffer');
  assert.equal(completed.status, 'buffer_draft');
  assert.equal(completed.bufferId, 'fictional-draft-id');
  assert.deepEqual(completed.allowedActions, []);
  const state = await api('state');
  assert.deepEqual(state.brands[0].bufferChannels, ['threads']);
  assert.ok(!JSON.stringify(state).includes('fixture-target'));
});

test('keeps completed handoffs on the agenda and allows reconciliation after expiry', async t => {
  const previousToken = process.env.BUFFER_TOKEN;
  process.env.BUFFER_TOKEN = 'fictional-test-token';
  t.after(() => {
    if (previousToken === undefined) delete process.env.BUFFER_TOKEN;
    else process.env.BUFFER_TOKEN = previousToken;
  });
  const { api, idea, scheduled, act, setTime } = await fixture(t, async () => {
    throw new Error('Internal fixture error');
  });
  const event = await idea({ expiresAt: '2026-03-09T06:45:00Z' });
  const pending = await scheduled(event);
  const { draft: uncertain, message } = await api(`drafts/${pending.id}/buffer`, { body: { version: pending.version } });
  assert.equal(message, 'Buffer did not confirm the draft outcome. Check Buffer before retrying.');
  assert.equal(uncertain.status, 'uncertain');

  setTime('2026-03-09T06:45:00.000Z');
  const state = await api('state');
  const isGap = gap => gap.brandId === 'tide' && gap.date === pending.scheduledDate;
  assert.ok(state.gaps.some(isGap));
  assert.deepEqual(state.drafts.find(draft => draft.id === uncertain.id).allowedActions, ['resolve']);
  const found = await act(uncertain, 'resolve', { found: true });
  assert.equal(found.status, 'buffer_draft');
  assert.equal(found.expired, true);
  const resolved = await api('state');
  assert.equal(resolved.activity[0].action, 'resolve_found');
  assert.ok(!resolved.gaps.some(isGap));
});

test('reports overview preferences and keeps the newest 50 activity events per authorized brand', async t => {
  const { api, idea, draft } = await fixture(t);
  const fernDraft = await draft(await idea({ brandId: 'fern' }));
  const tideIdea = await idea();
  const oldest = await draft(tideIdea);
  await Promise.all(Array.from({ length: 50 }, () => draft(tideIdea)));

  const owner = await api('state');
  assert.deepEqual(owner.brands.map(({ id, overview }) => ({ id, overview })), [
    { id: 'tide', overview: true }, { id: 'fern', overview: false },
  ]);
  assert.equal(owner.activity.length, 51);
  assert.equal(owner.activity.at(-1).draftId, fernDraft.id);
  assert.ok(owner.activity.every(event => event.draftId !== oldest.id));
  assert.deepEqual((await api('state', { role: 'editor' })).activity, owner.activity.slice(0, 50));
  assert.deepEqual((await api('summary')).brands.map(({ id }) => id), ['tide', 'fern']);
});

test('catalog writes require an owner and state exposes account data only to the owner', async t => {
  const { api } = await fixture(t);
  const accountPaths = ['accounts', 'accounts/fixture/discover', 'accounts/fixture/archive'];
  const channelPaths = ['channels', 'channels/fixture/archive'];
  for (const role of ['editor', 'agent', 'reader']) {
    for (const path of [...accountPaths, ...channelPaths]) {
      await api(path, { role, body: {}, status: 403 });
    }
  }
  const owner = await api('state');
  assert.ok(Array.isArray(owner.accounts));
  assert.ok(owner.networks.some(network => network.id === 'bluesky'));
  assert.ok(owner.brands[0].channels.some(channel => channel.id === 'threads'));
  assert.equal(Object.hasOwn(await api('state', { role: 'editor' }), 'accounts'), false);
  assert.equal(Object.hasOwn(await api('summary'), 'accounts'), false);
});

function useTestToken(t, name, token) {
  const previous = process.env[name];
  process.env[name] = token;
  t.after(() => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  });
}

test('enforces channel limits on approval and send while allowing drafts over the limit', async t => {
  useTestToken(t, 'BUFFER_TOKEN', 'fictional-legacy-token');
  let calls = 0;
  const { api, idea, act, approved, dbPath } = await fixture(t, async () => {
    calls++;
    return { status: 'success', id: 'fixture-draft' };
  });
  const item = await idea();
  const state = await api('state');
  const channel = state.brands[0].channels.find(channel => channel.id === 'threads');
  assert.equal(channel.unit, 'UTF-16 units');
  assert.equal(state.brands[1].channels.find(c => c.id === 'threads').unit, 'bytes');
  const overLimit = 'x'.repeat(channel.limit - 2) + '💡 ';
  const { draft: created } = await api('drafts', {
    status: 201, body: { ideaId: item.id, channel: channel.id, text: overLimit },
  });
  assert.equal(created.text, overLimit);
  const review = await act(created, 'submit');
  assert.equal((await act(review, 'approve', {}, { status: 400 })).code, 'channel_limit_exceeded');

  const ready = await approved(item);
  // Model an older approved draft whose text predates the current limit.
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare('UPDATE drafts SET text = ? WHERE id = ?').run(overLimit, ready.id);
  } finally {
    db.close();
  }
  assert.equal((await act(ready, 'buffer', {}, { status: 400 })).code, 'channel_limit_exceeded');
  assert.equal(calls, 0);
  assert.equal((await api('state')).drafts.find(draft => draft.id === ready.id).version, ready.version);
  await api('drafts', { status: 400, body: { ideaId: item.id, channel: 'x', text: 'Draft' } });
});

test('hands off an unscheduled approved draft using its account token and reconciles back to approved', async t => {
  useTestToken(t, 'BUFFER_TOKEN', 'fictional-legacy-token');
  useTestToken(t, 'POSTBOX_BUFFER_TEST_ACCOUNT', 'fictional-account-token');
  const requests = [];
  const outcomes = [
    { status: 'rejected', message: 'Rejected fixture' },
    { status: 'uncertain', message: 'Uncertain fixture' },
    { status: 'success', id: 'fixture-buffer-draft' },
  ];
  const target = { id: 'fictional-target', name: 'Fictional target', network: 'threads' };
  const { api, idea, approved, act } = await fixture(t, async request => {
    requests.push(request);
    return outcomes.shift();
  }, async () => [target]);
  await api('accounts', {
    body: { id: 'test-account', name: 'Fixture account', provider: 'buffer', plan: 'free', remoteId: 'fictional-organization' },
  });
  await api('accounts/test-account/discover', { body: {} });
  const { channel } = await api('channels', {
    body: { brandId: 'tide', name: 'Fixture destination', network: 'threads', accountId: 'test-account', targetId: target.id },
  });
  const ready = await approved(undefined, channel.id);
  assert.equal(ready.scheduledAt, null);
  assert.ok(ready.allowedActions.includes('buffer'));
  await act(ready, 'buffer', {}, { role: 'editor', status: 403 });

  const rejected = await api(`drafts/${ready.id}/buffer`, { body: { version: ready.version } });
  assert.equal(rejected.draft.status, 'approved');
  assert.equal(rejected.message, 'Rejected fixture');
  assert.equal((await api('state')).activity[0].action, 'buffer_rejected');
  const uncertain = await act(rejected.draft, 'buffer');
  assert.equal(uncertain.status, 'uncertain');
  await act(uncertain, 'buffer', {}, { status: 403 });
  const absent = await act(uncertain, 'resolve', { found: false });
  assert.equal(absent.status, 'approved');
  assert.equal(absent.scheduledAt, null);
  const completed = await act(absent, 'buffer');
  assert.equal(completed.status, 'buffer_draft');
  assert.equal(completed.bufferId, 'fixture-buffer-draft');
  assert.equal(completed.scheduledAt, null);
  assert.deepEqual(requests, Array.from({ length: 3 }, () => ({
    token: 'fictional-account-token', channelId: target.id, network: 'threads', text: ready.text,
  })));

  const pending = await approved(undefined, channel.id);
  await api(`channels/${channel.id}/archive`, { body: {} });
  const state = await api('state');
  assert.equal(state.brands[0].channels.find(entry => entry.id === channel.id).archived, true);
  assert.ok(!state.drafts.find(draft => draft.id === pending.id).allowedActions.includes('buffer'));
  await act(pending, 'buffer', {}, { status: 403 });
  await api('drafts', { status: 400, body: { ideaId: (await idea()).id, channel: channel.id, text: 'Draft' } });
  assert.equal(requests.length, 3);
});

test('applies both the Bluesky grapheme and UTF-8 byte caps', async t => {
  const { api, idea, act } = await fixture(t);
  const { channel } = await api('channels', { body: { brandId: 'tide', name: 'Fictional Bluesky', network: 'bluesky' } });
  const item = await idea();
  const reviewText = async text => {
    const { draft } = await api('drafts', { status: 201, body: { ideaId: item.id, channel: channel.id, text } });
    return act(draft, 'submit');
  };

  const tooManyGraphemes = await reviewText('x'.repeat(301));
  const graphemeError = await act(tooManyGraphemes, 'approve', {}, { status: 400 });
  assert.match(graphemeError.message, /300 graphemes/);

  const byteLimit = 'é' + '\u0301'.repeat(1499);
  const tooManyBytes = await reviewText(byteLimit + '\u0301');
  const byteError = await act(tooManyBytes, 'approve', {}, { status: 400 });
  assert.match(byteError.message, /3000 bytes/);

  assert.equal((await act(await reviewText(byteLimit), 'approve')).status, 'approved');
  assert.equal((await act(await reviewText('x'.repeat(300)), 'approve')).status, 'approved');
});

test('weighted links determine approval and Buffer eligibility without altering the submitted text', async t => {
  useTestToken(t, 'POSTBOX_BUFFER_LINKS', 'mock-profile');
  const deliveries = [];
  const targets = ['linkedin', 'bluesky'].map(network => ({ id: network, network, name: network }));
  const { api, idea, act } = await fixture(t, async request => {
    deliveries.push(request.text);
    return { status: 'success', id: 'saved' };
  }, async () => targets);
  await api('accounts', { body: {
    id: 'links', name: 'Press desk', provider: 'buffer', plan: 'free', remoteId: 'link-org',
  } });
  await api('accounts/links/discover', { body: {} });
  const item = await idea();
  for (const { network } of targets) {
    const { channel } = await api('channels', { body: {
      brandId: 'tide', name: 'Desk ' + network, network, accountId: 'links', targetId: network, limit: 50,
    } });
    const url = 'https://press.example/travel/guides/north-coast?lang=en';
    const weight = network === 'linkedin' ? 24 : 'press.example'.length + 16;
    const text = 'a'.repeat(49 - weight) + ' ' + url;
    const review = async copy => {
      const { draft } = await api('drafts', { status: 201, body: {
        ideaId: item.id, channel: channel.id, text: copy,
      } });
      return act(draft, 'submit');
    };
    const tooLong = await review('!' + text);
    assert.equal((await act(tooLong, 'approve', {}, { status: 400 })).code, 'channel_limit_exceeded');
    const approved = await act(await review(text), 'approve');
    assert.equal((await act(approved, 'buffer')).status, 'buffer_draft');
    assert.equal(deliveries.at(-1), text);
  }
  assert.equal(deliveries.length, 2);
});

test('publishes a due native draft only after explicit owner confirmation and reconciles uncertainty', async t => {
  useTestToken(t, 'POSTBOX_ENABLE_PUBLISH', '1');
  useTestToken(t, 'POSTBOX_INSTAGRAM_TEST_NATIVE', 'fixture-native-token');
  const target = { id: '12345', name: 'Fictional profile', network: 'instagram' };
  const entered = Promise.withResolvers();
  const complete = Promise.withResolvers();
  const uncertainMessage = 'Meta did not confirm publication. Check the destination before trying again.';
  const rejectedMessage = 'Meta did not accept the publish request. Check the account, permissions and post.';
  const rejectedFallback = 'The provider rejected the post. Check the channel settings and draft.';
  const uncertainFallback = 'The provider did not confirm publication. Check the account before retrying.';
  const outcomes = [
    { status: 'rejected', message: rejectedMessage },
    { status: 'rejected', message: uncertainMessage },
    { status: 'rejected', message: 'Raw error with fixture-native-token' },
    { status: 'rejected', message: { detail: rejectedMessage } },
    { status: 'rejected' },
    { status: 'unknown', message: uncertainMessage },
    { status: 'success', id: 'fixture-post-id' },
  ];
  let calls = 0;
  const { api, idea, act, setTime, dbPath } = await fixture(t, undefined, async () => [target], {
    publish: async request => {
      calls++;
      if (calls === 1) {
        entered.resolve(request);
        return complete.promise;
      }
      return outcomes.shift();
    },
  });

  await api('accounts', { body: {
    id: 'test-native', name: 'Fixture account', provider: 'instagram', remoteId: target.id,
  } });
  await api('accounts/test-native/discover', { body: {} });
  const { channel } = await api('channels', { body: {
    brandId: 'tide', name: 'Fixture destination', network: 'instagram', accountId: 'test-native', targetId: target.id,
  } });
  const item = await idea();
  const body = { ideaId: item.id, channel: channel.id, text: 'A fictional caption' };
  for (const imageUrl of [
    'http://example.com/photo.jpg',
    'https://127.0.0.1/photo.jpg',
    'https://user@example.com/photo.jpg',
    'https://example.com/photo.jpg#preview',
    'https://example.com/photo.jpg#',
  ]) {
    await api('drafts', { status: 400, body: { ...body, imageUrl } });
  }
  const { draft: draftRow } = await api('drafts', { status: 201, body });
  const review = await act(draftRow, 'submit');
  await act(review, 'approve', {}, { status: 400 });
  const imageUrl = 'https://example.com/photo?format=jpg';
  const edited = await act(review, 'edit', { text: body.text, imageUrl });
  assert.equal(edited.status, 'draft');
  assert.equal(edited.imageUrl, imageUrl);
  const ready = await act(await act(edited, 'submit'), 'approve');
  const scheduledAt = '2026-03-09T06:30:00.000Z';
  const originalSlot = await act(ready, 'schedule', { scheduledAt });
  const replacementUrl = 'https://example.com/replacement?format=jpg';
  await act(originalSlot, 'edit', { text: body.text, imageUrl: replacementUrl + '#preview' }, { status: 400 });
  const revised = await act(originalSlot, 'edit', { text: body.text, imageUrl: replacementUrl });
  assert.equal(revised.text, originalSlot.text);
  assert.equal(revised.imageUrl, replacementUrl);
  assert.equal(revised.status, 'draft');
  assert.equal(revised.scheduledAt, null);
  await act(revised, 'publish', { confirm: true }, { status: 403 });
  const revisedReview = await act(revised, 'submit');
  await act(revisedReview, 'publish', { confirm: true }, { status: 403 });
  const reapproved = await act(revisedReview, 'approve');
  assert.ok(reapproved.allowedActions.includes('publish'));
  const slot = await act(reapproved, 'schedule', { scheduledAt });
  await act(slot, 'publish', { confirm: true }, { status: 403 });
  setTime(scheduledAt);
  await act(slot, 'publish', { confirm: true }, { role: 'editor', status: 403 });
  await act(slot, 'publish', { confirm: 'true' }, { status: 400 });
  process.env.POSTBOX_ENABLE_PUBLISH = '0';
  await act(slot, 'publish', { confirm: true }, { status: 403 });
  process.env.POSTBOX_ENABLE_PUBLISH = '1';
  assert.equal(calls, 0);

  const publishDraft = draft => api(`drafts/${draft.id}/publish`, { body: { version: draft.version, confirm: true } });
  const pending = publishDraft(slot);
  try {
    const request = await Promise.race([entered.promise, pending]);
    assert.equal(request.imageUrl, replacementUrl);
    assert.equal(request.draftId, slot.id);
    assert.equal(request.version, slot.version + 1);
    const publishing = (await api('state')).drafts[0];
    assert.equal(publishing.status, 'publishing');
    assert.deepEqual(publishing.allowedActions, []);
    await act(slot, 'publish', { confirm: true }, { status: 409 });

    const observer = new DatabaseSync(dbPath);
    const recoveredPath = join(dbPath, '..', 'native-recovered.sqlite');
    try {
      observer.prepare('VACUUM INTO ?').run(recoveredPath);
    } finally {
      observer.close();
    }
    const recovered = await createApp({ dbPath: recoveredPath, config });
    try {
      const reader = new DatabaseSync(recoveredPath);
      try {
        const row = reader.prepare('SELECT status, version FROM drafts WHERE id = ?').get(slot.id);
        assert.equal(row.status, 'publish_uncertain');
        assert.equal(row.version, publishing.version + 1);
      } finally {
        reader.close();
      }
    } finally {
      await recovered.close();
    }
  } finally {
    complete.resolve({ status: 'uncertain', message: uncertainMessage });
    await pending;
  }

  const { draft: uncertain, message } = await pending;
  assert.equal(message, uncertainMessage);
  assert.equal(uncertain.status, 'publish_uncertain');
  assert.equal((await api('summary')).brands[0].uncertain, 1);
  const restored = await act(uncertain, 'resolve', { found: false });
  assert.equal(restored.status, 'scheduled');
  let retry = restored;
  for (const expected of [rejectedMessage, rejectedFallback, rejectedFallback, rejectedFallback, rejectedFallback]) {
    const response = await publishDraft(retry);
    assert.equal(response.message, expected);
    assert.equal(response.draft.status, 'scheduled');
    retry = response.draft;
  }
  const unknown = await publishDraft(retry);
  assert.equal(unknown.message, uncertainFallback);
  assert.equal(unknown.draft.status, 'publish_uncertain');
  retry = await act(unknown.draft, 'resolve', { found: false });
  const published = await act(retry, 'publish', { confirm: true });
  assert.equal(published.status, 'published');
  assert.equal(published.postId, 'fixture-post-id');
  assert.equal(published.bufferId, null);
  assert.deepEqual(published.allowedActions, []);
  assert.equal((await api('summary')).brands[0].uncertain, 0);
  assert.equal((await api('state')).activity[0].action, 'published');
  assert.equal(calls, 8);
});

test('only owners can configure or run inference, which cannot mutate drafts', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'postbox-inference-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  let calls = 0;
  const { api, approved, stop, start } = await fixture(t, undefined, undefined, {
    dataDir, admin: { claimed: () => true },
    inferenceFetch: async () => {
      calls++;
      return Response.json({ choices: [{ message: { content: 'A shorter invitation.' } }] });
    },
  });
  const before = await approved();
  const profile = { name: 'Coastal studio', provider: 'openai', apiKey: 'test-only-credential', textModel: 'mock-copy' };
  const saved = await api('inference/save', { body: profile });
  assert.ok(!JSON.stringify(saved).includes(profile.apiKey));
  const { id } = saved.profiles[0];
  await stop();
  await start();
  const state = await api('state');
  assert.deepEqual(state.inference, saved);
  assert.ok(!JSON.stringify(state).includes(profile.apiKey));
  assert.ok(!('inference' in await api('summary')));
  const generation = { id, prompt: 'Shorten', kind: 'text', text: before.text };
  for (const role of ['agent', 'reader', 'editor']) {
    if (role !== 'reader') assert.ok(!('inference' in await api('state', { role })));
    for (const [path, body] of [['save', profile], ['remove', { id }], ['generate', generation]]) {
      await api('inference/' + path, { role, body, status: 403 });
    }
  }
  const oversized = 'a'.repeat(65536);
  await api('inference/save', { body: { ...profile, extra: oversized }, status: 413 });
  await api('inference/generate', { body: { ...generation, kind: 'image', image: oversized }, status: 400 });
  assert.equal(calls, 0);
  assert.deepEqual(await api('inference/generate', { body: generation }), { text: 'A shorter invitation.' });
  assert.equal(calls, 1);
  assert.deepEqual((await api('state')).drafts, state.drafts);
  assert.deepEqual((await api('inference/remove', { body: { id } })).profiles, []);
  await api('inference/generate', { body: generation, status: 404 });
});
