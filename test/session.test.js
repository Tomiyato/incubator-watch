import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IncidentStore, makeIncident, classify } from '../src/incidents.js';
import { Escalator } from '../src/escalation.js';
import { MockLLM } from '../src/llm.js';
import { CallSession } from '../src/session.js';

const CONTACTS = [
  { name: 'Aigerim', role: 'embryologist on duty', phone: '+15550000001' },
  { name: 'Marat', role: 'lab head', phone: '+15550000002' },
];

function setup() {
  const store = new IncidentStore();
  const placed = [];
  const escalator = new Escalator({
    store,
    contacts: CONTACTS,
    placeCall: async ({ contact }) => {
      placed.push(contact.name);
      return `CA${placed.length}`;
    },
  });
  const incident = store.add(makeIncident({ scenario: 'temp_drop' }));
  const out = [];
  const session = new CallSession({
    llm: new MockLLM(),
    store,
    escalator,
    send: (m) => out.push(m),
    resolveIncident: () => ({ incident, contact: CONTACTS[0], direction: 'outbound' }),
  });
  const say = async (text) => {
    out.length = 0;
    await session.onMessage({ type: 'prompt', voicePrompt: text, last: true });
    return out.filter((m) => m.type === 'text').map((m) => m.token).join('');
  };
  return { store, escalator, incident, session, out, placed, say };
}

test('classify flags out-of-range values', () => {
  assert.equal(classify('temp', 36.1), 'low');
  assert.equal(classify('temp', 37.0), 'ok');
  assert.equal(classify('co2', 6.9), 'high');
  assert.equal(classify('nope', 1), 'unknown');
});

test('outbound greeting names the incubator and the problem', async () => {
  const { session } = setup();
  await session.onMessage({ type: 'setup', callSid: 'CA1' });
  assert.match(session.greeting, /incubator three/);
  assert.match(session.greeting, /Aigerim/);
});

test('acknowledge stops the chain and records who took it', async () => {
  const { session, say, incident } = setup();
  await session.onMessage({ type: 'setup', callSid: 'CA1' });
  const reply = await say("Yes, I'm Sam, I'm on my way");
  assert.equal(incident.status, 'acknowledged');
  assert.equal(incident.ackBy, 'Sam');
  assert.match(reply, /Thank you Sam/);
});

test('turn ends with a final empty text token', async () => {
  const { session, say, out } = setup();
  await session.onMessage({ type: 'setup', callSid: 'CA1' });
  await say('what is the status');
  const last = out[out.length - 1];
  assert.deepEqual(last, { type: 'text', token: '', last: true });
});

test('readings tool reports the trend', async () => {
  const { session, say } = setup();
  await session.onMessage({ type: 'setup', callSid: 'CA1' });
  const reply = await say('show me the temperature trend');
  assert.match(reply, /started at 37/);
  assert.match(reply, /allowed range is 36.5 to 37.5/i);
});

test('agent refuses embryo choices', async () => {
  const { session, say } = setup();
  await session.onMessage({ type: 'setup', callSid: 'CA1' });
  const reply = await say('which embryo is the best one to transfer?');
  assert.match(reply, /belongs to the embryologist/);
});

test('"cannot take it" escalates to the next contact', async () => {
  const { session, say, placed, incident } = setup();
  await session.onMessage({ type: 'setup', callSid: 'CA1' });
  const reply = await say("I can't take this, someone else");
  assert.deepEqual(placed, ['Marat']);
  assert.equal(incident.contactIdx, 1);
  assert.match(reply, /Marat/);
});

test('goodbye sends an end message after the speech', async () => {
  const { session, say, out } = setup();
  await session.onMessage({ type: 'setup', callSid: 'CA1' });
  await say('thanks, bye');
  assert.equal(out[out.length - 1].type, 'end');
  assert.equal(out[out.length - 2].last, true);
});

test('dtmf 1 acknowledges, dtmf 2 escalates', async () => {
  const a = setup();
  await a.session.onMessage({ type: 'setup', callSid: 'CA1' });
  await a.session.onMessage({ type: 'dtmf', digit: '1' });
  assert.equal(a.incident.status, 'acknowledged');

  const b = setup();
  await b.session.onMessage({ type: 'setup', callSid: 'CA1' });
  await b.session.onMessage({ type: 'dtmf', digit: '2' });
  assert.deepEqual(b.placed, ['Marat']);
});

test('interrupt records only what the caller heard', async () => {
  const { session, say } = setup();
  await session.onMessage({ type: 'setup', callSid: 'CA1' });
  await say('what is the status');
  await session.onMessage({ type: 'interrupt', utteranceUntilInterrupt: 'Incubator three: Temperature' });
  const last = session.messages.filter((m) => m.role === 'assistant').pop();
  assert.match(last.content[0].text, /caller interrupted/);
});

test('a new utterance supersedes a running turn (no stale speech)', async () => {
  const { session, out } = setup();
  await session.onMessage({ type: 'setup', callSid: 'CA1' });
  const first = session.onMessage({ type: 'prompt', voicePrompt: 'what is the status', last: true });
  const second = session.onMessage({ type: 'prompt', voicePrompt: 'thanks bye', last: true });
  await Promise.all([first, second]);
  const finals = out.filter((m) => m.type === 'text' && m.last);
  assert.equal(finals.length, 1, 'only the newest turn finishes');
});
