// Pre-flight check before the first real call: npm run check
// Read-only for Twilio (places no calls, changes nothing). Uses a few tokens and a second of audio.
import twilio from 'twilio';
import { loadConfig } from '../src/config.js';
import { createLLM } from '../src/llm.js';
import { DeepgramSpeech } from '../src/media/deepgram.js';
import { TOOL_DEFS } from '../src/tools.js';

const config = loadConfig();
let failed = 0;
const ok = (m) => console.log(`  ok    ${m}`);
const warn = (m) => console.log(`  warn  ${m}`);
const fail = (m) => {
  failed += 1;
  console.log(`  FAIL  ${m}`);
};

async function section(name, fn) {
  console.log(`\n${name}`);
  try {
    await fn();
  } catch (err) {
    fail(err.message);
  }
}

await section('Language model', async () => {
  if (config.llmMode === 'mock') return warn('mock model in use (no GEMINI_API_KEY, or LLM_MODE=mock)');
  const model = config.llmMode === 'gemini' ? config.gemini.model : config.model;
  const started = Date.now();
  let first;
  const { stop_reason } = await createLLM(config).stream({
    system: 'You are on a phone call. Answer in one short sentence and use no tools.',
    messages: [{ role: 'user', content: 'Can you hear me?' }],
    tools: TOOL_DEFS,
    signal: AbortSignal.timeout(config.llmTimeoutMs),
    onText: () => (first ??= Date.now() - started),
  });
  if (first === undefined) return fail(`${model} said nothing (stop_reason: ${stop_reason})`);
  ok(`${model} answers, first word after ${first} ms`);
});

await section('Deepgram', async () => {
  if (config.transport !== 'mediastream') return ok('not used with this transport');
  if (!config.deepgram.apiKey) return fail('DEEPGRAM_API_KEY is empty');
  const speech = new DeepgramSpeech(config.deepgram);
  const started = Date.now();
  const audio = await speech.synth('I am taking this incident now.', AbortSignal.timeout(10_000));
  ok(`text-to-speech works, ${Date.now() - started} ms for ${(audio.length / 8000).toFixed(1)} s of audio`);

  // Play that audio back into speech-to-text at phone speed, followed by silence.
  const line = Buffer.concat([audio, Buffer.alloc(8000 * 3, 0xff)]);
  let stt;
  let pump;
  let timer;
  try {
    const heard = await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('speech-to-text returned no transcript in 20 s')), 20_000);
      stt = speech.openStt({
        onFinal: resolve,
        onError: (err) => reject(new Error(`speech-to-text: ${err.message}`)),
        onDown: () => reject(new Error('speech-to-text connection was refused')),
      });
      let at = 0;
      pump = setInterval(() => {
        if (at < line.length) stt.send(line.subarray(at, (at += 160)));
      }, 20);
    });
    if (/incident/i.test(heard)) ok(`speech-to-text heard: "${heard}"`);
    else warn(`speech-to-text works but misheard: "${heard}"`);
  } finally {
    clearInterval(pump);
    clearTimeout(timer);
    stt?.close();
  }
});

await section('Public URL', async () => {
  if (!/^https:\/\//.test(config.publicUrl) || config.publicUrl.includes('example.')) return fail('PUBLIC_URL must be your real https address');
  const res = await fetch(`${config.publicUrl}/health`, { signal: AbortSignal.timeout(10_000) }).catch(() => null);
  const body = await res?.json().catch(() => null);
  if (body?.ok) ok(`server reachable (llm=${body.llm}, transport=${body.transport})`);
  else fail(`${config.publicUrl}/health does not answer. Are the tunnel and npm start both running?`);
});

await section('Twilio', async () => {
  const { accountSid, authToken, phoneNumber } = config.twilio;
  if (!accountSid || !authToken) return fail('TWILIO_ACCOUNT_SID or TWILIO_AUTH_TOKEN is empty');
  const client = twilio(accountSid, authToken);
  const account = await client.api.v2010.accounts(accountSid).fetch();
  ok(`signed in, account is ${account.status}, type ${account.type}`);
  if (config.transport === 'conversationrelay') {
    warn('ConversationRelay also needs its onboarding in the Twilio Console (AI/ML addendum); this cannot be checked from here');
  }

  const [number] = await client.incomingPhoneNumbers.list({ phoneNumber, limit: 1 });
  if (!number) return fail(`${phoneNumber} is not a number on this account`);
  if (!number.capabilities?.voice) fail(`${phoneNumber} cannot take voice calls`);
  const want = `${config.publicUrl}/twiml/inbound`;
  if (number.voiceUrl === want && number.voiceMethod === 'POST') ok('voice webhook points at this server');
  else fail(`set the number's voice webhook to POST ${want} (now: ${number.voiceMethod} ${number.voiceUrl || 'empty'})`);

  if (config.contacts.length === 0) fail('ESCALATION_CONTACTS is empty');
  if (account.type === 'Trial') {
    fail('trial accounts block <Stream> and <ConversationRelay>: upgrade the account before calling');
    const verified = new Set((await client.outgoingCallerIds.list({ limit: 100 })).map((c) => c.phoneNumber));
    for (const c of config.contacts) {
      if (verified.has(c.phone)) ok(`${c.name}: number is verified, a trial account may call it`);
      else fail(`${c.name}: number is not verified, a trial account cannot call it`);
    }
  }
});

await section('Secrets', async () => {
  for (const [name, value] of [['INCIDENT_API_KEY', config.incidentApiKey], ['DEMO_PASSCODE', config.demoPasscode]]) {
    if (!value || value.startsWith('change-me')) fail(`${name} still has its example value`);
    else ok(`${name} is set`);
  }
});

console.log(failed ? `\n${failed} problem(s) to fix before calling.` : '\nReady for a real call.');
process.exitCode = failed ? 1 : 0;
