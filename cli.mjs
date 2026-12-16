import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { once } from 'node:events';
import { demoBrands, newInstance, provision, validate } from './config.mjs';

process.umask(0o077);
const dir = process.env.POSTBOX_DATA || process.env.GROWTH_DATA || 'data';
const file = join(dir, 'config.json');
const postboxDb = join(dir, 'postbox.sqlite');
const legacyDb = join(dir, 'growth.sqlite');
const [command, ...args] = process.argv.slice(2);

function readConfig() {
  const config = JSON.parse(readFileSync(file, 'utf8'));
  validate(config);
  return config;
}

function writeNewFile(path, contents, created) {
  const fd = openSync(path, 'wx', 0o600);
  created.push(path);
  try {
    writeFileSync(fd, contents);
  } finally {
    closeSync(fd);
  }
}

function saveUser(config, name, token) {
  const key = join(dir, name + '.key');
  const tmp = file + '.new';
  const created = [];
  try {
    writeNewFile(key, token + '\n', created);
    writeNewFile(tmp, JSON.stringify(config, null, 2) + '\n', created);
    renameSync(tmp, file);
  } catch (error) {
    let cleanupFailed = false;
    for (const path of created.reverse()) {
      try {
        unlinkSync(path);
      } catch (cleanupError) {
        cleanupFailed ||= cleanupError.code !== 'ENOENT';
      }
    }
    if (cleanupFailed) throw new Error(`${error.message}. Could not remove all newly created files.`, { cause: error });
    throw error;
  }
  console.log('Move the new access key from %s to a password manager. Restart after config changes.', key);
}

async function run() {
  if (command === 'init' && (args.length === 3 || (args.length === 1 && args[0] === '--demo'))) {
    const [id, name, timezone] = args;
    const demo = id === '--demo';
    const config = newInstance(demo ? demoBrands : [{ id, name, timezone }]);
    const { seedDemo } = await import('./demo.mjs');
    const token = provision(config, 'owner', 'owner', []);
    mkdirSync(dir, { mode: 0o700 });
    try {
      saveUser(config, 'owner', token);
    } catch (error) {
      // Remove only the directory this init created, and only if still empty.
      try { rmdirSync(dir); } catch { /* Preserve the original error. */ }
      throw error;
    }
    if (demo) await seedDemo({ dbPath: postboxDb, config, token });
  } else if (command === 'add' && args.length === 3) {
    const [name, role, ids] = args;
    const config = readConfig();
    const token = provision(config, name, role, ids.split(','));
    saveUser(config, name, token);
  } else if (command === 'serve' && !args.length) {
    const { createApp } = await import('./server.mjs');
    const port = Number(process.env.PORT || 3080);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid PORT');
    const config = readConfig();
    // Only one process may recover in-flight Buffer requests. SQLite releases
    // this separate file lock automatically even when a process crashes.
    const lock = new DatabaseSync(join(dir, 'service.lock'));
    try {
      lock.exec('BEGIN EXCLUSIVE');
    } catch {
      lock.close();
      throw new Error('Cannot lock data directory. Is another Postbox process running?');
    }
    let app;
    try {
      const legacyExists = lstatSync(legacyDb, { throwIfNoEntry: false });
      if (legacyExists && lstatSync(postboxDb, { throwIfNoEntry: false })) {
        throw new Error('Both growth.sqlite and postbox.sqlite exist in the data directory. Use a directory containing only the intended database.');
      }
      app = createApp({ dbPath: legacyExists ? legacyDb : postboxDb, config });
    } catch (error) {
      lock.close();
      throw error;
    }
    app.server.listen(port, '127.0.0.1');
    await once(app.server, 'listening');
    console.log('Postbox is listening at http://127.0.0.1:%d', app.server.address().port);
    const stop = () => app.server.close(() => {
      app.close();
      lock.close();
    });
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
  } else {
    throw new Error('Usage: node cli.mjs init --demo | init <id> "<brand>" <timezone> | add <user> <role> <brandIds> | serve');
  }
}

run().catch(error => {
  console.error(error instanceof SyntaxError ? 'Invalid JSON configuration' : error.message);
  process.exitCode = 1;
});
