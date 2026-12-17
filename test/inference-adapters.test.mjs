import assert from 'node:assert/strict';
import { test } from 'node:test';
import { InferenceError, runInference, validateImage } from '../inference-adapters.mjs';

const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRuoAAAAASUVORK5CYII=';
const jpeg = 'data:image/jpeg;base64,/9j/4A==';
const webp = 'data:image/webp;base64,UklGRgQAAABXRUJQ';
const remote = 'https://image.invalid/private.png';
const base = {
  provider: 'openai',
  baseUrl: 'https://gateway.invalid/api/v1',
  apiKey: 'synthetic-token',
  kind: 'text',
  model: 'synthetic-model',
  prompt: 'Make this warmer',
  text: 'Doors open Friday.',
};

test('strict image data URLs enforce media type, magic bytes, canonical base64 and decoded size', () => {
  for (const image of [png, jpeg, webp]) assert.equal(validateImage(image), true);
  for (const image of [
    remote, null, png + '\n', png.replace('image/png', 'image/jpeg'), png.replace('image/png', 'image/svg+xml'),
    'data:image/png;base64,eA==', 'data:image/jpeg;base64,/9j/4B==',
    'data:image/jpeg;base64,/9j/4A', 'data:image/jpeg;base64,_9j_4A==',
    'data:image/webp;base64,0klGRgQAAABXRUJQ',
  ]) assert.equal(validateImage(image), false, String(image));
  const maxBytes = Buffer.alloc(6 * 1024 * 1024);
  Buffer.from(png.split(',')[1], 'base64').copy(maxBytes);
  assert.equal(validateImage(`data:image/png;base64,${maxBytes.toString('base64')}`), true);
  assert.equal(validateImage(`data:image/png;base64,${Buffer.concat([maxBytes, Buffer.alloc(1)]).toString('base64')}`), false);
});

test('Chat Completions uses pinned built-ins and configured gateways with optional authorization', async () => {
  const endpoints = {
    openai: 'https://api.openai.com/v1',
    openrouter: 'https://openrouter.ai/api/v1',
    litellm: base.baseUrl,
    bifrost: base.baseUrl,
    compatible: base.baseUrl,
  };
  for (const [provider, endpoint] of Object.entries(endpoints)) {
    const apiKey = provider === 'compatible' ? undefined : base.apiKey;
    assert.deepEqual(await runInference({
      ...base, provider, apiKey, explicitBase64: true,
      fetchImpl: async (url, init) => {
        assert.equal(url, endpoint + '/chat/completions');
        assert.equal(init.method, 'POST');
        assert.equal(init.redirect, 'manual');
        assert.equal(init.headers.Authorization, apiKey ? `Bearer ${apiKey}` : undefined);
        assert.deepEqual(JSON.parse(init.body).messages.map(message => message.role), ['system', 'user']);
        const body = JSON.parse(init.body);
        assert.equal(body.model, base.model);
        assert.equal(body.response_format, undefined);
        assert.match(body.messages[0].content, /social media copy/);
        assert.equal(body.messages[1].content, 'Make this warmer\n\nCurrent draft:\nDoors open Friday.');
        return Response.json({ choices: [{ message: { content: ' See you Friday! ' } }] });
      },
    }), { text: 'See you Friday!' });
  }
});

test('Anthropic Messages sets version and key headers and returns only text blocks', async () => {
  assert.deepEqual(await runInference({
    ...base, provider: 'anthropic',
    fetchImpl: async (url, init) => {
      assert.equal(url, 'https://api.anthropic.com/v1/messages');
      assert.equal(init.headers['x-api-key'], base.apiKey);
      assert.equal(init.headers['anthropic-version'], '2023-06-01');
      assert.equal(init.headers.Authorization, undefined);
      const body = JSON.parse(init.body);
      assert.equal(body.model, base.model);
      assert.ok(body.max_tokens > 0);
      assert.match(body.system, /social media copy/);
      assert.deepEqual(body.messages, [{
        role: 'user', content: [{ type: 'text', text: 'Make this warmer\n\nCurrent draft:\nDoors open Friday.' }],
      }]);
      return Response.json({
        content: [{ type: 'text', text: 'First' }, { type: 'thinking', thinking: 'internal' }, { type: 'text', text: 'Second' }],
      });
    },
  }), { text: 'First\nSecond' });
});

test('OpenAI and gateways use the Images API for JSON generation and multipart editing', async () => {
  for (const provider of ['openai', 'litellm', 'bifrost', 'compatible']) {
    for (const image of [undefined, jpeg]) {
      const result = await runInference({
        ...base, provider, kind: 'image', image, text: undefined,
        fetchImpl: async (url, init) => {
          const endpoint = provider === 'openai' ? 'https://api.openai.com/v1' : base.baseUrl;
          assert.equal(url, endpoint + (image ? '/images/edits' : '/images/generations'));
          if (image) {
            assert.equal(init.headers['Content-Type'], undefined);
            assert.ok(init.body instanceof FormData);
            assert.equal(init.body.get('prompt'), base.prompt);
            assert.equal(init.body.get('model'), base.model);
            assert.equal(init.body.has('response_format'), false);
            const field = provider === 'bifrost' ? 'image[]' : 'image';
            assert.equal(init.body.has(field === 'image' ? 'image[]' : 'image'), false);
            const file = init.body.get(field);
            assert.equal(file.type, 'image/jpeg');
            assert.equal(Buffer.from(await file.arrayBuffer()).toString('base64'), jpeg.split(',')[1]);
          } else {
            assert.equal(init.headers['Content-Type'], 'application/json');
            assert.deepEqual(JSON.parse(init.body), { model: base.model, prompt: base.prompt, n: 1 });
          }
          return Response.json({ data: [{ b64_json: webp.split(',')[1] }] });
        },
      });
      assert.deepEqual(result, { image: webp });
    }
  }
});

test('explicit base64 applies only to opted-in gateway image generation and edits', async () => {
  for (const provider of ['litellm', 'bifrost', 'compatible', 'openai']) {
    for (const explicitBase64 of [true, false]) {
      for (const image of [undefined, png]) {
        const expected = explicitBase64 && provider !== 'openai' ? 'b64_json' : undefined;
        let responseFormat;
        await runInference({
          ...base, provider, kind: 'image', image, explicitBase64,
          fetchImpl: async (_url, { body }) => {
            responseFormat = image ? body.get('response_format') ?? undefined : JSON.parse(body).response_format;
            return Response.json({ data: [{ b64_json: png.split(',')[1] }] });
          },
        });
        assert.equal(responseFormat, expected, provider);
      }
    }
  }
});

test('OpenRouter image generation and editing use chat modalities and inline image URLs', async () => {
  for (const image of [undefined, png]) {
    assert.deepEqual(await runInference({
      ...base, provider: 'openrouter', kind: 'image', text: undefined, image, explicitBase64: true,
      fetchImpl: async (url, init) => {
        assert.equal(url, 'https://openrouter.ai/api/v1/chat/completions');
        const body = JSON.parse(init.body);
        assert.equal(body.response_format, undefined);
        assert.deepEqual(body.modalities, ['image', 'text']);
        assert.deepEqual(body.messages, [{
          role: 'user',
          content: image ? [{ type: 'text', text: base.prompt }, { type: 'image_url', image_url: { url: image } }] : base.prompt,
        }]);
        return Response.json({
          choices: [{ message: { content: 'Image caption', images: [{ type: 'image_url', image_url: { url: png } }] } }],
        });
      },
    }), { image: png });
  }
});

test('rejects unsupported image calls before contacting a provider', async () => {
  for (const options of [{ provider: 'anthropic', image: png }, { image: remote }, { image: '' }]) {
    let calls = 0;
    await assert.rejects(runInference({
      ...base, kind: 'image', ...options,
      fetchImpl: async () => { calls++; },
    }), InferenceError);
    assert.equal(calls, 0);
  }
});

test('sanitizes failures, blocks redirects and remote images, and never retries', async () => {
  const leaked = `${base.apiKey} ${base.prompt} ${remote}`;
  const scenarios = [
    [{}, () => { throw new Error(leaked); }, /check the endpoint/i],
    [{}, () => new Response(leaked, { status: 401 }), /check the API key/i],
    [{}, () => new Response(leaked, { status: 429 }), /rate limit/i],
    [{}, () => Response.redirect(remote), /redirected/i],
    [{}, () => new Response(leaked), /invalid JSON/i],
    [{}, () => Response.json({ error: { message: leaked } }), /generation error/i],
    [{}, () => Response.json({ choices: [{ error: { message: leaked } }] }), /generation error/i],
    [{}, () => Response.json({ choices: [{ message: { content: '  ' } }] }), /no text/i],
    [{ kind: 'image' }, () => Response.json({ data: [{ url: remote }] }), /inline PNG/i],
    [{ kind: 'image' }, () => Response.json({ data: [{ b64_json: Buffer.from('garbage').toString('base64') }] }), /inline PNG/i],
    [{ kind: 'image', provider: 'openrouter' }, () => Response.json({
      choices: [{ message: { images: [{ image_url: { url: remote } }] } }],
    }), /inline PNG/i],
  ];
  for (const [options, respond, message] of scenarios) {
    let calls = 0;
    await assert.rejects(runInference({
      ...base, ...options,
      fetchImpl: async () => { calls++; return respond(); },
    }), error => {
      assert.ok(error instanceof InferenceError);
      assert.match(error.message, message);
      for (const value of [base.apiKey, base.prompt, remote]) assert.equal(error.message.includes(value), false);
      return true;
    });
    assert.equal(calls, 1);
  }
});

test('caps streamed responses even without a Content-Length header and cancels the stream', async () => {
  let cancelled = false;
  const body = new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(512 * 1024)); },
    cancel() { cancelled = true; },
  });
  await assert.rejects(runInference({ ...base, fetchImpl: async () => new Response(body) }), /size limit/i);
  assert.equal(cancelled, true);
});

test('text and image deadlines cancel stalled response streams that ignore the fetch signal', { timeout: 2000 }, async (t) => {
  for (const [kind, duration] of [['text', 30_000], ['image', 120_000]]) {
    await t.test(kind, async t => {
      const controller = new AbortController();
      t.mock.method(AbortSignal, 'timeout', ms => {
        assert.equal(ms, duration);
        return controller.signal;
      });
      let cancellations = 0;
      const body = new ReadableStream({
        pull() { setImmediate(() => controller.abort(new Error('synthetic timeout'))); },
        cancel() { cancellations++; },
      }, { highWaterMark: 0 });
      await assert.rejects(runInference({ ...base, kind, fetchImpl: async () => new Response(body) }), {
        name: 'InferenceError', message: /timed out/i,
      });
      assert.equal(cancellations, 1);
      assert.equal(body.locked, false);
    });
  }
});
