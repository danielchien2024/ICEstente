# AGENTS.md — Instructions for AI Agents in This Repository

## Context
ICEstente is a bilingual (`pt-BR ⇄ zh-Hans`) WhatsApp interpreter and executive assistant. Read [ARCHITECTURE.md](ARCHITECTURE.md) before making changes — it owns all layer boundaries, access isolation, persistence, media, and budget invariants.

## Inviolable Rules
1. **Never publish** (`git push`, PRs, releases) without explicit owner authorization.
2. **Never call paid APIs, provision cloud resources, or connect WhatsApp** without explicit authorization.
3. **Never** request, write, or log real credentials; secrets live exclusively in Git-ignored `.env`.
4. Do not add third-party dependencies without explicit justification; prefer built-in Node.js capabilities.
5. Do not spawn external subprocesses, add self-update mechanisms, or add an HTTP server/web UI without an approved ADR.
6. Keep any upstream third-party reference read-only, include an attribution header in ported files, and record it in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Conventions
- **Runtime:** Node.js ≥ 26, ESM, native TypeScript with *erasable* syntax only (no enums, namespaces, parameter properties, or decorators) and `.ts` extensions on relative imports.
- **Boundaries:** keep `src/domain` pure (zero I/O, zero imports from `src/app`) and keep external adapters (`src/whatsapp`, `src/ai`) behind application ports.
- **Deterministic Flows:** authorization, triggers, group help, reactions, and `/s` / `/sx` schedule commands and dispatches must remain 100% deterministic (0 AI calls).
- **Language:** English for code, identifiers, commits, and `.md` docs; `pt-BR` / `zh-Hans` for AI prompts and user-facing WhatsApp copy.
- **Commits:** small, focused Conventional Commits (`feat:`, `fix:`, `docs:`, `chore:`…).
- **Tests:** lean, deterministic offline tests under `test/` using fakes, zero network calls, and no fixed-time sleeps; focus on observable behavior and critical risks without coupling to internals or literal prompt text.
- **Logs:** structured JSON; **never** log message bodies, captions, file names, extracts, transcripts, or scheduled message text unless `LOG_MESSAGE_CONTENT=true`.
- **Workspace & Data:** keep runtime databases in `DATA_DIR` (outside Git and OneDrive). Reviewer rules live in [docs/revisor.md](docs/revisor.md); `.scratch/` is strictly for Git-ignored temporary files.
- **Efficiency:** read files selectively and keep final responses concise and proportional to the change.

## Commands
```powershell
npm test              # automated tests (100% offline)
npm run typecheck     # tsc --noEmit
```

## Definition of Done
Typecheck and tests passing, [ARCHITECTURE.md](ARCHITECTURE.md) invariants satisfied, docs updated (including an ADR for any new architectural decision), and zero secrets in the diff.
