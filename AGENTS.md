# AGENTS.md — Instructions for AI Agents in This Repository

## Context
ICEstente is a bilingual (`pt-BR ⇄ zh-Hans`) conversational interpreter with contextual memory for WhatsApp groups and direct messages. Read [ARCHITECTURE.md](ARCHITECTURE.md) (ADR decisions) before making any changes.

## Inviolable Rules
1. **Never publish** (`git push`, PRs, releases) without explicit authorization from the owner.
2. **Never modify** `..\wispbot`. It serves strictly as a read-only reference.
3. **Never call paid APIs, provision cloud resources, or connect WhatsApp** without explicit authorization.
4. **Never** request, write, or log real credentials. Secrets live exclusively in `.env` (Git-ignored).
5. Do not add dependencies without explicit justification in the PR or commit. Prefer native Node APIs (`node:sqlite`, `node:test`, `node:zlib`, `fetch`).
6. Do not use `child_process`, self-update mechanisms, or an HTTP server/web panel without an approved ADR.
7. Code ported from WispBot or any third party must: (a) carry an attribution header in the file; (b) be recorded in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Conventions
- **Runtime:** Node.js ≥ 26, ESM, native TypeScript execution. Use *erasable* syntax only: no `enum`, `namespace`, parameter properties, or decorators. Relative imports must include the `.ts` extension.
- **Architecture:** `src/domain` is pure code with zero I/O and zero imports from `src/app`. Persistence and retrieval live in `src/memory`, spend tracking and the paid-call wrapper in `src/budget.ts`, ports and use cases in `src/app`, and the logger plus VM CLI utilities in `src/ops`. External adapters (`whatsapp/`, `ai/`) implement only the ports defined in `src/app/ports.ts`.
- **Language:** code, identifiers, commits, and repository `.md` documentation in English; AI prompts and user-facing WhatsApp messages in `pt-BR` / `zh-Hans` as applicable.
- **Commits:** Conventional Commits (`feat:`, `fix:`, `docs:`, `chore:`…), small and focused.
- **Tests:** `node:test` in `test/**/*.test.ts`, deterministic with fakes, zero network access, and no fixed-time sleeps. Keep the suite lean: focus on observable behavior and critical risks, reuse helpers, and avoid repetitive scenarios or coupling to internal details/literal prompt text.
- **Logs:** structured JSON; **never** log message bodies, captions, file names, extracts, transcripts, or scheduled message text unless `LOG_MESSAGE_CONTENT=true`.
- **Data:** keep all runtime data in `DATA_DIR` (default `%LOCALAPPDATA%\ICEstente` on Windows and `~/.local/share/icestente` on Linux), outside Git and OneDrive. Permanent reviewer rules are versioned in [docs/revisor.md](docs/revisor.md); `.scratch/` is strictly for Git-ignored temporary files.

## Commands
```powershell
npm test              # automated tests (100% offline)
npm run typecheck     # tsc --noEmit
```

## Token Economy & Security
- Presence-based authorization, trigger detection, group help, feedback reactions, and scheduled message commands/dispatches (`/s`, `/sx`, due dispatches) are 100% deterministic (0 AI calls).
- Every AI call goes through `BudgetLedger` in `src/budget.ts` with preventive reservation. The first call must fit within the monthly allowance configured in `MONTHLY_BUDGET_USD` (default US$ 100; `0` tracks without blocking). Each memory consolidation requires its own admission.
- Supported media is processed once under strict size/memory caps and reused by `kind`-scoped SHA-256 hash without leaking metadata across chats. `media_ref` is cleared upon completion or permanent failure and retained only for transient failures.
- Send only selectively retrieved context under the token budget to the model — never full chat history.
- Agents: read files selectively (avoid rereading large documents unnecessarily) and deliver concise, direct final responses proportional to the change.

## Definition of Done
Tests and typecheck passing, architectural invariants satisfied, documentation updated (including ADR for any new decision), and zero secrets in the diff.
