# Devpost submission draft (English, edit before submitting)

**Project name:** Incubator Watch
**Track:** 1 · The Voice AI Agent
**Tagline:** An IVF incubator alarm that phones a human and does not stop until one answers for it.

## Text description

**What it does.** When an IVF incubator drifts out of range (temperature, CO2, camera stopped, power lost), Incubator Watch phones the on-duty embryologist. The agent states the problem in one sentence, then answers questions by voice: the trend, the affected pseudonymous cohorts, the equipment note. When the person says they are taking it, the agent records who, and stops. If they cannot, do not answer, or hang up without taking it, it phones the next person in the chain, and marks the incident unreached if nobody does.

**Who it is for.** Embryologists and lab managers running incubators around the clock, where a missed alarm at night can cost a patient cycle.

**How it uses Twilio.** Voice API for outbound alarm calls and a number callers can dial. Twilio Media Streams carry the call audio over a bidirectional WebSocket; Deepgram turns it into text and back into speech. Google Gemini replies as a token stream that is cut into sentences, so speech starts before the answer is finished, and calls tools (readings, cohorts, acknowledge, escalate). Barge-in uses Twilio `clear` and marks: queued audio is flushed, the running turn is cancelled, and history keeps only what Twilio confirmed was played. (A ConversationRelay transport is also included.) Call-status callbacks drive the escalation chain. DTMF is a fallback: 1 takes the incident, 2 escalates.

**What makes it different.** It is not a support bot. It is a duty line with an outcome: a named human owns the incident. It is deliberately boundaried: the agent will not rank, select, or advise on embryos, and says so when asked.

**Reliability details.** If nobody in the chain answers, it waits and runs the whole chain again before declaring the incident unreached. A slow or failing model never leaves dead air: the caller hears a fallback and a keypad hint. Every call has a live transcript on the dashboard.

**What we learned / challenges.** Making interruptions safe (stale turns must never speak), and deciding which Twilio call status counts as "nobody took it".

**New vs existing work.** The voice agent, escalation, and everything in this repository were written during the submission period. It builds on domain ideas from my earlier IVF lab projects (embryort, second-look), which share no code with it.

**Data.** Synthetic only. Research prototype, not for clinical use.

## Testing instructions for judges

- Phone number to call (inbound; if no alarm is open the system raises a simulated one, so there is always something to discuss): `<TWILIO NUMBER>`. The number is on a Twilio trial account, so callers hear a short trial announcement first.
- Outbound "Call me" on `<PUBLIC_URL>` works only for numbers verified on the trial account, so please use the inbound number. Dashboard with live transcript: `<PUBLIC_URL>`.
- Things to try: "What's the trend?", "Who was in there?", "Which embryo is best?" (it declines), "I'm Sam, I'm taking it", or "I can't take this" (it escalates).
- Please do not say real personal or patient details on the call: speech is processed by Deepgram and Google Gemini, and Google may use free-tier text to improve its products.
- Repo: `<GITHUB URL>` (MIT).

## Demo video script (under 3:00, live call in the first 10 seconds)

| Time | Show | Say |
|---|---|---|
| 0:00 | Phone ringing, answer on speaker. Agent greeting plays | (nothing, let the call speak) |
| 0:12 | Caller asks for the trend, then who was in the incubator | "Facts by voice, from tools, not guesses." |
| 0:35 | Interrupt the agent mid-sentence | "I can cut in any time." |
| 0:50 | Ask which embryo is best. Agent declines | "It reports, it never decides." |
| 1:05 | Say "I can't take this". Second phone rings, with the dashboard log visible | "Next person is called automatically." |
| 1:30 | Second person answers and takes it. Dashboard shows acknowledged | "Chain stops, and the log says who." |
| 1:50 | Second run: nobody answers. Dashboard goes to unreached after the chain runs out | "No silent failure." |
| 2:10 | Architecture diagram (README) | Twilio Media Streams, Deepgram speech, Gemini streaming with tools, status callbacks |
| 2:40 | Who it is for, synthetic-data note | One line |

Avoid third-party logos and music. Upload as public on YouTube.

## Checklist before submitting

- [ ] Free Twilio trial number, own phone verified, Deepgram key, `.env` filled, tunnel or host with a stable URL
- [ ] Ask on the Devpost page whether Twilio gives participants credit (not required)
- [ ] `npm run check` passes with real keys
- [ ] Real call tested end to end with `LLM_MODE=gemini` and Deepgram (text conversation with Gemini tested; the call itself not yet)
- [ ] Voice and latency tuned, TTS voice chosen
- [ ] GitHub repo public, MIT license visible in About
- [ ] Decide on the paid Gemini tier for the judging period (Google requires it for users in the EEA, UK, Switzerland)
- [ ] Video recorded and public on YouTube
- [ ] Submission form filled, phone number and passcode included
- [ ] Server stays up until judging ends (Feb 16, 2027)
