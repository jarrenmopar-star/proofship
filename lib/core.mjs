// ProofShip core — proof-gated coding harness. No dependencies, Node >=18.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve, relative, sep } from 'node:path';
import { spawnSync } from 'node:child_process';

export const VERSION = '0.1.0';
export const sha256 = (s) => createHash('sha256').update(String(s)).digest('hex');
export const truncate = (s, n = 8000) => { s = String(s ?? ''); return s.length > n ? s.slice(0, n) + `\n…[truncated ${s.length - n} chars]` : s; };
async function responseText(response, limit) {
  if (response.body?.getReader) {
    const reader = response.body.getReader(); const chunks = []; let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read(); if (done) break;
        size += value.byteLength;
        if (size > limit) { await reader.cancel(); throw new Error('response too large'); }
        chunks.push(value);
      }
    } finally { reader.releaseLock?.(); }
    const bytes = new Uint8Array(size); let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return new TextDecoder().decode(bytes);
  }
  const raw = await response.text();
  if (new TextEncoder().encode(raw).byteLength > limit) throw new Error('response too large');
  return raw;
}

// --- secret hygiene: never echo key-shaped values ---
export function redact(s) {
  return String(s ?? '')
    .replace(/\b(?:gsk_[A-Za-z0-9_-]{12,}|sk-(?:proj-|or-v1-)?[A-Za-z0-9_-]{8,}|xai-[A-Za-z0-9_-]{8,}|hf_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{10,}|gh[pousr]_[A-Za-z0-9]{20,})\b/g, '[redacted]')
    .replace(/(AIza[A-Za-z0-9_-]{8,})/g, '[redacted]') // Google AI Studio / Gemini keys
    .replace(/(AQ\.[A-Za-z0-9_-]{8,})/g, '[redacted]')
    .replace(/(sk-[A-Za-z0-9_-]{8,})/g, '[redacted]')
    .replace(/(Bearer\s+)[A-Za-z0-9._-]{8,}/gi, '$1[redacted]')
    .replace(/((?:api[_-]?key|token|secret|password)\s*[:=]\s*)\S+/gi, '$1[redacted]');
}

// --- path confinement ---
export function confinedPath(root, p) {
  const abs = resolve(root, p);
  const rel = relative(resolve(root), abs);
  if (rel.startsWith('..' + sep) || rel === '..' || resolve(root) !== abs && rel.startsWith(sep)) {
    throw new Error(`path escapes project root: ${p}`);
  }
  return abs;
}

// --- model router: free-tier first, BYOK, offline stub. Keys read from env, never printed. ---
// Google AI Studio key: https://aistudio.google.com/apikey (free tier, no card).
// Gemini speaks OpenAI-compatible chat completions at generativelanguage.googleapis.com/v1beta/openai.
const PROVIDERS = [
  { id: 'google-ai-studio', label: 'Google AI Studio (Gemini)', envs: ['GOOGLE_AI_STUDIO_KEY', 'GEMINI_API_KEY'],
    base: 'https://generativelanguage.googleapis.com/v1beta/openai',
    modelEnv: 'GEMINI_MODEL', model: 'gemini-2.5-flash', tier: 'byok-free' },
  { id: 'groq-free', label: 'Groq', envs: ['GROQ_API_KEY'], base: 'https://api.groq.com/openai/v1', model: 'openai/gpt-oss-20b', tier: 'free' },
  { id: 'openrouter-free', label: 'OpenRouter', envs: ['OPENROUTER_API_KEY'], base: 'https://openrouter.ai/api/v1', model: 'openai/gpt-oss-20b:free', tier: 'free' },
  { id: 'byok-openai-compat', label: 'BYOK OpenAI-compatible', envs: ['PROOFSHIP_API_KEY'],
    baseEnv: 'PROOFSHIP_API_BASE', base: 'https://api.openai.com/v1',
    modelEnv: 'PROOFSHIP_MODEL', model: 'gpt-4o-mini', tier: 'byok' },
];
const providerKey = (p, env) => { for (const name of p.envs) if (env[name]) return env[name]; return null; };
const resolveProvider = (p, env) => ({
  id: p.id, label: p.label, tier: p.tier, envs: [...p.envs],
  base: (p.baseEnv && env[p.baseEnv]) || p.base,
  model: (p.modelEnv && env[p.modelEnv]) || p.model,
  configured: Boolean(providerKey(p, env)),
});
export function listProviders(env = process.env) {
  const active = routeModel(env).id;
  return PROVIDERS.map(p => ({ ...resolveProvider(p, env), active: p.id === active }));
}
export function routeModel(env = process.env) {
  const forced = env.PROOFSHIP_PROVIDER;
  const ordered = forced
    ? [...PROVIDERS.filter(p => p.id === forced), ...PROVIDERS.filter(p => p.id !== forced)]
    : PROVIDERS;
  for (const p of ordered) if (providerKey(p, env)) return { ...resolveProvider(p, env), keyPresent: true };
  return { id: 'offline-stub', tier: 'offline', keyPresent: false, configured: false,
    note: 'No model key in env. Offline mode: plan + proof gate only, no code generation. Set GOOGLE_AI_STUDIO_KEY / GEMINI_API_KEY (free: https://aistudio.google.com/apikey), GROQ_API_KEY (free), or PROOFSHIP_API_KEY (BYOK).' };
}
export async function callModel(route, prompt, env = process.env, fetchFn = fetch) {
  if (route.tier === 'offline') return { ok: false, offline: true, text: '' };
  const provider = PROVIDERS.find(p => p.id === route.id);
  const key = provider ? providerKey(provider, env) : null;
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 60000);
  try {
    const r = await fetchFn(`${route.base}/chat/completions`, {
      method: 'POST', signal: ctl.signal,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({ model: route.model, messages: [{ role: 'user', content: prompt }], temperature: 0.2 }),
    });
    if (!r.ok) return { ok: false, status: r.status, text: '' };
    let j; try { j = JSON.parse(await responseText(r, 1_000_000)); } catch (e) { return { ok: false, error: e.message === 'response too large' ? 'response too large' : 'invalid response', text: '' }; }
    return { ok: true, text: j.choices?.[0]?.message?.content ?? '' };
  } catch (e) { return { ok: false, error: e.name === 'AbortError' ? 'timeout' : 'network', text: '' }; }
  finally { clearTimeout(t); }
}

// --- MCP client (JSON-RPC over HTTP). Endpoint configurable; WantPrompt default set by user config. ---
export class McpClient {
  constructor(url, { timeoutMs = 15000, fetchFn = fetch } = {}) {
    let parsed;
    try { parsed = new URL(url); } catch { throw new Error('MCP url must be an absolute http(s) URL'); }
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.hash)
      throw new Error('MCP url must be an http(s) URL without credentials or fragment');
    if (!Number.isFinite(timeoutMs) || timeoutMs < 1) throw new Error('MCP timeout must be positive');
    this.url = parsed.href; this.timeoutMs = timeoutMs; this.fetchFn = fetchFn; this.id = 0;
  }
  async rpc(method, params = {}) {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), this.timeoutMs);
    try {
      const r = await this.fetchFn(this.url, {
        method: 'POST', signal: ctl.signal, redirect: 'error',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++this.id, method, params }),
      });
      if (!r.ok) throw new Error(`MCP HTTP ${r.status}`);
      let raw; try { raw = await responseText(r, 1_000_000); } catch (e) { if (e.message === 'response too large') throw new Error('MCP response too large'); throw e; }
      let j; try { j = JSON.parse(raw); } catch { throw new Error('MCP returned malformed JSON'); }
      if (!j || j.jsonrpc !== '2.0' || j.id !== this.id) throw new Error('MCP returned invalid JSON-RPC response');
      if (j.error) throw new Error(`MCP error: ${redact(j.error.message || JSON.stringify(j.error))}`);
      return j.result;
    } catch (e) {
      if (e.name === 'AbortError') throw new Error(`MCP timeout after ${this.timeoutMs}ms`);
      throw e;
    } finally { clearTimeout(t); }
  }
  async listTools() { const r = await this.rpc('tools/list'); if (r?.tools != null && !Array.isArray(r.tools)) throw new Error('MCP tools list is malformed'); return r?.tools ?? []; }
  async callTool(name, args = {}) { return this.rpc('tools/call', { name, arguments: args }); }
}

// --- test command detection: allowlist only, no shell ---
export function detectTestCommand(root) {
  const pkg = join(root, 'package.json');
  if (existsSync(pkg)) {
    try { const j = JSON.parse(readFileSync(pkg, 'utf8'));
      if (j.scripts?.test && !/no test specified/.test(j.scripts.test)) return { cmd: 'npm', args: ['test', '--silent'] };
    } catch { /* fall through */ }
    if (existsSync(join(root, 'test'))) return { cmd: 'node', args: ['--test'] };
  }
  if (existsSync(join(root, 'pyproject.toml')) || existsSync(join(root, 'pytest.ini'))) return { cmd: 'python3', args: ['-m', 'pytest', '-q'] };
  if (existsSync(join(root, 'Makefile'))) return { cmd: 'make', args: ['test'] };
  if (existsSync(join(root, 'Cargo.toml'))) return { cmd: 'cargo', args: ['test'] };
  if (existsSync(join(root, 'go.mod'))) return { cmd: 'go', args: ['test', './...'] };
  return null;
}
const ALLOWED = new Set(['npm', 'node', 'python3', 'make', 'cargo', 'go', 'bun', 'pnpm', 'yarn']);
export function runTests(root, override, spawn = spawnSync) {
  const spec = override ?? detectTestCommand(root);
  if (!spec) return { ran: false, passed: false, reason: 'no test command detected — proof gate cannot pass without tests' };
  if (!spec || typeof spec.cmd !== 'string' || !ALLOWED.has(spec.cmd)) return { ran: false, passed: false, reason: `test command not allowlisted: ${String(spec?.cmd ?? '')}` };
  if (!Array.isArray(spec.args) || spec.args.some(a => typeof a !== 'string')) return { ran: false, passed: false, reason: 'test arguments must be an array of strings' };
  const env = { ...process.env, CI: '1' }; delete env.NODE_TEST_CONTEXT; // nested runner must really run
  const r = spawn(spec.cmd, spec.args, { cwd: root, encoding: 'utf8', timeout: 300000, maxBuffer: 2_000_000, shell: false, env });
  const out = truncate(redact((r.stdout || '') + (r.stderr || '')));
  const failure = r.error ? (r.error.code === 'ETIMEDOUT' ? 'test command timed out after 300000ms' : `test command failed: ${r.error.code || 'spawn error'}`) : undefined;
  return { ran: true, passed: !r.error && r.status === 0, exitCode: Number.isInteger(r.status) ? r.status : null, command: `${spec.cmd} ${spec.args.join(' ')}`, reason: failure, outputTail: out.slice(-3000) };
}

// --- repo snapshot (bounded) ---
export function snapshot(root, maxFiles = 500) {
  const files = []; const skip = new Set(['node_modules', '.git', '.proofship', 'dist', 'build']);
  const walk = (d, depth) => {
    if (depth > 6 || files.length >= maxFiles) return;
    let entries; try { entries = readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (files.length >= maxFiles) return;
      if (e.isDirectory()) { if (!skip.has(e.name)) walk(join(d, e.name), depth + 1); }
      else if (e.isFile()) { try { files.push({ path: relative(root, join(d, e.name)), bytes: statSync(join(d, e.name)).size }); } catch {} }
    }
  };
  walk(root, 0);
  return { fileCount: files.length, truncated: files.length >= maxFiles, files: files.slice(0, 100) };
}

// --- proof gate: the wedge. Done == tests pass + attestation written. ---
export function proofGate({ task, testResult, modelRoute, mcpTools = null }) {
  const checks = [
    { name: 'task-specified', pass: Boolean(task && String(task).trim()) },
    { name: 'tests-ran', pass: Boolean(testResult?.ran) },
    { name: 'tests-passed', pass: Boolean(testResult?.passed && testResult?.exitCode === 0) },
  ];
  const passed = checks.every(c => c.pass);
  return {
    product: 'ProofShip', version: VERSION, task: String(task || ''), passed, checks,
    model: { id: modelRoute?.id, tier: modelRoute?.tier },
    mcp: mcpTools == null ? { connected: false } : { connected: true, toolCount: mcpTools },
    test: testResult ? { command: testResult.command, exitCode: testResult.exitCode } : null,
    attestation: { algorithm: 'sha256', digest: sha256(JSON.stringify({ task, checks, cmd: testResult?.command, exit: testResult?.exitCode })), scope: 'integrity checksum only; not signed and not tamper-proof' },
    at: new Date().toISOString(),
    verdict: passed ? 'PROVED — tests pass, safe to call done' : 'NOT PROVED — do not call done',
  };
}

// --- verify: recompute attestation digest + structural checks (see attestation.schema.json) ---
export function verifyAttestation(proof) {
  const errors = [];
  if (!proof || typeof proof !== 'object' || Array.isArray(proof)) return { valid: false, passed: false, errors: ['proof is not an object'] };
  if (proof.product !== 'ProofShip') errors.push('product must be ProofShip');
  if (typeof proof.version !== 'string' || !proof.version) errors.push('version missing');
  if (typeof proof.task !== 'string') errors.push('task must be a string');
  if (typeof proof.passed !== 'boolean') errors.push('passed must be boolean');
  if (!Array.isArray(proof.checks) || !proof.checks.length) errors.push('checks must be a non-empty array');
  else for (const c of proof.checks) if (!c || typeof c.name !== 'string' || typeof c.pass !== 'boolean') errors.push('each check needs {name:string, pass:boolean}');
  if (Array.isArray(proof.checks) && typeof proof.passed === 'boolean' && proof.passed !== proof.checks.every(c => c && c.pass)) errors.push('passed does not match checks');
  if (proof.test !== null && proof.test !== undefined && (typeof proof.test !== 'object' || !('command' in proof.test) || !('exitCode' in proof.test))) errors.push('test must be null or {command, exitCode}');
  const a = proof.attestation;
  if (!a || a.algorithm !== 'sha256' || typeof a.digest !== 'string') errors.push('attestation {algorithm:sha256, digest} missing');
  else {
    if (!/^[0-9a-f]{64}$/.test(a.digest)) errors.push('attestation.digest must be 64 lowercase hex chars');
    const expected = sha256(JSON.stringify({ task: proof.task, checks: proof.checks, cmd: proof.test?.command, exit: proof.test?.exitCode }));
    if (expected !== a.digest) errors.push('attestation.digest mismatch: proof was altered after gate');
  }
  if (!proof.at || Number.isNaN(Date.parse(proof.at))) errors.push('at must be an ISO date-time');
  if (typeof proof.verdict !== 'string' || !proof.verdict.startsWith(proof.passed ? 'PROVED' : 'NOT PROVED')) errors.push('verdict does not match passed');
  return { valid: errors.length === 0, passed: proof.passed === true, errors };
}
