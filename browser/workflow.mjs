import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { demoBrands, newInstance, provision } from '../config.mjs';
import { seedDemo } from '../demo.mjs';
import { createApp } from '../server.mjs';
import { createAdmin, issueSetupCode } from '../admin.mjs';
import { discoverNative, publishNative } from '../native.mjs';

let fixtureNumber = 0;

async function desk(t, { unclaimed = false, workspaceRequest, sendBuffer, discover, publish, inferenceFetch = () => assert.fail("Unexpected inference call"), separate = false, timers = false, brands = demoBrands } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'postbox-browser-'));
  const config = newInstance(unclaimed ? [] : structuredClone(brands));
  if (separate) config.brands[0].overview = false;
  if (sendBuffer && !discover) config.brands[0].buffer = { threads: 'test-channel' };
  const token = !unclaimed && provision(config, 'owner', 'owner', []);
  const reader = !unclaimed && provision(config, 'peer', 'reader', ['tide']);
  const editor = !unclaimed && provision(config, 'robin', 'editor', ['tide']);
  const dbPath = join(dir, 'test.sqlite');
  const databaseUrl = process.env.POSTBOX_BROWSER_CLUSTER
    ? new URL('/browser_' + ++fixtureNumber, process.env.POSTBOX_BROWSER_CLUSTER).href : undefined;
  const now = new Date('2030-06-03T17:00:00Z');
  if (!unclaimed) await seedDemo({ config, dbPath, databaseUrl, token, now });
  const admin = createAdmin({ dir, config });
  const app = await createApp({ config, admin, dataDir: dir, workspaceRequest, inferenceFetch, dbPath, databaseUrl, sendBuffer, discover, publish, clock: () => now });
  let browser;
  t.after(async () => {
    await browser?.close();
    await new Promise(resolve => app.server.close(resolve));
    await app.close();
    await rm(dir, { recursive: true });
  });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  browser = await chromium.launch();
  const page = await browser.newPage({
    viewport: { width: 1440, height: 1024 },
    locale: 'en-US', timezoneId: 'Asia/Tokyo',
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  if (timers) await page.clock.install({ time: now });
  else await page.clock.setFixedTime(now);
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const capture = async name => {
    if ((process.env.POSTBOX_SCREENSHOTS ?? process.env.GROWTH_SCREENSHOTS) === '1') {
      await page.screenshot({ path: 'docs/images/' + name + '.png', animations: 'disabled', fullPage: name === 'reminders' });
    }
  };
  await page.goto('http://127.0.0.1:' + app.server.address().port);
  assert.equal(await page.title(), 'Postbox · Social calendar');
  assert.equal((await page.innerText('.wordmark')).trim(), 'Postbox');
  assert.equal(await page.getAttribute('link[rel="icon"]', 'href'), '/postbox.svg');
  assert.ok(await page.locator('.wordmark img').evaluate(img => img.naturalWidth > 0));
  t.after(() => assert.deepEqual(errors, []));
  if (unclaimed) return { page, code: issueSetupCode(dir, config.instanceId) };
  await page.fill('#token', token);
  await page.click('#signin-form button');
  await page.waitForSelector('#queue .card');
  return { page, now, capture, token, reader, editor, dir };
}

test('claim with a code alone, save the token and add a first brand without an ID', async t => {
  const { page, code } = await desk(t, { unclaimed: true });
  await page.fill('#setup-code', code);
  const claim = page.waitForRequest('**/api/v1/setup');
  await page.click('#setup-form button');
  assert.deepEqual(Object.keys((await claim).postDataJSON()), ['code']);
  await page.waitForSelector('#setup-token');
  assert.ok(await page.isDisabled('#setup-finish'));
  await page.check('#setup-saved');
  await page.click('#setup-finish');
  await page.waitForSelector('#setup-skip');
  assert.ok(!(await page.inputValue('#setup-token')));
  await page.fill('#settings-brand-name', '123');
  await page.fill('#settings-brand-timezone', 'Invalid/Zone');
  await page.click('#drawer-form button.primary');
  await page.getByText('Invalid brand timezone').waitFor();
  await page.fill('#settings-brand-timezone', 'Asia/Taipei');
  await page.click('#drawer-form button.primary');
  await page.waitForSelector('#new-idea:enabled');
  assert.equal(await page.inputValue('#brand-filter'), 'brand-123');
  await page.click('#new-idea');
  assert.equal(await page.inputValue('#idea-brand'), 'brand-123');
});

test('owner sees only the remote brands permitted by the peer reader', async t => {
  // Local brands are visible in the invitation form. Give the two instances
  // different labels so the assertions below identify only remote records.
  const home = await desk(t, { brands: [
    { ...demoBrands[0], name: 'River House' }, { ...demoBrands[1], name: 'West Pier' },
  ] });
  const peer = await desk(t);
  const file = join(home.dir, 'peers.json');
  const previous = process.env.POSTBOX_PEERS_FILE;
  t.after(() => {
    if (previous === undefined) delete process.env.POSTBOX_PEERS_FILE;
    else process.env.POSTBOX_PEERS_FILE = previous;
  });
  process.env.POSTBOX_PEERS_FILE = file;
  const origin = peer.page.url();
  await writeFile(file, JSON.stringify([
    { name: 'Harbour studio', origin, token: peer.reader },
    { name: 'Mountain studio', origin, token: home.reader },
  ]), { mode: 0o600 });
  const { page, capture } = home;
  await page.click('#settings');
  await page.click('#federation');
  await page.getByText(/Summary unavailable/).waitFor();
  const panel = await page.innerText('#drawer-object');
  assert.match(panel, /West Pier/);
  assert.match(panel, /Tide Atlas/);
  assert.doesNotMatch(panel, /Fern & Fold/);
  assert.ok(!panel.includes(peer.reader));
  await page.getByText(/Summary unavailable/).scrollIntoViewIfNeeded();
  await capture('federation');
});

test('owner plans, approves and hands off a manual idea in the browser', async t => {
  const { page, capture } = await desk(t);
  assert.equal(await page.innerText('#week-title'), 'Weekly planner');
  await page.click('.wordmark');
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
  await page.click('#drawer-form button.primary');
  await page.selectOption('#draft-channel', 'linkedin');
  const copy = 'Meet the crew who keep the islands connected long after sunset.';
  await page.fill('#draft-text', copy);
  await page.click('#drawer-form button.primary');
  const act = async (name, input) => {
    await page.click('[data-action="' + name + '"]');
    if (input) await input();
    await page.click('#drawer-form button.primary');
    await page.locator('#drawer-form button.primary').waitFor({ state: 'detached' });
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
  await page.click('.history summary');
  await capture('handoff');
  await page.click('#close-drawer');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.click('#refresh');
  await page.locator('#queue').getByText('Handed off', { exact: true }).waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await capture('mobile');
  await page.click('#sign-out');
  assert.equal(await page.inputValue('#token'), '');
  await capture('signin');
  assert.equal(await page.textContent('#queue'), '');
});

test('an uncertain Buffer draft stays actionable after its fare expires', async t => {
  const previous = process.env.BUFFER_TOKEN;
  process.env.BUFFER_TOKEN = 'fictional-test-token';
  t.after(() => {
    if (previous === undefined) delete process.env.BUFFER_TOKEN;
    else process.env.BUFFER_TOKEN = previous;
  });
  let attempts = 0;
  const message = 'Check Buffer before retrying.';
  const { page, now, capture } = await desk(t, { sendBuffer: async () => {
    attempts++;
    return { status: 'uncertain', message };
  } });
  await page.selectOption('#brand-filter', 'tide');
  await page.locator('#queue .card').first().click();
  assert.match(await page.innerText('#drawer-object'), /expires/i);
  await page.click('[data-action="buffer"]');
  await page.click('#drawer-form button.primary');
  await page.getByText(message, { exact: true }).waitFor();
  await page.click('#close-drawer');
  assert.equal(await page.locator('#agenda .day').first().locator('.gap').count(), 0);
  now.setUTCHours(now.getUTCHours() + 16);
  await page.click('#refresh');
  await page.locator('#queue .card').first().getByText('Expired').waitFor();
  assert.match(await page.innerText('#reminders'), /reconcil|buffer/i);
  await page.locator('#queue .card').first().click();
  await page.click('[data-action="resolve"]');
  await page.selectOption('#buffer-found', 'yes');
  await capture('reconcile');
  await page.click('#drawer-form button.primary');
  await page.locator('#drawer').getByText('Buffer draft', { exact: true }).waitFor();
  assert.equal(attempts, 1);
});

test('overview excludes busy brands until deliberately selected', async t => {
  const { page, capture, token } = await desk(t, { separate: true });
  const filter = page.locator('#brand-filter');
  const queue = page.locator('#queue .card');
  assert.equal(await filter.inputValue(), '@overview');
  assert.equal(await queue.count(), 3);
  for (const id of ['agenda', 'ideas', 'queue']) {
    assert.doesNotMatch(await page.innerText('#' + id), /Tide Atlas|Fare alert/);
  }
  assert.equal(await page.locator('#reminders').isVisible(), false);
  await page.click('#week-title');
  await capture('overview');
  await page.click('#new-idea');
  assert.equal(await page.inputValue('#idea-brand'), 'fern');
  await page.click('#close-drawer');
  await filter.selectOption('tide');
  assert.equal(await queue.count(), 4);
  assert.match(await page.innerText('#reminders'), /due for handoff/);
  await Promise.all([page.waitForResponse('**/api/v1/state'), page.click('#refresh')]);
  await page.waitForLoadState('networkidle');
  assert.equal(await filter.inputValue(), 'tide');
  await capture('separate');
  await filter.selectOption('@overview');
  await page.click('#view-all-brands');
  assert.equal(await filter.inputValue(), '@all');
  assert.equal(await queue.count(), 7);
  await page.click('#sign-out');
  await page.fill('#token', token);
  await page.click('#signin-form button');
  await page.waitForSelector('#queue .card');
  assert.equal(await filter.inputValue(), '@overview');
});

test('configure accounts and hand an approved draft to the chosen Buffer channel', async t => {
  const env = 'POSTBOX_BUFFER_HARBOUR';
  const previous = process.env[env];
  process.env[env] = 'mock-harbour';
  t.after(() => {
    if (previous === undefined) delete process.env[env];
    else process.env[env] = previous;
  });
  const sent = [];
  const { page, capture } = await desk(t, {
    discover: async ({ provider, remoteId, token }) => {
      if (provider === 'metricool') {
        if (token !== 'fixture-' + remoteId) throw new Error('Wrong profile');
        return [{ id: remoteId + '0', name: remoteId === '123' ? 'Print shop' : 'Harbour walks', network: null }];
      }
      if (remoteId !== 'org-harbour') throw new Error('Unavailable');
      return [{ id: 'bay', name: '@tideatlas', network: 'threads' }];
    },
    sendBuffer: async input => {
      sent.push(input);
      return { status: 'success', id: 'example-581' };
    },
  });
  await page.click('#manage-channels');
  const confirm = () => page.click('#drawer-form button.primary');
  async function add(provider, id, name, remoteId) {
    await page.click('#add-account');
    await page.selectOption('#account-provider', provider);
    await page.click('.account-fields > summary');
    await page.fill('#account-id', id);
    await page.fill('#account-name', name);
    await page.fill('#account-remote-id', remoteId);
    const variable = 'POSTBOX_' + provider.toUpperCase() + '_' + id.toUpperCase();
    assert.ok((await page.innerText('#account-env-guide')).includes(variable));
    await confirm();
    await page.waitForSelector('#add-account');
    assert.ok((await page.textContent('#drawer-object')).includes(variable));
  }
  await add('buffer', 'harbour', 'Harbour desk', 'org-harbour');
  for (const [id, name, remoteId, brand] of [
    ['print', 'Print studio', '123', 'fern'], ['walks', 'Walking tours', '456', 'tide'],
  ]) {
    await add('metricool', id, name, remoteId);
    await page.click('[data-account-token="' + id + '"]');
    await page.fill('#provider-token', 'fixture-' + remoteId);
    await confirm();
    await page.getByText('Server token saved.').waitFor();
    await page.click('[data-discover-account="' + id + '"]');
    await page.locator('#drawer-object .notice').filter({ hasText: /Discovered/ }).waitFor();
    await page.click('#add-destination');
    await page.selectOption('#destination-brand', brand);
    await page.fill('#destination-name', name + ' posts');
    await page.selectOption('#destination-network', 'linkedin');
    await page.selectOption('#destination-account', id);
    assert.deepEqual(await page.locator('#destination-target option').evaluateAll(
      options => options.map(option => option.value)), ['', remoteId + '0']);
    await page.selectOption('#destination-target', remoteId + '0');
    await page.getByText(/Manual handoff only\./).first().waitFor();
    if (brand === 'tide') await capture('metricool');
    await confirm();
    await page.waitForSelector('#add-destination');
  }
  const other = 'POSTBOX_BUFFER_ISLANDS';
  const previousOther = process.env[other];
  process.env[other] = 'mock-islands';
  t.after(() => {
    if (previousOther === undefined) delete process.env[other];
    else process.env[other] = previousOther;
  });
  await add('buffer', 'islands', 'Island desk', 'org-islands');
  await page.click('[data-discover-account="islands"]');
  await page.locator('#drawer-error').filter({ hasText: /Discovery failed/ }).waitFor();
  await page.waitForFunction(() => {
    const { top, bottom } = document.getElementById('drawer-error').getBoundingClientRect();
    return top >= 0 && bottom <= innerHeight;
  });
  await page.click('[data-discover-account="harbour"]');
  await page.locator('#drawer-object .notice').filter({ hasText: /Discovered/ }).waitFor();
  await page.click('#add-destination');
  await page.fill('#destination-name', 'Ferry updates');
  await page.selectOption('#destination-network', 'threads');
  await page.selectOption('#destination-account', 'harbour');
  await page.selectOption('#destination-target', 'bay');
  await confirm();
  await page.waitForSelector('#add-destination');
  await page.locator('#drawer').evaluate(element => { element.scrollTop = 0; });
  await capture('accounts');
  await page.click('#close-drawer');
  await page.locator('#ideas .card').filter({ hasText: 'Fare alert' }).click();
  assert.match(await page.innerText('#draft-channel'), /Walking tours posts.*Metricool manual.*Harbour walks/);
  assert.doesNotMatch(await page.innerText('#draft-channel'), /Print studio posts/);
  const option = page.locator('#draft-channel option').filter({ hasText: 'Ferry updates' });
  await page.selectOption('#draft-channel', await option.getAttribute('value'));
  await page.fill('#draft-text', `Northbay for the weekend? The midweek ferry is back at $84 round trip. ⛴️

Take the early boat for a whole day on the coast. From the pier, follow the blue trail past the old lighthouse to the sheltered beach. Pack a picnic and leave time for a stop at the market on the way back.

The fare covers a passenger ticket in both directions. Check seats, departure dates and the last return sailing before you book. Fares may change as the boat fills up.

Bookmark this route for your next coastal getaway.`);
  assert.match(await page.innerText('#draft-text-count'), /1 over the limit/);
  await confirm();
  const act = async action => {
    await page.click('[data-action="' + action + '"]');
    await confirm();
    await page.locator('#drawer-form button.primary').waitFor({ state: 'detached' });
  };
  await act('submit');
  assert.equal(await page.isDisabled('[data-action="approve"]'), true);
  await capture('limit');
  await page.click('[data-action="edit"]');
  await page.fill('#edit-text', 'Northbay ferry · midweek fares are back. Check seats before booking.');
  await confirm();
  await act('submit');
  await act('approve');
  await page.click('[data-action="buffer"]');
  await capture('buffer');
  await confirm();
  await page.getByText(/Buffer draft ID.*example-581/).waitFor();
  await capture('saved');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].channelId, 'bay');
  assert.equal(sent[0].network, 'threads');
});

test('the composer counts links per destination and preserves the original copy', async t => {
  const { page, capture } = await desk(t);
  await page.click('#manage-channels');
  await page.click('#add-destination');
  await page.fill('#destination-name', 'Coast journal');
  await page.selectOption('#destination-network', 'bluesky');
  await page.click('#drawer-form button.primary');
  await page.waitForSelector('#add-destination');
  await page.click('#close-drawer');
  await page.locator('#ideas .card').filter({ hasText: 'Port Vale' }).click();

  const intro = 'A weekend on foot in Port Vale. Follow the blue trail from the pier to the old lighthouse.\n\nRead the guide at ';
  const url = 'https://tide.example/guides/port-vale/lighthouse-walk?season=summer&route=coastal';
  await page.selectOption('#draft-channel', 'linkedin');
  await page.fill('#draft-text', intro + url);
  await page.click('#drawer-form .copy-usage summary');
  const counter = page.locator('#drawer-form .copy-usage details p');
  assert.ok((await counter.innerText()).startsWith((intro.length + 24) + ' / 3000'));
  assert.match(await counter.innerText(), /24 units/);
  await capture('linkedin-links');
  const bluesky = page.locator('#draft-channel option').filter({ hasText: 'Coast journal' });
  await page.selectOption('#draft-channel', await bluesky.getAttribute('value'));
  const expected = intro.length + 'tide.example'.length + 16;
  assert.ok((await counter.innerText()).startsWith(expected + ' / 300'));
  assert.match(await counter.innerText(), /host plus up to 16 more graphemes/);
  await capture('bluesky-links');
  await page.click('#drawer-form button.primary');
  await page.click('[data-action="edit"]');
  assert.equal(await page.inputValue('#edit-text'), intro + url);
  assert.ok((await page.innerText('#edit-text-count')).startsWith(String(300 - expected)));
});

test('a focused queue card survives the reminder refresh as priorities change', async t => {
  const { page, now, capture } = await desk(t, { timers: true });
  await page.locator('#reminders .due-reminder').press('Enter');
  const focused = page.locator(':focus');
  assert.equal(await page.locator('#queue .card').count(), 1);
  await page.click('#clear-queue-filter');
  await page.locator('#queue .card').first().focus();
  const key = await focused.getAttribute('data-focus-key');
  assert.match(key, /^draft:/);
  now.setUTCHours(now.getUTCHours() + 24);
  await Promise.all([page.waitForResponse('**/api/v1/state'), page.clock.fastForward(60_000)]);
  await page.locator('#queue .card').first().filter({ hasText: 'Bookbinding open house' }).waitFor();
  assert.equal(await focused.getAttribute('data-focus-key'), key);
  assert.match(await focused.innerText(), /Expired/);
  await capture('reminders');
});

test('owner verifies six direct destinations and confirms posts through mocked provider APIs', { timeout: 90000 }, async t => {
  for (const [key, value] of Object.entries({ POSTBOX_ENABLE_PUBLISH: '1', POSTBOX_MASTODON_HOSTS: 'social.example' })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  const did = 'did:plc:harbour';
  const providers = [
    ['instagram', '101', 'Harbour photos'],
    ['threads', '102', 'Trip notes'],
    ['facebook_page', '103', 'Tide Atlas Page'],
    ['linkedin', 'author-1', 'Studio lead'],
    ['bluesky', 'ferry.example', 'Ferry watch'],
    ['mastodon', '104@social.example', 'Coastal news'],
  ];
  const writes = [];
  const jpeg = 'https://images.example/pier-at-sunset.jpg';
  const discovery = {
    instagram: { user_id: '101', username: 'tideatlas' },
    facebook_page: { id: '103', category: 'Travel', name: 'Tide Atlas' },
    threads: { id: '102', username: 'tideatlas' },
    linkedin: { sub: 'author-1', name: 'Robin West' },
    bluesky: { did, handle: 'ferry.example', accessJwt: 'mock-session' },
    mastodon: { id: '104', display_name: 'Coastal news' },
  };
  // Exercise the shipping adapters with only the HTTP transport replaced.
  const transport = provider => async (input, init) => {
    const path = new URL(input).pathname;
    if (/\/(me|userinfo|verify_credentials|com.atproto.server.createSession)$/.test(path)) {
      return Response.json(discovery[provider]);
    }
    if (/\/(media|threads)$/.test(path)) {
      if (provider === 'instagram') assert.equal(init.body.get('image_url'), jpeg);
      return Response.json({ id: '501' });
    }
    if (path.endsWith('/501')) return Response.json({ id: '501', status: 'FINISHED', status_code: 'FINISHED' });
    writes.push(provider);
    if (provider === 'linkedin') return new Response(null, { status: 201, headers: { 'x-restli-id': 'urn:li:share:855' } });
    if (provider === 'bluesky') return Response.json({ uri: 'at://' + did + '/app.bsky.feed.post/abc' });
    if (provider === 'threads') return new Response(null, { status: 503 });
    return Response.json({ id: provider === 'facebook_page' ? '103_855' : '855' });
  };
  const { page, capture, editor } = await desk(t, {
    discover: input => discoverNative({ ...input, fetchImpl: transport(input.provider) }),
    publish: input => publishNative({ ...input, fetchImpl: transport(input.provider) }),
  });
  const externalRequests = [];
  const origin = new URL(page.url()).origin;
  await page.route('**/*', route => {
    if (new URL(route.request().url()).origin === origin) return route.continue();
    externalRequests.push(route.request().resourceType());
    return route.abort();
  });
  const confirm = () => page.click('#drawer-form button.primary');
  const act = async action => {
    await page.click('[data-action="' + action + '"]');
    await confirm();
    await page.locator('#drawer-form button.primary').waitFor({ state: 'detached' });
  };
  await page.click('#manage-channels');
  for (const [provider, remoteId, name] of providers) {
    const id = 'direct-' + provider.replace('_', '-');
    await page.click('#add-account');
    await page.selectOption('#account-provider', provider);
    await page.click('.account-fields > summary');
    await page.fill('#account-id', id);
    await page.fill('#account-name', name);
    await page.fill('#account-remote-id', remoteId);
    if (provider === 'instagram') {
      await page.click('.account-fields > summary');
      await capture('direct-account');
    }
    await confirm();
    await page.click('[data-account-token="' + id + '"]');
    await page.fill('#provider-token', 'fictional-' + id);
    await confirm();
    await page.getByText('Server token saved.').waitFor();
    await page.click('[data-discover-account="' + id + '"]');
    await page.locator('#drawer-object .notice').filter({ hasText: /Discovered|verified/i }).waitFor();
    await page.click('#add-destination');
    await page.selectOption('#destination-brand', 'tide');
    await page.fill('#destination-name', name + ' posts');
    await page.selectOption('#destination-network', provider);
    await page.selectOption('#destination-account', id);
    await page.selectOption('#destination-target', provider === 'bluesky' ? did : remoteId);
    if (provider === 'bluesky') await capture('direct-destination');
    await confirm();
    await page.waitForSelector('#add-destination');
  }
  await page.click('#close-drawer');
  for (const [provider, , name] of providers) {
    await page.locator('#ideas .card').filter({ hasText: 'Fare alert' }).click();
    const option = page.locator('#draft-channel option').filter({ hasText: name + ' posts' });
    await page.selectOption('#draft-channel', await option.getAttribute('value'));
    assert.match(await page.innerText('#channel-guidance'), /final caption or post text/);
    await page.fill('#draft-text', 'Sunset on the pier. Catch the last sailing from Northbay this Friday.');
    if (provider === 'instagram') {
      await page.fill('#draft-image-url', jpeg);
      await capture('direct-instagram');
    }
    await confirm();
    await act('submit');
    await act('approve');
    await page.click('[data-action="publish"]');
    await page.waitForSelector('#publish-confirm');
    assert.ok(!(await page.isChecked('#publish-confirm')));
    assert.ok(await page.isDisabled('#drawer-form button.primary'));
    assert.match(await page.innerText('#drawer-form'), /Tide Atlas/);
    assert.ok((await page.innerText('#drawer-form')).includes(name));
    assert.ok(!writes.includes(provider));
    if (provider === 'instagram') {
      await capture('direct-confirm');
      await page.setViewportSize({ width: 390, height: 844 });
      assert.ok(await page.locator('#drawer').evaluate(el => el.scrollWidth <= el.clientWidth));
      await page.locator('.publish-preview').scrollIntoViewIfNeeded();
      await page.locator('#drawer-form button.primary').scrollIntoViewIfNeeded();
      await capture('direct-mobile');
      await page.setViewportSize({ width: 1440, height: 1024 });
    }
    await page.check('#publish-confirm');
    await confirm();
    if (provider === 'threads') {
      await page.click('[data-action="resolve"]');
      await page.selectOption('#publish-found', 'yes');
      await capture('direct-resolve');
      await confirm();
    } else {
      await page.getByText(/Published post ID/).waitFor();
    }
    await page.locator('#drawer').getByText('Published', { exact: true }).waitFor();
    if (provider === 'bluesky') {
      assert.equal(await page.getAttribute('.view-post-link', 'href'), 'https://bsky.app/profile/' + encodeURIComponent(did) + '/post/abc');
    }
    if (provider === 'instagram') await capture('direct-published');
    await page.click('#close-drawer');
  }
  assert.deepEqual(writes, providers.map(([id]) => id));
  await page.click('#new-idea');
  await page.selectOption('#idea-brand', 'tide');
  await page.fill('#idea-title', 'Meet the ferry crew');
  await confirm();
  const notes = page.locator('#draft-channel option').filter({ hasText: 'Trip notes posts' });
  await page.selectOption('#draft-channel', await notes.getAttribute('value'));
  await page.fill('#draft-text', 'Meet the crew behind the first morning sailing.');
  await confirm();
  await act('submit');
  await act('approve');
  await page.click('[data-action="schedule"]');
  await page.fill('#scheduled-at', '2030-06-05T12:00');
  await confirm();
  await page.locator('#drawer-form button.primary').waitFor({ state: 'detached' });
  assert.equal(await page.locator('[data-action="publish"]').count(), 0);
  await page.click('#close-drawer');
  await page.click('#sign-out');
  await page.fill('#token', editor);
  await page.click('#signin-form button');
  for (const enabled of ['1', '0']) {
    process.env.POSTBOX_ENABLE_PUBLISH = enabled;
    await page.waitForSelector('#queue .card');
    const loaded = page.waitForResponse(response => response.url().endsWith('/api/v1/state'));
    await page.click('#refresh');
    await loaded;
    await page.locator('#queue .card').filter({ hasText: 'Meet the ferry crew' }).click();
    assert.doesNotMatch(await page.innerText('#drawer'), /POSTBOX_ENABLE_PUBLISH|Publish becomes available/);
    assert.equal(await page.locator('[data-action="publish"]').count(), 0);
    await page.click('#close-drawer');
  }
  assert.deepEqual(externalRequests, []);
});

test('plan from a future gap, protect unsaved work and schedule in the brand timezone', async t => {
  const { page, capture, token } = await desk(t);
  await page.setViewportSize({ width: 390, height: 844 });
  const click = selector => page.click(selector);
  const confirm = () => click('#drawer-form button.primary');
  const action = name => click('[data-action="' + name + '"]');
  await click('#week-prev');
  assert.equal(await page.locator('#agenda .gap').count(), 0);
  await click('#week-today');
  await click('#week-next');
  await click('[data-focus-key="gap:2030-06-14:tide"]');
  assert.equal(await page.inputValue('#idea-brand'), 'tide');
  await page.fill('#idea-title', 'Night boats return');
  await confirm();
  await page.selectOption('#draft-channel', 'linkedin');
  const copy = 'The night ferry returns on Friday. Meet us at the north pier.';
  await page.fill('#draft-text', copy);
  const dismiss = async trigger => {
    const dialog = page.waitForEvent('dialog').then(async prompt => {
      assert.equal(prompt.type(), 'confirm');
      await prompt.dismiss();
    });
    await Promise.all([dialog, trigger()]);
  };
  await dismiss(() => page.keyboard.press('Escape'));
  assert.equal(await page.inputValue('#draft-text'), copy);
  await confirm();
  await action('submit');
  await confirm();
  await action('edit');
  await page.fill('#edit-text', copy + ' Bring a jacket.');
  await dismiss(() => action('approve'));
  await dismiss(() => click('#close-drawer'));
  assert.match(await page.inputValue('#edit-text'), /jacket/);
  await confirm();
  await action('submit');
  await confirm();
  await action('approve');
  await confirm();
  await action('schedule');
  assert.match(await page.inputValue('#scheduled-at'), /^2030-06-14T/);
  await page.fill('#scheduled-at', '2031-03-09T02:30');
  await confirm();
  assert.ok(await page.isVisible('#scheduled-at'));
  await page.fill('#scheduled-at', '2030-11-03T01:30');
  await page.waitForSelector('#scheduled-at-occurrence');
  await page.fill('#scheduled-at', '2030-06-14T18:30');
  assert.match(await page.innerText('#scheduled-at-preview'), /01:30/);
  await capture('schedule-local');
  await confirm();
  await page.locator('#drawer-form button.primary').waitFor({ state: 'detached' });
  await click('#close-drawer');
  await page.locator('#agenda .slot').filter({ hasText: 'Night boats return' }).waitFor();
  assert.ok(await page.locator('#queue .queue-snippet').filter({ hasText: 'jacket' }).count());
  const res = await fetch(page.url() + 'api/v1/state', { headers: { Authorization: 'Bearer ' + token } });
  const saved = (await res.json()).drafts.find(draft => draft.text.includes('jacket'));
  assert.equal(saved.scheduledAt, '2030-06-15T01:30:00.000Z');
  assert.equal(saved.scheduledDate, '2030-06-14');
});

// Draw a small deterministic stand-in for an image model's response.
function coastFixture() {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 480;
  const ctx = canvas.getContext('2d');
  const sky = ctx.createLinearGradient(0, 0, 0, 280);
  sky.addColorStop(0, '#ea7358');
  sky.addColorStop(1, '#ffdd96');
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, 480, 480);
  ctx.fillStyle = '#fff5cc';
  ctx.beginPath();
  ctx.arc(160, 201, 77, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#417e83';
  ctx.fillRect(0, 265, 480, 215);
  for (let i = 0; i < 45; i++) {
    ctx.fillStyle = i % 2 ? '#ffe2a2' : '#f0a06d';
    ctx.fillRect(86 + i * 57 % 118, 266 + i * 4, 22 + i % 7 * 5, 2);
  }
  for (const [color, path] of [
    ['#28546a', 'M0 206 L90 240 L134 271 L0 281 Z'],
    ['#132f41', 'M480 204 L367 225 L308 277 L245 312 L480 379 Z'],
    ['#0c2537', 'M0 320 L103 368 L177 430 L254 480 H0 Z'],
    ['#fff1d4', 'M345 131 H371 L380 252 H337 Z'],
    ['#c55236', 'M342 174 H374 L376 202 H340 Z M333 127 L358 104 L382 127 Z'],
    ['#132f41', 'M333 127 H383 V136 H333 Z M354 148 h8 v13 h-8 Z M352 228 h12 v24 h-12 Z'],
  ]) {
    ctx.fillStyle = color;
    ctx.fill(new Path2D(path));
  }
  return canvas.toDataURL();
}

test('owner configures optional inference, previews text and edits a generated image with mocked requests', async t => {
  const previous = process.env.POSTBOX_INFERENCE_GATEWAYS;
  process.env.POSTBOX_INFERENCE_GATEWAYS = 'https://models.example/openai/v1/';
  t.after(() => {
    if (previous === undefined) delete process.env.POSTBOX_INFERENCE_GATEWAYS;
    else process.env.POSTBOX_INFERENCE_GATEWAYS = previous;
  });
  const requests = [];
  const release = Promise.withResolvers();
  let image;
  const copy = 'Bring a pair of walking shoes. The path from Port Vale pier to the lighthouse is open for the weekend.';
  const revised = 'Walk the coast from Port Vale pier to the lighthouse this weekend.';
  const { page, capture, editor } = await desk(t, {
    inferenceFetch: async (url, options) => {
      assert.equal(url, 'https://openrouter.ai/api/v1/chat/completions');
      const body = JSON.parse(options.body);
      requests.push(body);
      if (requests.length === 2) await release.promise;
      const message = body.modalities ? { images: [{ image_url: { url: image } }] }
        : { content: requests.length === 1 ? copy : revised };
      return Response.json({ choices: [{ message }] });
    },
  });
  image = await page.evaluate(coastFixture);
  const click = selector => page.click(selector);
  const keepEditing = async () => {
    const warning = page.waitForEvent('dialog').then(dialog => dialog.dismiss());
    await Promise.all([warning, page.keyboard.press('Escape')]);
    assert.ok(await page.isVisible('#drawer'));
  };
  const run = async () => {
    await Promise.all([page.waitForResponse('**/inference/generate'), click('#assistant-run')]);
    await page.waitForSelector('#assistant-panel:not([aria-busy])');
  };
  await click('#settings');
  await click('#inference-add');
  await page.fill('#inference-name', 'Studio models');
  await keepEditing();
  assert.equal(await page.inputValue('#inference-name'), 'Studio models');
  await page.fill('#inference-key', 'discard-me');
  await page.selectOption('#inference-provider', 'openrouter');
  assert.equal(await page.inputValue('#inference-key'), '');
  await page.locator('#inference-save').scrollIntoViewIfNeeded();
  await capture('assistant-setup');
  await page.fill('#inference-key', 'synthetic-browser-credential');
  await click('#inference-save');
  await page.waitForSelector('[data-inference-edit]');
  await click('[data-inference-edit]');
  assert.equal(await page.inputValue('#inference-key'), '');
  await click('#inference-cancel');
  await click('#close-drawer');
  assert.equal(requests.length, 0);
  await page.locator('#ideas .card').filter({ hasText: 'Port Vale' }).click();
  await page.selectOption('#draft-channel', 'linkedin');
  await click('#assistant-panel > summary');
  await page.fill('#assistant-prompt', 'Invite readers to walk the coastal path from Port Vale pier to the lighthouse.');
  await run();
  assert.equal(await page.inputValue('#draft-text'), '');
  assert.equal(await page.innerText('#assistant-copy-preview'), copy);
  assert.ok(!JSON.stringify(requests).includes('Reader guide'));
  await capture('assistant-copy');
  await page.fill('#draft-text', 'My own version');
  assert.ok(await page.isDisabled('#assistant-apply'));
  await page.selectOption('#assistant-operation', 'edit-text');
  await page.fill('#assistant-prompt', 'Make this invitation shorter.');
  const request = page.waitForRequest('**/inference/generate');
  const running = run();
  await request;
  try {
    await keepEditing();
    await click('#drawer-form button.primary');
    assert.match(await page.innerText('#assistant-status'), /Wait for the assistant/);
  } finally {
    release.resolve();
    await running;
  }
  assert.ok(JSON.stringify(requests[1]).includes('My own version'));
  await click('#assistant-apply');
  assert.equal(await page.inputValue('#draft-text'), revised);
  assert.match(await page.innerText('#draft-text-count'), new RegExp(String(3000 - revised.length)));
  assert.equal(await page.locator('#queue .card').count(), 7);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.selectOption('#assistant-operation', 'generate-image');
  await page.fill('#assistant-prompt', 'A lighthouse above the bay at sunset, in the style of a vintage travel poster.');
  await run();
  await page.locator('#assistant-image-preview').evaluate(element => element.decode());
  assert.ok(await page.locator('#drawer').evaluate(el => el.scrollWidth <= el.clientWidth));
  await capture('assistant-image');
  const warning = page.waitForEvent('dialog').then(async dialog => {
    assert.match(dialog.message(), /download/i);
    await dialog.dismiss();
  });
  await Promise.all([warning, click('#drawer-form button.primary')]);
  assert.ok(await page.isVisible('#assistant-download'));
  await page.selectOption('#assistant-operation', 'edit-image');
  await page.selectOption('#assistant-image-source', 'last');
  await page.fill('#assistant-prompt', 'Warm up the sky.');
  const original = image;
  // A high-entropy PNG exercises downloads too large to use as navigable data URLs.
  image = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1024;
    const ctx = canvas.getContext('2d');
    const pixels = ctx.createImageData(1024, 1024);
    for (let i = 0; i < pixels.data.length; i += 65536) {
      crypto.getRandomValues(pixels.data.subarray(i, i + 65536));
    }
    ctx.putImageData(pixels, 0, 0);
    return canvas.toDataURL();
  });
  assert.ok(image.length > 2 * 1024 * 1024);
  await run();
  assert.equal(requests[3].messages[0].content[1].image_url.url, original);
  await page.selectOption('#assistant-operation', 'edit-text');
  assert.match(await page.getAttribute('#assistant-download', 'href'), /^blob:/);
  const [download] = await Promise.all([page.waitForEvent('download'), click('#assistant-download')]);
  assert.equal(download.suggestedFilename(), 'postbox-image.png');
  assert.ok((await readFile(await download.path())).equals(Buffer.from(image.split(',')[1], 'base64')));
  await click('#drawer-form button.primary');
  await click('[data-action="edit"]');
  assert.equal(await page.inputValue('#edit-text'), revised);
  assert.equal(await page.inputValue('#assistant-operation'), 'edit-text');
  await click('#close-drawer');
  await click('#settings');
  await click('[data-inference-remove]');
  await click('#inference-confirm-remove');
  await page.locator('[data-inference-remove]').waitFor({ state: 'detached' });
  await click('#inference-add');
  await page.selectOption('#inference-provider', 'litellm');
  assert.equal(await page.inputValue('#inference-gateway'), 'https://models.example/openai/v1');
  await page.fill('#inference-name', 'Studio gateway');
  await page.fill('#inference-key', 'test-gateway-key');
  await page.fill('#inference-image-model', 'studio-illustrator');
  await page.check('#inference-inline');
  await click('#inference-save');
  await click('[data-inference-edit]');
  assert.ok(await page.isChecked('#inference-inline'));
  await page.check('#inference-clear-key');
  await page.locator('#inference-save').scrollIntoViewIfNeeded();
  await capture('assistant-gateway');
  const [save] = await Promise.all([page.waitForRequest('**/inference/save'), click('#inference-save')]);
  assert.equal(save.postDataJSON().apiKey, '');
  await page.waitForSelector('#inference-add:enabled');
  await click('#close-drawer');
  await click('#sign-out');
  await page.fill('#token', editor);
  await click('#signin-form button');
  await page.locator('#ideas .card').first().click();
  assert.equal(await page.locator('#assistant-panel').count(), 0);
  assert.equal(requests.length, 4);
});

test('pair workspaces, schedule across a shared brand slug, revoke and unlink', { timeout: 90000 }, async t => {
  const source = await desk(t);
  const origin = 'https://studio.example';
  let offline = false;
  const hub = await desk(t, {
    async workspaceRequest({ origin: target, path, body, token }) {
      if (offline) throw new Error('Offline fixture');
      assert.equal(target, origin);
      const response = await fetch(new URL(path, source.page.url()), {
        method: body ? 'POST' : 'GET',
        headers: { ...(body && { 'Content-Type': 'application/json' }), ...(token && { Authorization: 'Bearer ' + token }) },
        body: JSON.stringify(body), redirect: 'error',
      });
      return { status: response.status, body: await response.json() };
    },
  });
  const settings = async page => {
    await page.click('#settings');
    await page.click('#federation');
    await page.waitForSelector('#workspace-settings fieldset:enabled');
  };
  const { page, capture } = hub;
  await settings(source.page);
  const invite = source.page.locator('#workspace-invite-form');
  await invite.locator('[name=name]').fill('Alex via River House');
  for (const id of ['tide', 'draft', 'review', 'deliver']) await invite.locator('[value=' + id + ']').check();
  await invite.locator('[type=submit]').scrollIntoViewIfNeeded();
  await source.capture('workspaces-invite');
  await invite.locator('[type=submit]').click();
  const code = source.page.locator('[data-workspace-code]');
  await code.waitFor();
  await settings(page);
  const connect = page.locator('#workspace-connect-form');
  await connect.locator('[name=name]').fill('Harbour Studio');
  await connect.locator('[name=origin]').fill(origin);
  await connect.locator('[name=code]').fill(await code.textContent());
  await invite.getByRole('button', { name: 'Hide code' }).click();
  const mutations = [];
  page.on('request', request => {
    if (request.method() === 'POST' && request.url().includes('/workspaces/')) {
      mutations.push(new URL(request.url()).pathname.split('/').at(-1));
    }
  });
  const failState = (times = 1) => page.route('**/api/v1/state', route => route.fulfill({
    status: 503, json: { error: { message: 'Planner temporarily unavailable.' } },
  }), { times });
  const retry = page.getByRole('button', { name: 'Retry loading' });
  const feedback = page.locator('#workspace-settings .workspace-feedback');
  await failState(2);
  await connect.locator('[type=submit]').click();
  await page.waitForSelector('[data-workspace-unlink]:enabled');
  await retry.waitFor();
  assert.match(await feedback.innerText(), /Workspace connected.*Refresh failed/);
  await page.locator('#drawer').evaluate(node => { node.scrollTop = 0; });
  await capture('workspaces-retry');
  await retry.click();
  await feedback.filter({ hasText: 'Planner temporarily unavailable' }).waitFor();
  assert.ok(await retry.isVisible());
  await retry.click();
  await retry.waitFor({ state: 'hidden' });
  assert.deepEqual(mutations, ['connect']);
  await page.click('#close-drawer');
  await page.waitForSelector('#workspace-filter:enabled');

  const file = join(hub.dir, 'workspaces.json');
  const saved = await readFile(file);
  await writeFile(file, '{');
  await page.click('#refresh');
  await page.locator('#workspace-view-status').filter({ hasText: 'Workspace storage is unavailable' }).waitFor();
  assert.ok(await page.isHidden('#workspace-filter'));
  await capture('workspaces-storage');
  await page.locator('#queue .card').first().click();
  await page.waitForSelector('#drawer[open]');
  await page.click('#close-drawer');
  await writeFile(file, saved);
  await page.click('#refresh');
  await page.waitForSelector('#workspace-filter:enabled');
  assert.ok(await page.isHidden('#workspace-view-status'));

  async function select(label) {
    await page.selectOption('#workspace-filter', { label });
    await page.waitForSelector('#workspace-filter:enabled');
    assert.equal(await page.innerText('#workspace-filter option:checked'), label);
  }
  await select('Harbour Studio');
  assert.equal(await page.innerText('#brand-filter'), 'Tide Atlas');
  assert.equal(await page.locator('#settings, #manage-channels').filter({ visible: true }).count(), 0);
  assert.equal(await page.locator('#queue .card').count(), 4);
  const title = 'Sunset crossings resume';
  await page.click('#new-idea');
  assert.equal(await page.innerText('#drawer-workspace'), 'Harbour Studio · ' + origin);
  await page.fill('#idea-title', title);
  await page.click('#drawer-form button.primary');
  await page.selectOption('#draft-channel', 'linkedin');
  await page.fill('#draft-text', 'Our last sailing leaves the old pier at eight. Bring a jacket for the ride home.');
  await page.click('#drawer-form button.primary');
  for (const action of ['submit', 'approve', 'schedule']) {
    await page.click('[data-action=' + action + ']');
    if (action === 'schedule') await page.fill('#scheduled-at', '2030-06-06T18:30');
    await page.click('#drawer-form button.primary');
    await page.locator('#drawer-form button.primary').waitFor({ state: 'detached' });
  }
  await page.locator('[data-action=handoff]').waitFor();
  assert.equal(await page.locator('[data-action=archive]').count(), 0);
  await page.click('.history summary');
  assert.match(await page.innerText('.history'), /Alex via River House/);
  await capture('workspaces-scheduled');
  await page.click('#close-drawer');
  await select('All workspaces');
  assert.equal(await page.locator('#brand-filter option').filter({ hasText: 'Tide Atlas' }).count(), 2);
  assert.ok(await page.isDisabled('#new-idea'));
  const remoteCard = page.locator('#queue .card').filter({ hasText: title });
  await remoteCard.waitFor();
  await capture('workspaces');
  for (const [target, result] of [['#queue .card', '#drawer[open]'], ['#agenda .gap', '#idea-title']]) {
    await failState();
    await page.click('#refresh');
    await page.locator('#workspace-view-status').filter({ hasText: 'last local snapshot' }).waitFor();
    assert.equal(await remoteCard.count(), 0);
    if (target === '#queue .card') await capture('workspaces-fallback');
    await page.locator(target).first().click();
    await page.waitForSelector(result);
    assert.equal(await page.innerText('#workspace-filter option:checked'), 'Local workspace');
    if (target === '#queue .card') await capture('workspaces-recovered');
    await page.click('#close-drawer');
    await select('All workspaces');
    await remoteCard.waitFor();
  }
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await capture('workspaces-mobile');
  await remoteCard.click();
  await page.locator('[data-action=handoff]').waitFor();
  assert.equal(await page.innerText('#workspace-filter option:checked'), 'Harbour Studio');
  await page.click('[data-action=handoff]');
  offline = true;
  await page.click('#drawer-form button.primary');
  await page.locator('#workspace-message').filter({ hasText: 'before trying again' }).waitFor();
  assert.equal(await page.locator('#queue .card').count(), 0);
  offline = false;
  await select('Local workspace');
  assert.ok(!(await page.innerText('#queue')).includes(title));
  await source.page.click('#close-drawer');
  await source.page.click('#refresh');
  await source.page.locator('#queue .card').filter({ hasText: title }).waitFor();
  await settings(source.page);
  await source.page.click('[data-workspace-revoke]');
  await source.page.click('[data-workspace-confirm]');
  await source.page.locator('[data-workspace-revoke]').waitFor({ state: 'detached' });
  await select('All workspaces');
  assert.match(await page.innerText('#workspace-view-status'), /Harbour Studio/);
  assert.match(await page.innerText('#workspace-view-status'), /Access lost/);
  assert.ok(!(await page.innerText('#queue')).includes(title));
  assert.ok(await page.locator('#queue .card').count() > 0);
  await select('Local workspace');
  await settings(page);
  await page.click('[data-workspace-unlink]');
  await failState();
  await page.click('[data-workspace-confirm]');
  await retry.waitFor();
  assert.match(await feedback.innerText(), /Refresh failed/);
  await retry.click();
  await retry.waitFor({ state: 'hidden' });
  await page.locator('#workspace-filter').waitFor({ state: 'hidden' });
  assert.deepEqual(mutations.filter(name => name === 'unlink'), ['unlink']);
});
