import { readFile } from 'node:fs/promises';

function peerUrl(origin) {
  const url = new URL(origin);
  const local = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Expected an HTTPS origin.');
  }
  return new URL('/api/v1/summary', url);
}

function label(value) {
  return typeof value === 'string' && value.length <= 120 && value.trim().length > 0;
}

// Only copy fields used in the overview, even if a peer serves a richer payload.
function summary({ instanceId, now, brands }) {
  if (!label(instanceId) || !label(now) || !Number.isFinite(Date.parse(now)) ||
      !Array.isArray(brands)) throw new Error('Invalid summary.');
  const seen = new Set();
  return { instanceId, now, brands: brands.map(({ id, name, due, review, gaps, uncertain }) => {
    if (!label(id) || seen.has(id) || !label(name) ||
        ![due, review, gaps, uncertain].every(n => Number.isSafeInteger(n) && n >= 0)) {
      throw new Error('Invalid brand.');
    }
    seen.add(id);
    return { id, name, due, review, gaps, uncertain };
  }) };
}

async function readPeer(peer, index, fetchImpl) {
  const name = label(peer?.name) ? peer.name : 'Instance ' + (index + 1);
  try {
    if (!peer || !label(peer.name) || typeof peer.token !== 'string' ||
        !/^[A-Za-z0-9_-]{32,128}$/.test(peer.token)) throw new Error('Invalid reader configuration.');
    const response = await fetchImpl(peerUrl(peer.origin), {
      headers: { Authorization: 'Bearer ' + peer.token, Accept: 'application/json' },
      signal: AbortSignal.timeout(5000), redirect: 'error',
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new Error('Peer unavailable.');
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 512 * 1024) throw new Error('Summary too large.');
      chunks.push(chunk);
    }
    return { name, ...summary(JSON.parse(Buffer.concat(chunks).toString())) };
  } catch {
    return { name, error: 'Summary unavailable. Check the address and reader access.' };
  }
}

// Trusted operator file only. Request bodies never choose endpoints or credentials.
export async function readFederation({ file = process.env.POSTBOX_PEERS_FILE, fetchImpl = fetch } = {}) {
  if (!file) return { peers: [] };
  let list;
  try {
    list = JSON.parse(await readFile(file, 'utf8'));
    if (!Array.isArray(list) || list.length > 32) throw new Error('Invalid list.');
  } catch {
    return { peers: [{ name: 'Configuration', error: 'Check POSTBOX_PEERS_FILE. Use a JSON list of up to 32 peers.' }] };
  }
  return { peers: await Promise.all(list.map((item, index) => readPeer(item, index, fetchImpl))) };
}
