// One question to the user's own `claude` (the CLI the meeting notes use), with
// no tools, no settings and no session kept: text in, text out. The prompt goes
// in on stdin, so meeting content is never on a command line.

import { spawn } from 'node:child_process';
import * as os from 'node:os';
import type { AskResult } from './intentSplitter';

const SYSTEM = 'You sort the lines of a meeting note. Answer with the requested JSON only.';
const BASE = ['-p', '--output-format', 'json'];
const LEAN = [...BASE, '--system-prompt', SYSTEM, '--tools', '', '--setting-sources', '', '--strict-mcp-config', '--no-session-persistence'];

export interface AskOptions { bin?: string; env: NodeJS.ProcessEnv; timeoutMs?: number }

function once(args: string[], prompt: string, o: AskOptions): Promise<{ code: number | null; out: string; err: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    const p = spawn(o.bin ?? 'claude', args, { env: o.env, cwd: os.tmpdir(), stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '', timedOut = false, settled = false;
    const end = (code: number | null): void => {
      if (settled) return;
      settled = true; clearTimeout(t);
      resolve({ code, out, err, timedOut });
    };
    const t = setTimeout(() => { timedOut = true; p.kill('SIGKILL'); end(null); }, o.timeoutMs ?? 5 * 60_000);
    p.stdout.setEncoding('utf8').on('data', (d: string) => { out += d; });
    p.stderr.setEncoding('utf8').on('data', (d: string) => { err += d; });
    p.on('error', (e) => { err += e.message; end(-1); });
    p.on('close', end);
    p.stdin.on('error', () => { /* it exited before reading: `close` says why */ });
    p.stdin.end(prompt);
  });
}

interface Reply { result?: unknown; is_error?: unknown; usage?: Record<string, unknown>; total_cost_usd?: unknown }
function readJson(s: string): Reply | null {
  try { return JSON.parse(s) as Reply | null; } catch { return null; }
}
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

export async function askClaude(prompt: string, o: AskOptions): Promise<AskResult> {
  let r = await once(LEAN, prompt, o);
  // An older claude without one of the flags stops before asking anything.
  if (!r.timedOut && r.code !== 0 && /unknown option/i.test(r.err)) r = await once(BASE, prompt, o);
  if (r.timedOut) return { ok: false, why: 'timeout', detail: 'no answer in time' };
  const j = readJson(r.out);
  if (r.code !== 0 || !j || j.is_error === true || typeof j.result !== 'string') {
    // claude's own error line, never what may be half an answer.
    const said = r.err.trim().split('\n')[0] || (j?.is_error === true && typeof j.result === 'string' ? j.result : '');
    return { ok: false, why: 'model', detail: `claude exited ${r.code}${said ? `: ${said.replace(/[^\x20-\x7e]/g, '').slice(0, 160)}` : ''}` };
  }
  const u = j.usage;
  return {
    ok: true, text: j.result,
    usage: u ? {
      inputTokens: num(u.input_tokens) + num(u.cache_creation_input_tokens) + num(u.cache_read_input_tokens),
      outputTokens: num(u.output_tokens),
      costUsd: typeof j.total_cost_usd === 'number' ? j.total_cost_usd : null,
    } : null,
  };
}
