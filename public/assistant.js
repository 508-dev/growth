const providers = {
  openai: { label: 'OpenAI', text: 'gpt-5.4-mini', image: 'gpt-image-2' },
  openrouter: { label: 'OpenRouter', text: 'openai/gpt-5.4-mini', image: 'google/gemini-2.5-flash-image' },
  anthropic: { label: 'Anthropic (Claude)', text: 'claude-sonnet-4-6' },
  litellm: { label: 'LiteLLM', gateway: true },
  bifrost: { label: 'Bifrost', gateway: true },
  compatible: { label: 'OpenAI-compatible', gateway: true },
};
const operations = {
  'generate-text': 'Generate copy',
  'edit-text': 'Edit current copy',
  'generate-image': 'Generate image',
  'edit-image': 'Edit an image',
};
const fileTypes = { png: 'png', jpeg: 'jpg', webp: 'webp' };
const maxImageBytes = 6 * 1024 * 1024;

function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text) element.textContent = text;
  if (className) element.className = className;
  return element;
}

function button(id, label, action, primary = false) {
  const element = node('button', label, primary ? 'inference-primary' : '');
  if (id) element.id = id;
  element.type = 'button';
  element.addEventListener('click', action);
  return element;
}

function field(parent, id, label, tag = 'input') {
  const group = node('div', null, 'inference-field');
  const caption = node('label', label);
  const control = node(tag);
  // Assistant fields can sit inside the draft form but belong to local UI state.
  control.setAttribute('form', '');
  control.id = id;
  caption.htmlFor = id;
  group.append(caption, control);
  parent.append(group);
  return control;
}

function option(select, value, label) {
  const item = node('option', label);
  item.value = value;
  select.append(item);
}

function status(parent, id) {
  const element = node('p', null, 'inference-status');
  element.id = id;
  element.setAttribute('role', 'status');
  parent.append(element);
  return (message = '', error = false) => {
    element.classList.toggle('inference-error', error);
    element.textContent = message;
  };
}

function isActive(element) {
  const dialog = element.closest('dialog');
  return element.isConnected && (!dialog || dialog.open);
}

function imageExtension(value) {
  if (typeof value !== 'string' || value.length > maxImageBytes * 4 / 3 + 32) return null;
  const match = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (!match || match[0] !== value) return null;
  const [, format, encoded] = match;
  const padding = encoded.endsWith('==') ? 2 : Number(encoded.endsWith('='));
  if (encoded.length % 4 !== 0 || encoded.length * 3 / 4 - padding > maxImageBytes) return null;
  const header = atob(encoded.slice(0, 16));
  const valid = {
    png: header.startsWith('\x89PNG\r\n\x1a\n'),
    jpeg: header.startsWith('\xff\xd8\xff'),
    webp: header.startsWith('RIFF') && header.slice(8, 12) === 'WEBP',
  };
  return valid[format] ? fileTypes[format] : null;
}

async function readImage(file) {
  if (!file || !file.size || file.size > maxImageBytes ||
    !['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) {
    throw new Error('Choose a PNG, JPEG, or WebP file up to 6 MiB.');
  }
  const value = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('The image file could not be read.'));
    reader.readAsDataURL(file);
  });
  if (!imageExtension(value)) throw new Error('The file contents must match its image format.');
  return value;
}

export function mountAssistant({ form, input, destination, idea, info, api, onGuardChange }) {
  if (!info) return;
  const profiles = info.profiles || [];
  const panel = node('details', null, 'inference-box inference-composer');
  panel.id = 'assistant-panel';
  panel.append(node('summary', 'Writing & image assistant'));
  form.append(panel);
  const body = node('div', null, 'inference-stack');
  panel.append(body);
  if (!profiles.length) {
    body.append(node('p', 'Add an inference profile in Settings to use the assistant.', 'subtle'));
    return;
  }

  const row = node('div', null, 'inference-grid');
  body.append(row);
  const operation = field(row, 'assistant-operation', 'Task', 'select');
  for (const [value, label] of Object.entries(operations)) {
    const modelField = value.endsWith('image') ? 'imageModel' : 'textModel';
    if (profiles.some((profile) => profile[modelField])) option(operation, value, label);
  }
  if (input.value.trim() && profiles.some(({ textModel }) => textModel)) operation.value = 'edit-text';
  const profile = field(row, 'assistant-profile', 'Profile', 'select');
  const prompt = field(body, 'assistant-prompt', 'Prompt', 'textarea');
  prompt.maxLength = 4000;
  prompt.rows = 3;
  const shortcuts = node('div', null, 'inference-actions inference-shortcuts');
  const imageInputs = node('div', null, 'inference-stack');
  const source = field(imageInputs, 'assistant-image-source', 'Image to edit', 'select');
  option(source, 'file', 'Choose a local file');
  option(source, 'last', 'Last generated image');
  const lastOption = source.options[1];
  const file = field(imageInputs, 'assistant-file', 'PNG, JPEG, or WebP (up to 6 MiB)');
  file.type = 'file';
  file.accept = 'image/png,image/jpeg,image/webp';
  const disclosure = node('p', null, 'inference-disclosure');
  disclosure.id = 'assistant-disclosure';

  const preview = node('section', null, 'inference-result inference-stack');
  preview.setAttribute('aria-label', 'Copy preview');
  preview.hidden = true;
  const copyPreview = node('div', null, 'inference-copy');
  copyPreview.id = 'assistant-copy-preview';
  const apply = button('assistant-apply', 'Apply to draft', applyCopy);
  const media = node('section', null, 'inference-result inference-stack');
  media.setAttribute('aria-label', 'Image preview');
  media.hidden = true;
  const dimensions = node('span', null, 'subtle');
  dimensions.id = 'assistant-image-dimensions';
  const mediaHeading = node('div', null, 'inference-image-heading');
  mediaHeading.append(node('h4', 'Image preview'), dimensions);
  const frame = node('div', null, 'inference-image-frame');
  const download = node('a', 'Download image');
  download.id = 'assistant-download';
  media.append(mediaHeading, download,
    node('p', 'Download this image before saving or closing the draft. The preview is temporary.', 'inference-disclosure'),
    frame, node('p', 'To use this image in a post, host the downloaded file manually and paste its public URL where the channel supports images.', 'subtle'));
  preview.append(node('h4', 'Copy preview'), copyPreview, apply);
  const run = button('assistant-run', operations[operation.value], generate, true);
  run.setAttribute('aria-describedby', disclosure.id);
  body.append(shortcuts, imageInputs, disclosure, run);
  const report = status(body, 'assistant-status');
  body.append(preview, media);

  let pending = false;
  let mounted = false;
  let lastImage;
  let downloadUrl;
  let downloadStarted = false;
  let copyResult;
  let seededPrompt;
  let observedChannel;
  let copyVersion = 0;
  const drawer = panel.closest('dialog');
  const downloadObserver = new MutationObserver(() => {
    if (!panel.isConnected) clearDownload();
  });

  function clearDownload() {
    if (downloadUrl) URL.revokeObjectURL(downloadUrl);
    downloadUrl = lastImage = undefined;
    download.removeAttribute('href');
    frame.replaceChildren();
    media.hidden = true;
    lastOption.disabled = true;
    if (source.value === 'last') source.value = 'file';
    downloadObserver.disconnect();
    drawer?.removeEventListener('close', clearDownload);
    if (mounted) onGuardChange?.();
  }

  function isDirty() {
    const instruction = prompt.value.trim();
    return pending || Boolean(copyResult || (lastImage && !downloadStarted) ||
      (instruction && instruction !== seededPrompt?.trim()));
  }

  function channel() {
    const current = destination();
    return current?.id ?? current?.name;
  }

  function seed() {
    const name = destination()?.name;
    const target = name ? ' for ' + name : '';
    if (operation.value === 'edit-text') return 'Polish this draft' + target + '. Preserve the meaning and keep it concise.';
    if (operation.value === 'edit-image') return 'Improve the composition' + target + '. Preserve the main subject.';
    const task = operation.value === 'generate-image' ? 'Create a social image' : 'Write a social post';
    return (task + target + (idea?.title ? ' about “' + idea.title + '”' : '') + '.').slice(0, prompt.maxLength);
  }

  function updateSeed() {
    const next = seed();
    if (prompt.value === seededPrompt || seededPrompt === undefined) prompt.value = next;
    seededPrompt = next;
  }

  function selectedProfile() {
    return profiles.find(({ id }) => id === profile.value);
  }

  function sync() {
    const imageTask = operation.value.endsWith('image');
    const editingImage = operation.value === 'edit-image';
    imageInputs.hidden = !editingImage;
    file.parentElement.hidden = source.value !== 'file';
    lastOption.disabled = !lastImage;
    const selected = selectedProfile();
    if (selected) {
      const preset = providers[selected.provider];
      const provider = preset?.label || selected.provider;
      const endpoint = preset?.gateway && selected.baseUrl
        ? provider + ' at ' + new URL(selected.baseUrl).host : provider;
      const model = imageTask ? selected.imageModel : selected.textModel;
      const content = operation.value === 'edit-text' ? 'your prompt and current draft copy'
        : editingImage ? 'your prompt and selected image' : 'your prompt';
      disclosure.textContent = 'Sends ' + content + ' to ' + endpoint + ' (' + model + '). Your provider may charge for this request.';
    }
    run.textContent = pending ? 'Working…' : operations[operation.value];
    run.disabled = pending || !selected || !prompt.value.trim();
    for (const control of [operation, profile, prompt, source, file, ...shortcuts.children]) {
      control.disabled = pending;
    }
    apply.disabled = pending || !copyResult || copyResult.version !== copyVersion ||
      copyResult.original !== input.value || copyResult.channel !== channel();
    if (mounted) onGuardChange?.();
  }

  function setTask() {
    const previous = profile.value;
    const imageTask = operation.value.endsWith('image');
    profile.replaceChildren();
    for (const entry of profiles) {
      if (imageTask ? entry.imageModel : entry.textModel) option(profile, entry.id, entry.name);
    }
    if ([...profile.options].some(({ value }) => value === previous)) profile.value = previous;
    shortcuts.replaceChildren();
    const suggestions = imageTask
      ? [['Square composition', 'Use a square composition.'], ['Avoid lettering', 'Leave the image free of text and logos.']]
      : [['Make it concise', 'Use concise language.'], ['Conversational tone', 'Use a conversational tone.'], ['Add a call to action', 'End with a clear call to action.']];
    for (const [label, instruction] of suggestions) {
      shortcuts.append(button(null, label, () => {
        if (prompt.value.includes(instruction)) return;
        const next = [prompt.value.trimEnd(), instruction].filter(Boolean).join('\n');
        if (next.length > prompt.maxLength) return report('Shorten the prompt before adding a shortcut.', true);
        prompt.value = next;
        report();
        sync();
      }));
    }
    updateSeed();
    report();
    sync();
  }

  function applyCopy() {
    sync();
    if (apply.disabled || !isActive(panel)) return;
    input.value = copyResult.text;
    copyResult = undefined;
    preview.hidden = true;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.focus();
    report('Copy applied. Save the draft when ready.');
  }

  async function generate() {
    if (!isActive(panel) || pending) return;
    const selected = selectedProfile();
    const instruction = prompt.value.trim();
    if (!selected || !instruction || instruction.length > 4000) return report('Enter a prompt up to 4,000 characters.', true);
    const task = operation.value;
    const original = input.value;
    const snapshot = { channel: channel(), version: copyVersion, original };
    const payload = { id: selected.id, kind: task.endsWith('image') ? 'image' : 'text', prompt: instruction };
    if (task === 'edit-text') {
      if (!original.trim() || original.length > 8000) return report('Enter current draft copy up to 8,000 characters to edit.', true);
      payload.text = original;
    }
    pending = true;
    if (payload.kind === 'text') {
      preview.hidden = true;
      copyResult = undefined;
    }
    panel.setAttribute('aria-busy', 'true');
    report('Waiting for the provider…');
    sync();
    try {
      if (task === 'edit-image') {
        payload.image = source.value === 'last' ? lastImage : await readImage(file.files[0]);
        if (!payload.image) throw new Error('Choose an image to edit.');
      }
      if (!isActive(panel)) return;
      const result = await api('/inference/generate', payload);
      if (!isActive(panel)) return;
      const stale = snapshot.channel !== channel() || (payload.kind === 'text' &&
        (snapshot.version !== copyVersion || original !== input.value));
      if (stale) return report('The draft or channel changed. Run the assistant again for the updated draft.', true);
      const imageResult = payload.kind === 'image';
      if (imageResult) {
        const extension = imageExtension(result.image);
        if (!extension) throw new Error('The provider returned an invalid image.');
        const picture = node('img');
        picture.id = 'assistant-image-preview';
        picture.alt = 'Generated image preview';
        picture.src = result.image;
        try {
          await picture.decode();
        } catch {
          throw new Error('The generated image could not be displayed.');
        }
        if (!isActive(panel)) return;
        if (snapshot.channel !== channel()) return report('The channel changed. Run the assistant again for the updated draft.', true);
        const comma = result.image.indexOf(',');
        const bytes = atob(result.image.slice(comma + 1));
        const buffer = new Uint8Array(bytes.length);
        for (let index = 0; index < bytes.length; index++) buffer[index] = bytes.charCodeAt(index);
        const type = result.image.slice(5, comma - ';base64'.length);
        const nextUrl = URL.createObjectURL(new Blob([buffer], { type }));
        if (downloadUrl) URL.revokeObjectURL(downloadUrl);
        downloadUrl = nextUrl;
        dimensions.textContent = picture.naturalWidth + ' × ' + picture.naturalHeight + ' px';
        frame.replaceChildren(picture);
        lastImage = result.image;
        downloadStarted = false;
        download.href = downloadUrl;
        download.download = 'postbox-image.' + extension;
        downloadObserver.observe(document, { childList: true, subtree: true });
        drawer?.addEventListener('close', clearDownload);
      } else {
        if (typeof result.text !== 'string' || !result.text.trim() || result.text.length > 8000) {
          throw new Error('The provider did not return draft copy within the 8,000-character limit.');
        }
        copyResult = { ...snapshot, text: result.text };
        copyPreview.textContent = result.text;
      }
      const resultPanel = imageResult ? media : preview;
      resultPanel.hidden = false;
      report(imageResult ? 'Image ready to download.' : 'Copy ready to review.');
      if (panel.open) resultPanel.scrollIntoView({ block: 'start' });
    } catch (error) {
      if (isActive(panel)) report(error.message || 'The assistant request failed.', true);
    } finally {
      pending = false;
      panel.removeAttribute('aria-busy');
      sync();
    }
  }

  function checkDraft() {
    if (observedChannel !== channel()) {
      observedChannel = channel();
      copyVersion++;
      updateSeed();
    }
    if (copyResult && copyResult.version !== copyVersion) {
      report('The draft or channel changed. Run the assistant again to apply fresh copy.', true);
    }
    sync();
  }

  observedChannel = channel();
  input.addEventListener('input', () => {
    copyVersion++;
    checkDraft();
  });
  form.addEventListener('change', checkDraft);
  form.addEventListener('submit', (event) => {
    if (!pending && (!lastImage || downloadStarted ||
      window.confirm('The generated image has not been downloaded. Save the draft and lose the image preview?'))) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    panel.open = true;
    if (pending) {
      report('Wait for the assistant to finish before saving the draft.');
      run.scrollIntoView({ block: 'center' });
    } else {
      download.focus({ preventScroll: true });
      media.scrollIntoView({ block: 'start' });
    }
  }, { capture: true });
  download.addEventListener('click', () => {
    if (!downloadUrl) return;
    downloadStarted = true;
    onGuardChange?.();
  });
  panel.addEventListener('toggle', checkDraft);
  operation.addEventListener('change', setTask);
  profile.addEventListener('change', sync);
  prompt.addEventListener('input', sync);
  source.addEventListener('change', sync);
  setTask();
  mounted = true;
  return { isDirty, isPending: () => pending };
}

export function mountSettings({ context, info, api, onChange, onGuardChange }) {
  if (!info) return;
  const section = node('section', null, 'inference-box inference-settings inference-stack');
  section.id = 'inference-settings';
  section.setAttribute('aria-labelledby', 'inference-settings-title');
  const heading = node('h3', 'Inference profiles');
  heading.id = 'inference-settings-title';
  section.append(heading, node('p', 'Choose which providers and models the writing and image assistant can use.', 'subtle'));
  const profiles = node('div', null, 'inference-stack');
  const editor = node('div', null, 'inference-editor inference-stack');
  const confirmation = node('div', null, 'inference-editor inference-stack');
  editor.hidden = confirmation.hidden = true;
  const add = button('inference-add', 'Add profile', () => editProfile());
  section.append(profiles, add, editor, confirmation);
  const report = status(section, 'inference-status');
  context.append(section);

  const gateways = info.gateways || [];
  let pending = false;
  let mounted = false;
  let initialFields;
  let editing;
  let removing;

  const editorTitle = node('h4');
  editor.append(editorTitle);
  const grid = node('div', null, 'inference-grid');
  editor.append(grid);
  const name = field(grid, 'inference-name', 'Profile name');
  name.maxLength = 80;
  const provider = field(grid, 'inference-provider', 'Provider preset', 'select');
  for (const [id, preset] of Object.entries(providers)) option(provider, id, preset.label);
  const gateway = field(editor, 'inference-gateway', 'Trusted gateway', 'select');
  const gatewayNote = node('p', 'Ask your operator to configure POSTBOX_INFERENCE_GATEWAYS to use this preset.', 'subtle');
  editor.append(gatewayNote);
  const models = node('div', null, 'inference-stack');
  editor.append(models);
  const textModel = field(models, 'inference-text-model', 'Text model');
  const imageModel = field(models, 'inference-image-model', 'Image model');
  for (const input of [textModel, imageModel]) {
    input.maxLength = 160;
    input.spellcheck = false;
    input.setAttribute('aria-describedby', 'inference-model-help');
  }
  const modelHelp = node('p', null, 'subtle');
  modelHelp.id = 'inference-model-help';
  editor.append(modelHelp);
  const inline = field(editor, 'inference-inline', 'Request base64 output explicitly');
  inline.type = 'checkbox';
  inline.parentElement.classList.add('inference-checkbox');
  const inlineHelp = node('p', 'Enable if your gateway returns URLs. Leave off for GPT Image.', 'subtle');
  inlineHelp.id = 'inference-inline-help';
  inline.setAttribute('aria-describedby', inlineHelp.id);
  editor.append(inlineHelp);
  const key = field(editor, 'inference-key', 'API key');
  key.type = 'password';
  key.autocomplete = 'new-password';
  key.spellcheck = false;
  key.setAttribute('aria-describedby', 'inference-key-help');
  const keyHelp = node('p', null, 'subtle');
  keyHelp.id = 'inference-key-help';
  const editorActions = node('div', null, 'inference-actions');
  const save = button('inference-save', 'Save profile', saveProfile, true);
  const cancel = button('inference-cancel', 'Cancel', reset);
  editorActions.append(save, cancel);
  editor.append(keyHelp);
  const clearKey = field(editor, 'inference-clear-key', 'Clear stored API key');
  clearKey.type = 'checkbox';
  clearKey.parentElement.classList.add('inference-checkbox');
  editor.append(editorActions);
  const confirmationText = node('p');
  const confirmationActions = node('div', null, 'inference-actions');
  const remove = button('inference-confirm-remove', 'Remove profile', () => {
    if (removing) change('/inference/remove', { id: removing.id });
  }, true);
  const cancelRemove = button('inference-cancel-remove', 'Cancel', reset);
  confirmationActions.append(remove, cancelRemove);
  confirmation.append(confirmationText, confirmationActions);

  const entries = info.profiles || [];
  if (!entries.length) profiles.append(node('p', 'No inference profiles configured.', 'subtle'));
  for (const entry of entries) {
    const card = node('article', null, 'inference-profile');
    const detail = node('div', null, 'inference-profile-detail');
    const preset = providers[entry.provider];
    detail.append(node('strong', entry.name), node('p', [preset?.label || entry.provider,
      preset?.gateway && entry.baseUrl].filter(Boolean).join(' · '), 'subtle'));
    const configured = [entry.textModel && 'Text · ' + entry.textModel, entry.imageModel && 'Image · ' + entry.imageModel];
    detail.append(node('p', configured.filter(Boolean).join(' / '), 'subtle'));
    const actions = node('div', null, 'inference-actions');
    const edit = button(null, 'Edit', () => editProfile(entry));
    edit.dataset.inferenceEdit = entry.id;
    edit.setAttribute('aria-label', 'Edit ' + entry.name);
    const drop = button(null, 'Remove', () => {
      removing = entry;
      confirmation.hidden = false;
      confirmationText.textContent = 'Remove “' + entry.name + '” from the assistant?';
      report();
      sync();
      cancelRemove.focus();
    });
    drop.dataset.inferenceRemove = entry.id;
    drop.setAttribute('aria-label', 'Remove ' + entry.name);
    actions.append(edit, drop);
    card.append(detail, actions);
    profiles.append(card);
  }

  function reset() {
    const previous = editing || removing;
    const action = editing ? 'inferenceEdit' : 'inferenceRemove';
    editor.hidden = confirmation.hidden = true;
    key.value = '';
    editing = removing = undefined;
    report();
    sync();
    const trigger = [...profiles.querySelectorAll('button')].find((item) => item.dataset[action] === previous?.id);
    (trigger || add).focus();
  }

  function sync() {
    const preset = providers[provider.value];
    gateway.parentElement.hidden = !preset.gateway;
    gatewayNote.hidden = !preset.gateway || gateways.length > 0 || Boolean(editing);
    imageModel.parentElement.hidden = provider.value === 'anthropic';
    modelHelp.textContent = provider.value === 'anthropic'
      ? 'Anthropic profiles support text. Enter a text model ID.'
      : 'Use model IDs from your provider. Leave a model blank to disable that capability.';
    keyHelp.textContent = editing ? 'Leave blank to keep the stored key.' : preset.gateway
      ? 'Optional, depending on how your gateway is configured.' : 'Required by this provider.';
    inlineHelp.hidden = inline.parentElement.hidden = !preset.gateway || !imageModel.value.trim();
    clearKey.parentElement.hidden = !preset.gateway || !editing;
    key.disabled = pending || clearKey.checked;
    name.disabled = textModel.disabled = imageModel.disabled = inline.disabled = clearKey.disabled = pending;
    provider.disabled = gateway.disabled = pending || Boolean(editing);
    save.disabled = pending || (preset.gateway && !gateway.value);
    remove.disabled = cancel.disabled = cancelRemove.disabled = pending;
    const busy = pending || !editor.hidden || !confirmation.hidden;
    add.disabled = busy;
    for (const control of profiles.querySelectorAll('button')) control.disabled = busy;
    if (mounted) onGuardChange?.();
  }

  function setPreset({ defaults = false } = {}) {
    const preset = providers[provider.value];
    gateway.replaceChildren();
    if (editing && preset.gateway) option(gateway, editing.baseUrl, editing.baseUrl);
    else if (preset.gateway) {
      option(gateway, '', 'Select a trusted URL');
      for (const url of gateways) option(gateway, url, url);
      if (gateways.length === 1) gateway.value = gateways[0];
    }
    textModel.placeholder = preset.text || 'Provider text model ID';
    imageModel.placeholder = preset.image || 'Provider image model ID';
    if (defaults) {
      textModel.value = preset.text || '';
      imageModel.value = preset.image || '';
    }
  }

  function editProfile(entry) {
    editing = entry;
    editor.hidden = false;
    editorTitle.textContent = entry ? 'Edit profile' : 'New profile';
    provider.value = entry?.provider || 'openai';
    name.value = entry?.name || '';
    textModel.value = entry?.textModel || '';
    imageModel.value = entry?.imageModel || '';
    key.value = '';
    clearKey.checked = false;
    inline.checked = entry?.explicitBase64 === true;
    setPreset({ defaults: !entry });
    initialFields = JSON.stringify(profileFields());
    report();
    sync();
    name.focus();
  }

  function profileFields() {
    const payload = {
      name: name.value.trim(),
      provider: provider.value,
      textModel: textModel.value.trim(),
      imageModel: provider.value === 'anthropic' ? '' : imageModel.value.trim(),
    };
    if (providers[provider.value].gateway) {
      payload.baseUrl = gateway.value;
      payload.explicitBase64 = Boolean(payload.imageModel && inline.checked);
    }
    return payload;
  }

  function isDirty() {
    return pending || (!editor.hidden &&
      (Boolean(key.value.trim() || clearKey.checked) || JSON.stringify(profileFields()) !== initialFields));
  }

  function saveProfile() {
    const preset = providers[provider.value];
    const payload = profileFields();
    if (!payload.name) {
      name.focus();
      return report('Enter a profile name.', true);
    }
    if (!payload.textModel && !payload.imageModel) {
      textModel.focus();
      return report('Enter at least one model ID.', true);
    }
    if (editing) payload.id = editing.id;
    if (editing && preset.gateway && clearKey.checked) payload.apiKey = '';
    else if (key.value.trim()) payload.apiKey = key.value.trim();
    if (!editing && !preset.gateway && !payload.apiKey) {
      key.focus();
      return report('Enter an API key for this provider.', true);
    }
    change('/inference/save', payload);
  }

  async function change(path, payload) {
    if (pending || !isActive(section)) return;
    pending = true;
    sync();
    report(path.endsWith('/save') ? 'Saving profile…' : 'Removing profile…');
    let next;
    try {
      next = await api(path, payload);
      key.value = '';
      editor.hidden = confirmation.hidden = true;
    } catch (error) {
      if (isActive(section)) report(error.message || 'The profile could not be updated.', true);
    } finally {
      pending = false;
      sync();
    }
    if (next && isActive(section)) onChange(next);
  }

  provider.addEventListener('change', () => {
    key.value = '';
    inline.checked = false;
    setPreset({ defaults: true });
    sync();
  });
  gateway.addEventListener('change', () => {
    key.value = '';
    sync();
  });
  editor.addEventListener('input', (event) => {
    if (event.target instanceof HTMLInputElement) sync();
  });
  editor.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.isComposing && event.target instanceof HTMLInputElement) {
      event.preventDefault();
      if (!save.disabled) save.click();
    }
  });
  sync();
  mounted = true;
  return { isDirty, isPending: () => pending };
}
