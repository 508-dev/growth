import { randomUUID } from 'node:crypto';
import { discoverTargets, networks } from './buffer.mjs';
import { discoverNative, isNative, validNativeId } from './native.mjs';

const builtins = ['instagram', 'threads', 'facebook_page', 'linkedin', 'facebook_group', 'reddit', 'email'];
const byNetwork = new Map(networks.map(network => [network.id, network]));
const slug = /^[a-z][a-z0-9-]{0,31}$/;
const tokenSuffix = ({ provider, id }) => `${provider}_${id.replaceAll('-', '_')}`.toUpperCase();
const variable = account => `POSTBOX_${tokenSuffix(account)}`;

// Only the owner can mutate this catalog. Provider credentials never enter SQLite.
export function createCatalog({ db, config, admin, discover, HttpError }) {
  const sql = query => db.prepare(query);

  function credentials(account) {
    const env = process.env[variable(account)] ?? process.env[`GROWTH_${tokenSuffix(account)}`];
    if (env !== undefined) return { token: env.trim(), source: 'env' };
    const token = admin?.getToken(account.provider, account.id);
    return { token, source: token ? 'file' : null };
  }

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
  async function getAccount(id) {
    if (typeof id !== 'string' || !slug.test(id)) invalid('Invalid account ID.');
    const account = await sql('SELECT * FROM accounts WHERE id=? AND archived=0').get(id);
    if (!account) throw new HttpError(404, 'not_found', 'Active account not found.');
    return account;
  }

  function verifiedTarget(row) {
    const [target, ...extra] = JSON.parse(row.targets);
    return extra.length === 0 && target?.id === row.targetId && target.network === row.network;
  }

  async function mappedNativeTargets(provider) {
    const rows = await sql(`SELECT d.targetId FROM destinations d JOIN accounts a ON a.id=d.accountId
      WHERE a.provider=? AND d.archived=0`).all(provider);
    return new Set(rows.map(row => row.targetId));
  }

  async function mappedBufferTargets() {
    const rows = await sql(`SELECT d.targetId FROM destinations d JOIN accounts a ON a.id=d.accountId
      WHERE a.provider='buffer' AND d.archived=0`).all();
    const legacy = config.brands.flatMap(b => Object.values(b.buffer ?? {}));
    return new Set([...legacy, ...rows.map(d => d.targetId)]);
  }

  async function accounts() {
    const assigned = await mappedBufferTargets();
    const rows = await sql(`SELECT a.*, (SELECT count(*) FROM destinations d
      WHERE d.accountId=a.id AND d.archived=0) AS count FROM accounts a ORDER BY a.rowid`).all();
    const nativeAssignments = new Map();
    for (const row of rows) {
      if (isNative(row.provider) && !nativeAssignments.has(row.provider)) {
        nativeAssignments.set(row.provider, await mappedNativeTargets(row.provider));
      }
    }
    return rows.map(row => {
      const { token, source } = credentials(row);
      return {
        ...row, archived: !!row.archived, env: variable(row),
        ready: !row.archived && !!token, tokenSource: source,
        targets: JSON.parse(row.targets).map(t => ({
          ...t, assigned: row.provider === 'buffer' ? assigned.has(t.id) : !!nativeAssignments.get(row.provider)?.has(t.id),
        })),
      };
    });
  }

  async function addAccount({ id, name, provider, plan, remoteId }) {
    if (typeof id !== 'string' || !slug.test(id)) invalid('Use a lowercase ID of up to 32 letters, numbers or hyphens.');
    const native = isNative(provider);
    if (!native && !['buffer', 'metricool'].includes(provider)) invalid('Choose a supported provider.');
    if (provider === 'buffer' && !['free', 'paid'].includes(plan)) invalid('Select the Buffer plan.');
    const pattern = provider === 'buffer' ? /^[a-zA-Z0-9_-]{1,128}$/ : /^\d{1,32}$/;
    if (typeof remoteId !== 'string' || !(native ? validNativeId(provider, remoteId) : pattern.test(remoteId))) invalid('Invalid organization or user ID.');
    const title = label(name);
    if (await sql(`SELECT 1 FROM accounts WHERE id=? OR
      (archived=0 AND provider=? AND (remoteId=? OR name=? COLLATE NOCASE))`).get(id, provider, remoteId, title)) {
      conflict('This account ID, name or provider account is already registered.');
    }
    await sql('INSERT INTO accounts(id,name,provider,plan,remoteId) VALUES(?,?,?,?,?)')
      .run(id, title, provider, provider === 'buffer' ? plan : null, remoteId);
    return { account: (await accounts()).find(account => account.id === id) };
  }

  function limits(network, provider) {
    const { limit, unit, bufferUnit, maxBytes } = byNetwork.get(network);
    return { limit, maxBytes, unit: provider === 'buffer' ? bufferUnit ?? unit : unit };
  }

  // One lookup per brand regardless of how many drafts reference its destinations.
  async function channels(brandId) {
    const brand = findBrand(brandId);
    if (!brand) return [];
    const result = builtins.map(id => {
      const linked = !!brand.buffer?.[id];
      const provider = linked ? 'buffer' : 'manual';
      return {
        id, name: byNetwork.get(id).name, network: id, provider, ...limits(id, provider),
        targetName: null, accountName: linked ? 'Default Buffer' : null, archived: false,
        canPublish: false, canBuffer: linked && !!process.env.BUFFER_TOKEN?.trim(),
      };
    });
    const targets = new Map();
    const rows = await sql(`SELECT d.*, a.provider, a.name AS accountName, a.remoteId, a.targets
      FROM destinations d LEFT JOIN accounts a ON d.accountId=a.id
      WHERE d.brandId=? ORDER BY d.rowid`).all(brandId);
    for (const row of rows) {
      const { limit, unit, maxBytes } = limits(row.network, row.provider);
      if (!row.archived && row.provider === 'buffer' && !targets.has(row.accountId)) {
        const list = JSON.parse(row.targets);
        targets.set(row.accountId, new Map(list.map(t => [t.id, t.network])));
      }
      const canBuffer = row.provider === 'buffer' && !row.archived &&
        !!credentials({ provider: row.provider, id: row.accountId }).token &&
        targets.get(row.accountId).get(row.targetId) === row.network;
      result.push({
        id: row.id, name: row.name, network: row.network, maxBytes, limit: row.maxLength ?? limit, unit,
        provider: row.provider ?? 'manual', accountName: row.accountName, targetName: row.targetName,
        archived: !!row.archived, canBuffer,
        canPublish: !!nativeCredentials(row),
      });
    }
    return result;
  }

  async function delivery(brandId, id) {
    const channel = (await channels(brandId)).find(c => c.id === id);
    if (!channel?.canBuffer) return null;
    if (builtins.includes(id)) {
      return { token: process.env.BUFFER_TOKEN.trim(), channelId: findBrand(brandId).buffer[id], network: id };
    }
    const row = await sql('SELECT * FROM destinations WHERE brandId=? AND id=? AND archived=0').get(brandId, id);
    if (!row) return null;
    const token = credentials({ provider: 'buffer', id: row.accountId }).token;
    return token ? { token, channelId: row.targetId, network: row.network } : null;
  }

  function nativeCredentials(row) {
    if (process.env.POSTBOX_ENABLE_PUBLISH !== '1' || row.archived ||
        !isNative(row.provider) || row.provider !== row.network ||
        !validNativeId(row.provider, row.remoteId) || !verifiedTarget(row)) return null;
    return credentials({ provider: row.provider, id: row.accountId }).token || null;
  }

  async function nativeDelivery(brandId, id) {
    const row = await sql(`SELECT d.*, a.provider, a.remoteId, a.targets
      FROM destinations d JOIN accounts a ON d.accountId=a.id
      WHERE d.brandId=? AND d.id=? AND d.archived=0 AND a.archived=0`).get(brandId, id);
    if (!row) return null;
    const token = nativeCredentials(row);
    if (!token) return null;
    const { provider, remoteId, targetId } = row;
    return { provider, remoteId, token, targetId };
  }

  async function addChannel({ brandId, network, name, accountId = null, targetId = null, limit = null }) {
    if (!findBrand(brandId)) invalid('Unknown brand.');
    const spec = byNetwork.get(network);
    if (!spec) invalid('Unknown network.');
    const title = label(name);
    if (/^(twitter|x)$/i.test(title)) invalid('Unsupported network.');
    if ((await channels(brandId)).some(c => !c.archived && c.name.toLowerCase() === title.toLowerCase())) {
      conflict('Choose a distinct destination name for this brand.');
    }
    if (limit !== null && (!Number.isSafeInteger(limit) || limit < 1 || limit > (spec.limit ?? 8000))) {
      invalid('Limit must be positive and within the network and editor limits.');
    }
    const account = accountId === null ? null : await getAccount(accountId);
    let targetName = null;
    if (targetId !== null || account?.provider === 'buffer' || isNative(account?.provider)) {
      const target = account && JSON.parse(account.targets).find(t => t.id === targetId);
      if (!target) invalid('Discover and select a target from this account first.');
      targetName = target.name;
      if (isNative(account.provider)) {
        if (account.provider !== network || target.network !== network ||
            !verifiedTarget({ targets: account.targets, targetId, network })) {
          invalid('Choose the matching verified native destination.');
        }
        if ((await mappedNativeTargets(account.provider)).has(targetId)) {
          conflict('This native destination is already assigned.');
        }
      }
      if (account.provider === 'buffer') {
        if (!spec.buffer || target.network !== network) invalid('Choose the matching Buffer network.');
        if ((await mappedBufferTargets()).has(targetId)) {
          conflict('This Buffer channel is already assigned.');
        }
        if (account.plan === 'free' &&
            (await sql('SELECT count(*) AS n FROM destinations WHERE accountId=? AND archived=0').get(accountId)).n >= 3) {
          conflict('This Free Buffer account already has three active destinations.');
        }
      }
    }
    const id = randomUUID();
    await sql(`INSERT INTO destinations(id,name,brandId,network,accountId,targetId,targetName,maxLength)
      VALUES(?,?,?,?,?,?,?,?)`).run(id, title, brandId, network, accountId, targetId, targetName, limit);
    return { channel: (await channels(brandId)).find(channel => channel.id === id) };
  }

  const inFlight = new Set();
  async function lookup(id) {
    const account = await getAccount(id);
    const { token } = credentials(account);
    if (!token) invalid('Set an account token before discovering destinations.');
    if (inFlight.has(id)) conflict('Discovery is already running for this account.');
    inFlight.add(id);
    try {
      let targets;
      try {
        const native = isNative(account.provider);
        const discoverAccount = discover ?? (native ? discoverNative : discoverTargets);
        targets = await discoverAccount({ provider: account.provider, remoteId: account.remoteId, token });
        if (native) {
          const target = targets?.[0];
          if (targets?.length !== 1 || target?.network !== account.provider ||
              typeof target.name !== 'string' || !target.name.trim() ||
              (account.provider === 'bluesky'
                ? typeof target.id !== 'string' || !target.id.startsWith('did:')
                : target.id !== account.remoteId)) {
            throw new Error('Unexpected native target.');
          }
          targets = [{ id: target.id, name: target.name, network: target.network }];
        }
      } catch {
        throw new HttpError(502, 'discovery_failed', 'Discovery failed. Check the account ID, permissions and provider limits.');
      }
      await db.transaction(async () => {
        if (credentials(account).token !== token) conflict('Account token changed during discovery.');
        const result = await sql('UPDATE accounts SET targets=? WHERE id=? AND archived=0')
          .run(JSON.stringify(targets), id);
        if (!result.changes) conflict('Account was archived during discovery.');
      });
      return { targets };
    } finally {
      inFlight.delete(id);
    }
  }

  async function archive(type, id) {
    if (type === 'accounts') {
      const account = await getAccount(id);
      if (await sql('SELECT 1 FROM destinations WHERE accountId=? AND archived=0').get(id)) {
        conflict('Archive this account’s destinations first.');
      }
      const result = await sql("UPDATE accounts SET archived=1,targets='[]' WHERE id=? AND archived=0").run(id);
      if (!result.changes) throw new HttpError(404, 'not_found', 'Active account not found.');
      admin?.setToken(account.provider, id, null, HttpError);
    } else {
      if (await sql("SELECT 1 FROM drafts WHERE channel=? AND status IN ('sending','uncertain','publishing','publish_uncertain')").get(id)) {
        conflict('Resolve pending delivery outcomes before archiving this destination.');
      }
      if (!(await sql('UPDATE destinations SET archived=1 WHERE id=? AND archived=0').run(id)).changes) {
        throw new HttpError(404, 'not_found', 'Active destination not found.');
      }
    }
    return { ok: true };
  }

  async function handle(path, body) {
    const route = path.slice('/api/v1/'.length);
    const discovery = /^accounts\/([a-z0-9-]+)\/discover$/.exec(route);
    if (discovery) return lookup(discovery[1]);
    const removal = /^(accounts|channels)\/([a-z0-9-]+)\/archive$/.exec(route);
    const tokenUpdate = /^accounts\/([a-z0-9-]+)\/token$/.exec(route);
    return db.transaction(async () => {
      if (route === 'accounts') return addAccount(body);
      if (route === 'channels') return addChannel(body);
      if (removal) return archive(removal[1], removal[2]);
      if (tokenUpdate && admin) {
        const account = await getAccount(tokenUpdate[1]);
        if (credentials(account).source === 'env') conflict('This account token is managed by an environment variable.');
        const { token } = body;
        if (token !== null && typeof token !== 'string') invalid('Provide a token or null.');
        admin.setToken(account.provider, account.id, token, HttpError);
        return { ok: true };
      }
      throw new HttpError(404, 'not_found', 'Resource not found.');
    });
  }

  return { networks, accounts, channels, delivery, nativeDelivery, handle };
}
