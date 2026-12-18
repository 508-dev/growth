import dns from 'node:dns/promises';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';

const maxReplyBytes = 8 * 1024 * 1024;
const failure = () => new Error('Workspace request failed.');

const blocked = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.31.196.0', 24], ['192.52.193.0', 24], ['192.88.99.0', 24],
  ['192.168.0.0', 16], ['192.175.48.0', 24], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
]) {
  blocked.addSubnet(network, prefix, 'ipv4');
}

const globalIPv6 = new BlockList();
globalIPv6.addSubnet('2000::', 3, 'ipv6');
for (const [network, prefix] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16],
  ['2620:4f:8000::', 48], ['3fff::', 20],
]) {
  blocked.addSubnet(network, prefix, 'ipv6');
}

function publicAddress({ address, family }) {
  if (typeof address !== 'string' || address.includes('%') || isIP(address) !== family) return false;
  if (family === 4) return !blocked.check(address, 'ipv4');
  return family === 6 && globalIPv6.check(address, 'ipv6') && !blocked.check(address, 'ipv6');
}

export function normalizeOrigin(input) {
  if (typeof input !== 'string') throw failure();
  const match = /^https:\/\/([a-z0-9.-]+)(?::([0-9]{1,5}))?\/?$/i.exec(input);
  if (!match || match[0] !== input) throw failure();
  const [, hostname, port] = match;
  const labels = hostname.split('.');
  if (hostname.length > 253 || labels.length < 2 ||
      labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label)) ||
      /^(localhost|local|internal|invalid|onion|test|arpa)$/i.test(labels.at(-1)) ||
      (port && (Number(port) === 0 || Number(port) > 65535))) throw failure();

  try {
    const url = new URL(input);
    if (isIP(url.hostname) || url.hostname !== hostname.toLowerCase()) throw failure();
    return url.origin;
  } catch {
    throw failure();
  }
}

export async function workspaceRequest({ origin, path, body, token } = {}) {
  let timeout;
  const controller = new AbortController();
  try {
    const url = new URL(normalizeOrigin(origin));
    if (typeof path !== 'string' || !/^\/api\/v1(?:\/[a-z0-9_-]+)+$/i.test(path) ||
        /\s/.test(path) || (token !== undefined &&
        (typeof token !== 'string' || !/^[A-Za-z0-9._~+/-]+=*$/.test(token) || /\s/.test(token)))) {
      throw failure();
    }

    const mutation = body !== undefined;
    const deadline = new Promise((_, reject) => {
      timeout = setTimeout(() => {
        controller.abort();
        reject(failure());
      }, mutation ? 90_000 : 8_000);
    });
    const result = async () => {
      const addresses = await dns.lookup(url.hostname, { all: true });
      if (controller.signal.aborted || !addresses.length || !addresses.every(publicAddress)) throw failure();

      const { address, family } = addresses[0];
      const payload = mutation ? Buffer.from(JSON.stringify(body)) : undefined;
      const headers = { Accept: 'application/json' };
      if (token !== undefined) headers.Authorization = 'Bearer ' + token;
      if (payload) {
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = payload.length;
      }

      return new Promise((resolve, reject) => {
        const req = https.request(url, {
          path,
          method: mutation ? 'POST' : 'GET',
          headers,
          agent: false,
          rejectUnauthorized: true,
          servername: url.hostname,
          signal: controller.signal,
          // Keep the hostname for TLS and use only the address already checked above.
          lookup(hostname, options, callback) {
            if (hostname !== url.hostname) return callback(failure());
            if (options.all) return callback(null, [{ address, family }]);
            callback(null, address, family);
          },
        }, async response => {
          try {
            const status = response.statusCode;
            if (status >= 300 && status < 400 ||
                Number(response.headers['content-length']) > maxReplyBytes) throw failure();

            const chunks = [];
            let bytes = 0;
            for await (const chunk of response) {
              bytes += chunk.length;
              if (bytes > maxReplyBytes) throw failure();
              chunks.push(chunk);
            }
            resolve({ status, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
          } catch {
            req.destroy();
            reject(failure());
          }
        });
        req.on('error', reject);
        req.end(payload);
      });
    };

    return await Promise.race([deadline, result()]);
  } catch {
    throw failure();
  } finally {
    clearTimeout(timeout);
  }
}
