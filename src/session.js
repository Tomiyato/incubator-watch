// One live call. Speaks the ConversationRelay WebSocket protocol but knows nothing about sockets:
// it receives parsed messages through onMessage() and emits outbound messages through send().
import { TOOL_DEFS, runTool } from './tools.js';
import { systemPrompt, greetingFor, inboundGreeting } from './prompt.js';

const MAX_TOOL_ROUNDS = 5;

export class CallSession {
  constructor({ llm, store, escalator, send, resolveIncident }) {
    this.llm = llm;
    this.store = store;
    this.escalator = escalator;
    this.send = send;
    this.resolveIncident = resolveIncident; // (customParameters) -> {incident, contact, direction}
    this.messages = [];
    this.incident = null;
    this.contact = null;
    this.direction = 'outbound';
    this.greeting = '';
    this.callSid = null;
    this.abort = null;
    this.turnId = 0;
    this.endAfterSpeech = false;
  }

  async onMessage(msg) {
    switch (msg.type) {
      case 'setup': {
        this.callSid = msg.callSid;
        const ctx = this.resolveIncident(msg.customParameters || {});
        Object.assign(this, ctx);
        this.greeting = this.direction === 'outbound' ? greetingFor(this.incident, this.contact) : inboundGreeting(this.incident);
        if (this.incident) this.store.log(this.incident.id, `Call connected (${this.direction}).`);
        return;
      }
      case 'prompt':
        if (msg.last === false) return; // wait for the final transcript
        return this.#userSaid(String(msg.voicePrompt || '').trim());
      case 'interrupt':
        return this.#interrupted(msg.utteranceUntilInterrupt);
      case 'dtmf':
        // Keypad fallback for noisy rooms: 1 = I take it, 2 = escalate.
        if (msg.digit === '1') return this.#userSaid('I will take it.');
        if (msg.digit === '2') return this.#userSaid('I cannot take it. Escalate to someone else.');
        return;
      case 'error':
        console.error('ConversationRelay error:', msg.description);
        return;
      default:
        return;
    }
  }

  onClose() {
    this.abort?.abort();
    if (this.incident) this.store.log(this.incident.id, 'Call ended.');
  }

  #interrupted(heard) {
    this.abort?.abort();
    // Keep history honest: the caller only heard part of the last reply.
    const last = this.messages[this.messages.length - 1];
    if (last?.role === 'assistant' && heard) {
      last.content = [{ type: 'text', text: `${heard} [caller interrupted]` }];
    }
  }

  async #userSaid(text) {
    if (!text) return;
    this.abort?.abort(); // a new utterance supersedes any turn still running
    const myTurn = ++this.turnId;
    this.abort = new AbortController();
    const { signal } = this.abort;

    this.messages.push({ role: 'user', content: text });
    try {
      await this.#runTurn(signal, myTurn);
    } catch (err) {
      if (signal.aborted || err?.name === 'AbortError' || err?.name === 'APIUserAbortError') return;
      console.error('turn failed:', err);
      if (myTurn === this.turnId) {
        this.send({ type: 'text', token: 'Sorry, I had a problem on my side. Please say that again.', last: true });
      }
    }
  }

  async #runTurn(signal, myTurn) {
    const system = systemPrompt({ incident: this.incident, contact: this.contact, direction: this.direction, greeting: this.greeting });
    const live = () => !signal.aborted && myTurn === this.turnId;

    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      const { content, stop_reason } = await this.llm.stream({
        system,
        messages: this.messages,
        tools: TOOL_DEFS,
        signal,
        onText: (token) => live() && this.send({ type: 'text', token, last: false }),
      });
      if (!live()) return;
      this.messages.push({ role: 'assistant', content });

      const calls = content.filter((b) => b.type === 'tool_use');
      if (stop_reason !== 'tool_use' || calls.length === 0) break;

      const results = [];
      for (const call of calls) {
        let out;
        try {
          out = await runTool(call.name, call.input, { incident: this.incident, escalator: this.escalator, store: this.store, session: this });
        } catch (err) {
          out = { error: `tool failed: ${err.message}` };
        }
        results.push({ type: 'tool_result', tool_use_id: call.id, content: JSON.stringify(out) });
      }
      if (!live()) return;
      this.messages.push({ role: 'user', content: results });
    }

    if (!live()) return;
    this.send({ type: 'text', token: '', last: true });
    if (this.endAfterSpeech) this.send({ type: 'end' });
  }
}
