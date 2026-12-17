import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createInference } from '../inference.mjs';

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    Object.assign(this, { status, code });
  }
}

const gateway = 'http://gateway.test:8080/tenant/v1';
const apiKey = 'inference-fixture-key';
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l1sAAAAASUVORK5CYII=';
const image = 'data:image/png;base64,' + png;
const openai = { name: 'Studio', provider: 'openai', textModel: 'fixture-text', apiKey };
const compatible = { name: 'Gateway', provider: 'compatible', baseUrl: gateway, textModel: 'fixture-text' };

function setup(t, fetchImpl = () => assert.fail('Unexpected provider request')) {
  const dir = mkdtempSync(join(tmpdir(), 'postbox-inference-'));
  const environment = process.env.POSTBOX_INFERENCE_GATEWAYS;
  delete process.env.POSTBOX_INFERENCE_GATEWAYS;
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    if (environment === undefined) delete process.env.POSTBOX_INFERENCE_GATEWAYS;
    else process.env.POSTBOX_INFERENCE_GATEWAYS = environment;
  });
  const create = () => createInference({ dir, HttpError, fetchImpl });
  return { dir, create, inference: create() };
}

test('persists private profiles and returns only public fields', t => {
  const { dir, create, inference } = setup(t);
  assert.deepEqual(inference.info(), { profiles: [], gateways: [] });
  const saved = inference.save(openai);
  const [{ id }] = saved.profiles;
  assert.match(id, /^[\da-f-]{36}$/);
  assert.deepEqual(saved, {
    profiles: [{
      id, name: 'Studio', provider: 'openai', baseUrl: 'https://api.openai.com/v1',
      textModel: 'fixture-text', imageModel: '',
    }],
    gateways: [],
  });
  const path = join(dir, 'inference.json');
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const reopened = create();
  assert.deepEqual(reopened.info(), saved);
  assert.equal(reopened.save({ id, ...openai, name: 'Updated', apiKey: undefined }).profiles[0].name, 'Updated');
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).profiles[0].apiKey, apiKey);
  const replacement = 'replacement-fixture-key';
  assert.equal(JSON.stringify(reopened.save({ id, ...openai, apiKey: replacement })).includes(replacement), false);
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).profiles[0].apiKey, replacement);
  assert.deepEqual(reopened.remove({ id }), { profiles: [], gateways: [] });
  assert.throws(() => reopened.remove({ id }), { status: 404 });
});

test('pins providers and allows only exact, well-formed custom gateways', async t => {
  const { inference } = setup(t);
  const rejected = [
    gateway + '//', gateway + '?', gateway + '#', 'http://@gateway.test/v1',
    'http://user:pass@gateway.test/v1', 'http://gateway.test/a/../v1/',
    'http://gateway.test/a/%2e%2e/v1', 'http://gateway.test/a/%252e%252e/v1',
    'http://gateway.test/a%2F..%2Fv1', 'http://gateway.test\\v1', 'ftp://gateway.test/v1',
  ];
  process.env.POSTBOX_INFERENCE_GATEWAYS = [gateway + '/', ...rejected, gateway].join(', ');
  assert.deepEqual(inference.info().gateways, [gateway]);
  for (const baseUrl of [...rejected, gateway + '/', 'http://gateway.test:8080/other/v1']) {
    assert.throws(() => inference.save({ ...compatible, baseUrl }), { status: 400 });
  }
  assert.throws(() => inference.save({ ...openai, baseUrl: gateway }), { status: 400 });
  const [{ id }] = inference.save(compatible).profiles;
  assert.throws(() => inference.save({ ...compatible, id, provider: 'litellm' }), { status: 400 });
  const other = 'http://gateway.test:8080/other/v1';
  process.env.POSTBOX_INFERENCE_GATEWAYS = other;
  assert.throws(() => inference.save({ ...compatible, id, baseUrl: other }), { status: 400 });
  await assert.rejects(inference.generate({ id, kind: 'text', prompt: 'Draft a caption' }), { status: 400 });
});

test('validates requests before provider calls', async t => {
  const { inference } = setup(t);
  for (const change of [
    { provider: 'unsupported' }, { name: 'x'.repeat(81) }, { textModel: 'x'.repeat(161) },
    { textModel: '' }, { textModel: null }, { apiKey: '' }, { apiKey: 'bad\nkey' },
    { provider: 'anthropic', imageModel: 'fixture-image' }, { explicitBase64: true }, { explicitBase64: false },
  ]) {
    assert.throws(() => inference.save({ ...openai, ...change }), { status: 400 });
  }
  const [{ id }] = inference.save({ ...openai, imageModel: 'fixture-image' }).profiles;
  const request = { id, kind: 'text', prompt: 'Draft a caption' };
  for (const change of [
    { id: 'bad' }, { kind: 'bad' }, { prompt: '' }, { prompt: 'x'.repeat(4001) },
    { text: 'x'.repeat(8001) }, { image },
  ]) {
    await assert.rejects(inference.generate({ ...request, ...change }), { status: 400 });
  }
  for (const badImage of [
    null, 'https://image.test/fixture.png', 'data:image/png;base64,YWJj',
    'data:image/jpeg;base64,' + png, image + 'A'.repeat(8 * 1024 * 1024),
  ]) {
    await assert.rejects(inference.generate({ ...request, kind: 'image', image: badImage }), { status: 400 });
  }
});

test('opts custom gateways into explicit base64 and clears a key with an empty string', async t => {
  const requests = [];
  const { create, inference } = setup(t, async (url, options) => {
    requests.push({ url: String(url), authorization: options.headers.Authorization, body: JSON.parse(options.body) });
    return Response.json({ data: [{ b64_json: png }] });
  });
  process.env.POSTBOX_INFERENCE_GATEWAYS = gateway + '/';
  const profile = { ...compatible, imageModel: 'arbitrary-image-alias' };
  for (const explicitBase64 of [null, 'true', 1]) {
    assert.throws(() => inference.save({ ...profile, explicitBase64 }), { status: 400 });
  }
  const [{ id }] = inference.save({ ...profile, apiKey }).profiles;
  assert.equal(Object.hasOwn(inference.info().profiles[0], 'explicitBase64'), false);
  const request = { id, kind: 'image', prompt: 'Draw a house' };
  assert.deepEqual(await inference.generate(request), { image });
  assert.equal(requests[0].url, gateway + '/images/generations');
  assert.equal(requests[0].authorization, 'Bearer ' + apiKey);
  assert.equal(Object.hasOwn(requests[0].body, 'response_format'), false);

  inference.save({ ...profile, id, explicitBase64: true, apiKey: '' });
  const reopened = create();
  assert.equal(reopened.info().profiles[0].explicitBase64, true);
  assert.deepEqual(await reopened.generate(request), { image });
  assert.equal(requests[1].authorization, undefined);
  assert.equal(requests[1].body.response_format, 'b64_json');

  const updated = reopened.save({ ...profile, id, explicitBase64: false });
  assert.equal(Object.hasOwn(updated.profiles[0], 'explicitBase64'), false);
  assert.deepEqual(await reopened.generate(request), { image });
  assert.equal(Object.hasOwn(requests[2].body, 'response_format'), false);
});

test('generates against the configured gateway path and rejects concurrent generation', async t => {
  const { promise, resolve } = Promise.withResolvers();
  let calls = 0;
  const { inference } = setup(t, async (url, options) => {
    calls++;
    assert.equal(String(url), gateway + '/chat/completions');
    assert.equal(options.redirect, 'manual');
    assert.equal(JSON.parse(options.body).model, 'fixture-text');
    return promise;
  });
  process.env.POSTBOX_INFERENCE_GATEWAYS = gateway;
  const [{ id }] = inference.save(compatible).profiles;
  const request = { id, kind: 'text', prompt: 'Draft a caption', text: 'A sunny morning' };
  const pending = inference.generate(request);
  try {
    await assert.rejects(inference.generate(request), { status: 409 });
    assert.equal(calls, 1);
  } finally {
    resolve(Response.json({ choices: [{ message: { content: 'A caption' } }] }));
  }
  assert.deepEqual(await pending, { text: 'A caption' });
});

test('uses safe provider errors and releases the generation lock after failures', async t => {
  const results = [
    Response.json({ error: { message: apiKey } }, { status: 401 }),
    Response.redirect('https://unexpected.test/elsewhere'),
    Response.json({ data: [{ b64_json: 'YWJj' }] }),
    Response.json({ data: [{ b64_json: png }] }),
  ];
  const { inference } = setup(t, async () => results.shift());
  const [{ id }] = inference.save({ ...openai, imageModel: 'fixture-image' }).profiles;
  const request = { id, kind: 'image', prompt: 'Draw a house' };
  await assert.rejects(inference.generate(request), error => error.status === 502 && !error.message.includes(apiKey));
  await assert.rejects(inference.generate(request), { status: 502, message: /redirected/ });
  await assert.rejects(inference.generate(request), { status: 502 });
  assert.deepEqual(await inference.generate(request), { image });
});
