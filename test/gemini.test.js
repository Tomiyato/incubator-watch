// GeminiLLM against a local stand-in server: no key, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { GeminiLLM } from '../src/gemini.js';
import { createLLM } from '../src/llm.js';
import { loadConfig } from '../src/config.js';
import { TOOL_DEFS } from '../src/tools.js';

/** `replies`: one {status, events | error | hang} per request, in order. */
async function rig(t, replies, options = {}) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    requests.push({ url: req.url, key: req.headers['x-goog-api-key'], body: JSON.parse(Buffer.concat(chunks).toString()) });
    const { status = 200, events, error, hang } = replies[requests.length - 1];
    if (hang) return;
    res.writeHead(status, { 'content-type': error ? 'application/json' : 'text/event-stream' });
    res.end(error ? JSON.stringify({ error: { message: error } }) : events.map((e) => `data: ${JSON.stringify(e)}\r\n\r\n`).join(''));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const llm = new GeminiLLM({ apiKey: 'k', model: 'gemini-test', baseURL: `http://127.0.0.1:${server.address().port}`, ...options });
  const spoken = [];
  const ask = (messages = [{ role: 'user', content: 'hi' }], signal) => llm.stream({ system: 'sys', messages, signal, tools: TOOL_DEFS, onText: (x) => spoken.push(x) });
  return { requests, spoken, ask };
}
const chunk = (parts, finishReason) => ({ candidates: [{ content: { role: 'model', parts }, finishReason }] });

test('Gemini: streams text, hides thoughts, sends the key as a header only', async (t) => {
  const r = await rig(t, [{ events: [chunk([{ text: 'secret', thought: true }]), chunk([{ text: 'Hello ' }]), chunk([{ text: 'Sam.' }]), chunk([{ text: '', thoughtSignature: 'S' }], 'STOP')] }]);
  const out = await r.ask();
  assert.deepEqual(r.spoken, ['Hello ', 'Sam.']);
  assert.equal(out.stop_reason, 'end_turn');
  assert.equal(out.content[0].text, 'Hello Sam.');
  assert.equal(out.content[1].signature, 'S', 'a signature on an empty part is kept');
  const [q] = r.requests;
  assert.equal(q.key, 'k');
  assert.doesNotMatch(q.url, /key=/);
  assert.equal(q.body.systemInstruction.parts[0].text, 'sys');
  assert.equal(q.body.generationConfig.thinkingConfig, undefined);
  assert.equal(q.body.tools[0].functionDeclarations.length, TOOL_DEFS.length);
});

test('Gemini: parallel tool calls go back with signatures, ids and names', async (t) => {
  const calls = [
    { functionCall: { id: 'a', name: 'get_incident', args: {} }, thoughtSignature: 'SIG' },
    { functionCall: { name: 'log_note', args: { text: 'x' } } },
  ];
  const r = await rig(t, [{ events: [chunk(calls, 'STOP')] }, { events: [chunk([{ text: 'Done.' }], 'STOP')] }]);
  const first = await r.ask();
  assert.equal(first.stop_reason, 'tool_use');
  await r.ask([
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: first.content },
    { role: 'user', content: first.content.map((b) => ({ type: 'tool_result', tool_use_id: b.id, content: '{"ok":true}' })) },
  ]);
  const [, model, results] = r.requests[1].body.contents;
  assert.deepEqual(model, { role: 'model', parts: calls });
  assert.deepEqual(results, {
    role: 'user',
    parts: [
      { functionResponse: { id: 'a', name: 'get_incident', response: { ok: true } } },
      { functionResponse: { name: 'log_note', response: { ok: true } } },
    ],
  });
});

test('Gemini: a call cut off by the token limit is not run', async (t) => {
  const r = await rig(t, [{ events: [chunk([{ functionCall: { name: 'escalate', args: {} } }], 'MAX_TOKENS')] }]);
  assert.equal((await r.ask()).stop_reason, 'max_tokens');
});

test('Gemini: a blocked prompt returns no content', async (t) => {
  const r = await rig(t, [{ events: [{ promptFeedback: { blockReason: 'SAFETY' } }] }]);
  assert.deepEqual(await r.ask(), { content: [], stop_reason: 'safety' });
});

const modelOf = (q) => q.url.match(/models\/([^:]+)/)[1];
const hi = { events: [chunk([{ text: 'Hi.' }], 'STOP')] };

test('Gemini: an overloaded or used-up model hands over to the backup at once', async (t) => {
  const r = await rig(t, [{ status: 429, error: 'quota exceeded' }, hi], { fallbackModel: 'backup', hedgeMs: 60_000 });
  await r.ask();
  assert.deepEqual(r.spoken, ['Hi.']);
  assert.deepEqual(r.requests.map(modelOf), ['gemini-test', 'backup']);
});

test('Gemini: a hanging model is overtaken by the backup, and speech is not doubled', async (t) => {
  const r = await rig(t, [{ hang: true }, hi], { fallbackModel: 'backup', hedgeMs: 20 });
  await r.ask();
  assert.deepEqual(r.spoken, ['Hi.']);
  assert.deepEqual(r.requests.map(modelOf), ['gemini-test', 'backup']);
});

test('Gemini: when every attempt fails the first error is reported', async (t) => {
  const r = await rig(t, [{ status: 429, error: 'quota exceeded' }, { status: 503, error: 'busy' }, { status: 503, error: 'busy' }], { fallbackModel: 'backup' });
  await assert.rejects(r.ask(), /Gemini 429 \(gemini-test\): quota exceeded/);
  assert.equal(r.requests.length, 3);
});

test('Gemini: a barge-in stops everything and starts nothing new', async (t) => {
  const r = await rig(t, [{ hang: true }, { hang: true }, { hang: true }], { fallbackModel: 'backup', hedgeMs: 60_000 });
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 40);
  await assert.rejects(r.ask(undefined, stop.signal), { name: 'AbortError' });
  assert.equal(r.requests.length, 1);
});

test('a Gemini key alone selects Gemini', () => {
  assert.ok(createLLM(loadConfig({ GEMINI_API_KEY: 'k' })) instanceof GeminiLLM);
  assert.throws(() => createLLM(loadConfig({ LLM_MODE: 'gemini' })), /GEMINI_API_KEY/);
  assert.equal(loadConfig({}).llmMode, 'mock');
});
