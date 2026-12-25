# AGENTS.md — Instruções para agentes de IA neste repositório

## Contexto
ICEstente: intérprete conversacional bilíngue pt-BR ⇄ zh-Hans com memória contextual para grupos e DMs do WhatsApp. Leia [ARCHITECTURE.md](ARCHITECTURE.md) (decisões ADR) e [ROADMAP.md](ROADMAP.md) (visão de produção e critérios permanentes) antes de qualquer alteração.

## Regras invioláveis
1. **Não publicar** (`git push`, PRs, releases) sem autorização explícita do proprietário.
2. **Não modificar** `..\wispbot`. Ela serve apenas como referência de leitura.
3. **Não usar APIs pagas, não provisionar nuvem e não conectar o WhatsApp** sem autorização explícita.
4. **Nunca** pedir, gravar ou registrar em log credenciais reais. Segredos ficam só em `.env` (ignorado pelo Git).
5. Não adicionar dependências sem justificativa no PR ou commit. Prefira as APIs nativas do Node (`node:sqlite`, `node:test`, `node:zlib`, `fetch`).
6. Não usar `child_process`, autoatualização nem servidor HTTP/painel web sem uma ADR aprovada.
7. Código portado do WispBot ou de qualquer terceiro deve: (a) levar um cabeçalho de atribuição no arquivo; (b) ser registrado em [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Convenções
- **Runtime:** Node.js ≥ 26, ESM, TypeScript executado nativamente. Só sintaxe *apagável*: sem `enum`, `namespace`, parameter properties ou decorators. Imports relativos com extensão `.ts`.
- **Arquitetura:** `src/domain` é código puro, sem I/O e sem imports de `src/app`. Persistência e recuperação em `src/memory`, controle de gastos e wrapper de chamadas pagas em `src/budget.ts`, portas e casos de uso em `src/app`, logger e utilitários CLI da VM em `src/ops`. Adaptadores externos (`whatsapp/`, `ai/`) implementam apenas as portas de `src/app/ports.ts`.
- **Idioma:** código, identificadores e commits em inglês; documentação e textos para o usuário em pt-BR (e respostas bilíngues pt-BR/zh-Hans quando aplicável).
- **Commits:** Conventional Commits (`feat:`, `fix:`, `docs:`, `chore:`…), pequenos e focados.
- **Testes:** `node:test` em `test/**/*.test.ts`, determinísticos com fakes, sem rede e sem esperas por tempo fixo. Mantenha a suíte enxuta: foque em comportamento observável e riscos críticos, reutilize helpers e evite cenários repetitivos ou acoplados a detalhes internos/textos literais de prompt.
- **Logs:** JSON estruturado; **nunca** registrar o conteúdo das mensagens, legendas, nomes de arquivo, extrações, transcrições, tarefas ou agendamentos, exceto com `LOG_MESSAGE_CONTENT=true`.
- **Dados:** tudo em `DATA_DIR` (padrão `%LOCALAPPDATA%\ICEstente` no Windows e `~/.local/share/icestente` no Linux), fora do Git e do OneDrive. Notas permanentes do revisor ficam versionadas em [docs/revisor.md](docs/revisor.md); `.scratch/` é estritamente para arquivos temporários ignorados pelo Git.

## Comandos
```powershell
npm test              # testes automatizados (100% offline)
npm run typecheck     # tsc --noEmit
```

## Economia de tokens e segurança
- Autorização por presença, detecção de gatilhos, ajuda em grupo, reações, tarefas (`/t`, `/ok`), agendamentos (`/s`, `/sx`, disparos) e lembretes são 100% determinísticos (0 chamadas de IA).
- Toda chamada de IA passa pelo `BudgetLedger` em `src/budget.ts` com reserva preventiva. A primeira chamada deve caber no saldo mensal configurado em `MONTHLY_BUDGET_USD` (padrão US$ 100; `0` registra sem bloquear). Cada consolidação requer admissão própria.
- Mídias suportadas são processadas uma única vez sob limites estritos de tamanho/memória e reutilizadas por hash SHA-256 escopado por tipo (`kind`), sem vazar metadados entre conversas. `media_ref` é descartado após concluir ou em falha definitiva, e preservado apenas em falhas transitórias.
- Envie ao modelo apenas o contexto recuperado seletivamente sob orçamento de tokens, nunca o histórico inteiro.
- Agentes: leia arquivos de forma direcionada (sem reler documentos grandes sem necessidade) e entregue respostas finais curtas, diretas e proporcionais à mudança.

## Definição de pronto
Testes e typecheck passando, critérios permanentes atendidos, documentação atualizada (ADR, se houver decisão nova) e nenhum segredo no diff.
