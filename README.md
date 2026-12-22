# Incubator Watch

**A voice AI agent that phones the on-duty embryologist when an IVF incubator alarms, talks them through the incident, and keeps escalating down a call chain until a human takes ownership.**

> Research prototype. Synthetic data only. Not for clinical use. Built for the Twilio Voice AI Hackathon, Track 1 (The Voice AI Agent).

An IVF lab runs time-lapse incubators around the clock. When one drifts out of range at 3 a.m., a beep or a push notification is easy to miss, and a missed alarm can cost a cycle. Incubator Watch turns the alarm into a phone call that does not stop until someone answers for it.

## What a call sounds like

> **Agent:** Hello Aigerim, this is Incubator Watch. There is an alarm on incubator three: temperature is thirty-six point one degrees, outside the range of thirty-six point five to thirty-seven point five. Can you take this now?
> **Caller:** What's the trend?
> **Agent:** Temperature started at thirty-seven, now thirty-six point one. Allowed range is thirty-six point five to thirty-seven point five.
> **Caller:** Which embryo is in the worst shape?
> **Agent:** That choice belongs to the embryologist, so I will not weigh in. I can read you the incubator facts instead.
> **Caller:** I'm Sam, I'm on my way.
> **Agent:** Thank you Sam. You own this incident now, and I have stopped calling others.

If Aigerim does not pick up, hangs up without taking it, or says she cannot, the agent phones the lab head next, then the next contact, and marks the incident **unreached** if the chain runs out.

## Features

- **Outbound alarm calls.** `POST /api/incidents` (what an incubator controller would call) places the call via Twilio.
- **Real conversation.** Two interchangeable voice transports share one conversation engine:
  - `mediastream` (default, **works on a free Twilio trial**): Twilio **Media Streams** carry raw 8 kHz audio both ways; Deepgram does speech-to-text and text-to-speech. The model's reply is split into sentences and each is synthesised as soon as it is complete, so the agent starts talking before the whole answer exists.
  - `conversationrelay` (needs a paid Twilio account): Twilio **ConversationRelay** handles speech and turn-taking.
- **Barge-in.** The caller can interrupt at any time. Queued audio is flushed with Twilio's `clear`, the running turn is cancelled, and the history keeps only the sentences Twilio confirmed as played (via marks).
- **Tools the agent can call:** `get_incident`, `get_recent_readings`, `list_affected_cohorts`, `acknowledge`, `escalate`, `log_note`, `end_call`.
- **Escalation chain** driven by Twilio call-status callbacks (no answer, busy, failed, or hang-up without acknowledging). If the whole chain fails, it waits and walks it again (`ESCALATION_ROUNDS`), and only then marks the incident unreached.
- **Never silent.** If the model has not answered within 1.2 seconds, or returns an error, a backup model is asked in parallel and the first answer wins. After two seconds the agent says "One moment". A model that still fails gets a spoken fallback (and a keypad hint) instead of dead air. If speech-to-text drops, it reconnects; if that fails, the agent says so and the keypad still works. Model text is cleaned for speech (no markdown, symbols or emoji).
- **Live transcript** of caller and agent lines in the dashboard incident log.
- **Keypad fallback** for noisy rooms: press 1 to take the incident, 2 to escalate.
- **Inbound line.** Call the number to hear about the latest open incident. If none is open, a simulated alarm is raised, so anyone who calls always has something real to talk about.
- **Safety rails in the prompt and tools.** The agent relays facts. It never ranks, picks, or advises on embryos, and gives no clinical judgement. Cohorts are pseudonymous codes.
- **Dashboard** at `/` with a live incident log and a "Call me" form for trying it yourself.
- **Offline mode.** `LLM_MODE=mock` runs the whole pipeline with no API keys, for tests and rehearsal.

Four synthetic scenarios: `temp_drop`, `co2_high`, `camera_gap`, `power_loss`.

## Architecture

![Architecture diagram](docs/architecture.svg)

```
 incubator / simulator ──POST /api/incidents──▶ ┌──────────────────────────┐
                                                │  Node server (src/)      │
 judge's browser ──POST /api/demo/call────────▶ │  Escalator + IncidentStore│
                                                └───────┬──────────────────┘
                                   calls.create        │            ▲ status callbacks
                                                       ▼            │ (no-answer, completed…)
                                              ┌──────────────────────────┐
   phone  ◀══ PSTN ══▶  Twilio Voice ◀═══════▶│  Media Streams + Deepgram│
                                              │  (or ConversationRelay)  │
                                              └───────┬──────────────────┘
                                                      │ WebSocket /media  (audio, marks, clear, dtmf)
                                                      ▼
                                              ┌──────────────────────────┐
                                              │  CallSession             │──▶ Gemini (streaming + tool use)
                                              │  tools · barge-in · state│◀── tool results
                                              └──────────────────────────┘
```

More detail in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Run it

Requires Node.js 22+.

```sh
npm install
npm test                 # 65 tests, no network or keys needed
npm run chat             # talk to the agent in your terminal (mock LLM if no API key)
```

### With real phone calls (free Twilio trial is enough)

1. Create a free [Twilio](https://www.twilio.com/try-twilio) trial account and get a voice number. Verify your own phone number under *Verified Caller IDs*.
2. Create a free [Deepgram](https://console.deepgram.com) account and an API key (it covers speech-to-text and text-to-speech).
3. Expose the server with a tunnel, for example `ngrok http 8080`, and note the https URL.
4. `cp .env.example .env` and fill in the Twilio credentials, `PUBLIC_URL`, `DEEPGRAM_API_KEY`, `GEMINI_API_KEY` (free, from [Google AI Studio](https://aistudio.google.com/apikey)), your contacts, and the two secrets.
5. In the Twilio Console set the number's **Voice webhook** (HTTP POST) to `https://<PUBLIC_URL>/twiml/inbound`.
6. `npm start`, then in a second terminal `npm run check`. It tests every key, the webhook and the verified numbers without placing a call, and says what is still wrong.
7. Call the number. Or open `/` and use "Call me", or run `npm run simulate -- temp_drop INC-03`.

**Free Gemini tier.** Google limits requests per minute per model (we saw 15 for Flash-Lite), so expect about one call at a time. It may also use the text sent to it to improve its products: do not say real names or patient details. Google's terms require the paid tier when the app is offered to users in the EEA, the UK or Switzerland. `LLM_MODE=claude` is available as an alternative.

**Trial limits to know about.** A trial account can place outbound calls only to numbers you have verified, and callers hear a short trial announcement before the agent. Inbound calls to the number work, which is why the inbound line is the main way for judges to test it. Upgrading the account removes both limits, and also unlocks `TRANSPORT=conversationrelay`.

### Deploying

A `Dockerfile` is included (`docker build -t incubator-watch . && docker run -p 8080:8080 --env-file .env incubator-watch`). Any host with WebSocket support and a stable https URL works (Fly.io, Render, Railway, a VM). Judges must be able to reach it until judging ends, so prefer a real host over a laptop tunnel for the submission.

### Endpoints

| Route | Purpose |
|---|---|
| `GET /` | Dashboard and "Call me" form |
| `POST /api/incidents` | Raise an incident (`x-api-key`). Body: `{scenario, incubatorId}` |
| `POST /api/demo/call` | Public trigger. Body: `{to, passcode, scenario}`. Rate limited |
| `POST /twiml/outbound`, `/twiml/inbound` | TwiML that opens the voice stream (signature-checked) |
| `POST /twilio/status` | Call status callbacks (signature-checked) |
| `WS /media` | Twilio Media Streams WebSocket (default transport) |
| `WS /ws` | ConversationRelay WebSocket (`TRANSPORT=conversationrelay`) |

## Tests

`npm test` covers the escalation chain (no-answer, hang-up, stale callbacks, exhaustion, retry rounds, placement failure), the session (acknowledge, tools, refusal, barge-in, superseded turns, keypad, slow-model and error fallbacks, speech cleaning, transcript), and the HTTP and WebSocket server (auth, rate limit, signature check, TwiML, a full socket exchange). The Media Streams adapter is tested against a fake Twilio socket and a fake speech provider (greeting, replies, barge-in with `clear` and marks, keypad, hang-up after the goodbye plays). The Gemini, Claude and Deepgram clients are tested against local stand-in servers. The real services are not exercised by the test suite; `npm run check` does that with your credentials.

## Limits and honesty

- Synthetic data and teaching thresholds. Not validated, not a medical device, not for clinical use.
- Incidents are stored in memory and are lost on restart. A real deployment needs a database.
- One call per incident is followed at a time; a production system would add on-call schedules and acknowledgement timeouts.
- English only for now. ConversationRelay supports other languages, so Russian and Kazakh are a natural next step for labs in Kazakhstan.

## Background

This builds on my earlier work on IVF lab tooling: [embryort](https://github.com/Tomiyato/embryort) (deterministic time-lapse acquisition for incubators) and [second-look](https://github.com/Tomiyato/second-look) (Jira/Forge decision support with incubator incident flags). The voice agent is new for this hackathon.

## License

MIT, see [LICENSE](LICENSE).
