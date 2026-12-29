# AI assistance
Audit and hardening pass completed with AI assistance on Dec 29, 2026, at Dustin's order.

Changed: `bin/proofship.mjs`, `lib/core.mjs`, `test/proofship.test.mjs`, `README.md`, `agent.json`, and `llms.txt`.

Coverage includes gate conditions, model routing, common provider-key redaction, path confinement, shell-free runner arguments, runner error/timeout/output handling, and MCP URL/protocol/timeout handling. `npm test` passed. The test file contains 10 test cases. No secrets added. No network calls or deployment performed. The proof checksum is explicitly documented as unsigned and not tamper-proof.
