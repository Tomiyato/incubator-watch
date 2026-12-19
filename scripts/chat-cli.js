// Talk to the agent in your terminal, no phone needed. Speaks the same ConversationRelay
// messages the Twilio WebSocket would, so it exercises the real session/tool/escalation code.
//   npm run chat                       (uses LLM_MODE from .env; mock if no ANTHROPIC_API_KEY)
//   npm run chat -- co2_high
import readline from 'node:readline/promises';
import { loadConfig } from '../src/config.js';
import { IncidentStore, makeIncident } from '../src/incidents.js';
import { Escalator } from '../src/escalation.js';
import { createLLM } from '../src/llm.js';
import { CallSession } from '../src/session.js';

const config = loadConfig();
const scenario = process.argv[2] || 'temp_drop';
const store = new IncidentStore();
const contacts = config.contacts.length
  ? config.contacts
  : [{ name: 'Aigerim', role: 'embryologist on duty', phone: '+15550000001' }, { name: 'Marat', role: 'lab head', phone: '+15550000002' }];
const escalator = new Escalator({
  store,
  contacts,
  placeCall: async ({ contact }) => {
    console.log(`  \x1b[33m[system] phoning ${contact.name} (${contact.role})\x1b[0m`);
    return `CLI-${Date.now()}`;
  },
});
const incident = store.add(makeIncident({ scenario }));
await escalator.start(incident);

let line = '';
const flush = () => {
  if (line) console.log(`\x1b[36magent>\x1b[0m ${line}`);
  line = '';
};
let ended = false;
const session = new CallSession({
  llm: createLLM(config),
  store,
  escalator,
  send: (m) => {
    if (m.type === 'text') {
      line += m.token;
      if (m.last) flush();
    } else if (m.type === 'end') {
      ended = true;
    }
  },
  resolveIncident: () => ({ incident, contact: contacts[0], direction: 'outbound' }),
});

await session.onMessage({ type: 'setup', callSid: 'CLI' });
console.log(`\x1b[36magent>\x1b[0m ${session.greeting}`);
console.log('(type what you would say; Ctrl+C to hang up)\n');

const rl = readline.createInterface({ input: process.stdin });
for await (const raw of rl) {
  const said = raw.trim();
  if (!said) continue;
  console.log(`you> ${said}`);
  await session.onMessage({ type: 'prompt', voicePrompt: said, last: true });
  if (ended) break;
}
console.log('\n[call ended] incident status:', incident.status, incident.ackBy ? `(by ${incident.ackBy})` : '');
for (const l of incident.log) console.log(' -', l.text);
rl.close();
