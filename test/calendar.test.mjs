import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rememberGap, resetPlanner, scheduleCandidates, scheduleFields } from '../public/calendar.js';

test('scheduling rejects nonexistent wall times and invalid calendar dates', () => {
  assert.deepEqual(scheduleCandidates('2030-03-10T02:30', 'America/New_York'), []);
  assert.deepEqual(scheduleCandidates('2030-02-30T08:00', 'America/New_York'), []);
  assert.deepEqual(scheduleCandidates('2011-12-30T12:00', 'Pacific/Apia'), []);
});

test('scheduling returns both occurrences with their UTC offsets in chronological order', () => {
  assert.deepEqual(scheduleCandidates('2030-11-03T01:30', 'America/New_York'), [
    { scheduledAt: '2030-11-03T05:30:00.000Z', offset: 'UTC−04:00' },
    { scheduledAt: '2030-11-03T06:30:00.000Z', offset: 'UTC−05:00' },
  ]);
  assert.deepEqual(scheduleCandidates('2030-04-07T01:45', 'Australia/Lord_Howe'), [
    { scheduledAt: '2030-04-06T14:45:00.000Z', offset: 'UTC+11:00' },
    { scheduledAt: '2030-04-06T15:15:00.000Z', offset: 'UTC+10:30' },
  ]);
  assert.deepEqual(scheduleCandidates('2030-06-10T00:15', 'Asia/Kathmandu'), [
    { scheduledAt: '2030-06-09T18:30:00.000Z', offset: 'UTC+05:45' },
  ]);
});

function scheduleForm({ now = '2030-11-02T12:00:00Z', expiresAt, scheduledAt } = {}) {
  const fields = new Map();
  const events = new Map();
  const node = (tag, textContent = '') => ({
    tag, textContent, value: '', attributes: new Map(), children: [],
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.children = children; },
    setAttribute(key, value) { this.attributes.set(key, value); },
    addEventListener(event, callback) { events.set(this.id + ':' + event, callback); },
  });
  const form = node('form');
  const field = (parent, id, label, element) => {
    element.id = id;
    fields.set(id, element);
    parent.append(node('label', label), element);
    return element;
  };
  let error = '';
  const payload = scheduleFields({
    form, draft: { ideaId: 'idea-1', scheduledAt }, brand: { timezone: 'America/New_York' },
    state: { now, ideas: [{ id: 'idea-1', expiresAt }] },
    node, field, drawerError: (message) => { error = message; }, displayTime: () => 'the expiry',
  });
  const input = fields.get('scheduled-at');
  const occurrence = fields.get('scheduled-at-occurrence');
  return {
    input, occurrence, payload,
    error: () => error,
    preview: () => form.children.find(({ id }) => id === 'scheduled-at-preview').textContent,
    enter(value) { input.value = value; events.get('scheduled-at:input')(); },
    choose(value) { occurrence.value = value; events.get('scheduled-at-occurrence:change')(); },
  };
}

test('a newly entered fold requires an explicit choice and previews the selected instant', () => {
  const form = scheduleForm();
  form.enter('2030-11-03T01:30');
  assert.equal(form.occurrence.disabled, false);
  assert.equal(form.payload(), null);
  assert.match(form.error(), /occurs twice/);
  form.choose('2030-11-03T06:30:00.000Z');
  assert.match(form.preview(), /2030-11-03 06:30 UTC · UTC−05:00/);
  assert.deepEqual(form.payload(), { scheduledAt: '2030-11-03T06:30:00.000Z' });

  form.enter('2030-03-10T02:30');
  assert.equal(form.occurrence.disabled, true);
  assert.match(form.preview(), /does not exist/);
  assert.equal(form.payload(), null);
  form.enter('2030-11-03T01:30');
  assert.equal(form.occurrence.value, '');
});

test('rescheduling preserves a fold occurrence and validates bounds by instant', () => {
  const scheduledAt = '2030-11-03T06:30:00.000Z';
  const form = scheduleForm({ now: '2030-11-03T05:45:00Z', expiresAt: '2030-11-03T07:00:00Z', scheduledAt });
  assert.equal(form.input.value, '2030-11-03T01:30');
  assert.equal(form.occurrence.value, scheduledAt);
  assert.deepEqual(form.payload(), { scheduledAt });
  form.choose('2030-11-03T05:30:00.000Z');
  assert.equal(form.payload(), null);
  assert.match(form.error(), /future/);
  form.enter('2030-11-03T02:00');
  assert.equal(form.payload(), null);
  assert.match(form.error(), /expires/);
});

test('a remembered gap prefills the idea’s date and clears with the planner session', () => {
  resetPlanner();
  rememberGap('idea-1', '2030-11-04');
  assert.equal(scheduleForm().input.value, '2030-11-04T09:00');
  resetPlanner();
  assert.equal(scheduleForm().input.value, '');
});
