# ICEstente Architecture

A single Node.js process runs native ESM TypeScript. [`main.ts`](src/main.ts) wires the adapters to the core engine, recovers interrupted work on startup, and coordinates graceful shutdown. No external search engine or queue service is required.

| Responsibility | Module |
| --- | --- |
| Identity, group access, interaction classification, fixed bilingual replies, media rules, in-memory file generation, scheduled messages, local clock, and pure text utilities | [`domain`](src/domain) |
| Orchestration, runtime authorization, unified audio/media processing, personal scheduled messages, and background memory consolidation | [`app`](src/app) |
| Clean SQLite v1 schema, unified repository, bilingual FTS5 search, selective context retrieval, and focused-document detection | [`memory`](src/memory) |
| Model pricing, exclusively locked financial ledger, billing-month clock, and paid-call wrapper | [`budget.ts`](src/budget.ts) |
| Baileys v7 session persistence, event normalization, and bounded media download/send | [`whatsapp`](src/whatsapp) |
| Prompts, modular structured JSON schemas, Gemini SDK adapter, and token accounting | [`ai`](src/ai) |
| Configuration, sanitizing structured logger, and VM operational CLI utilities | [`config.ts`](src/config.ts) & [`ops`](src/ops) |

External adapters implement [`WhatsAppPort` and `LlmPort`](src/app/ports.ts). Offline tests replace only the adapters and clock while running the real application flow and real SQLite.

## ADR-001 · Presence & Access Control

[`AuthService`](src/app/auth-service.ts) resolves phones and LIDs via links learned from WhatsApp and enforces unified scope rules (`local`, `ice`, `admin`), resolving each identity once per role check. Display names serve only as conversational context; only resolved identifiers grant access.

- Any confirmed authorizer activates a group for all participants. Missing metadata or unresolved identities without a confirmed authorizer suspend processing fail-closed. Confirmed absence starts the leave delay, rechecking fresh metadata before leaving; `ignore` keeps the bot inactive without leaving.
- Participant events invalidate prior cached evaluations. Disconnects and restarts require fresh confirmation. Suspended groups remain excluded from private queries until re-evaluated via activity or reconnect.
- Direct messages are accepted exclusively from authorizers, with personal scope ownership centralized in `AuthService`. `ICE_ID` (stable per installation) enables personal memory, cross-group lookups across active groups where ICE is present, and defaults DM replies to Simplified Chinese when own text or forward inversion does not specify a language. `ADMIN_NUMBERS` (optional subset of `AUTHORIZED_NUMBERS`, strictly disjoint from `ICE_ID`) unifies Admin numbers/LIDs with shared personal memory, cross-DM context, and group queries restricted to confirmed `Admin ∩ ICE` co-presence (immediately revoked if `ICE_ID` is absent, on disconnect, or when either Admin or ICE leaves).
- Authorization is deterministic. The engine re-verifies access before every paid step and before sending replies. Shadow mode records requests and sources without inserting simulated bot replies into conversation history.

## ADR-002 · Persistence

[`database.ts`](src/memory/database.ts) defines and opens `icestente.db` directly at schema version 1 (`SCHEMA_VERSION = 1`), refusing incompatible versions with zero migration code. Session storage (`wa-session.db`) and the financial ledger (`budget.db`) have independent files and lifecycles.

- [`store.ts`](src/memory/store.ts) centralizes all conversation persistence with zero SQLite triggers and zero write-only columns:
  - `messages` stores deduplicated originals by `(chat_id, wa_id)`, computing `ice_audience` directly on insert and indexing the pending audio queue partially on `(id)` (`kind = 'audio' AND media_status = 'pending'`). Audio and images/documents share `media_status`, `media_text`, `media_sha256`, `media_attempts`, and `media_next_retry_at`: audio stores its detected spoken language in `lang`, hash reuse is scoped by `(kind, media_sha256)`, bot-generated files (`is_bot = 1`) store only a compact summary in `media_text` (excluded from FTS5 and hash cache), and eligible late audio transcriptions enqueue directly into `memory_changes` within the completion transaction.
  - `chats` tracks presence state (`admin_present` as non-null integer boolean) and memory cursors, returning rows directly via `RETURNING *` on upsert and querying by unified `(type, statuses)`; `requests` stores only the six columns read at runtime (`id`, `trigger_message_id`, `status`, `target_message_id`, `response_message_id` with a partial index, and `sources`); `reactions` keeps only primary key `(message_id, participant_id)` for at most one active `👍`/`👎` reaction (normalizing skin tones and collapsing LID/phone aliases internally); `scheduled_messages` tracks per-principal pending dispatches (`admin` and `ice:<ICE_ID>`) with `#ID` resetting to `#1` when empty and compacting to `#1..#N` on Mondays from `09:00`.
  - `message_fts` (FTS5) indexes sender name, text/caption, file name, and `media_text` for human messages, supporting accent-insensitive Portuguese prefix queries and Han unigram/bigram queries directly over extracted terms.
- On `--fresh` state exports ([`state.ts`](src/ops/state.ts)), source verification checks only `wa-session.db` and `budget.db`, initializes a clean v1 `icestente.db` stamped with `kv.history_start_ms`, and validates all three databases at the destination (comparing `icestente.db` schema dynamically against a fresh in-memory v1 database). After cutover, older or undated replays are dropped and post-cutover replays strip inline text from pre-cutover quotes.
- On startup recovery, pending requests expire and in-flight media returns to a consistent state (`pending`/`none` for audio per configured mode, `none` for attachments, or `failed` if `media_ref` was already purged).

## ADR-003 · Interaction, Media, File Generation & Scheduling

[`engine.ts`](src/app/engine.ts) classifies interactions deterministically ([`interaction.ts`](src/domain/interaction.ts)), serializes work per chat, and caps concurrency at 3 active requests. Stickers are discarded on arrival. `👍`/`👎` reactions on persisted bot messages in active chats are passively stored in `reactions`.

- **Triggers & Help:** in authorized groups, the bot posts a brief Portuguese introduction when added and responds only to `@mention` (`@bot`, `@bot <request>`, `@bot help` / `@bot /help` at 0 tokens showing the group intro) or a reply to a bot message. In direct messages, it accepts forwards (single forwarded text translates directly; bursts batch into one request), natural messages, and the personal scheduling commands `/s` and `/sx` in Admin/ICE DMs — with no `help` trigger in DMs. Own non-forwarded voice notes act as user instructions; forwarded audios remain strictly third-party targets.
- **Media & Audio:** [`media-service.ts`](src/app/media-service.ts) unifies audio transcription (`gemini-4-hydrogen`, passive `eager` queue or on-demand `lazy`, 30s/90s retry backoff) and on-demand image (`jpeg`, `png`, `webp` ≤ 6 MB) and document (`.pdf`, `.docx`, `.doc`, `.xlsx`, `.xls`, `.csv`, `.txt` ≤ 12 MB, 0 passive download) reading, sharing in-flight tracking, `kind`-scoped SHA-256 reuse, and single `downloadMedia` on the WhatsApp port (validating format and byte cap once before bounded streaming download). Attachment extraction runs at max concurrency 1 on `gemini-4-neon` (`ThinkingLevel.LOW`, up to `10,240` output tokens, ~`30,000` stored chars as top summary + `\n---\n` + full body, appending `[leitura parcial]` only when cut). Audio stays integral in context and memory; attachments use a dedicated `24,000`-token full-media margin when promoted and only their short summary in background history and consolidation. For unquoted questions, `gemini-4-hydrogen` selects up to 3 unopened files from the past 72 hours under scope isolation (output cap `1,024` tokens). Technical errors are automatically sanitized in [`logger.ts`](src/ops/logger.ts) when `LOG_MESSAGE_CONTENT=false`; `403`/`404`/`410` purge `media_ref`, whereas transient errors preserve it.
- **File Generation:** [`file-gen.ts`](src/domain/file-gen.ts) consolidates intent detection, validation, sanitization, and native in-memory (`node:zlib`) assembly of `.xlsx` (tabular default), `.csv` (only when explicitly requested, with formula neutralization), and `.docx` (`.pdf` requests emit `.docx`/`.xlsx` plus a deterministic notice) under hard caps (1 file/request, ≤ 5 sheets, 500 rows × 30 cols, 40 sections / 300 blocks, 1 MB).
- **Personal Scheduled Messages:** [`personal-service.ts`](src/app/personal-service.ts) and [`personal.ts`](src/domain/personal.ts) serve authorized Admin (unified) and ICE DMs with independent queues. `/s` and `/sx <id...>` execute at 0 tokens outside `messages`/FTS5 (with in-memory deduplication and `zh` fallback for ICE). Natural scheduling composes `<SCHEDULE_TARGETS>` and `current_local_time` into the modular JSON response schema, defaults `sendAt: null` to `09:00` of the next Mon–Fri business opening, rolls back the record if confirmation delivery fails, and revalidates destination access on due dispatch (serialized in the target chat queue — discarding on confirmed revocation and deferring on disconnect or suspension).

## ADR-004 · Gemini & Financial Ledger

[`budget.ts`](src/budget.ts) unifies model pricing, the exclusively locked ledger (`budget.db`), billing-month calendar computation, and `callPaid`. It pins `gemini-4-hydrogen` (US$ 1.50 / US$ 7.50 per 1M tokens) for audio, selection, responses, file generation, and consolidation, and `gemini-4-neon` (US$ 3.00 / US$ 15.00 per 1M tokens) strictly for image/document extraction, failing closed on unpriced models. Thinking level is `LOW` for interactive/media/selection turns and `MEDIUM` for consolidation.

- The first paid step of a new request must fit within `MONTHLY_BUDGET_USD` (default **US$ 100**; `0` tracks without blocking) in the `America/Los_Angeles` billing calendar, including in-flight reservations.
- An admitted request may complete its subsequent steps and bounded retries even if spend crosses the cap; hash cache hits do not grant admission. Every passive transcription and consolidation requires independent admission.
- Settlement uses integer micro-dollars (including audio and reasoning tokens). Unbilled rejections release the reservation; ambiguous failures or restarts settle conservatively at the reserved ceiling. Exclusive SQLite locking on `budget.db` prevents concurrent instances.

## ADR-005 · Continuous Cloud Operation

A single Debian 13 `e2-micro` VM in `us-east1` hosts the Node process, paired WhatsApp session, and all three SQLite databases on persistent disk — with no HTTP server and administrative access strictly over SSH via IAP.

- Dual-stack external IPv6 + private IPv4 (for IAP and Private Google Access), with zero Cloud NAT.
- `systemd` supervises `icestente.service` and `icestente-maintenance.timer` (`/etc/icestente/.env`, `/var/lib/icestente`, `/opt/icestente/releases/<SHA>`). The four CLI utilities under [`src/ops/`](src/ops) (`managed.ts`, `state.ts`, `cloud.ts`, `network.ts`) are called directly by [`deploy/`](deploy) scripts.
- The process holding the `budget.db` lock captures an online daily snapshot of all three databases; maintenance verifies integrity, uploads a compressed archive to create-only Cloud Storage with `Content-MD5`, and publishes a content-free health metric (`custom.googleapis.com/icestente/healthy`). See the [operations guide](deploy/README.md) for details.

## ADR-006 · Contextual Memory & Isolation

### Incremental Consolidation
When replying in groups or personal Admin/ICE DMs (excluding forwards), Gemini returns modular structured JSON (`{ shouldConsolidate, reply, ... }`):
- `shouldConsolidate = true` activates consolidation within the request-completion transaction; `false` advances `chats.memory_through` (stopping before any still-pending audio).
- In active groups with confirmed ICE presence, 30 unseen human messages without a bot invocation trigger background consolidation automatically.

[`MemoryWorker`](src/app/memory-worker.ts) drains pending scopes with mandatory source-ID validation, consolidating only own non-forwarded statements in personal scopes and keeping restricted local notes separate from ICE-readable notes in groups.

### Selective Retrieval & Isolation
[`retrieval.ts`](src/memory/retrieval.ts) combines FTS5 search, consolidated notes, recent messages, original sources, and focused-document detection under the context token budget while protecting the most recent human update.

1. Groups and non-personal DMs read only their own chat. ICE's DM reads active groups with ICE presence and origin `ice_audience`; Admin's DMs share cross-DM context and read groups with confirmed `Admin ∩ ICE` co-presence and origin `ice_audience`.
2. Unquoted forwards remain local. Naming an eligible group restricts new search, note scanning, and contextual file selection to that group while keeping all eligible groups valid for prior reply evidence and source labeling; persistent ambiguity prompts the user to mention the bot directly in the target group.
3. Notes derived from restricted messages remain local to the group. The engine revalidates all original sources (including transitive sources of earlier private replies) before every paid call and before sending; when ICE or Admin leaves a group, access to that group and its continuations is revoked immediately.
