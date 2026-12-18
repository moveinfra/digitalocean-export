import { start, APP_ID } from './fake-api.mjs';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
const srv = await start();
const p = spawn('node', ['mcp.mjs'], { env: { ...process.env, DIGITALOCEAN_API_URL: `http://127.0.0.1:${srv.address().port}`, DIGITALOCEAN_TOKEN: 't', HOME: '/nonexistent', XDG_CONFIG_HOME: '/nonexistent' } });
let buf = ''; const got = {};
p.stdout.on('data', (d) => { buf += d; for (const l of buf.split('\n').slice(0, -1)) { const j = JSON.parse(l); got[j.id] = j; } buf = buf.split('\n').pop(); });
const send = (o) => p.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n');
send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
send({ method: 'notifications/initialized' });
send({ id: 2, method: 'tools/list' });
send({ id: 3, method: 'tools/call', params: { name: 'digitalocean_projects', arguments: {} } });
send({ id: 4, method: 'tools/call', params: { name: 'digitalocean_inventory', arguments: { projectId: 'shop' } } });
send({ id: 5, method: 'tools/call', params: { name: 'digitalocean_compose', arguments: { projectId: APP_ID } } });
send({ id: 6, method: 'tools/call', params: { name: 'digitalocean_terraform', arguments: { projectId: 'shop' } } });
await new Promise((r) => setTimeout(r, 4000));
try {
  console.log('tools:', got[2].result.tools.map((t) => t.name).join(', '));
  assert.equal(got[2].result.tools.length, 4);
  for (const id of [3, 4, 5, 6]) {
    const t = got[id].result.content[0].text;
    const leak = /FAKE0secret0value0for0tests|hunter2|FAKE0dbpass0for0tests0only|abcdef0123456789|EV\[1:/.test(t);
    console.log(id, got[id].result.isError ? 'ERROR ' + t : `ok ${t.length} chars, leaks secret: ${leak}`);
    assert.ok(!got[id].result.isError, t);
    assert.ok(!leak, `secret in answer ${id}`);
  }
  console.log('mcp: all checks passed');
} finally {
  p.kill(); srv.close();
}
