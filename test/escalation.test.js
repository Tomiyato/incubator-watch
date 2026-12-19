import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IncidentStore, makeIncident } from '../src/incidents.js';
import { Escalator } from '../src/escalation.js';

const CONTACTS = [
  { name: 'A', role: 'duty', phone: '+15550000001' },
  { name: 'B', role: 'head', phone: '+15550000002' },
  { name: 'C', role: 'director', phone: '+15550000003' },
];

function setup() {
  const store = new IncidentStore();
  const placed = [];
  const escalator = new Escalator({
    store,
    contacts: CONTACTS,
    placeCall: async ({ contact }) => {
      placed.push(contact.name);
      return `CA-${contact.name}`;
    },
  });
  const incident = store.add(makeIncident({}));
  return { store, escalator, incident, placed };
}

test('starts with the first contact', async () => {
  const { escalator, incident, placed } = setup();
  await escalator.start(incident);
  assert.deepEqual(placed, ['A']);
});

test('no-answer moves to the next contact', async () => {
  const { escalator, incident, placed } = setup();
  await escalator.start(incident);
  await escalator.onCallStatus(incident.id, 'CA-A', 'no-answer');
  assert.deepEqual(placed, ['A', 'B']);
});

test('hanging up without acknowledging also escalates', async () => {
  const { escalator, incident, placed } = setup();
  await escalator.start(incident);
  await escalator.onCallStatus(incident.id, 'CA-A', 'completed');
  assert.deepEqual(placed, ['A', 'B']);
});

test('a completed call after acknowledgement does not escalate', async () => {
  const { escalator, incident, placed } = setup();
  await escalator.start(incident);
  escalator.acknowledge(incident, 'Sam', 'on my way');
  await escalator.onCallStatus(incident.id, 'CA-A', 'completed');
  assert.deepEqual(placed, ['A']);
  assert.equal(incident.status, 'acknowledged');
});

test('status from a stale call is ignored', async () => {
  const { escalator, incident, placed } = setup();
  await escalator.start(incident);
  await escalator.onCallStatus(incident.id, 'CA-A', 'busy'); // -> B
  await escalator.onCallStatus(incident.id, 'CA-A', 'completed'); // stale, must not skip B
  assert.deepEqual(placed, ['A', 'B']);
});

test('chain exhaustion marks the incident unreached', async () => {
  const { escalator, incident } = setup();
  await escalator.start(incident);
  for (const sid of ['CA-A', 'CA-B', 'CA-C']) await escalator.onCallStatus(incident.id, sid, 'no-answer');
  assert.equal(incident.status, 'unreached');
});

test('a failing call placement falls through to the next contact', async () => {
  const store = new IncidentStore();
  const placed = [];
  const escalator = new Escalator({
    store,
    contacts: CONTACTS,
    placeCall: async ({ contact }) => {
      if (contact.name === 'A') throw new Error('twilio down');
      placed.push(contact.name);
      return 'x';
    },
  });
  const incident = store.add(makeIncident({}));
  await escalator.start(incident);
  assert.deepEqual(placed, ['B']);
});

test('per-incident contacts override the global chain', async () => {
  const { escalator, incident, placed } = setup();
  await escalator.start(incident, { contacts: [{ name: 'Guest', phone: '+15550000009' }] });
  assert.deepEqual(placed, ['Guest']);
});
