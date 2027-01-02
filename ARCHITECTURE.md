# ICEstente Architecture

ICEstente runs as one Node.js process executing native ESM TypeScript with no external database, search service, or job queue. External adapters sit behind explicit application ports; offline tests swap only adapters and clock against real SQLite.

| Layer | Directory | Responsibility |
| --- | --- | --- |
| **Domain** | [`src/domain`](src/domain) | Pure, I/O-free rules: identity, access, triggers, notices, media limits, file generation, scheduling, clock, and text |
| **Application** | [`src/app`](src/app) | Orchestration, authorization, media/audio lifecycle, personal scheduling, memory consolidation, and ports |
| **Persistence** | [`src/memory`](src/memory) | Embedded conversation store, bilingual full-text search, selective retrieval, and focused-document detection |
| **Budget & Config** | [`src`](src) | Fail-closed pricing, exclusively locked spend ledger, paid-call gating, and startup validation |
| **WhatsApp** | [`src/whatsapp`](src/whatsapp) | Session/key storage, event normalization, reconnect handling, and bounded media transfer |
| **AI** | [`src/ai`](src/ai) | Bilingual prompts, structured outputs, Gemini API integration, and token accounting |
| **Operations** | [`src/ops`](src/ops) | Sanitizing logger, process supervision, snapshots/verification, cloud publishing, and network checks |

## ADR-001 · Presence & Access Control

Access relies strictly on verified WhatsApp identities (phones and linked privacy LIDs); display names provide context only.

- **Fail-Closed Groups:** Any confirmed authorizer activates a group for all members. Missing metadata or unresolved identities without a confirmed authorizer suspend processing immediately; confirmed absence triggers a delayed recheck before leaving (or stays silent in ignore mode).
- **Invalidation:** Participant changes invalidate cached membership; disconnects and restarts require fresh confirmation. Suspended groups stay excluded from private queries until reconfirmed active.
- **Principal Scopes:** Direct messages accept authorizers only. **`ICE`** — the primary Mandarin-speaking executive (the namesake of *ICEstente*) — gets personal memory, Simplified Chinese defaults, and queries across active groups where `ICE` is present. **`Admin`** — operational leadership, strictly distinct from `ICE` — shares one workspace across its DMs and queries only groups with confirmed `Admin ∩ ICE` co-presence, revoked immediately if either leaves or disconnects.
- **Deterministic Enforcement:** Access checks use zero AI tokens and re-run before every paid call and outbound send. Shadow mode runs without sending replies or storing simulated bot messages.

## ADR-002 · Embedded Persistence

Three isolated SQLite databases separate independent lifecycles: conversations, paired WhatsApp session state, and the spend ledger.

- **Clean v1 Store:** The conversation database initializes directly at schema version 1 with zero migrations and zero triggers. Messages deduplicate per chat, record `ICE` visibility on arrival, and scope SHA-256 hash reuse by media kind so different media types never collide.
- **Derived State & Search:** Bot-generated files store only compact summaries outside search and hash cache; feedback keeps at most one active thumbs-up/down per participant per bot message; pending schedules reset naturally to `#1` once empty. Full-text search indexes human messages only, pairing accent-insensitive Portuguese matching with Chinese unigram/bigram lookup.
- **Cutovers & Recovery:** Clean cutovers (`--fresh`) preserve the verified session and ledger with a fresh cutover-stamped conversation store, dropping older replays. Startup expires interrupted requests and returns in-flight media to a safe state.

## ADR-003 · Interaction, Media, Files & Scheduling

Interactions classify deterministically (zero AI calls), serialize per chat, and cap concurrency to fit small hosts.

- **Triggers & Help:** Authorized groups respond only to `@mention` (including zero-token help) or replies to the bot. Authorized DMs accept single/batched forwards, natural requests, and zero-token `/s` and `/sx` commands for `Admin` and `ICE` (no DM help trigger); own voice notes act as instructions, while forwarded audios stay third-party content.
- **On-Demand Media:** Audio transcribes passively or on demand with bounded retries and stays integral in context. Images and documents stream strictly on demand under size caps, single-file concurrency, and per-kind hash caching. Background history uses short summaries while focused files use a dedicated full-text margin; unquoted questions may select recent unopened files under scope isolation. Permanent download errors clear pointers, transient ones keep them, and technical errors scrub automatically unless content logging is enabled.
- **Native Files & Scheduling:** Spreadsheets (`.xlsx` default; `.csv` only if requested, with formula neutralization) and `.docx` files build natively in memory under hard caps (PDF requests return `.docx`/`.xlsx` plus an export note). Natural scheduling validates destinations and local business hours, rolls back if confirmation fails, and revalidates access on delivery.

## ADR-004 · AI Tiers & Financial Governance

Two pinned Gemini tiers separate fast general reasoning (with higher reasoning for memory consolidation) from dedicated multimodal extraction; unpriced models fail closed.

- **Preventive Budgeting:** Every paid call reserves estimated integer micro-dollars against a monthly USD cap in the `America/Los_Angeles` billing calendar.
- **Admission & Locking:** New work starts only when its first paid step fits within remaining allowance; admitted requests may finish continuations and retries, while cache hits never grant admission and passive work admits independently. Unbilled rejections release reservations, ambiguous failures or restarts settle conservatively, and an exclusive ledger lock blocks concurrent instances.

## ADR-005 · Continuous Cloud Operation

Production runs on one hardened Debian `e2-micro` VM with no HTTP server and administrative SSH restricted to Identity-Aware Proxy (IAP).

- **Networking & Supervision:** Outbound traffic uses external IPv6 while private IPv4 serves IAP and Google APIs, eliminating Cloud NAT. System services isolate state, configuration, and immutable releases.
- **Backups & Health:** The process captures daily online snapshots of all three databases; periodic maintenance verifies integrity, uploads checksummed archives to a write-only private bucket, and publishes content-free health heartbeats. See [deploy/README.md](deploy/README.md).

## ADR-006 · Contextual Memory & Isolation

- **Incremental Consolidation:** Replies in groups and non-forwarded personal DMs trigger atomic background consolidation only when new durable facts appear; otherwise the watermark advances without consolidation spend (stopping before pending audio). Active `ICE` groups also consolidate silently after sustained traffic, enforcing source traceability, own-statement rules in personal scopes, and separation between restricted and `ICE`-visible notes.
- **Selective Retrieval & Revalidation:** Context assembly balances full-text matches, notes, recent messages, originals, and focused documents within the token budget while protecting the latest human update. Private queries stay within `ICE` or `Admin ∩ ICE` scopes (plus arrival visibility); naming an eligible group narrows new search while keeping prior reply evidence valid, and every source revalidates before each paid call and outbound send.
