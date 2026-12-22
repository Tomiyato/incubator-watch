// Bridges a Twilio Media Streams WebSocket to a CallSession.
//
//   Twilio  --media(mulaw)-->  Deepgram STT  --final text-->  CallSession  (same brain as ConversationRelay)
//   Twilio  <--media(mulaw)--  Deepgram TTS  <--sentences--   CallSession
//
// The session speaks ConversationRelay-style messages ({type:'text'|'end'}); this adapter turns
// them into audio, and turns caller speech into {type:'prompt'|'interrupt'|'dtmf'}.
import { SentenceChunker } from './sentences.js';

const CANNOT_HEAR = 'Sorry, I cannot hear you any more. Press 1 to take the incident, or 2 to pass it to the next person.';
const FRAME = 160; // 20 ms of 8 kHz mu-law

export class MediaCall {
  /**
   * @param {object} o
   * @param {{send:Function, close:Function, on:Function}} o.ws       Twilio media WebSocket
   * @param {{synth:Function, openStt:Function}} o.speech            speech provider
   * @param {(send:Function) => import('../session.js').CallSession} o.makeSession
   */
  constructor({ ws, speech, makeSession }) {
    this.ws = ws;
    this.speech = speech;
    this.chunker = new SentenceChunker();
    this.streamSid = null;
    this.epoch = 0; // bumped on interrupt so queued synthesis is discarded
    this.queue = Promise.resolve();
    this.pending = new Map(); // markName -> sentence (sent to Twilio, not yet played)
    this.inFlight = 0; // sentences being synthesised
    this.heard = '';
    this.markId = 0;
    this.ending = false;
    this.closed = false;
    this.session = makeSession((m) => this.#fromSession(m));

    ws.on('message', (raw) => this.#onTwilio(raw));
    ws.on('close', () => this.#close());
  }

  // ---- Twilio -> us ---------------------------------------------------------

  #onTwilio(raw) {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    switch (msg.event) {
      case 'start': {
        this.streamSid = msg.start.streamSid;
        this.stt = this.speech.openStt({
          onFinal: (text) => this.#callerSaid(text),
          onSpeechStarted: () => this.#callerStartedSpeaking(),
          onError: (err) => console.error('STT error:', err.message),
          onDown: () => this.#speak(CANNOT_HEAR), // the keypad still works
        });
        this.session
          .onMessage({ type: 'setup', callSid: msg.start.callSid, customParameters: msg.start.customParameters || {} })
          .then(() => this.#speak(this.session.greeting))
          .catch((err) => console.error('setup failed:', err));
        break;
      }
      case 'media':
        this.stt?.send(Buffer.from(msg.media.payload, 'base64'));
        break;
      case 'dtmf':
        this.session.onMessage({ type: 'dtmf', digit: msg.dtmf?.digit }).catch(() => {});
        break;
      case 'mark':
        this.#onMark(msg.mark?.name);
        break;
      case 'stop':
        this.#close();
        break;
      default:
        break;
    }
  }

  #callerStartedSpeaking() {
    if (this.pending.size === 0 && this.inFlight === 0) return; // agent is silent, nothing to cut off
    this.#cutOffAgent();
    this.session.onMessage({ type: 'interrupt', utteranceUntilInterrupt: this.heard.trim() }).catch(() => {});
  }

  #callerSaid(text) {
    if (this.pending.size || this.inFlight) this.#cutOffAgent(); // transcript arrived before we saw speech start
    this.heard = '';
    this.session.onMessage({ type: 'prompt', voicePrompt: text, lang: 'en-US', last: true }).catch((err) => console.error('prompt failed:', err));
  }

  #cutOffAgent() {
    this.epoch += 1;
    this.pending.clear();
    this.chunker.reset();
    this.#sendTwilio({ event: 'clear', streamSid: this.streamSid });
  }

  #onMark(name) {
    const sentence = this.pending.get(name);
    if (sentence === undefined) return; // echoed after a clear: the caller never heard it
    this.pending.delete(name);
    this.heard += `${sentence} `;
    this.#maybeFinish();
  }

  // ---- session -> Twilio ----------------------------------------------------

  #fromSession(m) {
    if (m.type === 'text') {
      if (m.token) for (const s of this.chunker.push(m.token)) this.#speak(s);
      if (m.last) for (const s of this.chunker.flush()) this.#speak(s);
    } else if (m.type === 'end') {
      this.ending = true;
      this.queue.then(() => this.#maybeFinish());
    }
  }

  #speak(text) {
    if (!text || !text.trim()) return;
    const epoch = this.epoch;
    this.inFlight += 1;
    this.queue = this.queue.then(async () => {
      try {
        if (epoch !== this.epoch || this.closed) return;
        const audio = await this.speech.synth(text);
        if (epoch !== this.epoch || this.closed) return;
        for (let i = 0; i < audio.length; i += FRAME * 25) {
          this.#sendTwilio({ event: 'media', streamSid: this.streamSid, media: { payload: audio.subarray(i, i + FRAME * 25).toString('base64') } });
        }
        const name = `s${++this.markId}`;
        this.pending.set(name, text);
        this.#sendTwilio({ event: 'mark', streamSid: this.streamSid, mark: { name } });
      } catch (err) {
        console.error('TTS failed:', err.message);
      } finally {
        this.inFlight -= 1;
        this.#maybeFinish();
      }
    });
  }

  #maybeFinish() {
    if (this.ending && !this.closed && this.pending.size === 0 && this.inFlight === 0) {
      // Everything has been played. Closing the stream lets the TwiML continue to <Hangup/>.
      setTimeout(() => this.#close(true), 300);
    }
  }

  #sendTwilio(obj) {
    if (this.closed || !this.streamSid) return;
    this.ws.send(JSON.stringify(obj));
  }

  #close(closeSocket = false) {
    if (this.closed) return;
    this.closed = true;
    this.epoch += 1;
    this.stt?.close();
    this.session.onClose();
    if (closeSocket) this.ws.close();
  }
}
