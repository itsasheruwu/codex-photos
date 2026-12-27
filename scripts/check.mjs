// Inspects a locally installed plugin through Codex itself. No model turn.
// Only --count makes a library query, always an unfiltered total.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import { strict as assert } from 'node:assert';
import { tools } from '../plugins/photos/src/tools.mjs';

const client = spawn(process.env.CODEX_BIN || 'codex', ['app-server', '--stdio'],
  { stdio: ['pipe','pipe','inherit'], windowsHide:true });
const input = createInterface({ input: client.stdout });
const send = message => client.stdin.write(JSON.stringify(message) + '\n');
const pending = new Map();
const timer = setTimeout(() => { client.kill(); throw Error('Timed out checking the Photos plugin.'); }, 45_000);
input.on('line', line => {
  const { id, result, error } = JSON.parse(line);
  pending.get(id)?.(error, result);
  pending.delete(id);
});
let next = 1;
function rpc(method, params) {
  const id = next++;
  return new Promise((resolve, reject) => {
    pending.set(id, (error, result) => error ? reject(Error(error.message)) : resolve(result));
    send({ method, params, id });
  });
}
try {
  const init = await rpc('initialize', {clientInfo:{name:'photos-check', version:'1.0.0'}, capabilities:{ experimentalApi:true }});
  send({ method:'initialized', params:{} });
  console.log('Client', init.userAgent);
  const { plugin } = await rpc('plugin/read', { marketplacePath:resolve('.agents/plugins/marketplace.json'), pluginName:'photos' });
  console.log('Manifest', plugin.summary?.name, plugin.mcpServers, plugin.summary?.interface?.logo);
  const response = await rpc('mcpServerStatus/list', {serverName:'photos', detail:'toolsAndAuthOnly'});
  const photos = response.data.find(s => s.name === 'photos');
  assert.ok(photos, 'The photos MCP server was not loaded by Codex.');
  const names = Object.keys(photos.tools).sort();
  console.log('Discovered', names);
  assert.deepEqual(names, tools.map(t => t.name).sort());
  if (process.argv.includes('--count')) {
    const { thread } = await rpc('thread/start', { cwd:process.cwd(), ephemeral:true });
    const scope = {threadId:thread.id, server:'photos'};
    const totals = await rpc('mcpServer/tool/call', { ...scope, tool:'count_photos', arguments:{} });
    assert.ok(!totals.isError, totals.content[0]?.text);
    const result = totals.structuredContent ?? JSON.parse(totals.content[0].text);
    assert.equal(result.overall.photos + result.overall.videos, result.overall.total);
    console.log(result.source, result.overall);
  }
} finally {
  clearTimeout(timer);
  client.stdin.end();
  client.kill();
}
