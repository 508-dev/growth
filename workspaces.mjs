import { createGrants } from './grants.mjs';
import { normalizeOrigin, workspaceRequest } from './workspace-http.mjs';

const root = '/api/v1/workspaces';
const proxyRoute = /^\/([a-f0-9-]{36})\/(state|ideas|drafts|drafts\/[a-f0-9-]{36}\/(?:edit|submit|approve|request_changes|schedule|handoff|buffer|publish|resolve))$/;
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const label = value => typeof value === 'string' && value.length > 0 && value.length <= 256;
const uuid = value => typeof value === 'string' && /^[a-f0-9-]{36}$/.test(value);
const date = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
const day = value => typeof value === 'string' && /^\d{4}-\d\d-\d\d$/.test(value) && date(value);
const idea = row => object(row) && uuid(row.id) && label(row.title) && label(row.brandId) &&
  (row.expiresAt === null || date(row.expiresAt));
const draft = row => object(row) && uuid(row.id) && uuid(row.ideaId) && label(row.brandId) &&
  label(row.channel) && label(row.status) && typeof row.text === 'string' &&
  Number.isSafeInteger(row.version) && Array.isArray(row.allowedActions) &&
  row.allowedActions.every(label) && (row.scheduledAt === null
    ? row.scheduledDate === null : date(row.scheduledAt) && day(row.scheduledDate));
const units = new Set(['UTF-16 units', 'bytes', 'graphemes', 'characters']);
function channel(item) {
  return label(item?.id) && label(item.name) && label(item.network) && label(item.provider) &&
    units.has(item.unit) && (item.limit === null || Number.isSafeInteger(item.limit));
}

// Treat even a paired server as a separate trust boundary. Never pass its admin
// objects or workspace list into the local dashboard, or accept an owner role.
function snapshot(data, link, agent) {
  if (data.instanceId !== link.instanceId || !date(data.now) ||
      data.user?.role !== (agent ? 'agent' : 'delegate') || !label(data.user.name) ||
      (!agent && (!Array.isArray(data.user.permissions) ||
        !data.user.permissions.every(scope => link.permissions.includes(scope)))) ||
      !['brands', 'ideas', 'drafts', 'networks', 'activity', 'gaps'].every(key => Array.isArray(data[key]))) return;
  const { instanceId, now, brands, ideas, drafts, networks, activity, gaps } = data;
  const channels = new Map();
  for (const brand of brands) {
    if (!link.brandIds.includes(brand?.id) || !label(brand.name) || channels.has(brand.id) ||
        !label(brand.timezone) || !Array.isArray(brand.channels) ||
        !brand.channels.every(channel)) return;
    new Intl.DateTimeFormat('en', { timeZone: brand.timezone });
    channels.set(brand.id, new Set(brand.channels.map(item => item.id)));
  }
  if (!channels.size || !ideas.every(row => idea(row) && channels.has(row.brandId))) return;
  const ideaBrands = new Map(ideas.map(row => [row.id, row.brandId]));
  if (ideaBrands.size !== ideas.length || !drafts.every(row => draft(row) &&
      ideaBrands.get(row.ideaId) === row.brandId && channels.get(row.brandId).has(row.channel))) return;
  const draftIds = new Set(drafts.map(row => row.id));
  if (draftIds.size !== drafts.length ||
      !networks.every(net => label(net?.id) && label(net.name)) ||
      !activity.every(row => draftIds.has(row?.draftId) && label(row.action) && label(row.actor) && date(row.at)) ||
      !gaps.every(row => channels.has(row?.brandId) && day(row.date))) return;
  const { name, role } = data.user;
  return { instanceId, now, user: { name, role, permissions: agent ? [] : data.user.permissions },
    brands, ideas, drafts, networks, activity, gaps };
}

export function createWorkspaces({ dir, config, clock, HttpError, request = workspaceRequest }) {
  const grants = createGrants({ dir, config, clock, HttpError });
  const missing = () => new HttpError(404, 'not_found', 'Workspace resource not found.');
  const denied = () => new HttpError(403, 'forbidden', 'This action requires the local owner.');

  async function exchange(origin, body, stage) {
    const result = await request({ origin, path: root + '/' + stage, body });
    if (result.status === 403) {
      if (result.body?.error?.code === 'agent_not_granted') {
        throw new HttpError(403, 'agent_not_granted', 'The invitation does not allow an agent. Clear the assignment or request agent access.');
      }
      if (result.body?.error?.code === 'setup_required') {
        throw new HttpError(403, 'setup_required', 'Finish setting up the source workspace before pairing.');
      }
      throw new HttpError(403, 'pairing_forbidden', 'The source workspace refused pairing.');
    }
    if (result.status === 429) {
      throw new HttpError(429, 'rate_limited', 'Too many attempts. Wait a minute before trying again.');
    }
    if (result.status === 400) {
      throw new HttpError(400, 'invalid_code', 'Use an unused, unexpired code from another Postbox instance.');
    }
    if (result.status !== 200) throw new Error('Invitation rejected.');
    return result.body;
  }

  async function forward(user, id, route, body, response) {
    const agent = user.role === 'agent';
    if (agent && route.startsWith('drafts/')) throw denied();
    const link = grants.access(user, id);
    const unavailable = () => new HttpError(502, 'workspace_unavailable', body
      ? 'The workspace did not confirm this change. Check the original workspace before trying again.'
      : 'Workspace unavailable. Check the address and access in Settings.');
    let result;
    try {
      result = await request({ origin: link.origin, path: '/api/v1/' + route, token: link.token, body });
    } catch {
      throw unavailable();
    }
    // Unlinking while a request was pending also stops its data returning to the UI.
    if (grants.access(user, id).token !== link.token) throw missing();
    const { status, body: data } = result ?? {};
    if (status === 401 || (status === 403 && !body)) {
      throw new HttpError(403, 'workspace_revoked', 'Access lost. Check the grant or unlink this workspace in Settings.');
    }
    if ([400, 403, 404, 409, 413, 429].includes(status)) {
      const code = data?.error?.code;
      const message = data?.error?.message;
      throw new HttpError(status, typeof code === 'string' && /^[a-z_]{1,64}$/.test(code) ? code : 'workspace_error',
        label(message) && !message.includes(link.token) ? message : 'The workspace rejected this action.');
    }
    if (![200, 201].includes(status) || !object(data)) throw unavailable();
    let output;
    try {
      if (route === 'state') output = snapshot(data, link, agent);
      else if (route === 'ideas') {
        if (idea(data.idea) && data.idea.brandId === body.brandId && link.brandIds.includes(body.brandId)) {
          output = { idea: data.idea, duplicate: !!data.duplicate };
        }
      } else if (draft(data.draft) && link.brandIds.includes(data.draft.brandId) &&
          (route === 'drafts' ? data.draft.ideaId === body.ideaId : data.draft.id === route.split('/')[1])) {
        output = { draft: data.draft, ...(label(data.message) && { message: data.message }) };
      }
      if (!output || JSON.stringify(output).includes(link.token)) throw unavailable();
    } catch {
      throw unavailable();
    }
    response.statusCode = status;
    return output;
  }

  async function handle({ path, method, user, body, response }) {
    const route = path.slice(root.length);
    if (route === '/inspect' && method === 'POST' && !user) return grants.inspect(body);
    if (route === '/redeem' && method === 'POST' && !user) return grants.redeem(body);
    if (user?.delegated || !['agent', 'owner'].includes(user?.role)) throw denied();
    if (!route && method === 'GET') return grants.info(user);
    const match = proxyRoute.exec(route);
    if (match && method === (match[2] === 'state' ? 'GET' : 'POST')) {
      return forward(user, match[1], match[2], body, response);
    }
    if (user.role !== 'owner') throw denied();
    if (method !== 'POST') throw missing();
    switch (route) {
      case '/invite': return grants.invite(body);
      case '/revoke': return grants.revoke(body);
      case '/unlink': return grants.unlink(body);
      case '/connect': {
        let origin;
        try {
          origin = normalizeOrigin(body.origin);
        } catch {
          throw new HttpError(400, 'invalid_origin', 'Use a public HTTPS workspace address without a path.');
        }
        return grants.connect({ ...body, origin }, (payload, stage) => exchange(origin, payload, stage));
      }
      default: throw missing();
    }
  }

  return { handle, authenticate: grants.authenticate, info: grants.info };
}
