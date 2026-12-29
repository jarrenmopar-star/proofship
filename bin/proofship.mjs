#!/usr/bin/env node
// ProofShip CLI — free, agent-native, proof-gated coding. Works in any editor/terminal.
import { mkdirSync, writeFileSync, readFileSync, existsSync, lstatSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { VERSION, McpClient, routeModel, listProviders, callModel, runTests, snapshot, proofGate, verifyAttestation, redact, truncate } from '../lib/core.mjs';

const [cmd, ...rest] = process.argv.slice(2);
const root = resolve(process.env.PROOFSHIP_ROOT || process.cwd());
const mcpUrl = process.env.WANTPROMPT_MCP_URL || process.env.PROOFSHIP_MCP_URL || '';
const out = (o) => console.log(typeof o === 'string' ? o : JSON.stringify(o, null, 2));
const writeProof = (proof) => {
  const dir = join(root, '.proofship');
  if (existsSync(dir) && (!lstatSync(dir).isDirectory() || lstatSync(dir).isSymbolicLink())) throw new Error('.proofship must be a real directory');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'proof.json');
  if (existsSync(file) && lstatSync(file).isSymbolicLink()) throw new Error('.proofship/proof.json must not be a symbolic link');
  writeFileSync(file, JSON.stringify(proof, null, 2));
};

async function mcpTools() {
  if (!mcpUrl) return null;
  try { return (await new McpClient(mcpUrl).listTools()).length; }
  catch (e) { console.error(`MCP unreachable (${redact(e.message)}) — continuing offline`); return null; }
}

const HELP = `ProofShip v${VERSION} — the coding agent that won't call it done until tests pass.
Free. No editor lock-in. Bring your own key or use a free tier.

Usage:
  proofship doctor            Check model route, MCP connection, test detection
  proofship audit             Snapshot repo + run tests + proof verdict
  proofship run "<task>"      Plan with model (if key set), then proof gate
  proofship gate              Run tests only; exit 0 only if proved / proofship verify [path] [--json]  Verify .proofship/proof.json attestation; exit 0 only if valid + proved
  proofship models            Show model router (keys never printed)

Env:
  GOOGLE_AI_STUDIO_KEY / GEMINI_API_KEY  Google AI Studio (Gemini) BYOK, free tier
                                         key: https://aistudio.google.com/apikey
                                         model: gemini-2.5-flash (override: GEMINI_MODEL)
  GROQ_API_KEY / OPENROUTER_API_KEY   free-tier model routing
  PROOFSHIP_API_KEY (+ _API_BASE, _MODEL)  BYOK any OpenAI-compatible endpoint
  PROOFSHIP_PROVIDER                  force a provider id (see: proofship models)
  WANTPROMPT_MCP_URL                  WantPrompt MCP endpoint (56 tools, 47 free)
  PROOFSHIP_ROOT                      project root (default: cwd)`;

try {
  if (!cmd || cmd === 'help' || cmd === '--help') { out(HELP); process.exit(0); }
  if (cmd === 'models') {
    const r = routeModel();
    out({ active: r.id, tier: r.tier, keyPresent: r.keyPresent,
      providers: listProviders().map(p => ({ id: p.id, label: p.label, tier: p.tier, model: p.model,
        env: p.envs.join(' / '), configured: p.configured ? 'Y' : 'N', active: p.active })),
      note: r.note || 'keys detected in env (values never shown)' });
  } else if (cmd === 'doctor') {
    const tools = await mcpTools();
    const route = routeModel();
    out({ product: 'ProofShip', version: VERSION, root, model: route.id,
      modelConfigured: route.keyPresent ? 'Y' : 'N',
      providers: listProviders().map(p => ({ id: p.id, model: p.model, configured: p.configured ? 'Y' : 'N', active: p.active })),
      mcp: mcpUrl ? { configured: true, host: (() => { try { return new URL(mcpUrl).host; } catch { return '[invalid URL]'; } })(), tools } : { configured: false, hint: 'set WANTPROMPT_MCP_URL to your WantPrompt MCP endpoint' },
      snapshot: snapshot(root) });
  } else if (cmd === 'audit' || cmd === 'gate') {
    const test = runTests(root);
    const proof = proofGate({ task: cmd, testResult: test, modelRoute: routeModel(), mcpTools: await mcpTools() });
    writeProof(proof);
    out({ ...proof, testOutputTail: test.outputTail || test.reason });
    process.exit(proof.passed ? 0 : 1);
  } else if (cmd === 'verify') { const json = rest.includes('--json'); const arg = rest.find(a => a !== '--json'); const file = arg ? resolve(arg) : join(root, '.proofship', 'proof.json'); let proof; try { proof = JSON.parse(readFileSync(file, 'utf8')); } catch (e) { const r = { valid: false, passed: false, file, errors: ['cannot read/parse proof: ' + e.message] }; out(json ? r : 'NOT VERIFIED ' + file + '
String.fromCharCode(10) + r.errors.join(String.fromCharCode(10))); process.exit(1); } const r = { ...verifyAttestation(proof), file, verdict: proof.verdict, at: proof.at }; out(json ? r : ((r.valid && r.passed ? 'VERIFIED - proved' : 'NOT VERIFIED') + ' ' + file + (r.errors.length ? '
String.fromCharCode(10) + r.errors.join(String.fromCharCode(10)) : ''))); process.exit(r.valid && r.passed ? 0 : 1); } else if (cmd === 'run') {
    } else if (cmd === 'run') { const task = rest.join(' ').trim();
    if (!task) { console.error('run needs a task: proofship run "fix the failing login test"'); process.exit(2); }
    const route = routeModel(); const snap = snapshot(root);
    let plan = '(offline mode — no model key; plan step skipped, proof gate still enforced)';
    if (route.tier !== 'offline') {
      const r = await callModel(route,
        `You are ProofShip, a proof-gated coding agent. Task: ${task}\nRepo files (${snap.fileCount}): ${snap.files.map(f => f.path).join(', ')}\nReply with a short numbered plan. Do not claim done; tests decide.`);
      plan = r.ok ? truncate(redact(r.text), 4000) : `(model call failed: ${r.error || r.status} — continuing to proof gate)`;
    }
    const test = runTests(root);
    const proof = proofGate({ task, testResult: test, modelRoute: route, mcpTools: await mcpTools() });
    writeProof(proof);
    out({ ...proof, plan, testOutputTail: test.outputTail || test.reason });
    process.exit(proof.passed ? 0 : 1);
  } else { console.error(`unknown command: ${cmd}\n\n${HELP}`); process.exit(2); }
} catch (e) { console.error(redact(e.message)); process.exit(1); }
