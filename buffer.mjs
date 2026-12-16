export const networks = [
  { id: 'instagram', name: 'Instagram', limit: 2200, unit: 'characters', buffer: false },
  { id: 'threads', name: 'Threads', limit: 500, unit: 'bytes', buffer: true },
  { id: 'facebook_page', name: 'Facebook Pages', limit: 5000, unit: 'characters', buffer: true },
  { id: 'linkedin', name: 'LinkedIn', limit: 3000, unit: 'characters', buffer: true },
  { id: 'facebook_group', name: 'Facebook Groups', limit: 5000, unit: 'characters', buffer: false },
  { id: 'reddit', name: 'Reddit', limit: null, unit: 'characters', buffer: false },
  { id: 'email', name: 'Email', limit: null, unit: 'characters', buffer: false },
  { id: 'bluesky', name: 'Bluesky', limit: 300, unit: 'graphemes', buffer: true, maxBytes: 3000 },
  { id: 'custom', name: 'Custom', limit: null, unit: 'characters', buffer: false },
];

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

export function countText(text, unit) {
  if (unit === 'bytes') return Buffer.byteLength(text, 'utf8');
  if (unit === 'characters') return [...text].length;
  if (unit === 'graphemes') return [...segmenter.segment(text)].length;
  throw new RangeError('Unsupported text counting unit.');
}

const BUFFER_URL = 'https://api.buffer.com';
const FIND_CHANNELS = `
  query FindChannels($input: ChannelsInput!) {
    channels(input: $input) {
      id
      name
      displayName
      service
      type
      isLocked
      isDisconnected
    }
  }
`;

function bufferRequest(token, query, variables) {
  return {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ query, variables }),
  };
}

function supportsBuffer(network) {
  return networks.some(entry => entry.id === network && entry.buffer);
}

function discoveryError() {
  return new Error('Provider did not return a valid destination list.');
}

export async function discoverTargets({ provider, token, remoteId, fetchImpl = globalThis.fetch } = {}) {
  try {
    if (typeof token !== 'string' || !token.trim()) throw discoveryError();
    if (provider === 'buffer' && typeof remoteId === 'string' && remoteId.trim()) {
      const options = bufferRequest(token, FIND_CHANNELS, {
        input: { organizationId: remoteId, filter: { isLocked: false } },
      });
      const payload = await discoverJson(fetchImpl, BUFFER_URL, options);
      if (Object.hasOwn(payload, 'errors') || !Array.isArray(payload.data?.channels)) throw discoveryError();
      return payload.data.channels.flatMap(channel => {
        if (channel?.isLocked !== false || channel.isDisconnected !== false) return [];
        const network = channel.service === 'facebook' && channel.type === 'page'
          ? 'facebook_page'
          : channel.service;
        if (channel.service === 'facebook_page' || !supportsBuffer(network)) return [];
        return [target(channel.id, channel.displayName?.trim() || channel.name?.trim(), network, token)];
      });
    }
    if (provider === 'metricool' && /^\d+$/.test(String(remoteId))) {
      const url = new URL('https://app.metricool.com/api/admin/simpleProfiles');
      url.searchParams.set('userId', remoteId);
      const payload = await discoverJson(fetchImpl, url.href, {
        method: 'GET',
        headers: { 'X-Mc-Auth': token },
      });
      if (!Array.isArray(payload)) throw discoveryError();
      return payload.map(brand => {
        const id = brand.blogId ?? brand.id;
        if (!(typeof id === 'string' || Number.isSafeInteger(id)) || !/^\d+$/.test(String(id))) {
          throw discoveryError();
        }
        return target(String(id), brand.label?.trim() || brand.name?.trim() || `Brand ${id}`, null, token);
      });
    }
    throw discoveryError();
  } catch {
    throw discoveryError();
  }
}

function target(id, name, network, token) {
  if (![id, name].every(value => typeof value === 'string' && value.trim() && !value.includes(token))) {
    throw discoveryError();
  }
  return { id, name, network };
}

function discoverJson(fetchImpl, url, options) {
  return withDeadline(async signal => {
    const response = await fetchImpl(url, { ...options, redirect: 'error', signal });
    if (response.redirected || response.status !== 200) throw discoveryError();
    return response.json();
  });
}

const CREATE_DRAFT = `
  mutation CreateDraftPost($input: CreatePostInput!) {
    createPost(input: $input) {
      __typename
      ... on PostActionSuccess {
        post { id }
      }
      ... on MutationError {
        message
      }
    }
  }
`;

function uncertain() {
  return { status: 'uncertain', message: 'Buffer did not confirm the draft outcome. Check Buffer before retrying.' };
}

export async function sendBufferDraft({ token, channelId, text, network, fetchImpl = globalThis.fetch } = {}) {
  if (![token, channelId, text].every(value => typeof value === 'string' && value.trim())) {
    return { status: 'rejected', message: 'Buffer token, channel, and draft text are required.' };
  }

  const destination = networks.find(entry => entry.id === network && entry.buffer);
  if (!destination) {
    return { status: 'rejected', message: 'This network does not support Buffer draft handoff.' };
  }
  if (countText(text, destination.unit) > destination.limit) {
    return { status: 'rejected', message: 'Draft text exceeds the network limit.' };
  }
  if (destination.maxBytes !== undefined && countText(text, 'bytes') > destination.maxBytes) {
    return { status: 'rejected', message: 'Draft text exceeds the network byte limit.' };
  }

  async function request(signal) {
    const input = {
      channelId,
      text,
      schedulingType: 'automatic',
      mode: 'addToQueue',
      saveToDraft: true,
      // See https://developers.buffer.com/types/CreatePostInput.html
      assets: [],
      needsApproval: false,
    };
    if (network === 'facebook_page') {
      input.metadata = { facebook: { type: 'post', annotations: [] } };
    }
    const response = await fetchImpl(BUFFER_URL, {
      ...bufferRequest(token, CREATE_DRAFT, { input }),
      redirect: 'error',
      signal,
    });

    if (response.redirected) return uncertain();
    if ([401, 403].includes(response.status)) {
      return { status: 'rejected', message: 'Buffer denied access. Check the token and channel permissions.' };
    }
    if (response.status !== 200) return uncertain();

    const payload = await response.json();
    if (Object.hasOwn(payload, 'errors')) return uncertain();

    const result = payload.data?.createPost;
    if (result?.__typename === 'PostActionSuccess') {
      const id = result.post?.id;
      if (typeof id === 'string' && id.trim() && !id.includes(token)) {
        return { status: 'success', id };
      }
      return uncertain();
    }
    const explicitRejection = ['InvalidInputError', 'LimitReachedError', 'NotFoundError', 'UnauthorizedError'];
    if (explicitRejection.includes(result?.__typename) && typeof result.message === 'string' && !Object.hasOwn(result, 'post')) {
      return { status: 'rejected', message: 'Buffer rejected the draft. Check the channel settings and draft text.' };
    }
    return uncertain();
  }

  try {
    return await withDeadline(request);
  } catch {
    return uncertain();
  }
}

async function withDeadline(request) {
  const controller = new AbortController();
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error('Provider request timed out'));
    }, 10_000);
  });

  try {
    return await Promise.race([deadline, request(controller.signal)]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
