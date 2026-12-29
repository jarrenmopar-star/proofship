import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os'; import { join } from 'node:path';
import { createServer } from 'node:http';
import { McpClient, routeModel, listProviders, callModel, runTests, proofGate, confinedPath, redact, truncate, detectTestCommand } from '../lib/core.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'proofship-'));

test('gate passes only when tests ran and passed', () => {
  assert.equal(proofGate({ task: 'x', testResult: { ran: true, passed: true, command: 'npm test', exitCode: 0 }, modelRoute: routeModel({}) }).passed, true);
  assert.equal(proofGate({ task: 'x', testResult: { ran: true, passed: false, command: 'npm test', exitCode: 1 }, modelRoute: routeModel({}) }).passed, false);
  assert.equal(proofGate({ task: '', testResult: { ran: true, passed: true }, modelRoute: routeModel({}) }).passed, false);
  assert.equal(proofGate({ task: 'x', testResult: { ran: false, passed: false }, modelRoute: routeModel({}) }).passed, false);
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
    return { ok: true, json: async () => ({ choices: [{ message: { content: 'plan' } }] }) }; };
  const env = { GOOGLE_AI_STUDIO_KEY: 'AIzaSyDUMMYKEYVALUE123456' };
  const res = await callModel(routeModel(env), 'hi', env, fakeFetch);
  assert.equal(res.text, 'plan');
  assert.equal(seen.url, 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions');
  assert.equal(JSON.parse(seen.opts.body).model, 'gemini-2.5-flash');
  assert.ok(seen.opts.headers.Authorization.startsWith('Bearer AIza'));
});
test('redact strips key-shaped values', () => {
  assert.ok(!redact('key sk-abcdefgh12345678 Bearer abcdefgh12345678').includes('abcdefgh'));
  assert.ok(!redact('gemini AIzaSyDUMMYKEYVALUE123456 AQ.DUMMYKEYVALUE123456').includes('DUMMYKEYVALUE'));
});
test('path confinement blocks traversal', () => {
  const r = tmp(); assert.throws(() => confinedPath(r, '../etc/passwd'));
  assert.ok(confinedPath(r, 'src/a.js').startsWith(r));
});
test('test detection + allowlist', () => {
  const r = tmp(); writeFileSync(join(r, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
  assert.equal(detectTestCommand(r).cmd, 'npm');
  assert.equal(runTests(r, { cmd: 'rm', args: ['-rf', '/'] }).ran, false);
  const empty = tmp(); assert.equal(runTests(empty).passed, false); // no tests => gate cannot pass
});
test('runTests real pass/fail', () => {
  const r = tmp(); mkdirSync(join(r, 'test'));
  writeFileSync(join(r, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node --test' } }));
  writeFileSync(join(r, 'test', 'a.test.mjs'), "import {test} from 'node:test'; test('ok',()=>{});");
  assert.equal(runTests(r).passed, true);
  writeFileSync(join(r, 'test', 'a.test.mjs'), "import {test} from 'node:test'; import assert from 'node:assert'; test('bad',()=>assert.equal(1,2));");
  assert.equal(runTests(r).passed, false);
});
test('MCP client against mock server: tools/list + call', async () => {
  const srv = createServer((req, res) => { let b = ''; req.on('data', c => b += c); req.on('end', () => {
    const j = JSON.parse(b);
    const result = j.method === 'tools/list' ? { tools: [{ name: 'lint_system_prompt' }, { name: 'ci_gate_prompt' }] } : { content: [{ type: 'text', text: 'ok' }] };
    res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ jsonrpc: '2.0', id: j.id, result }));
  }); });
  await new Promise(r => srv.listen(0, r));
  const c = new McpClient(`http://127.0.0.1:${srv.address().port}/mcp`);
  assert.equal((await c.listTools()).length, 2);
  assert.ok(await c.callTool('ci_gate_prompt', {}));
  srv.close();
});
test('MCP bad url + timeout fail clean', async () => {
  assert.throws(() => new McpClient('ftp://x'));
  const srv = createServer(() => {}); await new Promise(r => srv.listen(0, r));
  await assert.rejects(new McpClient(`http://127.0.0.1:${srv.address().port}/mcp`, { timeoutMs: 300 }).listTools(), /timeout/);
  srv.close();
});
test('truncate bounds huge output', () => { assert.ok(truncate('x'.repeat(50000)).length < 9000); });
