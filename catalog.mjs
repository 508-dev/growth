import { randomUUID } from 'node:crypto';
import { discoverTargets, networks } from './buffer.mjs';

const builtins = ['instagram', 'threads', 'facebook_page', 'linkedin', 'facebook_group', 'reddit', 'email'];
const byNetwork = new Map(networks.map(network => [network.id, network]));
const slug = /^[a-z][a-z0-9-]{0,31}$/;
const tokenSuffix = ({ provider, id }) => `${provider}_${id.replaceAll('-', '_')}`.toUpperCase();
const variable = account => `POSTBOX_${tokenSuffix(account)}`;

function accountToken(account) {
  const suffix = tokenSuffix(account);
  return (process.env[`POSTBOX_${suffix}`] ?? process.env[`GROWTH_${suffix}`])?.trim();
}

// Only the owner can mutate this catalog. Provider credentials never enter SQLite.
export function createCatalog({ db, config, discover = discoverTargets, HttpError }) {
  const sql = query => db.prepare(query);
  db.exec(`
    CREATE TABLE IF NOT EXISTS accounts (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, provider TEXT NOT NULL, plan TEXT,
      remoteId TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0, targets TEXT NOT NULL DEFAULT '[]'
    );
    CREATE UNIQUE INDEX IF NOT EXISTS active_account ON accounts(provider,remoteId) WHERE archived=0;
    CREATE TABLE IF NOT EXISTS destinations (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, brandId TEXT NOT NULL, network TEXT NOT NULL,
      accountId TEXT REFERENCES accounts(id), targetId TEXT, targetName TEXT, maxLength INTEGER,
      archived INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS brand_channels ON destinations(brandId);
  `);

  function invalid(message) {
    throw new HttpError(400, 'invalid_input', message);
  }

  function conflict(message) {
    throw new HttpError(409, 'conflict', message);
  }

  function label(value) {
    if (typeof value !== 'string' || !value.trim() || value.length > 80 || /[\x00-\x1f]/.test(value)) {
      invalid('Provide a name of up to 80 characters.');
    }
    return value.trim();
  }

  const findBrand = id => config.brands.find(b => b.id === id);
  function getAccount(id) {
    if (typeof id !== 'string' || !slug.test(id)) invalid('Invalid account ID.');
    const account = sql('SELECT * FROM accounts WHERE id=? AND archived=0').get(id);
    if (!account) throw new HttpError(404, 'not_found', 'Active account not found.');
    return account;
  }

  function mappedBufferTargets() {
    const rows = sql(`SELECT d.targetId FROM destinations d JOIN accounts a ON a.id=d.accountId
      WHERE a.provider='buffer' AND d.archived=0`).all();
    const legacy = config.brands.flatMap(b => Object.values(b.buffer ?? {}));
    return new Set([...legacy, ...rows.map(d => d.targetId)]);
  }

  function accounts() {
    const assigned = mappedBufferTargets();
    return sql(`SELECT a.*, (SELECT count(*) FROM destinations d
      WHERE d.accountId=a.id AND d.archived=0) AS count FROM accounts a ORDER BY a.rowid`).all()
      .map(row => ({
        ...row, archived: !!row.archived, env: variable(row),
        ready: !row.archived && !!accountToken(row),
        targets: JSON.parse(row.targets).map(t => ({
          ...t, assigned: row.provider === 'buffer' && assigned.has(t.id),
        })),
      }));
  }

  function addAccount({ id, name, provider, plan, remoteId }) {
    if (typeof id !== 'string' || !slug.test(id)) invalid('Use a lowercase ID of up to 32 letters, numbers or hyphens.');
    if (!['buffer', 'metricool'].includes(provider)) invalid('Choose Buffer or Metricool.');
    if (provider === 'buffer' && !['free', 'paid'].includes(plan)) invalid('Select the Buffer plan.');
    const pattern = provider === 'buffer' ? /^[a-zA-Z0-9_-]{1,128}$/ : /^\d{1,32}$/;
    if (typeof remoteId !== 'string' || !pattern.test(remoteId)) invalid('Invalid organization or user ID.');
    const title = label(name);
    if (sql(`SELECT 1 FROM accounts WHERE id=? OR
      (archived=0 AND provider=? AND (remoteId=? OR name=? COLLATE NOCASE))`).get(id, provider, remoteId, title)) {
      conflict('This account ID, name or provider account is already registered.');
    }
    sql('INSERT INTO accounts(id,name,provider,plan,remoteId) VALUES(?,?,?,?,?)')
      .run(id, title, provider, provider === 'buffer' ? plan : null, remoteId);
    return { account: accounts().find(account => account.id === id) };
  }

  function limits(network, provider) {
    const { limit, unit, bufferUnit, maxBytes } = byNetwork.get(network);
    return { limit, maxBytes, unit: provider === 'buffer' ? bufferUnit ?? unit : unit };
  }

  // One lookup per brand regardless of how many drafts reference its destinations.
  function channels(brandId) {
    const brand = findBrand(brandId);
    if (!brand) return [];
    const result = builtins.map(id => {
      const linked = !!brand.buffer?.[id];
      const provider = linked ? 'buffer' : 'manual';
      return {
        id, name: byNetwork.get(id).name, network: id, provider, ...limits(id, provider),
        targetName: null, accountName: linked ? 'Default Buffer' : null, archived: false,
        canBuffer: linked && !!process.env.BUFFER_TOKEN?.trim(),
      };
    });
    const targets = new Map();
    const rows = sql(`SELECT d.*, a.provider, a.name AS accountName
      FROM destinations d LEFT JOIN accounts a ON d.accountId=a.id
      WHERE d.brandId=? ORDER BY d.rowid`).all(brandId);
    for (const row of rows) {
      const { limit, unit, maxBytes } = limits(row.network, row.provider);
      if (!row.archived && row.provider === 'buffer' && !targets.has(row.accountId)) {
        const list = JSON.parse(getAccount(row.accountId).targets);
        targets.set(row.accountId, new Map(list.map(t => [t.id, t.network])));
      }
      const canBuffer = row.provider === 'buffer' && !row.archived &&
        !!accountToken({ provider: row.provider, id: row.accountId }) &&
        targets.get(row.accountId).get(row.targetId) === row.network;
      result.push({
        id: row.id, name: row.name, network: row.network, maxBytes, limit: row.maxLength ?? limit, unit,
        provider: row.provider ?? 'manual', accountName: row.accountName, targetName: row.targetName,
        archived: !!row.archived, canBuffer,
      });
    }
    return result;
  }

  function delivery(brandId, id) {
    const channel = channels(brandId).find(c => c.id === id);
    if (!channel?.canBuffer) return null;
    if (builtins.includes(id)) {
      return { token: process.env.BUFFER_TOKEN.trim(), channelId: findBrand(brandId).buffer[id], network: id };
    }
    const row = sql('SELECT * FROM destinations WHERE brandId=? AND id=? AND archived=0').get(brandId, id);
    const account = getAccount(row.accountId);
    return { token: accountToken(account), channelId: row.targetId, network: row.network };
  }

  function addChannel({ brandId, network, name, accountId = null, targetId = null, limit = null }) {
    if (!findBrand(brandId)) invalid('Unknown brand.');
    const spec = byNetwork.get(network);
    if (!spec) invalid('Unknown network.');
    const title = label(name);
    if (/^(twitter|x)$/i.test(title)) invalid('Unsupported network.');
    if (channels(brandId).some(c => !c.archived && c.name.toLowerCase() === title.toLowerCase())) {
      conflict('Choose a distinct destination name for this brand.');
    }
    if (limit !== null && (!Number.isSafeInteger(limit) || limit < 1 || limit > (spec.limit ?? 8000))) {
      invalid('Limit must be positive and within the network and editor limits.');
    }
    const account = accountId === null ? null : getAccount(accountId);
    let targetName = null;
    if (targetId !== null || account?.provider === 'buffer') {
      const target = account && JSON.parse(account.targets).find(t => t.id === targetId);
      if (!target) invalid('Discover and select a target from this account first.');
      targetName = target.name;
      if (account.provider === 'buffer') {
        if (!spec.buffer || target.network !== network) invalid('Choose the matching Buffer network.');
        if (mappedBufferTargets().has(targetId)) {
          conflict('This Buffer channel is already assigned.');
        }
        if (account.plan === 'free' &&
            sql('SELECT count(*) AS n FROM destinations WHERE accountId=? AND archived=0').get(accountId).n >= 3) {
          conflict('This Free Buffer account already has three active destinations.');
        }
      }
    }
    const id = randomUUID();
    sql(`INSERT INTO destinations(id,name,brandId,network,accountId,targetId,targetName,maxLength)
      VALUES(?,?,?,?,?,?,?,?)`).run(id, title, brandId, network, accountId, targetId, targetName, limit);
    return { channel: channels(brandId).find(channel => channel.id === id) };
  }

  const inFlight = new Set();
  async function lookup(id) {
    const account = getAccount(id);
    const token = accountToken(account);
    if (!token) invalid('Set the account token on the server and restart first.');
    if (inFlight.has(id)) conflict('Discovery is already running for this account.');
    inFlight.add(id);
    try {
      let targets;
      try {
        targets = await discover({ provider: account.provider, remoteId: account.remoteId, token });
      } catch {
        throw new HttpError(502, 'discovery_failed', 'Discovery failed. Check the account ID, permissions and provider limits.');
      }
      if (!sql('UPDATE accounts SET targets=? WHERE id=? AND archived=0').run(JSON.stringify(targets), id).changes) {
        conflict('Account was archived during discovery.');
      }
      return { targets };
    } finally {
      inFlight.delete(id);
    }
  }

  function archive(type, id) {
    if (type === 'accounts') {
      getAccount(id);
      if (sql('SELECT 1 FROM destinations WHERE accountId=? AND archived=0').get(id)) {
        conflict('Archive this account’s destinations first.');
      }
      sql("UPDATE accounts SET archived=1,targets='[]' WHERE id=?").run(id);
    } else {
      if (sql("SELECT 1 FROM drafts WHERE channel=? AND status IN ('sending','uncertain')").get(id)) {
        conflict('Resolve pending Buffer outcomes before archiving this destination.');
      }
      if (!sql('UPDATE destinations SET archived=1 WHERE id=? AND archived=0').run(id).changes) {
        throw new HttpError(404, 'not_found', 'Active destination not found.');
      }
    }
    return { ok: true };
  }

  function handle(path, body) {
    const route = path.slice('/api/v1/'.length);
    const discovery = /^accounts\/([a-z0-9-]+)\/discover$/.exec(route);
    if (discovery) return lookup(discovery[1]);
    const removal = /^(accounts|channels)\/([a-z0-9-]+)\/archive$/.exec(route);
    db.exec('BEGIN IMMEDIATE');
    try {
      let result;
      if (route === 'accounts') result = addAccount(body);
      else if (route === 'channels') result = addChannel(body);
      else if (removal) result = archive(removal[1], removal[2]);
      else throw new HttpError(404, 'not_found', 'Resource not found.');
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  return { networks, accounts, channels, delivery, handle };
}
