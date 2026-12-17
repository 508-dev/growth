import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { newInstance, provision, validate, demoBrands } from '../config.mjs';
import { createApp } from '../server.mjs';
import { seedDemo } from '../demo.mjs';

test('the demo and a scoped collaborator survive a database reopen', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'postbox-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const data = join(dir, 'data');
  const run = (...args) => execFileSync(process.execPath, ['cli.mjs', ...args], {
    env: { POSTBOX_DATA: data }, stdio: 'pipe',
  });
  assert.throws(() => run('init', 'press', 'Small Press', 'Unknown/Zone'), /Invalid brand timezone/);
  run('init', '--demo');
  assert.throws(() => run('init', '--demo'));
  run('add', 'copydesk', 'editor', 'fern');
  const read = file => readFileSync(join(data, file), 'utf8').trim();
  const config = JSON.parse(read('config.json'));
  assert.equal(statSync(join(data, 'owner.key')).mode & 0o077, 0);
  assert.ok(!read('config.json').includes(read('owner.key')));
  assert.ok(statSync(join(data, 'postbox.sqlite')).isFile());
  assert.throws(() => statSync(join(data, 'growth.sqlite')), { code: 'ENOENT' });
  const app = await createApp({ dbPath: join(data, 'postbox.sqlite'), config });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  t.after(async () => {
    await new Promise(resolve => app.server.close(resolve));
    await app.close();
  });
  const state = async name => {
    const response = await fetch(`http://127.0.0.1:${app.server.address().port}/api/v1/state`, {
      headers: { Authorization: 'Bearer ' + read(name + '.key') },
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  const owner = await state('owner');
  assert.equal(owner.drafts.length, 7);
  assert.equal(owner.drafts.filter(d => d.due).length, 1);
  const editor = await state('copydesk');
  assert.deepEqual(editor.brands.map(b => b.id), ['fern']);
  assert.equal(editor.drafts.length, 3);
});

test('reject missing or ambiguous user scopes, brands and provider mappings', () => {
  const config = newInstance(structuredClone(demoBrands));
  provision(config, 'owner', 'owner', []);
  assert.throws(() => provision(structuredClone(config), 'writer', 'agent', []));
  assert.throws(() => provision(structuredClone(config), 'writer', 'agent', ['absent']));
  assert.throws(() => provision(structuredClone(config), '../file', 'editor', ['fern']));
  config.brands[0].overview = 'false';
  assert.throws(() => validate(config), /overview/);
  config.brands[0].overview = false;
  validate(config);
  config.brands[0].buffer = config.brands[1].buffer = { threads: 'same' };
  assert.throws(() => validate(config), /target/);
  config.brands[0].timezone = 'Nowhere';
  assert.throws(() => validate(config), /timezone/);
});

test('a second server cannot recover pending work while the first is running', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'postbox-lock-'));
  const env = { POSTBOX_DATA: join(dir, 'data'), PORT: '0' };
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync(process.execPath, ['cli.mjs', 'init', 'press', 'Small Press', 'UTC'], { env, stdio: 'pipe' });
  const child = spawn(process.execPath, ['cli.mjs', 'serve'], { env });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exit = once(child, 'exit');
      child.kill();
      await exit;
    }
  });
  const startup = AbortSignal.timeout(30_000);
  await Promise.race([
    once(child.stdout, 'data', { signal: startup }),
    once(child, 'exit', { signal: startup }).then(([code]) => {
      throw new Error('Server stopped before listening, exit code ' + code);
    }),
  ]);
  assert.throws(() => execFileSync(process.execPath, ['cli.mjs', 'serve'], {
    env, stdio: 'pipe', timeout: 30_000,
  }), /Cannot lock data directory/);
});

test('a failed add preserves existing files and can be retried', t => {
  const dir = mkdtempSync(join(tmpdir(), 'postbox-add-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const data = join(dir, 'data');
  const run = (...args) => execFileSync(process.execPath, ['cli.mjs', ...args], {
    env: { POSTBOX_DATA: data }, stdio: 'pipe',
  });
  run('init', 'press', 'Small Press', 'UTC');
  const config = join(data, 'config.json');
  const owner = join(data, 'owner.key');
  const temp = config + '.new';
  const editor = join(data, 'copydesk.key');
  const originalConfig = readFileSync(config, 'utf8');
  const originalOwner = readFileSync(owner, 'utf8');
  const add = () => run('add', 'copydesk', 'editor', 'press');

  writeFileSync(temp, 'existing temp');
  assert.throws(add, /EEXIST/);
  assert.equal(readFileSync(temp, 'utf8'), 'existing temp');
  assert.throws(() => statSync(editor), { code: 'ENOENT' });
  assert.equal(readFileSync(config, 'utf8'), originalConfig);

  rmSync(temp);
  writeFileSync(editor, 'existing key');
  assert.throws(add, /EEXIST/);
  assert.equal(readFileSync(editor, 'utf8'), 'existing key');
  assert.equal(readFileSync(config, 'utf8'), originalConfig);

  rmSync(editor);
  add();
  assert.equal(statSync(editor).mode & 0o077, 0);
  assert.equal(readFileSync(owner, 'utf8') === originalOwner, true);
  assert.deepEqual(JSON.parse(readFileSync(config, 'utf8')).users.map(user => user.name), ['owner', 'copydesk']);
  assert.throws(() => statSync(temp), { code: 'ENOENT' });
});

test('failed init rolls back its files and permits a retry', t => {
  const dir = mkdtempSync(join(tmpdir(), 'postbox-init-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const data = join(dir, 'data');
  const failure = join(dir, 'fail-rename.cjs');
  writeFileSync(failure, `
    require('node:fs').renameSync = () => { throw new Error('Simulated config rename failure'); };
    require('node:module').syncBuiltinESMExports();
  `);
  const init = ['cli.mjs', 'init', 'press', 'Small Press', 'UTC'];
  const options = { env: { POSTBOX_DATA: data }, stdio: 'pipe' };

  assert.throws(() => execFileSync(process.execPath, ['--require', failure, ...init], options),
    /Simulated config rename failure/);
  assert.throws(() => statSync(data), { code: 'ENOENT' });
  execFileSync(process.execPath, init, options);
  assert.equal(statSync(join(data, 'owner.key')).mode & 0o077, 0);
  assert.throws(() => statSync(join(data, 'config.json.new')), { code: 'ENOENT' });
});

test('uses POSTBOX_DATA first and reopens a seeded legacy database via GROWTH_DATA', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'postbox-upgrade-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fresh = join(dir, 'fresh');
  const legacy = join(dir, 'legacy');
  const env = { POSTBOX_DATA: fresh, GROWTH_DATA: legacy, PORT: '0' };
  const run = (env, ...args) => execFileSync(process.execPath, ['cli.mjs', ...args], { env, stdio: 'pipe', timeout: 30_000 });

  run(env, 'init', '--demo');
  assert.ok(statSync(join(fresh, 'postbox.sqlite')).isFile());
  assert.throws(() => statSync(legacy), { code: 'ENOENT' });

  // Prepare an upgraded installation with data already at its original path.
  run({ GROWTH_DATA: legacy }, 'init', 'tide', 'Tide Atlas', 'UTC');
  const config = JSON.parse(readFileSync(join(legacy, 'config.json'), 'utf8'));
  const token = readFileSync(join(legacy, 'owner.key'), 'utf8').trim();
  config.brands = demoBrands;
  writeFileSync(join(legacy, 'config.json'), JSON.stringify(config));
  await seedDemo({ dbPath: join(legacy, 'growth.sqlite'), config, token });

  const child = spawn(process.execPath, ['cli.mjs', 'serve'], { env: { GROWTH_DATA: legacy, PORT: '0' } });
  try {
    const startup = AbortSignal.timeout(30_000);
    const [output] = await Promise.race([
      once(child.stdout, 'data', { signal: startup }),
      once(child, 'exit', { signal: startup }).then(([code]) => {
        throw new Error('Server stopped before listening, exit code ' + code);
      }),
    ]);
    const address = /Postbox is listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(output.toString())?.[1];
    assert.ok(address);
    const response = await fetch(address + '/api/v1/state', { headers: { Authorization: 'Bearer ' + token } });
    assert.equal(response.status, 200);
    const state = await response.json();
    assert.equal(state.instanceId, config.instanceId);
    assert.ok(state.drafts.length > 0);
    assert.throws(() => statSync(join(legacy, 'postbox.sqlite')), { code: 'ENOENT' });
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exit = once(child, 'exit');
      child.kill();
      await exit;
    }
  }

  const conflicting = join(legacy, 'postbox.sqlite');
  writeFileSync(conflicting, 'fixture', { flag: 'wx' });
  assert.throws(() => run({ POSTBOX_DATA: legacy }, 'serve'), /Both growth\.sqlite and postbox\.sqlite exist/);
  assert.ok(statSync(join(legacy, 'growth.sqlite')).isFile());
  assert.equal(readFileSync(conflicting, 'utf8'), 'fixture');
});

test('PostgreSQL startup fails closed without required settings or an explicit SQLite import', t => {
  const dir = mkdtempSync(join(tmpdir(), 'postbox-db-guard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const data = join(dir, 'data');
  const run = (env, ...args) => execFileSync(process.execPath, ['cli.mjs', ...args], {
    env: { POSTBOX_DATA: data, ...env }, stdio: 'pipe', timeout: 10_000,
  });
  assert.throws(() => run({ POSTBOX_REQUIRE_POSTGRES: '1' }, 'serve'), /requires PostgreSQL connection settings/);
  assert.throws(() => statSync(data), { code: 'ENOENT' });
  run({}, 'init', 'press', 'Small Press', 'UTC');
  const legacy = join(data, 'growth.sqlite');
  writeFileSync(legacy, '');
  assert.throws(() => run({ DATABASE_URL: 'invalid' }, 'serve'), /Run migrate-postgres/);
  assert.throws(() => run({ DATABASE_URL: 'invalid' }, 'migrate-postgres'), /SQLite source is missing the Postbox schema/);
  assert.throws(() => statSync(join(data, 'postgres.enabled')), { code: 'ENOENT' });
  assert.throws(() => statSync(join(data, 'postbox.sqlite')), { code: 'ENOENT' });
  writeFileSync(join(data, 'postgres.enabled'), 'postgresql\n');
  assert.throws(() => run({}, 'serve'), /requires its PostgreSQL connection settings/);
});

test('blank serve is claimed in place while offline config writes remain locked', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'postbox-claim-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const data = join(dir, 'data');
  const env = { POSTBOX_DATA: data, PORT: '0' };
  const child = spawn(process.execPath, ['cli.mjs', 'serve'], { env });
  const run = (...args) => execFileSync(process.execPath, ['cli.mjs', ...args], {
    env, stdio: 'pipe', timeout: 10_000,
  });

  try {
    const startup = AbortSignal.timeout(30_000);
    const [output] = await Promise.race([
      once(child.stdout, 'data', { signal: startup }),
      once(child, 'exit', { signal: startup }).then(([code]) => {
        throw new Error('Server stopped before listening, exit code ' + code);
      }),
    ]);
    const address = /Postbox is listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(output.toString())?.[1];
    assert.ok(address);
    const api = (path, options) => fetch(address + '/api/v1/' + path, options);
    const config = join(data, 'config.json');
    const pendingId = JSON.parse(readFileSync(config, 'utf8')).instanceId;
    assert.deepEqual(await (await api('setup/status')).json(), { required: true });
    assert.equal((await api('state')).status, 403);
    const code = run('setup-code').toString().trim();
    const claim = () => api('setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, id: 'press', name: 'Small Press', timezone: 'UTC' }),
    });
    const response = await claim();
    assert.equal(response.status, 200);
    const { token } = await response.json();
    assert.equal((await claim()).status, 409);
    const state = await api('state', { headers: { Authorization: 'Bearer ' + token } });
    assert.equal(state.status, 200);
    assert.equal((await state.json()).instanceId, pendingId);
    assert.throws(() => run('add', 'writer', 'editor', 'press'), /Cannot lock data directory/);
    assert.throws(() => run('setup-code'), /already set up/);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exit = once(child, 'exit');
      child.kill();
      await exit;
    }
  }
  run('add', 'writer', 'editor', 'press');
});
