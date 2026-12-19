// Raise an incident on a running server, like an incubator controller would.
//   npm run simulate -- temp_drop [incubatorId]
const [scenario = 'temp_drop', incubatorId = 'INC-03'] = process.argv.slice(2);
const base = process.env.PUBLIC_URL || `http://localhost:${process.env.PORT || 8080}`;

const res = await fetch(`${base}/api/incidents`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-api-key': process.env.INCIDENT_API_KEY || '' },
  body: JSON.stringify({ scenario, incubatorId }),
});
console.log(res.status, JSON.stringify(await res.json(), null, 2));
