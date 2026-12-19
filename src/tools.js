// Tools the voice agent can call. Definitions follow the Anthropic tool schema.
import { summarize, THRESHOLDS, classify } from './incidents.js';

export const TOOL_DEFS = [
  {
    name: 'get_incident',
    description: 'Current facts about the incident: incubator, problem, current value, allowed range, minutes since alarm, equipment note.',
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'get_recent_readings',
    description: 'Recent sensor readings for one metric, oldest to newest, with the minimum and maximum over the window.',
    input_schema: {
      type: 'object',
      properties: { metric: { type: 'string', enum: ['temp', 'co2'], description: 'Which sensor to read.' } },
      required: ['metric'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_affected_cohorts',
    description: 'Pseudonymous patient cohorts that were being cultured in this incubator. Codes only, no identities.',
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'acknowledge',
    description: 'Record that a named human has taken ownership of the incident. Stops the escalation chain.',
    input_schema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Name of the person taking ownership.' },
        note: { type: 'string', description: 'Optional short note, e.g. "on my way".' },
      },
      required: ['name'],
      additionalProperties: false,
    },
  },
  {
    name: 'escalate',
    description: 'Phone the next person in the escalation chain right now. Use when the current person cannot handle the incident.',
    input_schema: {
      type: 'object',
      properties: { reason: { type: 'string', description: 'Why, in a few words.' } },
      required: ['reason'],
      additionalProperties: false,
    },
  },
  {
    name: 'log_note',
    description: 'Add a free-text note to the incident log.',
    input_schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
  },
  {
    name: 'end_call',
    description: 'Hang up after your closing words. Only call when the conversation is finished.',
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
];

/**
 * Execute a tool. Returns a plain object that becomes the tool_result content.
 * ctx = { incident, escalator, store, session }
 */
export async function runTool(name, input, ctx) {
  const { incident, escalator, store } = ctx;
  if (!incident) return { error: 'There is no open incident on this line.' };
  switch (name) {
    case 'get_incident':
      return summarize(incident);
    case 'get_recent_readings': {
      const series = incident.readings?.[input.metric];
      if (!series) return { error: `No ${input.metric} data for this incubator.` };
      const values = series.map((p) => p.value);
      const t = THRESHOLDS[input.metric];
      return {
        metric: t.label,
        unit: t.unit,
        allowed_range: `${t.min} to ${t.max}`,
        oldest_minutes_ago: series[0].minutesAgo,
        first: series[0].value,
        latest: series[series.length - 1].value,
        min: Math.min(...values),
        max: Math.max(...values),
        state_now: classify(input.metric, series[series.length - 1].value),
        points: series.map((p) => `${p.minutesAgo} min ago: ${p.value}`),
      };
    }
    case 'list_affected_cohorts':
      return { cohorts: incident.cohorts.map((c) => ({ code: c.code, embryos: c.embryos, stage: c.stage })), note: 'Synthetic pseudonymous codes.' };
    case 'acknowledge': {
      const by = String(input.name || '').trim();
      if (!by) return { error: 'A name is required to acknowledge.' };
      escalator.acknowledge(incident, by, input.note);
      return { ok: true, acknowledged_by: by };
    }
    case 'escalate': {
      const result = await escalator.escalateFromCall(incident, String(input.reason || 'requested by caller'));
      return { ok: true, ...result };
    }
    case 'log_note':
      store.log(incident.id, `Note: ${String(input.text || '').slice(0, 500)}`);
      return { ok: true };
    case 'end_call':
      ctx.session.endAfterSpeech = true;
      return { ok: true };
    default:
      return { error: `Unknown tool ${name}` };
  }
}
