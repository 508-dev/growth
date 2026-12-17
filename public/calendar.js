let currentView;
let weekOffset = 0;
let queueFilter = '';
const gapDates = new Map();

export function resetPlanner() {
  currentView = undefined;
  weekOffset = 0;
  queueFilter = '';
  gapDates.clear();
}

export function rememberGap(ideaId, date) {
  gapDates.set(ideaId, date);
}

function selectView(view) {
  if (currentView === view) return;
  currentView = view;
  weekOffset = 0;
  queueFilter = '';
}

function occupiesCalendar(draft) {
  return draft.scheduledDate && (['handed_off', 'buffer_draft', 'published'].includes(draft.status) ||
    (!draft.expired && ['scheduled', 'sending', 'uncertain', 'publishing', 'publish_uncertain'].includes(draft.status)));
}

export function renderAgenda(ctx) {
  const { state, view, brands, drafts, get, node, button, brandTone, brandIdentity, localDate,
    displayTime, dateLabel, offsetDate, badge, draftTitle, destinationLabel, destinationFor, statuses,
    openDraft, openNewIdea, render } = ctx;
  const viewChanged = currentView !== view;
  selectView(view);
  const agenda = get('agenda');
  const range = get('week-range');
  range.setAttribute('aria-live', 'polite');
  agenda.replaceChildren();
  let navigation = get('week-navigation');
  if (!navigation) {
    navigation = node('div', null, 'week-navigation');
    navigation.id = 'week-navigation';
    navigation.setAttribute('role', 'group');
    navigation.setAttribute('aria-label', 'Calendar week');
    agenda.before(navigation);
  }
  navigation.hidden = !brands.length;
  navigation.replaceChildren(...[
    ['prev', 'Previous week', () => weekOffset--],
    ['today', 'Today', () => { weekOffset = 0; }],
    ['next', 'Next week', () => weekOffset++],
  ].map(([id, label, move]) => {
    const control = button(label, () => {
      move();
      render();
      agenda.scrollLeft = 0;
    });
    control.id = control.dataset.focusKey = 'week-' + id;
    control.setAttribute('aria-controls', 'agenda');
    return control;
  }));
  // The app restores scroll during rendering. Reset after that when the brand view changes.
  if (viewChanged) queueMicrotask(() => { agenda.scrollLeft = 0; });

  const weeks = brands.map((brand) => {
    const today = localDate(state.now, brand.timezone);
    const start = offsetDate(today, weekOffset * 7);
    return { brand, today, start, end: offsetDate(start, 6) };
  });
  const slotsByDay = new Map();
  for (const draft of drafts.filter(occupiesCalendar).sort((a, b) => a.scheduledAt.localeCompare(b.scheduledAt))) {
    const key = draft.brandId + ':' + draft.scheduledDate;
    if (!slotsByDay.has(key)) slotsByDay.set(key, []);
    slotsByDay.get(key).push(draft);
  }
  const candidateDates = weeks.flatMap(({ start }) => Array.from({ length: 7 }, (_, index) => offsetDate(start, index)));
  const dates = [...new Set(candidateDates)].sort();
  agenda.classList.toggle('split-week', dates.length > 7);
  agenda.style.setProperty('--agenda-days', String(dates.length || 7));
  range.textContent = dates.length
    ? dateLabel(dates[0], { month: 'long', day: 'numeric', ...(dates[0].slice(0, 4) !== dates.at(-1).slice(0, 4) ? { year: 'numeric' } : {}) }) +
      ' – ' + dateLabel(dates.at(-1), { month: 'long', day: 'numeric', year: 'numeric' })
    : 'No brands assigned';
  for (const date of dates) {
    const day = node('section', null, 'day');
    if (weeks.some(({ today }) => today === date)) day.classList.add('today');
    const heading = node('h3', null, 'day-heading');
    heading.dataset.focusKey = 'day:' + date;
    heading.tabIndex = -1;
    heading.append(node('span', date.slice(-2), 'day-number'), node('span', dateLabel(date, { weekday: 'short', month: 'short' }), 'day-label'));
    day.append(heading);
    for (const { brand, today } of weeks.filter(({ start, end }) => date >= start && date <= end)) {
      const slots = slotsByDay.get(brand.id + ':' + date) || [];
      for (const draft of slots) {
        const slot = button('', () => openDraft(draft.id), 'slot tone-' + brandTone(brand));
        slot.dataset.focusKey = 'slot:' + draft.id;
        slot.append(brandIdentity(brand), node('span', draftTitle(draft), 'slot-title'),
          node('span', draftDestination(draft, destinationFor, destinationLabel, true), 'slot-meta subtle'),
          node('span', displayTime(draft.scheduledAt, brand.timezone, false), 'slot-meta subtle'),
          draft.due ? badge('Due', 'attention') : badge(statuses[draft.status], draft.status));
        day.append(slot);
      }
      if (!slots.length && date >= today) {
        const gap = button('', () => openNewIdea(brand.id, date), 'gap tone-' + brandTone(brand));
        gap.dataset.focusKey = 'gap:' + date + ':' + brand.id;
        gap.setAttribute('aria-label', 'New idea for ' + brand.name + ', gap on ' +
          dateLabel(date, { weekday: 'long', month: 'long', day: 'numeric' }));
        gap.append(brandIdentity(brand), node('span', '+ Add idea', 'gap-action'));
        day.append(gap);
      }
    }
    agenda.append(day);
  }
}

function draftDestination(draft, destinationFor, destinationLabel, compact = false) {
  const destination = destinationFor(draft);
  return destination ? destinationLabel(destination, compact) : draft.channel;
}

const needsReconciliation = (draft) => ['uncertain', 'publish_uncertain'].includes(draft.status);

export function renderQueue(ctx) {
  const { view, brands, drafts, get, node, button, brandIdentity, badge, draftTitle,
    destinationLabel, destinationFor, draftAttention, statuses, openDraft, render } = ctx;
  selectView(view);
  const reminders = get('reminders');
  const queue = get('queue');
  const groups = [
    ['reconcile', drafts.filter(needsReconciliation), 'to reconcile', 'due-reminder'],
    ['due', drafts.filter((draft) => draft.due && !draft.expired), 'due for handoff', 'due-reminder'],
    ['review', drafts.filter((draft) => draft.status === 'review' && !draft.expired), 'in review', 'review-reminder'],
  ].filter(([, items]) => items.length);
  const activeGroup = groups.find(([key]) => key === queueFilter);
  if (!activeGroup) queueFilter = '';
  reminders.replaceChildren();
  reminders.hidden = !groups.length;
  for (const [key, items, label, className] of groups) {
    const toggle = button(items.length + ' ' + label, () => {
      queueFilter = queueFilter === key ? '' : key;
      render();
      if (queueFilter) queue.querySelector('.card')?.focus();
    }, className);
    toggle.dataset.focusKey = 'reminder:' + key;
    toggle.setAttribute('aria-pressed', String(queueFilter === key));
    toggle.setAttribute('aria-controls', 'queue');
    reminders.append(toggle);
  }
  if (activeGroup) {
    const clear = button('Clear filter', () => {
      const previous = queueFilter;
      queueFilter = '';
      render();
      Array.from(reminders.children).find((item) => item.dataset.focusKey === 'reminder:' + previous)?.focus();
    }, 'queue-filter-clear');
    clear.id = 'clear-queue-filter';
    reminders.append(clear);
  }

  const priority = (draft) => {
    if (needsReconciliation(draft)) return 0;
    if (draftAttention(draft) === 'Expired') return 4;
    if (draft.due) return 1;
    return draft.status === 'review' ? 2 : 3;
  };
  const visibleDrafts = activeGroup ? activeGroup[1] : drafts;
  get('draft-count').textContent = activeGroup
    ? visibleDrafts.length + ' of ' + drafts.length
    : drafts.length + ' total';
  const brandsById = new Map(brands.map((brand) => [brand.id, brand]));
  queue.replaceChildren(...[...visibleDrafts].sort((a, b) => priority(a) - priority(b) || b.updatedAt.localeCompare(a.updatedAt)).map((draft) => {
    const card = button('', () => openDraft(draft.id), 'card');
    const meta = node('span', null, 'meta');
    meta.append(badge(statuses[draft.status], draft.status));
    const attention = draftAttention(draft);
    if (attention) meta.append(badge(attention, 'attention'));
    card.dataset.focusKey = 'draft:' + draft.id;
    card.dataset.draftId = draft.id;
    const copy = node('span', null, 'card-copy');
    copy.append(node('span', draftTitle(draft), 'card-title'),
      node('span', draftDestination(draft, destinationFor, destinationLabel), 'queue-destination'),
      brandIdentity(brandsById.get(draft.brandId)));
    const preview = draft.text?.trim().replace(/\s+/gu, ' ');
    if (preview) {
      const characters = Array.from(preview);
      const snippet = characters.length > 160 ? characters.slice(0, 159).join('').trimEnd() + '…' : preview;
      copy.append(node('span', snippet, 'queue-snippet subtle'));
    }
    card.append(copy, meta);
    return card;
  }));
  if (!visibleDrafts.length) queue.append(node('p', 'No drafts in this view.', 'empty'));
}

const minuteMs = 60_000;
const hourMs = 60 * minuteMs;

function wallFormatter(timezone) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone, calendar: 'iso8601', numberingSystem: 'latn', hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
}

function wallTime(formatter, instant) {
  const { year, month, day, hour, minute, second } = Object.fromEntries(
    formatter.formatToParts(instant).map(({ type, value }) => [type, value]),
  );
  return year.padStart(4, '0') + '-' + month + '-' + day + 'T' + hour + ':' + minute + ':' + second;
}

function offsetLabel(offsetMs) {
  const seconds = Math.abs(offsetMs) / 1000;
  const parts = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60];
  if (seconds % 60) parts.push(seconds % 60);
  return 'UTC' + (offsetMs < 0 ? '−' : '+') + parts.map((part) => String(part).padStart(2, '0')).join(':');
}

export function scheduleCandidates(value, timezone) {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/u.test(value)) return [];
  const wall = Date.parse(value + 'Z');
  if (!Number.isFinite(wall) || new Date(wall).toISOString().slice(0, 16) !== value || value.startsWith('0000')) return [];
  const formatter = wallFormatter(timezone);
  const offsets = new Set();
  // Sample the offsets on both sides of the requested wall time, then keep only exact round trips.
  // The window covers the full range of IANA offsets, including large date-line changes.
  for (let hours = -36; hours <= 36; hours += 6) {
    const sample = wall + hours * hourMs;
    offsets.add(Date.parse(wallTime(formatter, sample) + 'Z') - sample);
  }
  return [...offsets].flatMap((offsetMs) => {
    const instant = wall - offsetMs;
    if (wallTime(formatter, instant) !== value + ':00') return [];
    return [{ scheduledAt: new Date(instant).toISOString(), offset: offsetLabel(offsetMs) }];
  }).sort((a, b) => a.scheduledAt.localeCompare(b.scheduledAt));
}

export function scheduleFields({ form, draft, brand, state, field, node, drawerError, displayTime }) {
  const { timezone } = brand;
  const input = field(form, 'scheduled-at', 'Date and time (' + timezone + ')', node('input'));
  input.type = 'datetime-local';
  input.required = true;
  const expiresAt = state.ideas.find((idea) => idea.id === draft.ideaId)?.expiresAt;
  if (expiresAt) {
    form.append(node('p', 'Schedule before the idea expires on ' + displayTime(expiresAt, timezone) + '.', 'subtle'));
  }
  const gapDate = gapDates.get(draft.ideaId);
  if (draft.scheduledAt) {
    input.value = wallTime(wallFormatter(timezone), Date.parse(draft.scheduledAt)).slice(0, 16);
  } else if (gapDate) {
    input.value = gapDate + 'T09:00';
    const firstFutureMinute = (Math.floor(Date.parse(state.now) / minuteMs) + 1) * minuteMs;
    const nextLocalMinute = wallTime(wallFormatter(timezone), firstFutureMinute).slice(0, 16);
    if (nextLocalMinute.startsWith(gapDate + 'T') && nextLocalMinute > input.value) input.value = nextLocalMinute;
  }
  const occurrenceField = node('div', null, 'schedule-occurrence');
  const occurrence = field(occurrenceField, 'scheduled-at-occurrence', 'Which occurrence?', node('select'));
  const preview = node('p', '', 'schedule-preview subtle');
  preview.id = 'scheduled-at-preview';
  preview.setAttribute('aria-live', 'polite');
  input.setAttribute('aria-describedby', preview.id);
  occurrence.setAttribute('aria-describedby', preview.id);
  form.append(occurrenceField, preview);

  let candidates = [];
  const selected = () => candidates.length === 1 ? candidates[0] : candidates.find(({ scheduledAt }) => scheduledAt === occurrence.value);
  const localError = () => {
    if (!input.value) return 'Choose a date and time.';
    if (!candidates.length) return 'This local time does not exist in ' + timezone + '. Choose another time.';
    if (!selected()) return 'This local time occurs twice. Choose an occurrence.';
    return '';
  };

  function updatePreview() {
    const candidate = selected();
    preview.textContent = candidate
      ? candidate.scheduledAt.replace('T', ' ').replace(/:00\.000Z$/u, ' UTC').replace(/\.000Z$/u, ' UTC') + ' · ' + candidate.offset
      : input.value ? localError() : '';
  }

  function updateCandidates(initial = false) {
    candidates = scheduleCandidates(input.value, timezone);
    const ambiguous = candidates.length > 1;
    occurrenceField.hidden = !ambiguous;
    occurrence.disabled = !ambiguous;
    const placeholder = node('option', 'Choose an occurrence');
    placeholder.value = '';
    occurrence.replaceChildren(placeholder, ...candidates.map(({ scheduledAt, offset }, index) => {
      const label = candidates.length === 2 ? ['Earlier', 'Later'][index] : 'Occurrence ' + (index + 1);
      const option = node('option', label + ' (' + offset + ')');
      option.value = scheduledAt;
      return option;
    }));
    // A reschedule starts on the existing instant. Entering an ambiguous time requires a fresh choice.
    const existing = initial && candidates.find(({ scheduledAt }) => Date.parse(scheduledAt) === Date.parse(draft.scheduledAt));
    occurrence.value = existing ? existing.scheduledAt : '';
    updatePreview();
  }

  input.addEventListener('input', () => { drawerError(''); updateCandidates(); });
  occurrence.addEventListener('change', () => { drawerError(''); updatePreview(); });
  updateCandidates(true);
  return () => {
    const error = localError();
    if (error) {
      drawerError(error);
      return null;
    }
    const { scheduledAt } = selected();
    if (Date.parse(scheduledAt) <= Date.parse(state.now)) {
      drawerError('Choose a future time.');
      return null;
    }
    if (expiresAt && Date.parse(scheduledAt) >= Date.parse(expiresAt)) {
      drawerError('Choose a time before the idea expires.');
      return null;
    }
    return { scheduledAt };
  };
}
