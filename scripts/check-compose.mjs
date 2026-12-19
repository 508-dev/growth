// Only these uniquely named, disposable projects are stopped and removed.
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { setTimeout as pause } from 'node:timers/promises';
import { chromium } from 'playwright-core';

const source = 'postbox-test-' + randomUUID();
let project = source;
const env = { ...process.env, POSTBOX_IMAGE: 'postbox:' + project, POSTBOX_PORT: '0', POSTBOX_PEERS_FILE: '' };
function transfer(args, input) {
  return execFileSync('docker', ['compose', '-p', project, '-f', 'compose.yaml', ...args],
    { env, input, stdio: ['pipe', 'pipe', 'inherit'], timeout: 180_000, maxBuffer: 8 * 1024 * 1024 });
}
function compose(...args) {
  return execFileSync('docker', ['compose', '-p', project, '-f', 'compose.yaml', ...args],
    { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: 180_000 }).trim();
}
const exec = (...args) => compose('exec', '-T', 'app', ...args);
const appUrl = () => 'http://' + compose('port', 'app', '3080');
async function ready() {
  for (let retries = 0; retries < 60; retries++) {
    try {
      const res = await fetch(appUrl() + '/api/v1/health', { signal: AbortSignal.timeout(2000) });
      if (res.ok) return;
    } catch { /* Server may be restarting. */ }
    await pause(1000);
  }
  throw new Error('Compose app unavailable.');
}

let browser;
try {
  compose('build', 'app');
  compose('up', '--wait', '--wait-timeout', '65', '--pull', 'never');
  await ready();
  assert.equal(exec('id', '-u'), '1000');
  const code = exec('node', 'cli.mjs', 'setup-code');
  browser = await chromium.launch();
  const page = await browser.newPage({
    viewport: { width: 1440, height: 1024 }, timezoneId: 'Asia/Tokyo',
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const capture = async name => {
    if (process.env.POSTBOX_SCREENSHOTS === '1') {
      await page.screenshot({ path: 'docs/images/' + name + '.png', animations: 'disabled' });
    }
  };
  const click = selector => page.click(selector);
  const fill = (selector, text) => page.fill(selector, text);
  const wait = selector => page.waitForSelector(selector);
  const save = () => click('#drawer-form button.primary');
  await page.goto(appUrl());
  await click('#setup-copy-command');
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'docker compose exec app node cli.mjs setup-code');
  await click('#setup-copy-native-command');
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'node cli.mjs setup-code');
  assert.equal(await page.locator('#setup-form input').count(), 1);
  assert.doesNotMatch(await page.innerText('#setup'), /brand/i);
  await capture('setup');
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.screenshot({ ...(process.env.POSTBOX_SCREENSHOTS === '1' ? { path: 'docs/images/setup-mobile.png' } : {}), fullPage: true });
  await page.setViewportSize({ width: 1440, height: 1024 });
  await fill('#setup-code', code);
  await click('#setup-form button');
  await wait('#setup-reveal');
  const owner = await page.inputValue('#setup-token');
  assert.ok(owner.length > 32);
  if (process.env.POSTBOX_SCREENSHOTS === '1') {
    await page.screenshot({ path: 'docs/images/setup-token.png', mask: [page.locator('#setup-token')], maskColor: '#dcd4c8' });
  }
  assert.ok(await page.isDisabled('#setup-finish'));
  await page.check('#setup-saved');
  await click('#setup-finish');
  await wait('#setup-skip');
  assert.ok(!(await page.inputValue('#setup-token')));
  assert.equal(await page.locator('#settings-brand-id').count(), 0);
  assert.equal(await page.inputValue('#settings-brand-timezone'), 'Asia/Tokyo');
  await capture('setup-brand');
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await capture('setup-brand-mobile');
  await click('#setup-skip');
  await wait('#first-brand');
  await page.setViewportSize({ width: 1440, height: 1024 });
  await capture('setup-empty');
  await click('#sign-out');
  compose('restart', 'app');
  await ready();
  await page.goto(appUrl());
  await fill('#token', owner);
  await click('#signin-form button');
  await wait('#first-brand');
  assert.ok(await page.isHidden('#new-idea'));
  assert.ok(await page.isHidden('#setup'));
  await click('#first-brand');
  assert.ok(await page.isHidden('#settings-brand-id'));
  await fill('#settings-brand-name', 'Tide Atlas');
  await fill('#settings-brand-timezone', 'America/Los_Angeles');
  await save();
  await click('[data-edit-brand="tide-atlas"]');
  await click('#drawer-form details summary');
  assert.equal(await page.inputValue('#settings-brand-id'), 'tide-atlas');
  assert.ok(await page.locator('#settings-brand-id').evaluate(input => input.readOnly));
  await capture('brand-advanced');
  await click('#close-drawer');
  await click('#settings');
  await click('#add-brand');
  await fill('#settings-brand-name', 'Fern Studio');
  await fill('#settings-brand-timezone', 'Europe/London');
  await page.uncheck('#settings-brand-overview');
  await save();
  await click('[data-edit-brand="fern-studio"]');
  await fill('#settings-brand-name', 'Fern & Fold');
  await save();
  await page.getByText('Fern & Fold saved.').waitFor();
  await capture('brands');
  await click('#close-drawer');
  await click('#manage-channels');
  for (const provider of ['buffer', 'metricool']) {
    await click('#add-account');
    await page.selectOption('#account-provider', provider);
    await click('.account-fields > summary');
    await fill('#account-id', provider);
    await fill('#account-name', provider === 'buffer' ? 'Coastal routes' : 'Print studio');
    await fill('#account-remote-id', provider === 'buffer' ? 'fixture-org' : '123');
    await save();
    const control = '[data-account-token="' + provider + '"]';
    await click(control);
    if (provider === 'buffer') await capture('provider-token');
    await fill('#provider-token', randomUUID());
    await save();
    await page.getByText('Server token saved.').waitFor();
    await click(control);
    assert.ok(!(await page.inputValue('#provider-token')));
    await click('#clear-provider-token');
    await save();
    await page.getByText('Server token cleared.').waitFor();
  }
  console.log('Claimed owner, created and edited separate brand, saved and cleared both token types.');
  await click('#close-drawer');
  await click('#new-idea');
  await fill('#idea-title', 'A weekend at the pier');
  await save();
  await page.selectOption('#draft-channel', 'linkedin');
  await fill('#draft-text', 'See the new morning sailing schedule.');
  await save();
  for (const action of ['submit', 'approve', 'schedule']) {
    await click('[data-action="' + action + '"]');
    if (action === 'schedule') await fill('#scheduled-at', new Date(Date.now() + 86400000).toISOString().slice(0,16));
    await save();
    await page.locator('#drawer-form button.primary').waitFor({ state: 'detached' });
  }
  assert.deepEqual(errors, []);
  const state = async () => {
    const response = await fetch(appUrl() + '/api/v1/state', { headers: { Authorization: 'Bearer ' + owner } });
    assert.equal(response.status, 200);
    return response.json();
  };
  const before = await state();
  assert.equal(before.drafts[0].status, 'scheduled');
  assert.equal(before.accounts.length, 2);
  compose('restart', 'db');
  await ready();
  assert.deepEqual((await state()).drafts, before.drafts);
  compose('down');
  compose('up', '--wait', '--wait-timeout', '65', '--pull', 'never');
  await ready();
  const after = await state();
  assert.equal(after.instanceId, before.instanceId);
  assert.deepEqual(after.brands, before.brands);
  assert.deepEqual(after.drafts, before.drafts);
  assert.deepEqual(after.accounts, before.accounts);
  console.log('PostgreSQL restart and container recreation preserved the claimed instance and scheduled copy.');
  compose('stop', 'app');
  const dump = transfer(['exec', '-T', 'db', 'pg_dump', '-U', 'postbox', '-Fc', 'postbox']);
  const tar = ['run', '--rm', '--no-deps', '-T', 'app', 'tar'];
  const config = transfer([...tar, '-cf', '-', '-C', '/data', '.']);
  compose('down', '--volumes');
  project = source + '-restored';
  compose('up', '--wait', '--pull', 'never', 'db');
  transfer(['exec', '-T', 'db', 'pg_restore', '-U', 'postbox', '--exit-on-error', '--no-owner', '-d', 'postbox'], dump);
  transfer([...tar, '-xf', '-', '-C', '/data'], config);
  compose('up', '--no-build', '--wait', '--pull', 'never');
  await ready();
  const restored = await state();
  for (const key of ['instanceId', 'drafts', 'brands', 'accounts']) assert.deepEqual(restored[key], before[key]);
  console.log('Restored PostgreSQL and private configuration into a fresh project with original owner access.');
} finally {
  await browser?.close();
  compose('down', '--volumes');
  try { execFileSync('docker', ['image', 'rm', env.POSTBOX_IMAGE], { stdio: 'ignore' }); } catch { /* Build may have failed. */ }
}
