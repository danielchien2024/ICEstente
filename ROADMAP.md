# ICEstente — Visão de Produção e Critérios Permanentes

O **ICEstente** opera continuamente em produção como intérprete conversacional bilíngue (`pt-BR ⇄ zh-Hans`) com memória contextual no WhatsApp, rodando em instância única `e2-micro` (`us-east1-b`, Debian 13, Node 26 nativo, SQLite embarcado e backup diário no Cloud Storage).

## Capacidades em produção

- **Interpretação e memória contextual:** tradução, explicação de nuances, transcrição de áudios (reuso por hash SHA-256), consolidação incremental dinâmica de notas com rastreabilidade de fontes (`messages.id`) e isolamento estrito entre conversas.
- **Mídia sob demanda e geração de arquivos:** leitura sob demanda de imagens (`jpeg`, `png`, `webp` até 6 MB) e documentos (`.pdf`, `.docx`, `.doc`, `.xlsx`, `.xls`, `.csv`, `.txt` até 12 MB) com cache por hash de conteúdo sem vazamento de metadados, seleção contextual limitada (até 3 arquivos) e geração nativa em memória de `.xlsx`, `.csv` e `.docx` (até 1 MB).
- **Escopos pessoais de ICE e Admin:**
  - **ICE (`ICE_ID`):** memória pessoal, consultas entre grupos ativos com presença confirmada, fallback padrão em chinês simplificado no DM, tarefas (`/t`, `/ok`) e mensagens agendadas (`/s`, `/sx` e criação natural).
  - **Admin (`ADMIN_NUMBERS`):** identidade unificada entre seus DMs com memória pessoal compartilhada, leitura cruzada entre DMs, consultas em grupos restritas à co-presença `Admin ∩ ICE`, tarefas e agendamentos próprios independentes de ICE.
- **Feedback passivo:** captura silenciosa de reações `👍`/`👎` sobre mensagens persistidas do assistente em `reactions`, sem gerar respostas ou custo de IA.

## Critérios permanentes de operação e aceite

| Dimensão | Critério permanente |
| --- | --- |
| **Sigilo e isolamento** | Zero vazamentos entre grupos, entre DMs de Admin e ICE ou de períodos de ausência de ICE. Logs padrão (`LOG_MESSAGE_CONTENT=false`) nunca gravam textos, transcrições, extrações, nomes de arquivo, tarefas, textos agendados ou credenciais. |
| **Controle financeiro** | Toda etapa paga passa pelo `BudgetLedger` em `budget.db` sob o teto mensal `MONTHLY_BUDGET_USD` (padrão US$ 100; `0` registra sem bloquear). Operações determinísticas (presença, gatilhos, `/t`, `/ok`, `/s`, `/sx`, lembretes, disparos vencidos, `help`, reações) custam 0 tokens. |
| **Estabilidade e capacidade** | Processo supervisionado via `systemd` (`icestente.service` e `icestente-maintenance.timer`), sem reinícios inesperados (`NRestarts=0`), sem eventos OOM no kernel, swap de 1 GiB ativa em `/icestente.swap` e > 2 GiB livres em `/var/lib/icestente`. |
| **Continuidade e backup** | Backup diário íntegro (`PRAGMA quick_check=ok` em `icestente.db`, `wa-session.db`, `budget.db`) enviado com checksum para `gs://<projeto>-icestente/daily/` e sinal de saúde publicado em `custom.googleapis.com/icestente/healthy` com alerta externo de ausência. |
| **Qualidade e entrega** | Alterações exigem `npm run typecheck` estrito, `npm test` 100% offline passando, documentação/ADR atualizada, zero dependências sem justificativa e versão anterior mantida em `/opt/icestente/releases/` para reversão imediata. |

Consulte a [arquitetura](ARCHITECTURE.md) para as decisões técnicas (ADR) e o [guia de implantação](deploy/README.md) para provisionamento, atualização, monitoramento e restauração.
