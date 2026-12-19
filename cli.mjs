import { closeSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { once } from 'node:events';
import { createAdmin, isPending, issueSetupCode, writePrivate } from './admin.mjs';
import { demoBrands, newInstance, provision, validate } from './config.mjs';

process.umask(0o077);
const dir = process.env.POSTBOX_DATA || process.env.GROWTH_DATA || 'data';
const file = join(dir, 'config.json');
const postboxDb = join(dir, 'postbox.sqlite');
const legacyDb = join(dir, 'growth.sqlite');
const postgresMarker = join(dir, 'postgres.enabled');
const [command, ...args] = process.argv.slice(2);

function readConfig({ allowPending = false } = {}) {
  const config = JSON.parse(readFileSync(file, 'utf8'));
  if (!allowPending || !isPending(config)) validate(config);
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

function lockDirectory() {
  // Share the same lock across server startup and offline config/database writes.
  const lock = new DatabaseSync(join(dir, 'service.lock'));
  try {
    lock.exec('BEGIN EXCLUSIVE');
    return lock;
  } catch {
    lock.close();
    throw new Error('Cannot lock data directory. Is another Postbox process running?');
  }
}

function databasePath() {
  const legacyExists = lstatSync(legacyDb, { throwIfNoEntry: false });
  if (legacyExists && lstatSync(postboxDb, { throwIfNoEntry: false })) {
    throw new Error('Both growth.sqlite and postbox.sqlite exist in the data directory. Use a directory containing only the intended database.');
  }
  return legacyExists ? legacyDb : postboxDb;
}

function databaseUrl() {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  const passwordFile = process.env.POSTBOX_DB_PASSWORD_FILE;
  if (!passwordFile) {
    if (process.env.POSTBOX_REQUIRE_POSTGRES === '1') throw new Error('Postbox requires PostgreSQL connection settings.');
    return undefined;
  }
  try {
    const password = readFileSync(passwordFile, 'utf8').replace(/\r?\n$/, '');
    const { PGHOST, PGPORT, PGUSER, PGDATABASE } = process.env;
    const host = PGHOST ?? 'localhost';
    if (!password || !PGUSER || !PGDATABASE || !/^(?:[a-z0-9.-]+|\[[a-f0-9:]+\])$/i.test(host)
      || (PGPORT !== undefined && (!/^\d+$/.test(PGPORT) || Number(PGPORT) < 1 || Number(PGPORT) > 65535))) {
      throw new Error();
    }
    return `postgresql://${encodeURIComponent(PGUSER)}:${encodeURIComponent(password)}@${host}:${PGPORT ?? '5432'}/${encodeURIComponent(PGDATABASE)}`;
  } catch {
    throw new Error('Invalid PostgreSQL password file or connection settings.');
  }
}

function serverConfig() {
  if (lstatSync(file, { throwIfNoEntry: false })) return readConfig({ allowPending: true });
  const remnants = readdirSync(dir).some(name => name.startsWith('config.json') || name.endsWith('.key')
    || /^(?:growth|postbox)\.sqlite(?:$|-)/.test(name) || name === 'provider-tokens' || name.startsWith('inference.json')
    || name.startsWith('setup-code') || name.startsWith('workspaces.json') || name === 'postgres.enabled');
  if (remnants) throw new Error('Cannot set up Postbox because existing configuration or database files were found.');
  const config = newInstance([]);
  writePrivate(file, JSON.stringify(config, null, 2) + '\n');
  return config;
}

async function serve() {
  const { createApp } = await import('./server.mjs');
  const { StorageError } = await import('./database.mjs');
  const port = Number(process.env.PORT || 3080);
  const host = process.env.HOST || '127.0.0.1';
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid PORT');
  const url = databaseUrl();
  mkdirSync(dir, { mode: 0o700, recursive: true });
  const lock = lockDirectory();
  let app;
  try {
    const marked = lstatSync(postgresMarker, { throwIfNoEntry: false });
    if (marked && !url) throw new Error('This Postbox data directory requires its PostgreSQL connection settings.');
    const dbPath = databasePath();
    if (url && !marked && lstatSync(dbPath, { throwIfNoEntry: false })) {
      throw new Error('SQLite data exists. Run migrate-postgres before serving from PostgreSQL.');
    }
    const config = serverConfig();
    const admin = createAdmin({ dir, config });
    try {
      app = await createApp({
        dbPath, databaseUrl: url, requireExisting: !!marked, config, admin, dataDir: dir,
        onDisconnect() {
          // The session lock is gone. A fresh process must reconcile any in-flight drafts.
          console.error('PostgreSQL session lost. Restart Postbox to recover.');
          process.exit(1);
        },
      });
    } catch (error) {
      if (url && !(error instanceof StorageError)) throw new Error('Could not open the configured PostgreSQL database.');
      throw error;
    }
    if (url && !marked) writePrivate(postgresMarker, 'postgresql\n');
    app.server.listen(port, host);
    await once(app.server, 'listening');
    const address = app.server.address();
    const displayHost = address.family === 'IPv6' ? '[' + address.address + ']' : address.address;
    console.log('Postbox is listening at http://%s:%d', displayHost, address.port);
  } catch (error) {
    try {
      await app?.close();
    } catch {
      console.error('Could not close the Postbox database.');
    } finally {
      lock.close();
    }
    throw error;
  }
  const stop = () => {
    if (!app.server.listening) return;
    app.server.close(async () => {
      try {
        await app.close();
      } catch {
        console.error('Could not close the Postbox database.');
        process.exitCode = 1;
      } finally {
        lock.close();
      }
    });
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}

async function run() {
  if (command === 'init' && (args.length === 3 || (args.length === 1 && args[0] === '--demo'))) {
    const [id, name, timezone] = args;
    const demo = id === '--demo';
    if (demo && databaseUrl()) throw new Error('Demo setup requires SQLite.');
    const config = newInstance(demo ? demoBrands : [{ id, name, timezone }]);
    const token = provision(config, 'owner', 'owner', []);
    mkdirSync(dir, { mode: 0o700 });
    try {
      saveUser(config, 'owner', token);
    } catch (error) {
      // Remove only the directory this init created, and only if still empty.
      try { rmdirSync(dir); } catch { /* Preserve the original error. */ }
      throw error;
    }
    if (demo) {
      const { seedDemo } = await import('./demo.mjs');
      await seedDemo({ dbPath: postboxDb, config, token });
    }
  } else if (command === 'add' && args.length === 3) {
    const [name, role, ids] = args;
    const lock = lockDirectory();
    try {
      const config = readConfig();
      const token = provision(config, name, role, ids.split(','));
      saveUser(config, name, token);
    } finally {
      lock.close();
    }
  } else if (command === 'setup-code' && !args.length) {
    const config = readConfig({ allowPending: true });
    if (!isPending(config)) throw new Error('Postbox is already set up.');
    console.log(issueSetupCode(dir, config.instanceId));
  } else if (command === 'reset-owner' && !args.length) {
    const lock = lockDirectory();
    try {
      const config = readConfig();
      const owner = config.users.find(user => user.role === 'owner');
      config.users = config.users.filter(user => user !== owner);
      const token = provision(config, owner.name, owner.role, owner.brandIds);
      saveUser(config, owner.name + '-recovery', token);
    } finally {
      lock.close();
    }
  } else if (command === 'migrate-postgres' && !args.length) {
    const url = databaseUrl();
    if (!url) throw new Error('Configure a PostgreSQL database before migrating.');
    const lock = lockDirectory();
    try {
      if (lstatSync(postgresMarker, { throwIfNoEntry: false })) {
        throw new Error('This data directory is already configured for PostgreSQL.');
      }
      const dbPath = databasePath();
      if (!lstatSync(dbPath, { throwIfNoEntry: false })) throw new Error('No SQLite database found to migrate.');
      const { instanceId } = readConfig();
      const { importSqlite, StorageError } = await import('./database.mjs');
      try {
        await importSqlite({ dbPath, databaseUrl: url, instanceId });
      } catch (error) {
        if (error instanceof StorageError) throw error;
        throw new Error('SQLite import failed. Check the source database and confirm the PostgreSQL target is empty and reachable.');
      }
      writePrivate(postgresMarker, 'postgresql\n');
      console.log('Imported SQLite data into PostgreSQL.');
    } finally {
      lock.close();
    }
  } else if (command === 'serve' && !args.length) {
    await serve();
  } else {
    throw new Error('Usage: node cli.mjs init --demo | init <id> "<brand>" <timezone> | add <user> <role> <brandIds> | serve | setup-code | reset-owner | migrate-postgres');
  }
}

run().catch(error => {
  console.error(error instanceof SyntaxError ? 'Invalid JSON configuration' : error.message);
  process.exitCode = 1;
});
