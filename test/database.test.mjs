import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { importSqlite, openDatabase, StorageError } from '../database.mjs';

const instanceId = 'synthetic-test';
const databaseUrl = process.env.POSTBOX_TEST_DATABASE_URL;
const insertIdea = 'INSERT INTO ideas (id, brandId, title, createdAt) VALUES (?, ?, ?, ?)';

async function sourcePath(t) {
  const directory = await mkdtemp(join(tmpdir(), 'postbox-db-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return join(directory, 'state.sqlite');
}

async function seed(db) {
  await db.prepare(insertIdea).run('idea-1', 'sample', 'First', '2026-01-01');
  await db.prepare(insertIdea).run('idea-2', 'sample', 'Second', '2026-01-01');
  await db.prepare(`INSERT INTO drafts (id, ideaId, channel, text, status, version, updatedAt)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run('draft-1', 'idea-1', 'sample', 'Example', 'sending', 1, '2026-01-01');
  await db.prepare('INSERT INTO activity (id, draftId, action, actor, at) VALUES (?, ?, ?, ?, ?)')
    .run(15, 'draft-1', 'create', 'Example', '2026-01-01');
  await db.prepare('INSERT INTO accounts (id, name, provider, remoteId) VALUES (?, ?, ?, ?)')
    .run('sample-account', 'Sample', 'example', 'synthetic-remote');
}

async function verifyQueries(db) {
  const ideas = await db.prepare('SELECT * FROM ideas WHERE brandId IN (?) ORDER BY createdAt DESC, rowid DESC').all('sample');
  assert.deepEqual(ideas.map(row => row.id), ['idea-2', 'idea-1']);
  assert.equal(ideas[0].brandId, 'sample');
  assert.equal(Object.hasOwn(ideas[0], 'rowid'), false);
  assert.equal((await db.prepare('SELECT count(*) AS n FROM ideas').get()).n, 2);
  const account = await db.prepare('SELECT * FROM accounts WHERE name=? COLLATE NOCASE').get('sAMPLE');
  assert.equal(account.remoteId, 'synthetic-remote');
  assert.equal(await db.prepare('SELECT * FROM ideas WHERE id = ?').get('missing'), undefined);
  assert.equal((await db.prepare("SELECT '?' AS literal").get()).literal, '?');
  assert.equal((await db.prepare("UPDATE drafts SET status='uncertain' WHERE status=? RETURNING id").all('sending'))[0].id, 'draft-1');
}

test('SQLite serializes transactions, rolls back, and binds a database to an instance', async t => {
  const dbPath = await sourcePath(t);
  const db = await openDatabase({ dbPath, instanceId });
  t.after(() => db.close());
  await seed(db);
  await verifyQueries(db);
  const transaction = db.transaction(async () => {
    await db.prepare(insertIdea).run('rollback', 'sample', 'Temporary', '2026-01-01');
    assert.equal((await db.prepare('SELECT count(*) AS n FROM ideas').get()).n, 3);
    throw new Error('rollback test');
  });
  const outside = db.prepare('SELECT count(*) AS n FROM ideas').get();
  await assert.rejects(transaction, /rollback test/);
  assert.equal((await outside).n, 2);
  await db.close();
  await assert.rejects(openDatabase({ dbPath, instanceId: 'different' }), {
    name: StorageError.name, message: /different instance/,
  });
});

test('SQLite migrates legacy drafts in place and preserves native fields across reopen', async t => {
  const dbPath = await sourcePath(t);
  const legacy = await openDatabase({ dbPath, instanceId });
  try {
    await seed(legacy);
    await legacy.exec('ALTER TABLE drafts DROP COLUMN imageUrl; ALTER TABLE drafts DROP COLUMN postId;');
  } finally {
    await legacy.close();
  }

  const migrated = await openDatabase({ dbPath, instanceId });
  try {
    const draft = await migrated.prepare('SELECT * FROM drafts WHERE id = ?').get('draft-1');
    assert.equal(draft.text, 'Example');
    assert.equal(draft.version, 1);
    assert.equal(draft.imageUrl, null);
    assert.equal(draft.postId, null);
    await migrated.prepare('UPDATE drafts SET imageUrl = ?, postId = ? WHERE id = ?')
      .run('https://example.invalid/sample.jpg', 'synthetic-post', 'draft-1');
  } finally {
    await migrated.close();
  }

  const reopened = await openDatabase({ dbPath, instanceId });
  t.after(() => reopened.close());
  const draft = await reopened.prepare('SELECT * FROM drafts WHERE id = ?').get('draft-1');
  assert.equal(draft.imageUrl, 'https://example.invalid/sample.jpg');
  assert.equal(draft.postId, 'synthetic-post');
});

test('PostgreSQL imports SQLite offline, preserves ordering and enforces session ownership', {
  skip: !databaseUrl && 'requires a blank ephemeral POSTBOX_TEST_DATABASE_URL',
  timeout: 45_000,
}, async t => {
  await assert.rejects(openDatabase({ databaseUrl, instanceId, requireExisting: true }), {
    name: StorageError.name, message: /no existing instance/,
  });
  const dbPath = await sourcePath(t);
  const sqlite = await openDatabase({ dbPath, instanceId });
  try {
    await seed(sqlite);
    await sqlite.prepare('UPDATE drafts SET imageUrl = ? WHERE id = ?')
      .run('https://example.invalid/sample.jpg', 'draft-1');
    await sqlite.exec('ALTER TABLE drafts DROP COLUMN postId');
  } finally {
    await sqlite.close();
  }
  await importSqlite({ dbPath, databaseUrl, instanceId });
  let disconnects = 0;
  const onDisconnect = () => { disconnects += 1; };
  const db = await openDatabase({ databaseUrl, instanceId, onDisconnect, requireExisting: true });
  t.after(() => db.close());
  await assert.rejects(openDatabase({ databaseUrl, instanceId, onDisconnect }), {
    name: StorageError.name, message: /session is already in use/,
  });
  await verifyQueries(db);
  const draft = await db.prepare('SELECT * FROM drafts WHERE id = ?').get('draft-1');
  assert.equal(draft.imageUrl, 'https://example.invalid/sample.jpg');
  assert.equal(draft.postId, null);
  const result = await db.prepare('INSERT INTO activity (draftId, action, actor, at) VALUES (?, ?, ?, ?)')
    .run('draft-1', 'update', 'Example', '2026-01-01');
  assert.deepEqual(result, { changes: 1 });
  assert.deepEqual((await db.prepare('SELECT id FROM activity ORDER BY id').all()).map(row => row.id), [15, 16]);
  await db.close();
  await assert.rejects(openDatabase({ databaseUrl, instanceId: 'different', onDisconnect }), /different instance/);
  await assert.rejects(importSqlite({ dbPath, databaseUrl, instanceId }), /must be empty/);
  assert.equal(disconnects, 0);

  let notify;
  const disconnected = new Promise(resolve => { notify = resolve; });
  const interrupted = await openDatabase({
    databaseUrl, instanceId,
    onDisconnect() {
      onDisconnect();
      notify();
    },
  });
  t.after(() => interrupted.close());
  // Terminate only this test's own PostgreSQL session.
  await assert.rejects(interrupted.exec('SELECT pg_terminate_backend(pg_backend_pid())'));
  await disconnected;
  await assert.rejects(interrupted.exec('SELECT 1'), /session was lost/);
  await interrupted.close();
  assert.equal(disconnects, 1);
  const recovered = await openDatabase({ databaseUrl, instanceId, onDisconnect });
  t.after(() => recovered.close());
  await assert.rejects(recovered.transaction(async () => {
    await recovered.prepare(insertIdea).run('rollback', 'sample', 'Temporary', '2026-01-01');
    await recovered.prepare(insertIdea).run('rollback', 'sample', 'Duplicate', '2026-01-01');
  }), { message: 'Postbox PostgreSQL query failed.' });
  assert.equal((await recovered.prepare('SELECT count(*) AS n FROM ideas').get()).n, 2);
  assert.equal(disconnects, 1);
  await assert.rejects(recovered.exec('SELECT pg_sleep(20)'), /query timed out/);
  await assert.rejects(recovered.exec('SELECT 1'), /session was lost/);
  await recovered.close();
  assert.equal(disconnects, 2);
});
