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

export async function sendBufferDraft({ token, channelId, text, fetchImpl = globalThis.fetch } = {}) {
  if (![token, channelId, text].every(value => typeof value === 'string' && value.trim())) {
    return { status: 'rejected', message: 'Buffer token, channel, and draft text are required.' };
  }

  const controller = new AbortController();
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error('Buffer request timed out'));
    }, 10_000);
  });

  async function request() {
    const response = await fetchImpl('https://api.buffer.com', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      redirect: 'error',
      signal: controller.signal,
      body: JSON.stringify({
        query: CREATE_DRAFT,
        variables: {
          input: {
            channelId,
            text,
            schedulingType: 'automatic',
            mode: 'addToQueue',
            saveToDraft: true,
            // The schema declares [AssetInput!]! and Boolean!, even though the draft example omits both.
            // https://developers.buffer.com/types/CreatePostInput.html
            assets: [],
            needsApproval: false,
          },
        },
      }),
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
    // Only the MutationError fragment selects a message field.
    if (typeof result?.__typename === 'string' && typeof result.message === 'string' && !Object.hasOwn(result, 'post')) {
      return { status: 'rejected', message: 'Buffer rejected the draft. Check the channel settings and draft text.' };
    }
    return uncertain();
  }

  try {
    return await Promise.race([deadline, request()]);
  } catch {
    return uncertain();
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
