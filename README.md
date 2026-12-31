# ICEstente

> **A bilingual conversational interpreter and private executive assistant for teams and businesses in Brazil operating in Portuguese and Mandarin (`pt-BR ⇄ zh-Hans`) on WhatsApp.**
>
> Bilingual teams in Brazil coordinate daily across Portuguese and Mandarin — juggling fast-moving WhatsApp groups, long voice notes, invoices, contracts, and spreadsheets. **ICEstente** stays quietly inside those chats, keeps track of what was actually decided, and steps in only when called.

## How It Works

```mermaid
flowchart LR
  subgraph G["Portuguese ⇄ Mandarin Working Groups"]
    G1["Silent context tracking"] --> G2["On-demand @ICEstente or reply"]
    G2 --> G3["pt-BR ⇄ zh-Hans interpretation, voice & files"]
  end

  subgraph D["Private Executive DM"]
    D1["Forwarded text & voice bursts"] --> D2["Instant translation or grouped summary"]
    D3["Cross-group questions"] --> D4["Answers from active groups you belong to"]
    D5["Natural scheduling /s /sx"] --> D6["Timed delivery at next business opening"]
  end

  subgraph C["Governance & Controls"]
    C1["Presence-based group access"]
    C2["Scoped memory isolation"]
    C3["Monthly API budget cap & redacted logs"]
  end

  G3 -.->|"Strict group boundary"| C2
  D4 -.->|"Authorized groups only"| C1
  G --> C3
  D --> C3
```

## Real-World WhatsApp Use Cases

| Workspace | Situation in WhatsApp | What ICEstente Delivers |
| --- | --- | --- |
| **Working Groups** | Fast threads mixing Portuguese and Mandarin with suppliers, brokers, lawyers, or partners | Stays 100% silent until `@mentioned` or replied to; interprets messages in the opposite language while preserving deadlines, currencies, Chinese numeric units (`万` / `亿`), and trade codes |
| **Voice Notes** | Long Portuguese, Mandarin, or code-switched audio messages | Transcribes automatically once and reuses the transcript across follow-up questions and history searches |
| **Incoming Files** | Photos, screenshots, PDFs, contracts, and Excel sheets dropped into busy threads | Zero wasted downloads on arrival; opens images (`JPG`, `PNG`, `WEBP`) and documents (`PDF`, `DOCX`, `DOC`, `XLSX`, `XLS`, `CSV`, `TXT`) strictly on demand — including finding relevant recent files automatically |
| **File Generation** | Need a clean spreadsheet, translated contract, or structured report directly in chat | Builds and sends ready-to-use Excel workbooks (`.xlsx`), `.csv` exports (when explicitly requested), and Word documents (`.docx`) straight from conversation context or focused attachments |
| **Private Forwards** | Forward a single foreign-language message or a burst of messages and voice notes to DM | Translates single text forwards directly, or batches consecutive forwards into one clear executive briefing |
| **Cross-Group Queries** | Ask in private what was agreed across multiple supplier or logistics groups | Searches only active groups where the executive is present and cites the exact context without digging through dozens of chats |
| **Business-Hours Scheduling** | Draft a follow-up in private (by text or voice) for yourself or an eligible group | Schedules delivery in natural language, automatically defaulting to `09:00` of the next Mon–Fri business opening when no exact hour is given, with zero-cost listing (`/s`) and cancellation (`/sx`) |

## Privacy, Access Governance & Cost Control

| Guarantee | What It Means in Practice |
| --- | --- |
| **Presence-Based Access** | A group remains active only while an authorized principal is present. If membership cannot be confirmed, processing pauses immediately; if authorization is lost, the assistant stops and can automatically leave after reconfirmation. |
| **Strict Memory Isolation** | Group replies never leak information into other groups. Private cross-group lookups never surface messages from periods when a principal was absent, and each executive's personal workspace stays isolated. |
| **Predictable Monthly Spend** | Every AI call runs under a configurable monthly USD ceiling. Routine operations — access checks, group help, feedback reactions, `/s` / `/sx` commands, and scheduled dispatches — consume zero AI tokens. |
| **Content-Free Production Logs** | Message bodies, voice transcripts, file names, attachment extracts, and scheduled message text are stripped from structured operational logs by default. |

---

## Engineering Architecture

Built as a lean, single-process production system prioritizing operational simplicity, strict data isolation, and low recurring infrastructure cost:

| Layer | Engineering Highlights |
| --- | --- |
| **Layered Core & Adapters** | Runs natively on Node.js ≥ 26 with TypeScript and zero build step. Pure business rules sit at the center, cleanly decoupled from the WhatsApp and Gemini integrations behind explicit boundaries and minimal runtime dependencies. |
| **Local Storage & Bilingual Search** | Three independent embedded SQLite databases separate conversation history, WhatsApp session credentials, and financial tracking. Bilingual full-text search combines accent-insensitive Portuguese matching with Chinese character/bigram lookup, selective token-budgeted context assembly, and incremental memory consolidation with mandatory source traceability. |
| **On-Demand Media & Native Files** | Voice notes are transcribed once and reused; images and documents are downloaded on demand through size-bounded streams with single-file concurrency, duplicate-content caching, and automatic selection of relevant recent attachments. Spreadsheets (`.xlsx`, `.csv`) and Word documents (`.docx`) are generated natively in memory with formula-injection protection and zero raw binaries persisted on disk. |
| **Budget & Security Controls** | Every AI step reserves spend preventively under a configurable monthly USD ceiling with fail-closed model pricing. Structured operational logs scrub message content and technical error details by default, and cryptographic message resends are restricted strictly to the assistant's own replies. |
| **Continuous Operations** | Verified by a fast, deterministic offline test suite using real SQLite and transport fakes. Hosted on a single hardened Google Cloud VM over IPv6 with daily online snapshots validated for integrity, uploaded to write-only cloud storage, and paired with automated health heartbeats. |

### Technical Documentation
- [Architecture & ADRs](ARCHITECTURE.md)
- [Cloud Operations & Deployment Guide](deploy/README.md)
- [Third-Party Notices](THIRD_PARTY_NOTICES.md)
