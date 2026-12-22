// Deepgram as the speech layer for Twilio Media Streams.
// Twilio sends and expects 8 kHz mu-law audio, which Deepgram can read and write directly,
// so there is no transcoding. One API key covers both speech-to-text and text-to-speech.
import { WebSocket } from 'ws';

export class DeepgramSpeech {
  constructor({ apiKey, sttModel = 'nova-3', ttsModel = 'aura-2-thalia-en', wsBase = 'wss://api.deepgram.com', maxReconnects = 3, reconnectDelayMs = 250 }) {
    if (!apiKey) throw new Error('DEEPGRAM_API_KEY is required for the Media Streams transport.');
    this.apiKey = apiKey;
    this.sttModel = sttModel;
    this.ttsModel = ttsModel;
    this.wsBase = wsBase;
    this.maxReconnects = maxReconnects;
    this.reconnectDelayMs = reconnectDelayMs;
  }

  /** Text to 8 kHz mu-law bytes (no container header, ready to send to Twilio). */
  async synth(text, signal) {
    const url = `https://api.deepgram.com/v1/speak?model=${encodeURIComponent(this.ttsModel)}&encoding=mulaw&sample_rate=8000&container=none`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Token ${this.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ text }),
      signal,
    });
    if (!res.ok) throw new Error(`Deepgram TTS ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return Buffer.from(await res.arrayBuffer());
  }

  /**
   * Live transcription. Returns {send(buffer), close()}.
   * onFinal(text) fires once per finished utterance; onSpeechStarted() when the caller begins to talk;
   * onDown() once if the connection is lost and reconnecting did not help.
   */
  openStt({ onFinal, onSpeechStarted, onError, onDown }) {
    const params = new URLSearchParams({
      model: this.sttModel,
      encoding: 'mulaw',
      sample_rate: '8000',
      channels: '1',
      interim_results: 'true',
      endpointing: '350',
      utterance_end_ms: '1000',
      vad_events: 'true',
      smart_format: 'true',
    });
    const url = `${this.wsBase}/v1/listen?${params}`;
    const backlog = [];
    let ws;
    let open = false;
    let closed = false;
    let failures = 0;
    let retry;
    let pending = '';

    const flush = () => {
      const text = pending.trim();
      pending = '';
      if (text) onFinal(text);
    };

    const connect = () => {
      ws = new WebSocket(url, { headers: { Authorization: `Token ${this.apiKey}` } });
      ws.on('open', () => {
        open = true;
        for (const b of backlog.splice(0)) ws.send(b);
      });
      ws.on('message', (raw) => {
        let msg;
        try {
          msg = JSON.parse(raw.toString());
        } catch {
          return;
        }
        if (closed) return;
        if (msg.type === 'SpeechStarted') return onSpeechStarted?.();
        if (msg.type === 'UtteranceEnd') return flush();
        if (msg.type === 'Results') {
          failures = 0; // the connection is really working
          const text = msg.channel?.alternatives?.[0]?.transcript || '';
          if (msg.is_final && text) pending += (pending ? ' ' : '') + text;
          if (msg.speech_final) flush();
        }
      });
      ws.on('error', (err) => !closed && onError?.(err));
      // A dropped connection must not leave the agent deaf for the rest of the call.
      ws.on('close', () => {
        open = false;
        if (closed) return;
        flush();
        failures += 1;
        if (failures > this.maxReconnects) {
          closed = true;
          return onDown?.();
        }
        retry = setTimeout(connect, this.reconnectDelayMs * failures);
      });
    };
    connect();

    return {
      send(buf) {
        if (closed) return;
        if (open) ws.send(buf);
        else if (backlog.length < 200) backlog.push(buf);
      },
      close() {
        if (closed) return;
        closed = true;
        clearTimeout(retry);
        try {
          if (open) ws.send(JSON.stringify({ type: 'CloseStream' }));
          ws.close();
        } catch {
          /* already closed */
        }
      },
    };
  }
}
