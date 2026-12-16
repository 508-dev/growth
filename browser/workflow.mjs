import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { demoBrands, newInstance, provision } from '../config.mjs';
import { seedDemo } from '../demo.mjs';
import { createApp } from '../server.mjs';

test('owner plans, approves and hands off a manual idea in the browser', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'growth-browser-'));
  const config = newInstance(demoBrands);
  const token = provision(config, 'owner', 'owner', []);
  const dbPath = join(dir, 'test.sqlite');
  const now = new Date('2030-06-03T17:00:00Z');
  await seedDemo({ config, dbPath, token, now });
  const app = createApp({ config, dbPath, clock: () => now });
  t.after(async () => {
    await new Promise(resolve => app.server.close(resolve));
    app.close();
    await rm(dir, { recursive: true });
  });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 1440, height: 1024 },
    locale: 'en-US', timezoneId: 'Asia/Tokyo',
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  await page.clock.setFixedTime(now);
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const capture = async name => {
    if (process.env.GROWTH_SCREENSHOTS === '1') {
      await page.screenshot({ path: 'docs/images/' + name + '.png', animations: 'disabled' });
    }
  };
  await page.goto('http://127.0.0.1:' + app.server.address().port);
  await page.fill('#token', token);
  await page.click('#signin-form button');
  await page.waitForSelector('#queue .card');
  await page.click('#week-title');
  await capture('week');
  await page.click('#agenda .gap');
  assert.equal(await page.inputValue('#idea-brand'), 'fern');
  await page.click('#close-drawer');
  await page.click('#reminders .due-reminder');
  assert.match(await page.locator(':focus').innerText(), /Fare alert/);
  await page.selectOption('#brand-filter', 'tide');
  assert.equal(await page.locator('#queue .card').count(), 4);
  await page.click('#new-idea');
  assert.equal(await page.inputValue('#idea-brand'), 'tide');
  await page.fill('#idea-title', 'Islands by night');
  await page.fill('#idea-body', 'Interview the crew of the last ferry.');
  await page.click('#drawer-form button');
  await page.selectOption('#draft-channel', 'linkedin');
  const copy = 'Meet the crew who keep the islands connected long after sunset.';
  await page.fill('#draft-text', copy);
  await page.click('#drawer-form button');
  const act = async (name, input) => {
    await page.click('[data-action="' + name + '"]');
    if (input) await input();
    await page.click('#drawer-form button');
    await page.locator('#drawer-form button').waitFor({ state: 'detached' });
    assert.equal(await page.textContent('#drawer-error'), '');
  };
  await act('submit');
  await act('approve');
  await act('schedule', () => page.fill('#scheduled-at', '2030-06-06T19:30'));
  await page.getByRole('button', { name: 'Copy draft' }).click();
  await page.getByText('Copied', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), copy);
  await act('handoff');
  await page.locator('#drawer').getByText('Handed off', { exact: true }).waitFor();
  await page.click('summary');
  await capture('handoff');
  await page.click('#close-drawer');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.click('#refresh');
  await page.locator('#queue').getByText('Handed off', { exact: true }).waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await capture('mobile');
  await page.click('#sign-out');
  assert.equal(await page.textContent('#queue'), '');
  assert.deepEqual(errors, []);
});
