# egwalker-studio

[![CI](https://github.com/C12V/egwalker-studio/actions/workflows/ci.yml/badge.svg)](https://github.com/C12V/egwalker-studio/actions/workflows/ci.yml)

Laboratório interativo no navegador para o algoritmo Eg-walker (Gentle & Kleppmann, EuroSys 2025, arXiv:2409.14252).

## Arquitetura do algoritmo

Sistemas colaborativos baseados em CRDT de texto costumam manter metadados e tombstones permanentemente em memória para resolver edições concorrentes. O Eg-walker separa o historico causal do estado de documento:

- **Grafo causal de eventos (DAG):** cada edição registra `(id, agent, seq, lamport, parents[], op)` em que `op` e `ins(pos, ch)` ou `del(pos)`. O conjunto de pontas sem filhos forma a fronteira causal (`frontier`).
- **Estado estacionario em texto plano:** enquanto não ha concorrência (edições locais ou fast-forward linear), a replica armazena apenas a string de documento e o DAG. Nenhum tombstone permanente permanece alocado.
- **Walk com duas versões (`Vp` e `Ve`):** ao mesclar ramos concorrentes, o motor aloca uma estrutura CRDT temporaria, percorre os eventos em ordem topologica e mantem duas visoes simultaneas:
  - **Prepare Version (`Vp`):** representa o contexto causal exato em que cada evento foi criado. As transicoes `retreat(e)` e `advance(e)` movem `Vp` para `e.parents`.
  - **Effect Version (`Ve`):** representa o documento resultante acumulado até o momento. A transicao `apply(e)` traduz o índice de `Vp` para `Ve` e aplica a operação no texto plano.
- **Descarte pos-merge:** encerrado o walk, os itens temporarios e ponteiros de origem são descartados; sobra apenas o texto plano atualizado e a nova fronteira causal.

## Recursos do estudio

- Tres replicas independentes (`Alice`, `Bob`, `Carol`) com toggle `ONLINE` / `OFFLINE` e botao `Sync` por par.
- Botao **Cenario Concorrente** que parte de uma base comum, isola os tres peers offline e aplica edições conflitantes para inspecao imediata com **Mesclar Todos**.
- Visualizador SVG ao vivo do **Event Graph (DAG)** destacando fronteiras, bifurcacoes e o subconjunto `Vp` ativo durante o replay.
- **Inspetor Passo a Passo** com controles `Play/Pause` e navegacao manual pela sequencia exata de `retreat`, `advance` e `apply`.
- Gráfico comparativo de memória em regime estacionario (Eg-walker texto plano vs pico temporario de merge vs CRDT com tombstones permanentes).
- **Simulador de Caos** com 200 edições concorrentes aleatorias (configurável) verificando Strong Eventual Consistency entre os tres peers e em tres permutacoes aleatorias de entrega.
- Exportação e importação do grafo causal em JSON com validação de esquema e limite de tamanho de 2 MB.

## Como testar divergencias offline

1. Abra `index.html` diretamente no navegador ou sirva a pasta localmente com `python3 -m http.server`.
2. Clique em **Cenario Concorrente** (ou alterne manualmente `ONLINE`/`OFFLINE` e edite cada painel).
3. Clique em **Mesclar Todos** e avance o inspetor para observar o mapeamento `Vp[pos] -> Ve[pos]` e os recuos de `Vp`.
4. Execute **Fuzz 200 Ops** para validar convergência sob edições e entregas fora de ordem.

## Estrutura

```text
egwalker-studio/
  index.html
  vercel.json
  css/studio.css
  js/egwalker.js
  js/dag-svg.js
  js/fuzz.js
  js/app.js
  tests/verify.py
```

## Publicacao na Vercel e GitHub Pages

O projeto e 100% estático, sem dependências externas, sem CDNs e sem scripts ou estilos inline. O arquivo `vercel.json` já inclui os headers de seguranca configurados (`Content-Security-Policy` restritiva com `script-src 'self'` e `style-src 'self'`, `Strict-Transport-Security`, `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Permissions-Policy`, `Cross-Origin-Opener-Policy` e `Cross-Origin-Resource-Policy`), pronto para publicacao direta na Vercel ou GitHub Pages.

## Verificação

```bash
python3 tests/verify.py
```

## Licença

MIT (c) 2026 Carlos.
