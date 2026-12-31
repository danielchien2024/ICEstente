# ICEstente

**A bilingual conversational interpreter and executive assistant for Brazil ⇄ China operations on WhatsApp.**

Cross-border teams running business between Brazil and China live inside WhatsApp — juggling fast-moving groups with customs brokers, suppliers, lawyers, accountants, and partners across Portuguese and Mandarin, long voice notes, invoices, contracts, spreadsheets, and an 11-hour time-zone gap. Generic translators miss context, distort numbers or commercial terms, and lose track of what was actually agreed days earlier.

**ICEstente** sits quietly inside those WhatsApp conversations, remembers the working context, and steps in only when called.

## How It Works in Practice

### Working Groups
- **Context-aware interpretation (`pt-BR ⇄ zh-Hans`):** stays completely silent during normal traffic and responds only when mentioned or replied to. Explains messages, replies, and voice notes in the opposite language while preserving deadlines, commercial conditions, currencies, Chinese numeric units (`万` / `亿`), and technical codes.
- **Voice notes without friction:** transcribes Portuguese and Mandarin audio (including code-switching) automatically once and reuses the transcript across follow-up questions and history lookups.
- **Strict group boundaries:** every group's memory and answers stay confined to that group alone.

### On-Demand File Reading & Generation
- **Reads real business documents on demand:** opens images (`JPG`, `PNG`, `WEBP`) and documents (`PDF`, `DOCX`, `DOC`, `XLSX`, `XLS`, `CSV`, `TXT`) only when needed — including finding and opening relevant recent attachments automatically when someone asks a question about them.
- **Delivers ready-to-use files in WhatsApp:** generates clean, formatted Excel workbooks (`.xlsx`), `.csv` exports (when explicitly requested), and Word documents (`.docx`) directly from conversation data or focused source documents.

### Private Executive Assistant (Direct Messages)
- **Instant handling of forwards:** forward a single message for direct translation, or forward a burst of messages and voice notes to get one consolidated explanation.
- **Cross-group visibility:** executives can ask in private about updates, decisions, or commitments across any active group they belong to — without digging through dozens of threads.
- **Personal tasks & weekday reminders:** track open action items privately with zero AI cost, automatically kept visible as read-only context during private queries and delivered in a clean weekday morning summary.
- **Time-zone-aware scheduling:** schedule messages to yourself or to eligible working groups in natural language (text or voice), automatically defaulting to the next business-day opening (`09:00` local time) when no exact hour is specified.

### Privacy, Access Governance & Cost Control
- **Presence-based authorization:** a group stays active only while an authorized principal is present; if authorization is lost or uncertain, the assistant stops immediately and can leave unauthorized groups after reconfirmation.
- **Scoped memory isolation:** private lookups never cross unauthorized boundaries, never leak messages from periods when a principal was absent, and separate each executive's personal workspace.
- **Predictable spend & content-free logs:** every AI step runs under a configurable monthly budget cap, routine operations (authorization, commands, reminders, schedules, feedback reactions) consume zero AI tokens, and production logs omit message bodies, transcripts, and file names by default.

---

## Engineering Overview

Designed as a lean, resilient, single-process production system built for minimal operational overhead and strict data isolation:

- **Runtime & architecture:** Node.js ≥ 26 running native ESM TypeScript (`erasableSyntaxOnly`, zero build step) with a pure, I/O-free domain layer (`src/domain`) decoupled from WhatsApp (Baileys v7) and Gemini (`@google/genai`) through explicit ports (`src/app/ports.ts`).
- **Embedded persistence & bilingual retrieval:** three isolated `node:sqlite` databases (clean v1 conversation schema with zero triggers, dedicated WhatsApp Signal/session store, and an exclusively locked micro-dollar financial ledger) paired with accent-insensitive Portuguese + Han unigram/bigram FTS5 search, selective token-budgeted retrieval, and incremental LLM memory consolidation with mandatory source-ID traceability.
- **Zero-dependency document pipeline & media guards:** streaming size-bounded downloads, concurrency-capped on-demand extraction (`gemini-4-neon`) with `kind`-scoped SHA-256 deduplication, and native in-memory `.xlsx`/`.csv`/`.docx` assembly built directly on `node:zlib` (zero binary persistence in SQLite, CSV formula-injection neutralization).
- **Financial & operational discipline:** preventive budget reservation/settlement (`callPaid`), automatic log redaction and technical error sanitization, 100% offline deterministic `node:test` suite using fakes and real SQLite, and continuous single-VM Google Cloud hosting (`e2-micro`, IPv6-first, `systemd` hardening, online SQLite snapshots uploaded with MD5 checksums to Cloud Storage, and Cloud Monitoring health heartbeats).

### Project Documentation
- [Architecture & ADRs](ARCHITECTURE.md)
- [Production Vision & Permanent Criteria](ROADMAP.md)
- [Cloud Operations & Deployment Guide](deploy/README.md)
- [Third-Party Notices](THIRD_PARTY_NOTICES.md)
