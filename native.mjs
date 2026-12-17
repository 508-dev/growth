import { rejected } from './native-policy.mjs';
import { discoverSocial, publishSocial } from './native-social.mjs';
import { discoverMeta, publishMeta } from './native-meta.mjs';
import { networks } from './buffer.mjs';
import { measureText } from './public/text-length.js';

const meta = new Set(['threads', 'facebook_page', 'instagram']);
const social = new Set(['linkedin', 'bluesky', 'mastodon']);
const hostname = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function isNative(provider) {
  return meta.has(provider) || social.has(provider);
}

export function validNativeId(provider, remoteId) {
  if (typeof remoteId !== 'string' || remoteId.length > 253 || /\s/.test(remoteId)) return false;
  if (meta.has(provider)) return /^\d{1,32}$/.test(remoteId);
  if (provider === 'linkedin') return /^[a-zA-Z0-9_-]{1,128}$/.test(remoteId);
  if (provider === 'bluesky') return hostname.test(remoteId);
  if (provider === 'mastodon') {
    const [id, host, ...rest] = remoteId.split('@');
    return !rest.length && /^\d{1,32}$/.test(id) && hostname.test(host)
      && (process.env.POSTBOX_MASTODON_HOSTS ?? '').split(',').some(entry => entry.trim() === host);
  }
  return false;
}

function validConnection({ provider, remoteId, token }) {
  return validNativeId(provider, remoteId) && typeof token === 'string' && !!token.trim();
}

export async function discoverNative(input) {
  if (!validConnection(input)) throw new Error('Check the direct account settings.');
  if (meta.has(input.provider)) return discoverMeta(input);
  return discoverSocial(input);
}

export async function publishNative(input) {
  const { provider, text } = input;
  const network = networks.find(item => item.id === provider);
  if (process.env.POSTBOX_ENABLE_PUBLISH !== '1' || !validConnection(input) || !network ||
      typeof text !== 'string' || !text.trim() || !input.targetId) {
    return { status: 'rejected', message: rejected.settings };
  }
  const { count, bytes } = measureText(text, { network: provider, provider, unit: network.unit });
  if (count > network.limit || (network.maxBytes && bytes > network.maxBytes)) {
    return { status: 'rejected', message: rejected.length };
  }
  if (meta.has(provider)) return publishMeta(input);
  return publishSocial(input);
}
