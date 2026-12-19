// Escalation chain: call contact 0; if the call goes unanswered, fails, or ends
// without an acknowledgement, call the next contact. Stops once a human acknowledges.

const FAILED = new Set(['no-answer', 'busy', 'failed', 'canceled']);

export class Escalator {
  /**
   * @param {object} opts
   * @param {import('./incidents.js').IncidentStore} opts.store
   * @param {Array<{name:string, role?:string, phone:string}>} opts.contacts
   * @param {(args:{incident:object, contact:object, idx:number}) => Promise<string|null>} opts.placeCall
   *        returns the callSid (or null in dry-run mode)
   */
  constructor({ store, contacts, placeCall, rounds = 1, retryDelayMs = 120_000, schedule = setTimeout }) {
    this.store = store;
    this.contacts = contacts;
    this.placeCall = placeCall;
    this.rounds = rounds; // how many times to walk the whole chain before giving up
    this.retryDelayMs = retryDelayMs;
    this.schedule = schedule;
  }

  contactFor(incident) {
    return incident.contacts?.[incident.contactIdx] ?? this.contacts[incident.contactIdx] ?? null;
  }

  chain(incident) {
    return incident.contacts ?? this.contacts;
  }

  /** Begin calling for a new incident. */
  async start(incident, { contacts, rounds } = {}) {
    if (contacts) incident.contacts = contacts; // per-incident override (demo "call me" flow)
    if (rounds) incident.maxRounds = rounds;
    incident.contactIdx = 0;
    return this.#callCurrent(incident);
  }

  async #callCurrent(incident) {
    const chain = this.chain(incident);
    const contact = chain[incident.contactIdx];
    if (!contact) {
      incident.round = incident.round || 1;
      const maxRounds = incident.maxRounds ?? this.rounds;
      if (incident.round < maxRounds && chain.length > 0) {
        incident.round += 1;
        this.store.log(incident.id, `Chain exhausted. Starting round ${incident.round} of ${maxRounds} in ${Math.round(this.retryDelayMs / 1000)}s.`);
        const timer = this.schedule(() => {
          if (incident.status !== 'open') return;
          incident.contactIdx = 0;
          this.#callCurrent(incident).catch((err) => this.store.log(incident.id, `Retry failed: ${err.message}`));
        }, this.retryDelayMs);
        timer?.unref?.();
        return null;
      }
      incident.status = 'unreached';
      this.store.log(incident.id, 'Escalation chain exhausted. Nobody acknowledged.');
      return null;
    }
    try {
      const callSid = await this.placeCall({ incident, contact, idx: incident.contactIdx });
      incident.calls.push({ contact: contact.name, callSid, status: 'initiated', at: Date.now() });
      this.store.log(incident.id, `Calling ${contact.name} (${contact.role || 'contact'}).`);
      return callSid;
    } catch (err) {
      this.store.log(incident.id, `Could not call ${contact.name}: ${err.message}`);
      return this.advance(incident, 'call placement failed');
    }
  }

  /** Move to the next contact and call them. */
  async advance(incident, reason) {
    if (incident.status === 'acknowledged' || incident.status === 'resolved') return null;
    this.store.log(incident.id, `Escalating: ${reason}.`);
    incident.contactIdx += 1;
    return this.#callCurrent(incident);
  }

  /** Called by the agent's escalate tool while a call is live. */
  async escalateFromCall(incident, reason) {
    const next = this.chain(incident)[incident.contactIdx + 1];
    if (!next) {
      // Do not advance: the person on this call is the last one, so keep them as the owner.
      this.store.log(incident.id, `Escalation requested (${reason}) but nobody is left in the chain.`);
      return { escalated_to: null, note: 'No further contacts. The caller is the last person in the chain.' };
    }
    await this.advance(incident, reason);
    return { escalated_to: next.name, role: next.role || 'contact' };
  }

  acknowledge(incident, by, note) {
    incident.status = 'acknowledged';
    incident.ackBy = by;
    this.store.log(incident.id, `Acknowledged by ${by}${note ? `: ${note}` : ''}.`);
  }

  /** Twilio status callback for a call placed by this chain. */
  async onCallStatus(incidentId, callSid, status) {
    const incident = this.store.get(incidentId);
    if (!incident) return;
    const call = incident.calls.find((c) => c.callSid === callSid);
    if (call) call.status = status;
    // Only react to the call that belongs to the contact we are currently on.
    const current = incident.calls[incident.calls.length - 1];
    if (!current || current.callSid !== callSid) return;
    if (incident.contactIdx >= this.chain(incident).length) return; // already past the end of the chain
    if (FAILED.has(status)) {
      await this.advance(incident, `${current.contact} did not answer (${status})`);
    } else if (status === 'completed' && incident.status === 'open') {
      await this.advance(incident, `${current.contact} hung up without acknowledging`);
    }
  }
}
