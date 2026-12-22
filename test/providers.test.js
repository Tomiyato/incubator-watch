// The real provider clients (ClaudeLLM, DeepgramSpeech) against local stand-in servers: no keys, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { WebSocketServer } from 'ws';
import { ClaudeLLM } from '../src/llm.js';
import { DeepgramSpeech } from '../src/media/deepgram.js';
import { CallSession } from '../src/session.js';
import { IncidentStore, makeIncident } from '../src/incidents.js';

test('ClaudeLLM leaves room for thinking, and only text is spoken', async (t) => {
  let body;
  const events = [
    { type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', model: 'x', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Hello.' } },
    { type: 'content_block_stop', index: 1 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } },
    { type: 'message_stop' },
  ];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    body = JSON.parse(Buffer.concat(chunks).toString());
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.closeAllConnections());
  t.after(() => server.close());

  const llm = new ClaudeLLM({ anthropicApiKey: 'test', model: 'claude-sonnet-5-6', baseURL: `http://127.0.0.1:${server.address().port}` });
  const spoken = [];
  const out = await llm.stream({ system: 's', messages: [{ role: 'user', content: 'hi' }], tools: [], onText: (x) => spoken.push(x) });

  assert.ok(body.max_tokens >= 1000, 'a tight limit can be used up by thinking');
  assert.equal(body.output_config.effort, 'low');
  assert.deepEqual(spoken, ['Hello.']);
  assert.equal(out.content[0].signature, 'sig', 'thinking blocks go back to the API unchanged');
});

for (const [name, reply] of [
  ['token limit hit while thinking', { content: [{ type: 'thinking', thinking: '', signature: 's' }], stop_reason: 'max_tokens' }],
  ['refusal with no content', { content: [], stop_reason: 'refusal' }],
]) {
  test(`empty model reply is never silence: ${name}`, async (t) => {
    t.mock.method(console, 'error', () => {});
    const store = new IncidentStore();
    const incident = store.add(makeIncident({}));
    const out = [];
    const session = new CallSession({
      llm: { stream: async () => reply },
      store,
      escalator: {},
      send: (m) => out.push(m),
      resolveIncident: () => ({ incident, contact: { name: 'A' }, direction: 'outbound' }),
    });
    await session.onMessage({ type: 'setup', callSid: 'CA' });
    await session.onMessage({ type: 'prompt', voicePrompt: 'status', last: true });
    assert.match(out.at(-1).token, /press 1/);
    assert.equal(session.messages.length, 0, 'history stays valid for the next turn');
  });
}

async function fakeDeepgram(t, onConnection) {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await once(wss, 'listening');
  t.after(() => {
    for (const c of wss.clients) c.terminate();
    wss.close();
  });
  let n = 0;
  wss.on('connection', (ws, req) => onConnection(ws, ++n, req));
  return new DeepgramSpeech({ apiKey: 'k', wsBase: `ws://127.0.0.1:${wss.address().port}`, maxReconnects: 2, reconnectDelayMs: 5 });
}

test('speech-to-text reconnects after a dropped connection', async (t) => {
  const speech = await fakeDeepgram(t, (ws, n) => {
    if (n === 1) return ws.close();
    ws.send(JSON.stringify({ type: 'Results', is_final: true, speech_final: true, channel: { alternatives: [{ transcript: 'still here' }] } }));
  });
  let stt;
  const text = await new Promise((resolve) => (stt = speech.openStt({ onFinal: resolve })));
  stt.close();
  assert.equal(text, 'still here');
});

test('speech-to-text reports when reconnecting does not help', async (t) => {
  let connections = 0;
  const speech = await fakeDeepgram(t, (ws, n) => {
    connections = n;
    ws.close();
  });
  await new Promise((resolve) => speech.openStt({ onFinal() {}, onDown: resolve }));
  assert.equal(connections, 3, 'first attempt plus two reconnects');
});

test('closing the call does not reconnect', async (t) => {
  let connections = 0;
  let connected;
  const ready = new Promise((r) => (connected = r));
  const speech = await fakeDeepgram(t, (ws, n) => {
    connections = n;
    connected();
  });
  const stt = speech.openStt({ onFinal() {}, onDown: () => assert.fail('must not report down') });
  await ready;
  stt.close();
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(connections, 1);
});

test('a slow reply is bridged with one short filler, a quick one is not', async () => {
  const say = async (delay) => {
    const store = new IncidentStore();
    const incident = store.add(makeIncident({}));
    const out = [];
    const llm = {
      stream: async ({ onText }) => {
        await new Promise((r) => setTimeout(r, delay));
        onText('All good.');
        return { content: [{ type: 'text', text: 'All good.' }], stop_reason: 'end_turn' };
      },
    };
    const session = new CallSession({ llm, store, escalator: {}, fillerMs: 40, send: (m) => m.token && out.push(m.token), resolveIncident: () => ({ incident, contact: { name: 'A' }, direction: 'outbound' }) });
    await session.onMessage({ type: 'setup', callSid: 'CA' });
    await session.onMessage({ type: 'prompt', voicePrompt: 'status', last: true });
    return out;
  };
  assert.deepEqual(await say(120), ['One moment. ', 'All good.']);
  assert.deepEqual(await say(0), ['All good.']);
});
