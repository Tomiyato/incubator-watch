// LLM adapters. All expose: stream({system, messages, tools, signal, onText}) -> {content, stop_reason}
// `content` is an array of Anthropic-style blocks (text / tool_use).
import Anthropic from '@anthropic-ai/sdk';
import { GeminiLLM } from './gemini.js';

export function createLLM(config) {
  if (config.llmMode === 'mock') return new MockLLM();
  if (config.llmMode === 'gemini') {
    if (!config.gemini.apiKey) throw new Error('LLM_MODE=gemini needs GEMINI_API_KEY (or set LLM_MODE=mock).');
    return new GeminiLLM(config.gemini);
  }
  if (config.llmMode !== 'claude') throw new Error(`Unknown LLM_MODE "${config.llmMode}": use gemini, claude or mock.`);
  if (!config.anthropicApiKey) throw new Error('LLM_MODE=claude needs ANTHROPIC_API_KEY (or set LLM_MODE=mock).');
  return new ClaudeLLM(config);
}

export class ClaudeLLM {
  constructor({ anthropicApiKey, model, effort = 'low', baseURL }) {
    this.client = new Anthropic({ apiKey: anthropicApiKey, ...(baseURL && { baseURL }) });
    this.model = model;
    this.effort = effort;
  }

  async stream({ system, messages, tools, signal, onText }) {
    const stream = this.client.messages.stream(
      // max_tokens covers thinking as well as speech, and this model always may think: a tight limit
      // could be used up before a single word is spoken. The prompt keeps replies short instead.
      { model: this.model, max_tokens: 2000, output_config: { effort: this.effort }, system, messages, tools },
      { signal },
    );
    stream.on('text', (delta) => onText(delta));
    const final = await stream.finalMessage();
    return { content: final.content, stop_reason: final.stop_reason };
  }
}

// ---------------------------------------------------------------------------
// MockLLM: a small rule-based stand-in so the whole pipeline (tools, escalation,
// barge-in, Twilio protocol) can be tested and demoed offline with no API key.
// ---------------------------------------------------------------------------
export class MockLLM {
  async stream({ messages, onText, signal }) {
    if (signal?.aborted) throw new DOMException('aborted', 'AbortError');
    const last = messages[messages.length - 1];
    const blocks = [];

    if (last.role === 'user' && Array.isArray(last.content) && last.content[0]?.type === 'tool_result') {
      const text = this.#afterTools(messages);
      blocks.push({ type: 'text', text });
      await this.#emit(text, onText, signal);
      return { content: blocks, stop_reason: 'end_turn' };
    }

    const said = String(typeof last.content === 'string' ? last.content : '').toLowerCase();
    const tool = (name, input = {}) => ({ type: 'tool_use', id: `mock_${name}_${messages.length}`, name, input });
    let lead = '';
    let calls = [];

    if (/embryo|which one|select|discard|transfer|rank|best/.test(said)) {
      lead = 'That choice belongs to the embryologist, so I will not weigh in. I can read you the incubator facts instead.';
    } else if (/can.?t|cannot|not available|someone else|next person|escalate|not me/.test(said)) {
      calls = [tool('escalate', { reason: 'caller cannot take the incident' })];
    } else if (/cohort|patient|affected|who was in/.test(said)) {
      calls = [tool('list_affected_cohorts')];
    } else if (/trend|reading|history|how long|temperature|carbon|co2/.test(said)) {
      calls = [tool('get_recent_readings', { metric: /co2|carbon/.test(said) ? 'co2' : 'temp' })];
    } else if (/what|status|detail|tell me|again|repeat/.test(said)) {
      calls = [tool('get_incident')];
    } else if (/bye|that.?s all|thanks|thank you|done/.test(said)) {
      lead = 'Goodbye, and thank you.';
      calls = [tool('end_call')];
    } else if (/yes|yeah|take it|i.?ll|i will|on my way|got it|ok|okay|sure|my name/.test(said)) {
      const name = (said.match(/(?:i am|i'm|this is|name is)\s+([a-z]+)/) || [])[1];
      calls = [tool('acknowledge', { name: name ? name[0].toUpperCase() + name.slice(1) : 'on-duty staff', note: said.slice(0, 80) })];
    } else {
      lead = 'Sorry, I did not catch that. Can you say it again in a few words?';
    }

    if (lead) {
      blocks.push({ type: 'text', text: lead });
      await this.#emit(lead, onText, signal);
    }
    blocks.push(...calls);
    return { content: blocks, stop_reason: calls.length ? 'tool_use' : 'end_turn' };
  }

  #afterTools(messages) {
    const results = messages[messages.length - 1].content.map((b) => safeParse(b.content));
    const r = results[0] || {};
    if (r.error) return `Sorry, I could not do that: ${r.error}`;
    if (r.acknowledged_by) return `Thank you ${r.acknowledged_by}. You own this incident now, and I have stopped calling others.`;
    if (r.escalated_to) return `Done. I am phoning ${r.escalated_to}, the ${r.role}, now.`;
    if (r.escalated_to === null) return 'There is nobody further in the call chain. Please stay on this incident.';
    if (r.cohorts) return `Cohorts in this incubator: ${r.cohorts.map((c) => `${c.code}, ${c.embryos} embryos at ${c.stage}`).join('; ')}.`;
    if (r.latest !== undefined) return `${cap(r.metric)} started at ${r.first}, now ${r.latest} ${r.unit}. Allowed range is ${r.allowed_range}.`;
    if (r.current_value !== undefined) return `${cap(r.incubator)}: ${r.problem}. ${r.metric} is ${r.current_value} ${r.unit}, allowed ${r.allowed_range}. ${r.equipment_note}`;
    return ''; // plain ok (log_note, end_call): nothing more to say
  }

  async #emit(text, onText, signal) {
    for (const word of text.split(/(?<=\s)/)) {
      if (signal?.aborted) throw new DOMException('aborted', 'AbortError');
      onText(word);
      await new Promise((r) => setTimeout(r, 0));
    }
  }
}

const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);
function safeParse(s) {
  try {
    return typeof s === 'string' ? JSON.parse(s) : s;
  } catch {
    return {};
  }
}
