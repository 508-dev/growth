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

export function mountWorkspaceSettings({ container, brands, api, onChange, onGuardChange = () => {} }) {
  const panel = element('section', null, 'workspace-settings');
  panel.id = 'workspace-settings';
  const status = element('p', null, 'workspace-feedback');
  status.setAttribute('role', 'status');
  status.hidden = true;
  const controls = element('fieldset', null, 'workspace-controls');
  controls.disabled = true;
  const forms = element('div', null, 'workspace-pairing');
  const records = element('div', null, 'workspace-records');
  const recordsHeading = element('h3', 'Workspace access');
  recordsHeading.tabIndex = -1;
  const jump = button('Manage grants and connections', () => reveal(recordsHeading, true));
  jump.hidden = true;
  const retry = button('Retry loading', load);
  retry.hidden = true;
  controls.append(forms, records);
  panel.append(
    element('h2', 'Delegated workspaces'),
    element('p', 'Share selected brands with a Postbox instance you trust. Every grant includes read access. Delivery and public publishing can send content outside Postbox.', 'subtle'),
    status, retry, jump, controls,
  );
  container.append(panel);

  const drawer = panel.closest('dialog');
  let pending = false;
  let plannerRefreshPending = false;
  let confirmation = null;
  const dirtyForms = new Set();

  function reveal(node, focus = false) {
    if (!panel.isConnected || (drawer && !drawer.open)) return;
    if (focus) node.focus({ preventScroll: true });
    node.scrollIntoView({ block: 'nearest' });
  }

  function feedback(message, error = false, show = error) {
    const secrets = [code.textContent, codeInput.value.trim()].filter(Boolean);
    status.textContent = error
      ? secrets.reduce((text, secret) => text.replaceAll(secret, '[redacted]'), message)
      : message;
    status.classList.toggle('error', error);
    status.hidden = !message;
    if (show) reveal(status);
  }

  async function run(task) {
    if (pending) return;
    pending = true;
    onGuardChange();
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
      onGuardChange();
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
      onGuardChange();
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
  field(invite, 'Recipient name for the audit log', 'name').maxLength = 80;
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
  code.tabIndex = -1;
  const expiry = element('p', null, 'subtle');
  const copyStatus = element('p', null, 'subtle');
  copyStatus.setAttribute('role', 'status');
  const codeObserver = new MutationObserver(() => {
    if (!panel.isConnected || (drawer && !drawer.open)) hideCode();
  });
  let codeTimer;
  let displayedInvite;
  function hideCode() {
    clearTimeout(codeTimer);
    codeObserver.disconnect();
    displayedInvite = undefined;
    codeBox.hidden = true;
    code.textContent = '';
    copyStatus.textContent = '';
    onGuardChange();
  }
  const copy = button('Copy code', async () => {
    const current = displayedInvite;
    if (!current || Date.now() >= Date.parse(current.expiresAt)) {
      hideCode();
      return;
    }
    try {
      await navigator.clipboard.writeText(code.textContent);
      if (current === displayedInvite) copyStatus.textContent = 'Code copied.';
    } catch {
      if (current === displayedInvite) copyStatus.textContent = 'Could not copy. Select the code and copy it manually.';
    }
  });
  const codeActions = element('div', null, 'actions');
  codeActions.append(copy, button('Hide code', hideCode));
  codeBox.append(element('strong', 'One-time invitation code'), code, expiry, codeActions, copyStatus);
  submit(invite, 'Create invitation', async (values) => {
    const brandIds = values.getAll('brandIds');
    const name = values.get('name').trim();
    if (!name || !brandIds.length) {
      feedback('Enter a recipient name and select at least one brand.', true);
      return;
    }
    const result = await api('/workspaces/invite', { name, brandIds, permissions: values.getAll('permissions') });
    hideCode();
    const expiresIn = Math.min(15 * 60_000, Date.parse(result.expiresAt) - Date.now());
    if (expiresIn > 0 && panel.isConnected && (!drawer || drawer.open)) {
      displayedInvite = { name, expiresAt: result.expiresAt };
      code.textContent = result.code;
      expiry.textContent = 'Expires ' + new Date(result.expiresAt).toLocaleString();
      codeBox.hidden = false;
      onGuardChange();
      codeTimer = setTimeout(hideCode, expiresIn);
      if (drawer) codeObserver.observe(drawer, { subtree: true, childList: true, attributes: true, attributeFilter: ['open'] });
    }
    invite.reset();
    dirtyForms.delete(invite);
    onGuardChange();
    if (displayedInvite) reveal(code, true);
    await refreshWorkspaceSettings('Invitation created.');
  }).disabled = !brands.length;
  invite.append(codeBox);

  const connect = form('workspace-connect-form', 'Connect a workspace', 'Use a code from the granting server. An optional agent can be assigned during pairing if the invitation allows agent access.');
  field(connect, 'Workspace name', 'name').maxLength = 80;
  const originField = field(connect, 'Granting server HTTPS origin', 'origin', 'url');
  originField.placeholder = 'https://studio.example';
  const originHint = element('p', null, 'subtle');
  originHint.id = 'workspace-origin-hint';
  originField.setAttribute('aria-describedby', originHint.id);
  originField.closest('label').after(originHint);
  function updateOriginHint() {
    const origin = originField.value.trim();
    const url = URL.canParse(origin) ? new URL(origin) : null;
    originHint.textContent = url?.protocol === 'https:'
      ? 'Connecting sends the invitation code to ' + url.origin + '. Verify that you trust this domain.'
      : 'Connecting sends the invitation code to the HTTPS domain you enter. Verify that you trust it.';
  }
  originField.addEventListener('input', updateOriginHint);
  updateOriginHint();
  const codeInput = field(connect, 'Invitation code', 'code', 'password');
  codeInput.autocomplete = 'off';
  codeInput.maxLength = 43;
  codeInput.minLength = 43;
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
    updateOriginHint();
    dirtyForms.delete(connect);
    onGuardChange();
    await refreshWorkspaceSettings('Workspace connected.', true);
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
        if (displayedInvite?.name === item.name && displayedInvite.expiresAt === item.expiresAt) hideCode();
        await refreshWorkspaceSettings('Grant revoked.');
      } else {
        await refreshWorkspaceSettings('Workspace unlinked.', true);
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

  async function refreshWorkspaceSettings(message = '', linkChanged = false) {
    plannerRefreshPending ||= linkChanged;
    const refreshes = [refreshRecords()];
    if (plannerRefreshPending) refreshes.push(Promise.resolve().then(onChange));
    const results = await Promise.allSettled(refreshes);
    if (results[1]?.status === 'fulfilled') plannerRefreshPending = false;
    const failed = results.find((result) => result.status === 'rejected');
    retry.hidden = !failed;
    feedback(failed ? [message, 'Refresh failed.', failed.reason?.message].filter(Boolean).join(' ') : message,
      Boolean(failed), Boolean(failed) || linkChanged);
  }

  async function refreshRecords() {
    const { grants, links, agents } = await api('/workspaces');
    const selectedAgent = agent.value;
    agent.replaceChildren(new Option('No agent', ''), ...agents.map((name) => new Option(name, name)));
    if (selectedAgent && !agents.includes(selectedAgent)) agent.add(new Option(selectedAgent + ' (unavailable)', selectedAgent));
    agent.value = selectedAgent;
    const lists = element('div', null, 'workspace-record-lists');
    lists.append(recordList('Outgoing grants', grants, 'revoke'), recordList('Connected workspaces', links, 'unlink'));
    records.replaceChildren(recordsHeading, lists);
    jump.hidden = !grants.length && !links.length;
    confirmation = null;
  }

  function load() {
    run(() => refreshWorkspaceSettings());
  }

  load();
  return {
    isDirty: () => dirtyForms.size > 0 || !codeBox.hidden,
    isPending: () => pending,
  };
}
