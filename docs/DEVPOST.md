# Devpost submission draft (English, edit before submitting)

**Project name:** Incubator Watch
**Track:** 1 · The Voice AI Agent
**Tagline:** An IVF incubator alarm that phones a human and does not stop until one answers for it.

## Text description

**What it does.** When an IVF incubator drifts out of range (temperature, CO2, camera stopped, power lost), Incubator Watch phones the on-duty embryologist. The agent states the problem in one sentence, then answers questions by voice: the trend, the affected pseudonymous cohorts, the equipment note. When the person says they are taking it, the agent records who, and stops. If they cannot, do not answer, or hang up without taking it, it phones the next person in the chain, and marks the incident unreached if nobody does.

**Who it is for.** Embryologists and lab managers running incubators around the clock, where a missed alarm at night can cost a patient cycle.

**How it uses Twilio.** Outbound calls via the Voice API. Twilio ConversationRelay handles speech recognition, text-to-speech, and turn-taking over a WebSocket. Claude replies as a token stream so speech starts early, and calls tools (readings, cohorts, acknowledge, escalate). Barge-in cancels the running turn and keeps only the heard text in history. Call-status callbacks drive the escalation chain. DTMF is a fallback: 1 takes the incident, 2 escalates.

**What makes it different.** It is not a support bot. It is a duty line with an outcome: a named human owns the incident. It is deliberately boundaried: the agent will not rank, select, or advise on embryos, and says so when asked.

**Reliability details.** If nobody in the chain answers, it waits and runs the whole chain again before declaring the incident unreached. A slow or failing model never leaves dead air: the caller hears a fallback and a keypad hint. Every call has a live transcript on the dashboard.

**What we learned / challenges.** Making interruptions safe (stale turns must never speak), and deciding which Twilio call status counts as "nobody took it".

**New vs existing work.** The voice agent, escalation, and everything in this repository were written during the submission period. It builds on domain ideas from my earlier IVF lab projects (embryort, second-look), which share no code with it.

**Data.** Synthetic only. Research prototype, not for clinical use.

## Testing instructions for judges

- Phone number to call (inbound, reads the latest open incident): `<TWILIO NUMBER>`
- Or open `<PUBLIC_URL>`, enter your phone number and passcode `<DEMO_PASSCODE>`, pick a scenario, press "Call me". The agent calls you within a few seconds.
- Things to try: "What's the trend?", "Who was in there?", "Which embryo is best?" (it declines), "I'm Sam, I'm taking it", or "I can't take this" (it escalates).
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
| 2:10 | Architecture diagram (README) | Twilio ConversationRelay, Claude streaming with tools, status callbacks |
| 2:40 | Who it is for, synthetic-data note | One line |

Avoid third-party logos and music. Upload as public on YouTube.

## Checklist before submitting

- [ ] Upgraded Twilio account, number bought, `.env` filled, tunnel or host with a stable URL
- [ ] Real call tested end to end with `LLM_MODE=claude` (not yet done)
- [ ] Voice and latency tuned, TTS voice chosen
- [ ] GitHub repo public, MIT license visible in About
- [ ] Video recorded and public on YouTube
- [ ] Submission form filled, phone number and passcode included
- [ ] Server stays up until judging ends (Feb 16, 2027)
