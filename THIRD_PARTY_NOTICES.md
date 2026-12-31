# Third-Party Notices

This document records third-party code and reference material reused in ICEstente along with their respective licenses.

## WispBot

- **Project:** https://github.com/najibelmokhtari/wispbot
- **Reference version:** commit `6e48097`
- **License:** MIT
- **Usage in ICEstente:** architectural reference and selective reuse of Baileys message normalization, exponential reconnect backoff, and offline catch-up detection patterns (rewritten in TypeScript for Baileys v7).

| ICEstente File | WispBot Origin | Usage Summary |
| --- | --- | --- |
| `src/whatsapp/normalize.ts` | `src/bot.js` (L183–247) | Text, media, quote extraction, and message-kind mapping adapted for Baileys v7 |
| `src/whatsapp/baileys-adapter.ts` | `src/bot.js` (L623–664, L987–1267) | Exponential reconnect backoff, offline message detection, and LID collection patterns (without self-update) |

```
MIT License

Copyright (c) 2026 Najib El Mokhtari

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### Attribution Header Template for Ported Files

```ts
// Portions adapted from WispBot (https://github.com/najibelmokhtari/wispbot)
// Copyright (c) 2026 Najib El Mokhtari — MIT License (see THIRD_PARTY_NOTICES.md)
```
