# AGENTS.md — Instructions for AI Agents in This Repository

## Context
ICEstente is a bilingual (`pt-BR ⇄ zh-Hans`) conversational interpreter and executive assistant with contextual memory for WhatsApp groups and direct messages. Read [ARCHITECTURE.md](ARCHITECTURE.md) before making any changes.

## Inviolable Rules
1. **Never publish** (`git push`, PRs, releases) without explicit authorization from the owner.
2. **Never modify** `..\wispbot`. It serves strictly as a read-only reference.
3. **Never call paid APIs, provision cloud resources, or connect WhatsApp** without explicit authorization.
4. **Never** request, write, or log real credentials. Secrets live exclusively in `.env` (Git-ignored).
5. Do not add third-party dependencies without explicit justification in the PR or commit. Prefer built-in Node.js capabilities.
6. Do not spawn external subprocesses, add self-update mechanisms, or introduce an HTTP server/web UI without an approved ADR.
7. Code ported from WispBot or any third party must carry an attribution header in the file and be recorded in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Conventions
- **Runtime:** Node.js ≥ 26, ESM, native TypeScript execution. Use *erasable* syntax only (no enums, namespaces, parameter properties, or decorators) and include the `.ts` extension on relative imports.
- **Directory Boundaries:** keep `src/domain` pure with zero I/O and zero imports from `src/app`. Persistence and retrieval belong in `src/memory`, spend tracking and paid-call controls in the root budget module, application ports and use cases in `src/app`, and logging plus VM CLI utilities in `src/ops`. External adapters (`src/whatsapp`, `src/ai`) must implement only the application ports.
- **Language:** code, identifiers, commits, and repository `.md` documentation in English; AI prompts and user-facing WhatsApp messages in `pt-BR` / `zh-Hans` as applicable.
- **Commits:** Conventional Commits (`feat:`, `fix:`, `docs:`, `chore:`…), small and focused.
- **Tests:** automated tests under `test/` must be deterministic, use fakes, make zero network calls, and avoid fixed-time sleeps. Keep the suite lean: focus on observable behavior and critical risks, reuse helpers, and avoid repetitive scenarios or coupling to internal details or literal prompt wording.
- **Logs:** structured JSON; **never** log message bodies, captions, file names, attachment extracts, audio transcripts, or scheduled message text unless `LOG_MESSAGE_CONTENT=true`.
- **Data:** keep all runtime databases in `DATA_DIR` (default `%LOCALAPPDATA%\ICEstente` on Windows and `~/.local/share/icestente` on Linux), outside Git and OneDrive. Permanent reviewer rules live in [docs/revisor.md](docs/revisor.md); `.scratch/` is strictly for Git-ignored temporary files.

## Commands
```powershell
npm test              # automated tests (100% offline)
npm run typecheck     # tsc --noEmit
```

## Token Economy & Security
- Presence-based authorization, trigger detection, group help, feedback reactions, and scheduled message commands/dispatches (`/s`, `/sx`, due dispatches) must remain 100% deterministic (0 AI calls).
- Every AI call must reserve spend preventively against the monthly USD allowance configured in `MONTHLY_BUDGET_USD` (default US$ 100; `0` tracks without blocking). Each background memory consolidation requires its own admission.
- Supported media is processed once under strict size and memory caps and reused by content hash scoped to the media type without leaking metadata across chats. Download pointers are cleared on completion or permanent failure and kept only for transient failures.
- Send only selectively retrieved context within the token budget to the model — never full chat history.
- Agents: read files selectively and deliver concise, direct final responses proportional to the change.

## Definition of Done
Tests and typecheck passing, architectural invariants satisfied, documentation updated (including an ADR for any new architectural decision), and zero secrets in the diff.
