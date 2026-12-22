// One live call. Speaks the ConversationRelay WebSocket protocol but knows nothing about sockets:
// it receives parsed messages through onMessage() and emits outbound messages through send().
import { TOOL_DEFS, runTool } from './tools.js';
import { systemPrompt, greetingFor, inboundGreeting } from './prompt.js';
import { cleanForSpeech } from './speech.js';

const MAX_TOOL_ROUNDS = 5;
const FILLER = 'One moment. ';
const SLOW_REPLY = 'Sorry, that took too long on my side. Please say that again.';
const ERROR_REPLY = 'Sorry, I had a problem on my side. Please say that again, or press 1 to take the incident, or 2 to pass it on.';

export class CallSession {
  constructor({ llm, store, escalator, send, resolveIncident, timeoutMs = 20_000, fillerMs = 2000 }) {
    this.llm = llm;
    this.store = store;
    this.escalator = escalator;
    this.rawSend = send;
    this.timeoutMs = timeoutMs;
    this.fillerMs = fillerMs;
    this.turnText = '';
    // Every spoken token passes through the sanitiser and is also collected for the transcript.
    this.send = (m) => {
      if (m.type === 'text' && m.token) {
        const token = cleanForSpeech(m.token);
        this.turnText += token;
        return this.rawSend({ ...m, token });
      }
      return this.rawSend(m);
    };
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
    this.turnRunning = false;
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
    const wasSpeaking = this.turnRunning;
    this.abort?.abort();
    this.#repairHistory();
    const note = heard ? `${heard} [caller interrupted]` : '[caller interrupted before hearing this]';
    const last = this.messages[this.messages.length - 1];
    if (wasSpeaking && last?.role === 'user') {
      // The reply was cut off mid-generation, so it never reached history. Record what was heard.
      this.messages.push({ role: 'assistant', content: [{ type: 'text', text: note }] });
    } else if (last?.role === 'assistant') {
      // Keep history honest: the caller only heard part of the last reply.
      last.content = [{ type: 'text', text: note }];
    }
  }

  // An aborted turn can leave an assistant tool_use with no tool_result after it. The API rejects
  // that history, so drop the dangling call (and the user message it answered, which is re-asked).
  #repairHistory() {
    const tail = this.messages[this.messages.length - 1];
    if (tail?.role === 'assistant' && Array.isArray(tail.content) && tail.content.some((b) => b.type === 'tool_use')) {
      this.messages.pop();
    }
  }

  async #userSaid(text) {
    if (!text) return;
    this.abort?.abort(); // a new utterance supersedes any turn still running
    this.#repairHistory();
    const myTurn = ++this.turnId;
    this.abort = new AbortController();
    const { signal } = this.abort;

    this.messages.push({ role: 'user', content: text });
    this.turnText = '';
    this.turnRunning = true;
    if (this.incident) this.store.log(this.incident.id, `Caller: ${text.slice(0, 300)}`);

    // A slow model must not leave the caller in silence.
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      this.abort?.abort();
    }, this.timeoutMs);
    timer.unref?.();
    // Before that, let them know we are still there. Sent past this.send so it does not count as a reply.
    const filler = setTimeout(() => {
      if (!signal.aborted && !this.turnText) this.rawSend({ type: 'text', token: FILLER, last: false });
    }, this.fillerMs);
    filler.unref?.();

    try {
      await this.#runTurn(signal, myTurn);
    } catch (err) {
      const aborted = signal.aborted || err?.name === 'AbortError' || err?.name === 'APIUserAbortError';
      if (aborted && !timedOut) return; // barge-in or a newer utterance
      if (!aborted) console.error('turn failed:', err);
      this.#dropUnansweredUserTurn();
      if (myTurn === this.turnId) this.send({ type: 'text', token: timedOut ? SLOW_REPLY : ERROR_REPLY, last: true });
    } finally {
      clearTimeout(timer);
      clearTimeout(filler);
      if (myTurn === this.turnId) this.turnRunning = false;
    }
  }

  // After a failed turn, remove the dangling user message so the next one keeps the roles alternating.
  #dropUnansweredUserTurn() {
    const last = this.messages[this.messages.length - 1];
    if (last?.role === 'user') this.messages.pop();
    // A tool_use without a result would be rejected by the API; drop that assistant turn too.
    const tail = this.messages[this.messages.length - 1];
    if (tail?.role === 'assistant' && Array.isArray(tail.content) && tail.content.some((b) => b.type === 'tool_use')) {
      this.messages.pop();
      const prev = this.messages[this.messages.length - 1];
      if (prev?.role === 'user' && typeof prev.content === 'string') this.messages.pop();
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
      const calls = content.filter((b) => b.type === 'tool_use');
      // Nothing said and nothing to run (refusal, or the token limit hit while thinking): the caller
      // would hear silence, so let the spoken fallback take over.
      const runsTools = stop_reason === 'tool_use' && calls.length > 0;
      if (!runsTools && !this.turnText.trim() && !this.endAfterSpeech) throw new Error(`empty model reply (stop_reason: ${stop_reason})`);
      if (content.length) this.messages.push({ role: 'assistant', content });

      if (!runsTools) break;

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
    if (this.incident && this.turnText.trim()) this.store.log(this.incident.id, `Agent: ${this.turnText.trim().slice(0, 300)}`);
    if (this.endAfterSpeech) this.send({ type: 'end' });
  }
}
