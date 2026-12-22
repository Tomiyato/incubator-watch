// Google Gemini over its REST API (streamGenerateContent). Same interface as the other adapters:
// history is kept as Anthropic-style blocks and translated here in both directions.
//
// Gemini signs its reasoning (`thoughtSignature`). A function call sent back without its signature
// is rejected, so each block remembers the signature of the part it came from.
const BASE_URL = 'https://generativelanguage.googleapis.com';
const LOCAL_ID = 'local_'; // ids we made up because the API sent none

export class GeminiLLM {
  constructor({ apiKey, model, fallbackModel = '', thinking = '', baseURL = BASE_URL, hedgeMs = 1200 }) {
    Object.assign(this, { apiKey, model, fallbackModel, thinking, baseURL, hedgeMs });
  }

  async stream({ system, messages, tools = [], signal, onText }) {
    const body = {
      systemInstruction: { parts: [{ text: system }] },
      contents: toContents(messages),
      generationConfig: {
        maxOutputTokens: 2000, // covers thinking as well as speech; the prompt keeps replies short
        ...(this.thinking && { thinkingConfig: { thinkingLevel: this.thinking } }),
      },
    };
    if (tools.length) {
      body.tools = [{ functionDeclarations: tools.map((t) => ({ name: t.name, description: t.description, parametersJsonSchema: t.input_schema })) }];
    }

    const res = await this.#open(body, signal);
    const content = [];
    let finish = '';
    for await (const chunk of sse(res.body)) {
      if (chunk.error) throw new Error(`Gemini: ${chunk.error.message}`);
      if (chunk.promptFeedback?.blockReason) finish = chunk.promptFeedback.blockReason;
      const candidate = chunk.candidates?.[0];
      if (candidate?.finishReason) finish = candidate.finishReason;
      for (const part of candidate?.content?.parts || []) {
        addPart(content, part);
        if (part.text && !part.thought) onText(part.text);
      }
    }
    return { content, stop_reason: stopReason(finish, content) };
  }

  // The free tier usually answers in half a second but sometimes hangs for ten, or returns 503, which is
  // unusable on a phone call. So if there is no answer within hedgeMs, or an error, the next attempt starts
  // alongside, on the backup model first. The first attempt to answer wins and the others are cancelled.
  async #open(body, signal) {
    const plan = this.fallbackModel ? [this.model, this.fallbackModel, this.model] : [this.model, this.model];
    const errors = [];
    const running = new Map(); // AbortController -> hedge timer
    return new Promise((resolve, reject) => {
      let next = 0;
      let settled = false;
      const launch = () => {
        if (settled || next >= plan.length) return;
        const model = plan[next++];
        const own = new AbortController();
        const timer = setTimeout(launch, this.hedgeMs);
        running.set(own, timer);
        this.#post(model, body, signal ? AbortSignal.any([signal, own.signal]) : own.signal).then(
          (res) => {
            if (settled) return;
            settled = true;
            for (const [other, t] of running) {
              clearTimeout(t);
              if (other !== own) other.abort();
            }
            resolve(res);
          },
          (err) => {
            clearTimeout(timer);
            running.delete(own);
            if (settled) return;
            errors.push(err);
            if (signal?.aborted || (next >= plan.length && running.size === 0)) {
              settled = true;
              for (const t of running.values()) clearTimeout(t);
              return reject(signal?.aborted ? signal.reason : errors[0]);
            }
            launch();
          },
        );
      };
      launch();
    });
  }

  async #post(model, body, signal) {
    const res = await fetch(`${this.baseURL}/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': this.apiKey },
      body: JSON.stringify(body),
      signal,
    });
    if (res.ok) return res;
    const text = await res.text();
    let message = text;
    try {
      message = JSON.parse(text).error.message;
    } catch {
      /* not JSON */
    }
    throw new Error(`Gemini ${res.status} (${model}): ${String(message).slice(0, 300)}`);
  }
}

function addPart(content, part) {
  if (part.thought) return; // reasoning summary, never spoken
  const signature = part.thoughtSignature;
  if (part.functionCall) {
    const { id, name, args } = part.functionCall;
    content.push({ type: 'tool_use', id: id || `${LOCAL_ID}${crypto.randomUUID()}`, name, input: args || {}, signature });
  } else if (typeof part.text === 'string' && (part.text || signature)) {
    const last = content.at(-1);
    // Join streamed pieces, but never across a signature: signed parts must go back as they came.
    if (last?.type === 'text' && !last.signature && !signature) last.text += part.text;
    else content.push({ type: 'text', text: part.text, signature });
  }
}

function stopReason(finish, content) {
  if (finish === 'MAX_TOKENS') return 'max_tokens';
  if (content.some((b) => b.type === 'tool_use')) return 'tool_use';
  return finish === 'STOP' ? 'end_turn' : finish.toLowerCase() || 'incomplete';
}

function toContents(messages) {
  const names = new Map(); // tool_use id -> function name, which Gemini wants on the result as well
  const realId = (id) => (id.startsWith(LOCAL_ID) ? {} : { id });
  return messages.map(({ role, content }) => ({
    role: role === 'assistant' ? 'model' : 'user',
    parts: (typeof content === 'string' ? [{ type: 'text', text: content }] : content).map((b) => {
      const signed = b.signature ? { thoughtSignature: b.signature } : {};
      if (b.type === 'tool_use') {
        names.set(b.id, b.name);
        return { functionCall: { ...realId(b.id), name: b.name, args: b.input }, ...signed };
      }
      if (b.type === 'tool_result') {
        return { functionResponse: { ...realId(b.tool_use_id), name: names.get(b.tool_use_id), response: JSON.parse(b.content) } };
      }
      return { text: b.text, ...signed };
    }),
  }));
}

/** Yield the JSON payload of each server-sent event. */
async function* sse(stream) {
  const decoder = new TextDecoder();
  let buffer = '';
  const parse = (line) => (line.startsWith('data:') ? JSON.parse(line.slice(5)) : null);
  for await (const bytes of stream) {
    buffer += decoder.decode(bytes, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop();
    for (const line of lines) {
      const event = parse(line);
      if (event) yield event;
    }
  }
  const event = parse(buffer.trim());
  if (event) yield event;
}
