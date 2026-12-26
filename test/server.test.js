import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import twilio from 'twilio';
import { holdEndUntilSpoken } from '../src/relay.js';
import { createApp } from '../src/server.js';
import { loadConfig } from '../src/config.js';
import { MockLLM } from '../src/llm.js';

let app, base, wsBase;
const placed = [];

before(async () => {
  const config = loadConfig({
    PUBLIC_URL: 'https://example.test',
    LLM_MODE: 'mock',
    VALIDATE_TWILIO: 'false',
    INCIDENT_API_KEY: 'k',
    DEMO_PASSCODE: 'pc',
    ESCALATION_CONTACTS: JSON.stringify([
      { name: 'Aigerim', role: 'embryologist on duty', phone: '+15550000001' },
      { name: 'Marat', role: 'lab head', phone: '+15550000002' },
    ]),
  });
  app = createApp(config, {
    llm: new MockLLM(),
    placeCall: async ({ contact }) => {
      placed.push(contact.phone);
      return `CA${placed.length}`;
    },
  });
  await new Promise((r) => app.server.listen(0, r));
  const port = app.server.address().port;
  base = `http://127.0.0.1:${port}`;
  wsBase = `ws://127.0.0.1:${port}/ws`;
});
after(() => app.server.close());

const post = (path, body, headers = {}) =>
  fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

test('health and dashboard are served', async () => {
  assert.equal((await fetch(base + '/health')).status, 200);
  assert.match(await (await fetch(base + '/')).text(), /Incubator Watch/);
});

test('POST /api/incidents requires the api key', async () => {
  assert.equal((await post('/api/incidents', {})).status, 401);
  const ok = await post('/api/incidents', { scenario: 'co2_high' }, { 'x-api-key': 'k' });
  assert.equal(ok.status, 201);
  assert.equal(placed.at(-1), '+15550000001');
});

test('unknown scenario is rejected', async () => {
  assert.equal((await post('/api/incidents', { scenario: 'nope' }, { 'x-api-key': 'k' })).status, 400);
});

test('demo call checks passcode and phone format', async () => {
  assert.equal((await post('/api/demo/call', { to: '+14155550123', passcode: 'bad' })).status, 401);
  assert.equal((await post('/api/demo/call', { to: '4155550123', passcode: 'pc' })).status, 400);
  const ok = await post('/api/demo/call', { to: '+14155550123', passcode: 'pc' });
  assert.equal(ok.status, 201);
  assert.equal(placed.at(-1), '+14155550123');
});

test('demo call is rate limited per IP', async () => {
  const codes = [];
  for (let i = 0; i < 5; i++) codes.push((await post('/api/demo/call', { to: '+14155550123', passcode: 'pc' })).status);
  assert.ok(codes.includes(429), `expected a 429 in ${codes}`);
});

test('outbound TwiML uses ConversationRelay by default', async () => {
  const created = await (await post('/api/incidents', {}, { 'x-api-key': 'k' })).json();
  const res = await fetch(`${base}/twiml/outbound?incidentId=${created.id}&idx=0`, { method: 'POST', body: '' });
  const xml = await res.text();
  assert.match(xml, /<Connect><ConversationRelay url="wss:\/\/example\.test\/ws"/);
  assert.match(xml, /reportInputDuringAgentSpeech="any"/);
  assert.match(xml, new RegExp(`name="incidentId" value="${created.id}"`));
});

test('inbound call with no open incident raises a simulated one', async () => {
  const none = createApp(loadConfig({ PUBLIC_URL: 'https://example.test', LLM_MODE: 'mock', VALIDATE_TWILIO: 'false' }), { llm: new MockLLM() });
  await new Promise((r) => none.server.listen(0, r));
  const res = await fetch(`http://127.0.0.1:${none.server.address().port}/twiml/inbound`, { method: 'POST', body: '' });
  assert.match(await res.text(), /name="direction" value="inbound"/);
  assert.equal(none.store.list().length, 1);
  none.server.close();
});

test('TRANSPORT=mediastream returns a Media Stream instead', async () => {
  const cr = createApp(loadConfig({ PUBLIC_URL: 'https://example.test', LLM_MODE: 'mock', VALIDATE_TWILIO: 'false', TRANSPORT: 'mediastream' }), { llm: new MockLLM() });
  await new Promise((r) => cr.server.listen(0, r));
  const res = await fetch(`http://127.0.0.1:${cr.server.address().port}/twiml/inbound`, { method: 'POST', body: '' });
  const xml = await res.text();
  cr.server.close();
  assert.match(xml, /<Connect><Stream url="wss:\/\/example\.test\/media"/);
  assert.match(xml, /<Hangup\/>/);
});

test('Twilio webhooks reject bad signatures when validation is on', async () => {
  const strict = createApp(loadConfig({ PUBLIC_URL: 'https://example.test', LLM_MODE: 'mock', TWILIO_AUTH_TOKEN: 't' }), { llm: new MockLLM() });
  await new Promise((r) => strict.server.listen(0, r));
  const res = await fetch(`http://127.0.0.1:${strict.server.address().port}/twiml/inbound`, { method: 'POST', body: '' });
  assert.equal(res.status, 403);
  strict.server.close();
});

test('status callback escalates after no-answer', async () => {
  const before = placed.length;
  const inc = await (await post('/api/incidents', {}, { 'x-api-key': 'k' })).json();
  const sid = `CA${placed.length}`;
  const form = new URLSearchParams({ CallSid: sid, CallStatus: 'no-answer' });
  const res = await fetch(`${base}/twilio/status?incidentId=${inc.id}`, { method: 'POST', body: form });
  assert.equal(res.status, 204);
  assert.equal(placed.length, before + 2);
  assert.equal(placed.at(-1), '+15550000002');
});

test('WebSocket: full ConversationRelay exchange', async () => {
  const inc = await (await post('/api/incidents', {}, { 'x-api-key': 'k' })).json();
  const ws = new WebSocket(wsBase);
  const got = [];
  ws.on('message', (d) => got.push(JSON.parse(d.toString())));
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ type: 'setup', callSid: 'CAws', customParameters: { incidentId: inc.id, idx: '0', direction: 'outbound' } }));
  ws.send(JSON.stringify({ type: 'prompt', voicePrompt: "Yes, I'm Dana, taking it", lang: 'en-US', last: true }));
  await new Promise((r) => setTimeout(r, 300));
  ws.close();
  const spoken = got.filter((m) => m.type === 'text').map((m) => m.token).join('');
  assert.match(spoken, /Thank you Dana/);
  assert.equal(app.store.get(inc.id).ackBy, 'Dana');
});

test('WebSocket needs a valid Twilio signature when validation is on', async () => {
  const strict = createApp(loadConfig({ PUBLIC_URL: 'https://example.test', LLM_MODE: 'mock', TWILIO_AUTH_TOKEN: 't' }), { llm: new MockLLM() });
  await new Promise((r) => strict.server.listen(0, r));
  const url = `ws://127.0.0.1:${strict.server.address().port}/ws`;
  const opens = (headers) =>
    new Promise((resolve) => {
      const ws = new WebSocket(url, { headers });
      ws.on('open', () => (ws.close(), resolve(true)));
      ws.on('error', () => resolve(false));
    });
  const console_ = console.error;
  console.error = () => {};
  assert.equal(await opens({}), false);
  console.error = console_;
  assert.equal(await opens({ 'x-twilio-signature': twilio.getExpectedTwilioSignature('t', 'wss://example.test/ws', {}) }), true);
  strict.server.close();
});

test('end of session waits until the goodbye has been spoken', async () => {
  const sent = [];
  const relay = holdEndUntilSpoken((m) => sent.push(m.type), { settleMs: 5 });
  relay.send({ type: 'text', token: 'Goodbye.', last: false });
  relay.send({ type: 'text', token: '', last: true });
  relay.send({ type: 'end' });
  assert.deepEqual(sent, ['text', 'text']);
  relay.received({ type: 'info', name: 'agentSpeaking', value: 'off' });
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(sent, ['text', 'text', 'end']);
});

test('end of session still happens if Twilio sends no speaking event', async () => {
  const sent = [];
  const relay = holdEndUntilSpoken((m) => sent.push(m.type), { msPerChar: 1, marginMs: 5 });
  relay.send({ type: 'end' });
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(sent, ['end']);
});

test('on Render the public address and the caller IP come from the platform', async () => {
  const config = loadConfig({ RENDER: 'true', RENDER_EXTERNAL_URL: 'https://x.onrender.com', LLM_MODE: 'mock', DEMO_PASSCODE: 'pc' });
  assert.equal(config.publicUrl, 'https://x.onrender.com');
  const hosted = createApp(config, { llm: new MockLLM(), placeCall: async () => 'CA' });
  await new Promise((r) => hosted.server.listen(0, r));
  const call = (ip) =>
    fetch(`http://127.0.0.1:${hosted.server.address().port}/api/demo/call`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
      body: JSON.stringify({ to: '+14155550123', passcode: 'pc' }),
    });
  for (let i = 0; i < 3; i++) assert.equal((await call('203.0.113.1')).status, 201);
  assert.equal((await call('203.0.113.1')).status, 429);
  assert.equal((await call('203.0.113.2')).status, 201);
  hosted.server.close();
});
