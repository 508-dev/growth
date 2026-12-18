import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writePrivate } from './admin.mjs';
import { isInstanceId } from './config.mjs';

const allowedPermissions = ['draft', 'review', 'deliver', 'publish', 'agent'];
const agentSuffix = ' (agent)';
const inviteLifetime = 15 * 60_000;
const attemptWindow = 60_000;
const attemptLimit = 20;
const linkLimit = 8;
const redeemFields = ['instanceId', 'brandIds', 'permissions', 'token', 'agentToken'];

const secret = () => randomBytes(32).toString('base64url');
const hash = value => createHash('sha256').update(value).digest('hex');
const isSecret = value => typeof value === 'string' && /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(value);
const isLabel = value => typeof value === 'string' && value.length > 0 && value.length <= 80
  && value === value.trim() && !/[\x00-\x1f\x7f]/.test(value);
const isBrandId = value => typeof value === 'string' && /^[a-z][a-z0-9-]{0,39}$/.test(value);
const isList = (value, check) => Array.isArray(value) && new Set(value).size === value.length
  && [...value].every(check);
const isPermissions = value => isList(value, permission => allowedPermissions.includes(permission));
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const isRecord = item => isObject(item) && typeof item.id === 'string' && /^[a-f0-9-]{36}$/.test(item.id)
  && isLabel(item.name) && isList(item.brandIds, isBrandId) && item.brandIds.length > 0 && isPermissions(item.permissions);
const isTimestamp = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
const isGrant = item => isRecord(item) && isTimestamp(item.createdAt) && isTimestamp(item.expiresAt)
  && (item.status === 'pending' ? isHash(item.codeHash)
    : item.status === 'active' && isInstanceId(item.hubInstanceId) && isHash(item.tokenHash)
      && (item.permissions.includes('agent') ? isHash(item.agentTokenHash) : item.agentTokenHash === undefined));
const isLink = item => isRecord(item) && isOrigin(item.origin) && isInstanceId(item.instanceId) && isSecret(item.token)
  && (item.agentName === null ? item.agentToken === undefined && item.agentTokenHash === undefined
    : isLabel(item.agentName) && item.permissions.includes('agent') && isSecret(item.agentToken)
      && item.token !== item.agentToken && isHash(item.agentTokenHash));

function isOrigin(value) {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.origin === value;
  } catch {
    return false;
  }
}

function publicGrant({ id, name, brandIds, permissions, createdAt, expiresAt, status }) {
  return { id, name, brandIds, permissions, createdAt, expiresAt, status };
}

function publicLink({ id, name, origin, instanceId, brandIds, permissions, agentName }) {
  return { id, name, origin, instanceId, brandIds, permissions, agentName };
}

export function createGrants({ dir, config, clock, HttpError }) {
  const path = join(dir, 'workspaces.json');
  const instanceId = config.instanceId;
  const connecting = new Set();
  const connectingIds = new Set();
  let invalidAttempts = [];
  let pendingHashes;
  const unavailable = () => new HttpError(503, 'workspace_storage_unavailable',
    'Workspace storage is unavailable. Check workspaces.json and refresh.');

  function read() {
    let state;
    try {
      state = JSON.parse(readFileSync(path, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return { instanceId, grants: [], links: [] };
      throw unavailable();
    }
    if (state?.instanceId !== instanceId || !Array.isArray(state.grants) || !state.grants.every(isGrant)
      || !Array.isArray(state.links) || !state.links.every(isLink)) {
      throw unavailable();
    }
    return state;
  }

  function save(state) {
    writePrivate(path, JSON.stringify(state) + '\n');
    if (pendingHashes) indexPending(state);
  }

  function indexPending(state) {
    pendingHashes = new Set(state.grants.filter(grant => grant.status === 'pending').map(grant => grant.codeHash));
  }

  const isLocalOwner = user => user?.role === 'owner' && !user.delegated;
  const isLocalAgent = user => user?.role === 'agent' && !user.delegated;
  const eligible = (user, link) => isLocalAgent(user) && Boolean(link.agentToken)
    && user.name === link.agentName && user.tokenHash === link.agentTokenHash;
  const notFound = () => new HttpError(404, 'not_found', 'Workspace not found.');
  const badRequest = () => new HttpError(400, 'invalid_request', 'Invalid workspace request.');
  const conflict = () => new HttpError(409, 'workspace_conflict', 'Workspace is already connected or cannot be connected.');

  function info(user) {
    const state = read();
    if (isLocalOwner(user)) {
      const now = clock().getTime();
      return {
        grants: state.grants.filter(grant => grant.status === 'active' || Date.parse(grant.expiresAt) > now).map(publicGrant),
        links: state.links.map(publicLink),
        agents: config.users.filter(isLocalAgent).map(agent => agent.name),
      };
    }
    if (isLocalAgent(user)) return { links: state.links.filter(link => eligible(user, link)).map(publicLink) };
    throw new HttpError(403, 'forbidden', 'Workspace access is forbidden.');
  }

  function invite(body) {
    if (!isObject(body) || !isLabel(body.name) || !isPermissions(body.permissions)
      || !isList(body.brandIds, id => config.brands.some(brand => brand.id === id)) || !body.brandIds.length) {
      throw badRequest();
    }
    const { name, brandIds, permissions } = body;
    const normalized = name.toLowerCase();
    if (normalized === 'system' || normalized.endsWith(agentSuffix)
      || config.users.some(user => user.name?.toLowerCase() === normalized)) throw badRequest();
    const now = clock().getTime();
    const createdAt = new Date(now).toISOString();
    const expiresAt = new Date(now + inviteLifetime).toISOString();
    const code = secret();
    const state = read();
    state.grants = state.grants.filter(grant => grant.status === 'active' || Date.parse(grant.expiresAt) > now);
    state.grants.push({ id: randomUUID(), name, brandIds, permissions, createdAt, expiresAt, status: 'pending', codeHash: hash(code) });
    save(state);
    return { code, expiresAt };
  }

  function checkInvitation(body) {
    const now = clock().getTime();
    invalidAttempts = invalidAttempts.filter(at => at > now - attemptWindow);
    const codeHash = isSecret(body?.code) && hash(body.code);
    // During throttling, reject guesses without touching disk. A possible match
    // still has to pass every check against fresh storage, including on redeem.
    const limited = invalidAttempts.length >= attemptLimit;
    const rateLimit = () => new HttpError(429, 'rate_limited', 'Too many workspace redemption attempts.');
    if (limited && !pendingHashes.has(codeHash)) throw rateLimit();
    if (!limited) pendingHashes = undefined;
    const state = read();
    const grant = codeHash && isInstanceId(body.instanceId) && body.instanceId !== instanceId
      && state.grants.find(grant => grant.status === 'pending' && grant.codeHash === codeHash
        && Date.parse(grant.expiresAt) > now);
    if (!grant) {
      if (limited) throw rateLimit();
      invalidAttempts.push(now);
      if (invalidAttempts.length === attemptLimit) indexPending(state);
      throw new HttpError(400, 'invalid_code', 'Workspace invitation is invalid or expired.');
    }
    if (body.requireAgent !== undefined && typeof body.requireAgent !== 'boolean') throw badRequest();
    if (body.requireAgent && !grant.permissions.includes('agent')) {
      throw new HttpError(403, 'agent_not_granted', 'Source did not grant agent access.');
    }
    return { state, grant };
  }

  function inspect(body) {
    checkInvitation(body);
    return { instanceId };
  }

  function redeem(body) {
    const { state, grant } = checkInvitation(body);
    if (body.expectedInstanceId !== undefined && body.expectedInstanceId !== instanceId) throw conflict();
    const token = secret();
    const agentToken = grant.permissions.includes('agent') ? secret() : undefined;
    delete grant.codeHash;
    grant.status = 'active';
    grant.hubInstanceId = body.instanceId;
    grant.tokenHash = hash(token);
    if (agentToken) grant.agentTokenHash = hash(agentToken);
    save(state);
    return { instanceId, brandIds: grant.brandIds, permissions: grant.permissions, token, ...(agentToken && { agentToken }) };
  }

  function remove(body, collection) {
    if (typeof body?.id !== 'string') throw badRequest();
    const state = read();
    const index = state[collection].findIndex(entry => entry.id === body.id);
    if (index === -1) throw notFound();
    state[collection].splice(index, 1);
    save(state);
    return { ok: true };
  }

  function authenticate(tokenHash) {
    if (!isHash(tokenHash)) return null;
    const grant = read().grants.find(grant => grant.status === 'active'
      && (grant.tokenHash === tokenHash || grant.agentTokenHash === tokenHash));
    if (!grant) return null;
    const agent = grant.agentTokenHash === tokenHash;
    const name = `${grant.name}${agent ? agentSuffix : ''}`;
    return { name, role: agent ? 'agent' : 'delegate', brandIds: grant.brandIds,
      permissions: agent ? [] : grant.permissions, delegated: true };
  }

  function access(user, id) {
    const link = read().links.find(link => link.id === id);
    if (!link || (!isLocalOwner(user) && !eligible(user, link))) throw notFound();
    const owner = isLocalOwner(user);
    return {
      origin: link.origin, token: owner ? link.token : link.agentToken, instanceId: link.instanceId,
      brandIds: link.brandIds, permissions: owner ? link.permissions : [],
    };
  }

  async function connect(body, exchange) {
    if (!isObject(body) || !isLabel(body.name) || !isOrigin(body.origin) || !isSecret(body.code)
      || (body.agentName !== undefined && !isLabel(body.agentName))) throw badRequest();
    const { name, origin, code, agentName } = body;
    const agent = agentName === undefined ? undefined : config.users.find(user => isLocalAgent(user) && user.name === agentName);
    if (agentName !== undefined && !agent) throw badRequest();

    const state = read();
    if (state.links.length + connecting.size >= linkLimit || connecting.has(origin)
      || state.links.some(link => link.origin === origin)) throw conflict();
    connecting.add(origin);
    let reservedId;
    try {
      let remote;
      try {
        const payload = { code, instanceId, ...(agent && { requireAgent: true }) };
        const identity = await exchange(payload, 'inspect');
        if (!isObject(identity) || Object.keys(identity).length !== 1 || !isInstanceId(identity.instanceId)) {
          throw new HttpError(502, 'invalid_workspace_response', 'Source returned an invalid workspace identity.');
        }
        const sourceId = identity.instanceId;
        if (sourceId === instanceId || connectingIds.has(sourceId)
          || read().links.some(link => link.instanceId === sourceId)) throw conflict();
        connectingIds.add(sourceId);
        reservedId = sourceId;
        remote = await exchange({ ...payload, expectedInstanceId: sourceId }, 'redeem');
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(502, 'workspace_exchange_failed', 'Workspace invitation could not be redeemed.');
      }

      if (!isObject(remote) || Object.keys(remote).some(key => !redeemFields.includes(key))
        || remote.instanceId !== reservedId || !isList(remote.brandIds, isBrandId)
        || !remote.brandIds.length || !isPermissions(remote.permissions) || !isSecret(remote.token)
        || (remote.permissions.includes('agent')
          ? !isSecret(remote.agentToken) || remote.agentToken === remote.token
          : remote.agentToken !== undefined)) {
        throw new HttpError(502, 'invalid_workspace_response', 'Source returned an invalid workspace response.');
      }
      if (agent && !remote.permissions.includes('agent')) {
        throw new HttpError(403, 'agent_not_granted', 'Source did not grant agent access.');
      }

      const current = read();
      if (remote.instanceId === instanceId || current.links.length >= linkLimit
        || current.links.some(link => link.instanceId === remote.instanceId || link.origin === origin)) throw conflict();
      const link = {
        id: randomUUID(), name, origin, instanceId: remote.instanceId, brandIds: remote.brandIds,
        permissions: remote.permissions, token: remote.token, agentName: agent?.name ?? null,
        ...(agent && { agentToken: remote.agentToken, agentTokenHash: agent.tokenHash }),
      };
      current.links.push(link);
      save(current);
      return { link: publicLink(link) };
    } finally {
      connecting.delete(origin);
      if (reservedId !== undefined) connectingIds.delete(reservedId);
    }
  }

  return {
    info, invite, inspect, redeem, authenticate, access, connect,
    revoke: body => remove(body, 'grants'),
    unlink: body => remove(body, 'links'),
  };
}
