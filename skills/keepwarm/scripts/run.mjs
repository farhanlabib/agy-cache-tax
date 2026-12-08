#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cliPath = path.resolve(__dirname, '..', '..', '..', 'scripts', 'cli.js');
const args = process.argv.slice(2);
if (process.env.ANTIGRAVITY_CONVERSATION_ID && !args.includes('--sid') && !args.includes('--conversation')) {
  args.push('--sid', process.env.ANTIGRAVITY_CONVERSATION_ID);
}

try {
  const out = execFileSync(process.execPath, [cliPath, ...args], {
    encoding: 'utf8',
    stdio: ['inherit', 'pipe', 'pipe'],
  });
  process.stdout.write(out);
} catch (err) {
  const e = err;
  if (e && e.stdout) process.stdout.write(String(e.stdout));
  if (e && e.stderr) process.stderr.write(String(e.stderr));
  process.exitCode = (e && typeof e.status === 'number') ? e.status : 1;
}
