import assert from 'node:assert/strict';
import test from 'node:test';
import { measureText } from '../public/text-length.js';

const linkedin = { network: 'linkedin', unit: 'UTF-16 units', provider: 'manual' };
const bluesky = { network: 'bluesky', unit: 'graphemes', provider: 'manual' };

test('LinkedIn weights both short and long links at 24 UTF-16 units', () => {
  const text = '💡 (https://x.test), https://example.invalid/a(b)?x=long#anchor!';
  assert.deepEqual(measureText(text, linkedin), {
    count: 2 + 6 + 48,
    bytes: Buffer.byteLength(text),
    links: 2,
  });
});

test('Bluesky keeps the typed host, counts short suffixes, and caps long suffixes', () => {
  const text = '(https://雪.test/p(a)?q=é#z), https://example.invalid/abcdefghijklmnopqrstuvwxyz!';
  const expected = '(雪.test/p(a)?q=é#z), example.invalid0123456789abcdef!';
  assert.deepEqual(measureText(text, bluesky), {
    count: [...expected].length,
    bytes: Buffer.byteLength(text),
    links: 2,
  });
  assert.equal(measureText('https://x.test', bluesky).count, 'x.test'.length);
});

test('invalid and non-HTTP URLs retain their raw length', () => {
  const text = 'https:///bad http://?nohost https://[broken] https://x.test/%zz ftp://example.invalid xhttps://x.test';
  assert.deepEqual(measureText(text, linkedin), { count: text.length, bytes: text.length, links: 0 });
});

test('single-label hosts stay raw even when other URL components contain dots', () => {
  const text = 'https://word/longpath https://word/file.txt?q=a.b https://word./p https://名/a.b';
  for (const destination of [linkedin, bluesky]) {
    assert.deepEqual(measureText(text, destination), {
      count: text.length, bytes: Buffer.byteLength(text), links: 0,
    });
  }
});

test('Unicode domains and valid IPv6 literals still receive link weighting', () => {
  const text = 'https://雪。test/p https://[2001:db8::1]/p';
  const bytes = Buffer.byteLength(text);
  assert.deepEqual(measureText(text, linkedin), { count: 49, bytes, links: 2 });
  assert.deepEqual(measureText(text, bluesky), {
    count: '雪。test/p [2001:db8::1]/p'.length, bytes, links: 2,
  });
});

test('only LinkedIn and Bluesky weight URLs, while Threads follows the supplied unit', () => {
  const text = '💡é https://x.test';
  assert.deepEqual(measureText(text, { network: 'threads', unit: 'bytes' }), {
    count: Buffer.byteLength(text), bytes: Buffer.byteLength(text), links: 0,
  });
  assert.deepEqual(measureText(text, { network: 'threads', unit: 'UTF-16 units' }), {
    count: text.length, bytes: Buffer.byteLength(text), links: 0,
  });
});
