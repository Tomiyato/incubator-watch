// Central configuration, read once from environment variables.

function parseContacts(raw) {
  if (!raw) return [];
  try {
    const list = JSON.parse(raw);
    if (!Array.isArray(list)) throw new Error('not an array');
    return list.filter((c) => c && c.name && c.phone);
  } catch (err) {
    console.error(`ESCALATION_CONTACTS is not valid JSON: ${err.message}`);
    return [];
  }
}

export function loadConfig(env = process.env) {
  return {
    port: Number(env.PORT || 8080),
    // Render tells the service its own address, so PUBLIC_URL is only needed elsewhere.
    publicUrl: (env.PUBLIC_URL || env.RENDER_EXTERNAL_URL || '').replace(/\/+$/, ''),
    // Behind a hosting proxy the caller's address is in X-Forwarded-For.
    trustProxy: Boolean(env.RENDER) || env.TRUST_PROXY === 'true',
    twilio: {
      accountSid: env.TWILIO_ACCOUNT_SID || '',
      authToken: env.TWILIO_AUTH_TOKEN || '',
      phoneNumber: env.TWILIO_PHONE_NUMBER || '',
      validateSignatures: env.VALIDATE_TWILIO !== 'false',
    },
    // "conversationrelay" (default): Twilio ConversationRelay handles speech.
    // "mediastream": Twilio Media Streams + our own Deepgram speech.
    // Both need an upgraded Twilio account.
    transport: env.TRANSPORT === 'mediastream' ? 'mediastream' : 'conversationrelay',
    deepgram: {
      apiKey: env.DEEPGRAM_API_KEY || '',
      sttModel: env.DEEPGRAM_STT_MODEL || 'nova-3',
      ttsModel: env.DEEPGRAM_TTS_MODEL || 'aura-2-thalia-en',
    },
    // When someone calls in and nothing is open, raise a simulated alarm so there is always something to talk about.
    autoDemoIncident: env.AUTO_DEMO_INCIDENT !== 'false',
    llmMode: env.LLM_MODE || (env.GEMINI_API_KEY ? 'gemini' : env.ANTHROPIC_API_KEY ? 'claude' : 'mock'),
    gemini: {
      apiKey: env.GEMINI_API_KEY || '',
      model: env.GEMINI_MODEL || 'gemini-3.1-flash-lite',
      // Asked as well when the main model is slow, overloaded or out of quota. Empty string turns it off.
      fallbackModel: env.GEMINI_FALLBACK_MODEL ?? 'gemini-3.5-flash-lite',
      thinking: env.GEMINI_THINKING || '',
    },
    anthropicApiKey: env.ANTHROPIC_API_KEY || '',
    model: env.CLAUDE_MODEL || 'claude-sonnet-5-6',
    // Low effort keeps thinking, and so the pause before the agent speaks, short.
    effort: env.CLAUDE_EFFORT || 'low',
    contacts: parseContacts(env.ESCALATION_CONTACTS),
    escalationRounds: Math.max(1, Number(env.ESCALATION_ROUNDS || 2)),
    retryDelayMs: Number(env.ESCALATION_RETRY_DELAY_MS || 120_000),
    llmTimeoutMs: Number(env.LLM_TIMEOUT_MS || 20_000),
    incidentApiKey: env.INCIDENT_API_KEY || '',
    demoPasscode: env.DEMO_PASSCODE || '',
    voice: {
      ttsProvider: env.TTS_PROVIDER || 'ElevenLabs',
      ttsVoice: env.TTS_VOICE || 'UgBBYS2sOqTuMpoF3BR0',
      sttProvider: env.STT_PROVIDER || 'Deepgram',
    },
  };
}
