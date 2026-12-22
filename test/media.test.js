import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { SentenceChunker } from '../src/media/sentences.js';
import { MediaCall } from '../src/media/adapter.js';
import { IncidentStore, makeIncident } from '../src/incidents.js';
import { Escalator } from '../src/escalation.js';
import { MockLLM } from '../src/llm.js';
import { CallSession } from '../src/session.js';

test('SentenceChunker splits on sentence ends but not inside decimals', () => {
  const c = new SentenceChunker();
  assert.deepEqual(c.push('Temperature is 36.1 degrees. '), ['Temperature is 36.1 degrees.']);
  assert.deepEqual(c.push('Allowed range is'), []);
  assert.deepEqual(c.push(' 36.5 to 37.5. Anything else? '), ['Allowed range is 36.5 to 37.5.', 'Anything else?']);
  assert.deepEqual(c.push('Trailing'), []);
  assert.deepEqual(c.flush(), ['Trailing']);
});

test('SentenceChunker cuts a very long run without a full stop', () => {
  const c = new SentenceChunker({ maxLen: 100 });
  const out = c.push('word, '.repeat(30));
  assert.ok(out.length >= 1);
  assert.ok(out.every((s) => s.length <= 120));
});

// ---- adapter -------------------------------------------------------------

class FakeWs extends EventEmitter {
  constructor() {
    super();
    this.sent = [];
    this.closed = false;
  }
  send(s) {
    this.sent.push(JSON.parse(s));
  }
  close() {
    this.closed = true;
    this.emit('close');
  }
  recv(obj) {
    this.emit('message', Buffer.from(JSON.stringify(obj)));
  }
  of(event) {
    return this.sent.filter((m) => m.event === event);
  }
}

function rig() {
  const store = new IncidentStore();
  const contacts = [{ name: 'Aigerim', role: 'duty', phone: '+15550000001' }];
  const escalator = new Escalator({ store, contacts, placeCall: async () => 'CA1' });
  const incident = store.add(makeIncident({}));
  const ws = new FakeWs();
  const stt = { fed: [], closed: false };
  let handlers;
  const spoken = [];
  const speech = {
    synth: async (text) => (spoken.push(text), Buffer.alloc(320, 0x7f)), // 40 ms of fake audio
    openStt: (h) => {
      handlers = h;
      return { send: (b) => stt.fed.push(b), close: () => (stt.closed = true) };
    },
  };
  const call = new MediaCall({
    ws,
    speech,
    makeSession: (send) =>
      new CallSession({
        llm: new MockLLM(),
        store,
        escalator,
        send,
        timeoutMs: 5000,
        resolveIncident: () => ({ incident, contact: contacts[0], direction: 'outbound' }),
      }),
  });
  const start = () => ws.recv({ event: 'start', start: { streamSid: 'MZ1', callSid: 'CA1', customParameters: {} } });
  const settle = () => new Promise((r) => setTimeout(r, 40));
  const playAll = () => ws.of('mark').forEach((m) => ws.recv({ event: 'mark', mark: { name: m.mark.name } }));
  return { ws, stt, spoken, incident, call, start, settle, playAll, handlers: () => handlers };
}

test('greeting is spoken as audio followed by a mark', async () => {
  const r = rig();
  r.start();
  await r.settle();
  assert.ok(r.spoken[0].startsWith('Hello Aigerim'));
  assert.ok(r.ws.of('media').length >= 1);
  assert.ok(r.ws.of('mark').length >= 1);
  assert.equal(r.ws.of('media')[0].streamSid, 'MZ1');
});

test('caller audio is forwarded to the speech-to-text stream', async () => {
  const r = rig();
  r.start();
  r.ws.recv({ event: 'media', media: { payload: Buffer.from('abc').toString('base64') } });
  assert.equal(r.stt.fed[0].toString(), 'abc');
});

test('a final transcript produces a spoken reply, sentence by sentence', async () => {
  const r = rig();
  r.start();
  await r.settle();
  r.playAll();
  r.handlers().onFinal("Yes, I'm Dana, taking it");
  await r.settle();
  assert.ok(r.spoken.some((t) => /Thank you Dana/.test(t)), JSON.stringify(r.spoken));
  assert.equal(r.incident.ackBy, 'Dana');
});

test('caller speaking over the agent clears audio and reports only what was heard', async () => {
  const r = rig();
  r.start();
  await r.settle();
  const greetingMark = r.ws.of('mark')[0].mark.name;
  r.ws.recv({ event: 'mark', mark: { name: greetingMark } }); // greeting fully played
  r.handlers().onFinal('what is the status');
  for (let i = 0; i < 50 && r.spoken.length < 2; i++) await r.settle(); // reply synthesised and sent, not yet played
  const before = r.ws.of('clear').length;
  r.handlers().onSpeechStarted(); // caller cuts in while the reply is still playing
  assert.equal(r.ws.of('clear').length, before + 1);
  const last = r.call.session.messages.filter((m) => m.role === 'assistant').pop();
  assert.match(JSON.stringify(last.content), /caller interrupted/);
  // marks echoed by Twilio after the clear must not count as heard
  r.playAll();
  assert.equal(r.call.heard.includes('Incubator three: Temperature'), false);
});

test('speech start while the agent is silent does nothing', async () => {
  const r = rig();
  r.start();
  await r.settle();
  r.playAll();
  const before = r.ws.of('clear').length;
  r.handlers().onSpeechStarted();
  assert.equal(r.ws.of('clear').length, before);
});

test('keypad digit is passed to the session', async () => {
  const r = rig();
  r.start();
  await r.settle();
  r.ws.recv({ event: 'dtmf', dtmf: { digit: '1' } });
  await r.settle();
  assert.equal(r.incident.status, 'acknowledged');
});

test('end_call closes the stream after the goodbye has played', async () => {
  const r = rig();
  r.start();
  await r.settle();
  r.playAll();
  r.handlers().onFinal('thanks, bye');
  await new Promise((res) => setTimeout(res, 150));
  assert.equal(r.ws.closed, false, 'must wait for the goodbye to finish playing');
  r.playAll();
  await new Promise((res) => setTimeout(res, 400));
  assert.equal(r.ws.closed, true);
  assert.equal(r.stt.closed, true);
});

test('stop event shuts down speech-to-text', async () => {
  const r = rig();
  r.start();
  r.ws.recv({ event: 'stop' });
  assert.equal(r.stt.closed, true);
});

test('losing speech-to-text is announced, and the keypad still works', async () => {
  const r = rig();
  r.start();
  await r.settle();
  r.handlers().onDown();
  await r.settle();
  assert.match(r.spoken.at(-1), /cannot hear you.*Press 1/);
  r.ws.recv({ event: 'dtmf', dtmf: { digit: '1' } });
  await r.settle();
  assert.equal(r.incident.status, 'acknowledged');
});
