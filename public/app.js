import { renderAgenda, renderQueue, scheduleFields, rememberGap, resetPlanner } from './calendar.js';
import { mountAssistant, mountSettings } from './assistant.js';
import { mountWorkspaceSettings } from './workspace-settings.js';
import { localView, combinedView, workspacePath, workspaceKey, ownState, mayCreate, mayAct, combineStates } from './workspaces.js';
import { measureText } from './text-length.js';

const get = (id) => document.getElementById(id);
const overviewView = '@overview';
const allBrandsView = '@all';
const channelGuidance = {
  instagram: ['Instagram', 'Include the caption and any image, carousel or video notes.'],
  threads: ['Threads', 'Write the post as plain text.'],
  facebook_page: ['Facebook Pages', 'Include the post copy, link and any media notes.'],
  linkedin: ['LinkedIn', 'Write the post as plain text.'],
  facebook_group: ['Facebook Groups', 'Include posting context and any group-specific notes.'],
  reddit: ['Reddit', 'Include the subreddit, post title and body.'],
  email: ['Email', 'Include the subject line, preview text and email body.'],
};
const directCopyGuidance = 'Enter only the final caption or post text. Keep private notes and media instructions out of this field.';
const directAccounts = {
  instagram: ['Instagram', 'Instagram professional account ID', 'Use the user_id returned by /me with Instagram Login. Use a token authorized to publish to that professional account.'],
  threads: ['Threads', 'Threads user ID', 'Use the id returned by the Threads /me endpoint. Use a token with publishing permission for that profile.'],
  facebook_page: ['Facebook Pages', 'Facebook Page ID', 'Use the Page id returned by /me with a Page access token authorized to publish.'],
  linkedin: ['LinkedIn', 'LinkedIn OpenID Connect subject', 'Use the sub returned by /v2/userinfo. Use a member token with identity and posting permissions.'],
  mastodon: ['Mastodon', 'Mastodon account ID and host', 'Use the numeric id from /api/v1/accounts/verify_credentials, followed by @ and the lowercase server host. The host must be listed in POSTBOX_MASTODON_HOSTS. Use an access token authorized to post.'],
  bluesky: ['Bluesky', 'Bluesky handle', 'Copy the handle from the Bluesky profile, lowercase and without @. Use an app password for that account.'],
};

function isDirect(provider) {
  return Object.hasOwn(directAccounts, provider);
}

const statuses = {
  draft: 'Draft', review: 'In review', approved: 'Approved', scheduled: 'Scheduled',
  handed_off: 'Handed off', sending: 'Sending', buffer_draft: 'Buffer draft',
  publishing: 'Publishing', publish_uncertain: 'Public post unconfirmed', published: 'Published',
  uncertain: 'Needs reconciliation', archived: 'Archived',
};
const labels = {
  edit: 'Edit copy', submit: 'Submit for review', approve: 'Approve',
  request_changes: 'Request changes', schedule: 'Schedule', handoff: 'Confirm manual handoff',
  publish: 'Publish publicly', buffer: 'Send to Buffer drafts', resolve: 'Resolve Buffer handoff', archive: 'Archive',
};

const historyLabels = {
  publish: 'Requested public post', published: 'Published', publish_success: 'Published',
  publish_rejected: 'Provider rejected public post', publish_uncertain: 'Public post outcome unconfirmed',
  publish_resolve_found: 'Confirmed public post', publish_resolve_absent: 'Confirmed public post absent',
  create: 'Created draft', edit: 'Edited copy', submit: 'Submitted for review',
  approve: 'Approved', request_changes: 'Requested changes', schedule: 'Set schedule',
  handoff: 'Confirmed manual handoff', buffer: 'Requested Buffer draft',
  buffer_draft: 'Saved to Buffer drafts', buffer_rejected: 'Buffer rejected draft',
  buffer_uncertain: 'Buffer outcome unconfirmed', resolve: 'Recorded Buffer outcome',
  resolve_found: 'Confirmed draft in Buffer', resolve_absent: 'Confirmed draft absent from Buffer',
  archive: 'Archived',
};

let token = '';
let state;
let localState;
let links = [];
let workspaceView = localView;
let targets = new Map();
const workspaceGaps = new Map();
let panel;
let writing = false;
let reading = 0;
let sessionVersion = 0;
let backgroundReading = false;
let formIsDirty, assistantGuard;

function node(tag, value, className) {
  const item = document.createElement(tag);
  if (value != null) item.textContent = value;
  if (className) item.className = className;
  return item;
}

function button(label, onClick, className) {
  const control = node('button', label, className);
  control.type = 'button';
  control.addEventListener('click', onClick);
  return control;
}

function notice(message, error = false) {
  const feedback = get('workspace-message');
  feedback.textContent = message;
  feedback.classList.toggle('is-error', error);
  feedback.hidden = !message;
}

async function localApi(path, payload, signal) {
  const response = await fetch('/api/v1' + path, {
    method: payload === undefined ? 'GET' : 'POST',
    headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(payload === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: payload === undefined ? undefined : JSON.stringify(payload),
    cache: 'no-store', signal,
  });
  const result = await response.json().catch(() => null);
  if (!response.ok) {
    const message = result?.error?.message;
    throw Object.assign(new Error(typeof message === 'string' && message ? message : 'The request failed.'), { status: response.status });
  }
  if (!result || typeof result !== 'object') throw new Error('The server returned an unexpected response.');
  return result;
}

function api(path, payload) {
  if (workspaceView === localView) return localApi(path, payload);
  const action = /^\/drafts\/([^/]+)\/([a-z_]+)$/.exec(path);
  const allowed = payload !== undefined && state.brands.length > 0 && (action
    ? mayAct(state, state.drafts.find(({ id }) => encodeURIComponent(id) === action[1]), action[2])
    : ['/ideas', '/drafts'].includes(path) && mayCreate(state));
  if (workspaceView === combinedView || !allowed) throw new Error('This workspace does not allow that action.');
  return localApi(workspacePath(workspaceView, path), payload);
}

function workspaceStatus(message) {
  const status = get('workspace-view-status');
  status.textContent = message;
  status.hidden = !message;
}

function currentLink() {
  return links.find(({ id }) => id === workspaceView);
}

function emptyWorkspace(user = {
  name: currentLink()?.name || 'Workspace',
  role: localState.user.role === 'agent' ? 'agent' : 'delegate',
  permissions: [],
}) {
  return { now: localState.now, networks: [], brands: [], ideas: [], drafts: [], activity: [], user };
}

async function loadRemote(link, user) {
  const snapshot = await localApi(workspacePath(link.id, '/state'), undefined, AbortSignal.timeout(15000));
  return ownState(snapshot, link, user);
}

async function refresh(updatePanel = true) {
  const session = ++sessionVersion;
  reading++;
  get('workspace-filter').disabled = true;
  try {
    const next = await localApi('/state');
    let eligible = next.workspaces || [];
    let linksUnavailable = false;
    if (next.user.role === 'agent') {
      try {
        eligible = (await localApi('/workspaces')).links || [];
      } catch (error) {
        linksUnavailable = error.status !== 404;
        if (linksUnavailable && workspaceView !== localView) throw error;
      }
    }
    if (session !== sessionVersion) return;
    localState = next;
    links = eligible;
    targets.clear();
    if (workspaceView !== localView && (workspaceView === combinedView ? !links.length : !currentLink())) {
      get('drawer').close();
      workspaceView = localView;
      notice('The selected workspace is no longer available.', true);
    }
    if (workspaceView === localView) {
      state = next;
      workspaceStatus(next.workspaceError?.message || (linksUnavailable ? 'Connected workspaces are unavailable. Refresh to try again.' : ''));
    } else if (workspaceView === combinedView) {
      workspaceStatus('Loading connected workspaces…');
      const results = await Promise.allSettled(links.map(async (link) => [link.id, link.name, await loadRemote(link, next.user)]));
      if (session !== sessionVersion) return;
      const available = results.flatMap((result) => result.status === 'fulfilled' ? [result.value] : []);
      const unavailable = results.flatMap((result, index) => result.status === 'rejected'
        ? [links[index].name + ' · ' + (result.reason?.message || 'Workspace unavailable.')]
        : []);
      ({ state, targets } = combineStates(next, available));
      workspaceStatus(unavailable.join(' / '));
    } else {
      const link = currentLink();
      workspaceStatus('Loading ' + link.name + '…');
      const snapshot = await loadRemote(link, next.user);
      if (session !== sessionVersion) return;
      state = snapshot;
      workspaceStatus(link.origin);
    }
    render();
    if (updatePanel && get('drawer').open && panel?.type === 'draft') renderDraftContext(panel.id);
  } catch (error) {
    if (session !== sessionVersion) return;
    if (workspaceView !== localView) {
      if (workspaceView === combinedView) {
        ({ state, targets } = combineStates(localState, []));
      } else {
        targets.clear();
        state = emptyWorkspace(state.user);
      }
      get('drawer').close();
      workspaceStatus(workspaceView === combinedView
        ? 'Showing the last local snapshot. Open an item to reload it or refresh to see all workspaces.'
        : error.message || 'Workspace unavailable. Refresh to try again.');
      render();
    }
    throw error;
  } finally {
    reading--;
    if (!reading) get('workspace-filter').disabled = false;
  }
}

async function switchWorkspace(view, open) {
  if (writing || reading || !canDiscardForm()) return;
  get('drawer').close();
  clearFormGuard();
  panel = undefined;
  workspaceView = view;
  targets.clear();
  resetPlanner();
  notice('');
  workspaceStatus('Loading workspace…');
  state = view === localView ? localState : emptyWorkspace();
  render();
  try {
    await refresh(false);
    if (token && workspaceView === view) open?.();
  } catch (error) {
    if (token && workspaceView === localView) notice(error.message || 'Could not refresh the local workspace.', true);
  }
}

function openWorkspaceItem(kind, key, date) {
  const target = targets.get(kind + ':' + key);
  if (!target) return;
  const view = target.workspace || localView;
  return switchWorkspace(view, () => {
    const item = state[kind].find(({ id }) => id === target.id);
    if (!item) {
      notice('This item is no longer available.', true);
      return;
    }
    if (kind === 'drafts') openDraft(item.id);
    else if (kind === 'ideas') openIdea(item.id);
    else openNewIdea(item.id, date);
  });
}

function canRefreshReminders() {
  return token && state && workspaceView === localView && !document.hidden && !get('workspace').hidden &&
    !get('drawer').open && !writing && !reading;
}

setInterval(async () => {
  if (!canRefreshReminders() || backgroundReading) return;
  const session = sessionVersion;
  backgroundReading = true;
  try {
    const next = await localApi('/state');
    if (session !== sessionVersion || !canRefreshReminders()) return;
    const changed = JSON.stringify({ ...state, now: next.now }) !== JSON.stringify(next) ||
      next.brands.some(({ timezone }) => localDate(state.now, timezone) !== localDate(next.now, timezone));
    localState = state = next;
    if (next.user.role === 'owner') {
      links = next.workspaces || [];
      workspaceStatus(next.workspaceError?.message || '');
    }
    if (changed) render();
  } catch {
    // Leave the current workspace intact during a transient network outage.
  } finally {
    backgroundReading = false;
  }
}, 60000);

function options(select, entries, value) {
  const current = Array.from(select.options, (option) => [option.value, option.textContent]);
  if (JSON.stringify(entries) === JSON.stringify(current)) return;
  select.replaceChildren(...entries.map(([id, name]) => {
    const option = node('option', name);
    option.value = id;
    return option;
  }));
  if (entries.some(([id]) => id === value)) select.value = value;
}

function brandFor(id) {
  return state.brands.find((brand) => brand.id === id);
}

function brandTone(brand) {
  const tones = ['plum', 'blue', 'green', 'ochre'];
  let hash = 2166136261;
  for (const character of brand.id) hash = (Math.imul(hash, 16777619) ^ character.codePointAt(0)) >>> 0;
  return tones[hash % tones.length];
}

function brandIdentity(brand, detail) {
  const identity = node('span', null, 'brand-identity subtle');
  const initial = Array.from(brand.name.trim())[0]?.toUpperCase() || '•';
  const glyph = node('span', initial, 'brand-glyph tone-' + brandTone(brand));
  glyph.setAttribute('aria-hidden', 'true');
  identity.append(glyph, node('span', brand.name + (detail ? ' · ' + detail : '')));
  return identity;
}

function localDate(time, timezone) {
  const parts = new Intl.DateTimeFormat('en', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date(time));
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return [values.year, values.month, values.day].join('-');
}

function displayTime(time, timezone, showDate = true) {
  return new Intl.DateTimeFormat(undefined, {
    timeZone: timezone, ...(showDate ? { month: 'short', day: 'numeric' } : {}), hour: 'numeric', minute: '2-digit',
    timeZoneName: 'short',
  }).format(new Date(time));
}

function offsetDate(date, offset) {
  const day = new Date(date + 'T00:00:00Z');
  day.setUTCDate(day.getUTCDate() + offset);
  return day.toISOString().slice(0, 10);
}

function dateLabel(date, format) {
  return new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', ...format })
    .format(new Date(date + 'T00:00:00Z'));
}

function badge(label, tone) {
  return node('span', label, 'badge' + (tone ? ' ' + tone : ''));
}

function destinationFor(draft) {
  return brandFor(draft.brandId).channels.find(({ id }) => id === draft.channel);
}

function destinationLabel(destination, compact = false) {
  const provider = { manual: 'Manual', buffer: 'Buffer', metricool: 'Metricool manual' }[destination.provider] || (isDirect(destination.provider) ? 'Direct publishing' : destination.provider);
  const network = state.networks.find(({ id }) => id === destination.network)?.name;
  const context = compact
    ? [destination.provider !== 'manual' && provider]
    : [network !== destination.name && network, provider, destination.accountName,
      destination.targetName !== destination.name && destination.targetName];
  return [destination.name, ...context, destination.archived && 'Archived'].filter(Boolean).join(' · ');
}

function textUsage(text, destination) {
  const { unit, limit, maxBytes, network } = destination;
  const { count, bytes, links } = measureText(text, destination);
  const over = limit != null && count > limit;
  const overBytes = maxBytes != null && bytes > maxBytes;
  const format = (n, units) => n + ' ' + (n === 1 ? units.slice(0, -1) : units);
  const counts = [limit == null ? format(count, unit || 'characters') :
    Math.abs(limit - count) + (over ? ' over the limit' : ' remaining')];
  if (overBytes && unit !== 'bytes') counts.push(format(bytes - maxBytes, 'bytes') + ' over the limit');
  const details = limit == null ? [] : [count + ' / ' + limit + ' ' + unit];
  if (maxBytes != null && (unit !== 'bytes' || limit !== maxBytes)) details.push(bytes + ' / ' + maxBytes + ' UTF-8 bytes');
  if (links) details.push(network === 'linkedin'
    ? 'LinkedIn counts each link as 24 units'
    : 'Bluesky counts the host plus up to 16 more graphemes per link');
  return { over: over || overBytes, text: counts.join(' · '), details: details.join(' · ') };
}

function usageDisplay(container, output) {
  const wrapper = node('div', null, 'copy-usage subtle');
  const details = node('details');
  const meter = node('p');
  details.append(node('summary', 'Counting details'), meter);
  wrapper.append(output, details);
  container.append(wrapper);
  return (text, destination) => {
    const usage = textUsage(text, destination);
    output.textContent = usage.text;
    output.classList.toggle('over-limit', usage.over);
    details.hidden = !usage.details;
    meter.textContent = usage.details;
    return usage.over;
  };
}

function liveUsage(form, input, destination) {
  const output = node('output', '', 'copy-count subtle');
  output.id = input.id + '-count';
  output.htmlFor = input.id;
  output.setAttribute('aria-live', 'off');
  input.setAttribute('aria-describedby', [input.getAttribute('aria-describedby'), output.id].filter(Boolean).join(' '));
  const display = usageDisplay(form, output);
  const update = () => display(input.value, destination());
  input.addEventListener('input', update);
  update();
  return update;
}

function draftTitle(draft) {
  return state.ideas.find((idea) => idea.id === draft.ideaId)?.title || destinationFor(draft)?.name || draft.channel;
}

function inView(brand, view) {
  if (view === overviewView) return brand.overview !== false;
  return view === allBrandsView || brand.id === view;
}

function renderBrandFilter() {
  const filter = get('brand-filter');
  const separate = state.brands.filter((brand) => brand.overview === false).length;
  const showOverview = separate > 0 && (workspaceView === combinedView || separate < state.brands.length);
  const entries = state.brands.map(({ id, name }) => [id, name]);
  if (state.brands.length > 1 || showOverview) {
    const all = [allBrandsView, 'All brands'];
    if (showOverview) entries.unshift([overviewView, 'Overview'], all);
    else if (separate === 0) entries.unshift(all);
    else entries.push(all);
  }
  options(filter, entries, filter.value);
  filter.disabled = !entries.length;
  get('overview-note').hidden = filter.value !== overviewView;
  get('overview-note-text').textContent = separate + (separate === 1 ? ' brand separate' : ' brands separate');
  return filter.value;
}

function render() {
  const selector = get('workspace-filter');
  options(selector, [[localView, 'Local workspace'],
    ...links.map(({ id, name }) => [id, name]),
    ...(links.length ? [[combinedView, 'All workspaces']] : []),
  ], workspaceView);
  selector.value = workspaceView;
  get('workspace-control').hidden = !links.length;
  const combined = workspaceView === combinedView;
  const local = workspaceView === localView;
  const owner = local && state.user.role === 'owner';
  const canCreate = local || mayCreate(state);
  const focused = document.activeElement;
  const focusKey = focused?.dataset.focusKey;
  const fallbackKey = focused?.closest('.day')?.querySelector('.day-heading')?.dataset.focusKey;
  const wasOverviewLink = focused === get('view-all-brands');
  const agenda = get('agenda');
  const agendaScroll = agenda.scrollLeft;
  const view = renderBrandFilter();
  const brands = state.brands.filter((brand) => inView(brand, view));
  const brandIds = new Set(brands.map(({ id }) => id));
  const visible = (id) => brandIds.has(id);
  const ideas = state.ideas.filter(({ brandId }) => visible(brandId));
  const drafts = state.drafts.filter(({ brandId }) => visible(brandId));
  const ctx = {
    state, view, brands, drafts, get, node, button, brandTone, brandIdentity, localDate,
    displayTime, dateLabel, offsetDate, badge, draftTitle, destinationLabel, destinationFor,
    draftAttention, statuses, render,
    openDraft: combined ? (id) => openWorkspaceItem('drafts', id) : openDraft,
    openNewIdea: combined ? (id, date) => openWorkspaceItem('brands', id, date) : openNewIdea,
  };
  const { name, role } = state.user;
  get('identity').textContent = name.trim().toLowerCase() === role ? name : name + ' · ' + role;
  const empty = owner && state.settingsEnabled && !state.brands.length;
  get('empty-planner').hidden = !empty;
  get('brand-filter').parentElement.hidden = empty;
  get('week-range').hidden = empty;
  get('new-idea').hidden = empty;
  document.querySelector('.agenda-section').hidden = empty;
  document.querySelector('.desk').hidden = empty;
  get('new-idea').disabled = combined || !canCreate || !state.brands.length;
  get('manage-channels').hidden = !owner;
  get('settings').hidden = !owner;
  get('idea-count').textContent = ideas.length;
  renderAgenda(ctx);
  for (const gap of agenda.querySelectorAll('.gap')) {
    const target = targets.get('brands:' + gap.dataset.focusKey.slice('gap:0000-00-00:'.length));
    if (combined ? !target || (target.workspace && !mayCreate(target.snapshot)) : !canCreate) gap.remove();
  }
  get('ideas').replaceChildren(...ideas.map((idea) => {
    const card = button('', () => combined ? openWorkspaceItem('ideas', idea.id) : openIdea(idea.id), 'card');
    card.dataset.focusKey = 'idea:' + idea.id;
    card.append(node('span', idea.title, 'card-title'), brandIdentity(brandFor(idea.brandId), idea.source));
    if (idea.expired) card.append(badge('Expired', 'attention'));
    return card;
  }));
  renderQueue(ctx);
  if (!ideas.length) get('ideas').append(node('p', 'No ideas in this view.', 'empty'));
  agenda.scrollLeft = agendaScroll;
  if (focusKey) {
    const candidates = Array.from(get('workspace').querySelectorAll('[data-focus-key]'));
    const replacement = candidates.find((item) => item.dataset.focusKey === focusKey) ||
      candidates.find((item) => item.dataset.focusKey === fallbackKey) || get('brand-filter');
    replacement.focus({ preventScroll: true });
  } else if (wasOverviewLink && get('overview-note').hidden) {
    get('brand-filter').focus({ preventScroll: true });
  }
}

function draftAttention(draft) {
  if (['handed_off', 'buffer_draft', 'published', 'archived'].includes(draft.status)) return '';
  if (draft.expired) return 'Expired';
  return draft.due ? 'Due' : '';
}

function drawerError(message) {
  const error = get('drawer-error');
  error.textContent = message;
  if (message) error.scrollIntoView({ block: 'center' });
}

function hasEdits() {
  return formIsDirty?.() || assistantGuard?.isDirty() || assistantGuard?.isPending();
}

function updateGuard() {
  if (writing || hasEdits()) window.addEventListener('beforeunload', warnBeforeUnload);
  else window.removeEventListener('beforeunload', warnBeforeUnload);
}

function warnBeforeUnload(event) {
  if (!writing && !hasEdits()) return;
  event.preventDefault();
  event.returnValue = true;
}

function clearFormGuard() {
  formIsDirty = assistantGuard = undefined;
  updateGuard();
}

function canDiscardForm() {
  if (assistantGuard?.isPending()) {
    if (panel?.type === 'federation') {
      drawerError('Wait for the workspace update to finish.');
      return false;
    }
    if (panel?.type === 'settings') {
      drawerError('Wait for the profile change to finish.');
      return false;
    }
    return window.confirm('Leave while the assistant is working? You may still be charged and the result will be lost.');
  }
  return !hasEdits() || window.confirm('Discard unsaved changes?');
}

function focusForm(control, block = 'nearest') {
  if (!control) return;
  control.focus({ preventScroll: true });
  control.scrollIntoView({ block });
}

function showPanel(type, id, title) {
  if (!canDiscardForm()) return false;
  clearFormGuard();
  panel = { type, id, workspace: workspaceView };
  const link = currentLink();
  const context = get('drawer-workspace');
  context.textContent = link ? link.name + ' · ' + link.origin : '';
  context.hidden = !link;
  const heading = get('drawer-title');
  heading.textContent = title;
  heading.tabIndex = -1;
  drawerError('');
  get('drawer-object').replaceChildren();
  get('drawer-form').replaceChildren();
  const drawer = get('drawer');
  if (!drawer.open) drawer.showModal();
  drawer.scrollTop = 0;
  heading.focus({ preventScroll: true });
  return true;
}

function field(form, id, label, element) {
  const caption = node('label', label);
  caption.htmlFor = id;
  element.id = id;
  form.append(caption, element);
  return element;
}

function textField(form, id, label, maxLength, { multiline = false, required = true, value = '' } = {}) {
  const input = field(form, id, label, node(multiline ? 'textarea' : 'input'));
  input.required = required;
  input.maxLength = maxLength;
  input.value = value;
  return input;
}

function makeForm(label, submit) {
  const form = node('form');
  const save = node('button', label, 'primary');
  const workspace = workspaceView;
  const sessionToken = token;
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (!form.isConnected || !get('drawer').open || workspace !== workspaceView || sessionToken !== token || reading) return;
    submit();
  });
  get('drawer-form').replaceChildren(form);
  const finish = () => {
    form.append(save);
    const fields = [...form.elements].filter((control) => control.matches('input, select, textarea'));
    const values = () => JSON.stringify(fields.map((control) => control.type === 'checkbox' ? control.checked : control.value));
    const initial = values();
    formIsDirty = () => values() !== initial;
    form.addEventListener('input', updateGuard);
    form.addEventListener('change', updateGuard);
  };
  return { form, finish };
}

async function write(path, payload, onSuccess, onSaved) {
  const dialog = get('drawer');
  if (writing || reading || !dialog.open || panel?.workspace !== workspaceView) return;
  writing = true;
  window.addEventListener('beforeunload', warnBeforeUnload);
  notice('');
  sessionVersion++;
  const workspace = workspaceView;
  dialog.classList.add('is-saving');
  const controls = [...dialog.querySelectorAll('button')].filter((control) => !control.disabled);
  for (const control of controls) control.disabled = true;
  drawerError('');
  try {
    let result;
    try {
      result = await api(path, payload);
    } catch (error) {
      const message = error.message || 'Could not save.';
      drawerError(message);
      try {
        await refresh();
        if (!dialog.open || workspaceView !== workspace) notice(message, true);
      } catch {
        notice(message, true);
      }
      return;
    }
    clearFormGuard();
    onSaved?.(result);
    const bufferStatus = path.endsWith('/buffer') ? result.draft?.status : null;
    const bufferGuidance = {
      approved: 'Buffer rejected this draft. It remains approved.',
      scheduled: 'Buffer rejected this draft. It remains scheduled for handoff.',
      uncertain: 'Buffer may have received this draft. Check Buffer and record the outcome before trying another handoff.',
    };
    const publishStatus = path.endsWith('/publish') ? result.draft?.status : null;
    const publishGuidance = {
      approved: 'The provider rejected the post. It remains approved.',
      scheduled: 'The provider rejected the post. It remains scheduled.',
      publish_uncertain: 'The provider may have published this post. Check the destination and record the outcome before retrying.',
    };
    const fallback = bufferGuidance[bufferStatus] || publishGuidance[publishStatus];
    const handoffMessage = fallback &&
      (typeof result.message === 'string' && result.message.trim() ? result.message : fallback);
    try {
      await refresh(false);
      if (workspaceView !== workspace) {
        if (handoffMessage) notice(handoffMessage, true);
        return;
      }
      onSuccess(result);
      if (handoffMessage) drawerError(handoffMessage);
    } catch {
      if (handoffMessage && workspace === localView) {
        state.drafts = state.drafts.map((draft) => draft.id === result.draft.id ? result.draft : draft);
        render();
        onSuccess(result);
        drawerError(handoffMessage);
        notice('Refresh to load the latest workspace.');
      } else {
        dialog.close();
        notice(handoffMessage || 'Saved. Refresh to load the latest workspace.', Boolean(handoffMessage));
      }
    }
  } finally {
    writing = false;
    updateGuard();
    dialog.classList.remove('is-saving');
    for (const control of controls) control.disabled = false;
  }
}

function openNewIdea(brandId = state.brands.find((brand) => inView(brand, get('brand-filter').value))?.id, date) {
  if (reading || workspaceView === combinedView || (workspaceView !== localView && !mayCreate(state))) return;
  if (!showPanel('new-idea', null, 'New idea')) return;
  const { form, finish } = makeForm('Save idea', () => {
    write('/ideas', { brandId: brand.value, title: title.value.trim(), body: body.value }, ({ idea }) => {
      const filter = get('brand-filter');
      if (!inView(brandFor(idea.brandId), filter.value)) {
        filter.value = idea.brandId;
        render();
      }
      openIdea(idea.id, false);
    }, ({ idea }) => {
      if (date && idea.brandId === brandId) workspaceGaps.set(workspaceKey(workspaceView, idea.id), date);
    });
  });
  const brand = field(form, 'idea-brand', 'Brand', node('select'));
  options(brand, state.brands.map(({ id, name }) => [id, name]), brandId);
  const title = textField(form, 'idea-title', 'Title', 160);
  const body = textField(form, 'idea-body', 'Brief (optional)', 8000, { multiline: true, required: false });
  if (date) {
    const hint = node('p', '', 'subtle');
    hint.textContent = 'Planning for ' + dateLabel(date, { weekday: 'long', month: 'long', day: 'numeric' }) + '.';
    const update = () => { hint.hidden = brand.value !== brandId; };
    form.prepend(hint);
    brand.addEventListener('change', update);
    update();
  }
  finish();
  focusForm(title);
}

function instagramImageField(form, id, value = '') {
  const input = textField(form, id, 'Public JPEG image URL', 2048, { value, required: false });
  input.type = 'url';
  input.pattern = 'https://.+';
  const hint = node('p', 'Use an HTTPS URL that the provider can access. An image is required before approval.', 'subtle');
  hint.id = id + '-hint';
  input.setAttribute('aria-describedby', hint.id);
  form.append(hint);
  return input;
}

function externalLink(url, label, className) {
  const link = node('a', label, className);
  link.href = url;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.referrerPolicy = 'no-referrer';
  return link;
}

function appendImageLink(container, value) {
  const url = /^https:\/\//i.test(value || '') && URL.parse(value);
  if (!url || url.protocol !== 'https:' || url.username || url.password) return;
  const image = node('p', null, 'image-link subtle');
  image.append(externalLink(url.href, 'Open image ↗', 'image-preview-link'), node('span', url.hostname));
  container.append(image);
}

function viewPostLink(draft, destination) {
  if (draft.status !== 'published' || destination.provider !== 'bluesky' || !draft.postId) return;
  const match = /^at:\/\/(did:(?:plc|web):[A-Za-z0-9._:%-]+)\/app\.bsky\.feed\.post\/([A-Za-z0-9._~:-]{1,512})$/.exec(draft.postId);
  if (!match || match[0] !== draft.postId || match[2] === '.' || match[2] === '..') return;
  return externalLink('https://bsky.app/profile/' + encodeURIComponent(match[1]) +
    '/post/' + encodeURIComponent(match[2]), 'View post ↗', 'view-post-link');
}

function openIdea(id, focusComposer = true) {
  if (reading) return;
  const idea = state.ideas.find((item) => item.id === id);
  if (!idea || !showPanel('idea', id, idea.title)) return;
  const context = get('drawer-object');
  context.append(brandIdentity(brandFor(idea.brandId)));
  if (idea.body) context.append(node('p', idea.body, 'prose'));
  if (idea.expiresAt) context.append(node('p', (idea.expired ? 'Expired ' : 'Expires ') + displayTime(idea.expiresAt, brandFor(idea.brandId).timezone), 'subtle'));
  if (idea.expired || (workspaceView !== localView && !mayCreate(state))) return;
  const destinations = brandFor(idea.brandId).channels.filter((destination) => !destination.archived);
  if (!destinations.length) {
    context.append(node('p', 'No active destinations for this brand.', 'empty'));
    return;
  }
  const { form, finish } = makeForm('Create draft', () => {
    const payload = { ideaId: id, channel: channel.value, text: copy.value };
    if (selected().provider === 'instagram' && image.value.trim()) payload.imageUrl = image.value.trim();
    write('/drafts', payload, ({ draft }) => openDraft(draft.id));
  });
  const channel = field(form, 'draft-channel', 'Channel', node('select'));
  options(channel, destinations.map((destination) => [destination.id, destinationLabel(destination)]));
  const selected = () => destinations.find(({ id }) => id === channel.value);
  const guidance = node('p', '', 'subtle');
  guidance.id = 'channel-guidance';
  form.append(guidance);
  const copy = textField(form, 'draft-text', 'Draft copy', 8000, { multiline: true });
  copy.setAttribute('aria-describedby', guidance.id);
  const updateCount = liveUsage(form, copy, selected);
  const imageGroup = node('div', null, 'image-field');
  const image = instagramImageField(imageGroup, 'draft-image-url');
  form.append(imageGroup);
  const updateChannel = () => {
    const { network, provider } = selected();
    imageGroup.hidden = image.disabled = provider !== 'instagram';
    guidance.textContent = isDirect(provider) ? directCopyGuidance :
      network === 'bluesky' ? 'Write the Bluesky post as plain text.' :
        channelGuidance[network]?.[1] || 'Include the copy and any notes for manual handoff.';
    updateCount();
  };
  channel.addEventListener('change', updateChannel);
  updateChannel();
  if (workspaceView === localView) assistantGuard = mountAssistant({ form, onGuardChange: updateGuard, input: copy, destination: selected, idea, info: state.inference, api });
  finish();
  if (focusComposer) focusForm(channel);
}

function renderDraftContext(id) {
  const draft = state.drafts.find((item) => item.id === id);
  const target = get('drawer-object');
  target.replaceChildren();
  if (!draft) {
    target.append(node('p', 'This draft is no longer available.'));
    return;
  }
  const brand = brandFor(draft.brandId);
  const meta = node('div', null, 'meta');
  meta.append(brandIdentity(brand, destinationLabel(destinationFor(draft))), badge(statuses[draft.status], draft.status));
  const attention = draftAttention(draft);
  if (attention) meta.append(badge(attention, 'attention'));
  const destination = destinationFor(draft);
  target.append(meta, node('p', draft.text, 'prose'));
  const overLimit = usageDisplay(target, node('p', '', 'copy-count'))(draft.text, destination);
  const direct = isDirect(destination.provider);
  const needsImage = destination.provider === 'instagram' && !draft.imageUrl;
  appendImageLink(target, draft.imageUrl);
  if (overLimit) target.append(node('p', direct ? 'Shorten the copy before approval or publishing.' :
    'Shorten the copy before approval or handoff.', 'subtle'));
  if (needsImage) target.append(node('p', 'Add a public HTTPS JPEG image URL before approving this Instagram draft.', 'subtle'));
  const ownerDirect = direct && state.user.role === 'owner';
  if (ownerDirect && ['draft', 'review', 'approved', 'scheduled'].includes(draft.status) &&
      !destination.archived && !destination.canPublish) {
    target.append(node('p', 'Direct publishing is unavailable. Check that POSTBOX_ENABLE_PUBLISH=1 and that the connected account has a valid token and verified target.', 'subtle'));
  } else if (ownerDirect && draft.status === 'scheduled' && !draft.due) {
    target.append(node('p', 'Publish becomes available when this draft is due.', 'subtle'));
  }
  const delegatedPublish = workspaceView !== localView && state.user.role === 'delegate' &&
    state.user.permissions.includes('publish');
  if (delegatedPublish && direct && !draft.expired && ['approved', 'scheduled'].includes(draft.status)) {
    if (destination.archived || !destination.canPublish ||
        ((draft.status === 'approved' || draft.due) && !mayAct(state, draft, 'publish'))) {
      target.append(node('p', 'Direct publishing is unavailable for this destination. Check with the workspace owner.', 'subtle'));
    } else if (draft.status === 'scheduled' && !draft.due) {
      target.append(node('p', 'Publish becomes available when this draft is due.', 'subtle'));
    }
  }
  if (draft.scheduledAt) target.append(node('p', 'Scheduled · ' + displayTime(draft.scheduledAt, brand.timezone), 'subtle'));
  const expiresAt = state.ideas.find((idea) => idea.id === draft.ideaId)?.expiresAt;
  if (expiresAt) target.append(node('p', (draft.expired ? 'Idea expired ' : 'Idea expires ') + displayTime(expiresAt, brand.timezone), 'subtle'));
  if (draft.note) target.append(node('p', 'Review note · ' + draft.note, 'prose'));
  if (draft.postId) target.append(node('p', 'Published post ID · ' + draft.postId, 'subtle'));
  const post = viewPostLink(draft, destination);
  if (post) target.append(post);
  if (draft.bufferId) target.append(node('p', 'Buffer draft ID · ' + draft.bufferId, 'subtle'));
  const actions = node('div', null, 'actions');
  const delivery = node('div', null, 'actions delivery-actions');
  const archive = node('div', null, 'actions archive-actions');
  actions.append(button('Copy draft', async (event) => {
    const control = event.currentTarget;
    try {
      await navigator.clipboard.writeText(draft.text);
      control.textContent = 'Copied';
    } catch {
      drawerError('Clipboard unavailable. Select and copy the draft text.');
    }
  }));
  for (const action of draft.allowedActions) {
    if (workspaceView !== localView && !mayAct(state, draft, action)) continue;
    if (action === 'publish' && !(draft.status === 'approved' || (draft.status === 'scheduled' && draft.due))) continue;
    const name = action === 'resolve' && draft.status === 'publish_uncertain' ? 'Resolve public post' : action === 'schedule' && draft.status === 'scheduled' ? 'Reschedule' : labels[action];
    if (!name) continue;
    const control = button(name, () => showAction(draft, action, name), action === 'publish' ? 'public-action' : undefined);
    control.dataset.action = action;
    control.disabled = (overLimit && ['approve', 'buffer', 'publish'].includes(action)) ||
      (needsImage && ['approve', 'publish'].includes(action));
    const group = action === 'archive' ? archive : ['publish', 'buffer', 'handoff', 'resolve'].includes(action) ? delivery : actions;
    group.append(control);
  }
  target.append(actions);
  if (delivery.childElementCount) target.append(delivery);
  if (archive.childElementCount) target.append(archive);
  const history = state.activity.filter((item) => item.draftId === id);
  if (history.length) {
    const details = node('details', null, 'history');
    const list = node('ul', null, 'subtle');
    for (const item of history) {
      list.append(node('li', (historyLabels[item.action] || item.action.replaceAll('_', ' ')) + ' · ' + item.actor + ' · ' + displayTime(item.at, brand.timezone)));
    }
    details.append(node('summary', 'Activity'), list);
    target.append(details);
  }
}

function openDraft(id) {
  if (reading) return;
  const draft = state.drafts.find((item) => item.id === id);
  if (!draft || !showPanel('draft', id, draftTitle(draft))) return;
  renderDraftContext(id);
}

function showAction(draft, action, name) {
  if (!canDiscardForm()) return;
  clearFormGuard();
  drawerError('');
  const submit = () => {
    const latest = state.drafts.find((item) => item.id === draft.id);
    if (!latest?.allowedActions.includes(action) || (workspaceView !== localView && !mayAct(state, latest, action))) {
      drawerError('This action is no longer available.');
      return;
    }
    if (latest.version !== draft.version) {
      drawerError('The draft changed. Keep a copy of your input, then reopen the action to use the latest revision.');
      return;
    }
    if (['approve', 'buffer', 'publish'].includes(action) && textUsage(latest.text, destinationFor(latest)).over) {
      drawerError('Shorten the copy before continuing.');
      return;
    }
    const fields = payload();
    if (fields) write('/drafts/' + encodeURIComponent(draft.id) + '/' + action,
      { version: draft.version, ...fields }, (result) => {
        openDraft(draft.id);
        if (action === 'publish' && result.draft.status === 'published') notice('Post published.');
        if (action === 'resolve') notice('Outcome saved.');
      });
  };
  const submitLabel = { publish: 'Publish publicly now', resolve: 'Save outcome' }[action] || name;
  const { form, finish } = makeForm(submitLabel, submit);
  const heading = node('h3', name, 'action-heading');
  heading.id = 'draft-action-title';
  heading.tabIndex = -1;
  form.setAttribute('aria-labelledby', heading.id);
  form.append(heading);
  const link = currentLink();
  if (link) form.append(node('p', link.name + ' · ' + link.origin, 'workspace-context subtle'));
  let payload = () => ({});
  let focus = heading;
  if (action === 'edit') {
    const text = textField(form, 'edit-text', 'Draft copy', 8000, { multiline: true, value: draft.text });
    focus = text;
    if (isDirect(destinationFor(draft).provider)) {
      const guidance = node('p', directCopyGuidance, 'subtle');
      guidance.id = 'edit-direct-guidance';
      text.setAttribute('aria-describedby', guidance.id);
      form.append(guidance);
    }
    liveUsage(form, text, () => destinationFor(draft));
    const image = destinationFor(draft).provider === 'instagram' ? instagramImageField(form, 'edit-image-url', draft.imageUrl || '') : null;
    if (workspaceView === localView) assistantGuard = mountAssistant({ form, onGuardChange: updateGuard, input: text, destination: () => destinationFor(draft),
      idea: state.ideas.find(item => item.id === draft.ideaId), info: state.inference, api });
    payload = () => image ? { text: text.value, imageUrl: image.value.trim() || null } : { text: text.value };
  } else if (action === 'request_changes') {
    const note = textField(form, 'review-note', 'Review note', 500, { multiline: true });
    focus = note;
    payload = () => ({ note: note.value });
  } else if (action === 'schedule') {
    const gap = workspaceGaps.get(workspaceKey(workspaceView, draft.ideaId));
    if (gap) rememberGap(draft.ideaId, gap);
    payload = scheduleFields({ form, draft, brand: brandFor(draft.brandId), state, field, node, drawerError, displayTime });
  } else if (action === 'resolve') {
    const direct = draft.status === 'publish_uncertain';
    const priorStatus = draft.scheduledAt ? 'Scheduled' : 'Approved';
    form.append(node('p', direct ? 'Check the public account for this post. Choose “Public post found” to mark it Published.' :
      'Check Buffer for this draft. Choose “Draft found” to mark it as a Buffer draft.', 'subtle'),
    node('p', 'Choosing “' + (direct ? 'Public post absent' : 'Draft absent') + '” returns it to ' + priorStatus +
      ' so delivery can be attempted when eligible.', 'subtle'));
    const found = field(form, direct ? 'publish-found' : 'buffer-found', direct ? 'Public post outcome' : 'Buffer draft outcome', node('select'));
    options(found, [['', 'Choose an outcome'], ['yes', direct ? 'Public post found' : 'Draft found'],
      ['no', direct ? 'Public post absent' : 'Draft absent']]);
    found.required = true;
    payload = () => ({ found: found.value === 'yes' });
  } else if (action === 'publish') {
    const preview = node('div', null, 'publish-preview');
    const destination = destinationFor(draft);
    const network = state.networks.find(({ id }) => id === destination.network)?.name || providerName(destination.provider);
    const identity = node('div', null, 'publish-identity');
    identity.append(node('span', 'Posting as', 'subtle'),
      node('strong', destination.targetName || destination.accountName || destination.name),
      brandIdentity(brandFor(draft.brandId), [network, destination.accountName !== destination.targetName && destination.targetName
        ? destination.accountName : null].filter(Boolean).join(' · ')));
    preview.append(identity,
      node('p', draft.text, 'prose'));
    appendImageLink(preview, draft.imageUrl);
    const label = node('label', null, 'check-row');
    const confirm = node('input');
    confirm.id = 'publish-confirm';
    confirm.type = 'checkbox';
    confirm.required = true;
    label.append(confirm, node('span', 'I confirm this post may be published publicly now.'));
    form.append(preview, label);
    payload = () => confirm.checked ? { confirm: true } : null;
  } else if (action === 'handoff') {
    form.append(node('p', 'Confirm after copying or passing this draft to the person responsible for the channel.', 'subtle'));
  } else if (action === 'buffer') {
    form.append(node('p', 'Send a draft to the configured Buffer channel.', 'subtle'));
  } else if (action === 'archive') {
    form.append(node('p', 'Archive this draft and keep its activity history. Any existing public post or Buffer draft stays in its destination.', 'subtle'));
  }
  finish();
  if (action === 'publish') {
    const confirm = get('publish-confirm');
    const submitButton = form.querySelector('.primary');
    submitButton.disabled = true;
    confirm.addEventListener('change', () => { submitButton.disabled = writing || !confirm.checked; });
  }
  focusForm(focus, 'start');
}

function providerName(provider) {
  return directAccounts[provider]?.[0] || (provider === 'buffer' ? 'Buffer' : 'Metricool');
}

function accountCapacity(account) {
  const count = account.count + (account.count === 1 ? ' active destination' : ' active destinations');
  return account.provider === 'buffer' && account.plan === 'free' ? account.count + ' / 3 active destinations · Buffer Free' : count;
}

function manageChannels(message = '') {
  if (workspaceView !== localView || state?.user.role !== 'owner') return;
  if (!showPanel('channels', null, 'Channels')) return;
  const context = get('drawer-object');
  const actions = node('div', null, 'actions');
  const addDestination = button('Add destination', openDestinationForm, 'primary');
  addDestination.id = 'add-destination';
  addDestination.disabled = !state.brands.length;
  const addAccount = button('Add provider account', openAccountForm);
  addAccount.id = 'add-account';
  actions.append(addDestination, addAccount);
  context.append(actions);
  if (message) {
    const feedback = node('p', message, 'notice');
    feedback.setAttribute('role', 'status');
    context.append(feedback);
  }

  const destinations = node('section', null, 'catalog-section');
  destinations.append(node('h3', 'Brand destinations'));
  for (const brand of state.brands) {
    const group = node('div', null, 'catalog-group');
    const title = node('h4');
    title.append(brandIdentity(brand));
    group.append(title);
    if (!brand.channels.length) group.append(node('p', 'No destinations yet.', 'subtle'));
    for (const destination of brand.channels) {
      const row = node('div', null, 'catalog-row');
      const detail = node('div');
      const network = state.networks.find(({ id }) => id === destination.network);
      detail.append(node('strong', destinationLabel(destination)),
        node('p', [network?.name, destination.limit != null && destination.limit + ' ' + destination.unit,
          destination.provider === 'buffer' && !destination.archived && !destination.canBuffer && 'Buffer unavailable',
          isDirect(destination.provider) && !destination.archived &&
            (destination.canPublish ? 'Public posting available' : 'Public posting unavailable')]
          .filter(Boolean).join(' · '), 'subtle'));
      row.append(detail);
      if (!destination.archived && !Object.hasOwn(channelGuidance, destination.id)) {
        const archive = button('Archive', () => confirmCatalogArchive('/channels', destination.id, destination.name));
        archive.dataset.archiveChannel = destination.id;
        archive.setAttribute('aria-label', 'Archive destination ' + destination.name);
        row.append(archive);
      }
      group.append(row);
    }
    destinations.append(group);
  }

  const accounts = node('section', null, 'catalog-section');
  accounts.append(node('h3', 'Provider accounts'));
  if (!state.accounts.length) accounts.append(node('p', 'Add a provider account to verify a direct publishing destination, discover Buffer channels, or label manual Metricool destinations.', 'subtle'));
  for (const account of state.accounts) {
    const row = node('article', null, 'account-card');
    const title = node('div', null, 'meta');
    title.append(node('strong', account.name), badge(providerName(account.provider)),
      account.archived ? badge('Archived') : badge(account.ready ? 'Token configured' : 'Needs server token', account.ready ? 'approved' : 'attention'));
    const advanced = node('details', null, 'account-advanced');
    const env = node('p', 'Server token variable ', 'subtle');
    env.append(node('code', account.env));
    advanced.append(node('summary', 'Advanced account details'), env);
    if (account.tokenSource === 'env') advanced.append(node('p', 'The environment token takes precedence over any saved token.', 'subtle'));
    if (account.tokenSource === 'file') advanced.append(node('p', 'Using a token saved on the server.', 'subtle'));
    if (isDirect(account.provider)) advanced.append(node('p', directAccounts[account.provider][2], 'subtle'));
    row.append(title, node('p', accountCapacity(account), 'subtle'));
    if (account.provider === 'metricool') row.append(node('p', 'Metricool is for manual handoff. Discovery lists brands only.', 'subtle'));
    if (isDirect(account.provider) && !account.archived) {
      row.append(node('p', account.targets.length ? 'Target verified on last discovery.' :
        'Run discovery to verify the target.', 'subtle'));
    }
    if (account.targets.length) {
      const details = node('details');
      const list = node('ul', null, 'subtle');
      for (const target of account.targets) {
        const network = state.networks.find(({ id }) => id === target.network);
        list.append(node('li', target.name + (network ? ' · ' + network.name : '')));
      }
      details.append(node('summary', account.targets.length + (account.targets.length === 1 ? ' discovered target' : ' discovered targets')), list);
      row.append(details);
    }
    if (!account.archived) {
      const controls = node('div', null, 'actions');
      const discover = button('Discover targets', () => {
        write('/accounts/' + encodeURIComponent(account.id) + '/discover', {}, ({ targets }) =>
          manageChannels(targets.length ? 'Discovered ' + targets.length + (targets.length === 1 ? ' target for ' : ' targets for ') + account.name + '.' : 'No compatible targets found for ' + account.name + '.'));
      });
      discover.dataset.discoverAccount = account.id;
      discover.disabled = !account.ready;
      const archive = button('Archive', () => confirmCatalogArchive('/accounts', account.id, account.name));
      archive.dataset.archiveAccount = account.id;
      archive.setAttribute('aria-label', 'Archive account ' + account.name);
      archive.disabled = account.count > 0;
      controls.append(discover);
      if (state.settingsEnabled && account.tokenSource !== 'env') {
        const tokenControl = button(account.tokenSource === 'file' ? 'Manage token' : 'Set token', () => openProviderToken(account));
        tokenControl.dataset.accountToken = account.id;
        controls.append(tokenControl);
      }
      row.append(controls);
      advanced.append(archive);
      if (archive.disabled) advanced.append(node('p', 'Archive this account’s destinations first.', 'subtle'));
    }
    row.append(advanced);
    accounts.append(row);
  }
  context.append(accounts, destinations);
}

function catalogForm(title, submitLabel, submit) {
  if (!showPanel('channels', null, title)) return null;
  get('drawer-object').append(button('← Channels', () => manageChannels(), 'catalog-back'));
  return makeForm(submitLabel, submit);
}

function confirmCatalogArchive(path, id, name) {
  const setup = catalogForm('Archive ' + name, 'Archive', () => {
    write(path + '/' + encodeURIComponent(id) + '/archive', {}, () => manageChannels(name + ' archived.'));
  });
  if (!setup) return;
  const { form, finish } = setup;
  form.append(node('p', path === '/channels'
    ? 'Existing drafts keep this destination in their history. It will be unavailable for new drafts and provider delivery.'
    : 'This account will be unavailable for discovery and new destinations.', 'subtle'));
  finish();
}

function openAccountForm() {
  const setup = catalogForm('Add provider account', 'Save account', () => {
    const payload = { id: id.value, name: name.value.trim(), provider: provider.value, remoteId: remoteId.value.trim() };
    if (provider.value === 'buffer') payload.plan = plan.value;
    write('/accounts', payload, ({ account }) => {
      const next = state.settingsEnabled && !account.ready
        ? ' Set the token, then discover targets.'
        : account.ready ? ' Discover targets when ready.' : ' Configure the server token, then discover targets.';
      manageChannels(account.name + ' added.' + next);
    });
  });
  if (!setup) return;
  const { form, finish } = setup;
  const provider = field(form, 'account-provider', 'Provider', node('select'));
  options(provider, [['buffer', 'Buffer'], ['metricool', 'Metricool · manual handoff'],
    ...Object.entries(directAccounts).map(([id, [name]]) => [id, name + ' · direct'])]);
  const name = textField(form, 'account-name', 'Account name', 80);
  const plan = field(form, 'account-plan', 'Buffer plan', node('select'));
  options(plan, [['free', 'Free · 3 active destinations'], ['paid', 'Paid']]);
  const remoteId = field(form, 'account-remote-id', 'Buffer organization ID', node('input'));
  remoteId.required = true;
  const help = node('p', '', 'subtle');
  help.id = 'account-provider-help';
  remoteId.setAttribute('aria-describedby', help.id);
  form.append(help);
  const advanced = node('details', null, 'account-advanced account-fields');
  advanced.append(node('summary', 'Advanced server settings'));
  const id = textField(advanced, 'account-id', 'Local account ID', 32);
  id.pattern = '[a-z](?:[a-z0-9]|-){0,31}';
  id.spellcheck = false;
  id.setAttribute('aria-describedby', 'account-env-guide');
  suggestBrandId(name, id);
  id.addEventListener('invalid', () => { advanced.open = true; });
  const guidance = node('p', '', 'subtle');
  guidance.id = 'account-env-guide';
  advanced.append(guidance);
  form.append(advanced);
  const update = () => {
    const buffer = provider.value === 'buffer';
    plan.hidden = plan.labels[0].hidden = !buffer;
    plan.disabled = !buffer;
    const direct = directAccounts[provider.value];
    const numeric = ['metricool', 'instagram', 'threads', 'facebook_page'].includes(provider.value);
    remoteId.labels[0].textContent = direct?.[1] || (buffer ? 'Buffer organization ID' : 'Metricool user ID');
    remoteId.inputMode = numeric ? 'numeric' : 'text';
    remoteId.maxLength = provider.value === 'metricool' ? 32 : 253;
    if (numeric) remoteId.pattern = '[0-9]+';
    else remoteId.removeAttribute('pattern');
    const suffix = id.validity.patternMismatch || !id.value ? '<ACCOUNT_ID>' : id.value.toUpperCase().replaceAll('-', '_');
    const env = 'POSTBOX_' + provider.value.toUpperCase() + '_' + suffix;
    const tokenHint = state.settingsEnabled
      ? 'After saving, use Set token on the account or configure ' + env + ' on the server.'
      : 'Configure ' + env + ' on the server.';
    const [identityHint, ...credentialHints] = direct?.[2].split('. ') || [];
    help.textContent = identityHint ? identityHint.replace(/\.$/, '') + '.' :
      buffer ? 'Use the ID for your Buffer organization.' : 'Use your Metricool user ID for manual handoff.';
    guidance.textContent = ['Use a lowercase ID beginning with a letter.', tokenHint, ...credentialHints].join(' ');
  };
  provider.addEventListener('change', update);
  id.addEventListener('input', update);
  name.addEventListener('input', update);
  update();
  finish();
}

function openDestinationForm() {
  const setup = catalogForm('Add destination', 'Save destination', () => {
    const account = selectedAccount();
    const nameValue = name.value.trim();
    if (/^(x|twitter)$/i.test(nameValue)) {
      drawerError('Choose a destination name other than X or Twitter.');
      return;
    }
    if (isDirect(account?.provider) && !target.value) {
      drawerError('Discover and choose the verified target for this account.');
      return;
    }
    if (account?.provider === 'buffer' && !canMapBuffer(account)) {
      drawerError('Choose a discovered Buffer target on an account with available capacity.');
      return;
    }
    const payload = { brandId: brand.value, name: nameValue, network: network.value };
    if (account) payload.accountId = account.id;
    if (target.value) payload.targetId = target.value;
    if (limit.value) payload.limit = limit.valueAsNumber;
    write('/channels', payload, ({ channel }) => manageChannels(channel.name + ' added.'));
  });
  if (!setup) return;
  const { form, finish } = setup;
  const brand = field(form, 'destination-brand', 'Brand', node('select'));
  const selectedBrand = state.brands.find((item) => inView(item, get('brand-filter').value));
  options(brand, state.brands.map(({ id, name }) => [id, name]), selectedBrand?.id);
  const name = textField(form, 'destination-name', 'Destination name', 80);
  const network = field(form, 'destination-network', 'Network', node('select'));
  options(network, state.networks.filter(({ id }) => !['x', 'twitter'].includes(id)).map(({ id, name }) => [id, name]));
  const account = field(form, 'destination-account', 'Provider account', node('select'));
  const target = field(form, 'destination-target', 'Discovered target', node('select'));
  const limit = field(form, 'destination-limit', 'Limit override (optional)', node('input'));
  limit.type = 'number';
  limit.min = '1';
  limit.step = '1';
  const guidance = node('p', '', 'subtle');
  guidance.setAttribute('role', 'status');
  form.append(guidance);
  const active = state.accounts.filter((item) => !item.archived);
  const selectedAccount = () => active.find(({ id }) => id === account.value);
  const canMapBuffer = (item) => target.value && (item.plan !== 'free' || item.count < 3);
  const updateTargets = () => {
    const item = selectedAccount();
    const isBuffer = item?.provider === 'buffer';
    const direct = isDirect(item?.provider);
    const verified = isBuffer || direct;
    const matching = item?.targets.filter((entry) => entry.network === (verified ? network.value : null)) || [];
    const matches = verified ? matching.filter((entry) => !entry.assigned) : matching;
    options(target, [['', verified ? 'Choose a target' : 'No Metricool brand'], ...matches.map(({ id, name }) => [id, name])], target.value);
    target.labels[0].hidden = target.hidden = !item;
    target.disabled = !item;
    target.required = verified;
    target.labels[0].textContent = verified ? 'Discovered target' : 'Discovered Metricool brand (optional)';
    const selectedNetwork = state.networks.find(({ id }) => id === network.value);
    const unit = isBuffer ? selectedNetwork.bufferUnit ?? selectedNetwork.unit : selectedNetwork.unit;
    guidance.textContent = [
      selectedNetwork.limit == null ? 'No network limit.' : 'Network limit is ' + selectedNetwork.limit + ' ' + unit + '.',
      item && accountCapacity(item) + '.',
      item?.provider === 'metricool' && 'Manual handoff only.',
      verified && !matching.length && 'Discover matching targets from Channels before mapping this account.',
      verified && matching.length > 0 && !matches.length && 'All discovered targets for this network are already assigned.',
      isBuffer && item.plan === 'free' && item.count >= 3 && 'Archive a destination to free a slot.',
    ].filter(Boolean).join(' ');
  };
  const updateAccounts = () => {
    const selectedNetwork = state.networks.find(({ id }) => id === network.value);
    const eligible = active.filter((item) => item.provider === 'metricool' ||
      (item.provider === 'buffer' && selectedNetwork.buffer) || item.provider === selectedNetwork.id);
    options(account, [['', 'Manual · no account'], ...eligible.map((item) =>
      [item.id, item.name + ' · ' + providerName(item.provider)])], account.value);
    limit.max = String(Math.min(selectedNetwork.limit ?? 8000, 8000));
    updateTargets();
  };
  network.addEventListener('change', updateAccounts);
  account.addEventListener('change', updateTargets);
  updateAccounts();
  finish();
}

function suggestedBrandId(name) {
  return name.normalize('NFKD').replace(/\p{Mark}/gu, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^[^a-z]+/, '').slice(0, 40).replace(/-+$/, '');
}

function suggestBrandId(name, id) {
  let edited = false;
  id.addEventListener('input', () => { edited = id.value !== ''; });
  name.addEventListener('input', () => {
    if (!edited) id.value = suggestedBrandId(name.value).slice(0, id.maxLength < 0 ? 40 : id.maxLength).replace(/-+$/, '');
  });
}

function browserTimezone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

function openSettings(message = '') {
  if (workspaceView !== localView || state?.user.role !== 'owner') return;
  if (!showPanel('settings', null, 'Settings')) return;
  const context = get('drawer-object');
  const controls = node('div', null, 'actions');
  if (state.settingsEnabled) {
    const addBrand = button('Add brand', () => openBrandForm(), 'primary');
    addBrand.id = 'add-brand';
    controls.append(addBrand);
  }
  const federation = button('Connected Postbox instances', openFederation);
  federation.id = 'federation';
  if (state.inference) controls.append(button('Writing & images', () => {
    get('inference-add').focus({ preventScroll: true });
    get('inference-settings').scrollIntoView({ block: 'start' });
  }));
  controls.append(federation);
  context.append(controls);
  if (message) {
    const feedback = node('p', message, 'notice');
    feedback.setAttribute('role', 'status');
    context.append(feedback);
  }
  const brands = node('section', null, 'catalog-section');
  brands.append(node('h3', 'Brands'));
  if (!state.settingsEnabled) {
    brands.append(node('p', 'Manage brands through this installation’s configuration.', 'subtle'));
  }
  for (const brand of state.brands) {
    const row = node('article', null, 'account-card');
    row.append(brandIdentity(brand), node('p', brand.timezone, 'subtle'),
      node('p', brand.overview === false ? 'Separate from Overview' : 'Included in Overview', 'subtle'));
    if (state.settingsEnabled) {
      const actions = node('div', null, 'actions');
      const edit = button('Edit brand', () => openBrandForm(brand));
      edit.dataset.editBrand = brand.id;
      edit.setAttribute('aria-label', 'Edit brand ' + brand.name);
      actions.append(edit);
      row.append(actions);
    }
    brands.append(row);
  }
  context.append(brands);
  assistantGuard = mountSettings({ context, info: state.inference, api, onGuardChange: updateGuard, onChange(next) {
    clearFormGuard();
    state.inference = next;
    openSettings('Assistant settings saved.');
    get('inference-add')?.focus();
  } });
}

function openBrandForm(brand, onboarding = false) {
  if (!showPanel('settings', null, onboarding ? 'Add your first brand' : brand ? 'Edit brand' : 'Add brand')) return;
  if (onboarding) {
    get('drawer').classList.add('first-brand');
    get('drawer-object').append(node('p', 'A brand groups your posts and channels. You can also add one later in Settings.'));
  } else {
    get('drawer-object').append(button('← Settings', () => openSettings(), 'catalog-back'));
  }
  const { form, finish } = makeForm(onboarding ? 'Add brand' : 'Save brand', () => {
    const payload = { name: name.value.trim(), timezone: timezone.value.trim() };
    if (id?.value) payload.id = id.value;
    if (overview) payload.overview = overview.checked;
    if (brand) payload.edit = true;
    write('/brands', payload, ({ brand: saved }) => {
      if (!onboarding) return openSettings(saved.name + ' saved.');
      get('drawer').close();
      notice(saved.name + ' added. Start with a new idea or set up your channels.');
      get('new-idea').focus();
    });
  });
  const name = textField(form, 'settings-brand-name', 'Brand name', 80, { value: brand?.name || '' });
  const timezone = textField(form, 'settings-brand-timezone', 'Brand timezone', 80, { value: brand?.timezone || browserTimezone() });
  timezone.spellcheck = false;
  let id, overview;
  if (!onboarding) {
    const label = node('label', null, 'check-row');
    overview = node('input');
    overview.id = 'settings-brand-overview';
    overview.type = 'checkbox';
    overview.checked = brand?.overview !== false;
    label.append(overview, node('span', 'Include in Overview'));
    const advanced = node('details', null, 'account-advanced');
    advanced.append(node('summary', 'Advanced'));
    id = textField(advanced, 'settings-brand-id', 'Brand ID', 40, { required: false, value: brand?.id || '' });
    id.pattern = '[a-z](?:[a-z0-9]|-){0,39}';
    id.spellcheck = false;
    id.readOnly = !!brand;
    id.addEventListener('invalid', () => { advanced.open = true; });
    advanced.append(node('p', brand ? 'Permanent ID for the API and integrations.'
      : 'Leave blank to generate a permanent ID. Custom IDs start with a lowercase letter and use lowercase letters, numbers and hyphens.'));
    form.append(label, advanced);
  }
  finish();
  if (onboarding) {
    const skip = button('Skip for now', () => {
      if (!writing && canDiscardForm()) get('drawer').close();
    });
    skip.id = 'setup-skip';
    const actions = node('div', null, 'actions');
    actions.append(form.querySelector('button.primary'), skip);
    form.append(actions);
  }
  name.focus();
}

async function openFederation() {
  if (workspaceView !== localView || state?.user.role !== 'owner') return;
  if (!showPanel('federation', null, 'Connected Postbox instances')) return;
  const view = panel;
  const context = get('drawer-object');
  const actions = node('div', null, 'actions');
  actions.append(button('← Settings', () => openSettings()), button('Refresh summaries', openFederation));
  const results = node('div', 'Loading summaries…', 'catalog-section');
  results.setAttribute('aria-live', 'polite');
  const workspaceSettings = node('section', null, 'catalog-section');
  context.append(actions, workspaceSettings, results);
  assistantGuard = mountWorkspaceSettings({
    container: workspaceSettings, brands: state.brands, api: localApi,
    onGuardChange: updateGuard,
    onChange: async () => {
      await refresh(false);
      if (localState.workspaceError) throw new Error(localState.workspaceError.message);
    },
  });
  updateGuard();
  try {
    const { peers } = await api('/federation');
    if (panel !== view || !get('drawer').open) return;
    results.replaceChildren();
    if (!peers.length) {
      results.append(node('p', 'No additional summary feeds.', 'subtle'));
    } else {
      results.append(node('h3', 'Read-only summary feeds'));
    }
    for (const peer of peers) {
      const card = node('section', null, 'account-card');
      card.append(node('h3', peer.name));
      if (peer.error) card.append(node('p', peer.error, 'error'));
      else if (!peer.brands.length) card.append(node('p', 'No brands available.', 'subtle'));
      else for (const brand of peer.brands) {
        const group = node('div', null, 'catalog-row');
        const counts = node('div', null, 'peer-counts');
        counts.append(badge(brand.due + ' due', brand.due ? 'attention' : ''),
          badge(brand.review + ' in review', brand.review ? 'review' : ''), badge(brand.gaps + ' gaps'),
          badge(brand.uncertain + ' to reconcile', brand.uncertain ? 'attention' : ''));
        group.append(node('strong', brand.name), counts);
        card.append(group);
      }
      results.append(card);
    }
  } catch (error) {
    if (panel !== view || !get('drawer').open) return;
    results.replaceChildren();
    drawerError(error.message || 'Could not load the instance summaries.');
  }
}

function openProviderToken(account, clearing = false) {
  const path = '/accounts/' + encodeURIComponent(account.id) + '/token';
  const setup = catalogForm(clearing ? 'Clear provider token' : 'Provider token', clearing ? 'Clear token' : 'Save token', () => {
    const value = clearing ? null : input.value.trim();
    if (input) input.value = '';
    if (!clearing && !value) {
      drawerError('Enter a provider token.');
      return;
    }
    write(path, { token: value }, () => manageChannels(clearing ? 'Server token cleared.' : 'Server token saved.'));
  });
  if (!setup) return;
  const { form, finish } = setup;
  const hint = clearing
    ? 'Remove the saved token for ' + account.name + '? Discovery and provider delivery require an active token.'
    : 'Enter a token for ' + account.name + '. Postbox stores it on the server and never displays its value.';
  form.append(node('p', hint, 'subtle'));
  const input = clearing ? null : field(form, 'provider-token', 'New token', node('input'));
  if (input) {
    input.type = 'password';
    input.autocomplete = 'off';
    input.required = true;
  }
  finish();
  if (!clearing && account.tokenSource === 'file') {
    const clear = button('Clear saved token', () => openProviderToken(account, true));
    clear.id = 'clear-provider-token';
    form.append(clear);
  }
}

async function signIn(value, onboarding = false) {
  if (reading) return;
  token = value;
  get('signin-error').textContent = '';
  try {
    await refresh();
    get('signin').hidden = true;
    get('workspace').hidden = false;
    get('account').hidden = false;
    if (get('empty-planner').hidden) get('brand-filter').focus();
    else {
      get('first-brand').focus();
      if (onboarding) openBrandForm(undefined, true);
    }
  } catch (error) {
    token = '';
    get('signin-error').textContent = error.message || 'Could not sign in.';
    get('token').focus();
  }
}

get('signin-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const input = get('token');
  const value = input.value.trim();
  input.value = '';
  signIn(value);
});

const setupForm = get('setup-form');
const setupError = get('setup-error');

async function checkSetup() {
  try {
    const { required } = await api('/setup/status');
    if (!required || token || state) return;
    get('signin').hidden = true;
    get('token').value = '';
    get('setup').hidden = false;
    get('setup-code').focus();
  } catch {
    // Older servers can still accept tokens through the normal sign-in form.
  }
}

setupForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const submit = setupForm.querySelector('button');
  if (submit.disabled) return;
  const code = get('setup-code');
  const payload = { code: code.value.trim() };
  code.value = '';
  submit.disabled = true;
  window.addEventListener('beforeunload', warnDuringClaim);
  setupError.textContent = '';
  try {
    const result = await api('/setup', payload);
    if (typeof result.token !== 'string' || !result.token) throw new Error('Postbox did not return an owner token.');
    setupForm.reset();
    setupForm.hidden = true;
    get('setup-step').textContent = 'Step 2 of 3 · Sign-in';
    get('setup-title').textContent = 'Save your token';
    get('setup-instructions').hidden = true;
    get('setup-command-status').textContent = '';
    get('setup-token').value = result.token;
    get('setup-reveal').hidden = false;
    get('setup-token').focus();
  } catch (error) {
    window.removeEventListener('beforeunload', warnDuringClaim);
    setupError.textContent = error.message || 'Could not set up Postbox.';
    code.focus();
  } finally {
    submit.disabled = false;
  }
});

function warnDuringClaim(event) {
  event.preventDefault();
  event.returnValue = true;
}

for (const control of document.querySelectorAll('[data-copy-command]')) {
  control.addEventListener('click', async () => {
    const command = get(control.dataset.copyCommand);
    const status = get('setup-command-status');
    try {
      await navigator.clipboard.writeText(command.textContent);
      status.textContent = 'Command copied.';
    } catch {
      const selection = window.getSelection();
      if (selection) {
        const range = document.createRange();
        range.selectNodeContents(command);
        selection.removeAllRanges();
        selection.addRange(range);
      }
      status.textContent = selection ? 'Copy the selected command manually.' : 'Select and copy the command manually.';
    }
  });
}

get('setup-copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(get('setup-token').value);
    get('setup-copy').textContent = 'Copied';
  } catch {
    setupError.textContent = 'Clipboard unavailable. Select and copy the owner token.';
  }
});

get('setup-saved').addEventListener('change', () => {
  get('setup-finish').disabled = !get('setup-saved').checked;
});

get('setup-finish').addEventListener('click', () => {
  if (!get('setup-saved').checked) return;
  window.removeEventListener('beforeunload', warnDuringClaim);
  const input = get('setup-token');
  const ownerToken = input.value;
  input.value = '';
  setupError.textContent = '';
  get('setup-copy').textContent = 'Copy token';
  get('setup-saved').checked = false;
  get('setup-finish').disabled = true;
  get('setup-reveal').hidden = true;
  get('setup').hidden = true;
  get('signin').hidden = false;
  signIn(ownerToken, true);
});

checkSetup();

get('sign-out').addEventListener('click', () => {
  if (writing || !canDiscardForm()) return;
  clearFormGuard();
  resetPlanner();
  token = '';
  sessionVersion++;
  workspaceGaps.clear();
  state = localState = undefined;
  links = [];
  workspaceView = localView;
  targets.clear();
  workspaceStatus('');
  get('workspace-filter').replaceChildren();
  get('drawer-workspace').textContent = '';
  panel = undefined;
  get('drawer').close();
  get('drawer-object').replaceChildren();
  get('drawer-form').replaceChildren();
  drawerError('');
  get('drawer-title').textContent = '';
  for (const id of ['agenda', 'ideas', 'queue', 'brand-filter', 'identity', 'week-range', 'idea-count', 'draft-count', 'reminders']) {
    get(id).replaceChildren();
  }
  notice('');
  get('overview-note').hidden = true;
  get('overview-note-text').textContent = '';
  get('workspace').hidden = true;
  get('account').hidden = true;
  get('signin').hidden = false;
  get('token').focus();
});

get('settings').addEventListener('click', () => openSettings());
get('first-brand').addEventListener('click', () => openBrandForm());
get('first-connection').addEventListener('click', openFederation);
get('manage-channels').addEventListener('click', () => manageChannels());
get('brand-filter').addEventListener('change', render);
get('workspace-filter').addEventListener('change', ({ currentTarget }) => {
  const view = currentTarget.value;
  currentTarget.value = workspaceView;
  switchWorkspace(view).then(() => {
    if (token && !get('workspace-control').hidden) currentTarget.focus();
  });
});
get('view-all-brands').addEventListener('click', () => {
  const filter = get('brand-filter');
  filter.value = allBrandsView;
  render();
  filter.focus();
});
get('new-idea').addEventListener('click', () => openNewIdea());
get('refresh').addEventListener('click', async () => {
  if (writing || reading || !canDiscardForm()) return;
  if (hasEdits() || workspaceView !== localView) get('drawer').close();
  notice('');
  try {
    await refresh();
  } catch (error) {
    notice(error.message || 'Could not refresh.', true);
  }
});
get('close-drawer').addEventListener('click', () => {
  if (!writing && canDiscardForm()) get('drawer').close();
});
get('drawer').addEventListener('cancel', (event) => {
  if (writing || !canDiscardForm()) event.preventDefault();
});
get('drawer').addEventListener('close', () => {
  if (get('drawer').open) return;
  get('drawer').classList.remove('first-brand');
  clearFormGuard();
  panel = undefined;
  // Drop file inputs, image previews and credential fields as soon as the panel closes.
  get('drawer-object').replaceChildren();
  get('drawer-form').replaceChildren();
});
