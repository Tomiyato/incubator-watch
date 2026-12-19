export const DASHBOARD_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Incubator Watch</title>
<style>
  :root{color-scheme:light dark;--bg:#f6f7f9;--card:#fff;--ink:#14181f;--mute:#5b6472;--line:#dfe3ea;--acc:#0b6bcb;--bad:#c62828;--ok:#1b7f3b;--warn:#b26a00}
  @media (prefers-color-scheme:dark){:root{--bg:#10141a;--card:#181e27;--ink:#e8ecf2;--mute:#9aa4b2;--line:#2a3340;--acc:#5aa9ff;--bad:#ff7a7a;--ok:#5fd488;--warn:#ffb454}}
  *{box-sizing:border-box}body{margin:0;font:16px/1.5 system-ui,sans-serif;background:var(--bg);color:var(--ink)}
  main{max-width:880px;margin:0 auto;padding:24px 16px 64px}
  h1{font-size:1.4rem;margin:0 0 4px}p.sub{margin:0 0 20px;color:var(--mute)}
  .card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px;margin-bottom:16px}
  label{display:block;font-size:.85rem;color:var(--mute);margin:10px 0 4px}
  input,select,button{font:inherit;padding:10px 12px;border-radius:8px;border:1px solid var(--line);background:var(--bg);color:var(--ink);width:100%}
  button{background:var(--acc);color:#fff;border:0;font-weight:600;cursor:pointer;margin-top:14px}
  button:disabled{opacity:.6}
  .row{display:grid;grid-template-columns:1fr 1fr;gap:12px}@media(max-width:600px){.row{grid-template-columns:1fr}}
  .inc{border-left:4px solid var(--warn)}.inc.acknowledged{border-color:var(--ok)}.inc.unreached{border-color:var(--bad)}
  .badge{font-size:.75rem;padding:2px 8px;border-radius:99px;border:1px solid var(--line);color:var(--mute);margin-left:6px}
  ul{margin:8px 0 0;padding-left:18px;color:var(--mute);font-size:.9rem}
  li.caller{color:var(--ink)}li.agent{color:var(--acc)}
  #msg{margin-top:10px;font-size:.9rem}.err{color:var(--bad)}.good{color:var(--ok)}
  small{color:var(--mute)}
</style></head><body><main>
<h1>Incubator Watch</h1>
<p class="sub">A voice agent that phones the on-duty embryologist when an IVF incubator alarms. Research prototype, synthetic data only. Not for clinical use.</p>

<section class="card">
  <strong>Get a call from the agent</strong>
  <p class="sub" style="margin:4px 0 0">Enter your phone number. A simulated alarm fires and the agent calls you. Say "yes, this is Sam" to take it, ask for the readings or the affected cohorts, or say you cannot take it to hear it escalate.</p>
  <form id="f">
    <div class="row">
      <div><label for="to">Your phone (international format)</label><input id="to" required placeholder="+14155550123" inputmode="tel" autocomplete="tel"></div>
      <div><label for="pc">Passcode (from the testing instructions)</label><input id="pc" required type="password" autocomplete="off"></div>
    </div>
    <label for="sc">Scenario</label>
    <select id="sc">
      <option value="temp_drop">Temperature dropping</option>
      <option value="co2_high">Carbon dioxide above range</option>
      <option value="camera_gap">Time-lapse camera stopped</option>
      <option value="power_loss">Mains power lost</option>
    </select>
    <button id="go">Call me</button>
    <div id="msg" role="status"></div>
  </form>
</section>

<h2 style="font-size:1.1rem">Incidents</h2>
<div id="list"><small>No incidents yet.</small></div>

<script>
const $ = (id) => document.getElementById(id);
const fmt = (t) => new Date(t).toLocaleTimeString();
async function refresh(){
  const r = await fetch('/api/incidents'); const items = await r.json();
  $('list').innerHTML = items.length ? items.map(i => '<div class="card inc '+i.status+'"><strong>'+i.incubatorId+' · '+i.title+'</strong>'
    +'<span class="badge">'+i.status+(i.ackBy?' by '+i.ackBy:'')+'</span><span class="badge">'+i.severity+'</span>'
    +'<ul>'+i.log.map(l=>{const t=l.text.replace(/&/g,'&amp;').replace(/</g,'&lt;');
      const cls=t.startsWith('Caller:')?'caller':t.startsWith('Agent:')?'agent':'';
      return '<li class="'+cls+'">'+fmt(l.at)+' — '+t+'</li>';}).join('')+'</ul></div>').join('') : '<small>No incidents yet.</small>';
}
$('f').addEventListener('submit', async (e) => {
  e.preventDefault(); $('go').disabled = true; $('msg').textContent = 'Placing call…'; $('msg').className = '';
  const r = await fetch('/api/demo/call', {method:'POST', headers:{'content-type':'application/json'},
    body: JSON.stringify({to: $('to').value.trim(), passcode: $('pc').value, scenario: $('sc').value})});
  const j = await r.json();
  $('msg').textContent = r.ok ? 'Calling you now. Pick up!' : (j.error || 'Failed'); $('msg').className = r.ok ? 'good' : 'err';
  $('go').disabled = false; refresh();
});
refresh(); setInterval(refresh, 2000);
</script></main></body></html>`;
