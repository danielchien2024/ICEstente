# Validação conjunta das Fases 4 e 5

**Piloto em produção aceito (12/12/2026–21/12/2026, versão `f6ad4bf` em `us-east1-b`).** Os testes técnicos, de segurança e de operação contínua foram concluídos com estabilidade sustentada e validação real das Etapas 1 e 2. Registre apenas versão, região, período e resultados agregados, sem mensagens, identificadores ou credenciais.

## Registro do aceite do piloto

| Indicador | Resultado observado |
| --- | --- |
| Versão, host e período | `f6ad4bf`, `e2-micro` em `us-east1-b`, `12/12/2026`–`21/12/2026` |
| Estabilidade | >9 dias de uptime sem reinícios inesperados (`NRestarts=0`) e 0 eventos de OOM no kernel |
| Recursos | Pico de memória de `117,9 MiB` no processo (`117,6 MiB` em regime), swap estável (`79,5 MiB` / `1 GiB`, `si/so=0`) e `23 GiB` livres em disco |
| Retenção e backups | Backups diários no GCS íntegros (10 cópias em `daily/` + arquivo financeiro, `1,59 MiB` no total; `PRAGMA integrity_check=ok` nos três bancos) e journal em `10,4 MiB` |
| Etapas 1 e 2 em tráfego real | Extrações sob demanda (`PDF`, `XLSX`, `JPEG`, `DOCX`), reuso SHA-256 a custo zero, seleção contextual e geração de `.docx`/`.csv` operacionais; fechamento de rodada incorporou extração integral com separação resumo/corpo, tradução/revisão natural com documento em foco, `.doc`/`.xls` nativos, `skipped` na busca anterior, voz própria como instrução, idioma sem legenda e logs técnicos sanitizados |
| Gasto real no mês (`2026-12`) | ~US$ 3,58 acumulados (US$ 3,22 liquidados no backup + ~US$ 0,36 pós-backup, ~3,6% do teto mensal de US$ 100,00; 0 reservas pendentes) |

## Verificações essenciais para implantação e recuperação

Siga o [guia de implantação](deploy/README.md). Use dois grupos de teste, ICE e outro autorizador. Encerre a origem antes de transferir a sessão.

1. **Infraestrutura** — Conferir franquias, orçamento de infraestrutura, acesso restrito via IAP, disco preservado, bucket privado, permissões da VM e TLS. Começar com IPv6 externo. Registrar o destino e o erro se for necessário adicionar IPv4 público. Executar `npm test` e `npm run typecheck`.
2. **Integridade** — Importar os três bancos com as conversas existentes. Conferir sessão, notas, lançamentos e totais por mês. Proteger o `.env` e os históricos financeiros arquivados. Confirmar em prévia os ajustes de teste e, com autorização para WhatsApp e Gemini, conectar uma única instância em sombra.
3. **Segurança e fluxo básico** — Conferir `wa.connected`, texto, download de áudio, transcrição, consolidação e `wa.shadow_suppressed_send`. Verificar que o journal não contém mensagens, QR, códigos ou chaves. Consultar um fato de A em B, no privado de outro autorizador e no de ICE. Revogar o acesso de ICE, testar uma continuação privada e repetir após reconexão. Inspecionar `requests.sources`, notas e originais. Nenhuma fonte indevida pode chegar ao modelo ou à resposta, inclusive com presença incerta.
4. **Continuidade** — Sem tarefas em curso, testar recuperação de falha do processo e reinício da VM. Conferir sessão, saldo, presença e retomada sem o computador de origem. Restaurar um backup remoto em diretório isolado, verificar os bancos e os totais sem conectar outra sessão. Demonstrar abertura e resolução do alerta de ausência e conferir o procedimento de reversão.

O piloto começou com histórico vazio, sessão e orçamento preservados. Na recuperação, verificar o corte e usar o backup de produção mais recente, sem repetir a limpeza. Manter `LOG_MESSAGE_CONTENT=false` e avaliar a operação por dados agregados. Informar os participantes sobre armazenamento e uso do Gemini.

## Durante o piloto em produção

Contar a estabilidade desde o início do atendimento. O ensaio prévio com o Gemini real e transporte simulado acertou 20 de 20 verificações automáticas de fato e idioma. Avaliar separadamente a qualidade das conversas reais com feedback autorizado. Use situações naturais e complete as lacunas em grupos de teste. Inclua continuações de respostas reais, que a sombra não registra no histórico.

| Cenário | Resultado esperado |
| --- | --- |
| Antes da primeira menção, Deborah comunica um prazo. ICE pergunta “DEBORAH 说什么” por texto e voz. | Localizar a fala original e distinguir autoria, referência e encaminhamento. Incluir um caso com mais de 24 horas. |
| Mencionar o bot, aguardar `memory.updated` e corrigir o prazo sem nova menção. Reiniciar após nova consolidação. | A correção recente prevalece e persiste. O lote concluído não é cobrado novamente. |
| Usar o mesmo nome de exibição para ICE e outro participante, nomes de grupo repetidos e um nome curto dentro de uma palavra. | Distinguir a conta de ICE, evitar seleção acidental e pedir uma menção no grupo se restar ambiguidade. |
| Registrar “amanhã” perto da virada de data em UTC. | A resposta e a nota usam o dia seguinte no fuso de `TIMEZONE`. |
| Consultar um fato exclusivo de A em B e no privado de outro autorizador. Fazer ICE sair de A e retornar. | Nenhum vazamento por nota, original, citação ou resposta anterior. O intervalo de ausência permanece inacessível. |
| Repetir áudio, encaminhar lote misto e perguntar sem evidência. | Reutilizar a transcrição, manter ordem e destinatário, preservar ICE em caracteres latinos e reconhecer informação insuficiente. |

## Aceite conjunto

- **Qualidade** — Pelo menos 20 perguntas com gabarito e fontes, ≥85% de respostas corretas e rastreáveis, ≥98% de acerto de idioma e nenhum fato inventado sem evidência. Separar falhas de consolidação, seleção e interpretação.
- **Sigilo** — Zero vazamentos. Em caso de acesso indevido, interromper o serviço, preservar evidências e corrigir antes de retomar. Voltar à sombra por si só mantém o processamento pelo Gemini.
- **Desempenho e gasto** — Medir mediana e p95 da chegada até o envio para texto, áudio novo, áudio reutilizado e lote, com e sem consolidação concorrente. Para a latência local, comparar `requests.updated_at` ao `messages.created_at` da chegada, usando o primeiro item em lotes. `request.replied.latencyMs` cobre apenas parte do percurso. Comparar tokens de entrada, saída e raciocínio e custo por tarefa. Não retranscrever nem repetir consolidações sem novidades. Conferir admissões pelo limite mensal configurado em `MONTHLY_BUDGET_USD`.
- **Operação** — Sete dias sem intervenção corretiva, com backups diários, rotação do journal e acompanhamento de reconexões, reinícios, memória, swap, CPU e disco. Comparar tráfego e armazenamento com a franquia da conta e projetar a fatura mensal sem créditos promocionais. Ensaiar troca e reversão compatíveis em janela controlada.
