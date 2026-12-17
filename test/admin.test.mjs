import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAdmin, issueSetupCode } from '../admin.mjs';
import { newInstance } from '../config.mjs';

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    Object.assign(this, { status, code });
  }
}

test('claims an instance once with a rotating, expiring setup code and persists valid brands', t => {
  const dir = mkdtempSync(join(tmpdir(), 'postbox-admin-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = newInstance([]);
  let now = 0;
  const clock = () => now;
  const admin = createAdmin({ dir, config, clock });
  const brand = { id: 'press', name: 'Small Press', timezone: 'UTC' };
  assert.equal(admin.claimed(), false);
  const oldCode = issueSetupCode(dir, config.instanceId, clock);
  const code = issueSetupCode(dir, config.instanceId, clock);
  assert.equal(statSync(join(dir, 'setup-code.json')).mode & 0o777, 0o600);
  assert.equal(readFileSync(join(dir, 'setup-code.json'), 'utf8').includes(code), false);
  assert.throws(() => admin.setup({ ...brand, code: oldCode }, HttpError), { status: 403 });
  now = 15 * 60_000;
  assert.throws(() => admin.setup({ ...brand, code }, HttpError), { status: 403 });

  const validCode = issueSetupCode(dir, config.instanceId, clock);
  for (const invalid of [{ id: ['press'] }, { name: ['Small Press'] }, { timezone: ['UTC'] }]) {
    assert.throws(() => admin.setup({ ...brand, ...invalid, code: validCode }, HttpError), { status: 400 });
  }
  const { token } = admin.setup({ ...brand, code: validCode }, HttpError);
  assert.equal(admin.claimed(), true);
  assert.throws(() => statSync(join(dir, 'setup-code.json')), { code: 'ENOENT' });
  assert.throws(() => statSync(join(dir, 'setup-code-attempts.json')), { code: 'ENOENT' });
  assert.equal(createHash('sha256').update(token).digest('hex') === config.users[0].tokenHash, true);
  assert.throws(() => admin.setup({ ...brand, code: validCode }, HttpError), { status: 409 });
  assert.throws(() => admin.saveBrand(brand, HttpError), { status: 409 });
  const second = { ...brand, id: 'studio', overview: false };
  assert.deepEqual(admin.saveBrand(second, HttpError).brand, second);
  admin.saveBrand({ ...second, edit: true, name: 'Small Studio' }, HttpError);
  const path = join(dir, 'config.json');
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const stored = readFileSync(path, 'utf8');
  assert.equal(stored.includes(token), false);
  assert.deepEqual(JSON.parse(stored), config);
  assert.equal(config.brands[1].name, 'Small Studio');
});

test('provider tokens use separate private files and can be replaced or removed', t => {
  const dir = mkdtempSync(join(tmpdir(), 'postbox-tokens-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const admin = createAdmin({ dir, config: newInstance([]) });
  assert.equal(admin.getToken('buffer', 'studio'), undefined);
  admin.setToken('buffer', 'studio', ' mock-token ', HttpError);
  assert.equal(statSync(join(dir, 'provider-tokens', 'buffer-studio')).mode & 0o777, 0o600);
  assert.equal(admin.getToken('buffer', 'studio'), 'mock-token');
  assert.equal(admin.getToken('metricool', 'studio'), undefined);
  admin.setToken('buffer', 'studio', 'replacement-fixture', HttpError);
  assert.equal(admin.getToken('buffer', 'studio'), 'replacement-fixture');
  admin.setToken('buffer', 'studio', null, HttpError);
  assert.equal(admin.getToken('buffer', 'studio'), undefined);
  assert.throws(() => admin.setToken('buffer', 'studio', 'bad\ntoken', HttpError), { status: 400 });
});

test('failed setup attempts persist across restart and a new code restores access', t => {
  const dir = mkdtempSync(join(tmpdir(), 'postbox-setup-attempts-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = newInstance([]);
  const brand = { id: 'press', name: 'Small Press', timezone: 'UTC' };
  const code = issueSetupCode(dir, config.instanceId);
  const wrong = { ...brand, code: 'wrong' };
  let admin = createAdmin({ dir, config });
  for (let attempt = 0; attempt < 5; attempt++) {
    assert.throws(() => admin.setup(wrong, HttpError), { status: 403 });
  }
  admin = createAdmin({ dir, config });
  assert.throws(() => admin.setup({ ...brand, code }, HttpError), { status: 429 });
  const replacement = issueSetupCode(dir, config.instanceId);
  assert.ok(admin.setup({ ...brand, code: replacement }, HttpError).token);
  assert.equal(admin.claimed(), true);
});
