import { createHash } from 'node:crypto';

const DISCOVERY_ERROR = 'Check the configured profile, token, and permissions.';
const REJECTED = 'The post was rejected. Check the configured profile, token, and publishing permissions.';
const UNCERTAIN = 'The provider may have received the post. Check the destination for it before retrying.';
const NUMERIC_ID = /^\d+$/;
const DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const BSKY = 'https://bsky.social/xrpc';
const COLLECTION = 'app.bsky.feed.post';
const MAX_RESPONSE_BYTES = 64 * 1024;
const TIMEOUT_MS = 5000;

function matches(value, pattern) {
  return typeof value === 'string' && pattern.test(value);
}

function mastodonHost(remoteId) {
  const match = /^(\d+)@(.+)$/.exec(remoteId);
  const host = match?.[2];
  const allowed = (process.env.POSTBOX_MASTODON_HOSTS ?? '').split(',').map(value => value.trim());
  if (!matches(host, DOMAIN) || host.length > 253 || !allowed.includes(host)) {
    throw new Error(DISCOVERY_ERROR);
  }
  return { host, localId: match[1] };
}

async function readJson(response, signal) {
  if (response.body === null) throw new Error();
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let body = '';
  try {
    signal.throwIfAborted();
    if (Number(response.headers.get('content-length')) > MAX_RESPONSE_BYTES) throw new Error();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return JSON.parse(body + decoder.decode());
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) throw new Error();
      body += decoder.decode(value, { stream: true });
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}

async function request(fetchImpl, url, options, consume) {
  const controller = new AbortController();
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error());
      controller.abort();
    }, TIMEOUT_MS);
  });
  try {
    return await Promise.race([deadline, (async () => {
      const response = await fetchImpl(url, { ...options, redirect: 'error', signal: controller.signal });
      if (response.redirected) throw new Error();
      return consume(response, controller.signal);
    })()]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

function options(token, body, headers = {}) {
  const auth = token ? { Authorization: `Bearer ${token}` } : {};
  return body === undefined ? { headers: auth } : {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  };
}

async function verifiedJson(fetchImpl, url, requestOptions) {
  return request(fetchImpl, url, requestOptions, (response, signal) => {
    if (response.status !== 200) throw new Error();
    return readJson(response, signal);
  });
}

function displayName(name, fallback, ...secrets) {
  return typeof name === 'string' && name.trim() && name.length <= 256
    && !secrets.some(secret => secret && name.includes(secret)) ? name : fallback;
}

async function verify({ provider, remoteId, token, fetchImpl }) {
  if (typeof remoteId !== 'string' || typeof token !== 'string' || !token.trim()) throw new Error();

  switch (provider) {
    case 'linkedin': {
      if (!matches(remoteId, /^[A-Za-z0-9_-]{1,255}$/)) throw new Error();
      const profile = await verifiedJson(fetchImpl, 'https://api.linkedin.com/v2/userinfo', options(token));
      if (profile.sub !== remoteId) throw new Error();
      return { id: remoteId, name: displayName(profile.name, remoteId, token) };
    }
    case 'mastodon': {
      const { host, localId } = mastodonHost(remoteId);
      const profile = await verifiedJson(fetchImpl, `https://${host}/api/v1/accounts/verify_credentials`, options(token));
      if (profile.id !== localId) throw new Error();
      return { id: remoteId, name: displayName(profile.display_name, remoteId, token) };
    }
    case 'bluesky': {
      if (!matches(remoteId, DOMAIN) || remoteId.length > 253) throw new Error();
      const session = await verifiedJson(fetchImpl, `${BSKY}/com.atproto.server.createSession`, options(null, {
        identifier: remoteId,
        password: token,
      }));
      if (session.handle !== remoteId || !matches(session.did, /^did:(?:plc|web):[A-Za-z0-9._:%-]+$/)
          || !matches(session.accessJwt, /^[A-Za-z0-9._-]+$/)) throw new Error();
      return { id: session.did, name: remoteId, accessJwt: session.accessJwt };
    }
    default:
      throw new Error();
  }
}

export async function discoverSocial({ fetchImpl = globalThis.fetch, ...identity } = {}) {
  try {
    const { id, name } = await verify({ ...identity, fetchImpl });
    return [{ id, name, network: identity.provider }];
  } catch {
    throw new Error(DISCOVERY_ERROR);
  }
}

function writeRequest({ provider, remoteId, token, text, draftId, version }, target) {
  switch (provider) {
    case 'linkedin':
      return {
        url: 'https://api.linkedin.com/rest/posts',
        requestOptions: options(token, {
          author: `urn:li:person:${target.id}`,
          commentary: text.replace(/[|{}@\[\]()<>#\\*_~]/g, '\\$&'),
          visibility: 'PUBLIC',
          distribution: { feedDistribution: 'MAIN_FEED' },
          lifecycleState: 'PUBLISHED',
        }, { 'LinkedIn-Version': '202608', 'X-Restli-Protocol-Version': '2.0.0' }),
        readId: response => {
          if (response.status !== 201) throw new Error();
          const id = response.headers.get('x-restli-id');
          if (!matches(id, /^urn:li:(?:share|ugcPost):\d+$/)) throw new Error();
          return id;
        },
      };
    case 'mastodon': {
      const { host } = mastodonHost(remoteId);
      if ((typeof draftId !== 'string' && !Number.isSafeInteger(draftId)) || draftId === ''
          || !Number.isSafeInteger(version) || version < 0) throw new Error();
      const key = createHash('sha256').update(JSON.stringify([String(draftId), version])).digest('hex');
      return {
        url: `https://${host}/api/v1/statuses`,
        requestOptions: options(token, { status: text, visibility: 'public' }, { 'Idempotency-Key': key }),
        readId: async (response, signal) => {
          const { id } = await readJson(response, signal);
          if (!matches(id, NUMERIC_ID)) throw new Error();
          return id;
        },
      };
    }
    case 'bluesky': {
      const prefix = `at://${target.id}/${COLLECTION}/`;
      return {
        url: `${BSKY}/com.atproto.repo.createRecord`,
        requestOptions: options(target.accessJwt, {
          repo: target.id,
          collection: COLLECTION,
          record: { $type: COLLECTION, text, createdAt: new Date().toISOString() },
        }),
        readId: async (response, signal) => {
          const { uri } = await readJson(response, signal);
          if (typeof uri !== 'string' || !uri.startsWith(prefix)
              || !matches(uri.slice(prefix.length), /^[A-Za-z0-9._~:-]{1,512}$/)
              || uri.endsWith('/.') || uri.endsWith('/..')) throw new Error();
          return uri;
        },
      };
    }
  }
}

export async function publishSocial({ fetchImpl = globalThis.fetch, ...input } = {}) {
  const rejection = { status: 'rejected', message: REJECTED };
  let write;
  try {
    if (typeof input.text !== 'string' || !input.text.trim() || !input.targetId) return rejection;
    const target = await verify({ ...input, fetchImpl });
    if (target.id !== input.targetId) return rejection;
    write = writeRequest(input, target);
  } catch {
    return rejection;
  }

  try {
    return await request(fetchImpl, write.url, write.requestOptions, async (response, signal) => {
      if (response.status >= 400 && response.status < 500 && response.status !== 408) return rejection;
      if (!response.ok) throw new Error();
      return { status: 'success', id: await write.readId(response, signal) };
    });
  } catch {
    return { status: 'uncertain', message: UNCERTAIN };
  }
}
