// Use a new database container and an ephemeral host port on each test run.
import { randomBytes, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';

const image = readFileSync(new URL('../compose.yaml', import.meta.url), 'utf8')
  .match(/^    image: (postgres:[^\s]+)$/m)[1];
const name = 'postbox-pg-test-' + randomUUID();
const password = randomBytes(24).toString('hex');
const docker = (...args) => execFileSync('docker', args, {
  env: { ...process.env, POSTGRES_PASSWORD: password }, encoding: 'utf8', timeout: 180000,
}).trim();

docker('run', '--rm', '-d', '--name', name, '-e', 'POSTGRES_PASSWORD', '-p', '127.0.0.1::5432', image);
try {
  const address = docker('port', name, '5432/tcp');
  for (let i = 0; ; i++) {
    try {
      docker('exec', name, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres');
      break;
    } catch (error) {
      if (i > 45) throw error;
      await pause(1000);
    }
  }
  const url = 'postgresql://postgres:' + password + '@' + address + '/postgres';
  execFileSync(process.execPath, ['--test', 'test/database.test.mjs'], {
    env: { ...process.env, POSTBOX_TEST_DATABASE_URL: url }, stdio: 'inherit', timeout: 60000,
  });
  docker('exec', name, 'createdb', '-U', 'postgres', 'upgrade');
  const scratch = mkdtempSync(join(tmpdir(), 'postbox-import-'));
  try {
    const dir = join(scratch, 'data');
    const env = { POSTBOX_DATA: dir };
    execFileSync(process.execPath, ['cli.mjs', 'init', '--demo'], { env });
    env.DATABASE_URL = new URL('/upgrade', url).href;
    const migrate = () => execFileSync(process.execPath, ['cli.mjs', 'migrate-postgres'], { env, stdio: 'pipe' });
    migrate();
    assert.equal(readFileSync(join(dir, 'postgres.enabled'), 'utf8').trim(), 'postgresql');
    assert.equal(docker('exec', name, 'psql', '-U', 'postgres', '-d', 'upgrade', '-Atc',
      "SELECT EXISTS (SELECT 1 FROM drafts WHERE status = 'scheduled')"), 't');
    assert.throws(migrate, /already configured for PostgreSQL/);
    console.log('CLI migrated a seeded SQLite installation and refused repeat import.');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  // Isolate browser fixtures (including two concurrent instances) from the import test.
  for (let i = 1; i <= 11; i++) docker('exec', name, 'createdb', '-U', 'postgres', 'browser_' + i);
  execFileSync(process.execPath, ['--test', 'browser/workflow.mjs'], {
    env: { ...process.env, POSTBOX_BROWSER_CLUSTER: url }, stdio: 'inherit', timeout: 180000,
  });
} finally {
  docker('stop', '--time', '5', name);
}
