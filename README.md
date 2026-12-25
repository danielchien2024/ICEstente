# ICEstente

O **ICEstente** interpreta conversas em português brasileiro e chinês simplificado no WhatsApp. Traduz, explica nuances, transcreve áudios, lê imagens e documentos sob demanda, gera planilhas e documentos (`.xlsx`, `.csv` e `.docx`) sob pedido, acompanha decisões, prazos e relações de trabalho, registra reações de feedback (`👍`/`👎`) e oferece tarefas (`/t`, `/ok`) e mensagens agendadas (`/s`, `/sx` e agendamento natural) nos DMs de Admin e ICE. O nome visível é configurável.

## Como usar

Em um grupo autorizado, o assistente envia automaticamente uma apresentação curta em português apenas ao ser adicionado. Para interagir, mencione o assistente ou responda a uma mensagem dele. Uma menção isolada explica ou traduz a mensagem citada ou a fala anterior relevante. Figurinhas são ignoradas.

| Pedido | Exemplo no grupo |
| --- | --- |
| Explicar ou traduzir no contexto | `@ICEstente` (sozinho ou respondendo a uma mensagem/áudio/mídia) |
| Pedir tradução, tirar dúvida ou continuar | `@ICEstente traduza para chinês`, `@ICEstente qual foi o prazo confirmado?` ou responder a uma mensagem do assistente |
| Gerar planilha / documento | `@ICEstente gera uma planilha com os custos dos embarques` (`.xlsx`, `.csv` sob pedido ou `.docx`) |
| Ver orientações de uso | `@ICEstente help` (sem custo de IA) |

No privado, os autorizadores podem escrever, falar ou encaminhar mensagens sem menção. Um texto encaminhado sozinho pede tradução direta; uma sequência de encaminhamentos próximos recebe uma explicação conjunta. No DM de ICE, interações e avisos sem idioma definido por texto próprio usam chinês simplificado como padrão; nos demais autorizadores vale `DM_DEFAULT_LANG`.

**Consultas entre grupos, tarefas e agendamentos no privado:**
- **ICE** (`ICE_ID`) consulta todos os grupos autorizados em que está presente (ex.: “帮我看看 Deborah 说什么”).
- **Admin** (`ADMIN_NUMBERS`) unifica seus números/LIDs com memória pessoal compartilhada entre seus DMs e consulta grupos ativos com co-presença `Admin ∩ ICE`.
- Nos DMs de Admin e ICE (com filas independentes por titular), `/t`, `/t <texto>` e `/ok <id...>` gerenciam tarefas abertas a 0 tokens (com lembrete útil às 09h e compactação às segundas), e `/s`, `/sx <id...>` ou pedidos naturais por texto/voz agendam envios futuros para o próprio DM ou grupos elegíveis (padrão às `09:00` da próxima abertura útil quando sem horário exato).
- Cada grupo recebe respostas restritas ao contexto do próprio grupo. Reações `👍`/`👎` em mensagens do assistente são registradas passivamente sem gerar resposta.

## Preparação local

Use Node.js 26 ou superior e execute os comandos na raiz do projeto. A instalação baixa as dependências. Os testes usam SQLite temporário e adaptadores simulados.

```sh
npm ci
npm test
npm run typecheck
```

Crie `.env` a partir de [`.env.example`](.env.example) somente na primeira instalação. O ambiente do processo tem precedência. Mantenha as credenciais fora do Git e do armazenamento sincronizado.

- `AUTHORIZED_NUMBERS` aceita telefones com DDI ou LIDs separados por vírgulas. Confira os identificadores reconhecidos pelo WhatsApp. Uma lista vazia impede o atendimento e pode provocar saídas de grupos.
- `ICE_ID` identifica uma única conta estável dessa lista para memória pessoal, consultas entre grupos, tarefas e agendamentos de ICE. `ADMIN_NUMBERS` (opcional, subconjunto disjunto de `ICE_ID`) habilita a identidade unificada do Admin.
- `GEMINI_API_KEY` habilita os recursos de IA. `MONTHLY_BUDGET_USD` define o teto mensal em dólares (padrão `100`; `0` registra gastos sem bloquear). `TIMEZONE` define o horário das mensagens, notas, lembretes e agendamentos. `DM_DEFAULT_LANG` define o idioma padrão no privado para autorizadores fora de ICE (`pt` ou `zh`).
- `AUDIO_TRANSCRIPTION` aceita `eager` para transcrever ao receber, `lazy` sob demanda ou `off`. O limite padrão é 600 segundos. Imagens (`jpeg`, `png`, `webp` até 6 MB) e documentos (`.pdf`, `.xlsx`, `.docx`, `.csv`, `.txt` até 12 MB) são lidos sob demanda (0 download passivo na chegada), e arquivos `.xlsx`, `.csv` e `.docx` (até 1 MB) são gerados sob pedido no WhatsApp sem armazenar bytes binários no banco. `FORWARD_BATCH_WINDOW_MS` agrupa encaminhamentos por 2,5 segundos por padrão. Zero desativa o agrupamento temporal.

## Hospedagem contínua

O [guia de implantação](deploy/README.md) cobre provisionamento no Google Cloud, transferência segura, backup, alertas, atualizações e reversão. Uma única VM mantém a sessão e os bancos SQLite mesmo com o computador de origem desligado. O serviço lê o `.env` da VM. Confira o [roteiro de validação conjunta](ROADMAP.md) e obtenha confirmação antes de habilitar envios no piloto.

## Operação local

Use um número dedicado e informe os participantes sobre o armazenamento e o processamento pelo Gemini. A integração não oficial com Baileys envolve risco de bloqueio da conta.

1. Antes de conectar, confira `UNAUTHORIZED_GROUP_ACTION` e `REJECT_CALLS`. Por padrão o bot sai de grupos sem autorizador após reconfirmação e tenta recusar chamadas.
2. Com autorização para operação real, use `npm run start:shadow`. No primeiro acesso, leia o QR do terminal com o WhatsApp ou configure `WA_PAIRING_NUMBER` para parear por código. Proteja o QR e o código como credenciais.
3. Confira `shadowMode=true` em `startup.ready` e `wa.connected`. **A sombra suprime o envio de mensagens. Conexão, saídas de grupos, recusa de chamadas, gravações e custos continuam reais.** O limite mensal configurado em `MONTHLY_BUDGET_USD` (padrão US$ 100; `0` registra sem bloquear) controla novas admissões. Trabalhos já admitidos podem elevar o gasto acima desse valor.
4. `npm start` respeita `WA_SHADOW_MODE`, cujo padrão é `true`. Use `false` somente quando o envio estiver aprovado. Encerre com Ctrl+C antes de reiniciar. Execute uma instância por diretório de dados.

Os logs JSON omitem o conteúdo por padrão. Para inspeção local autorizada, `LOG_MESSAGE_CONTENT=true` inclui textos, respostas e transcrições. Desative após o teste. A opção `--reset-session` apaga o pareamento salvo e exige nova autenticação. Reserve-a para recuperação de uma sessão inválida.

## Dados e continuidade

`DATA_DIR` aponta para o diretório local. Os padrões são `%LOCALAPPDATA%\SinoBridge` no Windows, `$XDG_DATA_HOME/sinobridge` ou `~/.local/share/sinobridge` no Linux e `~/Library/Application Support/SinoBridge` no macOS.

| Arquivo | Conteúdo a proteger |
| --- | --- |
| `sinobridge.db` | Conversas, transcrições, identidades, solicitações, notas e fontes |
| `budget.db` | Histórico financeiro e reservas. Necessário para preservar o saldo ao reinstalar ou trocar de diretório |
| `wa-session.db` | Credenciais e chaves do WhatsApp para reutilizar o pareamento |

Faça cópias consistentes com o processo encerrado, incluindo arquivos auxiliares do SQLite que ainda existam. Proteja também o `.env`. **Antes da limpeza de desenvolvimento**, preserve os lançamentos financeiros detalhados dos bancos antigos conforme o [guia de transferência](deploy/README.md). A inicialização não importa saldos de outros arquivos.

Consulte a [arquitetura](ARCHITECTURE.md) e os [critérios de aceite](ROADMAP.md). Projeto privado (`UNLICENSED`). Atribuição e licença do WispBot em [avisos de terceiros](THIRD_PARTY_NOTICES.md).
