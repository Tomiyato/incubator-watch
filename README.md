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
  - `conversationrelay` (default): Twilio **ConversationRelay** does speech-to-text, text-to-speech and turn-taking. The model's reply is streamed to it token by token, so the agent starts talking before the whole answer exists.
  - `mediastream`: Twilio **Media Streams** carry raw 8 kHz audio both ways and Deepgram does the speech, with the reply synthesised sentence by sentence.
- **Barge-in.** The caller can interrupt at any time. Playback stops, the running turn is cancelled, and the history keeps only what Twilio reports as heard.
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
   phone  ◀══ PSTN ══▶  Twilio Voice ◀═══════▶│  ConversationRelay       │
                                              │  (or Media Streams)      │
                                              └───────┬──────────────────┘
                                                      │ WebSocket /ws  (text, interrupt, dtmf)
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
npm test                 # 69 tests, no network or keys needed
npm run chat             # talk to the agent in your terminal (mock LLM if no API key)
```

### With real phone calls (upgraded Twilio account)

1. Create a [Twilio](https://www.twilio.com/try-twilio) account, **upgrade it** (hackathon entrants can request a promo code, see the rules on Devpost) and get a voice number.
2. In the Twilio Console complete the ConversationRelay onboarding (it asks you to accept the AI/ML features addendum).
3. Expose the server with a tunnel, for example `ngrok http 8080`, and note the https URL.
4. `cp .env.example .env` and fill in the Twilio credentials, `PUBLIC_URL`, `GEMINI_API_KEY` (free, from [Google AI Studio](https://aistudio.google.com/apikey)), your contacts, and the two secrets.
5. In the Twilio Console set the number's **Voice webhook** (HTTP POST) to `https://<PUBLIC_URL>/twiml/inbound`.
6. `npm start`, then in a second terminal `npm run check`. It tests every key, the webhook and the verified numbers without placing a call, and says what is still wrong.
7. Call the number. Or open `/` and use "Call me", or run `npm run simulate -- temp_drop INC-03`.

To use `TRANSPORT=mediastream` instead, also set `DEEPGRAM_API_KEY` (from [Deepgram](https://console.deepgram.com)).

**Free Gemini tier.** Google limits requests per minute per model (we saw 15 for Flash-Lite), so expect about one call at a time. It may also use the text sent to it to improve its products: do not say real names or patient details. Google's terms require the paid tier when the app is offered to users in the EEA, the UK or Switzerland. `LLM_MODE=claude` is available as an alternative.

**A trial account is not enough.** Twilio replaces `<Stream>` and `<ConversationRelay>` with a spoken "not available on trial accounts" message, and only lets verified numbers call in or out ([trial limits](https://www.twilio.com/docs/usage/trials/try-out-voice)).

### Deploying

A `Dockerfile` is included (`docker build -t incubator-watch . && docker run -p 8080:8080 --env-file .env incubator-watch`). Any host with WebSocket support and a stable https URL works.

**Render (free).** `render.yaml` is a ready Blueprint: in Render choose *New > Blueprint*, pick this repository and type in the secrets it asks for. `PUBLIC_URL` is filled in automatically. A free service sleeps after 15 minutes without requests and takes about a minute to wake, too slow for a phone call, so point an uptime monitor at `/health` every 5 to 10 minutes. Incidents are kept in memory and are lost when the service restarts.

 Judges must be able to reach it until judging ends, so prefer a real host over a laptop tunnel for the submission.

### Endpoints

| Route | Purpose |
|---|---|
| `GET /` | Dashboard and "Call me" form |
| `POST /api/incidents` | Raise an incident (`x-api-key`). Body: `{scenario, incubatorId}` |
| `POST /api/demo/call` | Public trigger. Body: `{to, passcode, scenario}`. Rate limited |
| `POST /twiml/outbound`, `/twiml/inbound` | TwiML that opens the voice stream (signature-checked) |
| `POST /twilio/status` | Call status callbacks (signature-checked) |
| `WS /ws` | ConversationRelay WebSocket (default; Twilio signature checked) |
| `WS /media` | Twilio Media Streams WebSocket (`TRANSPORT=mediastream`) |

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
