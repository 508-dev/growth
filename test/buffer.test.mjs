import assert from 'node:assert/strict';
import test from 'node:test';
import { sendBufferDraft } from '../buffer.mjs';

const input = {
  token: 'fictional-test-token',
  channelId: 'fictional-channel',
  text: 'Field notes from a moonlit garden.\n"Watch the moths."',
};
const success = { data: { createPost: { __typename: 'PostActionSuccess', post: { id: 'draft-1' } } } };

test('sends one text-only draft mutation with an empty assets list, approval disabled, and no redirects', async () => {
  const requests = [];
  const outcome = await sendBufferDraft({
    ...input,
    fetchImpl: async (...args) => {
      requests.push(args);
      return Response.json(success);
    },
  });
  assert.deepEqual(outcome, { status: 'success', id: 'draft-1' });
  assert.equal(requests.length, 1);
  const [[url, request]] = requests;
  assert.equal(url, 'https://api.buffer.com');
  assert.equal(request.method, 'POST');
  assert.equal(request.redirect, 'error');
  assert.equal(request.headers.Authorization, `Bearer ${input.token}`);
  assert.equal(request.headers['Content-Type'], 'application/json');
  const { query, variables } = JSON.parse(request.body);
  assert.match(query, /\$input: CreatePostInput!/);
  assert.match(query, /createPost\(input: \$input\)/);
  assert.ok(!query.includes(input.channelId) && !query.includes(input.text));
  assert.deepEqual(variables, { input: {
    channelId: input.channelId,
    text: input.text,
    schedulingType: 'automatic',
    mode: 'addToQueue',
    saveToDraft: true,
    assets: [],
    needsApproval: false,
  } });
});

const outcomes = [
  ['HTTP 401', 'rejected', () => new Response(input.token, { status: 401 })],
  ['HTTP 403', 'rejected', () => new Response(input.token, { status: 403 })],
  ['HTTP 307', 'uncertain', () => Response.redirect('https://example.invalid')],
  ['HTTP 429', 'uncertain', () => new Response(null, { status: 429 })],
  ['HTTP 503', 'uncertain', () => new Response(null, { status: 503 })],
  ['network failure', 'uncertain', () => { throw new Error(input.token); }],
  ['malformed JSON', 'uncertain', () => new Response(input.token)],
  ['missing result', 'uncertain', () => Response.json({ data: {} })],
  ['missing ID', 'uncertain', () => Response.json({ data: { createPost: { __typename: 'PostActionSuccess', post: {} } } })],
  ['reflected token as ID', 'uncertain', () => Response.json({
    data: { createPost: { __typename: 'PostActionSuccess', post: { id: input.token } } },
  })],
  ['GraphQL errors alongside data', 'uncertain', () => Response.json({
    ...success, errors: [{ message: input.token }],
  })],
  ['top-level GraphQL validation code', 'uncertain', () => Response.json({
    errors: [{ message: input.token, extensions: { code: 'GRAPHQL_VALIDATION_FAILED' } }],
  })],
  ['typed mutation error', 'rejected', () => Response.json({
    data: { createPost: { __typename: 'InvalidInputError', message: input.token } },
  })],
];

for (const [label, status, respond] of outcomes) {
  test(label, async () => {
    let calls = 0;
    const outcome = await sendBufferDraft({
      ...input,
      fetchImpl: async () => {
        calls += 1;
        return respond();
      },
    });
    assert.equal(calls, 1);
    assert.equal(outcome.status, status);
    assert.ok(outcome.message);
    assert.ok(!outcome.message.includes(input.token));
  });
}

for (const phase of ['fetch', 'body']) {
  test(`times out stalled ${phase} and aborts the request`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let signal;
    const pending = new Promise(() => {});
    const outcome = sendBufferDraft({
      ...input,
      fetchImpl: async (_url, request) => {
        signal = request.signal;
        return phase === 'fetch' ? pending : { status: 200, json: () => pending };
      },
    });
    await Promise.resolve();
    t.mock.timers.tick(10_000);
    assert.equal((await outcome).status, 'uncertain');
    assert.equal(signal.aborted, true);
  });
}
