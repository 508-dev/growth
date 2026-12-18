const scopes = {
  draft: ['Draft', 'Create ideas and drafts, edit drafts in progress or review, and submit.'],
  review: ['Review', 'Approve, request changes, and schedule.'],
  deliver: ['Deliver', 'Hand off manually, send to Buffer, and resolve Buffer delivery.'],
  publish: ['Publish publicly', 'Publish directly and resolve public publishing outcomes.'],
  agent: ['Agent access', 'Allow one assigned agent to read workspace state and create ideas and drafts.'],
};

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function button(text, handler, className) {
  const node = element('button', text, className);
  node.type = 'button';
  if (handler) node.addEventListener('click', handler);
  return node;
}

function field(parent, title, name, type = 'text') {
  const label = element('label', title, 'workspace-field');
  const input = element(type === 'select' ? 'select' : 'input');
  input.name = name;
  input.required = type !== 'select';
  if (type !== 'select') input.type = type;
  label.append(input);
  parent.append(label);
  return input;
}

function choice(parent, name, value, title, description) {
  const label = element('label', null, 'workspace-choice');
  const input = element('input');
  input.type = 'checkbox';
  input.name = name;
  input.value = value;
  const copy = element('span');
  copy.append(element('strong', title));
  if (description) copy.append(element('small', description, 'subtle'));
  label.append(input, copy);
  parent.append(label);
}

function group(parent, title) {
  const section = element('fieldset');
  section.append(element('legend', title));
  parent.append(section);
  return section;
}

export function mountWorkspaceSettings({ container, brands, api, onChange }) {
  const panel = element('section', null, 'workspace-settings');
  panel.id = 'workspace-settings';
  const status = element('p', null, 'workspace-feedback');
  status.setAttribute('role', 'status');
  status.hidden = true;
  const controls = element('fieldset', null, 'workspace-controls');
  controls.disabled = true;
  const forms = element('div', null, 'workspace-pairing');
  const records = element('div', null, 'workspace-records');
  const retry = button('Retry loading', load);
  retry.hidden = true;
  controls.append(forms, records);
  panel.append(
    element('h2', 'Delegated workspaces'),
    element('p', 'Share selected brands with a Postbox instance you trust. Every grant includes read access. Delivery and public publishing can send content outside Postbox.', 'subtle'),
    status, retry, controls,
  );
  container.append(panel);

  let pending = false;
  let confirmation = null;
  const dirtyForms = new Set();

  function feedback(message, error = false) {
    status.textContent = message;
    status.classList.toggle('error', error);
    status.hidden = !message;
  }

  async function run(task) {
    if (pending) return;
    pending = true;
    controls.disabled = true;
    retry.disabled = true;
    feedback('Working…');
    try {
      await task();
    } catch (error) {
      feedback(error.message || 'The workspace request failed.', true);
    } finally {
      pending = false;
      controls.disabled = false;
      retry.disabled = false;
    }
  }

  function form(id, title, description) {
    const node = element('form', null, 'workspace-card');
    node.id = id;
    node.append(element('h3', title), element('p', description, 'subtle'));
    node.addEventListener('input', () => {
      const changed = Array.from(node.elements).some((input) => {
        if (input.type === 'checkbox') return input.checked !== input.defaultChecked;
        return input.name && input.value !== (input.defaultValue ?? '');
      });
      if (changed) dirtyForms.add(node);
      else dirtyForms.delete(node);
    });
    forms.append(node);
    return node;
  }

  function submit(node, title, handler) {
    const action = button(title, null, 'primary');
    action.type = 'submit';
    node.append(action);
    node.addEventListener('submit', (event) => {
      event.preventDefault();
      const values = new FormData(node);
      run(() => handler(values));
    });
    return action;
  }

  const invite = form('workspace-invite-form', 'Invite a workspace', 'Create a one-time code for the receiving instance. Share it privately within 15 minutes.');
  field(invite, 'Recipient name for the audit log', 'name');
  const brandChoices = group(invite, 'Brands');
  for (const brand of brands) choice(brandChoices, 'brandIds', brand.id, brand.name);
  if (!brands.length) brandChoices.append(element('p', 'Add a brand before creating an invitation.', 'subtle'));
  const permissions = group(invite, 'Permissions');
  permissions.append(element('p', 'Read access is included.', 'subtle'));
  for (const [scope, [title, description]] of Object.entries(scopes)) {
    choice(permissions, 'permissions', scope, title, description);
  }
  const codeBox = element('div', null, 'workspace-code-box');
  codeBox.hidden = true;
  codeBox.setAttribute('aria-live', 'polite');
  const code = element('code');
  code.dataset.workspaceCode = '';
  const expiry = element('p', null, 'subtle');
  function hideCode() {
    codeBox.hidden = true;
    code.textContent = '';
  }
  codeBox.append(element('strong', 'One-time invitation code'), code, expiry, button('Hide code', hideCode));
  submit(invite, 'Create invitation', async (values) => {
    const brandIds = values.getAll('brandIds');
    const name = values.get('name').trim();
    if (!name || !brandIds.length) {
      feedback('Enter a recipient name and select at least one brand.', true);
      return;
    }
    const result = await api('/workspaces/invite', { name, brandIds, permissions: values.getAll('permissions') });
    code.textContent = result.code;
    expiry.textContent = 'Expires ' + new Date(result.expiresAt).toLocaleString();
    codeBox.hidden = false;
    invite.reset();
    dirtyForms.delete(invite);
    await updateAfterMutation('Invitation created.');
  }).disabled = !brands.length;
  invite.append(codeBox);

  const connect = form('workspace-connect-form', 'Connect a workspace', 'Use a code from the granting server. An optional agent can be assigned during pairing if the invitation allows agent access.');
  field(connect, 'Workspace name', 'name');
  const originField = field(connect, 'Granting server HTTPS origin', 'origin', 'url');
  originField.placeholder = 'https://studio.example';
  const codeInput = field(connect, 'Invitation code', 'code', 'password');
  codeInput.autocomplete = 'off';
  const agent = field(connect, 'Assigned agent (optional)', 'agentName', 'select');
  submit(connect, 'Connect workspace', async (values) => {
    const origin = values.get('origin').trim();
    const name = values.get('name').trim();
    const invitationCode = values.get('code').trim();
    const agentName = values.get('agentName');
    const url = URL.canParse(origin) ? new URL(origin) : null;
    if (!url || url.protocol !== 'https:' || ![url.origin, url.origin + '/'].includes(origin)) {
      feedback('Enter an HTTPS origin with no path, query, or credentials.', true);
      return;
    }
    if (!name || !invitationCode) {
      feedback('Enter a workspace name and invitation code.', true);
      return;
    }
    await api('/workspaces/connect', { name, origin: url.origin, code: invitationCode, ...(agentName && { agentName }) });
    connect.reset();
    dirtyForms.delete(connect);
    await updateAfterMutation('Workspace connected.', true);
  });

  function recordList(title, items, action) {
    const section = element('section', null, 'workspace-card');
    section.append(element('h3', title));
    if (!items.length) section.append(element('p', action === 'revoke' ? 'No outgoing grants.' : 'No connected workspaces.', 'subtle'));
    for (const item of items) {
      const row = element('div', null, 'workspace-record');
      const copy = element('div');
      copy.append(element('strong', item.name));
      const metadata = action === 'revoke'
        ? item.status === 'pending' ? 'Pending · Expires ' + new Date(item.expiresAt).toLocaleString() : 'Active'
        : [item.origin, item.agentName && 'Agent ' + item.agentName].filter(Boolean).join(' · ');
      const brandNames = item.brandIds.map((id) => action === 'revoke' ? brands.find((brand) => brand.id === id)?.name ?? id : id);
      const scopeNames = item.permissions.map((scope) => scopes[scope]?.[0] ?? scope);
      copy.append(element('p', metadata, 'subtle'), element('p', brandNames.join(', '), 'subtle'),
        element('p', ['Read', ...scopeNames].join(' · '), 'subtle'));
      const label = action === 'revoke' ? 'Revoke' : 'Unlink';
      const control = button(label, () => confirmAction(row, control, action, item));
      control.dataset[action === 'revoke' ? 'workspaceRevoke' : 'workspaceUnlink'] = item.id;
      control.setAttribute('aria-label', label + ' ' + item.name);
      row.append(copy, control);
      section.append(row);
    }
    return section;
  }

  function confirmAction(row, control, action, item) {
    confirmation?.remove();
    const revoke = action === 'revoke';
    const prompt = element('div', null, 'workspace-confirm');
    const accept = button(revoke ? 'Revoke access' : 'Unlink workspace', () => run(async () => {
      await api('/workspaces/' + action, { id: item.id });
      prompt.remove();
      confirmation = null;
      if (revoke) {
        await updateAfterMutation('Grant revoked.');
      } else {
        await updateAfterMutation('Workspace unlinked.', true);
      }
    }), 'primary');
    accept.dataset.workspaceConfirm = '';
    prompt.append(element('p', revoke
      ? 'Revoking this grant immediately blocks access from the receiving instance. Any unused invitation becomes invalid.'
      : 'Unlinking removes this connection from this server. The grant remains on the granting server until its owner revokes it.'),
    button('Cancel', () => {
      prompt.remove();
      confirmation = null;
      control.focus();
    }), accept);
    row.append(prompt);
    confirmation = prompt;
    prompt.querySelector('button').focus();
  }

  async function updateAfterMutation(message, linkChanged = false) {
    const refreshes = [refreshRecords()];
    if (linkChanged) refreshes.push(Promise.resolve().then(onChange));
    const results = await Promise.allSettled(refreshes);
    const failed = results.find((result) => result.status === 'rejected');
    feedback(failed ? message + ' Refresh failed. ' + (failed.reason?.message || '') : message, Boolean(failed));
    if (failed) retry.hidden = false;
  }

  async function refreshRecords() {
    const { grants, links, agents } = await api('/workspaces');
    const selectedAgent = agent.value;
    agent.replaceChildren(new Option('No agent', ''), ...agents.map((name) => new Option(name, name)));
    agent.value = agents.includes(selectedAgent) ? selectedAgent : '';
    records.replaceChildren(recordList('Outgoing grants', grants, 'revoke'), recordList('Connected workspaces', links, 'unlink'));
    confirmation = null;
    retry.hidden = true;
  }

  function load() {
    run(async () => {
      try {
        await refreshRecords();
        feedback('');
      } catch (error) {
        retry.hidden = false;
        throw error;
      }
    });
  }

  load();
  return {
    isDirty: () => dirtyForms.size > 0 || !codeBox.hidden,
    isPending: () => pending,
  };
}
