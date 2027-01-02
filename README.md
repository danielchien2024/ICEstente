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
| **Working Groups** | Fast threads mixing Portuguese and Mandarin with suppliers, brokers, lawyers, or partners | Stays silent until `@mentioned` or replied to; interprets in the opposite language while preserving deadlines, currencies, Chinese numeric units (`万` / `亿`), and trade codes |
| **Voice Notes** | Long Portuguese, Mandarin, or code-switched audio messages | Transcribes once automatically and reuses the transcript across follow-ups and history lookups |
| **Incoming Files** | Photos, PDFs, contracts, and spreadsheets dropped into busy chats | Opens images (`JPG`, `PNG`, `WEBP`) and documents (`PDF`, `DOCX`, `DOC`, `XLSX`, `XLS`, `CSV`, `TXT`) strictly on demand, including finding relevant recent attachments automatically |
| **File Generation** | Need a spreadsheet, translated contract, or report directly in chat | Generates ready-to-use Excel workbooks (`.xlsx`), `.csv` exports on request, and Word documents (`.docx`) from conversation context or focused files |
| **Private Forwards** | Forward a single message or a burst of messages and voice notes to DM | Translates single text forwards directly or groups consecutive forwards into one concise briefing |
| **Cross-Group Queries** | Ask in private what was agreed across multiple working groups | Searches only active groups where the executive is present and cites the relevant context |
| **Business-Hours Scheduling** | Draft a follow-up in private by text or voice for yourself or an eligible group | Schedules delivery in natural language, defaulting to `09:00` on the next weekday opening, with zero-cost listing (`/s`) and cancellation (`/sx`) |

## Privacy, Access Governance & Cost Control

| Guarantee | What It Means in Practice |
| --- | --- |
| **Presence-Based Access** | Groups stay active only while an authorized principal is present; uncertain membership pauses immediately, and lost access stops replies with optional automatic exit. |
| **Strict Memory Isolation** | Group answers never leak across groups; private queries exclude periods when a principal was absent and keep each executive workspace separate. |
| **Predictable Monthly Spend** | Paid AI calls run under a configurable monthly USD cap; authorization, help, reactions, `/s` / `/sx`, and scheduled dispatches consume zero AI tokens. |
| **Content-Free Logs** | Message text, transcripts, file names, attachment extracts, and scheduled message content are omitted from operational logs by default. |

---

## Engineering Architecture

Built as a lean, single-process production system focused on operational simplicity, strict isolation, and low recurring infrastructure cost:

| Layer | How It Is Built |
| --- | --- |
| **Core & Adapters** | Runs natively on Node.js ≥ 26 with TypeScript and zero build step. Pure domain logic sits behind explicit ports, decoupled from WhatsApp and Gemini with minimal runtime dependencies. |
| **Storage & Search** | Three independent embedded SQLite databases separate conversations, WhatsApp session credentials, and spend tracking. Bilingual full-text indexing pairs accent-insensitive Portuguese lookup with Chinese bigram search, selective token-budgeted context assembly, and source-traced incremental memory consolidation. |
| **Media & File Engine** | Size-bounded streaming downloads, single-file attachment concurrency, per-kind content-hash caching, and native in-memory `.xlsx`/`.csv`/`.docx` assembly with formula-injection protection and zero raw binaries persisted on disk. |
| **Financial & Log Controls** | Preventive micro-dollar reservations with fail-closed model pricing, automatic log scrubbing for content and technical errors, and cryptographic message resends limited strictly to the assistant's own replies. |
| **Cloud Operations** | Deterministic offline test suite over real SQLite and transport fakes; deployed on one hardened IPv6-first Google Cloud VM with validated daily online snapshots in write-only cloud storage and automated health heartbeats. |

## Local Verification

Requires **Node.js >= 26**. The automated test suite runs 100% offline with zero network calls or API keys:

```bash
npm ci
npm run typecheck
npm test
```

### Technical Documentation
- [Architecture & ADRs](ARCHITECTURE.md)
- [Cloud Operations & Deployment Guide](deploy/README.md)
- [Third-Party Notices](THIRD_PARTY_NOTICES.md)
