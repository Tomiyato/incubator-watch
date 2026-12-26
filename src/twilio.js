// Twilio glue: TwiML for ConversationRelay, outbound call placement, signature validation.
import twilio from 'twilio';

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function wsUrl(publicUrl) {
  return publicUrl.replace(/^http/, 'ws') + '/ws';
}

/** TwiML that connects the call to our WebSocket through ConversationRelay. */
export function relayTwiml({ config, greeting, params = {} }) {
  const { voice, publicUrl } = config;
  const parameters = Object.entries(params)
    .map(([k, v]) => `<Parameter name="${esc(k)}" value="${esc(v)}"/>`)
    .join('');
  return (
    `<?xml version="1.0" encoding="UTF-8"?><Response><Connect>` +
    `<ConversationRelay url="${esc(wsUrl(publicUrl))}" welcomeGreeting="${esc(greeting)}" ` +
    `ttsProvider="${esc(voice.ttsProvider)}" voice="${esc(voice.ttsVoice)}" ` +
    `transcriptionProvider="${esc(voice.sttProvider)}" language="en-US" ` +
    `interruptible="true" dtmfDetection="true" welcomeGreetingInterruptible="dtmf" ` +
    // Without this Twilio drops keypresses and words that arrive while the agent is talking.
    `reportInputDuringAgentSpeech="any" events="speaker-events">` +
    `${parameters}</ConversationRelay></Connect></Response>`
  );
}

/** TwiML for the Media Streams transport: a bidirectional stream, then hang up when it closes. */
export function streamTwiml({ config, params = {} }) {
  const parameters = Object.entries(params)
    .map(([k, v]) => `<Parameter name="${esc(k)}" value="${esc(v)}"/>`)
    .join('');
  const url = config.publicUrl.replace(/^http/, 'ws') + '/media';
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Connect><Stream url="${esc(url)}">${parameters}</Stream></Connect><Hangup/></Response>`;
}

export function sayTwiml(text) {
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Say>${esc(text)}</Say><Hangup/></Response>`;
}

/** Returns a placeCall function for the Escalator. Dry-run (logs only) without credentials. */
export function makePlaceCall(config) {
  const { accountSid, authToken, phoneNumber } = config.twilio;
  const live = accountSid && authToken && phoneNumber && config.publicUrl;
  const client = live ? twilio(accountSid, authToken) : null;

  return async ({ incident, contact, idx }) => {
    if (!client) {
      console.log(`[dry-run] would call ${contact.name} ${contact.phone} for ${incident.id} (set Twilio env vars to place real calls)`);
      return `DRYRUN-${incident.id}-${idx}`;
    }
    const q = new URLSearchParams({ incidentId: incident.id, idx: String(idx) });
    const call = await client.calls.create({
      to: contact.phone,
      from: phoneNumber,
      url: `${config.publicUrl}/twiml/outbound?${q}`,
      statusCallback: `${config.publicUrl}/twilio/status?${new URLSearchParams({ incidentId: incident.id })}`,
      statusCallbackEvent: ['completed', 'no-answer', 'busy', 'failed', 'canceled'],
      timeout: 25,
    });
    return call.sid;
  };
}

/** Verify X-Twilio-Signature. `params` is the parsed form body. */
export function signatureValid({ config, url, params, signature }) {
  if (!config.twilio.validateSignatures) return true;
  if (!config.twilio.authToken) return false;
  return twilio.validateRequest(config.twilio.authToken, signature || '', url, params);
}
