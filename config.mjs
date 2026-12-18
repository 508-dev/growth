import { createHash, randomBytes, randomUUID } from 'node:crypto';

export const demoBrands = [
  { id: 'tide', name: 'Tide Atlas', timezone: 'America/Los_Angeles' },
  { id: 'fern', name: 'Fern & Fold', timezone: 'Europe/London' },
];

export function newInstance(brands) {
  return { instanceId: randomUUID(), brands, users: [] };
}

export function provision(config, name, role, brandIds) {
  const token = randomBytes(32).toString('base64url');
  const tokenHash = createHash('sha256').update(token).digest('hex');
  config.users.push({ name, role, brandIds, tokenHash });
  validate(config);
  return token;
}

const label = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 80 && !value.includes('\0');
export const isInstanceId = label;

export function validate(config) {
  const check = (valid, message) => {
    if (!valid) throw new Error(message);
  };
  const slug = value => typeof value === 'string' && /^[a-z][a-z0-9-]{0,39}$/.test(value);
  check(isInstanceId(config?.instanceId), 'Missing instance ID');
  check(Array.isArray(config.brands) && config.brands.length, 'Add at least one brand');
  const ids = new Set();
  const channels = new Set();
  for (const brand of config.brands) {
    check(slug(brand.id) && !ids.has(brand.id) && label(brand.name), 'Invalid or duplicate brand');
    check(brand.overview === undefined || typeof brand.overview === 'boolean', 'Invalid overview flag');
    ids.add(brand.id);
    check(label(brand.timezone), 'Missing brand timezone');
    try {
      new Intl.DateTimeFormat('en', { timeZone: brand.timezone });
    } catch {
      throw new Error('Invalid brand timezone');
    }
    if (brand.buffer !== undefined) {
      check(brand.buffer && typeof brand.buffer === 'object' && !Array.isArray(brand.buffer), 'Invalid Buffer mapping');
      for (const [channel, target] of Object.entries(brand.buffer)) {
        check(['linkedin', 'threads'].includes(channel) && label(target) && !channels.has(target),
          'Invalid or duplicate Buffer target');
        channels.add(target);
      }
    }
  }
  check(Array.isArray(config.users) && config.users.filter(u => u.role === 'owner').length === 1,
    'Configure exactly one owner');
  const names = new Set();
  const hashes = new Set();
  for (const user of config.users) {
    check(slug(user.name) && !names.has(user.name), 'Use a unique lowercase user slug');
    check(typeof user.tokenHash === 'string' && /^[a-f0-9]{64}$/.test(user.tokenHash)
      && !hashes.has(user.tokenHash), 'Invalid or duplicate user token hash');
    check(['owner', 'editor', 'agent', 'reader'].includes(user.role), 'Unknown role');
    check(Array.isArray(user.brandIds) && (user.role === 'owner' || user.brandIds.length)
      && user.brandIds.every(id => ids.has(id)), 'Invalid brand scope');
    names.add(user.name);
    hashes.add(user.tokenHash);
  }
}
