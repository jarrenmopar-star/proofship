# ProofShip — the coding agent that won't call it done until tests pass

Free, agent-native, proof-gated coding. No editor lock-in: keep VS Code, Vim, whatever.
Cursor sells you a new editor + subscription. ProofShip is a harness that sits in your
terminal, routes to free-tier or your own model key, connects WantPrompt MCP tools,
and reports a proof verdict when tests pass, with a written attestation.

MVP v0.1.0. Honest limits below — no fake users, no fake benchmarks.

## Install
```bash
git clone <this repo> && cd proofship   # or copy the folder
node bin/proofship.mjs doctor
# optional model (free tier) + WantPrompt MCP:
export GOOGLE_AI_STUDIO_KEY=...    # Google AI Studio / Gemini, free tier (see BYOK below)
export WANTPROMPT_MCP_URL=<your WantPrompt MCP endpoint>
```

## BYOK — bring your own key
ProofShip does not store your key; it reads it from the environment only. Common
provider key formats are redacted from displayed model and MCP errors.
`proofship models` / `doctor` show configured **Y/N**, never the value.

**Google AI Studio (Gemini) — free tier, no card:**
1. Get a key: https://aistudio.google.com/apikey
2. `export GOOGLE_AI_STUDIO_KEY=<your key>` (or `GEMINI_API_KEY=<your key>`)
3. Default model `gemini-2.5-flash` via Gemini's OpenAI-compatible endpoint
   (`generativelanguage.googleapis.com/v1beta/openai`). Override: `GEMINI_MODEL=...`
4. Check: `node bin/proofship.mjs models` → `google-ai-studio … configured: "Y"`

Note: Google's free tier has per-model rate limits and, outside EEA/UK/CH,
free-tier prompts may be used to improve Google products — check current terms
in AI Studio before sending private code.

Other routes: `GROQ_API_KEY` / `OPENROUTER_API_KEY` (free tiers), or
`PROOFSHIP_API_KEY` + `PROOFSHIP_API_BASE` + `PROOFSHIP_MODEL` for any
OpenAI-compatible endpoint. Force a route with `PROOFSHIP_PROVIDER=<id>`
(ids listed by `proofship models`). No key at all = offline plan + proof gate.

## Use
```bash
node bin/proofship.mjs audit              # snapshot + tests + verdict
node bin/proofship.mjs run "fix login"    # model plan, then proof gate
node bin/proofship.mjs gate               # CI: exit 0 only if proved
node bin/proofship.mjs models             # router status, keys never printed
```
Attestation lands in `.proofship/proof.json` (checks, test command, exit code, SHA-256).
The SHA-256 is an unsigned integrity checksum over selected fields. It is not a
signature and cannot authenticate the test result or prevent deliberate file edits.
Test executables are launched with shell disabled and an executable allowlist;
package-manager scripts can still run commands defined by the project.

## How it stacks up vs Cursor (honest)
| | ProofShip | Cursor |
|---|---|---|
| Price | Free (free-tier/BYOK models) | Subscription (~$20/mo Pro) |
| Editor | Any editor/terminal | Their VS Code fork |
| Done criteria | Tests must pass + attestation | Model says done |
| Agent tools | WantPrompt MCP 55 tools (46 free) | Built-in tools |
| Identity | DotShip name (human+agent+devices) | Account |
| Autocomplete | ❌ not yet | ✅ tab completion |
| Autonomous multi-file edits | ❌ MVP plans + gates; you/your agent edits | ✅ agent mode |
| Hosted/cloud agents | ❌ local CLI | ✅ |

## Stack
WantPrompt MCP (proof/CI-gate tools) · DotShip (namespace/claim) · FrancoBase (backend).
No paid plan live; no buy button until fulfillment is verified end to end.

## Tests
`npm test` — gate logic, router, redaction, path confinement, MCP protocol behavior,
and test-runner argument, timeout, and output handling.
