/*
 * Load test: fire N requests over S seconds at the API and report how it coped.
 *
 * Run it INSIDE the api container, so it talks to the server directly (no Cloudflare, no Caddy) and nothing has to be
 * installed:
 *
 *   docker exec -i billing-api node - <path> <host> <total> <seconds> < scripts/loadtest.cjs
 *
 *   path     what to request, e.g. /healthz, /api/public/brand, /hotspot/login
 *   host     the site it is for, e.g. clever.vibelink.tech (decides which ISP a public page belongs to)
 *   total    how many requests (default 10000)
 *   seconds  over how long (default 30)
 *
 * Read-only: only GET requests to public pages. Requests are spread over 250 made-up visitor addresses (TEST-NET,
 * 203.0.113.x / 198.51.100.x), so the per-address flood limit sees many visitors, as it would in real life, rather
 * than one address being turned away after its first 6,000.
 */
const http = require('http');

const [path = '/healthz', host = 'localhost', totalArg = '10000', secondsArg = '30'] = process.argv.slice(2);
const total = Math.max(1, Number(totalArg) || 10000);
const seconds = Math.max(1, Number(secondsArg) || 30);
const MAX_IN_FLIGHT = 800;
const agent = new http.Agent({ keepAlive: true, maxSockets: MAX_IN_FLIGHT });
const visitor = (i) => (i % 2 ? `203.0.113.${(i % 125) + 1}` : `198.51.100.${(i % 125) + 1}`);

const times = [];
const status = new Map();
let errors = 0;
let firstError = null;
let inFlight = 0;
let maxInFlight = 0;

function one(i) {
  return new Promise((resolve) => {
    const t0 = process.hrtime.bigint();
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    const req = http.request({
      host: '127.0.0.1', port: Number(process.env.PORT) || 8080, path, method: 'GET', agent,
      headers: { Host: host, 'X-Forwarded-For': visitor(i), 'X-Forwarded-Proto': 'https', 'User-Agent': 'vibelink-loadtest' },
      timeout: 30000,
    }, (res) => {
      res.resume();
      res.on('end', () => {
        times.push(Number(process.hrtime.bigint() - t0) / 1e6);
        status.set(res.statusCode, (status.get(res.statusCode) ?? 0) + 1);
        inFlight -= 1;
        resolve();
      });
    });
    req.on('timeout', () => req.destroy(new Error('no answer in 30 s')));
    req.on('error', (e) => { errors += 1; firstError ??= e.message; inFlight -= 1; resolve(); });
    req.end();
  });
}

(async () => {
  console.log(`Sending ${total} x GET ${path} (Host: ${host}) over ${seconds}s = ${Math.round(total / seconds)} per second...`);
  const start = Date.now();
  const gap = (seconds * 1000) / total;
  const all = [];
  let late = 0;
  for (let i = 0; i < total; i++) {
    const due = start + i * gap;
    const wait = due - Date.now();
    if (wait > 1) await new Promise((r) => setTimeout(r, wait));
    while (inFlight >= MAX_IN_FLIGHT) await new Promise((r) => setTimeout(r, 2));
    if (Date.now() - due > 1000) late += 1;
    all.push(one(i));
  }
  const sentIn = (Date.now() - start) / 1000;
  await Promise.all(all);
  const doneIn = (Date.now() - start) / 1000;

  times.sort((a, b) => a - b);
  const pct = (p) => (times.length ? times[Math.min(times.length - 1, Math.floor((p / 100) * times.length))].toFixed(0) : '-');
  const ok = [...status].filter(([c]) => c >= 200 && c < 400).reduce((n, [, v]) => n + v, 0);
  console.log('');
  console.log(`All sent in        ${sentIn.toFixed(1)} s${late ? ` (${late} went out over 1 s late: the server was not keeping up)` : ''}`);
  console.log(`All answered in    ${doneIn.toFixed(1)} s  (${Math.round(total / doneIn)} per second overall)`);
  console.log(`Answered OK        ${ok} of ${total} (${((ok / total) * 100).toFixed(1)}%)`);
  console.log(`By status          ${[...status].sort((a, b) => a[0] - b[0]).map(([c, n]) => `${c}: ${n}`).join(', ') || '-'}`);
  console.log(`Failed to connect  ${errors}${firstError ? ` (first: ${firstError})` : ''}`);
  console.log(`Response time ms   median ${pct(50)}, 95% under ${pct(95)}, 99% under ${pct(99)}, slowest ${times.length ? times[times.length - 1].toFixed(0) : '-'}`);
  console.log(`Most at once       ${maxInFlight} requests waiting at the same time`);
  agent.destroy();
})();
