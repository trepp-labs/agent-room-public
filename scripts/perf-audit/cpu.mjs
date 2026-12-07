// usage: node scripts/perf-audit/cpu.mjs <server-pid> <port> [requests]   (Linux: reads /proc)
// Server CPU per request: /proc/<pid>/stat utime+stime delta over N sequential keep-alive GETs.
import fs from 'node:fs'; import http from 'node:http';
const [pid, port, n = 200] = process.argv.slice(2).map((v, i) => i === 2 ? Number(v) : v);
const tick = 1000 / 100; // CLK_TCK=100
const cpu = () => { const f = fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' '); return (Number(f[11]) + Number(f[12])) * tick; };
const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
const get = (p) => new Promise((res, rej) => http.get({ host: '127.0.0.1', port, path: p, agent }, (r) => { let b = 0; r.on('data', (c) => b += c.length); r.on('end', () => res(b)); }).on('error', rej));
const paths = ['/', '/api/home', '/api/house-glance', '/api/chats', '/api/chats/11111111-1111-4111-8111-111111111111', '/api/house', '/api/agents/grok/inbox', '/ui/app.js'];
const rows = [];
for (const p of paths) {
  for (let i = 0; i < 10; i++) await get(p);
  const c0 = cpu(); const t0 = performance.now(); let bytes = 0;
  for (let i = 0; i < n; i++) bytes = await get(p);
  rows.push({ path: p, cpuMsPerReq: +((cpu() - c0) / n).toFixed(2), wallMsPerReq: +((performance.now() - t0) / n).toFixed(2), bytes });
}
console.table(rows); fs.writeFileSync(process.env.OUT || '/dev/null', JSON.stringify(rows, null, 2)); agent.destroy();
