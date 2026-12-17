const BUILTIN_URLS = new Map([
  ['openai', 'https://api.openai.com/v1'],
  ['openrouter', 'https://openrouter.ai/api/v1'],
  ['anthropic', 'https://api.anthropic.com/v1'],
]);
const GATEWAY_PROVIDERS = new Set(['litellm', 'bifrost', 'compatible']);
const MAX_IMAGE_BYTES = 6 * 1024 * 1024;
const MAX_BASE64_LENGTH = 4 * Math.ceil(MAX_IMAGE_BYTES / 3);
const MAX_IMAGE_RESPONSE_BYTES = MAX_BASE64_LENGTH + 256 * 1024;
const MAX_TEXT_RESPONSE_BYTES = 1024 * 1024;
const IMAGE_PREFIX = /^data:(image\/(?:png|jpeg|webp));base64,/;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const COPY_INSTRUCTIONS = 'Write concise, natural social media copy that follows the request. Preserve facts from the supplied draft and avoid inventing claims. Return only the post copy.';

export class InferenceError extends Error {
  name = 'InferenceError';
}

function decodeImage(base64) {
  if (typeof base64 !== 'string' || !base64.length || base64.length > MAX_BASE64_LENGTH ||
      base64.length % 4 || /[^A-Za-z0-9+/=]/.test(base64)) return null;
  const bytes = Buffer.from(base64, 'base64');
  if (bytes.length > MAX_IMAGE_BYTES || bytes.toString('base64') !== base64) return null;

  if (bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return { bytes, format: 'png' };
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return { bytes, format: 'jpeg' };
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') {
    return { bytes, format: 'webp' };
  }
  return null;
}

function parseImage(image) {
  if (typeof image !== 'string') return null;
  const prefix = IMAGE_PREFIX.exec(image);
  if (!prefix) return null;
  const decoded = decodeImage(image.slice(prefix[0].length));
  return decoded && prefix[1] === `image/${decoded.format}` ? decoded : null;
}

export function validateImage(image) {
  return parseImage(image) !== null;
}

function buildRequest({ provider, apiKey, kind, model, prompt, text, image, source, explicitBase64 }) {
  const headers = { Accept: 'application/json', 'Content-Type': 'application/json' };
  const instruction = text ? `${prompt}\n\nCurrent draft:\n${text}` : prompt;
  const message = { role: 'user', content: instruction };

  if (provider === 'anthropic') {
    headers['x-api-key'] = apiKey;
    headers['anthropic-version'] = '2023-06-01';
    return {
      path: '/messages',
      headers,
      body: JSON.stringify({
        model,
        max_tokens: 2048,
        system: COPY_INSTRUCTIONS,
        messages: [{ role: 'user', content: [{ type: 'text', text: instruction }] }],
      }),
    };
  }

  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  if (kind === 'text') {
    return {
      path: '/chat/completions',
      headers,
      body: JSON.stringify({ model, messages: [{ role: 'system', content: COPY_INSTRUCTIONS }, message] }),
    };
  }

  if (provider === 'openrouter') {
    if (source) {
      message.content = [{ type: 'text', text: instruction }, { type: 'image_url', image_url: { url: image } }];
    }
    return {
      path: '/chat/completions',
      headers,
      body: JSON.stringify({ model, messages: [message], modalities: ['image', 'text'] }),
    };
  }

  const responseFormat = explicitBase64 === true && GATEWAY_PROVIDERS.has(provider) ? 'b64_json' : undefined;
  if (source) {
    delete headers['Content-Type']; // Fetch adds the multipart boundary.
    const body = new FormData();
    body.set('model', model);
    body.set('prompt', instruction);
    if (responseFormat) body.set('response_format', responseFormat);
    const field = provider === 'bifrost' ? 'image[]' : 'image';
    body.set(field, new Blob([source.bytes], { type: `image/${source.format}` }), `source.${source.format}`);
    return { path: '/images/edits', headers, body };
  }
  return {
    path: '/images/generations',
    headers,
    body: JSON.stringify({ model, prompt: instruction, n: 1, response_format: responseFormat }),
  };
}

function statusError(status) {
  if (status >= 300 && status < 400) return 'The inference provider redirected the request. Check the configured endpoint.';
  if (status === 401 || status === 403) return 'The inference provider denied access. Check the API key and model permissions.';
  if (status === 402) return 'The inference provider requires credits or billing for this model.';
  if (status === 429) return 'The inference provider rate limit was reached. Try again later.';
  if (status === 400 || status === 404 || status === 422) {
    return `The inference provider rejected the request (HTTP ${status}). Check the model and its capabilities.`;
  }
  if (Number.isInteger(status)) return `The inference provider request failed (HTTP ${status}).`;
  return 'The inference provider returned an invalid response.';
}

async function readResponse(response, limit, signal) {
  const body = response.body;
  if (!response.ok) {
    void body?.cancel().catch(() => {});
    throw new InferenceError(statusError(response.status));
  }

  if (!body) throw new InferenceError('The inference provider returned an empty response.');
  if (Number(response.headers.get('content-length')) > limit) {
    void body.cancel().catch(() => {});
    throw new InferenceError('The inference provider response exceeds the size limit.');
  }

  const reader = body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  const chunks = [];
  let length = 0;
  try {
    signal.throwIfAborted();
    while (true) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      length += value.byteLength;
      if (length > limit) {
        throw new InferenceError('The inference provider response exceeds the size limit.');
      }
      if (value.byteLength) chunks.push(value);
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }

  try {
    return JSON.parse(Buffer.concat(chunks, length).toString('utf8'));
  } catch {
    throw new InferenceError('The inference provider returned invalid JSON.');
  }
}

function getResult(result, provider, kind) {
  const choice = result?.choices?.[0];
  if (result?.error || choice?.error || choice?.finish_reason === 'error') {
    throw new InferenceError('The inference provider reported a generation error. Check the model and its availability.');
  }

  if (kind === 'text') {
    const blocks = result?.content;
    const text = provider === 'anthropic'
      ? (Array.isArray(blocks) ? blocks.filter(block => block?.type === 'text' && typeof block.text === 'string')
        .map(block => block.text).join('\n') : '')
      : choice?.message?.content;
    if (typeof text === 'string' && text.trim()) return { text: text.trim() };
    throw new InferenceError('The inference provider returned no text. Check that the selected model supports text generation.');
  }

  if (provider === 'openrouter') {
    const image = choice?.message?.images?.[0]?.image_url?.url;
    if (validateImage(image)) return { image };
  } else {
    const base64 = result?.data?.[0]?.b64_json;
    const decoded = decodeImage(base64);
    if (decoded) return { image: `data:image/${decoded.format};base64,${base64}` };
  }
  throw new InferenceError('The inference provider did not return an inline PNG, JPEG, or WebP image within the 6 MiB limit.');
}

export async function runInference({
  provider, baseUrl, apiKey, kind, model, prompt, text, image, explicitBase64, fetchImpl = fetch,
}) {
  // The profile service supplies the operator-approved base URL for gateways.
  const url = BUILTIN_URLS.get(provider) ?? (GATEWAY_PROVIDERS.has(provider) ? baseUrl : null);
  if (!url) throw new InferenceError('The inference endpoint is not configured.');
  if (kind !== 'text' && kind !== 'image') throw new InferenceError('Unsupported generation kind.');
  if (kind === 'image' && provider === 'anthropic') {
    throw new InferenceError('Anthropic supports text generation only. Select an image-capable provider.');
  }
  const source = image == null ? null : parseImage(image);
  if (image != null && !source) {
    throw new InferenceError('Use a PNG, JPEG, or WebP data URL within the 6 MiB limit.');
  }

  const signal = AbortSignal.timeout(kind === 'image' ? 120_000 : 30_000);
  try {
    const { path, headers, body } = buildRequest({ provider, apiKey, kind, model, prompt, text, image, source, explicitBase64 });
    const response = await fetchImpl(url + path, { method: 'POST', headers, body, redirect: 'manual', signal });
    const limit = kind === 'image' ? MAX_IMAGE_RESPONSE_BYTES : MAX_TEXT_RESPONSE_BYTES;
    return getResult(await readResponse(response, limit, signal), provider, kind);
  } catch (error) {
    if (signal.aborted || error?.name === 'TimeoutError') {
      throw new InferenceError('The inference provider request timed out. Try again or select another model.');
    }
    if (error instanceof InferenceError) throw error;
    throw new InferenceError('Could not complete the request to the inference provider. Check the endpoint and try again.');
  }
}
