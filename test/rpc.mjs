// Tiny client for the editor's control channel.
//   node test/rpc.mjs <method> '<json params>'
// Reads control.json from CLEAVE_USER_DATA or the older CASIMO_USER_DATA (or %APPDATA%\Cleave Pro), the same file the MCP server uses.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export function controlFile() {
  const dir = process.env.CLEAVE_USER_DATA || process.env.CASIMO_USER_DATA || path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Cleave Pro');
  return path.join(dir, 'control.json');
}

export async function rpc(method, params = {}, { timeoutMs = 10 * 60 * 1000 } = {}) {
  const c = JSON.parse(fs.readFileSync(controlFile(), 'utf8'));
  const res = await fetch(`http://127.0.0.1:${c.port}/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${c.token}` },
    body: JSON.stringify({ method, params }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const j = await res.json();
  if (!j.ok) throw new Error(j.error || `HTTP ${res.status}`);
  return j.result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // Params can come from the second argument or, to dodge shell quoting (PowerShell 5.1), from RPC_PARAMS.
  const [method, arg] = process.argv.slice(2);
  const json = arg ?? process.env.RPC_PARAMS;
  if (!method) { console.error('usage: node test/rpc.mjs <method> [jsonParams]   (or set RPC_PARAMS)'); process.exit(2); }
  rpc(method, json ? JSON.parse(json) : {})
    .then((r) => console.log(JSON.stringify(r, null, 2)))
    .catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
}
