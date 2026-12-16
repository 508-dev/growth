'use strict';

const get = (id) => document.getElementById(id);
const channels = {
  instagram: ['Instagram', 'Include the caption and any image, carousel or video notes.'],
  threads: ['Threads', 'Write the post as plain text.'],
  facebook_page: ['Facebook Pages', 'Include the post copy, link and any media notes.'],
  linkedin: ['LinkedIn', 'Write the post as plain text.'],
  facebook_group: ['Facebook Groups', 'Include posting context and any group-specific notes.'],
  reddit: ['Reddit', 'Include the subreddit, post title and body.'],
  email: ['Email', 'Include the subject line, preview text and email body.'],
};
const statuses = {
  draft: 'Draft', review: 'In review', approved: 'Approved', scheduled: 'Scheduled',
  handed_off: 'Handed off', sending: 'Sending', buffer_draft: 'Buffer draft',
  uncertain: 'Needs reconciliation', archived: 'Archived',
};
const labels = {
  edit: 'Edit copy', submit: 'Submit for review', approve: 'Approve',
  request_changes: 'Request changes', schedule: 'Schedule', handoff: 'Confirm manual handoff',
  buffer: 'Send to Buffer drafts', resolve: 'Resolve Buffer handoff', archive: 'Archive',
};

let token = '';
let state;
let panel;
let writing = false;
let reading = false;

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

function notice(message) {
  get('workspace-message').textContent = message;
  get('workspace-message').hidden = !message;
}

async function api(path, payload) {
  const response = await fetch('/api/v1' + path, {
    method: payload === undefined ? 'GET' : 'POST',
    headers: { Authorization: 'Bearer ' + token, ...(payload === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: payload === undefined ? undefined : JSON.stringify(payload),
    cache: 'no-store',
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error?.message || 'The request failed.');
  return result;
}

async function refresh(updatePanel = true) {
  if (reading) return;
  const session = token;
  reading = true;
  try {
    const next = await api('/state');
    if (session !== token) return;
    state = next;
    render();
    if (updatePanel && panel?.type === 'draft') renderDraftContext(panel.id);
  } finally {
    reading = false;
  }
}

function options(select, entries, value) {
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

function localDate(time, timezone) {
  const parts = new Intl.DateTimeFormat('en', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date(time));
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return [values.year, values.month, values.day].join('-');
}

function displayTime(time, timezone) {
  return new Intl.DateTimeFormat(undefined, {
    timeZone: timezone, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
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

function draftTitle(draft) {
  return state.ideas.find((idea) => idea.id === draft.ideaId)?.title || channels[draft.channel][0];
}

function renderAgenda(brands, drafts) {
  const agenda = get('agenda');
  agenda.replaceChildren();
  const weeks = brands.map((brand) => ({ brand, today: localDate(state.now, brand.timezone) }));
  const datedDrafts = drafts.filter((draft) => draft.scheduledDate && (['handed_off', 'buffer_draft'].includes(draft.status) ||
    (!draft.expired && ['scheduled', 'sending', 'uncertain'].includes(draft.status))));
  const candidateDates = weeks.flatMap(({ today }) => Array.from({ length: 7 }, (_, index) => offsetDate(today, index)));
  const dates = [...new Set(candidateDates)].sort();
  agenda.classList.toggle('split-week', dates.length === 8);
  get('week-range').textContent = dates.length
    ? dateLabel(dates[0], { month: 'long', day: 'numeric' }) + ' – ' +
      dateLabel(dates.at(-1), { month: 'long', day: 'numeric', year: 'numeric' })
    : 'No brands assigned';
  for (const date of dates) {
    const day = node('section', null, 'day');
    if (weeks.some(({ today }) => today === date)) day.classList.add('today');
    const heading = node('h3', null, 'day-heading');
    heading.append(node('span', date.slice(-2), 'day-number'), node('span', dateLabel(date, { weekday: 'short', month: 'short' }), 'day-label'));
    day.append(heading);
    const inWeek = ({ today }) => date >= today && date <= offsetDate(today, 6);
    for (const { brand } of weeks.filter(inWeek)) {
      const slots = datedDrafts.filter((draft) => draft.brandId === brand.id && draft.scheduledDate === date)
        .sort((a, b) => a.scheduledAt.localeCompare(b.scheduledAt));
      for (const draft of slots) {
        const slot = button(draftTitle(draft), () => openDraft(draft.id), 'slot');
        slot.append(node('span', brand.name + ' · ' + channels[draft.channel][0], 'slot-meta subtle'),
          node('span', displayTime(draft.scheduledAt, brand.timezone), 'slot-meta subtle'));
        if (draft.due) slot.append(badge('Due', 'attention'));
        day.append(slot);
      }
      if (state.gaps.some((gap) => gap.brandId === brand.id && gap.date === date)) {
        day.append(node('p', brand.name + ' · Gap', 'gap'));
      }
    }
    agenda.append(day);
  }
}

function render() {
  const filter = get('brand-filter');
  options(filter, [['', 'All brands'], ...state.brands.map(({ id, name }) => [id, name])], filter.value);
  const visible = (id) => !filter.value || id === filter.value;
  const ideas = state.ideas.filter(({ brandId }) => visible(brandId));
  const drafts = state.drafts.filter(({ brandId }) => visible(brandId));
  const due = drafts.filter((draft) => draft.due && !draft.expired).length;
  const review = drafts.filter((draft) => draft.status === 'review' && !draft.expired).length;
  get('identity').textContent = state.user.name + ' · ' + state.user.role;
  get('new-idea').disabled = !state.brands.length;
  get('idea-count').textContent = ideas.length;
  get('draft-count').textContent = [drafts.length + ' total', due && due + ' due', review && review + ' in review'].filter(Boolean).join(' · ');
  renderAgenda(state.brands.filter(({ id }) => visible(id)), drafts);
  get('ideas').replaceChildren(...ideas.map((idea) => {
    const card = button('', () => openIdea(idea.id), 'card');
    card.append(node('span', idea.title, 'card-title'), node('span', brandFor(idea.brandId).name + (idea.source ? ' · ' + idea.source : ''), 'subtle'));
    if (idea.expired) card.append(badge('Expired', 'attention'));
    return card;
  }));
  const priority = (draft) => draft.expired ? 3 : draft.due || draft.status === 'uncertain' ? 0 : draft.status === 'review' ? 1 : 2;
  get('queue').replaceChildren(...[...drafts].sort((a, b) => priority(a) - priority(b) || b.updatedAt.localeCompare(a.updatedAt)).map((draft) => {
    const card = button('', () => openDraft(draft.id), 'card');
    const meta = node('span', null, 'meta');
    meta.append(badge(statuses[draft.status], draft.status));
    if (draft.expired || draft.due) meta.append(badge(draft.expired ? 'Expired' : 'Due', 'attention'));
    card.append(node('span', draftTitle(draft), 'card-title'), node('span', brandFor(draft.brandId).name + ' · ' + channels[draft.channel][0], 'subtle'), meta);
    return card;
  }));
  if (!ideas.length) get('ideas').append(node('p', 'No ideas in this view.', 'empty'));
  if (!drafts.length) get('queue').append(node('p', 'No drafts in this view.', 'empty'));
}

function showPanel(type, id, title) {
  panel = { type, id };
  get('drawer-title').textContent = title;
  get('drawer-error').textContent = '';
  get('drawer-object').replaceChildren();
  get('drawer-form').replaceChildren();
  if (!get('drawer').open) get('drawer').showModal();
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
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    submit();
  });
  get('drawer-form').replaceChildren(form);
  return { form, finish: () => form.append(save) };
}

async function write(path, payload, onSuccess) {
  if (writing || reading) return;
  writing = true;
  const dialog = get('drawer');
  const controls = [...dialog.querySelectorAll('button')].filter((control) => !control.disabled);
  for (const control of controls) control.disabled = true;
  get('drawer-error').textContent = '';
  try {
    let result;
    try {
      result = await api(path, payload);
    } catch (error) {
      get('drawer-error').textContent = error.message || 'Could not save.';
      try {
        await refresh();
      } catch {
        notice('The workspace could not refresh.');
      }
      return;
    }
    try {
      await refresh(false);
      onSuccess(result);
      notice('');
    } catch {
      dialog.close();
      notice('Saved. Refresh to load the latest workspace.');
    }
  } finally {
    writing = false;
    for (const control of controls) control.disabled = false;
  }
}

function openNewIdea() {
  showPanel('new-idea', null, 'New idea');
  const { form, finish } = makeForm('Save idea', () => {
    write('/ideas', { brandId: brand.value, title: title.value.trim(), body: body.value }, ({ idea }) => openIdea(idea.id));
  });
  const brand = field(form, 'idea-brand', 'Brand', node('select'));
  options(brand, state.brands.map(({ id, name }) => [id, name]), get('brand-filter').value);
  const title = textField(form, 'idea-title', 'Title', 160);
  const body = textField(form, 'idea-body', 'Brief (optional)', 8000, { multiline: true, required: false });
  finish();
  title.focus();
}

function openIdea(id) {
  const idea = state.ideas.find((item) => item.id === id);
  showPanel('idea', id, idea.title);
  const context = get('drawer-object');
  context.append(node('p', brandFor(idea.brandId).name, 'subtle'));
  if (idea.body) context.append(node('p', idea.body, 'prose'));
  if (idea.expiresAt) context.append(node('p', (idea.expired ? 'Expired ' : 'Expires ') + displayTime(idea.expiresAt, brandFor(idea.brandId).timezone), 'subtle'));
  if (idea.expired) return;
  const { form, finish } = makeForm('Create draft', () => {
    write('/drafts', { ideaId: id, channel: channel.value, text: copy.value }, ({ draft }) => openDraft(draft.id));
  });
  const channel = field(form, 'draft-channel', 'Channel', node('select'));
  options(channel, Object.entries(channels).map(([key, [label]]) => [key, label]));
  const guidance = node('p', channels[channel.value][1], 'subtle');
  guidance.id = 'channel-guidance';
  form.append(guidance);
  const copy = textField(form, 'draft-text', 'Draft copy', 8000, { multiline: true });
  copy.setAttribute('aria-describedby', guidance.id);
  channel.addEventListener('change', () => { guidance.textContent = channels[channel.value][1]; });
  finish();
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
  meta.append(node('span', brand.name + ' · ' + channels[draft.channel][0], 'subtle'), badge(statuses[draft.status], draft.status));
  if (draft.expired || draft.due) meta.append(badge(draft.expired ? 'Expired' : 'Due', 'attention'));
  target.append(meta, node('p', draft.text, 'prose'));
  if (draft.scheduledAt) target.append(node('p', 'Scheduled · ' + displayTime(draft.scheduledAt, brand.timezone), 'subtle'));
  if (draft.note) target.append(node('p', 'Review note · ' + draft.note, 'prose'));
  if (draft.bufferId) target.append(node('p', 'Buffer draft ID · ' + draft.bufferId, 'subtle'));
  const actions = node('div', null, 'actions');
  actions.append(button('Copy draft', async (event) => {
    const control = event.currentTarget;
    try {
      await navigator.clipboard.writeText(draft.text);
      control.textContent = 'Copied';
    } catch {
      get('drawer-error').textContent = 'Clipboard unavailable. Select and copy the draft text.';
    }
  }));
  for (const action of draft.allowedActions) {
    const name = action === 'schedule' && draft.status === 'scheduled' ? 'Reschedule' : labels[action];
    if (!name) continue;
    const control = button(name, () => showAction(draft, action, name));
    control.dataset.action = action;
    actions.append(control);
  }
  target.append(actions);
  const history = state.activity.filter((item) => item.draftId === id);
  if (history.length) {
    const details = node('details', null, 'history');
    const list = node('ul', null, 'subtle');
    for (const item of history) {
      list.append(node('li', (labels[item.action] || item.action.replaceAll('_', ' ')) + ' · ' + item.actor + ' · ' + displayTime(item.at, brand.timezone)));
    }
    details.append(node('summary', 'Activity'), list);
    target.append(details);
  }
}

function openDraft(id) {
  const draft = state.drafts.find((item) => item.id === id);
  showPanel('draft', id, draftTitle(draft));
  renderDraftContext(id);
}

function showAction(draft, action, name) {
  get('drawer-error').textContent = '';
  const submit = () => {
    const latest = state.drafts.find((item) => item.id === draft.id);
    if (!latest?.allowedActions.includes(action)) {
      get('drawer-error').textContent = 'This action is no longer available.';
      return;
    }
    if (latest.version !== draft.version) {
      get('drawer-error').textContent = 'The draft changed. Keep a copy of your input, then reopen the action to use the latest revision.';
      return;
    }
    const fields = payload();
    if (fields) write('/drafts/' + encodeURIComponent(draft.id) + '/' + action,
      { version: draft.version, ...fields }, () => openDraft(draft.id));
  };
  const { form, finish } = makeForm(name, submit);
  let payload = () => ({});
  if (action === 'edit') {
    const text = textField(form, 'edit-text', 'Draft copy', 8000, { multiline: true, value: draft.text });
    payload = () => ({ text: text.value });
  } else if (action === 'request_changes') {
    const note = textField(form, 'review-note', 'Review note', 500, { multiline: true });
    payload = () => ({ note: note.value });
  } else if (action === 'schedule') {
    const input = field(form, 'scheduled-at', 'Date and time (UTC)', node('input'));
    input.type = 'datetime-local';
    input.required = true;
    input.min = new Date(Math.ceil(Date.now() / 60000) * 60000).toISOString().slice(0, 16);
    if (draft.scheduledAt) input.value = draft.scheduledAt.slice(0, 16);
    const local = node('p', '', 'subtle');
    local.setAttribute('aria-live', 'polite');
    form.append(local);
    const utc = () => new Date(input.value + 'Z');
    const preview = () => {
      local.textContent = Number.isFinite(utc().getTime())
        ? brandFor(draft.brandId).name + ' · ' + displayTime(utc(), brandFor(draft.brandId).timezone)
        : '';
    };
    input.addEventListener('input', preview);
    preview();
    payload = () => {
      const time = utc();
      if (!Number.isFinite(time.getTime()) || time <= new Date()) {
        get('drawer-error').textContent = 'Choose a future UTC time.';
        return null;
      }
      return { scheduledAt: time.toISOString() };
    };
  } else if (action === 'resolve') {
    form.append(node('p', 'Check Buffer for this draft before recording the outcome.', 'subtle'));
    const found = field(form, 'buffer-found', 'Buffer draft outcome', node('select'));
    options(found, [['', 'Choose an outcome'], ['yes', 'Draft found'], ['no', 'Draft absent']]);
    found.required = true;
    payload = () => ({ found: found.value === 'yes' });
  } else if (action === 'handoff') {
    form.append(node('p', 'Confirm after copying or passing this draft to the person responsible for the channel.', 'subtle'));
  } else if (action === 'buffer') {
    form.append(node('p', 'Send a draft to the configured Buffer channel.', 'subtle'));
  }
  finish();
}

get('signin-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (reading) return;
  const input = get('token');
  token = input.value.trim();
  input.value = '';
  get('signin-error').textContent = '';
  try {
    await refresh();
    get('signin').hidden = true;
    get('workspace').hidden = false;
    get('account').hidden = false;
    get('brand-filter').focus();
  } catch (error) {
    token = '';
    get('signin-error').textContent = error.message || 'Could not sign in.';
    input.focus();
  }
});

get('sign-out').addEventListener('click', () => {
  token = '';
  state = undefined;
  panel = undefined;
  get('drawer').close();
  get('drawer-object').replaceChildren();
  get('drawer-form').replaceChildren();
  get('drawer-error').textContent = '';
  get('drawer-title').textContent = '';
  for (const id of ['agenda', 'ideas', 'queue', 'brand-filter', 'identity', 'week-range', 'idea-count', 'draft-count']) {
    get(id).replaceChildren();
  }
  notice('');
  get('workspace').hidden = true;
  get('account').hidden = true;
  get('signin').hidden = false;
  get('token').focus();
});

get('brand-filter').addEventListener('change', render);
get('new-idea').addEventListener('click', openNewIdea);
get('refresh').addEventListener('click', async () => {
  if (writing || reading) return;
  try {
    await refresh();
    notice('');
  } catch (error) {
    notice(error.message || 'Could not refresh.');
  }
});
get('close-drawer').addEventListener('click', () => get('drawer').close());
get('drawer').addEventListener('cancel', (event) => {
  if (writing) event.preventDefault();
});
get('drawer').addEventListener('close', () => { if (!get('drawer').open) panel = undefined; });
