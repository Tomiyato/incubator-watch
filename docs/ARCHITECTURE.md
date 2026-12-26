# Architecture

## Components

| File | Role |
|---|---|
| `src/server.js` | HTTP routes, Twilio webhook checks, ConversationRelay WebSocket |
| `src/relay.js` | Holds the end of a ConversationRelay session until the goodbye is spoken |
| `src/twilio.js` | TwiML builder, outbound `calls.create`, signature validation |
| `src/session.js` | One live call: turn loop, tool loop, barge-in. Transport-agnostic |
| `src/media/adapter.js` | Twilio Media Streams <-> session: caller audio to STT, sentences to TTS, `clear` and marks for barge-in |
| `src/media/deepgram.js` | Deepgram live STT (WebSocket) and TTS (REST), both 8 kHz mu-law |
| `src/media/sentences.js` | Splits streamed text into sentences for low-latency speech |
| `src/gemini.js` | `GeminiLLM`, the default model client: streaming, tools, backup model when the main one is slow |
| `src/llm.js` | Picks the model client; also `ClaudeLLM` (optional) and `MockLLM` (offline, rule-based) behind the same interface |
| `src/tools.js` | Tool schemas and executors |
| `src/escalation.js` | Call chain state machine |
| `src/incidents.js` | Incident model, synthetic scenarios, thresholds, store |
| `src/prompt.js` | System prompt and spoken greetings |

`CallSession` knows nothing about sockets: it takes parsed messages and a `send` function. That is why the same code runs behind Twilio, in the terminal (`scripts/chat-cli.js`) and in tests.

## Two transports

`TRANSPORT=conversationrelay` (default) uses Twilio ConversationRelay; `TRANSPORT=mediastream` uses Twilio Media Streams with Deepgram speech. Both need an upgraded Twilio account (trial accounts block them). Both feed the same `CallSession`.

Media Streams details: Twilio sends caller audio as base64 mu-law frames; the adapter forwards them to Deepgram. Final transcripts become `prompt` messages. Reply text is cut into sentences; each sentence is synthesised (mu-law, no transcoding) and sent back followed by a `mark`. When Twilio echoes a mark, that sentence counts as heard. If Deepgram reports speech while audio is queued, the adapter sends `clear`, bumps an epoch so queued synthesis is dropped, and tells the session what was actually heard. After `end_call` the adapter waits for the last mark, then closes the stream so the TwiML falls through to `<Hangup/>`.

## Outbound call flow (with Media Streams, `/twiml/outbound` returns `<Connect><Stream>` instead)

1. An alarm arrives at `POST /api/incidents`. The server creates an incident and `Escalator.start()` calls contact 0 with `calls.create`, pointing `url` at `/twiml/outbound` and `statusCallback` at `/twilio/status`.
2. When the person answers, Twilio fetches `/twiml/outbound`. The server returns `<Connect><ConversationRelay …>` with the spoken greeting and the incident id as a custom parameter.
3. ConversationRelay opens `WS /ws` and sends `setup`. The session looks up the incident and contact.
4. Each caller utterance arrives as `prompt`. The session sends it to the model (Gemini by default) with the tool list, streaming. Text deltas are forwarded as `{type:"text", token, last:false}` so TTS starts immediately. Tool calls run between model rounds (up to 5). The turn ends with `{type:"text", token:"", last:true}`.
5. `end_call` sets a flag, and after the final token the session sends `{type:"end"}`. `src/relay.js` holds it until Twilio reports the agent has stopped speaking (with a time limit), so the goodbye is not cut off.
6. Twilio posts call status to `/twilio/status`. A no-answer, busy, failed, or a `completed` call on an unacknowledged incident makes the escalator call the next contact.

## Barge-in

- ConversationRelay sends `interrupt` with `utteranceUntilInterrupt`. The session aborts the in-flight model request and rewrites the last assistant message to the heard portion plus a marker, so the model does not assume the caller heard everything.
- If a new `prompt` arrives while a turn is still running, the old turn is aborted and a turn counter makes sure the stale turn can no longer emit speech.

## Escalation rules

- Only the status of the most recent call can advance the chain; late callbacks from earlier calls are ignored.
- Acknowledgement sets the incident to `acknowledged`, after which no further advancing happens, including when the acknowledged call later completes.
- If placing a call throws, the chain moves on. If it runs out, the incident is `unreached`.

## Security

- The ConversationRelay WebSocket handshake and Twilio webhooks are verified with `X-Twilio-Signature` unless `VALIDATE_TWILIO=false`.
- `POST /api/incidents` needs `x-api-key`. The public demo trigger needs a passcode, validates E.164 numbers, and is limited to 3 calls per IP and 30 in total per hour, so it cannot be used to spam arbitrary numbers.
- The prompt and tools only expose pseudonymous cohort codes and synthetic readings.
