/**
 * Bundled-entry smoke test: spawns dist/bin.js over stdio and drives a real
 * MCP handshake (initialize -> tools/list -> health call). Unit tests never
 * exercise the esbuild bundle, so this is part of npm run build and catches
 * bundling breakage (e.g. dynamic-require failures in CJS deps like
 * @grpc/grpc-js) before a fresh clone ships a dead server.
 */
import { spawn } from 'node:child_process';

const child = spawn('node', ['dist/bin.js'], { stdio: ['pipe', 'pipe', 'pipe'] });
const timeout = setTimeout(() => {
  console.error('verify-build: server did not answer within 15s');
  child.kill('SIGKILL');
  process.exit(1);
}, 15000);

let buffer = '';
const pending = new Map();
child.stdout.on('data', (chunk) => {
  buffer += chunk.toString('utf8');
  let newlineIndex;
  while ((newlineIndex = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, newlineIndex).trim();
    buffer = buffer.slice(newlineIndex + 1);
    if (!line) continue;
    try {
      const message = JSON.parse(line);
      if (message.id !== undefined && pending.has(message.id)) {
        pending.get(message.id)(message);
        pending.delete(message.id);
      }
    } catch {
      // Non-JSON output is never expected; keep scanning.
    }
  }
});
child.stderr.on('data', (chunk) => process.stderr.write(`[bin] ${chunk}`));

function request(id, method, params) {
  return new Promise((resolve, reject) => {
    pending.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    setTimeout(() => reject(new Error(`no response for ${method}`)), 10000).unref?.();
  });
}

try {
  const init = await request(1, 'initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'verify-build', version: '0.0.0' },
  });
  if (!init.result) throw new Error(`initialize failed: ${JSON.stringify(init)}`);
  const list = await request(2, 'tools/list', {});
  const names = (list.result?.tools ?? []).map((tool) => tool.name);
  if (!names.includes('health')) throw new Error(`tools/list missing health: ${names.join(', ')}`);
  const health = await request(3, 'tools/call', { name: 'health', arguments: {} });
  const text = health.result?.content?.[0]?.text ?? '';
  const parsed = JSON.parse(text);
  if (!parsed.ok) throw new Error(`health reported failure: ${text}`);
  console.log(`verify-build: OK (${names.length} tools; project=${parsed.project}; mutations=${parsed.mutationsEnabled})`);
  child.kill('SIGTERM');
  clearTimeout(timeout);
  process.exit(0);
} catch (err) {
  console.error(`verify-build: FAILED: ${err instanceof Error ? err.message : String(err)}`);
  child.kill('SIGKILL');
  process.exit(1);
}
