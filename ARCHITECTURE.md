# Arquitetura do ICEstente

Um processo Node.js executa TypeScript nativo em ESM. [`main.ts`](src/main.ts) conecta os adaptadores ao núcleo, recupera o trabalho interrompido e coordena o encerramento. Nenhum serviço de busca ou fila externo é necessário.

| Responsabilidade | Código |
| --- | --- |
| Identidade, acesso de grupo, interação, respostas fixas, mídia, arquivos em memória, tarefas/agendamentos, relógio local e texto puro | [`domain`](src/domain) |
| Orquestração, acesso em runtime, mídia/áudio, escopo pessoal (tarefas e agendamentos) e consolidação de memória | [`app`](src/app) |
| Schema v1 SQLite, repositório único, busca FTS5, seleção de contexto e documentos em foco | [`memory`](src/memory) |
| Preços, razão financeiro exclusivo e wrapper de chamadas pagas | [`budget.ts`](src/budget.ts) |
| Sessão, eventos e download/envio de mídia do Baileys | [`whatsapp`](src/whatsapp) |
| Prompts, schemas estruturados, chamadas ao SDK Gemini e uso de tokens | [`ai`](src/ai) |
| Configuração, logger com sanitização e utilitários CLI da VM | [`config.ts`](src/config.ts) e [`ops`](src/ops) |

Os adaptadores implementam [`WhatsAppPort` e `LlmPort`](src/app/ports.ts). Os testes substituem os adaptadores e o relógio mantendo o fluxo da aplicação e o SQLite real.

## ADR-001 · Presença e acesso

[`AuthService`](src/app/auth-service.ts) resolve telefones e LIDs pelos vínculos aprendidos do WhatsApp e aplica regras unificadas por escopo (`local`, `ice`, `admin`). Nomes de exibição servem apenas como contexto; somente identificadores resolvidos concedem acesso.

- Um autorizador confirmado ativa o grupo para todos os participantes. Falta de metadados ou identidade incerta suspende o processamento. Ausência confirmada inicia a espera para saída, com nova verificação após o prazo configurado. A opção `ignore` mantém o bot inativo no grupo.
- Eventos de participantes invalidam a avaliação anterior. Desconexões e reinícios exigem nova confirmação. Grupos suspensos ficam fora das consultas privadas até reavaliação por atividade ou reconexão.
- O privado aceita apenas autorizadores, com titularidade pessoal centralizada em `AuthService`. `ICE_ID` (estável na instalação) libera memória pessoal, consultas nos grupos ativos em que ICE está presente e usa chinês simplificado como idioma padrão no DM quando texto próprio ou inversão de encaminhamento não definirem o idioma. `ADMIN_NUMBERS` (opcional, subconjunto de `AUTHORIZED_NUMBERS` disjunto de `ICE_ID`) unifica os números/LIDs do Admin com memória pessoal única, leitura cruzada entre seus DMs e consulta a grupos restrita à co-presença confirmada `Admin ∩ ICE` (revogada imediatamente sem `ICE_ID`, em desconexão ou na saída do Admin ou de ICE).
- A autorização é determinística. O motor verifica o acesso antes de cada tentativa paga e antes do envio. O modo sombra registra a solicitação e suas fontes sem inserir resposta simulada no histórico.

## ADR-002 · Persistência

[`database.ts`](src/memory/database.ts) define e abre `icestente.db` na versão 1 (`SCHEMA_VERSION = 1`), recusando versões incompatíveis. Sessão (`wa-session.db`) e orçamento (`budget.db`) têm arquivos e ciclos de vida independentes.

- [`store.ts`](src/memory/store.ts) centraliza toda a persistência de conversas sem triggers SQLite e sem colunas somente-escrita:
  - `messages` armazena originais deduplicados por `(chat_id, wa_id)`, calculando `ice_audience` diretamente na inserção e indexando a fila de áudio pendente parcialmente sobre `(id)` (`kind = 'audio' AND media_status = 'pending'`). Áudio e imagem/documento compartilham `media_status`, `media_text`, `media_sha256`, `media_attempts` e `media_next_retry_at`: o idioma detectado do áudio grava em `lang`, a busca por hash é escopada por `(kind, media_sha256)`, arquivos gerados pelo bot (`is_bot = 1`) guardam apenas o resumo compacto em `media_text` (fora do FTS5 e do cache por hash) e transcrições tardias elegíveis são enfileiradas em `memory_changes` na própria transação de conclusão do áudio.
  - `chats` mantém estado de presença (`admin_present` inteiro booleano não nulo) e cursores de memória; `requests` mantém apenas os seis campos lidos em runtime (`id`, `trigger_message_id`, `status`, `target_message_id`, `response_message_id` com índice parcial e `sources`); `reactions` mantém apenas a chave primária `(message_id, participant_id)` com no máximo 1 reação ativa (`👍`/`👎`, normalizando tons de pele e colapsando aliases LID/telefone internamente); `tasks` e `scheduled_messages` (sem `created_at` em agendamentos) compartilham rotinas internas de itens numerados por titular (`admin` e `ice:<ICE_ID>`), com sequência `#ID` reiniciando em `#1` ao esvaziar e compactação para `#1..#N` às segundas-feiras a partir das `09:00`.
  - `message_fts` (FTS5) indexa nome do remetente, texto/legenda, nome do arquivo e `media_text` das mensagens humanas, aceitando prefixos sem acentos em português e bigramas/termos Han em chinês.
- Em exportações com `--fresh` ([`state.ts`](src/ops/state.ts)), a origem valida apenas `wa-session.db` e `budget.db`, o novo `icestente.db` v1 recebe `kv.history_start_ms` e o destino é validado integralmente nos três bancos. Após o corte, notificações e sincronizações anteriores ou sem data são ignoradas, e sincronizações posteriores não recuperam texto embutido de citações antigas.
- Na recuperação de inicialização, solicitações pendentes expiram e mídias em processamento retornam ao estado compatível (`pending`/`none` para áudio conforme o modo configurado, `none` para imagens/documentos, ou `failed` se `media_ref` já foi descartado).

## ADR-003 · Interação, mídia, geração e escopo pessoal

[`engine.ts`](src/app/engine.ts) classifica a interação sem IA ([`interaction.ts`](src/domain/interaction.ts)), serializa pedidos por conversa e permite até 3 solicitações concorrentes. Figurinhas são descartadas na entrada. Reações `👍`/`👎` sobre mensagens persistidas do bot em conversas ativas são registradas passivamente em `reactions`.

- **Gatilhos e ajuda:** em grupos autorizados, o bot envia uma apresentação curta em português ao ser adicionado e responde apenas a `@menção` (`@bot`, `@bot <pedido ou pergunta>`, `@bot help` / `@bot /help` a 0 tokens exibindo a apresentação curta de grupo) ou resposta ao próprio bot. No privado, aceita encaminhamentos (texto encaminhado avulso usa tradução direta; sequência próxima é agrupada), mensagens naturais e os comandos pessoais `/t`, `/ok`, `/s`, `/sx` nos DMs de Admin e ICE — sem gatilho `help` nos DMs. A transcrição de áudio próprio não encaminhado atua como instrução do usuário; áudios encaminhados permanecem estritamente como alvo de terceiros.
- **Mídia e áudio:** [`media-service.ts`](src/app/media-service.ts) unifica transcrição de áudio (`gemini-4-hydrogen`, fila passiva `eager` ou sob demanda `lazy`, retentativas em 30s e 90s) e leitura/seleção sob demanda de imagens (`jpeg`, `png`, `webp` até 6 MB) e documentos (`.pdf`, `.docx`, `.doc`, `.xlsx`, `.xls`, `.csv`, `.txt` até 12 MB, 0 download passivo na chegada), compartilhando controle em voo, cache SHA-256 por tipo e `downloadMedia` único na porta do WhatsApp. A extração de imagens/documentos corre com concorrência máxima de 1 em memória em `gemini-4-neon` (`ThinkingLevel.LOW`, saída até `10.240` tokens, ~`30.000` chars gravados em resumo curto + `\n---\n` + corpo integral, marcando `[leitura parcial]` só se cortar). Áudios seguem sempre integrais no contexto e na memória; imagens/documentos usam margem dedicada (`24.000` tokens fora dos `6.000` da conversa) quando promovidos e resumo curto no histórico/consolidação. Em perguntas sem citação direta, `gemini-4-hydrogen` seleciona até 3 arquivos não abertos nas últimas 72h respeitando isolamento de escopo. Falhas técnicas são sanitizadas automaticamente em [`logger.ts`](src/ops/logger.ts) quando `LOG_MESSAGE_CONTENT=false`; `403`/`404`/`410` limpam `media_ref` e falhas transitórias o preservam.
- **Geração de arquivos:** [`file-gen.ts`](src/domain/file-gen.ts) reúne no domínio puro a detecção de intenção, validação, sanitização e montagem nativa em memória (`node:zlib`) de `.xlsx` (padrão tabular), `.csv` (somente se pedido explicitamente, com neutralização de fórmulas) e `.docx` (pedidos de `.pdf` geram `.docx`/`.xlsx` com aviso determinístico), sob tetos seguros (1 arquivo/pedido, até 5 abas, 500 linhas × 30 colunas, 40 seções / 300 blocos, 1 MB).
- **Tarefas e agendamentos pessoais:** [`personal-service.ts`](src/app/personal-service.ts) e [`personal.ts`](src/domain/personal.ts) atendem exclusivamente os DMs autorizados de Admin (unificado) e ICE com filas independentes. `/t`, `/t <texto>`, `/ok <id...>`, `/s` e `/sx <id...>` executam a 0 tokens fora de `messages`/FTS5 (com deduplicação em memória e fallback `zh` para ICE). Tarefas abertas entram somente leitura (`<OPEN_TASKS>`) em consultas não encaminhadas desses DMs e disparam no máximo 1 lembrete diário útil a partir das `09:00` (compactando às segundas). Agendamentos naturais usam schema JSON modular com `<SCHEDULE_TARGETS>` e `current_local_time`, adotam `09:00` da próxima abertura útil quando `sendAt` é `null`, desfazem o registro se a confirmação falhar e revalidam o destino no disparo vencido (descartando em perda confirmada de acesso e adiando em desconexão/suspensão).

## ADR-004 · Gemini e orçamento

[`budget.ts`](src/budget.ts) unifica tabela de preços, razão financeiro exclusivo (`budget.db`) e wrapper `callPaid`. Fixa `gemini-4-hydrogen` (US$ 1,50 / US$ 7,50 por 1M tokens) para áudio, seleção, respostas, geração de arquivos e memória, e `gemini-4-neon` (US$ 3,00 / US$ 15,00 por 1M tokens) exclusivamente para extração de imagens e documentos, recusando modelos sem preço. O adaptador usa `LOW` na interação/extração/seleção e `MEDIUM` na consolidação.

- A primeira etapa paga precisa caber no teto mensal `MONTHLY_BUDGET_USD` (padrão **US$ 100**, ou `0` para registrar sem bloquear), em calendário `America/Los_Angeles`, incluindo reservas em voo.
- Um pedido admitido pode concluir seus passos seguintes e retry limitado mesmo ao cruzar o saldo; reutilização por hash não concede admissão. Cada transcrição passiva e cada consolidação têm admissão própria.
- A liquidação usa microdólares inteiros (incluindo áudio e raciocínio). Rejeição sem cobrança libera a reserva; falha incerta ou reinício conserva o valor reservado como gasto. O lock exclusivo de `budget.db` impede duas instâncias concorrentes.

## ADR-005 · Operação contínua

Uma VM `e2-micro` com Debian 13 em `us-east1` mantém o processo, a sessão do WhatsApp e os três bancos SQLite em disco persistente, sem servidor HTTP e com acesso administrativo apenas via SSH por IAP.

- Pilha dupla IPv6 externo + IPv4 privado (para IAP e APIs do Google), sem Cloud NAT.
- `systemd` supervisiona `icestente.service` e `icestente-maintenance.timer` (`/etc/icestente/.env`, `/var/lib/icestente`, `/opt/icestente/releases/<SHA>`). Os quatro utilitários CLI em [`src/ops/`](src/ops) (`managed.ts`, `state.ts`, `cloud.ts`, `network.ts`) são invocados diretamente pelos scripts de [`deploy/`](deploy).
- O processo detentor do lock de `budget.db` prepara cópia diária online dos três bancos; a manutenção valida a integridade, envia ao Cloud Storage com checksum (`Content-MD5`, permissão somente criação) e publica o sinal de saúde (`custom.googleapis.com/icestente/healthy`) sem conteúdo de conversas. Detalhes no [guia operacional](deploy/README.md).

## ADR-006 · Memória contextual e isolamento

### Atualização incremental
Ao responder em grupo ou no DM pessoal de ICE ou Admin (exceto encaminhamentos), o Gemini retorna JSON estruturado `{ shouldConsolidate, reply }` (composto modularmente com `file` e `schedule` quando ativos):
- `shouldConsolidate = true` ativa a consolidação na mesma transação que conclui o pedido; `false` apenas avança `chats.memory_through` (parando antes de áudios ainda pendentes).
- Em grupos ativos com presença confirmada de ICE, 30 mensagens humanas não vistas sem chamadas ao bot disparam consolidação em segundo plano.

[`MemoryWorker`](src/app/memory-worker.ts) processa lotes pendentes com rastreabilidade obrigatória de IDs de origem, consolidando apenas falas próprias não encaminhadas nos escopos pessoais e preservando notas locais separadas de notas legíveis por ICE em grupos.

### Seleção e isolamento
[`retrieval.ts`](src/memory/retrieval.ts) combina busca lexical FTS5, notas, mensagens recentes, originais e detecção de documentos em foco sob orçamento de contexto, protegendo a atualização humana mais recente.

1. Grupos e DMs comuns consultam apenas a própria conversa. O DM de ICE consulta grupos ativos com presença de ICE e `ice_audience` gravado na origem; os DMs do Admin compartilham leitura cruzada entre si e consultam grupos com co-presença confirmada `Admin ∩ ICE` e `ice_audience` na origem.
2. Encaminhamentos avulsos sem citação ficam locais. Um nome completo inequívoco restringe a busca ao grupo correspondente; diante de ambiguidade persistente, o assistente pede menção direta no grupo.
3. Notas derivadas de conteúdo restrito ficam no grupo. O motor revalida as fontes originais (inclusive de respostas privadas anteriores) antes de cada tentativa paga e antes do envio; a saída de ICE ou do Admin revoga imediatamente o acesso ao grupo e suas continuações.
