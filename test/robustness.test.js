import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IncidentStore, makeIncident } from '../src/incidents.js';
import { Escalator } from '../src/escalation.js';
import { MockLLM } from '../src/llm.js';
import { CallSession } from '../src/session.js';
import { cleanForSpeech } from '../src/speech.js';

const CONTACTS = [
  { name: 'A', role: 'duty', phone: '+15550000001' },
  { name: 'B', role: 'head', phone: '+15550000002' },
];

function rig({ rounds = 1, llm = new MockLLM(), timeoutMs = 50 } = {}) {
  const store = new IncidentStore();
  const placed = [];
  const timers = [];
  const escalator = new Escalator({
    store,
    contacts: CONTACTS,
    rounds,
    retryDelayMs: 1000,
    schedule: (fn) => (timers.push(fn), { unref() {} }),
    placeCall: async ({ contact }) => (placed.push(contact.name), `CA-${placed.length}`),
  });
  const incident = store.add(makeIncident({}));
  const out = [];
  const session = new CallSession({
    llm,
    store,
    escalator,
    timeoutMs,
    send: (m) => out.push(m),
    resolveIncident: () => ({ incident, contact: CONTACTS[0], direction: 'outbound' }),
  });
  return { store, escalator, incident, session, out, placed, timers };
}

test('cleanForSpeech strips markdown, symbols and emoji', () => {
  assert.equal(cleanForSpeech('**36.1°C** is low 🚨'), '36.1 degrees Celsius is low ');
  assert.equal(cleanForSpeech('CO2 at 6.9%'), 'CO2 at 6.9 percent');
  assert.equal(cleanForSpeech('# Heading\n> quote'), ' Heading\n quote');
});

test('spoken tokens reach the wire already cleaned', async () => {
  const llm = { stream: async ({ onText }) => (onText('It is **37°C**'), { content: [{ type: 'text', text: 'x' }], stop_reason: 'end_turn' }) };
  const { session, out } = rig({ llm });
  await session.onMessage({ type: 'setup', callSid: 'CA' });
  await session.onMessage({ type: 'prompt', voicePrompt: 'status', last: true });
  assert.equal(out.find((m) => m.token)?.token, 'It is 37 degrees Celsius');
});

test('a slow model gets a spoken fallback instead of silence', async () => {
  const llm = { stream: ({ signal }) => new Promise((_, rej) => signal.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError')))) };
  const { session, out } = rig({ llm, timeoutMs: 30 });
  await session.onMessage({ type: 'setup', callSid: 'CA' });
  await session.onMessage({ type: 'prompt', voicePrompt: 'status', last: true });
  const last = out[out.length - 1];
  assert.match(last.token, /took too long/);
  assert.equal(last.last, true);
  assert.equal(session.messages.length, 0, 'unanswered user message is dropped');
});

test('a model error gets a spoken fallback that mentions the keypad', async () => {
  const llm = { stream: async () => { throw new Error('boom'); } };
  const { session, out } = rig({ llm });
  await session.onMessage({ type: 'setup', callSid: 'CA' });
  const orig = console.error;
  console.error = () => {};
  await session.onMessage({ type: 'prompt', voicePrompt: 'status', last: true });
  console.error = orig;
  assert.match(out[out.length - 1].token, /press 1/);
});

test('transcript is logged on the incident', async () => {
  const { session, incident } = rig({ timeoutMs: 5000 });
  await session.onMessage({ type: 'setup', callSid: 'CA' });
  await session.onMessage({ type: 'prompt', voicePrompt: 'what is the status', last: true });
  const lines = incident.log.map((l) => l.text);
  assert.ok(lines.some((l) => l.startsWith('Caller: what is the status')));
  assert.ok(lines.some((l) => l.startsWith('Agent: Incubator three')));
});

test('last person in the chain asking to escalate stays the owner', async () => {
  const { escalator, incident, placed } = rig();
  await escalator.start(incident);
  await escalator.onCallStatus(incident.id, 'CA-1', 'no-answer'); // now on B
  const res = await escalator.escalateFromCall(incident, 'cannot take it');
  assert.equal(res.escalated_to, null);
  assert.equal(incident.status, 'open', 'must not be marked unreached while B is on the phone');
  assert.deepEqual(placed, ['A', 'B']);
});

test('chain is retried for the configured number of rounds', async () => {
  const { escalator, incident, placed, timers } = rig({ rounds: 2 });
  await escalator.start(incident);
  await escalator.onCallStatus(incident.id, 'CA-1', 'no-answer');
  await escalator.onCallStatus(incident.id, 'CA-2', 'no-answer');
  assert.equal(incident.status, 'open', 'still open while waiting for round 2');
  assert.equal(timers.length, 1);
  timers[0](); // retry delay elapses
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(placed, ['A', 'B', 'A']);
  await escalator.onCallStatus(incident.id, 'CA-3', 'no-answer');
  await escalator.onCallStatus(incident.id, 'CA-4', 'no-answer');
  assert.equal(incident.status, 'unreached');
  assert.equal(timers.length, 1, 'no third round');
});

test('acknowledgement cancels a pending retry round', async () => {
  const { escalator, incident, placed, timers } = rig({ rounds: 2 });
  await escalator.start(incident);
  await escalator.onCallStatus(incident.id, 'CA-1', 'no-answer');
  await escalator.onCallStatus(incident.id, 'CA-2', 'no-answer');
  escalator.acknowledge(incident, 'Sam');
  timers[0]();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(placed, ['A', 'B']);
});
