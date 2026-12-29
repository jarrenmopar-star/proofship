import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os'; import { join } from 'node:path';
import { McpClient, routeModel, listProviders, callModel, runTests, proofGate, confinedPath, redact, truncate, detectTestCommand } from '../lib/core.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'proofship-'));

test('gate passes only when tests ran and passed', () => {
  assert.equal(proofGate({ task: 'x', testResult: { ran: true, passed: true, command: 'npm test', exitCode: 0 }, modelRoute: routeModel({}) }).passed, true);
  assert.equal(proofGate({ task: 'x', testResult: { ran: true, passed: false, command: 'npm test', exitCode: 1 }, modelRoute: routeModel({}) }).passed, false);
  assert.equal(proofGate({ task: '', testResult: { ran: true, passed: true }, modelRoute: routeModel({}) }).passed, false);
  assert.equal(proofGate({ task: 'x', testResult: { ran: false, passed: false }, modelRoute: routeModel({}) }).passed, false);
  assert.equal(proofGate({ task: 'x', testResult: { ran: true, passed: true, exitCode: 7 }, modelRoute: routeModel({}) }).passed, false);
});
test('router: free first, BYOK, offline stub; never exposes key', () => {
  assert.equal(routeModel({ GROQ_API_KEY: 'sk-secretvalue123' }).id, 'groq-free');
  assert.equal(routeModel({ PROOFSHIP_API_KEY: 'x' }).tier, 'byok');
  assert.equal(routeModel({}).tier, 'offline');
  assert.ok(!JSON.stringify(routeModel({ GROQ_API_KEY: 'sk-secretvalue123' })).includes('secretvalue'));
});
test('router: Google AI Studio / Gemini BYOK both env names, endpoint, default model', async () => {
  for (const env of [{ GOOGLE_AI_STUDIO_KEY: 'AIzaSyDUMMYKEYVALUE123456' }, { GEMINI_API_KEY: 'AIzaSyDUMMYKEYVALUE123456' }]) {
    const r = routeModel(env);
    assert.equal(r.id, 'google-ai-studio');
    assert.equal(r.base, 'https://generativelanguage.googleapis.com/v1beta/openai');
    assert.equal(r.model, 'gemini-2.5-flash');
    assert.ok(!JSON.stringify(r).includes('DUMMYKEYVALUE')); // key never exposed
    assert.ok(!JSON.stringify(listProviders(env)).includes('DUMMYKEYVALUE'));
  }
  assert.equal(routeModel({ GEMINI_API_KEY: 'x', GEMINI_MODEL: 'gemini-2.5-pro' }).model, 'gemini-2.5-pro');
  // models list shows Gemini configured Y/N without the key
  const listed = listProviders({ GEMINI_API_KEY: 'AIzaSyDUMMYKEYVALUE123456' }).find(p => p.id === 'google-ai-studio');
  assert.deepEqual([listed.configured, listed.active], [true, true]);
  assert.equal(listProviders({}).find(p => p.id === 'google-ai-studio').configured, false);
  // callModel hits the OpenAI-compatible chat endpoint with Bearer key (mock fetch)
  let seen;
  const fakeFetch = async (url, opts) => { seen = { url, opts };
    return { ok: true, text: async () => JSON.stringify({ choices: [{ message: { content: 'plan' } }] }) }; };
  const env = { GOOGLE_AI_STUDIO_KEY: 'AIzaSyDUMMYKEYVALUE123456' };
  const res = await callModel(routeModel(env), 'hi', env, fakeFetch);
  assert.equal(res.text, 'plan');
  assert.equal(seen.url, 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions');
  assert.equal(JSON.parse(seen.opts.body).model, 'gemini-2.5-flash');
  assert.ok(seen.opts.headers.Authorization.startsWith('Bearer AIza'));
  const oversized = await callModel(routeModel(env), 'hi', env, async () => ({ ok: true, text: async () => 'x'.repeat(1_000_001) }));
  assert.equal(oversized.error, 'response too large');
});
test('redact strips key-shaped values', () => {
  assert.ok(!redact('key sk-abcdefgh12345678 Bearer abcdefgh12345678').includes('abcdefgh'));
  assert.ok(!redact('gemini AIzaSyDUMMYKEYVALUE123456 AQ.DUMMYKEYVALUE123456').includes('DUMMYKEYVALUE'));
  for (const value of ['gsk_abcdefghijklmno', 'sk-or-v1-abcdefghijk', 'sk-proj-abcdefghijk', 'xai-abcdefghijk', 'hf_abcdefghijklm', 'ghp_123456789012345678901234567890']) assert.ok(!redact(value).includes(value));
});
test('path confinement blocks traversal', () => {
  const r = tmp(); assert.throws(() => confinedPath(r, '../etc/passwd'));
  assert.ok(confinedPath(r, 'src/a.js').startsWith(r));
});
test('test detection + allowlist', () => {
  const r = tmp(); writeFileSync(join(r, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
  assert.equal(detectTestCommand(r).cmd, 'npm');
  assert.equal(runTests(r, { cmd: 'rm', args: ['-rf', '/'] }).ran, false);
  assert.equal(runTests(r, { cmd: 'node', args: [null] }).ran, false);
  const empty = tmp(); assert.equal(runTests(empty).passed, false); // no tests => gate cannot pass
});
test('runTests uses shell-free argv and reports pass, fail, timeout, and bounded output', () => {
  const r = tmp(); mkdirSync(join(r, 'test'));
  writeFileSync(join(r, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node --test' } }));
  let got;
  const spawn = (cmd, args, opts) => { got = { cmd, args, opts }; return { status: 0, stdout: 'ok', stderr: '' }; };
  assert.equal(runTests(r, { cmd: 'node', args: ['--test', '; touch PWNED'] }, spawn).passed, true);
  assert.equal(got.opts.shell, false); assert.deepEqual(got.args, ['--test', '; touch PWNED']);
  assert.equal(runTests(r, { cmd: 'node', args: ['--test'] }, () => ({ status: 1, stdout: '', stderr: '' })).passed, false);
  const timeout = runTests(r, { cmd: 'node', args: [] }, () => ({ status: null, error: Object.assign(new Error(), { code: 'ETIMEDOUT' }) }));
  assert.equal(timeout.passed, false); assert.match(timeout.reason, /timed out/);
  assert.ok(runTests(r, { cmd: 'node', args: [] }, () => ({ status: 0, stdout: 'x'.repeat(3_000_000) })).outputTail.length <= 3000);
});
test('MCP client against mock fetch: tools/list + call', async () => {
  const fetchFn = async (_url, opts) => { assert.equal(opts.redirect, 'error'); const j = JSON.parse(opts.body);
    const result = j.method === 'tools/list' ? { tools: [{ name: 'lint_system_prompt' }, { name: 'ci_gate_prompt' }] } : { content: [{ type: 'text', text: 'ok' }] };
    return { ok: true, text: async () => JSON.stringify({ jsonrpc: '2.0', id: j.id, result }) };
  };
  const c = new McpClient('http://127.0.0.1:8080/mcp', { fetchFn });
  assert.equal((await c.listTools()).length, 2);
  assert.ok(await c.callTool('ci_gate_prompt', {}));
});
test('MCP bad url + timeout fail clean', async () => {
  assert.throws(() => new McpClient('ftp://x'));
  assert.throws(() => new McpClient('http://user:password@example.com/mcp'));
  await assert.rejects(new McpClient('http://localhost/mcp', { fetchFn: async () => ({ ok: true, text: async () => '{bad' }) }).listTools(), /malformed JSON/);
  await assert.rejects(new McpClient('http://localhost/mcp', { fetchFn: async () => ({ ok: true, text: async () => 'x'.repeat(1_000_001) }) }).listTools(), /too large/);
  await assert.rejects(new McpClient('http://localhost/mcp', { fetchFn: async () => ({ ok: true, text: async () => JSON.stringify({ jsonrpc: '2.0', id: 99, result: {} }) }) }).listTools(), /invalid JSON-RPC/);
  await assert.rejects(new McpClient('http://localhost/mcp', { fetchFn: async () => ({ ok: true, text: async () => JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: 'bad' } }) }) }).listTools(), /malformed/);
  const fetchFn = (_url, { signal }) => new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
  await assert.rejects(new McpClient('http://127.0.0.1:8080/mcp', { timeoutMs: 10, fetchFn }).listTools(), /timeout/);
});
test('truncate bounds huge output', () => { assert.ok(truncate('x'.repeat(50000)).length < 9000); });
