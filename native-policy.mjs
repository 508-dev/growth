import { isIP } from 'node:net';

// Returned to the owner. Never relay raw provider responses.
export const rejected = Object.freeze({
  settings: 'Check publishing settings and verify the destination again.',
  length: 'Shorten the post before publishing.',
  social: 'The post was rejected. Check the configured profile, token, and publishing permissions.',
  meta: 'Meta did not accept the publish request. Check the account, permissions and post.',
});
export const uncertain = Object.freeze({
  social: 'The provider may have received the post. Check the destination for it before retrying.',
  meta: 'Meta did not confirm publication. Check the destination before trying again.',
});

export function publishMessage(outcome, token) {
  const { status, message } = outcome ?? {};
  const allowed = status === 'rejected' ? rejected : status === 'uncertain' ? uncertain : {};
  if (Object.values(allowed).includes(message) && !message.includes(token)) return message;
  return status === 'rejected'
    ? 'The provider rejected the post. Check the channel settings and draft.'
    : 'The provider did not confirm publication. Check the account before retrying.';
}

// The provider retrieves the image. Postbox never fetches or previews the URL.
export function validInstagramImage(text) {
  if (typeof text !== 'string' || text.length > 2048 || /[\s\\#\x00-\x1f\x7f]/u.test(text)
      || !/^https:\/\/[^/]/i.test(text) || text.split('/')[2].includes('@')) return false;
  const url = URL.parse(text);
  if (!url || url.username || url.password) return false;
  const host = url.hostname.replace(/\.$/, '');
  return host.includes('.') && !isIP(host) && !/(?:^|\.)(?:localhost|local|internal|home\.arpa)$/.test(host)
    && host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
}
