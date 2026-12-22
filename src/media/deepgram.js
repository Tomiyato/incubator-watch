// Deepgram as the speech layer for Twilio Media Streams.
// Twilio sends and expects 8 kHz mu-law audio, which Deepgram can read and write directly,
// so there is no transcoding. One API key covers both speech-to-text and text-to-speech.
import { WebSocket } from 'ws';

export class DeepgramSpeech {
  constructor({ apiKey, sttModel = 'nova-3', ttsModel = 'aura-2-thalia-en' }) {
    if (!apiKey) throw new Error('DEEPGRAM_API_KEY is required for the Media Streams transport.');
    this.apiKey = apiKey;
    this.sttModel = sttModel;
    this.ttsModel = ttsModel;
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
   * onFinal(text) fires once per finished utterance; onSpeechStarted() when the caller begins to talk.
   */
  openStt({ onFinal, onSpeechStarted, onError }) {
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
    const ws = new WebSocket(`wss://api.deepgram.com/v1/listen?${params}`, { headers: { Authorization: `Token ${this.apiKey}` } });
    const backlog = [];
    let open = false;
    let pending = '';

    const flush = () => {
      const text = pending.trim();
      pending = '';
      if (text) onFinal(text);
    };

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
      if (msg.type === 'SpeechStarted') return onSpeechStarted?.();
      if (msg.type === 'UtteranceEnd') return flush();
      if (msg.type === 'Results') {
        const text = msg.channel?.alternatives?.[0]?.transcript || '';
        if (msg.is_final && text) pending += (pending ? ' ' : '') + text;
        if (msg.speech_final) flush();
      }
    });
    ws.on('error', (err) => onError?.(err));

    return {
      send(buf) {
        if (open) ws.send(buf);
        else if (backlog.length < 200) backlog.push(buf);
      },
      close() {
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
