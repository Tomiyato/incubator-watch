// ConversationRelay plays our text after we have sent it, so ending the session right behind the last
// token can cut the goodbye off. Hold "end" until Twilio says the agent stopped speaking, and never
// longer than the sentence could plausibly take.
export function holdEndUntilSpoken(send, { msPerChar = 75, marginMs = 1000, settleMs = 300, maxMs = 20_000 } = {}) {
  let chars = 0;
  let replyDone = false;
  let pending = null; // {message, timer}

  const flush = () => {
    if (!pending) return;
    const { message, timer } = pending;
    clearTimeout(timer);
    pending = null;
    send(message);
  };

  return {
    send(m) {
      if (m.type === 'text') {
        if (replyDone) chars = 0;
        chars += m.token.length;
        replyDone = m.last === true;
        return send(m);
      }
      if (m.type !== 'end') return send(m);
      pending = { message: m, timer: setTimeout(flush, Math.min(maxMs, marginMs + chars * msPerChar)) };
    },
    /** Feed every message from Twilio through here. */
    received(m) {
      if (pending && m.type === 'info' && m.name === 'agentSpeaking' && m.value === 'off') {
        clearTimeout(pending.timer);
        pending.timer = setTimeout(flush, settleMs);
      }
    },
    close() {
      clearTimeout(pending?.timer);
      pending = null;
    },
  };
}
