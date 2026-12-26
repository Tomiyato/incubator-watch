import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';
import { loadConfig } from './config.js';
import { IncidentStore, makeIncident, SCENARIOS } from './incidents.js';
import { Escalator } from './escalation.js';
import { createLLM } from './llm.js';
import { CallSession } from './session.js';
import { greetingFor, inboundGreeting } from './prompt.js';
import { relayTwiml, streamTwiml, sayTwiml, makePlaceCall, signatureValid } from './twilio.js';
import { DeepgramSpeech } from './media/deepgram.js';
import { MediaCall } from './media/adapter.js';
import { DASHBOARD_HTML } from './dashboard.js';
import { holdEndUntilSpoken } from './relay.js';

const E164 = /^\+[1-9]\d{7,14}$/;

export function createApp(config = loadConfig(), overrides = {}) {
  const store = overrides.store || new IncidentStore();
  const llm = overrides.llm || createLLM(config);
  const placeCall = overrides.placeCall || makePlaceCall(config);
  const escalator = new Escalator({
    store,
    contacts: config.contacts,
    placeCall,
    rounds: config.escalationRounds,
    retryDelayMs: config.retryDelayMs,
  });
  const limiter = new RateLimiter({ perIp: 3, global: 30, windowMs: 60 * 60 * 1000 });

  const server = http.createServer(async (req, res) => {
    try {
      await route(req, res);
    } catch (err) {
      console.error('request failed:', err);
      send(res, 500, { error: 'internal error' });
    }
  });

  async function route(req, res) {
    const url = new URL(req.url, 'http://x');
    const path = url.pathname;

    if (req.method === 'GET' && path === '/') return html(res, DASHBOARD_HTML);
    if (req.method === 'GET' && path === '/health') return send(res, 200, { ok: true, llm: config.llmMode, transport: config.transport });
    if (req.method === 'GET' && path === '/api/incidents') return send(res, 200, store.list().map(publicIncident));

    // Alarm side: an incubator controller or the simulator raises an incident.
    if (req.method === 'POST' && path === '/api/incidents') {
      if (!secretOk(req.headers['x-api-key'], config.incidentApiKey)) return send(res, 401, { error: 'bad api key' });
      const body = await readJson(req);
      if (body.scenario && !SCENARIOS[body.scenario]) return send(res, 400, { error: 'unknown scenario', allowed: Object.keys(SCENARIOS) });
      const incident = store.add(makeIncident({ scenario: body.scenario, incubatorId: body.incubatorId }));
      await escalator.start(incident);
      return send(res, 201, publicIncident(incident));
    }

    // Public "call me" trigger for judges. Guarded by a passcode and rate limits.
    if (req.method === 'POST' && path === '/api/demo/call') {
      const body = await readJson(req);
      if (!config.demoPasscode || !secretOk(body.passcode, config.demoPasscode)) return send(res, 401, { error: 'wrong passcode' });
      if (!E164.test(String(body.to || ''))) return send(res, 400, { error: 'phone must be E.164, e.g. +14155550123' });
      if (body.scenario && !SCENARIOS[body.scenario]) return send(res, 400, { error: 'unknown scenario' });
      // The header can be forged, which only dodges the per-IP limit; the passcode and global cap still hold.
      const forwarded = config.trustProxy && String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
      const ip = forwarded || req.socket.remoteAddress || 'unknown';
      if (!limiter.take(ip)) return send(res, 429, { error: 'rate limit: try again later' });
      const incident = store.add(makeIncident({ scenario: body.scenario || 'temp_drop' }));
      await escalator.start(incident, { contacts: [{ name: 'there', role: 'demo guest', phone: body.to }], rounds: 1 });
      return send(res, 201, publicIncident(incident));
    }

    // Twilio webhooks (form-encoded, signed).
    if (req.method === 'POST' && (path === '/twiml/outbound' || path === '/twiml/inbound' || path === '/twilio/status')) {
      const params = await readForm(req);
      const fullUrl = config.publicUrl + req.url;
      if (!signatureValid({ config, url: fullUrl, params, signature: req.headers['x-twilio-signature'] })) {
        return send(res, 403, { error: 'invalid twilio signature' });
      }
      if (path === '/twilio/status') {
        await escalator.onCallStatus(url.searchParams.get('incidentId'), params.CallSid, params.CallStatus);
        return send(res, 204, null);
      }
      if (path === '/twiml/outbound') {
        const incident = store.get(url.searchParams.get('incidentId'));
        const idx = Number(url.searchParams.get('idx') || 0);
        const contact = incident && escalator.chain(incident)[idx];
        if (!incident || !contact) return xml(res, sayTwiml('This alarm is no longer active. Goodbye.'));
        return xml(res, connectTwiml({ greeting: greetingFor(incident, contact), params: { incidentId: incident.id, idx, direction: 'outbound' } }));
      }
      // Inbound: attach to the latest open incident. If there is none, raise a simulated one so the
      // caller always has something real to talk about (no outbound calls are made for it).
      let incident = store.latestOpen();
      if (!incident && config.autoDemoIncident) incident = store.add(makeIncident({ scenario: 'temp_drop' }));
      return xml(res, connectTwiml({ greeting: inboundGreeting(incident), params: { incidentId: incident?.id || '', direction: 'inbound' } }));
    }

    send(res, 404, { error: 'not found' });
  }

  // TwiML for whichever transport is configured.
  function connectTwiml({ greeting, params }) {
    return config.transport === 'conversationrelay' ? relayTwiml({ config, greeting, params }) : streamTwiml({ config, params });
  }

  function buildSession(send) {
    return new CallSession({
      timeoutMs: config.llmTimeoutMs,
      llm,
      store,
      escalator,
      send,
      resolveIncident: (p) => {
        const incident = store.get(p.incidentId) || store.latestOpen();
        const direction = p.direction === 'inbound' ? 'inbound' : 'outbound';
        const contact = incident ? escalator.chain(incident)[Number(p.idx || 0)] || null : null;
        return { incident, contact, direction };
      },
    });
  }

  const speech = overrides.speech || (config.deepgram.apiKey ? new DeepgramSpeech(config.deepgram) : null);

  // One WebSocket endpoint is open: /ws (ConversationRelay) or /media (Twilio Media Streams).
  const wsPath = config.transport === 'conversationrelay' ? '/ws' : '/media';
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const p = new URL(req.url, 'http://x').pathname;
    if (p !== wsPath) return socket.destroy();
    // Twilio signs the ConversationRelay handshake; without this anyone could talk to the agent.
    const url = config.publicUrl.replace(/^http/, 'ws') + req.url;
    if (p === '/ws' && !signatureValid({ config, url, params: {}, signature: req.headers['x-twilio-signature'] })) {
      console.error(`Rejected WebSocket with a bad Twilio signature. PUBLIC_URL must match the address Twilio uses (checked ${url}).`);
      return socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req, p));
  });

  wss.on('connection', (ws, req, path) => {
    if (path === '/media') {
      if (!speech) {
        console.error('Media stream received but DEEPGRAM_API_KEY is not set; hanging up.');
        return ws.close();
      }
      new MediaCall({ ws, speech, makeSession: buildSession });
      return;
    }
    const relay = holdEndUntilSpoken((m) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(m)));
    const session = buildSession(relay.send);
    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      relay.received(msg);
      session.onMessage(msg).catch((err) => console.error('session error:', err));
    });
    ws.on('close', () => {
      relay.close();
      session.onClose();
    });
  });

  return { server, store, escalator, config };
}

// ---- helpers ----------------------------------------------------------------

function publicIncident(i) {
  const { id, scenario, incubatorId, title, severity, value, status, ackBy, startedAt, log, calls } = i;
  return { id, scenario, incubatorId, title, severity, value, status, ackBy, startedAt, log, calls: calls.map((c) => ({ contact: c.contact, status: c.status })) };
}

function secretOk(given, expected) {
  if (!given || !expected) return false;
  const a = Buffer.from(String(given));
  const b = Buffer.from(String(expected));
  return a.length === b.length && timingSafeEqual(a, b);
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 64 * 1024) throw new Error('body too large');
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString('utf8');
}
async function readJson(req) {
  const raw = await readBody(req);
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}
async function readForm(req) {
  return Object.fromEntries(new URLSearchParams(await readBody(req)));
}

function send(res, status, obj) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(obj === null ? '' : JSON.stringify(obj));
}
function xml(res, body) {
  res.writeHead(200, { 'content-type': 'text/xml' });
  res.end(body);
}
function html(res, body) {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(body);
}

class RateLimiter {
  constructor({ perIp, global, windowMs }) {
    Object.assign(this, { perIp, global, windowMs, hits: [] });
  }
  take(ip, now = Date.now()) {
    this.hits = this.hits.filter((h) => now - h.at < this.windowMs);
    if (this.hits.length >= this.global) return false;
    if (this.hits.filter((h) => h.ip === ip).length >= this.perIp) return false;
    this.hits.push({ ip, at: now });
    return true;
  }
}

// ---- entrypoint -------------------------------------------------------------
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const config = loadConfig();
  const { server } = createApp(config);
  server.listen(config.port, () => {
    console.log(`Incubator Watch on :${config.port}  llm=${config.llmMode}  contacts=${config.contacts.length}`);
    if (!config.publicUrl) console.log('PUBLIC_URL not set: Twilio calls are dry-run only.');
  });
}
