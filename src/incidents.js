// Incident model, synthetic scenarios, and an in-memory store.
// All data here is synthetic. Thresholds are teaching values, not clinical guidance.

export const THRESHOLDS = {
  temp: { min: 36.5, max: 37.5, unit: 'degrees Celsius', label: 'temperature' },
  co2: { min: 5.5, max: 6.5, unit: 'percent', label: 'carbon dioxide' },
  o2: { min: 4.5, max: 5.5, unit: 'percent', label: 'oxygen' },
};

export function classify(metric, value) {
  const t = THRESHOLDS[metric];
  if (!t || !Number.isFinite(value)) return 'unknown';
  if (value < t.min) return 'low';
  if (value > t.max) return 'high';
  return 'ok';
}

// "INC-03" -> "incubator three" so text-to-speech reads it naturally.
const WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'];
export function spokenIncubator(id) {
  const n = Number(String(id).replace(/\D/g, ''));
  return `incubator ${WORDS[n] ?? n}`;
}

const MIN = 60 * 1000;

function series(now, minutes, fn) {
  const out = [];
  for (let m = minutes; m >= 0; m -= 5) out.push({ minutesAgo: m, value: Number(fn(minutes - m).toFixed(2)) });
  return out;
}

// scenario -> builder of a synthetic incident body.
export const SCENARIOS = {
  temp_drop: {
    title: 'Temperature dropping',
    metric: 'temp',
    severity: 'high',
    build: (now) => ({
      value: 36.1,
      readings: {
        temp: series(now, 40, (i) => (i < 20 ? 37.0 : 37.0 - (i - 20) * 0.045)),
        co2: series(now, 40, () => 6.0),
      },
      note: 'Door-open pattern ruled out by the sensor; heater duty cycle is at maximum.',
    }),
  },
  co2_high: {
    title: 'Carbon dioxide above range',
    metric: 'co2',
    severity: 'high',
    build: (now) => ({
      value: 6.9,
      readings: {
        co2: series(now, 40, (i) => (i < 15 ? 6.0 : 6.0 + (i - 15) * 0.036)),
        temp: series(now, 40, () => 37.0),
      },
      note: 'Gas supply pressure reads normal. Possible regulator drift.',
    }),
  },
  camera_gap: {
    title: 'Time-lapse camera stopped capturing',
    metric: 'temp',
    severity: 'medium',
    build: (now) => ({
      value: 37.0,
      readings: { temp: series(now, 40, () => 37.0), co2: series(now, 40, () => 6.0) },
      note: 'No frame captured for 25 minutes. Temperature and gas are within range.',
    }),
  },
  power_loss: {
    title: 'Mains power lost, running on battery',
    metric: 'temp',
    severity: 'critical',
    build: (now) => ({
      value: 36.8,
      readings: {
        temp: series(now, 40, (i) => (i < 30 ? 37.0 : 37.0 - (i - 30) * 0.02)),
        co2: series(now, 40, () => 6.0),
      },
      note: 'Battery backup reports about forty minutes of runtime.',
    }),
  },
};

let counter = 0;

export function makeIncident({ scenario = 'temp_drop', incubatorId = 'INC-03', now = Date.now() } = {}) {
  const spec = SCENARIOS[scenario];
  if (!spec) throw new Error(`unknown scenario: ${scenario}`);
  const body = spec.build(now);
  counter += 1;
  return {
    id: `inc-${now.toString(36)}-${counter}`,
    scenario,
    incubatorId,
    title: spec.title,
    metric: spec.metric,
    severity: spec.severity,
    value: body.value,
    readings: body.readings,
    note: body.note,
    startedAt: now,
    status: 'open', // open | acknowledged | unreached | resolved
    ackBy: null,
    contactIdx: 0,
    calls: [], // { contact, callSid, status, at }
    log: [{ at: now, text: `Alarm raised on ${incubatorId}: ${spec.title}.` }],
    // Synthetic cohorts cultured in this incubator. Pseudonymous codes only.
    cohorts: [
      { code: 'P05', embryos: 6, stage: 'day 3' },
      { code: 'P11', embryos: 4, stage: 'day 5' },
    ],
  };
}

export class IncidentStore {
  constructor() {
    this.items = new Map();
  }
  add(incident) {
    this.items.set(incident.id, incident);
    return incident;
  }
  get(id) {
    return this.items.get(id) || null;
  }
  list() {
    return [...this.items.values()].sort((a, b) => b.startedAt - a.startedAt);
  }
  latestOpen() {
    return this.list().find((i) => i.status === 'open' || i.status === 'unreached') || null;
  }
  log(id, text, now = Date.now()) {
    const inc = this.get(id);
    if (inc) inc.log.push({ at: now, text });
  }
}

export function summarize(incident) {
  const t = THRESHOLDS[incident.metric];
  const range = t ? `${t.min} to ${t.max} ${t.unit}` : 'unknown';
  return {
    incident: incident.id,
    incubator: spokenIncubator(incident.incubatorId),
    problem: incident.title,
    severity: incident.severity,
    metric: t?.label,
    current_value: incident.value,
    unit: t?.unit,
    allowed_range: range,
    minutes_since_alarm: Math.round((Date.now() - incident.startedAt) / MIN),
    equipment_note: incident.note,
    status: incident.status,
  };
}
