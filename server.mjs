import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { publishMessage, validInstagramImage } from './native-policy.mjs';
import { isNative, publishNative } from './native.mjs';
import { openDatabase } from './database.mjs';
import { readFederation } from './federation.mjs';
import { sendBufferDraft } from './buffer.mjs';
import { measureText } from './public/text-length.js';
import { createCatalog } from './catalog.mjs';
import { createInference } from './inference.mjs';
import { createWorkspaces } from './workspaces.mjs';

const active = new Set(['draft', 'review', 'approved', 'scheduled']);
const staticFiles = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/postbox.svg', ['postbox.svg', 'image/svg+xml; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/assistant.js', ['assistant.js', 'text/javascript; charset=utf-8']],
  ['/assistant.css', ['assistant.css', 'text/css; charset=utf-8']],
  ['/calendar.js', ['calendar.js', 'text/javascript; charset=utf-8']],
  ['/calendar.css', ['calendar.css', 'text/css; charset=utf-8']],
  ['/text-length.js', ['text-length.js', 'text/javascript; charset=utf-8']],
  ['/workspace-settings.js', ['workspace-settings.js', 'text/javascript; charset=utf-8']],
  ['/workspace-settings.css', ['workspace-settings.css', 'text/css; charset=utf-8']],
  ['/workspaces.js', ['workspaces.js', 'text/javascript; charset=utf-8']],
  ['/workspaces.css', ['workspaces.css', 'text/css; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
]);

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    Object.assign(this, { status, code });
  }
}

function invalid(message) {
  throw new HttpError(400, 'invalid_input', message);
}

function missing() {
  throw new HttpError(404, 'not_found', 'Resource not found.');
}

function string(value, key, max, required = true) {
  if (typeof value !== 'string' || value.length > max || value.includes('\0') || (required && !value.trim())) {
    invalid(`Invalid ${key}.`);
  }
  return value;
}

function instant(value, key) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)) {
    invalid(`Invalid ${key}. Use an ISO UTC instant.`);
  }
  const date = new Date(value);
  const canonical = value.includes('.') ? value : value.replace('Z', '.000Z');
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== canonical) invalid(`Invalid ${key}.`);
  return canonical;
}

async function readJson(request, maxBytes = 65536) {
  if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new HttpError(415, 'unsupported_media_type', 'Send application/json.');
  }
  const chunks = [];
  let size = 0;
  // Keep the socket available for the error response when exiting early.
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBytes) {
      request.resume();
      throw new HttpError(413, 'body_too_large', 'Request body exceeds ' + maxBytes / 1024 + ' KiB.');
    }
    chunks.push(chunk);
  }
  let body;
  try {
    body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    invalid('Malformed JSON.');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) invalid('Expected a JSON object.');
  return body;
}

function expired(row, now) {
  return row.expiresAt !== null && row.expiresAt <= now;
}

const delegatedActionPermissions = new Map([
  ['edit', 'draft'], ['submit', 'draft'],
  ['approve', 'review'], ['request_changes', 'review'], ['schedule', 'review'],
  ['handoff', 'deliver'], ['buffer', 'deliver'], ['publish', 'publish'],
]);

function actions(row, user, channel, now) {
  if (!user.delegated) return workflowActions(row, user.role, channel, now);
  if (user.role === 'agent') return [];

  return workflowActions(row, 'owner', channel, now).filter(action => {
    if (action === 'resolve') {
      return user.permissions.includes(row.status === 'publish_uncertain' ? 'publish' : 'deliver');
    }
    if (action === 'edit' && !['draft', 'review'].includes(row.status)) return false;
    return user.permissions.includes(delegatedActionPermissions.get(action));
  });
}

function workflowActions(row, role, channel, now) {
  const owner = role === 'owner';
  if (role === 'agent') return [];
  if (['uncertain', 'publish_uncertain'].includes(row.status)) return owner ? ['resolve'] : [];
  if (!active.has(row.status)) return [];
  const result = owner ? ['archive'] : [];
  if (expired(row, now)) return result;
  if (owner || row.status === 'draft' || row.status === 'review') result.push('edit');
  if (row.status === 'draft') result.push('submit');
  if (!owner) return result;
  if (row.status === 'review') result.push('approve', 'request_changes');
  if (row.status === 'approved' || row.status === 'scheduled') {
    result.push('schedule');
    if (channel?.canBuffer && !channel.archived) result.push('buffer');
    if (channel?.canPublish && isNative(channel.provider) && !channel.archived &&
        process.env.POSTBOX_ENABLE_PUBLISH === '1' && (row.scheduledAt === null || row.scheduledAt <= now)) {
      result.push('publish');
    }
  }
  if (row.status === 'scheduled') result.push('handoff');
  return result;
}

function validateImageUrl(channel, value, required = false) {
  const instagram = channel?.provider === 'instagram';
  if (value == null) {
    if (instagram && required) invalid('An HTTPS image URL is required for Instagram.');
    return null;
  }
  if (!instagram) invalid('Image URLs are available only for direct Instagram drafts.');
  const text = string(value, 'imageUrl', 2048);
  if (!validInstagramImage(text)) {
    invalid('Provide an HTTPS image URL with a public hostname and no fragment.');
  }
  return text;
}

function localDate(brand, instant) {
  const formatter = new Intl.DateTimeFormat('en', {
    timeZone: brand.timezone, year: 'numeric', month: '2-digit', day: '2-digit',
  });
  const parts = Object.fromEntries(formatter.formatToParts(new Date(instant)).map(({ type, value }) => [type, value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function viewIdea(row, now) {
  return { ...row, expired: expired(row, now) };
}

export async function createApp({ dbPath, databaseUrl, onDisconnect, requireExisting, config, admin, dataDir,
  inferenceFetch, workspaceRequest, clock = () => new Date(), sendBuffer = sendBufferDraft, publish = publishNative, discover }) {
  const inference = admin && dataDir && createInference({ dir: dataDir, HttpError, fetchImpl: inferenceFetch });
  const workspaces = admin && dataDir && createWorkspaces({ dir: dataDir, config, clock, HttpError,
    request: workspaceRequest });
  const db = await openDatabase({ dbPath, databaseUrl, onDisconnect, requireExisting, instanceId: config.instanceId });
  const now = () => clock().toISOString();
  const sql = query => db.prepare(query);
  const log = (id, action, actor, at) => sql(
    'INSERT INTO activity (draftId, action, actor, at) VALUES (?, ?, ?, ?)',
  ).run(id, action, actor, at);

  let catalog;
  try {
    catalog = createCatalog({ db, config, admin, discover, HttpError });
    await db.transaction(async () => {
      const at = now();
      const recovered = await sql(`UPDATE drafts SET status = 'uncertain', version = version + 1, updatedAt = ?
        WHERE status = 'sending' RETURNING id`).all(at);
      for (const { id } of recovered) await log(id, 'buffer_uncertain', 'System', at);
      const interrupted = await sql(`UPDATE drafts SET status = 'publish_uncertain', version = version + 1, updatedAt = ?
        WHERE status = 'publishing' RETURNING id`).all(at);
      for (const { id } of interrupted) await log(id, 'publish_uncertain', 'System', at);
    });
  } catch (error) {
    await db.close();
    throw error;
  }

  const joinedDrafts = 'SELECT d.*, i.brandId, i.expiresAt FROM drafts d JOIN ideas i ON i.id = d.ideaId';
  const getDraft = id => sql(`${joinedDrafts} WHERE d.id = ?`).get(id);

  function brandFor(user, id) {
    const brand = user.brands.find(brand => brand.id === id);
    if (!brand) missing();
    return brand;
  }

  async function viewDraft(row, user, at, channels) {
    channels ??= await catalog.channels(row.brandId);
    const { expiresAt, ...draft } = row;
    const brand = brandFor(user, draft.brandId);
    const isExpired = expired({ expiresAt }, at);
    return {
      ...draft,
      expired: isExpired,
      due: !isExpired && draft.status === 'scheduled' && draft.scheduledAt <= at,
      allowedActions: actions(row, user, channels.find(channel => channel.id === row.channel), at),
      scheduledDate: draft.scheduledAt ? localDate(brand, draft.scheduledAt) : null,
    };
  }

  async function snapshot(user, summary) {
    const at = now();
    const brandIds = user.brands.map(brand => brand.id);
    const placeholders = brandIds.map(() => '?').join(',') || 'NULL';
    const channelsByBrand = new Map();
    for (const id of brandIds) channelsByBrand.set(id, await catalog.channels(id));
    const rows = await sql(`${joinedDrafts} WHERE i.brandId IN (${placeholders})
      ORDER BY d.updatedAt DESC, d.rowid DESC`).all(...brandIds);
    const drafts = await Promise.all(rows.map(row => viewDraft(row, user, at, channelsByBrand.get(row.brandId))));
    const gaps = [];
    const counts = user.brands.map(brand => {
      const rows = drafts.filter(draft => draft.brandId === brand.id);
      const filled = new Set(rows.filter(draft => ['handed_off', 'buffer_draft', 'published'].includes(draft.status)
        || (!draft.expired && ['scheduled', 'sending', 'uncertain', 'publishing', 'publish_uncertain'].includes(draft.status))).map(draft => draft.scheduledDate));
      const today = new Date(`${localDate(brand, at)}T00:00:00.000Z`);
      let gapCount = 0;
      for (let day = 0; day < 7; day++, today.setUTCDate(today.getUTCDate() + 1)) {
        const date = today.toISOString().slice(0, 10);
        if (!filled.has(date)) {
          gaps.push({ brandId: brand.id, date });
          gapCount++;
        }
      }
      return {
        id: brand.id, name: brand.name, gaps: gapCount,
        due: rows.filter(row => row.due).length,
        review: rows.filter(row => !row.expired && row.status === 'review').length,
        uncertain: rows.filter(row => ['uncertain', 'publish_uncertain'].includes(row.status)).length,
      };
    });
    const base = { instanceId: config.instanceId, now: at };
    if (summary) return { ...base, brands: counts };

    const ideaRows = await sql(`SELECT * FROM ideas WHERE brandId IN (${placeholders})
      ORDER BY createdAt DESC, rowid DESC`).all(...brandIds);
    const ideas = ideaRows.map(row => viewIdea(row, at));
    const activity = await sql(`
      WITH ranked AS (
        SELECT a.*, ROW_NUMBER() OVER (PARTITION BY i.brandId ORDER BY a.id DESC) AS rank
        FROM activity a
        JOIN drafts d ON d.id = a.draftId JOIN ideas i ON i.id = d.ideaId
        WHERE i.brandId IN (${placeholders})
      )
      SELECT draftId, action, actor, at FROM ranked WHERE rank <= 50 ORDER BY id DESC
    `).all(...brandIds);
    const brands = user.brands.map(({ id, name, timezone, overview }) => {
      const channels = channelsByBrand.get(id);
      return {
        id, name, timezone, overview: overview !== false, channels,
        bufferChannels: channels.filter(channel => channel.canBuffer && !channel.archived).map(channel => channel.id),
      };
    });
    const accounts = user.role === 'owner' ? {
      accounts: await catalog.accounts(), settingsEnabled: !!admin, inference: inference?.info(),
    } : {};
    const identity = { name: user.name, role: user.role };
    if (user.role === 'delegate') identity.permissions = user.permissions;
    if (user.role === 'owner' && workspaces) {
      try {
        accounts.workspaces = workspaces.info(user).links;
      } catch (error) {
        if (!(error instanceof HttpError) || error.code !== 'workspace_storage_unavailable') throw error;
        accounts.workspaceError = { code: error.code, message: error.message };
      }
    }
    return {
      ...base, user: identity, brands, networks: catalog.networks,
      ...accounts, ideas, drafts, activity, gaps,
    };
  }

  function createIdea(user, body) {
    const brand = brandFor(user, body.brandId);
    const title = string(body.title, 'title', 160);
    const content = body.body == null ? null : string(body.body, 'body', 8000, false);
    const source = body.source == null ? null : string(body.source, 'source', 160);
    const externalId = body.externalId == null ? null : string(body.externalId, 'externalId', 500);
    if ((source === null) !== (externalId === null)) invalid('Supply source and externalId together.');
    const expiresAt = body.expiresAt == null ? null : instant(body.expiresAt, 'expiresAt');
    return db.transaction(async () => {
      const at = now();
      if (source !== null) {
        const existing = await sql('SELECT * FROM ideas WHERE brandId = ? AND source = ? AND externalId = ?')
          .get(brand.id, source, externalId);
        if (existing) return { idea: viewIdea(existing, at), duplicate: true };
      }
      const row = { id: randomUUID(), brandId: brand.id, title, body: content, source, externalId, expiresAt, createdAt: at };
      await sql('INSERT INTO ideas (id, brandId, title, body, source, externalId, expiresAt, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(row.id, brand.id, title, content, source, externalId, expiresAt, at);
      return { idea: viewIdea(row, at), duplicate: false };
    });
  }

  function createDraft(user, body) {
    return db.transaction(async () => {
      const idea = await sql('SELECT * FROM ideas WHERE id = ?').get(string(body.ideaId, 'ideaId', 100));
      if (!idea) missing();
      brandFor(user, idea.brandId);
      const at = now();
      if (expired(idea, at)) throw new HttpError(409, 'expired', 'This idea has expired.');
      const channel = (await catalog.channels(idea.brandId)).find(channel => channel.id === body.channel);
      if (!channel || channel.archived) invalid('Invalid or archived channel.');
      const text = string(body.text, 'text', 8000);
      const imageUrl = validateImageUrl(channel, body.imageUrl);
      const id = randomUUID();
      await sql(`INSERT INTO drafts (id, ideaId, channel, text, imageUrl, status, version, updatedAt)
        VALUES (?, ?, ?, ?, ?, 'draft', 1, ?)`).run(id, idea.id, body.channel, text, imageUrl, at);
      await log(id, 'create', user.name, at);
      return { draft: await viewDraft(await getDraft(id), user, at) };
    });
  }

  async function save(row, user, at, action) {
    const result = await sql(`UPDATE drafts SET status = ?, text = ?, scheduledAt = ?, bufferId = ?, postId = ?, imageUrl = ?, note = ?,
      version = version + 1, updatedAt = ? WHERE id = ? AND version = ?`)
      .run(row.status, row.text, row.scheduledAt, row.bufferId, row.postId, row.imageUrl, row.note, at, row.id, row.version);
    if (!result.changes) throw new HttpError(409, 'revision_conflict', 'The draft changed. Refresh and try again.');
    await log(row.id, action, user.name, at);
    return { draft: await viewDraft(await getDraft(row.id), user, at) };
  }

  function enforceTextLimit(channel, text) {
    if (!channel) invalid('Invalid channel.');
    const { count, bytes } = measureText(text, channel);
    if (channel.limit !== null && count > channel.limit) {
      throw new HttpError(400, 'channel_limit_exceeded', `Draft exceeds the channel limit of ${channel.limit} ${channel.unit}.`);
    }
    if (channel.maxBytes != null && bytes > channel.maxBytes) {
      throw new HttpError(400, 'channel_limit_exceeded', `Draft exceeds the channel limit of ${channel.maxBytes} bytes.`);
    }
  }

  function beforeDelivery(row) {
    return row.scheduledAt === null ? 'approved' : 'scheduled';
  }

  async function changeDraft(user, id, action, body) {
    let delivery;
    const result = await db.transaction(async () => {
      const row = await getDraft(id);
      if (!row) missing();
      brandFor(user, row.brandId);
      const channel = (await catalog.channels(row.brandId)).find(channel => channel.id === row.channel);
      const at = now();
      if (!Number.isSafeInteger(body.version) || body.version < 1) invalid('Invalid version.');
      if (row.version !== body.version) throw new HttpError(409, 'revision_conflict', 'The draft changed. Refresh and try again.');
      if (!actions(row, user, channel, at).includes(action)) {
        throw new HttpError(403, 'action_forbidden', 'This action is unavailable for this draft.');
      }

      let auditAction = action;
      switch (action) {
        case 'edit':
          row.text = string(body.text, 'text', 8000);
          if (Object.hasOwn(body, 'imageUrl')) row.imageUrl = validateImageUrl(channel, body.imageUrl);
          row.status = 'draft';
          row.scheduledAt = null;
          break;
        case 'submit':
          row.status = 'review';
          row.note = null;
          break;
        case 'approve':
          enforceTextLimit(channel, row.text);
          validateImageUrl(channel, row.imageUrl, true);
          row.status = 'approved';
          break;
        case 'request_changes':
          row.status = 'draft';
          row.note = string(body.note, 'note', 500);
          break;
        case 'schedule':
          row.scheduledAt = instant(body.scheduledAt, 'scheduledAt');
          if (row.scheduledAt <= at || (row.expiresAt && row.scheduledAt >= row.expiresAt)) {
            invalid('Schedule a future time before the idea expires.');
          }
          row.status = 'scheduled';
          break;
        case 'handoff':
          row.status = 'handed_off';
          break;
        case 'archive':
          row.status = 'archived';
          break;
        case 'resolve': {
          if (typeof body.found !== 'boolean') invalid('Invalid found value.');
          const native = row.status === 'publish_uncertain';
          row.status = body.found ? (native ? 'published' : 'buffer_draft') : beforeDelivery(row);
          auditAction = body.found ? 'resolve_found' : 'resolve_absent';
          if (native) auditAction = 'publish_' + auditAction;
          break;
        }
        case 'publish': {
          if (body.confirm !== true) invalid('Confirm publishing before continuing.');
          enforceTextLimit(channel, row.text);
          const imageUrl = validateImageUrl(channel, row.imageUrl, true);
          const destination = await catalog.nativeDelivery(row.brandId, row.channel);
          if (!destination || process.env.POSTBOX_ENABLE_PUBLISH !== '1') {
            throw new HttpError(403, 'action_forbidden', 'Publishing is unavailable for this draft.');
          }
          delivery = { ...destination, text: row.text, imageUrl, draftId: row.id, version: row.version + 1 };
          row.status = 'publishing';
          break;
        }
        case 'buffer': {
          enforceTextLimit(channel, row.text);
          const destination = await catalog.delivery(row.brandId, row.channel);
          if (!destination) throw new HttpError(403, 'action_forbidden', 'Buffer is unavailable for this draft.');
          delivery = { ...destination, text: row.text };
          row.status = 'sending';
          break;
        }
      }
      return save(row, user, at, auditAction);
    });
    if (!delivery) return result;

    const native = action === 'publish';
    let outcome;
    try {
      outcome = await (native ? publish(delivery) : sendBuffer(delivery));
    } catch {
      outcome = { status: 'uncertain' };
    }

    return db.transaction(async () => {
      const row = await getDraft(id);
      if (row.status !== (native ? 'publishing' : 'sending') || row.version !== result.draft.version) {
        throw new HttpError(409, 'revision_conflict', 'The draft changed. Refresh and try again.');
      }
      const rejected = outcome?.status === 'rejected';
      if (native) {
        if (outcome?.status === 'success' && typeof outcome.id === 'string' &&
            /^[A-Za-z0-9._:/%~-]{1,512}$/.test(outcome.id) && !outcome.id.includes(delivery.token)) {
          row.status = 'published';
          row.postId = outcome.id;
          return save(row, user, now(), 'published');
        }
        row.status = rejected ? beforeDelivery(row) : 'publish_uncertain';
        const saved = await save(row, user, now(), rejected ? 'publish_rejected' : 'publish_uncertain');
        return { ...saved, message: publishMessage(outcome, delivery.token) };
      }
      if (outcome?.status === 'success' && typeof outcome.id === 'string' && outcome.id) {
        row.status = 'buffer_draft';
        row.bufferId = outcome.id;
      } else {
        row.status = rejected ? beforeDelivery(row) : 'uncertain';
      }
      const auditAction = rejected ? 'buffer_rejected' : row.status === 'uncertain' ? 'buffer_uncertain' : 'buffer_draft';
      const saved = await save(row, user, now(), auditAction);
      if (row.status === 'buffer_draft') return saved;

      // The adapter returns fixed user-facing messages for these outcomes.
      const adapterMessage = ['rejected', 'uncertain'].includes(outcome?.status) ? outcome.message : null;
      const fallback = rejected
        ? 'Buffer rejected the draft. Check the channel settings and draft text.'
        : 'Buffer did not confirm the draft outcome. Check Buffer before retrying.';
      return { ...saved, message: adapterMessage || fallback };
    });
  }

  function authenticate(request) {
    const match = /^Bearer ([^\s]{1,1024})$/i.exec(request.headers.authorization ?? '');
    const hash = match && createHash('sha256').update(match[1]).digest('hex');
    const user = hash && (config.users.find(user => user.tokenHash === hash) ?? workspaces?.authenticate(hash));
    if (!user) throw new HttpError(401, 'unauthorized', 'A valid bearer token is required.');
    const brands = config.brands.filter(brand => user.role === 'owner' || user.brandIds.includes(brand.id));
    if (user.delegated && brands.length === 0) {
      throw new HttpError(403, 'forbidden', 'This token has no available brands.');
    }
    return { ...user, brands };
  }

  async function route(request, response) {
    const path = request.url.split('?')[0];
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Cache-Control', 'no-store');
    if (request.method === 'GET' && staticFiles.has(path)) {
      const [file, mime] = staticFiles.get(path);
      const contents = await readFile(new URL(`./public/${file}`, import.meta.url));
      response.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
      response.setHeader('Content-Type', mime);
      response.end(contents);
      return;
    }
    if (!path.startsWith('/api/v1/')) missing();
    if (request.method === 'GET' && path === '/api/v1/health') {
      await sql('SELECT 1').get();
      return { ok: true };
    }
    if (request.method === 'GET' && path === '/api/v1/setup/status') {
      return { required: !!admin && !admin.claimed() };
    }
    if (request.method === 'POST' && path === '/api/v1/setup') {
      if (!admin) missing();
      if (admin.claimed()) throw new HttpError(409, 'already_claimed', 'This instance is already set up.');
      const body = await readJson(request);
      if (admin.claimed()) throw new HttpError(409, 'already_claimed', 'This instance is already set up.');
      return admin.setup(body, HttpError);
    }
    if (admin && !admin.claimed()) throw new HttpError(403, 'setup_required', 'Set up this instance first.');
    const method = request.method;
    if (method === 'POST' && ['/api/v1/workspaces/inspect', '/api/v1/workspaces/redeem'].includes(path)) {
      if (!workspaces) missing();
      if (request.headers.authorization !== undefined) {
        throw new HttpError(403, 'forbidden', 'Pairing requires an invitation code.');
      }
      return workspaces.handle({ path, method, body: await readJson(request), response });
    }
    const user = authenticate(request);
    if (user.delegated) {
      const state = method === 'GET' && path === '/api/v1/state';
      const create = method === 'POST' && ['/api/v1/ideas', '/api/v1/drafts'].includes(path);
      const action = method === 'POST' && /^\/api\/v1\/drafts\/[a-f0-9-]{36}\/[a-z_]+$/.test(path);
      if (!state && !(create && (user.role === 'agent' || user.permissions.includes('draft'))) &&
          !(action && user.role === 'delegate')) {
        throw new HttpError(403, 'forbidden', 'This token cannot access this resource.');
      }
    }
    if (path === '/api/v1/workspaces' || path.startsWith('/api/v1/workspaces/')) {
      if (!workspaces) missing();
      if (!['owner', 'agent'].includes(user.role)) {
        throw new HttpError(403, 'forbidden', 'This token cannot access workspaces.');
      }
      const body = method === 'POST' ? await readJson(request) : undefined;
      return workspaces.handle({ path, method, user, body, response });
    }
    if (request.method === 'GET' && path === '/api/v1/federation') {
      if (user.role !== 'owner') throw new HttpError(403, 'forbidden', 'Federation requires an owner.');
      return readFederation();
    }
    if (request.method === 'GET' && path === '/api/v1/summary') return db.transaction(() => snapshot(user, true));
    if (user.role === 'reader') throw new HttpError(403, 'forbidden', 'This token can access the summary only.');
    if (request.method === 'GET' && path === '/api/v1/state') return db.transaction(() => snapshot(user, false));
    if (request.method !== 'POST') missing();
    if (path.startsWith('/api/v1/inference/')) {
      if (user.role !== 'owner') throw new HttpError(403, 'forbidden', 'Only the owner can use the assistant.');
      if (!inference) missing();
      if (path === '/api/v1/inference/save') return inference.save(await readJson(request));
      if (path === '/api/v1/inference/remove') return inference.remove(await readJson(request));
      if (path === '/api/v1/inference/generate') {
        // One 6 MiB raster encoded as base64, plus the normal allowance for instructions.
        return inference.generate(await readJson(request, 8 * 1024 * 1024 + 65536));
      }
      missing();
    }
    if (path === '/api/v1/brands') {
      if (user.role !== 'owner') throw new HttpError(403, 'forbidden', 'Brand management requires an owner.');
      if (!admin) missing();
      return admin.saveBrand(await readJson(request), HttpError);
    }
    if (/^\/api\/v1\/(?:accounts|channels)(?:\/|$)/.test(path)) {
      if (user.role !== 'owner') throw new HttpError(403, 'forbidden', 'Catalog management requires an owner.');
      return catalog.handle(path, await readJson(request));
    }
    if (path === '/api/v1/ideas') {
      const result = await createIdea(user, await readJson(request));
      response.statusCode = result.duplicate ? 200 : 201;
      return result;
    }
    if (path === '/api/v1/drafts') {
      const result = await createDraft(user, await readJson(request));
      response.statusCode = 201;
      return result;
    }
    const action = /^\/api\/v1\/drafts\/([a-f0-9-]{36})\/([a-z_]+)$/.exec(path);
    if (!action) missing();
    return changeDraft(user, action[1], action[2], await readJson(request));
  }

  const server = createServer(async (request, response) => {
    try {
      const result = await route(request, response);
      if (result !== undefined) {
        response.setHeader('Content-Type', 'application/json; charset=utf-8');
        response.end(JSON.stringify(result));
      }
    } catch (error) {
      if (response.destroyed) return;
      const knownError = error instanceof HttpError;
      response.statusCode = knownError ? error.status : 500;
      if (response.statusCode === 401) response.setHeader('WWW-Authenticate', 'Bearer');
      response.setHeader('Content-Type', 'application/json; charset=utf-8');
      response.end(JSON.stringify({
        error: knownError ? { code: error.code, message: error.message }
          : { code: 'internal_error', message: 'The request could not be completed.' },
      }));
    }
  });
  return { server, close: () => db.close() };
}
