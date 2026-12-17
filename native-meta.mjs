import { isIP } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

const networks = new Map([
  ['facebook_page', { base: 'https://graph.facebook.com/v26.0/', fields: 'id,name,category', label: 'Facebook Page' }],
  ['threads', { base: 'https://graph.threads.com/v1.0/', fields: 'id,username', label: 'Threads' }],
  ['instagram', { base: 'https://graph.instagram.com/v26.0/', fields: 'user_id,username', label: 'Instagram' }],
]);
const rejected = { status: 'rejected', message: 'Meta did not accept the publish request. Check the account, permissions and post.' };
const uncertain = { status: 'uncertain', message: 'Meta did not confirm publication. Check the destination before trying again.' };
const maxResponseBytes = 64 * 1024;
const numericId = value => typeof value === 'string' && /^[0-9]{1,64}$/.test(value);

async function readJson(response) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let json = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        return JSON.parse(json + decoder.decode(), (key, value, context) => {
          if (key !== 'user_id' || typeof value !== 'number') return value;
          // Instagram can encode its identifier as an integer beyond Number precision.
          return numericId(context?.source) ? context.source : null;
        });
      }
      bytes += value.byteLength;
      if (bytes > maxResponseBytes) throw new Error();
      json += decoder.decode(value, { stream: true });
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function request({ base, token, fetchImpl }, path, { fields, form } = {}) {
  const url = new URL(path, base);
  if (fields) url.searchParams.set('fields', fields);
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error());
    }, 5000);
  });
  const operation = async () => {
    const response = await fetchImpl(url, {
      method: form ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + token },
      body: form && new URLSearchParams(form),
      redirect: 'error',
      signal: controller.signal,
    });
    if (response.redirected) throw new Error();
    return { ok: response.ok, status: response.status, data: await readJson(response) };
  };
  try {
    return await Promise.race([operation(), timeout]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

function connection(provider, remoteId, token, fetchImpl) {
  const network = networks.get(provider);
  if (!network || !numericId(remoteId) || typeof token !== 'string' || !token.trim()) throw new Error();
  return { ...network, provider, remoteId, token, fetchImpl };
}

async function identity(account) {
  const { provider, remoteId, fields, label, token } = account;
  const { ok, data } = await request(account, 'me', { fields });
  if (!ok || !data || data.error) throw new Error();
  const id = provider === 'instagram' ? data.user_id : data.id;
  if (id !== remoteId || id.includes(token)) throw new Error();
  if (provider === 'facebook_page' && (typeof data.category !== 'string' || !data.category.trim())) throw new Error();
  const rawName = provider === 'facebook_page' ? data.name : data.username;
  const name = typeof rawName === 'string' ? rawName.replace(/[\p{Cc}\p{Cf}]/gu, '').trim() : '';
  return { id, name: name && !name.includes(token) ? name.slice(0, 80) : label, network: provider };
}

export async function discoverMeta({ provider, remoteId, token, fetchImpl = globalThis.fetch }) {
  try {
    return [await identity(connection(provider, remoteId, token, fetchImpl))];
  } catch {
    throw new Error('Could not verify the Meta account. Check its ID, token and permissions.');
  }
}

async function prepareContainer(account, text, imageUrl) {
  const instagram = account.provider === 'instagram';
  const create = instagram ? 'media' : 'threads';
  const form = instagram ? { image_url: imageUrl, caption: text } : { media_type: 'TEXT', text };
  const { ok, data } = await request(account, account.remoteId + '/' + create, { form });
  const id = data?.id;
  if (!ok || data.error || !numericId(id) || id.includes(account.token)) throw new Error();

  const field = instagram ? 'status_code' : 'status';
  for (let attempt = 0; attempt < 5; attempt++) {
    if (attempt) await delay(2000);
    const status = await request(account, id, { fields: field });
    if (!status.ok || status.data?.error || status.data?.id !== id) throw new Error();
    if (status.data[field] === 'FINISHED') return id;
    if (status.data[field] !== 'IN_PROGRESS') throw new Error();
  }
  throw new Error();
}

function verifyImage(imageUrl) {
  if (typeof imageUrl !== 'string' || imageUrl.length > 2048 || imageUrl.includes('\0')) throw new Error();
  const text = imageUrl;
  const url = /^https:\/\/[^/]/i.test(text) && !/[\s\\]/u.test(text) ? URL.parse(text) : null;
  const host = url?.hostname.replace(/\.$/, '');
  if (!url || url.username || url.password || text.includes('#') || text.split('/')[2].includes('@') ||
      !host.includes('.') || isIP(host) || /(?:^|\.)(?:localhost|local|internal|home\.arpa)$/.test(host) ||
      !host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    throw new Error();
  }
}

export async function publishMeta({ provider, remoteId, token, targetId, text, imageUrl, fetchImpl = globalThis.fetch }) {
  let account, path, form;
  try {
    account = connection(provider, remoteId, token, fetchImpl);
    if (remoteId !== targetId || typeof text !== 'string' || !text.trim()) throw new Error();
    if (provider === 'instagram') verifyImage(imageUrl);
    await identity(account);
    if (provider === 'facebook_page') {
      path = remoteId + '/feed';
      form = { message: text };
    } else {
      form = { creation_id: await prepareContainer(account, text, imageUrl) };
      path = remoteId + (provider === 'instagram' ? '/media_publish' : '/threads_publish');
    }
  } catch {
    return { ...rejected };
  }

  try {
    const { ok, status, data } = await request(account, path, { form });
    const id = data?.id;
    const valid = numericId(id) || (provider === 'facebook_page' && typeof id === 'string'
      && id.startsWith(remoteId + '_') && numericId(id.slice(remoteId.length + 1)));
    if (ok && !data?.error && valid && !id.includes(token)) return { status: 'success', id };
    if ([400, 401, 403, 404, 429].includes(status) && Number.isInteger(data?.error?.code) && data.error.is_transient !== true && !id) {
      return { ...rejected };
    }
  } catch {
    // A failed response can arrive after Meta has accepted the final write.
  }
  return { ...uncertain };
}
