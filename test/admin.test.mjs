import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAdmin, issueSetupCode } from '../admin.mjs';
import { newInstance, provision, validate } from '../config.mjs';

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

test('claim without brands survives reload and keeps all non-owner roles scoped', t => {
  const dir = mkdtempSync(join(tmpdir(), 'postbox-claim-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = newInstance([]);
  const admin = createAdmin({ dir, config });
  const code = issueSetupCode(dir, config.instanceId);
  assert.throws(() => admin.setup({ code, name: 'Incomplete' }, HttpError), { status: 400 });
  const { token } = admin.setup({ code }, HttpError);
  const saved = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'));
  validate(saved);
  assert.deepEqual(saved.brands, []);
  assert.ok(saved.users[0].tokenHash === createHash('sha256').update(token).digest('hex'));
  for (const role of ['editor', 'reader', 'agent']) {
    assert.throws(() => provision(structuredClone(saved), 'guest', role, []), /Invalid brand scope/);
  }
  const reopened = createAdmin({ dir, config: saved });
  assert.equal(reopened.claimed(), true);
  assert.throws(() => reopened.setup({ code }, HttpError), { status: 409 });
});

test('generated brand IDs cover numeric and Unicode names, collisions and stable edits', t => {
  const dir = mkdtempSync(join(tmpdir(), 'postbox-brand-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = newInstance([]);
  provision(config, 'owner', 'owner', []);
  const admin = createAdmin({ dir, config });
  const add = (name, more) => admin.saveBrand({ name, timezone: 'UTC', ...more }, HttpError).brand.id;
  assert.equal(add('123'), 'brand-123');
  assert.equal(add('海岸'), 'brand');
  assert.equal(add('Café'), 'cafe');
  assert.equal(add('Cafe'), 'cafe-2');
  assert.equal(add('a'.repeat(60)), 'a'.repeat(40));
  assert.equal(add('a'.repeat(60)), 'a'.repeat(38) + '-2');
  assert.equal(add('Harbour', { id: 'pier' }), 'pier');
  assert.equal(add('Port', { id: 'pier', edit: true }), 'pier');
  assert.throws(() => add('Duplicate', { id: 'pier' }), { status: 409 });
  assert.throws(() => add('Missing ID', { edit: true }), { status: 404 });
  assert.throws(() => add('   '), { status: 400 });
  validate(config);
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
