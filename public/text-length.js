const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const encoder = new TextEncoder();

export function countText(text, unit) {
  if (unit === 'UTF-16 units') return text.length;
  if (unit === 'bytes') return encoder.encode(text).length;
  if (unit === 'characters') return [...text].length;
  if (unit === 'graphemes') return [...segmenter.segment(text)].length;
  throw new RangeError('Unsupported text counting unit.');
}

function trimUrlEnd(candidate) {
  let parentheses = 0;
  let brackets = 0;
  for (const character of candidate) {
    if (character === '(') parentheses += 1;
    if (character === ')') parentheses -= 1;
    if (character === '[') brackets += 1;
    if (character === ']') brackets -= 1;
  }

  let end = candidate.length;
  while (end > 0) {
    const character = candidate[end - 1];
    if (character === ')' && parentheses < 0) parentheses += 1;
    else if (character === ']' && brackets < 0) brackets += 1;
    else if (!/[.,!?;:'…。，！？；：]/u.test(character)) break;
    end -= 1;
  }
  return candidate.slice(0, end);
}

// https://developers.buffer.com/guides/character-limits.html
// Use the URL parser for validation and the typed text for length, including Unicode hostnames.
export function measureText(text, { network, unit, provider }) {
  const bytes = countText(text, 'bytes');
  if (provider === network || (network !== 'linkedin' && network !== 'bluesky')) {
    return { count: unit === 'bytes' ? bytes : countText(text, unit), bytes, links: 0 };
  }

  let count = 0;
  let links = 0;
  let cursor = 0;
  for (const match of text.matchAll(/(?<![\p{L}\p{N}_@])https?:\/\/[^\s<>"“”‘’]+/giu)) {
    const candidate = trimUrlEnd(match[0]);
    const schemeEnd = candidate.indexOf('://') + 3;
    const address = candidate.slice(schemeEnd);
    const authority = address.split(/[/?#]/u, 1)[0];
    if (!authority || /\\|%(?![\da-f]{2})/iu.test(candidate)) continue;
    const url = URL.parse(candidate);
    if (!url) continue;
    const hostname = url.hostname.replace(/\.$/u, '');
    if (!hostname.includes('.') && !hostname.startsWith('[')) continue;

    const host = authority.slice(authority.lastIndexOf('@') + 1);
    const remainder = address.slice(authority.length);
    count += countText(text.slice(cursor, match.index), unit);
    count += network === 'linkedin'
      ? 24
      : countText(host, unit) + Math.min(16, countText(remainder, unit));
    links += 1;
    cursor = match.index + candidate.length;
  }
  count += countText(text.slice(cursor), unit);
  return { count, bytes, links };
}
