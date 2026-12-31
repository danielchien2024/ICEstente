# ICEstente Architecture

ICEstente runs as a single Node.js process executing native ESM TypeScript. At startup, the entry point connects external adapters to the application core, recovers any interrupted work safely, and coordinates graceful shutdown. No external database server, search service, or job queue is required.

| Layer | Directory | Responsibility |
| --- | --- | --- |
| **Domain** | [`src/domain`](src/domain) | Pure business rules with zero I/O: identity normalization, group access rules, interaction classification, bilingual notices, media caps, in-memory file generation, scheduling rules, local time calculations, and text utilities |
| **Application** | [`src/app`](src/app) | Orchestration, runtime authorization, on-demand audio and attachment processing, personal scheduled messages, background memory consolidation, and external port contracts |
| **Persistence & Retrieval** | [`src/memory`](src/memory) | Embedded conversation database initialization, unified repository, bilingual full-text search, selective context assembly, and focused-document detection |
| **Budget & Configuration** | [`src`](src) | Fail-closed model pricing, exclusively locked financial ledger, preventive paid-call gating, and startup environment validation |
| **WhatsApp Adapter** | [`src/whatsapp`](src/whatsapp) | Session and encryption key storage, inbound event normalization, reconnect handling, and size-bounded media transfer |
| **AI Adapter** | [`src/ai`](src/ai) | Bilingual prompt construction, structured response schemas, Gemini API integration, and token accounting |
| **Operations** | [`src/ops`](src/ops) | Privacy-preserving structured logging, managed service supervision, database snapshots/verification, cloud backup/health publishing, and network diagnostics |

External adapters sit behind explicit application ports. Automated tests swap only the external adapters and clock while running real application flows against real SQLite.

## ADR-001 · Presence & Access Control

Access is driven strictly by verified WhatsApp identities (phone numbers and privacy LIDs linked from transport events). Display names provide conversational context only and never grant permissions.

- **Groups:** a group becomes active when at least one confirmed authorizer is present, allowing all members of that group to interact with the assistant. If group membership is unavailable or contains unresolved identities with no confirmed authorizer, processing pauses immediately (fail-closed). Confirmed absence starts a configurable confirmation delay followed by a fresh recheck before leaving, or keeps the assistant silent when configured to ignore unauthorized groups.
- **Invalidation & Revocation:** participant changes invalidate cached group status. Disconnects and process restarts require fresh reconfirmation. Suspended groups stay excluded from private queries until confirmed active again.
- **Direct Messages & Scopes:** private chats are accepted exclusively from authorizers. The configured `ICE` principal gets personal memory, cross-group lookups across active groups where `ICE` is present, and Simplified Chinese as the default DM language when not dictated by the message itself. An optional unified `Admin` principal (one or more authorizers strictly distinct from `ICE`) shares one personal memory across its own DMs and can query only groups with confirmed `Admin ∩ ICE` co-presence — immediately revoked if `ICE` is absent, disconnected, or either leaves the group.
- **Deterministic Enforcement:** every authorization check uses zero AI tokens and is re-verified before each paid call and before sending a reply. Shadow mode executes the flow and records activity without sending outbound WhatsApp messages or adding simulated replies to history.

## ADR-002 · Embedded Persistence

Three isolated embedded SQLite databases separate distinct lifecycles: conversation history, paired WhatsApp session state, and the financial ledger.

- **Conversation Store:** initialized cleanly on schema version 1 with zero migrations and zero database triggers. Inbound messages are deduplicated per chat, record `ICE` visibility at arrival time, and share a unified lifecycle for audio transcripts and attachment extracts. Reuse by SHA-256 content hash is scoped by media kind so identical bytes across different media types never collide. Bot-generated files store only a compact summary (excluded from search and hash reuse). Passive feedback stores at most one active thumbs-up or thumbs-down reaction per participant per bot message, normalizing skin tones and collapsing LID/phone aliases. Pending scheduled messages are numbered per principal and reset naturally to `#1` once empty.
- **Bilingual Full-Text Search:** indexes human messages only (sender, caption/text, file name, and transcribed or extracted content), supporting accent-insensitive Portuguese matching alongside Chinese character and bigram lookup.
- **Clean Cutovers (`--fresh`):** state exports with `--fresh` verify the paired WhatsApp session and financial ledger at the source, create a brand-new conversation database stamped with the cutover timestamp, and validate all three databases at the destination. After cutover, older or undated replays are ignored and quoted previews from pre-cutover history are discarded.
- **Startup Recovery:** interrupted requests expire automatically and in-flight audio or attachments return to a safe retryable or terminal state depending on whether their download pointer is still available.

## ADR-003 · Interaction, Media, File Generation & Scheduling

Interactions are classified deterministically with zero AI calls, serialized per chat, and capped at 3 concurrent active requests. Stickers are ignored on arrival, and thumbs-up/down reactions on persisted bot messages are recorded passively.

- **Triggers & Help:** in authorized groups, the assistant posts a brief Portuguese introduction when added and responds only to `@mention` (including zero-token `@bot help` and `@bot /help`) or replies to its own messages. In authorized DMs, it accepts forwards (a single forwarded text translates directly; consecutive forwards batch into one request), natural messages, and zero-token `/s` and `/sx` scheduling commands for `Admin` and `ICE` (with no `help` trigger in DMs). Own voice notes act as spoken instructions, while forwarded voice notes stay strictly third-party content.
- **Audio & Media Processing:** audio transcription runs passively on arrival or on demand with two bounded retries (30s and 90s), keeping full transcripts available to context and memory. Images (`JPG`, `PNG`, `WEBP` up to 6 MB) and documents (`PDF`, `DOCX`, `DOC`, `XLSX`, `XLS`, `CSV`, `TXT` up to 12 MB) are never downloaded passively; they are fetched strictly on demand over size-bounded streams with single-file concurrency and per-kind hash caching. Extracted attachments store a short top summary for background history and memory consolidation, while focused or promoted files receive full extracted text within a dedicated token margin. For unquoted questions, a lightweight selection step picks up to 3 relevant unopened files from the past 72 hours under scope isolation. Permanent download errors (`403`/`404`/`410`) discard the media pointer, transient failures keep it for retry, and technical errors are scrubbed automatically when content logging is disabled.
- **Native File Generation:** spreadsheets (`.xlsx` by default, `.csv` only when explicitly requested with formula-injection neutralization) and Word documents (`.docx`) are assembled natively in memory under strict limits (1 file per request, up to 5 sheets, 500 rows × 30 columns, 40 sections / 300 blocks, and 1 MB). Requests for PDF output generate `.docx` or `.xlsx` along with a short export note.
- **Personal Scheduled Messages:** `Admin` (unified) and `ICE` DMs maintain independent queues. Listing (`/s`) and cancellation (`/sx`) execute at zero AI cost outside conversation history. Natural-language scheduling validates eligible destinations and local time (defaulting to `09:00` on the next weekday business opening when no exact time is given), rolls back automatically if the confirmation fails to send, and revalidates destination access at delivery time — discarding on confirmed revocation and deferring on temporary disconnect or suspension.

## ADR-004 · AI Models & Financial Governance

Model usage is split across two pinned Gemini tiers: a fast general model for audio transcription, file selection, responses, file generation, and memory consolidation (with higher reasoning reserved for consolidation), and a dedicated multimodal model for image and document extraction. Unpriced models are rejected fail-closed.

- **Preventive Budgeting:** before every paid API call, the estimated cost is reserved in integer micro-dollars (covering input, audio, output, and reasoning tokens) against a configurable monthly USD allowance in the `America/Los_Angeles` billing calendar (default US$ 100; `0` tracks spend without blocking).
- **Admission & Settlement:** a new request starts only if its first paid step fits within the remaining monthly balance; once admitted, its continuation steps and bounded retries may finish cleanly. Content-hash cache hits never grant admission, and passive audio or consolidation work requires independent admission. Unbilled rejections release reservations immediately, ambiguous failures or restarts settle conservatively at the reserved ceiling, and an exclusive lock on the financial ledger prevents two bot instances from running concurrently.

## ADR-005 · Continuous Cloud Operation

Production runs on a single Debian 13 `e2-micro` VM in `us-east1` with no HTTP server and administrative SSH restricted exclusively to Identity-Aware Proxy (IAP).

- **Networking & Supervision:** dual-stack networking uses external IPv6 for outbound traffic and private IPv4 for IAP and Google APIs, eliminating Cloud NAT. System services supervise the bot process and a periodic maintenance timer with isolated configuration, state, and release directories.
- **Backups & Health:** the running process captures daily online snapshots of all three SQLite databases. Maintenance validates database integrity, uploads a compressed archive with checksum verification to a write-only private Cloud Storage bucket, and publishes content-free health heartbeats. See [deploy/README.md](deploy/README.md) for the full operational guide.

## ADR-006 · Contextual Memory & Isolation

### Incremental Consolidation
Replies in groups and non-forwarded replies in `Admin` or `ICE` DMs evaluate whether recent messages introduced durable facts worth persisting:
- When new durable facts appear, background consolidation is scheduled atomically as the reply completes; otherwise, the seen-message watermark advances without spending consolidation tokens (stopping before any still-pending audio).
- In active groups with confirmed `ICE` presence, 30 unseen human messages without a bot invocation also trigger background consolidation automatically.

Background consolidation validates source traceability on every note, includes only the executive's own non-forwarded statements in personal scopes, and keeps restricted group notes isolated from `ICE`-visible notes.

### Selective Retrieval & Isolation
Context assembly combines bilingual full-text search, consolidated notes, recent messages, original sources, and focused-document detection within the token budget while always protecting the latest human update.

1. **Scope Boundaries:** groups and standard DMs see only their own chat. `ICE`'s DM can search active groups where `ICE` is present and messages were visible to `ICE` at arrival; `Admin`'s DMs share cross-DM context and can search only groups with confirmed `Admin ∩ ICE` co-presence and `ICE` visibility at arrival.
2. **Focus & Ambiguity:** unquoted forwards remain local. Mentioning an eligible group by name narrows new search, note lookup, and contextual file selection to that group while keeping all eligible groups valid for earlier reply evidence; if ambiguity remains, the assistant asks to be mentioned directly in the target group.
3. **Continuous Revalidation:** notes derived from restricted traffic never leave their group. All original sources — including transitive sources behind earlier private replies — are revalidated before every paid call and before sending, so leaving a group revokes access immediately.
