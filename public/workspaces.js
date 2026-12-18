export const localView = '@local';
export const combinedView = '@workspaces';

export function workspacePath(id, path) {
  return '/workspaces/' + encodeURIComponent(id) + path;
}

export function workspaceKey(workspace, id) {
  return encodeURIComponent(workspace) + ':' + encodeURIComponent(id);
}

export function ownState(snapshot, link, localUser) {
  const agent = localUser.role === 'agent';
  if (!['brands', 'ideas', 'drafts', 'activity', 'networks'].every((field) => Array.isArray(snapshot[field])) ||
      (agent ? snapshot.user?.role !== 'agent' : snapshot.user?.role !== 'delegate')) {
    throw new Error('The workspace returned an unexpected state.');
  }
  const permissions = agent
    ? (link.agentName === localUser.name && link.permissions.includes('agent') ? ['agent'] : [])
    : link.permissions.filter((permission) => permission !== 'agent' && snapshot.user.permissions?.includes(permission));
  const brands = snapshot.brands.filter(({ id }) => link.brandIds.includes(id));
  const brandIds = new Set(brands.map(({ id }) => id));
  const drafts = snapshot.drafts.filter(({ brandId }) => brandIds.has(brandId));
  const draftIds = new Set(drafts.map(({ id }) => id));
  return {
    now: snapshot.now, brands, drafts, networks: snapshot.networks,
    ideas: snapshot.ideas.filter(({ brandId }) => brandIds.has(brandId)),
    activity: snapshot.activity.filter(({ draftId }) => draftIds.has(draftId)),
    user: { name: link.name, role: agent ? 'agent' : 'delegate', permissions },
  };
}

export function mayCreate(snapshot) {
  return snapshot?.user.permissions?.some((permission) => permission === 'draft' || permission === 'agent') ?? false;
}

export function mayAct(snapshot, draft, action) {
  if (snapshot?.user.role !== 'delegate' || !draft?.allowedActions.includes(action)) return false;
  const permissions = {
    edit: ['draft', ['draft', 'review']],
    submit: ['draft', ['draft']],
    approve: ['review', ['review']],
    request_changes: ['review', ['review']],
    schedule: ['review', ['approved', 'scheduled']],
    handoff: ['deliver', ['scheduled']],
    buffer: ['deliver', ['approved', 'scheduled']],
    publish: ['publish', ['approved', 'scheduled']],
    resolve: draft.status === 'publish_uncertain' ? ['publish', ['publish_uncertain']] : ['deliver', ['uncertain']],
  };
  const rule = permissions[action];
  return !!rule && snapshot.user.permissions.includes(rule[0]) && rule[1].includes(draft.status);
}

export function combineStates(local, remotes) {
  const combined = { ...local, brands: [], ideas: [], drafts: [], activity: [] };
  const targets = new Map();
  const networks = new Map();
  for (const [workspace, name, snapshot] of [['', 'Local workspace', local], ...remotes]) {
    const key = (id) => workspaceKey(workspace, id);
    const register = (kind, item) => {
      const composite = key(item.id);
      targets.set(kind + ':' + composite, { workspace, id: item.id, snapshot });
      return { ...item, id: composite };
    };
    for (const network of snapshot.networks) networks.set(network.id, network);
    combined.brands.push(...snapshot.brands.map((brand) => ({
      ...register('brands', brand), name: brand.name + ' · ' + name, overview: true,
    })));
    combined.ideas.push(...snapshot.ideas.map((idea) => ({
      ...register('ideas', idea), brandId: key(idea.brandId),
    })));
    combined.drafts.push(...snapshot.drafts.map((draft) => ({
      ...register('drafts', draft), brandId: key(draft.brandId), ideaId: key(draft.ideaId),
    })));
  }
  combined.networks = [...networks.values()];
  return { state: combined, targets };
}
