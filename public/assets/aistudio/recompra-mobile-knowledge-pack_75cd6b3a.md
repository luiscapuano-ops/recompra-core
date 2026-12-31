# Recompra Mobile — Pacote Completo de Conhecimento, Regras e Código-Fonte

Este documento consolida a arquitetura, taxonomia canônica, classificadores, validadores de plausibilidade e motores de previsão do **Recompra Mobile** para serem embedados diretamente no **recompra-core**.

---

## Arquivo: `ARQUITETURA_E_DADOS_RECOMPRA.md`

# Arquitetura e Dicionário de Dados — Recompra

> **Versão da Documentação:** 2.2  
> **Banco Firestore:** `ai-studio-recompra-4aaba43e-b19b-4348-bdf6-4a5fe79a0318`  
> **Escopo:** Governança completa de coleções Firestore, Regra Anti-Veja (auditoria de kits/packs e benchmark `R$/L` · `R$/kg` · `R$/un`), Motor Economizar (Radar de Oportunidades & Estoque Inteligente), integração com Google Drive pessoal, proxy de 5 supermercados com cache de 12h e fluxo ponta a ponta dos dados.

---

## 1. Dicionário do Firestore e Relacionamentos

Todas as coleções privadas ficam isoladas sob `users/{uid}/*` e se conectam às coleções compartilhadas e administrativas por meio de duas chaves estruturantes:

- **`uid` (Firebase Auth UID):** garante isolamento estrito por usuário nas coleções privadas e rastreabilidade (`updatedByUid` / `usuario_id`) nas coleções compartilhadas e administrativas.
- **`EAN / GTIN` (8 a 14 dígitos industriais):** conecta o item comprado (`compras.itens[].ean`) à memória local (`ean_mappings`), ao catálogo industrial Bluesoft Cosmos (`global_products_catalog/{gtin}`) e ao cache de preços das 5 redes (`market_price_cache/ean_{gtin}`).
- **Chaves compostas para itens sem GTIN / pesáveis:** `store::{cnpj}::{descricao_compacta}` (balança por loja), `eq::{chave_equivalente}` (equivalência textual) e `q_{slug}` (cache de busca textual em `market_price_cache`).

| Coleção / Caminho | Escopo | Chave Primária | Chaves de Conexão | Papel no Sistema |
| :--- | :--- | :--- | :--- | :--- |
| `users/{uid}` | Privada por usuário | `uid` | `uid` | Perfil privado, marcadores de sincronização Gmail/Drive (`lastGmailSync`, `lastDriveSync`, `driveFileLink`) e revisões da rodada (`buyReviewedActions`). Nunca persiste tokens OAuth. |
| `users/{uid}/compras/{compraId}` | Privada por usuário | `compraId` | `uid`, `chaveNFCe`, `numeroPedido`, `messageId`, `itens[].ean` | Histórico canônico das notas fiscais e compras importadas (QR Code, SEFAZ-SP, XML, PDF, Imagem, Gmail ou Manual) com array embutido de itens originais e classificados. |
| `users/{uid}/item_preferences/{prefId}` | Privada por usuário | `prefId` | `uid`, `itemKey` | Preferências aprendidas por produto genérico da casa: recorrência (`recorrente`/`ocasional`), ciclo personalizado (`customCycleDays`) e ambiente oficial (`ondeGuardamos` + `subcategoria`). |
| `users/{uid}/ean_mappings/{mappingId}` | Privada por usuário | `mappingId` | `uid`, `ean`, `store::{cnpj}::{compacto}`, `eq::{chave}` | Memória do classificador fiscal: associa GTINs, códigos internos de balança por loja e equivalências ao produto genérico, marca, embalagem, NCM, GPC e `foto_url`/`thumbnail`. |
| `users/{uid}/products/{productId}` | Privada por usuário | `barcode` (EAN) | `uid`, `barcode` | Catálogo rápido de códigos de barras escaneados pelo usuário com último preço observado. |
| `users/{uid}/shopping_list/{itemId}` | Privada por usuário | `itemId` | `uid`, `produtoGenerico`, `ean`, `origem_adicao` | Lista inteligente de compras ativa (pendentes/concluídos), quantidades, SKU preferido, vínculo com o comparador das 5 redes e proveniência de descoberta/economia (`origem_adicao: "radar_economizar"`, `tag_visual`, `ondeGuardamos`, `subcategoria`, `foto_url`). |
| `users/{uid}/feedback/{feedbackId}` | Privada por usuário | `feedbackId` | `uid`, `itemKey` | Eventos de decisão na tela Comprar (`quero_comprar`, `ainda_tenho`, `agora_nao`) usados para calibrar ajustes de dias no motor de previsão. |
| `users/{uid}/processed_imports/{importId}` | Privada por usuário | `importId` | `uid`, `compraId`, `chaveNFCe`, `messageId`, `numeroPedido` | Registro de idempotência que impede a importação duplicada da mesma nota fiscal ou e-mail. |
| `users/{uid}/api_metrics/{metricId}` | Privada por usuário | `metricId` (`cosmos`) | `uid` | Métricas de consumo e saúde da API Bluesoft Cosmos (consultas externas, acertos de cache Firebase, pesáveis protegidos e latência de ping). |
| `users/{uid}/settings/{settingId}` | Privada por usuário | `settingId` | `uid` | Configurações auxiliares da conta. |
| `global_products_catalog/{gtin}` | Compartilhada global | `gtin` (8–14 dígitos) | `gtin`, `updatedByUid` | Cache global Local-First de produtos industriais enriquecidos via Bluesoft Cosmos (nome oficial, marca, NCM, GPC e `foto_url`/`thumbnail`). |
| `market_price_cache/{cacheKey}` | Compartilhada global | `cacheKey` (`ean_{gtin}` ou `q_{slug}`) | `ean`, `cacheKey`, `updatedByUid` | Cache compartilhado de 12 horas (`expiresAtMs`) com preços (`price` e `listPrice`/preço-de), disponibilidade, metadados de pesáveis (`/kg`), fotos HTTPS e links das 5 redes (Mambo, Pão de Açúcar, St. Marche, Carrefour e Natural da Terra), consumido pelo Comparador da Lista, Descobertas e Radar Economizar. |
| `recompra_admin_compras/{compraId}` | Administrativa | `compra_id` | `usuario_id`, `compra_id`, `chave_nfce` | Espelho analítico consolidado de compras (1 linha por compra). |
| `recompra_admin_itens/{itemId}` | Administrativa | `item_id` | `usuario_id`, `compra_id`, `codigo_original` | Espelho analítico consolidado de itens (1 linha por item), preservando descrição original e taxonomia. |

### Redes Integradas no Proxy (`GET /api/mercados/buscar` -> `market_price_cache`)

| ID | Supermercado | Protocolo / Fonte | Observações Técnicas |
| :--- | :--- | :--- | :--- |
| `mambo` | **Mambo** | VTEX (Intelligent Search + Legacy Catalog EAN) | Consulta por GTIN exato e busca textual com fotos HTTPS oficiais. |
| `paoDeAcucar` | **Pão de Açúcar (GPA)** | GPA Search API (`POST /pa/search/search`, `storeId: 461`) | Headers completos de navegador, log de diagnóstico (HTTP, latência, WAF 403) e retry simplificado. |
| `stMarche` | **St. Marche** | Shopify Predictive Search (`www.marche.com.br/search/suggest.json`) | Cookie/header padrão de loja em São Paulo (`store_id=1; cep=01415000`), fotos e preços. |
| `carrefour` | **Carrefour Mercado** | VTEX Intelligent Search (`www.carrefour.com.br`) | Busca por EAN e termo com fallback para seller ativo / `priceRange`. |
| `naturalDaTerra` | **Natural da Terra** | VTEX (Intelligent Search + Legacy Catalog EAN) | Tratamento explícito de itens pesáveis/fracionados (`pricePerKg`, `averageWeightKg`, `unitPriceLabel`). |

---

## 2. Motor Economizar (Radar de Oportunidades & Estoque Inteligente)

- **Tabela analítica exportada:** `economizar_oportunidades` (incluída em `recompra_banco_completo.json`, em `recompra_banco_completo.csv` sob `tabela_origem = "economizar_oportunidades"` e na exportação individual de tabelas).
- **Fontes cruzadas (somente leitura):** `metricas_previsoes`, `users/{uid}/compras`, `market_price_cache` e `users/{uid}/shopping_list`.
- **Proveniência na Lista de Compras (`shopping_list`):** itens enviados pelo botão *"Aproveitar & Adicionar à Lista"* registram `origem_adicao = "radar_economizar"`, `tag_visual` (ex.: `Carrefour · -23%`), `adicionado_via_economizar`, `onde_guardamos_item`, `subcategoria_item` e `foto_url`.

### Regras de Elegibilidade & Preço de Referência (Regra Anti-Veja)
1. **Seleção de produtos da rotina:** considera apenas itens recorrentes (`is_spot = false`, `frequency_classification != 'ocasional'`) com histórico fiscal real (`total_compras_ocorrencias >= 1`), descartando sugestões de descoberta nunca compradas.
2. **Qualificação:** exige EAN/GTIN industrial válido ou histórico consolidado com preço unitário positivo, priorizando itens estocáveis (Despensa/Armário, Limpeza da casa, Área de Serviço/Lavanderia, Bebidas, Banheiro e Pet).
3. **Preço de Referência Desmembrado (`preco_referencia` + `preco_benchmark_referencia`):** todo item histórico passa pela **Regra Anti-Veja** (`packagingAuditEngine.ts`), calculando o custo unitário real (`custo_real_por_unidade`) e o preço padronizado por medida (`R$/L`, `R$/kg` ou `R$/un`), usando a **mediana histórica** quando há >= 3 ocorrências ou o custo unitário real da **última compra**. Quando o item fiscal é um kit/pack (ex.: `"KIT C/3 LIMP VEJA MULT 500ML"` por `R$ 15,65`), o GTIN é marcado como `tipo_gtin = "pack_agrupado"`, a busca nas 5 redes usa `query_busca_avulso` (`"Limpador multiuso Veja 500 ml"`) e o comparador jamais compara o total do kit (`R$ 15,65`) contra um frasco avulso.

### Critérios de Disparo, Benchmark & Estoque Inteligente
- **Benchmark obrigatório (`R$/L`, `R$/kg` ou `R$/un`):** todo cálculo de `% desconto` no Radar Economizar é feito sobre `preco_benchmark_online` vs. `preco_benchmark_referencia`.
- **`below_history`:** benchmark online nas 5 redes >= 5% abaixo do `preco_benchmark_referencia`, respeitando `teto_alerta_falso_positivo` e economia real >= R$ 0,50/un.
- **`store_promo`:** oferta vencedora com promoção ativa `de/por` (`listPrice > price`) sem ultrapassar 105% do `preco_benchmark_referencia`.
- **`both`:** atende ambos os critérios simultaneamente.
- **Proteção anti-falso positivo (Regra Anti-Veja):** impede que um Kit c/3 de 500 ml comprado por `R$ 15,65` (`R$ 5,22/un` = `R$ 10,43/L`) dispare falso desconto ao encontrar 1 frasco avulso de 500 ml por `R$ 7,90` (`R$ 15,80/L`).
- **Endpoint estruturado de auditoria (`POST /api/products/audit-pricing`):** retorna exclusivamente JSON em 5 blocos (`item_bruto`, `decomposicao_embalagem`, `classificacao_canonica`, `precificacao_desmembrada`, `motor_busca_mercados`) com reconciliação matemática determinística.
- **Colunas auditadas na exportação:** incluídas em `compras_itens_expandidos` e `economizar_oportunidades` (`eh_pack_ou_kit`, `tipo_gtin`, `fator_multiplicador`, `custo_real_por_unidade`, `preco_benchmark_padrao`, `benchmark_unidade`, `teto_alerta_falso_positivo`).
- **Sugestão de Estoque (`sugestao_estoque_qtd`):** sugere 2 a 6 unidades para itens não perecíveis/estocáveis conforme profundidade do desconto, mantendo 1 a 2 unidades para itens perecíveis, refrigerados ou pesáveis (`KG`/`G`).

---

## 3. Papel do Google Drive do Usuário

- **Pasta dedicada no Drive:** `Recompra`
- **Arquivo principal sincronizado:** `Recompra - Minhas Compras.csv`
- **Metadados salvos no perfil Firestore:** `last_drive_sync`, `driveFileLink`, `has_drive_file_link`

### Como o Drive atua na arquitetura

1. **Arquivamento Pessoal e Backup Portátil:** Ao autorizar o Google Drive (OAuth client-side com escopo mínimo), o Recompra cria ou localiza a pasta `Recompra` na conta do usuário e mantém sincronizada a planilha consolidada em CSV UTF-8 BOM (`Recompra - Minhas Compras.csv`) com histórico completo de notas, estabelecimentos, CNPJs, chaves NFC-e e itens.
2. **Soberania dos Dados:** O histórico fiscal e a base consolidada permanecem acessíveis diretamente na conta Google do usuário, prontos para abertura no Google Sheets, Microsoft Excel ou backup pessoal — independentemente do app.
3. **Privacidade e Segurança:** Nenhuma credencial ou token OAuth de acesso/renovação é salvo no Firestore ou incluído nas exportações do banco completo; apenas marcadores de data e link seguro do arquivo são mantidos.

---

## 4. Fluxo Geral dos Dados no Sistema (End-to-End)

```text
[Gmail / QR Code SEFAZ-SP / XML / PDF / Imagem / Manual]
                         │
                         ▼
   Extração Fiscal + Deduplicação (processed_imports)
   + Taxonomia Oficial + Enriquecimento Cosmos (fila anti-429)
            ┌────────────┴────────────┐
            ▼                         ▼
  Google Drive do Usuário     Firestore (users/{uid}/*)
  (Pasta "Recompra" / CSV     + global_products_catalog
   portátil do usuário)               │
                                      ▼
                     Motor Estatístico de Reposição
                     (ciclos, mediana, urgência, feedback)
                                      │
                                      ▼
              Proxy 5 Redes (/api/mercados/buscar)
              Mambo · Pão de Açúcar · St. Marche ·
              Carrefour · Natural da Terra (pesáveis /kg)
                       ↕ (Cache Compartilhado 12h)
                 Firestore: market_price_cache
                                      │
                 ┌────────────────────┴────────────────────┐
                 ▼                                         ▼
   Radar Economizar & Estoque               Tela Comprar (Comparador
   (savingsRadarEngine ->                   da Cesta + Tinder Etapa 4)
    economizar_oportunidades                               │
    -> shopping_list)                                      │
                 └────────────────────┬────────────────────┘
                                      ▼
            Exportação Completa Admin (JSON / CSV / Docs)
```

1. **Ingestão Multicanal:** Notas fiscais entram por QR Code (`/api/nfce`), sincronização de e-mails do Gmail, upload de XML/PDF/foto ou cadastro manual.
2. **Normalização, Auditoria Anti-Pack (Regra Anti-Veja) e Enriquecimento:** Os itens recebem taxonomia canônica (`ondeGuardamos`, `subcategoria`, `produtoGenerico`), passam pela decomposição de kits/packs e precificação benchmark (`packagingAuditEngine.ts` + `POST /api/products/audit-pricing`), são deduplicados via `processed_imports` e enriquecidos com NCM/GPC/fotos pela fila sequencial anti-429 do Bluesoft Cosmos (`global_products_catalog` + `ean_mappings`).
3. **Persistência Cloud-First + Drive:** Dados são persistidos no Firestore (`users/{uid}/*`) com fallback local IndexedDB e espelhados em planilha na pasta `Recompra` do Google Drive do usuário.
4. **Motor Estatístico de Reposição:** Calcula ritmo geral, mediana de intervalos, `customCycleDays`, ajustes de feedback e score de urgência para a tela **Comprar**.
5. **Consulta Online em 5 Supermercados + Cache 12h:** A camada `marketPriceService` resolve em 3 níveis (memória -> Firestore `market_price_cache` 12h -> proxy `/api/mercados/buscar`), alimentando o **Radar Economizar**, o **Tinder de Descobertas (Etapa 4)** e o **Comparador Online da Cesta**.
6. **Radar Economizar & Estoque Inteligente:** Avalia itens recorrentes elegíveis contra o `market_price_cache` utilizando benchmark padronizado (`R$/L`, `R$/kg` ou `R$/un`) e proteção anti-falso positivo para packs/kits, recomenda estoque para não perecíveis e registra itens enviados à lista com `origem_adicao: "radar_economizar"`.
7. **Exportação Completa & Governança Admin:** O painel **Exportar Banco Completo** consolida todas as coleções (incluindo `market_price_cache`, `global_products_catalog`, `economizar_oportunidades`, colunas auditadas pela Regra Anti-Veja e proveniência em `shopping_list`) em `recompra_banco_completo.json` (com `arquitetura_e_dados` embutido), `recompra_banco_completo.csv` (multi-tabela) e `ARQUITETURA_E_DADOS_RECOMPRA.md`, com sanitização estrita de credenciais.


---

## Arquivo: `RECOMPRA.md`

# Recompra

**Recompra** é um aplicativo web progressivo (PWA) *mobile-first* voltado para a gestão inteligente de compras domésticas e reposição de despensa. Ele aprende automaticamente os hábitos de consumo da casa a partir de notas fiscais (NFC-e/NF-e), pedidos de supermercado recebidos no Gmail e cadastros manuais, prevê quando cada produto está perto de acabar e ajuda o usuário a montar sua próxima lista de compras.

---

## Visão Geral e Proposta de Valor

Em vez de exigir que o usuário lembre de tudo o que precisa repor ou preencha listas do zero, o Recompra transforma o histórico real de compras em uma **memória individual da casa**:

- **Captura prática de compras**: importação automática via Gmail, leitura de QR Code de NFC-e (câmera ou foto), importação de arquivo XML fiscal e leitor de código de barras (EAN).
- **Organização do jeito que a casa funciona**: taxonomia padronizada em 4 níveis baseada em *onde o produto é guardado* na casa.
- **Previsão de reposição adaptativa**: calcula ciclos reais de consumo por produto genérico e aprende continuamente com o feedback do usuário (*"Quero comprar"*, *"Ainda tenho"*, *"Agora não"* e *"Acabou antes do previsto"*).
- **Consultor com IA**: conversa contextualizada sobre o histórico da casa, gastos, hábitos e sugestões para a próxima compra.
- **Persistência na nuvem por conta Google**: todos os dados são sincronizados por `uid` autenticado, funcionando entre dispositivos e com suporte offline.

---

## Arquitetura de Navegação e Telas

O aplicativo utiliza uma barra de navegação inferior com 5 abas principais e acesso rápido às **Configurações** pelo ícone de engrenagem no cabeçalho:

1. **Início (`HomeTab`)**
   - Resumo da casa e da próxima compra.
   - Card principal com a quantidade de produtos sugeridos para reposição, itens já na lista e botão **Revisar compra**.
   - Até **5 sugestões prioritárias** de reposição (com atalho **Ver todas**).
   - Atalhos rápidos para **Importar compra**, **Revisar lista**, **Consultar assistente** e **Ver produtos**.
   - Resumo de hábitos: total de produtos conhecidos, recorrentes, ocasionais e data da última compra.

2. **Comprar (`BuyTab`)**
   - Central de preparação da compra, combinando **sugestões de reposição** e a **lista inteligente**.
   - Filtros com ícones para todas as **10 categorias principais**.
   - Ações rápidas por sugestão (*Quero comprar*, *Ainda tenho*, *Agora não*) com suporte a desfazer (*Undo*).
   - Edição de item na lista com seleção de **SKU preferido** (marca, variante e embalagem/tamanho), quantidade, preço estimado e marcação de item pego no carrinho.

3. **Produtos (`ProductsTab`)**
   - Catálogo consolidado dos produtos da casa agrupados por **produto genérico**.
   - Filtros pelas **10 categorias principais** com ícones.
   - Gestão de recorrência (*Recorrente* vs. *Ocasional*), correção manual de agrupamento/categoria, reclassificação em lote, visualização de histórico de preços/compras (`ProductChartModal`) e detalhes de SKUs (`GenericProductDetailModal`).

4. **Consultor (`AdvisorTab`)**
   - Assistente conversacional integrado ao servidor (`/api/gemini/chat`) com contexto real das compras e previsões do usuário.
   - Permite tirar dúvidas sobre consumo, sugerir itens para repor e adicionar produtos diretamente na lista de compras.
   - Histórico de conversa sincronizado por usuário autenticado.

5. **Histórico (`HistoryTab`)**
   - Linha do tempo de todas as compras registradas, com visualização detalhada de itens, valores, estabelecimento e origem da importação.
   - Botões diretos para buscar novas compras no Gmail (busca rápida desde a última atualização e busca dos últimos 12 meses).
   - Edição e exclusão de compras sincronizadas localmente e na nuvem.

6. **Configurações (`SettingsTab`)** — acessível pelo ícone de engrenagem no topo
   - **Conta**: informações da conta Google conectada e ação de sair.
   - **Conexões**: status de conexão com Gmail e Google Drive.
   - **Importação e sincronização**: busca no Gmail (rápida e últimos 12 meses), sincronização de planilha Excel/CSV no Google Drive, status de última atualização e guia de instalação no iPhone e Android (`https://recompra.ai.studio/`).
   - **Dados e exportação**: exportação de compras e itens.
   - **Administração** *(restrita ao administrador)*: painel analítico (`AdminTab` / `AdminPanelModal`), usuários, permissões, diagnósticos e exportação administrativa.

Também disponibiliza páginas públicas de conformidade OAuth em `/privacy` e `/terms`.

---

## Taxonomia Oficial de Produtos (4 Níveis)

Todo item importado é normalizado em uma hierarquia de 4 níveis (`src/services/taxonomy.ts`):

1. **Onde guardamos** *(10 categorias principais oficiais)*:
   - `Geladeira`
   - `Freezer`
   - `Despensa/Armário`
   - `Bancada/Fruteira`
   - `Lavanderia`
   - `Banheiro`
   - `Limpeza da casa`
   - `Bebidas`
   - `Pet`
   - `Outros`
2. **Subcategoria**: agrupamento funcional dentro do local (ex.: em `Bebidas`: *Água, Refrigerantes, Sucos, Chás prontos, Cervejas, Vinhos, Destilados, Energéticos e isotônicos, Outras bebidas*).
3. **Produto genérico**: a necessidade pura independente de marca ou embalagem (ex.: *Refrigerante Cola*, *Leite Integral*, *Café Torrado e Moído*).
4. **SKU**: item específico comprado (marca, variante, tamanho/embalagem e código EAN quando válido).

### Regras Específicas de Classificação
- Toda **bebida pronta para consumo** pertence à categoria principal **Bebidas**, mesmo quando consumida gelada (ex.: Coca-Cola → `Bebidas / Refrigerantes`; Feel Good → `Bebidas / Chás prontos`; Heineken → `Bebidas / Cervejas`).
- **Leite, iogurte líquido e bebidas lácteas** permanecem em **Geladeira**.
- **Café, chá em sachê e bebidas em pó** permanecem em **Despensa/Armário**.
- Correções manuais feitas pelo usuário são marcadas com `manualOverride` e preservadas em futuras classificações e sincronizações.

---

## Métodos de Importação de Compras

- **Gmail (OAuth `gmail.readonly`)**: busca comprovantes de supermercados, entregas e notas fiscais nos últimos 12 meses ou de forma incremental desde a última sincronização, com extração estruturada (`/api/gmail/extract-purchase`) e pré-visualização antes de salvar (`GmailImportPreviewModal`).
- **QR Code / URL NFC-e SP**: leitura pela câmera traseira do celular ou a partir de uma foto da nota (`NFCeScannerModal`, `qrImageDecoder.ts`, `/api/qr/detect`) com consulta à SEFAZ-SP (`/api/nfce` e `sefazSpParser.ts`).
- **Arquivo XML de NFC-e / NF-e**: importação direta com parsing local (`nfceParser.ts`) e revisão (`NFCeReviewModal`).
- **Código de Barras (EAN)**: leitura de produtos avulsos (`BarcodeScannerModal` e `ProductBarcodeModal`) para manter o catálogo pessoal de códigos de barras.
- **Deduplicação**: impede importações duplicadas comparando `chaveNFCe` (44 dígitos), `messageId` do Gmail, `numeroPedido` e `id`.

---

## Motor de Previsão de Recompra (`repurchaseEngine.ts`)

O motor analisa o histórico de compras agrupado por produto genérico para:

- Diferenciar automaticamente itens **recorrentes** de **ocasionais** (com possibilidade de ajuste manual pelo usuário).
- Estimar o intervalo médio de reposição e a janela provável da próxima compra.
- Incorporar feedbacks do usuário em tempo real:
  - **Quero comprar**: confirma o item na lista inteligente.
  - **Ainda tenho**: posterga a previsão ajustando o ciclo estimado.
  - **Agora não**: dispensa temporariamente a sugestão na revisão atual.
  - **Acabou antes do previsto**: antecipa o ciclo de consumo do produto.

---

## Autenticação, Persistência e Sincronização

### Identidade Permanente
- Autenticação obrigatória com **Google via Firebase Authentication** (`src/services/auth.ts`), usando o **`uid`** como chave permanente do usuário.
- Suporte resiliente para iOS, Safari e navegadores integrados (detecção de ambiente em `browserEnvironment.ts`, persistência em cascata e fallback de fluxo).

### Armazenamento em Nuvem (Cloud Firestore)
Os dados privados da casa são persistidos sob `/users/{uid}/...` (`src/services/userSyncService.ts`):

- `/users/{uid}`: perfil, cursores de sincronização do Gmail/Google Drive, estado de revisão da tela Comprar e metadados de migração.
- `/users/{uid}/compras`: histórico de compras e itens normalizados.
- `/users/{uid}/processed_imports`: controle idempotente de notas e e-mails já processados.
- `/users/{uid}/shopping_list`: lista inteligente de compras.
- `/users/{uid}/feedback`: eventos de decisão e calibração de previsões.
- `/users/{uid}/item_preferences`: preferências de recorrência e categoria por produto genérico.
- `/users/{uid}/ean_mappings`: aprendizado de EAN/equivalência, marca, tamanho e correções manuais.
- `/users/{uid}/products`: catálogo de produtos escaneados por código de barras.
- `/users/{uid}/settings/advisor_chat`: histórico do Consultor.

### Cache Local, Modo Offline e Isolamento entre Contas
- **IndexedDB (`recompra_db` v6)** + `localStorage` com chaves prefixadas por `uid` (`src/services/db.ts`).
- **Fila offline (`sync_outbox`)**: alterações feitas sem conexão são salvas localmente e reenviadas automaticamente ao reconectar.
- **Mesclagem não destrutiva**: na hidratação da conta, dados locais e da nuvem são conciliados por identificadores confiáveis e timestamps (`updatedAt`), preservando correções manuais.
- **Segurança no logout e troca de conta**: ao sair ou trocar de conta Google, todo o cache local (memória, IndexedDB e `localStorage`) é limpo sem apagar os dados salvos no Firestore.
- **Regras de segurança (`firestore.rules`)**: bloqueio padrão (*default deny*), exigência de autenticação com e-mail verificado, isolamento estrito `request.auth.uid == userId` em todas as leituras, listagens e escritas, validação de schema e proteção de campos imutáveis.

---

## Integrações Externas

- **Firebase Authentication & Cloud Firestore**: identidade de usuário e persistência em nuvem.
- **Google Gmail API** (`gmail.readonly`): importação automática de recibos e notas fiscais por e-mail.
- **Google Drive API** (`drive.file`): geração e sincronização de planilha de compras na pasta do usuário no Drive (`googleDriveService.ts`).
- **Gemini API (server-side via Express)**: classificação/normalização de itens fiscais, apoio à leitura de QR Code em imagens difíceis e respostas do Consultor IA.

---

## Stack Tecnológica e Estrutura do Projeto

- **Frontend**: React 19, TypeScript, Vite, Tailwind CSS v4, Lucide Icons, Motion, `vite-plugin-pwa`.
- **Leitura de códigos**: `html5-qrcode`, `@zxing/browser`, `@zxing/library`, `jsqr`, `qrcode`.
- **Backend (`server.ts`)**: Node.js + Express + `tsx`, servindo as rotas `/api/*` e integrando o Vite em desenvolvimento (porta `3000`).
- **Parsing de documentos**: `pdf-parse`, parser XML NFC-e e parser HTML SEFAZ-SP.
- **Persistência**: Firebase SDK (Auth + Firestore) e IndexedDB nativo.

### Organização dos Principais Diretórios
```text
├── server.ts                  # Servidor Express e rotas /api/* (IA, NFC-e, Gmail, Admin)
├── firestore.rules            # Regras de segurança do Cloud Firestore
├── firebase-blueprint.json    # Esquema das entidades e coleções do Firestore
├── src/
│   ├── App.tsx                # Orquestração de sessão, hidratação, sincronização e navegação
│   ├── types.ts               # Modelos TypeScript (Compra, ShoppingItem, ItemPrediction, etc.)
│   ├── components/
│   │   ├── tabs/              # HomeTab, BuyTab, ProductsTab, AdvisorTab, HistoryTab, SettingsTab, AdminTab
│   │   ├── public/            # Páginas públicas de Privacidade e Termos
│   │   └── *Modal.tsx         # Modais de Scanner, Revisão, Preview Gmail, Gráficos e Instalação
│   ├── services/              # auth, db, userSyncService, repurchaseEngine, taxonomy, gmail, drive, nfce, etc.
│   ├── hooks/                 # Hooks utilitários (ex.: instalação PWA)
│   └── utils/                 # Utilitários de ambiente de navegador e armazenamento seguro
```

---

## Scripts Principais (`package.json`)

- `npm run dev`: inicia o servidor Express + Vite em modo de desenvolvimento na porta `3000`.
- `npm run build`: compila o bundle de produção com Vite (`dist/`).
- `npm run start`: executa a aplicação via `tsx server.ts`.
- `npm run lint`: executa verificação de tipos TypeScript (`tsc --noEmit`).


---

## Arquivo: `src/services/canonicalTaxonomy.ts`

```typescript
import { CategoriaPrincipalOficial, LocalArmazenamentoOficial } from '../types';
import {
  constrainToOfficialTaxonomy,
  normalizeEquivalentProductKey,
  normalizeMeasureUnit,
  normalizeStorageLocationForDisplay,
} from './taxonomy';
import { normalizeItemName } from './nfceParser';
import {
  lookupCanonicalMasterEntry,
  normalizeCanonicalItemKey,
  normalizeUnifiedSubcategoryName,
  resolveProductTaxonomy,
} from './productTaxonomyEngine';

export interface CanonicalProductFamily {
  canonicalId: string;
  produtoGenerico: string;
  ondeGuardamos: LocalArmazenamentoOficial;
  categoria: CategoriaPrincipalOficial;
  subcategoria: string;
  /** Keep item's physical storage location if it already belongs to one of these (e.g. Carne moída in Geladeira or Freezer). */
  allowedLocations?: LocalArmazenamentoOficial[];
  /** Keep item's subgenérico if it already belongs to one of these. */
  allowedSubcategories?: string[];
  aliases: string[];
  globalAliases?: string[];
  descriptionPatterns?: RegExp[];
  excludeDescriptionPattern?: RegExp;
}

export interface CanonicalProductResolution {
  canonicalId: string;
  produtoGenerico: string;
  ondeGuardamos: LocalArmazenamentoOficial;
  categoria: CategoriaPrincipalOficial;
  subcategoria: string;
  subgenerico: string;
  isCanonicalFamily: boolean;
  wasUnified: boolean;
}

function normAscii(text: string): string {
  return (text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function compactAscii(text: string): string {
  return (text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]/g, '');
}

export function roundMoney(value: number): number {
  const n = Number.isFinite(value) ? value : 0;
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

export function roundQuantity(value: number, unit?: string): number {
  const n = Number.isFinite(value) ? value : 0;
  const normUnit = normalizeMeasureUnit(unit);
  if (normUnit === 'KG' || normUnit === 'L') {
    return Math.round((n + Number.EPSILON) * 1000) / 1000;
  }
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

const DRY_TEA_EXCLUDE_RX =
  /\b(?:sache|saquinho|saquinhos|caixa\s*\d+\s*g|ervas\s*\d+\s*g|camomila|cidreira|erva\s*doce|boldo)\b/i;

/**
 * Registro canônico oficial de famílias de produtos (Hierarquia de 5 níveis):
 * Local (Nível 1) -> Categoria (Nível 2) -> Subgenérico (Nível 3) -> Genérico (Nível 4)
 */
export const CANONICAL_PRODUCT_FAMILIES: readonly CanonicalProductFamily[] = [
  // ==================== BEBIDAS ====================
  {
    canonicalId: 'cha_pronto',
    produtoGenerico: 'Chá pronto',
    ondeGuardamos: 'Despensa/Armário',
    categoria: 'Bebidas',
    subcategoria: 'Chás prontos',
    allowedLocations: ['Despensa/Armário', 'Geladeira'],
    aliases: [
      'cha',
      'chas',
      'cha pronto',
      'chas prontos',
      'cha gelado',
      'cha verde',
      'cha branco',
      'cha preto',
      'cha mate',
      'cha matte',
      'mate',
      'matte',
      'matte leao',
      'mate leao',
      'cha leao',
      'ice tea',
      'icetea',
      'nestea',
      'lipton',
      'feel good',
      'cha feel good',
      'cha verde feel good',
      'cha limao',
      'cha de limao',
      'cha pessego',
      'cha de pessego',
      'cha laranja',
      'cha vde',
      'cha tp',
      'kombucha',
    ],
    globalAliases: [
      'cha pronto',
      'chas prontos',
      'cha gelado',
      'ice tea',
      'icetea',
      'nestea',
      'matte leao',
      'mate leao',
      'cha feel good',
      'cha verde feel good',
      'feel good',
      'kombucha',
    ],
    descriptionPatterns: [
      /feel\s*good|feelgood/i,
      /chavde/i,
      /cha\s*verde.*(?:\d+\s*(?:ml|l\b)|tp|tetra|lata|pet|garrafa|limao|laranja|gengibre|pessego)/i,
      /cha\s*(?:gelado|pronto|branco|preto|mate)/i,
      /matte\s*leao|matteleao|cha\s*leao|ice\s*tea|icetea|nestea|lipton\s*ice|kombucha/i,
    ],
    excludeDescriptionPattern: DRY_TEA_EXCLUDE_RX,
  },
  {
    canonicalId: 'refrigerante',
    produtoGenerico: 'Refrigerante',
    ondeGuardamos: 'Despensa/Armário',
    categoria: 'Bebidas',
    subcategoria: 'Refrigerantes',
    allowedLocations: ['Despensa/Armário', 'Geladeira'],
    aliases: [
      'refrigerante',
      'refrigerantes',
      'refrigerante cola',
      'refri',
      'refrig',
      'coca',
      'coca cola',
      'coca cola zero',
      'coca zero',
      'pepsi',
      'guarana',
      'guarana antarctica',
      'fanta',
      'sprite',
      'schweppes',
      'tonica',
      'agua tonica',
      'h2oh',
    ],
    globalAliases: ['refrigerante', 'coca cola', 'coca cola zero', 'coca zero'],
  },
  {
    canonicalId: 'agua_de_coco',
    produtoGenerico: 'Água de coco',
    ondeGuardamos: 'Despensa/Armário',
    categoria: 'Bebidas',
    subcategoria: 'Água',
    allowedLocations: ['Despensa/Armário', 'Geladeira'],
    aliases: ['agua de coco', 'agua coco', 'kero coco', 'agua de coco verde'],
    globalAliases: ['agua de coco', 'agua coco', 'kero coco'],
  },
  {
    canonicalId: 'agua_mineral',
    produtoGenerico: 'Água mineral',
    ondeGuardamos: 'Despensa/Armário',
    categoria: 'Bebidas',
    subcategoria: 'Água',
    allowedLocations: ['Despensa/Armário', 'Geladeira'],
    aliases: [
      'agua',
      'aguas',
      'agua mineral',
      'agua com gas',
      'agua sem gas',
      'agua c gas',
      'agua s gas',
      'agua gas',
      'minalba',
      'crystal',
      'bonafont',
      'perrier',
      'sao lourenco',
    ],
    excludeDescriptionPattern: /\b(?:coco|sanitaria|oxigenada|micelar|tonica)\b/i,
  },
  {
    canonicalId: 'suco',
    produtoGenerico: 'Suco',
    ondeGuardamos: 'Despensa/Armário',
    categoria: 'Bebidas',
    subcategoria: 'Sucos',
    allowedLocations: ['Despensa/Armário', 'Geladeira'],
    aliases: [
      'suco',
      'sucos',
      'suco pronto',
      'suco integral',
      'suco natural',
      'nectar',
      'suco de laranja',
      'suco de uva',
      'suco de maca',
      'suco laranja',
      'suco uva',
      'del valle',
      'natural one',
      'maguary',
      'sufresh',
    ],
    excludeDescriptionPattern: /\b(?:em\s*po|refresco\s*po|tang|clight)\b/i,
  },
  {
    canonicalId: 'isotonico',
    produtoGenerico: 'Isotônico',
    ondeGuardamos: 'Despensa/Armário',
    categoria: 'Bebidas',
    subcategoria: 'Isotônicos',
    allowedLocations: ['Despensa/Armário', 'Geladeira'],
    aliases: ['isotonico', 'isotonicos', 'gatorade', 'powerade'],
    globalAliases: ['isotonico', 'isotonicos', 'gatorade', 'powerade'],
    descriptionPatterns: [/gatorade|powerade|isotonico/i],
  },
  {
    canonicalId: 'energetico',
    produtoGenerico: 'Energético',
    ondeGuardamos: 'Despensa/Armário',
    categoria: 'Bebidas',
    subcategoria: 'Energéticos',
    allowedLocations: ['Despensa/Armário', 'Geladeira'],
    aliases: ['energetico', 'energeticos', 'red bull', 'monster'],
    globalAliases: ['energetico', 'energeticos', 'red bull'],
    descriptionPatterns: [/red\s*bull|redbull|monster\s*energy|energetico/i],
  },
  {
    canonicalId: 'cerveja',
    produtoGenerico: 'Cerveja',
    ondeGuardamos: 'Despensa/Armário',
    categoria: 'Bebidas',
    subcategoria: 'Cervejas',
    allowedLocations: ['Despensa/Armário', 'Geladeira'],
    aliases: [
      'cerveja',
      'cervejas',
      'cerv',
      'chopp',
      'heineken',
      'amstel',
      'stella artois',
      'budweiser',
      'brahma',
      'skol',
      'corona',
      'spaten',
      'eisenbahn',
    ],
  },
  {
    canonicalId: 'vinho',
    produtoGenerico: 'Vinho',
    ondeGuardamos: 'Despensa/Armário',
    categoria: 'Bebidas',
    subcategoria: 'Vinhos',
    allowedLocations: ['Despensa/Armário', 'Geladeira'],
    aliases: ['vinho', 'vinhos', 'vinho tinto', 'vinho branco', 'vinho rose', 'espumante', 'prosecco'],
  },

  // ==================== FRIOS E LATICÍNIOS ====================
  {
    canonicalId: 'creme_de_leite',
    produtoGenerico: 'Creme de leite',
    ondeGuardamos: 'Despensa/Armário',
    categoria: 'Frios e laticínios',
    subcategoria: 'Laticínios culinários',
    allowedLocations: ['Despensa/Armário', 'Geladeira'],
    aliases: [
      'creme de leite',
      'cr leite',
      'creme de leite uht',
      'creme de leite tradicional',
      'creme de leite leve',
      'creme de leite fresco',
    ],
    globalAliases: ['creme de leite', 'cr leite'],
    descriptionPatterns: [/creme\s*de\s*leite|cr\.?\s*leite|cremedeleite/i],
  },
  {
    canonicalId: 'leite_condensado',
    produtoGenerico: 'Leite condensado',
    ondeGuardamos: 'Despensa/Armário',
    categoria: 'Frios e laticínios',
    subcategoria: 'Laticínios culinários',
    allowedLocations: ['Despensa/Armário'],
    aliases: ['leite condensado', 'leite cond', 'leite moca'],
    globalAliases: ['leite condensado', 'leite cond'],
    descriptionPatterns: [/leite\s*condensado|leite\s*cond\.?|leitecondensado/i],
  },
  {
    canonicalId: 'leite',
    produtoGenerico: 'Leite',
    ondeGuardamos: 'Despensa/Armário',
    categoria: 'Frios e laticínios',
    subcategoria: 'Leites',
    allowedLocations: ['Despensa/Armário', 'Geladeira'],
    aliases: [
      'leite',
      'leite integral',
      'leite desnatado',
      'leite semidesnatado',
      'leite semi desnatado',
      'leite uht',
      'leite uht integral',
      'leite uht semidesnatado',
      'leite uht desnatado',
      'leite longa vida',
      'leite zero lactose',
      'leite sem lactose',
      'leite tipo a',
    ],
    globalAliases: [
      'leite integral',
      'leite desnatado',
      'leite semidesnatado',
      'leite semi desnatado',
      'leite uht',
      'leite longa vida',
      'leite zero lactose',
      'leite tipo a',
    ],
    excludeDescriptionPattern: /\b(?:condensado|creme\s*de\s*leite|em\s*po|fermentado|coco|amendoa|aveia|soja|vegetal|ninho|chocolate)\b/i,
  },
  {
    canonicalId: 'iogurte',
    produtoGenerico: 'Iogurte',
    ondeGuardamos: 'Geladeira',
    categoria: 'Frios e laticínios',
    subcategoria: 'Iogurtes',
    aliases: [
      'iogurte',
      'iogurtes',
      'iog',
      'iogurte natural',
      'iogurte grego',
      'iogurte integral',
      'iogurte desnatado',
      'iogurte liquido',
      'iogurte zero',
      'activia',
      'yorgus',
    ],
  },
  {
    canonicalId: 'cream_cheese',
    produtoGenerico: 'Cream cheese',
    ondeGuardamos: 'Geladeira',
    categoria: 'Frios e laticínios',
    subcategoria: 'Queijos cremosos',
    aliases: [
      'cream cheese',
      'cr cheese',
      'creme cheese',
      'cream cheese light',
      'cream cheese tradicional',
      'cream cheese philadelphia',
      'cream cheese danubio',
    ],
    globalAliases: ['cream cheese', 'cr cheese', 'creme cheese'],
    descriptionPatterns: [/cream\s*cheese|cr\.?\s*cheese|creamcheese/i],
  },
  {
    canonicalId: 'requeijao',
    produtoGenerico: 'Requeijão',
    ondeGuardamos: 'Geladeira',
    categoria: 'Frios e laticínios',
    subcategoria: 'Queijos cremosos',
    aliases: ['requeijao', 'requeijao cremoso', 'requeijao light', 'requeijao tradicional', 'req'],
    globalAliases: ['requeijao', 'requeijao cremoso', 'requeijao light'],
  },
  {
    canonicalId: 'creme_de_ricota',
    produtoGenerico: 'Creme de ricota',
    ondeGuardamos: 'Geladeira',
    categoria: 'Frios e laticínios',
    subcategoria: 'Queijos cremosos',
    aliases: ['creme de ricota', 'cr ricota', 'creme de ricota light'],
    globalAliases: ['creme de ricota', 'cr ricota'],
  },
  {
    canonicalId: 'queijo_minas',
    produtoGenerico: 'Queijo minas',
    ondeGuardamos: 'Geladeira',
    categoria: 'Frios e laticínios',
    subcategoria: 'Queijos',
    aliases: [
      'queijo minas',
      'queijo minas frescal',
      'queijo minas padrao',
      'minas frescal',
      'minas padrao',
      'qjo minas',
    ],
  },
  {
    canonicalId: 'mucarela',
    produtoGenerico: 'Queijo muçarela',
    ondeGuardamos: 'Geladeira',
    categoria: 'Frios e laticínios',
    subcategoria: 'Queijos',
    aliases: [
      'mucarela',
      'mussarela',
      'mozzarella',
      'queijo mucarela',
      'queijo mussarela',
      'queijo mozzarella',
      'qjo mussarela',
      'mussarela fatiada',
      'mucarela fatiada',
    ],
    globalAliases: ['queijo mucarela', 'queijo mussarela', 'mussarela', 'mucarela'],
  },
  {
    canonicalId: 'queijo_prato',
    produtoGenerico: 'Queijo prato',
    ondeGuardamos: 'Geladeira',
    categoria: 'Frios e laticínios',
    subcategoria: 'Queijos',
    aliases: ['queijo prato', 'qjo prato', 'queijo prato fatiado'],
  },
  {
    canonicalId: 'queijo_parmesao',
    produtoGenerico: 'Queijo parmesão',
    ondeGuardamos: 'Geladeira',
    categoria: 'Frios e laticínios',
    subcategoria: 'Queijos',
    aliases: ['queijo parmesao', 'parmesao', 'parmesao ralado', 'queijo parmesao ralado'],
  },
  {
    canonicalId: 'manteiga',
    produtoGenerico: 'Manteiga',
    ondeGuardamos: 'Geladeira',
    categoria: 'Frios e laticínios',
    subcategoria: 'Manteigas e margarinas',
    aliases: ['manteiga', 'manteiga com sal', 'manteiga sem sal', 'manteiga extra', 'manteiga primeira qualidade'],
  },
  {
    canonicalId: 'margarina',
    produtoGenerico: 'Margarina',
    ondeGuardamos: 'Geladeira',
    categoria: 'Frios e laticínios',
    subcategoria: 'Manteigas e margarinas',
    aliases: ['margarina', 'margarina com sal', 'margarina sem sal', 'margarina cremosa'],
  },
  {
    canonicalId: 'ovos',
    produtoGenerico: 'Ovos',
    ondeGuardamos: 'Geladeira',
    categoria: 'Frios e laticínios',
    subcategoria: 'Ovos',
    allowedLocations: ['Geladeira', 'Bancada/Fruteira', 'Despensa/Armário'],
    aliases: ['ovo', 'ovos', 'ovo branco', 'ovos brancos', 'ovo vermelho', 'ovos vermelhos', 'ovos caipira'],
  },

  // ==================== CARNES, AVES E PESCADOS ====================
  {
    canonicalId: 'carne_moida',
    produtoGenerico: 'Carne moída',
    ondeGuardamos: 'Geladeira',
    categoria: 'Carnes, aves e pescados',
    subcategoria: 'Carnes bovinas',
    allowedLocations: ['Geladeira', 'Freezer'],
    aliases: [
      'carne moida',
      'carne moida bovina',
      'carne bovina moida',
      'carne moida congelada',
      'carne moida patinho',
      'patinho moido',
    ],
    globalAliases: ['carne moida', 'carne moida congelada', 'carne moida patinho'],
    descriptionPatterns: [/carne\s*moida|carnemoida|patinho\s*moido/i],
    excludeDescriptionPattern: /\b(?:marmita|lasanha|pastel|escondidinho|molho)\b/i,
  },
  {
    canonicalId: 'carne_bovina',
    produtoGenerico: 'Carne bovina',
    ondeGuardamos: 'Geladeira',
    categoria: 'Carnes, aves e pescados',
    subcategoria: 'Carnes bovinas',
    allowedLocations: ['Geladeira', 'Freezer'],
    aliases: [
      'carne bovina',
      'patinho',
      'alcatra',
      'picanha',
      'contrafile',
      'file mignon',
      'acem',
      'coxao mole',
      'coxao duro',
      'maminha',
      'fraldinha',
      'costela bovina',
    ],
    excludeDescriptionPattern: /\b(?:suin[oa]|porco|marmita|lasanha|caldo|tempero)\b/i,
  },
  {
    canonicalId: 'carne_suina',
    produtoGenerico: 'Carne suína',
    ondeGuardamos: 'Geladeira',
    categoria: 'Carnes, aves e pescados',
    subcategoria: 'Carnes suínas',
    allowedLocations: ['Geladeira', 'Freezer'],
    aliases: [
      'carne suina',
      'lombo suino',
      'bisteca suina',
      'bisteca',
      'pernil',
      'pernil suino',
      'costelinha suina',
      'porco',
    ],
    excludeDescriptionPattern: /\b(?:marmita|lasanha|linguica|presunto|bacon)\b/i,
  },
  {
    canonicalId: 'peito_de_frango',
    produtoGenerico: 'Peito de frango',
    ondeGuardamos: 'Geladeira',
    categoria: 'Carnes, aves e pescados',
    subcategoria: 'Aves',
    allowedLocations: ['Geladeira', 'Freezer'],
    aliases: [
      'peito de frango',
      'peito frango',
      'file de peito de frango',
      'file peito frango',
      'file de frango',
      'sassami',
    ],
  },
  {
    canonicalId: 'camarao',
    produtoGenerico: 'Camarão',
    ondeGuardamos: 'Freezer',
    categoria: 'Carnes, aves e pescados',
    subcategoria: 'Pescados e frutos do mar',
    allowedLocations: ['Freezer', 'Geladeira'],
    aliases: ['camarao', 'camarao cinza', 'camarao rosa', 'camarao descascado', 'camarao congelado'],
    globalAliases: ['camarao', 'camarao congelado'],
  },

  // ==================== FRIOS, EMBUTIDOS E PATÊS ====================
  {
    canonicalId: 'homus',
    produtoGenerico: 'Homus',
    ondeGuardamos: 'Geladeira',
    categoria: 'Frios e laticínios',
    subcategoria: 'Frios, embutidos e patês',
    aliases: ['homus', 'hummus', 'pasta de grao de bico', 'homus tahine'],
    globalAliases: ['homus', 'hummus'],
    descriptionPatterns: [/\b(?:homus|hummus)\b/i],
  },

  // ==================== CONGELADOS E REFEIÇÕES PRONTAS ====================
  {
    canonicalId: 'marmita_pronta',
    produtoGenerico: 'Marmita pronta',
    ondeGuardamos: 'Freezer',
    categoria: 'Congelados e refeições prontas',
    subcategoria: 'Refeições prontas e salgados',
    aliases: ['marmita', 'marmitas', 'marmita pronta', 'marmita congelada', 'marmita fitness', 'marmita livup'],
    globalAliases: ['marmita', 'marmita pronta', 'marmita congelada'],
    descriptionPatterns: [/\b(?:marmita|liv\s*up|livup)\b/i],
  },
  {
    canonicalId: 'pao_de_queijo',
    produtoGenerico: 'Pão de queijo',
    ondeGuardamos: 'Freezer',
    categoria: 'Congelados e refeições prontas',
    subcategoria: 'Refeições prontas e salgados',
    aliases: ['pao de queijo', 'pao queijo', 'pao qjo', 'pao de queijo congelado'],
  },
  {
    canonicalId: 'guioza',
    produtoGenerico: 'Guioza',
    ondeGuardamos: 'Freezer',
    categoria: 'Congelados e refeições prontas',
    subcategoria: 'Refeições prontas e salgados',
    aliases: ['guioza', 'gyoza', 'guioza congelado'],
  },
  {
    canonicalId: 'fruta_congelada',
    produtoGenerico: 'Fruta congelada',
    ondeGuardamos: 'Freezer',
    categoria: 'Congelados e refeições prontas',
    subcategoria: 'Frutas e vegetais congelados',
    aliases: ['fruta congelada', 'frutas congeladas', 'morango congelado', 'framboesa congelada'],
  },

  // ==================== HORTIFRÚTI ====================
  {
    canonicalId: 'rucula',
    produtoGenerico: 'Rúcula',
    ondeGuardamos: 'Geladeira',
    categoria: 'Hortifrúti',
    subcategoria: 'Verduras e folhas',
    aliases: ['rucula', 'rucula hidroponica', 'rucula organica', 'baby rucula'],
    globalAliases: ['rucula', 'rucula hidroponica'],
    descriptionPatterns: [/\brucula\b/i],
  },
  {
    canonicalId: 'limao',
    produtoGenerico: 'Limão',
    ondeGuardamos: 'Geladeira',
    categoria: 'Hortifrúti',
    subcategoria: 'Frutas',
    allowedLocations: ['Geladeira', 'Bancada/Fruteira'],
    aliases: ['limao', 'limoes', 'limao tahiti', 'limao taiti', 'limao siciliano'],
  },
  {
    canonicalId: 'banana',
    produtoGenerico: 'Banana',
    ondeGuardamos: 'Bancada/Fruteira',
    categoria: 'Hortifrúti',
    subcategoria: 'Frutas',
    aliases: ['banana', 'banana nanica', 'banana prata', 'banana maca', 'banana da terra'],
    globalAliases: ['banana', 'banana nanica', 'banana prata', 'banana maca', 'banana da terra'],
  },

  // ==================== PADARIA E CAFÉ DA MANHÃ ====================
  {
    canonicalId: 'cafe_em_capsula',
    produtoGenerico: 'Café em cápsula',
    ondeGuardamos: 'Despensa/Armário',
    categoria: 'Padaria e café da manhã',
    subcategoria: 'Cafés e chás',
    aliases: [
      'cafe em capsula',
      'cafe capsula',
      'capsula de cafe',
      'capsulas de cafe',
      'cafe nespresso',
      'cafe dolce gusto',
    ],
    globalAliases: ['cafe em capsula', 'capsula de cafe', 'capsulas de cafe'],
    descriptionPatterns: [/cafe.*capsula|capsula.*cafe|nespresso|dolce\s*gusto/i],
  },
  {
    canonicalId: 'cafe',
    produtoGenerico: 'Café',
    ondeGuardamos: 'Despensa/Armário',
    categoria: 'Padaria e café da manhã',
    subcategoria: 'Cafés e chás',
    aliases: [
      'cafe',
      'cafe em po',
      'cafe po',
      'cafe torrado',
      'cafe torrado e moido',
      'cafe moido',
      'cafe soluvel',
      'cafe tradicional',
      'cafe extra forte',
    ],
    excludeDescriptionPattern: /\bcapsul/i,
  },
  {
    canonicalId: 'granola',
    produtoGenerico: 'Granola',
    ondeGuardamos: 'Despensa/Armário',
    categoria: 'Padaria e café da manhã',
    subcategoria: 'Matinais',
    aliases: ['granola', 'granola tradicional', 'granola integral', 'grano square'],
  },

  // ==================== DESPENSA E MERCEARIA ====================
  {
    canonicalId: 'tomate_pelado',
    produtoGenerico: 'Tomate pelado',
    ondeGuardamos: 'Despensa/Armário',
    categoria: 'Despensa e mercearia',
    subcategoria: 'Conservas vegetais',
    aliases: ['tomate pelado', 'tom pelado', 'tomates pelados', 'tomate pelado italiano'],
    globalAliases: ['tomate pelado', 'tom pelado', 'tomates pelados'],
    descriptionPatterns: [/tomate\s*pelado|tom\.?\s*pel(?:ado)?|tomatepelado/i],
  },
  {
    canonicalId: 'molho_de_mostarda_e_mel',
    produtoGenerico: 'Molho de mostarda e mel',
    ondeGuardamos: 'Despensa/Armário',
    categoria: 'Despensa e mercearia',
    subcategoria: 'Molhos e temperos',
    aliases: ['molho de mostarda e mel', 'molho mostarda e mel', 'molho mostarda mel', 'mostarda e mel'],
    globalAliases: ['molho de mostarda e mel', 'molho mostarda e mel'],
    descriptionPatterns: [/molho.*most.*mel|mostarda.*mel/i],
  },
  {
    canonicalId: 'molho_de_tomate',
    produtoGenerico: 'Molho de tomate',
    ondeGuardamos: 'Despensa/Armário',
    categoria: 'Despensa e mercearia',
    subcategoria: 'Molhos e temperos',
    aliases: ['molho de tomate', 'mol tomate', 'molho de tomate tradicional', 'molho de tomate manjericao'],
    globalAliases: ['molho de tomate'],
    excludeDescriptionPattern: /tomate\s*pelado|tom\.?\s*pel/i,
  },
  {
    canonicalId: 'extrato_de_tomate',
    produtoGenerico: 'Extrato de tomate',
    ondeGuardamos: 'Despensa/Armário',
    categoria: 'Despensa e mercearia',
    subcategoria: 'Molhos e temperos',
    aliases: ['extrato de tomate', 'extr tomate'],
    globalAliases: ['extrato de tomate'],
  },
  {
    canonicalId: 'sal',
    produtoGenerico: 'Sal',
    ondeGuardamos: 'Despensa/Armário',
    categoria: 'Despensa e mercearia',
    subcategoria: 'Molhos e temperos',
    aliases: ['sal', 'sal refinado', 'sal grosso', 'sal marinho', 'sal rosa'],
    excludeDescriptionPattern: /\b(?:sem\s*sal|com\s*sal|manteiga|margarina)\b/i,
  },
  {
    canonicalId: 'atum_em_conserva',
    produtoGenerico: 'Atum em conserva',
    ondeGuardamos: 'Despensa/Armário',
    categoria: 'Despensa e mercearia',
    subcategoria: 'Conservas de pescados',
    aliases: ['atum', 'atum em conserva', 'atum solido', 'atum ralado', 'atum em lata'],
    excludeDescriptionPattern: /fresco|posta|file/i,
  },
  {
    canonicalId: 'biscoito_de_arroz',
    produtoGenerico: 'Biscoito de arroz',
    ondeGuardamos: 'Despensa/Armário',
    categoria: 'Despensa e mercearia',
    subcategoria: 'Biscoitos e snacks',
    aliases: ['biscoito de arroz', 'biscoito arroz', 'bolacha de arroz', 'biscoito de arroz integral'],
    globalAliases: ['biscoito de arroz', 'bolacha de arroz'],
    descriptionPatterns: [/\b(?:biscoito|bolacha|bisc)\s*(?:de\s*)?arroz\b/i],
  },
  {
    canonicalId: 'biscoito',
    produtoGenerico: 'Biscoito',
    ondeGuardamos: 'Despensa/Armário',
    categoria: 'Despensa e mercearia',
    subcategoria: 'Biscoitos e snacks',
    aliases: ['biscoito', 'biscoitos', 'biscoito recheado', 'biscoito doce', 'bolacha', 'wafer', 'cracker'],
    excludeDescriptionPattern: /\b(?:biscoito|bolacha|bisc)\s*(?:de\s*)?arroz\b/i,
  },
  {
    canonicalId: 'cookie',
    produtoGenerico: 'Cookie',
    ondeGuardamos: 'Despensa/Armário',
    categoria: 'Despensa e mercearia',
    subcategoria: 'Biscoitos e snacks',
    aliases: ['cookie', 'cookies', 'cookie integral', 'cookies integrais'],
  },
  {
    canonicalId: 'arroz',
    produtoGenerico: 'Arroz',
    ondeGuardamos: 'Despensa/Armário',
    categoria: 'Despensa e mercearia',
    subcategoria: 'Grãos e cereais',
    aliases: ['arroz', 'arroz branco', 'arroz integral', 'arroz parboilizado', 'arroz tipo 1'],
  },
  {
    canonicalId: 'feijao',
    produtoGenerico: 'Feijão',
    ondeGuardamos: 'Despensa/Armário',
    categoria: 'Despensa e mercearia',
    subcategoria: 'Grãos e cereais',
    aliases: ['feijao', 'feijao carioca', 'feijao preto', 'feijao fradinho'],
  },
  {
    canonicalId: 'azeite',
    produtoGenerico: 'Azeite',
    ondeGuardamos: 'Despensa/Armário',
    categoria: 'Despensa e mercearia',
    subcategoria: 'Óleos e azeites',
    allowedLocations: ['Despensa/Armário', 'Bancada/Fruteira'],
    aliases: ['azeite', 'azeite de oliva', 'azeite extra virgem', 'azeite extravirgem'],
  },

  // ==================== LIMPEZA E LAVANDERIA ====================
  {
    canonicalId: 'sabao_liquido',
    produtoGenerico: 'Sabão líquido',
    ondeGuardamos: 'Área de serviço',
    categoria: 'Limpeza e lavanderia',
    subcategoria: 'Cuidado com roupas',
    aliases: ['sabao liquido', 'lava roupas liquido', 'sabao para roupas liquido'],
  },
  {
    canonicalId: 'sabao_em_po',
    produtoGenerico: 'Sabão em pó',
    ondeGuardamos: 'Área de serviço',
    categoria: 'Limpeza e lavanderia',
    subcategoria: 'Cuidado com roupas',
    aliases: ['sabao em po', 'sabao po', 'lava roupas em po'],
  },
  {
    canonicalId: 'amaciante',
    produtoGenerico: 'Amaciante',
    ondeGuardamos: 'Área de serviço',
    categoria: 'Limpeza e lavanderia',
    subcategoria: 'Cuidado com roupas',
    aliases: ['amaciante', 'amaciante concentrado', 'amaciante de roupas'],
  },
  {
    canonicalId: 'limpador_multiuso',
    produtoGenerico: 'Limpador multiuso',
    ondeGuardamos: 'Área de serviço',
    categoria: 'Limpeza e lavanderia',
    subcategoria: 'Limpeza geral',
    aliases: ['limpador multiuso', 'multiuso', 'veja multiuso', 'limpador'],
    globalAliases: ['limpador multiuso', 'veja multiuso'],
  },
  {
    canonicalId: 'detergente',
    produtoGenerico: 'Detergente',
    ondeGuardamos: 'Área de serviço',
    categoria: 'Limpeza e lavanderia',
    subcategoria: 'Cozinha e louça',
    aliases: ['detergente', 'detergente liquido', 'detergente neutro', 'detergente lava loucas'],
  },

  // ==================== HIGIENE E CUIDADOS PESSOAIS ====================
  {
    canonicalId: 'papel_higienico',
    produtoGenerico: 'Papel higiênico',
    ondeGuardamos: 'Banheiro',
    categoria: 'Higiene e cuidados pessoais',
    subcategoria: 'Papéis sanitários',
    aliases: ['papel higienico', 'papel hig', 'papel higienico folha dupla', 'papel higienico folha tripla'],
  },
  {
    canonicalId: 'creme_dental',
    produtoGenerico: 'Creme dental',
    ondeGuardamos: 'Banheiro',
    categoria: 'Higiene e cuidados pessoais',
    subcategoria: 'Higiene bucal',
    aliases: ['creme dental', 'pasta de dente', 'pasta dental'],
  },
  {
    canonicalId: 'shampoo',
    produtoGenerico: 'Shampoo',
    ondeGuardamos: 'Banheiro',
    categoria: 'Higiene e cuidados pessoais',
    subcategoria: 'Cabelos',
    aliases: ['shampoo', 'xampu'],
  },
];

// Precompute fast lookup maps
const FAMILY_BY_SUB_AND_ALIAS = new Map<string, CanonicalProductFamily>();
const FAMILY_BY_GLOBAL_ALIAS = new Map<string, CanonicalProductFamily>();
const FAMILY_BY_ID = new Map<string, CanonicalProductFamily>();

for (const fam of CANONICAL_PRODUCT_FAMILIES) {
  FAMILY_BY_ID.set(fam.canonicalId, fam);
  const subKeys = new Set<string>([
    normAscii(fam.subcategoria),
    ...(fam.allowedSubcategories || []).map((s) => normAscii(s)),
  ]);
  for (const alias of fam.aliases) {
    const a = normAscii(alias);
    if (!a) continue;
    for (const sk of subKeys) {
      FAMILY_BY_SUB_AND_ALIAS.set(`${sk}::${a}`, fam);
    }
  }
  for (const gAlias of fam.globalAliases || []) {
    const ga = normAscii(gAlias);
    if (ga) {
      FAMILY_BY_GLOBAL_ALIAS.set(ga, fam);
    }
  }
}

export function getCanonicalFamilyById(canonicalId?: string | null): CanonicalProductFamily | null {
  if (!canonicalId) return null;
  return FAMILY_BY_ID.get(canonicalId) || null;
}

function buildDynamicCanonicalId(
  categoria: string,
  subcategoria: string,
  produtoGenerico: string
): string {
  const normProd = normAscii(produtoGenerico);
  const singularized =
    normProd.length > 4 &&
    !normProd.includes(' ') &&
    normProd.endsWith('s') &&
    !normProd.endsWith('is') &&
    !normProd.endsWith('us') &&
    !normProd.endsWith('as')
      ? normProd.slice(0, -1)
      : normProd;

  const catSlug = normAscii(categoria).replace(/\s+/g, '_');
  const subSlug = normAscii(subcategoria).replace(/\s+/g, '_');
  const prodSlug = (singularized || normProd).replace(/\s+/g, '_');
  return `${catSlug}__${subSlug}__${prodSlug}`;
}

export interface ResolveCanonicalInput {
  produtoGenerico?: string | null;
  ondeGuardamos?: string | null;
  subcategoria?: string | null;
  categoria?: string | null;
  descricaoOriginal?: string | null;
  manualOverride?: boolean;
}

/**
 * Resolve qualquer produto para sua Família Canônica na hierarquia de 5 níveis:
 * Local -> Categoria -> Subgenérico -> Genérico
 */
export function resolveCanonicalProductFamily(
  input: ResolveCanonicalInput
): CanonicalProductResolution {
  const rawGeneric = (input.produtoGenerico || '').trim();
  const rawDesc = (input.descricaoOriginal || '').trim();

  const isUnclassified = !rawGeneric || rawGeneric === 'Não classificado';

  const constrained = constrainToOfficialTaxonomy({
    ondeGuardamos: input.ondeGuardamos,
    subcategoria: input.subcategoria,
    categoria: input.categoria,
    produtoGenerico: rawGeneric,
    descricaoOriginal: rawDesc,
    manualOverride: input.manualOverride,
  });

  if (isUnclassified) {
    const descSlug = normalizeEquivalentProductKey(rawDesc) || 'nao_classificado';
    return {
      canonicalId: `nao_classificado__${descSlug.replace(/\s+/g, '_')}`,
      produtoGenerico: 'Não classificado',
      ondeGuardamos: constrained.ondeGuardamos,
      categoria: constrained.categoria,
      subcategoria: constrained.subcategoria,
      subgenerico: constrained.subgenerico,
      isCanonicalFamily: false,
      wasUnified: false,
    };
  }

  const normGeneric = normAscii(rawGeneric);
  const normSub = normAscii(constrained.subcategoria);
  const normDesc = normAscii(rawDesc);
  const compactDesc = compactAscii(rawDesc);

  let matchedFamily: CanonicalProductFamily | null = null;

  // 1. Exact subgenérico + generic alias match
  const subAliasMatch = FAMILY_BY_SUB_AND_ALIAS.get(`${normSub}::${normGeneric}`);
  if (subAliasMatch) {
    if (!subAliasMatch.excludeDescriptionPattern || !subAliasMatch.excludeDescriptionPattern.test(normDesc)) {
      matchedFamily = subAliasMatch;
    }
  }

  // 2. Unambiguous global alias match
  if (!matchedFamily) {
    const globalMatch = FAMILY_BY_GLOBAL_ALIAS.get(normGeneric);
    if (
      globalMatch &&
      (!globalMatch.excludeDescriptionPattern || !globalMatch.excludeDescriptionPattern.test(normDesc))
    ) {
      if (!input.manualOverride || constrained.categoria === globalMatch.categoria) {
        matchedFamily = globalMatch;
      }
    }
  }

  // 3. Description-pattern fallback for glued/abbreviated NFC-e items
  if (!matchedFamily && rawDesc) {
    for (const fam of CANONICAL_PRODUCT_FAMILIES) {
      if (!fam.descriptionPatterns || fam.descriptionPatterns.length === 0) continue;
      if (fam.excludeDescriptionPattern && fam.excludeDescriptionPattern.test(normDesc)) continue;

      const descMatched = fam.descriptionPatterns.some(
        (rx) => rx.test(normDesc) || rx.test(compactDesc) || rx.test(rawDesc)
      );
      if (!descMatched) continue;

      const isGenericAlias = fam.aliases.includes(normGeneric);
      const isSameCat = constrained.categoria === fam.categoria;
      const isSameSub = normSub === normAscii(fam.subcategoria);
      if (isGenericAlias || (!input.manualOverride && (isSameSub || isSameCat))) {
        matchedFamily = fam;
        break;
      }
    }
  }

  if (matchedFamily) {
    let targetOnde: LocalArmazenamentoOficial = matchedFamily.ondeGuardamos;
    let targetCat: CategoriaPrincipalOficial = matchedFamily.categoria;
    let targetSub: string = matchedFamily.subcategoria;

    // Context-aware storage location: frozen carne moída -> Freezer; chilled milk/creme de leite -> Geladeira
    if (!input.manualOverride) {
      if (
        matchedFamily.canonicalId === 'carne_moida' &&
        /\b(congelad[oa]s?|cong\.?)\b/i.test(`${rawDesc} ${rawGeneric}`)
      ) {
        targetOnde = 'Freezer';
      } else if (
        matchedFamily.canonicalId === 'leite' &&
        /\b(tipo\s*a|fresco|pasteurizado|saquinho|xando|fazenda|atilatte)\b/i.test(`${rawDesc} ${rawGeneric}`)
      ) {
        targetOnde = 'Geladeira';
      } else if (
        matchedFamily.canonicalId === 'creme_de_leite' &&
        /\b(fresco|pasteurizado|refrigerado)\b/i.test(`${rawDesc} ${rawGeneric}`)
      ) {
        targetOnde = 'Geladeira';
      }
    }

    if (
      input.manualOverride ||
      (matchedFamily.allowedLocations && matchedFamily.allowedLocations.includes(constrained.ondeGuardamos))
    ) {
      // Only override targetOnde from constrained if user explicitly placed it or allowed location already fits
      if (
        input.manualOverride ||
        (input.ondeGuardamos &&
          normalizeStorageLocationForDisplay(input.ondeGuardamos) === constrained.ondeGuardamos &&
          !(
            matchedFamily.canonicalId === 'carne_moida' &&
            /\b(congelad[oa]s?|cong\.?)\b/i.test(`${rawDesc} ${rawGeneric}`)
          ))
      ) {
        targetOnde = constrained.ondeGuardamos;
      }
    }

    if (input.manualOverride) {
      targetCat = constrained.categoria;
      targetSub = constrained.subcategoria;
    } else if (
      matchedFamily.allowedSubcategories &&
      matchedFamily.allowedSubcategories.includes(constrained.subcategoria)
    ) {
      targetSub = constrained.subcategoria;
    }

    const finalTax = constrainToOfficialTaxonomy({
      ondeGuardamos: targetOnde,
      categoria: targetCat,
      subcategoria: targetSub,
      produtoGenerico: matchedFamily.produtoGenerico,
      descricaoOriginal: rawDesc,
      manualOverride: input.manualOverride,
    });

    const wasUnified =
      normAscii(rawGeneric) !== normAscii(matchedFamily.produtoGenerico) ||
      rawGeneric !== matchedFamily.produtoGenerico ||
      constrained.ondeGuardamos !== finalTax.ondeGuardamos ||
      constrained.categoria !== finalTax.categoria ||
      constrained.subcategoria !== finalTax.subcategoria;

    return {
      canonicalId: matchedFamily.canonicalId,
      produtoGenerico: matchedFamily.produtoGenerico,
      ondeGuardamos: finalTax.ondeGuardamos,
      categoria: finalTax.categoria,
      subcategoria: finalTax.subcategoria,
      subgenerico: finalTax.subgenerico,
      isCanonicalFamily: true,
      wasUnified,
    };
  }

  // 4. Master Table 1:1 fallback (ensures every canonical item_key resolves deterministically)
  const directGenericMaster = lookupCanonicalMasterEntry(rawGeneric);
  const masterResolved = resolveProductTaxonomy({
    descricaoOriginal: rawDesc,
    produtoGenerico: rawGeneric,
    ondeGuardamos: input.ondeGuardamos,
    categoria: input.categoria,
    subcategoria: input.subcategoria,
    manualOverride: input.manualOverride,
  });
  if (masterResolved.is_canonical_master) {
    const unifiedSub = normalizeUnifiedSubcategoryName(masterResolved.subcategoria_efetiva);
    const finalSub = unifiedSub?.subcategoria || masterResolved.subcategoria_efetiva;
    const finalCat = unifiedSub?.categoria || masterResolved.categoria_macro;
    const finalOnde = input.manualOverride
      ? constrained.ondeGuardamos
      : masterResolved.onde_guardamos_efetivo;
    const looksLikeRawFiscalGeneric =
      !rawGeneric ||
      rawGeneric === rawGeneric.toUpperCase() ||
      /\d+\s*(?:g|kg|ml|l|un)\b/i.test(rawGeneric);
    const shouldUnifyName = Boolean(directGenericMaster) || looksLikeRawFiscalGeneric;
    const finalGenericName = shouldUnifyName ? masterResolved.produto_generico : rawGeneric;
    const wasUnified =
      normAscii(rawGeneric) !== normAscii(finalGenericName) ||
      rawGeneric !== finalGenericName ||
      constrained.ondeGuardamos !== finalOnde ||
      constrained.categoria !== finalCat ||
      constrained.subcategoria !== finalSub;
    return {
      canonicalId: shouldUnifyName
        ? masterResolved.canonical_id
        : normGeneric.replace(/\s+/g, '_'),
      produtoGenerico: finalGenericName,
      ondeGuardamos: finalOnde,
      categoria: finalCat,
      subcategoria: finalSub,
      subgenerico: finalSub,
      isCanonicalFamily: shouldUnifyName,
      wasUnified,
    };
  }

  const dynamicId = buildDynamicCanonicalId(
    constrained.categoria,
    constrained.subcategoria,
    rawGeneric
  );

  return {
    canonicalId: dynamicId,
    produtoGenerico: rawGeneric,
    ondeGuardamos: constrained.ondeGuardamos,
    categoria: constrained.categoria,
    subcategoria: constrained.subcategoria,
    subgenerico: constrained.subgenerico,
    isCanonicalFamily: false,
    wasUnified: false,
  };
}

export function getCanonicalItemKey(input: ResolveCanonicalInput): string {
  const resolved = resolveCanonicalProductFamily(input);
  if (resolved.produtoGenerico === 'Não classificado') {
    return normalizeItemName(input.descricaoOriginal || '') || resolved.canonicalId;
  }
  const canonicalAlias = normalizeCanonicalItemKey(resolved.produtoGenerico);
  return canonicalAlias.itemKey || normalizeItemName(resolved.produtoGenerico) || resolved.canonicalId;
}

export function resolveCanonicalAliasKey(
  rawNameOrKey: string,
  hintOndeGuardamos?: string,
  hintSubcategoria?: string
): string {
  const trimmed = (rawNameOrKey || '').trim();
  if (!trimmed) return '';
  if (hintOndeGuardamos || hintSubcategoria) {
    const resolved = resolveCanonicalProductFamily({
      produtoGenerico: trimmed,
      ondeGuardamos: hintOndeGuardamos,
      subcategoria: hintSubcategoria,
    });
    const canonicalAlias = normalizeCanonicalItemKey(resolved.produtoGenerico);
    return canonicalAlias.itemKey || normalizeItemName(resolved.produtoGenerico) || normalizeItemName(trimmed);
  }
  const masterAlias = normalizeCanonicalItemKey(trimmed);
  if (masterAlias.masterEntry) {
    return masterAlias.itemKey;
  }
  const norm = normAscii(trimmed);
  const globalMatch = FAMILY_BY_GLOBAL_ALIAS.get(norm);
  if (globalMatch) {
    return normalizeItemName(globalMatch.produtoGenerico);
  }
  return normalizeItemName(trimmed);
}

export function getAliasItemKeysForCanonicalFamily(canonicalId?: string | null): string[] {
  const fam = getCanonicalFamilyById(canonicalId);
  if (!fam) return [];
  const keys = new Set<string>();
  const mainKey = normalizeItemName(fam.produtoGenerico);
  if (mainKey) keys.add(mainKey);
  for (const alias of fam.aliases) {
    const k = normalizeItemName(alias);
    if (k) keys.add(k);
  }
  if (fam.canonicalId === 'cha_pronto') {
    keys.add('chá');
    keys.add('cha');
    keys.add('chá pronto');
    keys.add('cha pronto');
    keys.add('chá verde');
    keys.add('chá gelado');
    keys.add('chá mate');
  } else if (fam.canonicalId === 'agua_mineral') {
    keys.add('água');
    keys.add('agua');
    keys.add('água mineral');
  } else if (fam.canonicalId === 'limao') {
    keys.add('limão');
    keys.add('limao');
    keys.add('limão tahiti');
    keys.add('limão taiti');
  } else if (fam.canonicalId === 'cafe') {
    keys.add('café');
    keys.add('cafe');
    keys.add('café em pó');
  } else if (fam.canonicalId === 'cafe_em_capsula') {
    keys.add('café em cápsula');
    keys.add('cafe em capsula');
  } else if (fam.canonicalId === 'requeijao') {
    keys.add('requeijão');
    keys.add('requeijao');
  } else if (fam.canonicalId === 'mucarela') {
    keys.add('muçarela');
    keys.add('mussarela');
    keys.add('queijo mussarela');
    keys.add('queijo muçarela');
  } else if (fam.canonicalId === 'carne_moida') {
    keys.add('carne moída');
    keys.add('carne moida');
  } else if (fam.canonicalId === 'pao_de_queijo') {
    keys.add('pão de queijo');
  } else if (fam.canonicalId === 'isotonico') {
    keys.add('isotônico');
  } else if (fam.canonicalId === 'energetico') {
    keys.add('energético');
  } else if (fam.canonicalId === 'papel_higienico') {
    keys.add('papel higiênico');
  } else if (fam.canonicalId === 'sabao_liquido') {
    keys.add('sabão líquido');
  } else if (fam.canonicalId === 'sabao_em_po') {
    keys.add('sabão em pó');
  } else if (fam.canonicalId === 'feijao') {
    keys.add('feijão');
  } else if (fam.canonicalId === 'creme_de_leite') {
    keys.add('creme de leite');
  } else if (fam.canonicalId === 'tomate_pelado') {
    keys.add('tomate pelado');
  } else if (fam.canonicalId === 'camarao') {
    keys.add('camarão');
    keys.add('camarao');
  }
  return Array.from(keys);
}

export function formatConsolidatedQuantity(quantity: number, unit?: string): string {
  const normUnit = normalizeMeasureUnit(unit);
  const rounded = roundQuantity(quantity, normUnit);
  const formattedNum = rounded.toLocaleString('pt-BR', {
    minimumFractionDigits: 0,
    maximumFractionDigits: normUnit === 'KG' || normUnit === 'L' ? 3 : 2,
  });
  return `${formattedNum} ${normUnit.toLowerCase()}`;
}

export { normalizeStorageLocationForDisplay };

```

---

## Arquivo: `src/services/taxonomy.ts`

```typescript
import {
  CategoriaPrincipalOficial,
  ClassificationConfidence,
  LocalArmazenamentoOficial,
} from '../types';
import {
  normalizeUnifiedSubcategoryName,
  resolveProductTaxonomy,
} from './productTaxonomyEngine';

export { resolveProductTaxonomy } from './productTaxonomyEngine';

/**
 * Taxonomia oficial de 5 níveis do Recompra:
 * 1. Local (ondeGuardamos): onde o produto normalmente é armazenado ANTES de ser aberto
 * 2. Categoria (categoria): grande grupo funcional amplo e estável
 * 3. Subgenérico (subcategoria / subgenerico): agrupamento de produtos semelhantes dentro da categoria
 * 4. Genérico (produtoGenerico): necessidade pura do consumidor (unidade central de histórico e recorrência)
 * 5. SKU: apresentação comercial exata (EAN global válido, marca, linha, variante, sabor, composição, conteúdo, embalagem)
 */

export const LOCAIS_ARMAZENAMENTO_OFICIAIS = [
  'Geladeira',
  'Freezer',
  'Despensa/Armário',
  'Bancada/Fruteira',
  'Área de serviço',
  'Banheiro',
  'Outro',
  'Não identificado',
] as const;

/** Valores legados que representam categoria/finalidade e NUNCA podem ser usados como Local (Nível 1). */
export const FORBIDDEN_STORAGE_LOCATIONS = [
  'Bebidas',
  'Lavanderia',
  'Limpeza da casa',
] as const;

export const MAIN_PRODUCT_CATEGORIES = LOCAIS_ARMAZENAMENTO_OFICIAIS;
export const STORAGE_LOCATIONS_DISPLAY = LOCAIS_ARMAZENAMENTO_OFICIAIS;
export const ONDE_GUARDAMOS_LIST = LOCAIS_ARMAZENAMENTO_OFICIAIS;

export type StorageLocationDisplay = LocalArmazenamentoOficial;
export type OndeGuardamosOption = LocalArmazenamentoOficial;

/**
 * Nível 2 — Categorias funcionais oficiais do MVP (+ fallback seguro "Outros").
 */
export const CATEGORIAS_OFICIAIS: readonly CategoriaPrincipalOficial[] = [
  'Hortifrúti',
  'Carnes, aves e pescados',
  'Frios e laticínios',
  'Padaria e café da manhã',
  'Despensa e mercearia',
  'Congelados e refeições prontas',
  'Bebidas',
  'Limpeza e lavanderia',
  'Higiene e cuidados pessoais',
  'Outros',
] as const;

export function isOfficialCategoria(value?: string | null): value is CategoriaPrincipalOficial {
  if (!value) return false;
  return (CATEGORIAS_OFICIAIS as readonly string[]).includes(value.trim());
}

/**
 * Nível 3 — Subgenéricos oficiais agrupados estritamente dentro de cada Categoria (Nível 2).
 * Separa explicitamente grupos funcionais distintos:
 * - Isotônicos vs Energéticos (em Bebidas)
 * - Molhos vs Conservas vegetais vs Conservas de pescados (em Despensa e mercearia)
 * - Queijos vs Queijos cremosos vs Laticínios culinários vs Leites vs Iogurtes (em Frios e laticínios)
 */
export const SUBGENERICOS_POR_CATEGORIA: Record<CategoriaPrincipalOficial, string[]> = {
  Hortifrúti: [
    'Frutas',
    'Legumes e raízes',
    'Verduras e folhas',
    'Temperos frescos',
  ],
  'Carnes, aves e pescados': [
    'Carnes bovinas',
    'Aves',
    'Carnes suínas',
    'Pescados e frutos do mar',
    'Linguiças e defumados',
  ],
  'Frios e laticínios': [
    'Leites',
    'Iogurtes',
    'Queijos',
    'Queijos cremosos',
    'Frios, embutidos e patês',
    'Laticínios culinários',
    'Manteigas e margarinas',
    'Ovos',
  ],
  'Padaria e café da manhã': [
    'Pães',
    'Cafés e chás',
    'Matinais',
  ],
  'Despensa e mercearia': [
    'Massas',
    'Grãos e cereais',
    'Farinhas',
    'Molhos e temperos',
    'Conservas vegetais',
    'Conservas de pescados',
    'Óleos e azeites',
    'Doces e chocolates',
    'Biscoitos e snacks',
    'Açúcar e adoçantes',
  ],
  'Congelados e refeições prontas': [
    'Refeições prontas e salgados',
    'Empanados e hambúrgueres',
    'Frutas e vegetais congelados',
    'Sorvetes e sobremesas',
  ],
  Bebidas: [
    'Água',
    'Refrigerantes',
    'Chás prontos',
    'Sucos',
    'Isotônicos',
    'Energéticos',
    'Cervejas',
    'Vinhos',
    'Destilados',
    'Outras bebidas',
  ],
  'Limpeza e lavanderia': [
    'Cuidado com roupas',
    'Limpeza geral',
    'Cozinha e louça',
    'Desinfecção e lavagem',
    'Descartáveis e utilidades',
  ],
  'Higiene e cuidados pessoais': [
    'Higiene bucal',
    'Cabelos',
    'Banho e corpo',
    'Desodorantes',
    'Papéis sanitários',
    'Cuidados pessoais',
  ],
  Outros: [
    'Pet',
    'Utilidades domésticas',
    'Outros',
  ],
};

/**
 * Mapa auxiliar para seletores de UI que partem do Local (Nível 1),
 * listando os subgenéricos oficiais habitualmente armazenados em cada ambiente antes de abrir.
 */
export const SUBCATEGORIAS_POR_LOCAL: Record<LocalArmazenamentoOficial, string[]> & Record<string, string[]> = {
  Geladeira: [
    'Leites',
    'Iogurtes',
    'Queijos',
    'Queijos cremosos',
    'Frios, embutidos e patês',
    'Laticínios culinários',
    'Manteigas e margarinas',
    'Ovos',
    'Carnes bovinas',
    'Aves',
    'Carnes suínas',
    'Pescados e frutos do mar',
    'Linguiças e defumados',
    'Verduras e folhas',
    'Frutas',
    'Legumes e raízes',
    'Temperos frescos',
    'Sucos',
    'Chás prontos',
    'Água',
    'Refrigerantes',
    'Isotônicos',
    'Energéticos',
    'Cervejas',
    'Refeições prontas e salgados',
  ],
  Freezer: [
    'Carnes bovinas',
    'Aves',
    'Carnes suínas',
    'Pescados e frutos do mar',
    'Linguiças e defumados',
    'Refeições prontas e salgados',
    'Empanados e hambúrgueres',
    'Frutas e vegetais congelados',
    'Sorvetes e sobremesas',
  ],
  'Despensa/Armário': [
    'Laticínios culinários',
    'Leites',
    'Massas',
    'Grãos e cereais',
    'Farinhas',
    'Molhos e temperos',
    'Conservas vegetais',
    'Conservas de pescados',
    'Óleos e azeites',
    'Doces e chocolates',
    'Biscoitos e snacks',
    'Açúcar e adoçantes',
    'Cafés e chás',
    'Matinais',
    'Pães',
    'Água',
    'Refrigerantes',
    'Chás prontos',
    'Sucos',
    'Isotônicos',
    'Energéticos',
    'Cervejas',
    'Vinhos',
    'Destilados',
    'Outras bebidas',
    'Descartáveis e utilidades',
    'Utilidades domésticas',
    'Pet',
    'Outros',
  ],
  'Bancada/Fruteira': [
    'Frutas',
    'Legumes e raízes',
    'Temperos frescos',
    'Pães',
    'Matinais',
    'Óleos e azeites',
  ],
  'Área de serviço': [
    'Cuidado com roupas',
    'Limpeza geral',
    'Cozinha e louça',
    'Desinfecção e lavagem',
    'Descartáveis e utilidades',
    'Pet',
    'Utilidades domésticas',
  ],
  Banheiro: [
    'Higiene bucal',
    'Cabelos',
    'Banho e corpo',
    'Desodorantes',
    'Papéis sanitários',
    'Cuidados pessoais',
  ],
  Outro: [
    'Pet',
    'Utilidades domésticas',
    'Outros',
  ],
  'Não identificado': [
    'Outros',
  ],
};

export const ALL_SUBGENERICOS: string[] = Array.from(
  new Set(Object.values(SUBGENERICOS_POR_CATEGORIA).flat())
);

export const ALL_SUBCATEGORIAS: string[] = ALL_SUBGENERICOS;

export const DEFAULT_SUBGENERICO_BY_CATEGORIA: Record<CategoriaPrincipalOficial, string> = {
  Hortifrúti: 'Frutas',
  'Carnes, aves e pescados': 'Carnes bovinas',
  'Frios e laticínios': 'Leites',
  'Padaria e café da manhã': 'Pães',
  'Despensa e mercearia': 'Grãos e cereais',
  'Congelados e refeições prontas': 'Refeições prontas e salgados',
  Bebidas: 'Outras bebidas',
  'Limpeza e lavanderia': 'Limpeza geral',
  'Higiene e cuidados pessoais': 'Cuidados pessoais',
  Outros: 'Outros',
};

export const DEFAULT_SUBCATEGORIA_BY_LOCAL: Record<LocalArmazenamentoOficial, string> = {
  Geladeira: 'Queijos',
  Freezer: 'Refeições prontas e salgados',
  'Despensa/Armário': 'Grãos e cereais',
  'Bancada/Fruteira': 'Frutas',
  'Área de serviço': 'Limpeza geral',
  Banheiro: 'Cuidados pessoais',
  Outro: 'Outros',
  'Não identificado': 'Outros',
};

export const DEFAULT_LOCAL_BY_CATEGORIA: Record<CategoriaPrincipalOficial, LocalArmazenamentoOficial> = {
  Hortifrúti: 'Bancada/Fruteira',
  'Carnes, aves e pescados': 'Geladeira',
  'Frios e laticínios': 'Geladeira',
  'Padaria e café da manhã': 'Despensa/Armário',
  'Despensa e mercearia': 'Despensa/Armário',
  'Congelados e refeições prontas': 'Freezer',
  Bebidas: 'Despensa/Armário',
  'Limpeza e lavanderia': 'Área de serviço',
  'Higiene e cuidados pessoais': 'Banheiro',
  Outros: 'Outro',
};

/**
 * Verifica se um valor é estritamente um dos 8 locais físicos oficiais (Nível 1).
 */
export function isOfficialStorageLocation(loc?: string | null): loc is LocalArmazenamentoOficial {
  if (!loc) return false;
  return (LOCAIS_ARMAZENAMENTO_OFICIAIS as readonly string[]).includes(loc.trim());
}

/**
 * Normaliza qualquer valor de local (incluindo valores legados proibidos como "Bebidas",
 * "Lavanderia", "Limpeza da casa" ou "Outros") para exatamente um dos 8 locais físicos oficiais.
 */
export function normalizeStorageLocationForDisplay(
  loc?: string | null,
  contextHint?: string | null
): StorageLocationDisplay {
  const clean = (loc || '').trim();
  if (!clean) return 'Não identificado';

  if ((LOCAIS_ARMAZENAMENTO_OFICIAIS as readonly string[]).includes(clean)) {
    return clean as StorageLocationDisplay;
  }

  const norm = normalizeEquivalentProductKey(clean);
  if (!norm || norm === 'nao classificado' || norm === 'nao identificado' || norm === 'desconhecido') {
    return 'Não identificado';
  }
  if (norm === 'geladeira' || norm === 'refrigerador' || norm === 'refrigerado') {
    return 'Geladeira';
  }
  if (norm === 'freezer' || norm === 'congelador' || norm === 'congelado' || norm === 'congelados') {
    return 'Freezer';
  }
  if (
    norm === 'despensa' ||
    norm === 'despensa armario' ||
    norm === 'despensa/armario' ||
    norm === 'armario' ||
    norm === 'mercearia'
  ) {
    return 'Despensa/Armário';
  }
  if (norm === 'bancada' || norm === 'fruteira' || norm === 'bancada fruteira' || norm === 'bancada/fruteira') {
    return 'Bancada/Fruteira';
  }
  if (
    norm === 'area de servico' ||
    norm === 'area de limpeza' ||
    norm === 'lavanderia' ||
    norm === 'limpeza da casa' ||
    norm === 'limpeza' ||
    norm === 'limpeza e lavanderia'
  ) {
    return 'Área de serviço';
  }
  if (norm === 'banheiro' || norm === 'higiene' || norm === 'higiene e cuidados pessoais') {
    return 'Banheiro';
  }
  if (norm === 'bebidas' || norm === 'bebida') {
    const hintNorm = normalizeEquivalentProductKey(contextHint || '');
    if (/(\bfresco\b|\bfresca\b|\bgelad[oa]|\brefrigerad[oa]|natural\s*one|xando)/.test(hintNorm)) {
      return 'Geladeira';
    }
    return 'Despensa/Armário';
  }
  if (norm === 'outros' || norm === 'outro' || norm === 'pet') {
    return 'Outro';
  }

  return 'Outro';
}

export function formatOndeGuardamosOptionLabel(loc: string): string {
  return normalizeStorageLocationForDisplay(loc);
}

export function normalizeEditableOndeGuardamos(loc?: string | null): StorageLocationDisplay {
  return normalizeStorageLocationForDisplay(loc);
}

/**
 * Normalizes receipt measurement units by removing spurious trailing digits (e.g., "KG1" -> "KG",
 * "UN1" -> "UN", "PCT1" -> "PCT") and unifying standard Brazilian unit aliases.
 */
export function normalizeMeasureUnit(rawUnit?: string | null): string {
  const raw = String(rawUnit || '').trim().toUpperCase();
  if (!raw) return 'UN';

  const stripped = raw
    .replace(/[^A-Z0-9]/g, '')
    .replace(/^([A-Z]{1,6})\d+$/, '$1');

  if (!stripped) return 'UN';

  if (['KG', 'KGS', 'KILO', 'KILOS', 'QUILO', 'QUILOS', 'KGUN'].includes(stripped)) {
    return 'KG';
  }
  if (['UN', 'UND', 'UNID', 'UNIDADE', 'UNIDADES', 'UNI', 'U', 'PCE', 'PC', 'PCA', 'UNID1'].includes(stripped)) {
    return 'UN';
  }
  if (['L', 'LT', 'LTS', 'LITRO', 'LITROS'].includes(stripped)) {
    return 'L';
  }
  if (['ML', 'MLS'].includes(stripped)) {
    return 'ML';
  }
  if (['G', 'GR', 'GRS', 'GRAMA', 'GRAMAS'].includes(stripped)) {
    return 'G';
  }
  if (['PCT', 'PAC', 'PACOTE', 'PACOTES'].includes(stripped)) {
    return 'PCT';
  }
  if (['CX', 'CAIXA', 'CAIXAS'].includes(stripped)) {
    return 'CX';
  }
  if (['FD', 'FARDO', 'FARDOS'].includes(stripped)) {
    return 'FD';
  }
  if (['BD', 'BDJ', 'BANDEJA', 'BANDEJAS'].includes(stripped)) {
    return 'BD';
  }
  if (['PT', 'POTE', 'POTES'].includes(stripped)) {
    return 'PT';
  }
  if (['GF', 'GARRAFA', 'GARRAFAS'].includes(stripped)) {
    return 'GF';
  }
  if (['DZ', 'DUZIA', 'DUZIAS'].includes(stripped)) {
    return 'DZ';
  }

  return stripped.slice(0, 8);
}

/**
 * Checks whether a numeric code is an internal supermarket / weighing-scale barcode
 * starting with "2" (GS1 restricted in-store circulation 20-29 or internal PLU starting with 2).
 */
export function isInternalStoreCodeStartingWith2(code?: string | null): boolean {
  if (!code) return false;
  const trimmed = String(code).trim();
  if (/[a-zA-Z]/.test(trimmed)) return false;
  const digits = trimmed.replace(/\D/g, '');
  if (!digits || /^0+$/.test(digits)) return false;
  return digits.startsWith('2');
}

/**
 * Checks whether a code string is a real global GTIN/EAN barcode (8, 12, 13, or 14 digits, non-zero).
 * Internal supermarket PLU and weighing-scale codes starting with "2" (GS1 in-store 20-29)
 * are STRICTLY rejected and must NEVER be cross-matched as global EANs across different stores.
 */
export function isValidEanCode(code?: string | null): boolean {
  if (!code) return false;
  const trimmed = String(code).trim();
  if (/[a-zA-Z]/.test(trimmed)) return false;
  const digits = trimmed.replace(/\D/g, '');
  if (![8, 12, 13, 14].includes(digits.length)) return false;
  if (/^0+$/.test(digits)) return false;
  if (digits.startsWith('2')) return false;
  return true;
}

export function isGlobalGtinCode(code?: string | null): boolean {
  return isValidEanCode(code);
}

export function normalizeCnpjDigits(cnpj?: string | null): string {
  const digits = String(cnpj || '').replace(/\D/g, '');
  return digits.length === 14 ? digits : digits;
}

export function normalizeEquivalentProductKey(desc: string): string {
  if (!desc) return '';
  return desc
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeCompactKey(text?: string | null): string {
  if (!text) return '';
  return String(text)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]/g, '');
}

export function normalizeCompactCoreKey(text?: string | null): string {
  const spaced = normalizeEquivalentProductKey(text || '')
    .replace(/\b\d+(?:[.,]\d+)?\s*(?:kg|g|gr|l|lt|ml|mg|un|unid|pct|cx|fd|lta|lata|pet|tp)\b/g, ' ')
    .replace(/(\d+)(?:kg|g|gr|l|lt|ml|mg|un|unid|pct|cx|fd)\b/g, ' ');
  return normalizeCompactKey(spaced).replace(/\d+(?:kg|g|gr|ml|mg|l|lt|un)$/g, '');
}

const WEIGHABLE_OR_BULK_COMPACT_RX =
  /(banana|limao|laranja|maca|mamao|manga|abacate|abacaxi|melancia|melao|morango|uva|pera|goiaba|tangerina|mexerica|tomate|cebola|alho|batata|cenoura|alface|couve|brocolis|rucula|espinafre|abobrinha|berinjela|pimentao|pepino|chuchu|mandioca|inhame|beterraba|hortifruti|carnemoida|patinho|alcatra|picanha|contrafile|filemignon|acem|coxao|maminha|fraldinha|costela|bovino|suino|frango|peitodefrango|sobrecoxa|salmao|tilapia|peixe|camarao|linguica|bacon|queijominas|minasfresh|minasfrescal|mussarela|mucarela|queijoprato|presunto|peitodeperu|mortadela|salame|frios|paodequeijo|paofrances|padaria)/;

export function isWeighableOrInternalScaleItem(item: {
  ean?: string | null;
  codigoProduto?: string | null;
  unidade?: string | null;
  descricaoOriginal?: string | null;
}): boolean {
  const hasGlobalGtin = isGlobalGtinCode(item.ean);
  if (hasGlobalGtin) return false;

  if (
    isInternalStoreCodeStartingWith2(item.ean) ||
    isInternalStoreCodeStartingWith2(item.codigoProduto)
  ) {
    return true;
  }

  const unit = normalizeMeasureUnit(item.unidade);
  if (unit === 'KG') return true;

  const compact = normalizeCompactKey(item.descricaoOriginal);
  const hasExplicitPackageSize =
    /\d+(?:[.,]\d+)?\s*(?:g|gr|kg|ml|l|lt|un)\b/i.test(item.descricaoOriginal || '') ||
    /\d+(?:g|gr|kg|ml|l|lt)$/.test(compact);
  if (hasExplicitPackageSize) {
    return false;
  }

  if (compact && WEIGHABLE_OR_BULK_COMPACT_RX.test(compact)) {
    return true;
  }

  return false;
}

export function buildStoreScopedItemKey(
  cnpj?: string | null,
  descricaoOriginal?: string | null
): string | null {
  const cnpjDigits = normalizeCnpjDigits(cnpj);
  const compactDesc = normalizeCompactKey(descricaoOriginal);
  if (!cnpjDigits || !compactDesc) return null;
  return `store::${cnpjDigits}::${compactDesc}`;
}

export function extractCoreProductTokens(desc: string, brandToStrip?: string): string[] {
  let clean = normalizeEquivalentProductKey(desc);
  if (!clean) return [];

  if (brandToStrip && brandToStrip !== 'Não identificada') {
    const normBrand = normalizeEquivalentProductKey(brandToStrip);
    if (normBrand) {
      clean = clean.replace(new RegExp(`\\b${normBrand.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'g'), ' ');
    }
  }

  clean = clean.replace(/\b\d+(?:[.,]\d+)?\s*(?:kg|g|l|ml|mg|un|unid|pct|m|rolos?|capsulas?)\b/g, ' ');

  const stopWords = new Set([
    'de', 'da', 'do', 'das', 'dos', 'e', 'com', 'sem', 'c', 's', 'para',
    'light', 'zero', 'diet', 'integral', 'desnatado', 'desnatada', 'semidesnatado',
    'tradicional', 'natural', 'original', 'especial', 'extra', 'tipo', 'tp',
    'un', 'kg', 'lt', 'l', 'g', 'ml', 'pct', 'cx', 'fd', 'emb',
  ]);

  return clean
    .split(' ')
    .map((t) => t.trim())
    .filter((t) => t.length >= 2 && !stopWords.has(t) && !/^\d+$/.test(t));
}

const DAIRY_OR_POWDER_BEVERAGE_EXCLUSION_RX =
  /\b(?:leite|iogurte|bebida\s*lactea|yakult|chamyto|activia|danoninho|creme\s*de\s*leite|cafe|nescafe|pilao|melitta|3\s*coracoes|achocolatado|nescau|toddy|toddynho|cappuccino|em\s*po|refresco\s*(?:em\s*)?po|suco\s*(?:em\s*)?po|bebida\s*(?:em\s*)?po|tang|clight|sache|saquinho|agua\s*sanitaria|agua\s*oxigenada|agua\s*micelar|detergente|sabonete|shampoo|vinagre|limpador|desinfetante|veja)\b/;

/**
 * Infers the exact official Bebidas subgenérico, strictly separating Isotônicos and Energéticos.
 */
export function inferBeverageSubcategory(text?: string | null): string | null {
  const n = normalizeEquivalentProductKey(text || '');
  if (!n || DAIRY_OR_POWDER_BEVERAGE_EXCLUSION_RX.test(n)) {
    return null;
  }
  if (/(cerveja|heineken|brahma|skol|amstel|stella|corona|budweiser|eisenbahn|spaten|bohemia|chopp)/.test(n)) {
    return 'Cervejas';
  }
  if (/(vinho|espumante|prosecco|champagne|chandon|salton)/.test(n)) {
    return 'Vinhos';
  }
  if (/(whisky|uisque|johnnie\s*walker|jack\s*daniel|vodka|absolut|smirnoff|gin\b|tanqueray|cachaca|tequila|rum\b|licor|aperol|campari|destilado)/.test(n)) {
    return 'Destilados';
  }
  if (
    /(feel\s*good|ice\s*tea|nestea|matte\s*leao|cha\s*gelado|cha\s*pronto|kombucha)/.test(n) ||
    (/\b(?:cha|matte)\b/.test(n) && /\b(?:\d+(?:[.,]\d+)?\s*(?:ml|l)|lata|pet|garrafa|tp)\b/.test(n))
  ) {
    return 'Chás prontos';
  }
  // Strictly separate Isotônicos vs Energéticos!
  if (/(isotonico|gatorade|powerade|i9\b|sports\s*drink)/.test(n)) {
    return 'Isotônicos';
  }
  if (/(energetico|red\s*bull|monster|reign|bally|tnt\s*energy|energy\s*drink)/.test(n)) {
    return 'Energéticos';
  }
  if (/(refrigerante|coca|pepsi|guarana|fanta|sprite|h2oh|schweppes|tonica)/.test(n)) {
    return 'Refrigerantes';
  }
  if (/(suco|nectar|del\s*valle|maguary|natural\s*one|sufresh)/.test(n) || (/\bxando\b/.test(n) && /suco/.test(n))) {
    return 'Sucos';
  }
  if (/\bagua\b/.test(n) || /(minalba|crystal|bonafont|perrier|evian|sao\s*lourenco|kero\s*coco)/.test(n)) {
    return 'Água';
  }
  return null;
}

export function isReadyToDrinkBeverage(text?: string | null): boolean {
  return inferBeverageSubcategory(text) !== null;
}

/**
 * Infere a Categoria (Nível 2) oficial a partir de um Subgenérico (Nível 3) ou nome de categoria legado.
 */
export function inferCategoriaFromSubgenerico(
  subgenerico?: string | null,
  productText?: string | null,
  extraText?: string | null
): CategoriaPrincipalOficial {
  const subNorm = normalizeEquivalentProductKey(subgenerico || '');
  const prodNorm = normalizeEquivalentProductKey([productText, extraText].filter(Boolean).join(' '));

  // Exact match in SUBGENERICOS_POR_CATEGORIA
  if (subNorm) {
    for (const [cat, subs] of Object.entries(SUBGENERICOS_POR_CATEGORIA) as Array<
      [CategoriaPrincipalOficial, string[]]
    >) {
      if (subs.some((s) => normalizeEquivalentProductKey(s) === subNorm)) {
        return cat;
      }
    }
    // Check if subgenerico itself is already a Categoria name
    for (const cat of CATEGORIAS_OFICIAIS) {
      if (normalizeEquivalentProductKey(cat) === subNorm) {
        return cat;
      }
    }
  }

  // Subgenérico / legacy subcategory alias mapping -> Categoria (Nível 2)
  const subToCatAlias: Record<string, CategoriaPrincipalOficial> = {
    'frutas verduras e legumes': 'Hortifrúti',
    'frutas': 'Hortifrúti',
    'legumes e raizes': 'Hortifrúti',
    'verduras e folhas': 'Hortifrúti',
    'hortifruti': 'Hortifrúti',
    'carnes e ovos': 'Carnes, aves e pescados',
    'carnes e aves': 'Carnes, aves e pescados',
    'carnes': 'Carnes, aves e pescados',
    'acougue': 'Carnes, aves e pescados',
    'peixaria': 'Carnes, aves e pescados',
    'queijos e cremosos': 'Frios e laticínios',
    'queijos e frios': 'Frios e laticínios',
    'laticinios': 'Frios e laticínios',
    'laticinios culinarios': 'Frios e laticínios',
    'queijos cremosos': 'Frios e laticínios',
    'frios e embutidos': 'Frios e laticínios',
    'frios embutidos e pates': 'Frios e laticínios',
    'pates': 'Frios e laticínios',
    'pates e antepastos': 'Frios e laticínios',
    'ovos': 'Frios e laticínios',
    'paes frescos': 'Padaria e café da manhã',
    'padaria': 'Padaria e café da manhã',
    'padaria e massas frescas': 'Padaria e café da manhã',
    'cafes': 'Padaria e café da manhã',
    'cafes e chas': 'Padaria e café da manhã',
    'cafe e matinais': 'Padaria e café da manhã',
    'chas e achocolatados': 'Padaria e café da manhã',
    'cereais e granola': 'Padaria e café da manhã',
    'geleias e pastas': 'Padaria e café da manhã',
    'bolos e biscoitos matinais': 'Padaria e café da manhã',
    'matinais': 'Padaria e café da manhã',
    'paes e biscoitos': 'Despensa e mercearia',
    'graos': 'Despensa e mercearia',
    'graos e basicos': 'Despensa e mercearia',
    'graos e massas': 'Despensa e mercearia',
    'massas e molhos': 'Despensa e mercearia',
    'molhos e conservas': 'Despensa e mercearia',
    'molhos e temperos': 'Despensa e mercearia',
    'oleos e temperos': 'Despensa e mercearia',
    'culinaria e enlatados': 'Despensa e mercearia',
    'doces e sobremesas': 'Despensa e mercearia',
    'mercearia': 'Despensa e mercearia',
    'carnes e congelados': 'Congelados e refeições prontas',
    'salgados e pratos prontos': 'Congelados e refeições prontas',
    'sobremesas e sorvetes': 'Congelados e refeições prontas',
    'congelados': 'Congelados e refeições prontas',
    'energeticos e isotonicos': 'Bebidas',
    'bebidas geladas': 'Bebidas',
    'aguas e sucos': 'Bebidas',
    'cervejas e alcoolicos': 'Bebidas',
    'chas e energeticos': 'Bebidas',
    'limpador multiuso': 'Limpeza e lavanderia',
    'sabao para roupas': 'Limpeza e lavanderia',
    'amaciante': 'Limpeza e lavanderia',
    'lavanderia': 'Limpeza e lavanderia',
    'limpeza da casa': 'Limpeza e lavanderia',
    'higiene pessoal': 'Higiene e cuidados pessoais',
    'papel higienico': 'Higiene e cuidados pessoais',
    'alimentacao pet': 'Outros',
    'higiene pet': 'Outros',
    'utilidades': 'Outros',
  };

  if (subNorm && subToCatAlias[subNorm]) {
    // Disambiguate legacy "Carnes e congelados" when item is actual raw/ground meat (Carne moída -> Carnes, aves e pescados!)
    if (
      subNorm === 'carnes e congelados' &&
      /\b(carne|patinho|acem|alcatra|picanha|contrafile|file\s*mignon|frango|peito\s*de\s*frango|coxa|sobrecoxa|bovino|suino|peixe|salmao|tilapia|camarao|bacalhau|linguica|costela)\b/.test(prodNorm)
    ) {
      return 'Carnes, aves e pescados';
    }
    return subToCatAlias[subNorm];
  }

  if (prodNorm) {
    const inferred = mapLegacyCategoryToHierarchy(subgenerico || '', productText || '');
    return inferred.categoria;
  }

  return 'Outros';
}

export function normalizeCategoriaOficial(
  rawCat?: string | null,
  subgenerico?: string | null,
  productText?: string | null
): CategoriaPrincipalOficial {
  const clean = (rawCat || '').trim();
  if (clean && (CATEGORIAS_OFICIAIS as readonly string[]).includes(clean)) {
    return clean as CategoriaPrincipalOficial;
  }
  const catNorm = normalizeEquivalentProductKey(clean);
  if (catNorm) {
    for (const official of CATEGORIAS_OFICIAIS) {
      if (normalizeEquivalentProductKey(official) === catNorm) {
        return official;
      }
    }
    const inferredFromCat = inferCategoriaFromSubgenerico(clean, productText);
    if (inferredFromCat !== 'Outros' || catNorm === 'outros' || catNorm === 'pet') {
      return inferredFromCat;
    }
  }
  return inferCategoriaFromSubgenerico(subgenerico, productText);
}

/**
 * Migra classificações legadas de bebidas (ex: "Bebidas geladas" ou local "Bebidas")
 * para a arquitetura de 5 níveis: Local físico ("Despensa/Armário" ou "Geladeira") +
 * Categoria ("Bebidas") + Subgenérico específico ("Isotônicos", "Energéticos", "Refrigerantes", etc.).
 */
export function migrateBeverageFieldsIfNeeded(params: {
  ondeGuardamos?: string | null;
  subcategoria?: string | null;
  categoria?: string | null;
  produtoGenerico?: string | null;
  descricaoOriginal?: string | null;
  manualOverride?: boolean;
}): {
  ondeGuardamos: LocalArmazenamentoOficial;
  categoria: CategoriaPrincipalOficial;
  subcategoria: string;
  changed: boolean;
} {
  const curOndeRaw = (params.ondeGuardamos || '').trim();
  const curSub = (params.subcategoria || '').trim();
  const subNorm = normalizeEquivalentProductKey(curSub);
  const combinedText = [params.produtoGenerico, params.descricaoOriginal]
    .filter(Boolean)
    .join(' ');
  const combinedNorm = normalizeEquivalentProductKey(combinedText);

  const isLegacyBebidasLocal = normalizeEquivalentProductKey(curOndeRaw) === 'bebidas';
  const isLegacyBebidasGeladas =
    subNorm === 'bebidas geladas' || subNorm === 'bebida gelada';

  const inferredSub = inferBeverageSubcategory(combinedText);

  // Determine proper physical storage location for a beverage (NEVER "Bebidas"!)
  const resolveBeverageLocal = (): LocalArmazenamentoOficial => {
    if (
      curOndeRaw === 'Geladeira' ||
      curOndeRaw === 'Despensa/Armário' ||
      curOndeRaw === 'Freezer'
    ) {
      return curOndeRaw;
    }
    if (/(suco\s*natural|suco\s*fresco|natural\s*one|xando|refrigerad|gelad)/.test(combinedNorm)) {
      return 'Geladeira';
    }
    return 'Despensa/Armário';
  };

  if (isLegacyBebidasGeladas || isLegacyBebidasLocal) {
    const nextLocal = resolveBeverageLocal();
    const nextSub =
      inferredSub ||
      (SUBGENERICOS_POR_CATEGORIA.Bebidas.includes(curSub) ? curSub : 'Outras bebidas');
    return {
      ondeGuardamos: nextLocal,
      categoria: 'Bebidas',
      subcategoria: nextSub,
      changed:
        curOndeRaw !== nextLocal ||
        params.categoria !== 'Bebidas' ||
        curSub !== nextSub,
    };
  }

  if (params.manualOverride) {
    const safeLocal = normalizeStorageLocationForDisplay(curOndeRaw, combinedText);
    const safeCat = normalizeCategoriaOficial(params.categoria, curSub, combinedText);
    return {
      ondeGuardamos: safeLocal,
      categoria: safeCat,
      subcategoria: curSub || DEFAULT_SUBGENERICO_BY_CATEGORIA[safeCat],
      changed: curOndeRaw !== safeLocal,
    };
  }

  if (inferredSub) {
    const nextLocal = resolveBeverageLocal();
    const nextSub = inferredSub;
    return {
      ondeGuardamos: nextLocal,
      categoria: 'Bebidas',
      subcategoria: nextSub,
      changed:
        curOndeRaw !== nextLocal ||
        params.categoria !== 'Bebidas' ||
        curSub !== nextSub,
    };
  }

  const safeLocal = normalizeStorageLocationForDisplay(curOndeRaw, combinedText);
  const safeCat = normalizeCategoriaOficial(params.categoria, curSub, combinedText);
  return {
    ondeGuardamos: safeLocal,
    categoria: safeCat,
    subcategoria: curSub || DEFAULT_SUBGENERICO_BY_CATEGORIA[safeCat],
    changed: curOndeRaw !== safeLocal,
  };
}

/**
 * Mapeia descrições ou categorias legadas para os 3 níveis superiores oficiais:
 * Local (Nível 1) -> Categoria (Nível 2) -> Subgenérico (Nível 3).
 */
export function mapLegacyCategoryToHierarchy(
  legacyCategory?: string,
  productName?: string
): {
  ondeGuardamos: LocalArmazenamentoOficial;
  categoria: CategoriaPrincipalOficial;
  subcategoria: string;
} {
  const n = normalizeEquivalentProductKey(productName || '');
  const cat = normalizeEquivalentProductKey(legacyCategory || '');

  // Priority 0: Centralized 1:1 Master Table + Semantic Head-Noun Nucleation
  if (productName && productName.trim()) {
    const resolved = resolveProductTaxonomy({
      descricaoOriginal: productName,
      subcategoria: legacyCategory,
    });
    if (resolved.is_canonical_master && resolved.confianca === 'alta') {
      // Preserve frozen/fresh physical storage hints when explicitly stated in the description
      let onde = resolved.onde_guardamos_efetivo;
      if (
        resolved.categoria_macro === 'Carnes, aves e pescados' &&
        /\b(congelad[oa]s?|cong\.?)\b/.test(n)
      ) {
        onde = 'Freezer';
      } else if (
        resolved.item_key === 'leite' &&
        /\b(tipo\s*a|fresco|pasteurizado|saquinho|xando|fazenda|atilatte)\b/.test(n)
      ) {
        onde = 'Geladeira';
      } else if (
        resolved.item_key === 'creme de leite' &&
        /\b(fresco|pasteurizado|refrigerado)\b/.test(n)
      ) {
        onde = 'Geladeira';
      } else if (
        resolved.categoria_macro === 'Bebidas' &&
        /(natural\s*one|xando|suco\s*fresco|suco\s*integral\s*refrigerado)/.test(n)
      ) {
        onde = 'Geladeira';
      }
      return {
        ondeGuardamos: onde,
        categoria: resolved.categoria_macro,
        subcategoria: resolved.subcategoria_efetiva,
      };
    }
  }

  // 1. Limpeza e lavanderia (ANTES de frutas/alimentos para evitar "Veja Limão" -> Frutas!)
  if (/(sabao\s*liquido|sabao\s*em\s*po|lava\s*roupas|amaciante|alvejante|tira\s*manchas|omo|downy|comfort|vanish|ariel|brilhante)/.test(n)) {
    return {
      ondeGuardamos: 'Área de serviço',
      categoria: 'Limpeza e lavanderia',
      subcategoria: 'Cuidado com roupas',
    };
  }
  if (/(detergente|esponja|bombril|lava\s*louca|ype|limpol|minuano)/.test(n)) {
    return {
      ondeGuardamos: 'Área de serviço',
      categoria: 'Limpeza e lavanderia',
      subcategoria: 'Cozinha e louça',
    };
  }
  if (/(desinfetante|cloro|agua\s*sanitaria|qboa|candida|pinho\s*sol|lysoform)/.test(n)) {
    return {
      ondeGuardamos: 'Área de serviço',
      categoria: 'Limpeza e lavanderia',
      subcategoria: 'Desinfecção e lavagem',
    };
  }
  if (/(limpador|multiuso|veja|lysol|desengordurante|limpa\s*vidro|limpa\s*piso|inseticida|sbp)/.test(n)) {
    return {
      ondeGuardamos: 'Área de serviço',
      categoria: 'Limpeza e lavanderia',
      subcategoria: 'Limpeza geral',
    };
  }
  if (/(saco\s*de\s*lixo|papel\s*toalha|guardanapo|papel\s*aluminio|filme\s*pvc)/.test(n)) {
    return {
      ondeGuardamos: 'Área de serviço',
      categoria: 'Limpeza e lavanderia',
      subcategoria: 'Descartáveis e utilidades',
    };
  }

  // 2. Higiene e cuidados pessoais
  if (/(creme\s*dental|pasta\s*de\s*dente|escova\s*de\s*dente|escova\s*dental|fio\s*dental|enxaguante|colgate|oral\s*b|sensodyne|listerine)/.test(n)) {
    return {
      ondeGuardamos: 'Banheiro',
      categoria: 'Higiene e cuidados pessoais',
      subcategoria: 'Higiene bucal',
    };
  }
  if (/(papel\s*higienico)/.test(n)) {
    return {
      ondeGuardamos: 'Banheiro',
      categoria: 'Higiene e cuidados pessoais',
      subcategoria: 'Papéis sanitários',
    };
  }
  if (/(shampoo|xampu|condicionador|mascara\s*capilar|pantene|tresemme)/.test(n)) {
    return {
      ondeGuardamos: 'Banheiro',
      categoria: 'Higiene e cuidados pessoais',
      subcategoria: 'Cabelos',
    };
  }
  if (/(desodorante|rexona|antitranspirante)/.test(n)) {
    return {
      ondeGuardamos: 'Banheiro',
      categoria: 'Higiene e cuidados pessoais',
      subcategoria: 'Desodorantes',
    };
  }
  if (/(sabonete|dove|protex|lux\b|palmolive|hidratante|esponja\s*de\s*banho)/.test(n)) {
    return {
      ondeGuardamos: 'Banheiro',
      categoria: 'Higiene e cuidados pessoais',
      subcategoria: 'Banho e corpo',
    };
  }
  if (/(absorvente|fralda|lamina|barbear|protetor\s*solar|cotonete|algodao|always|intimus|pampers|huggies)/.test(n)) {
    return {
      ondeGuardamos: 'Banheiro',
      categoria: 'Higiene e cuidados pessoais',
      subcategoria: 'Cuidados pessoais',
    };
  }

  // 3. Frios e laticínios (incluindo UHT / culinários que ficam na Despensa/Armário antes de abrir!)
  if (/(cream\s*cheese|cr\s*cheese|requeijao|creme\s*de\s*ricota|catupiry)/.test(n)) {
    return {
      ondeGuardamos: 'Geladeira',
      categoria: 'Frios e laticínios',
      subcategoria: 'Queijos cremosos',
    };
  }
  if (/(queijo|mussarela|mucarela|mozzarella|parmesao|provolone|gorgonzola|ricota|cottage|brie|gouda|gruyere|emmental|cheddar|coalho)/.test(n)) {
    return {
      ondeGuardamos: 'Geladeira',
      categoria: 'Frios e laticínios',
      subcategoria: 'Queijos',
    };
  }
  if (/(creme\s*de\s*leite|cr\s*leite|leite\s*condensado|leite\s*cond\b|chantilly)/.test(n)) {
    const isChilled = /\b(fresco|pasteurizado|refrigerado)\b/.test(n);
    return {
      ondeGuardamos: isChilled ? 'Geladeira' : 'Despensa/Armário',
      categoria: 'Frios e laticínios',
      subcategoria: 'Laticínios culinários',
    };
  }
  if (/(leite\s*de\s*coco)/.test(n)) {
    return {
      ondeGuardamos: 'Despensa/Armário',
      categoria: 'Despensa e mercearia',
      subcategoria: 'Molhos e temperos',
    };
  }
  if (/(leite\s*em\s*po|leite\s*po|ninho)/.test(n)) {
    return {
      ondeGuardamos: 'Despensa/Armário',
      categoria: 'Frios e laticínios',
      subcategoria: 'Leites',
    };
  }
  if (/(iogurte|danone|activia|yorgus|chamyto|chandelle|danoninho|yakult|leite\s*fermentado|bebida\s*lactea)/.test(n)) {
    return {
      ondeGuardamos: 'Geladeira',
      categoria: 'Frios e laticínios',
      subcategoria: 'Iogurtes',
    };
  }
  if (/(manteiga|margarina)/.test(n)) {
    return {
      ondeGuardamos: 'Geladeira',
      categoria: 'Frios e laticínios',
      subcategoria: 'Manteigas e margarinas',
    };
  }
  if (/\bleite\b/.test(n) && !/(chocolate|biscoito|bolacha|pao|doce\s*de\s*leite|sabonete)/.test(n)) {
    const isFresh = /\b(tipo\s*a|fresco|pasteurizado|saquinho|xando|fazenda|atilatte)\b/.test(n);
    return {
      ondeGuardamos: isFresh ? 'Geladeira' : 'Despensa/Armário',
      categoria: 'Frios e laticínios',
      subcategoria: 'Leites',
    };
  }
  if (/(homus|hummus|babaganuche|pate|antepasto|presunto|mortadela|salame|peito\s*de\s*peru|blanquet|apresuntado|copa\b|lombo\s*canadense)/.test(n)) {
    return {
      ondeGuardamos: 'Geladeira',
      categoria: 'Frios e laticínios',
      subcategoria: 'Frios, embutidos e patês',
    };
  }
  if (/\bovos?\b/.test(n) && !/(chocolate|pascoa)/.test(n)) {
    return {
      ondeGuardamos: 'Geladeira',
      categoria: 'Frios e laticínios',
      subcategoria: 'Ovos',
    };
  }

  // 4. Conservas vegetais vs Molhos e temperos vs Conservas de pescados (ANTES de tomate in natura e peixes frescos!)
  if (/(tomate\s*pelado|tom\s*pelado|azeitona|milho\s*verde|ervilha|palmito|seleta|picles|alcaparra|champignon|grao\s*de\s*bico\s*em\s*conserva)/.test(n)) {
    return {
      ondeGuardamos: 'Despensa/Armário',
      categoria: 'Despensa e mercearia',
      subcategoria: 'Conservas vegetais',
    };
  }
  if (/(atum|sardinha).*(lata|oleo|agua|ralado|solido|conserva)|\b(atum|sardinha)\b/.test(n) && !/(fresco|posta|file\s*de\s*atum)/.test(n)) {
    return {
      ondeGuardamos: 'Despensa/Armário',
      categoria: 'Despensa e mercearia',
      subcategoria: 'Conservas de pescados',
    };
  }
  if (/(molho\s*de\s*tomate|mol\s*tomate|extrato\s*de\s*tomate|extr\s*tomate|passata|ketchup|catchup|maionese|mostarda|shoyu|barbecue|molho\s*ingles|molho\s*pesto|molho\s*de\s*pimenta|molho\s*para\s*salada|molho\b)/.test(n)) {
    return {
      ondeGuardamos: 'Despensa/Armário',
      categoria: 'Despensa e mercearia',
      subcategoria: 'Molhos e temperos',
    };
  }

  // 5. Carnes, aves e pescados (MESMO quando congeladas, permanecem em Carnes, aves e pescados — NUNCA em "Congelados"!)
  const isFrozenText = /\b(congelad[oa]s?|cong\.?)\b/.test(n);
  if (/(carne\s*moida|patinho|alcatra|picanha|contrafile|file\s*mignon|acem|coxao|maminha|fraldinha|costela|carne\s*bovina|bovino|bovina|bife)/.test(n)) {
    return {
      ondeGuardamos: isFrozenText ? 'Freezer' : 'Geladeira',
      categoria: 'Carnes, aves e pescados',
      subcategoria: 'Carnes bovinas',
    };
  }
  if (/(peito\s*de\s*frango|file\s*de\s*frango|sassami|coxa|sobrecoxa|frango|chester|peru\b)/.test(n) && !/(nugget|empanado|lasanha|marmita|salgado)/.test(n)) {
    return {
      ondeGuardamos: isFrozenText ? 'Freezer' : 'Geladeira',
      categoria: 'Carnes, aves e pescados',
      subcategoria: 'Aves',
    };
  }
  if (/(camarao|salmao|tilapia|bacalhau|merluza|pescada|peixe|lula|polvo|marisco|frutos\s*do\s*mar)/.test(n)) {
    return {
      ondeGuardamos: isFrozenText || /camarao|merluza|tilapia/.test(n) ? 'Freezer' : 'Geladeira',
      categoria: 'Carnes, aves e pescados',
      subcategoria: 'Pescados e frutos do mar',
    };
  }
  if (/(lombo\s*suino|bisteca|pernil|costelinha\s*suina|suino|suina|porco)/.test(n)) {
    return {
      ondeGuardamos: isFrozenText ? 'Freezer' : 'Geladeira',
      categoria: 'Carnes, aves e pescados',
      subcategoria: 'Carnes suínas',
    };
  }
  if (/(linguica|calabresa|bacon|salsicha|paio)/.test(n)) {
    return {
      ondeGuardamos: isFrozenText ? 'Freezer' : 'Geladeira',
      categoria: 'Carnes, aves e pescados',
      subcategoria: 'Linguiças e defumados',
    };
  }

  // 6. Congelados e refeições prontas
  if (/(sorvete|acai|picole|magnum|kibon|ben\s*e\s*jerry)/.test(n)) {
    return {
      ondeGuardamos: 'Freezer',
      categoria: 'Congelados e refeições prontas',
      subcategoria: 'Sorvetes e sobremesas',
    };
  }
  if (/(fruta[s]?\s*congelad|morango\s*congelad|framboesa\s*congelad|polpa\s*de\s*fruta|batata\s*palito|batata\s*congelad|legumes\s*congelad|brocolis\s*congelad)/.test(n)) {
    return {
      ondeGuardamos: 'Freezer',
      categoria: 'Congelados e refeições prontas',
      subcategoria: 'Frutas e vegetais congelados',
    };
  }
  if (/(marmita|liv\s*up|livup|lasanha|pizza|prato\s*pronto|escondidinho|nhoque\s*congelad|pao\s*de\s*queijo|pao\s*qjo|guioza|gyoza|coxinha|kibe|bolinha\s*de\s*queijo|salgado)/.test(n)) {
    return {
      ondeGuardamos: 'Freezer',
      categoria: 'Congelados e refeições prontas',
      subcategoria: 'Refeições prontas e salgados',
    };
  }
  if (/(hamburguer|nugget|empanado|steak|tirinha\s*de\s*frango)/.test(n)) {
    return {
      ondeGuardamos: 'Freezer',
      categoria: 'Congelados e refeições prontas',
      subcategoria: 'Empanados e hambúrgueres',
    };
  }

  // 7. Padaria e café da manhã (Cafés e chás | Matinais | Pães)
  if (
    /(cafe|nescafe|pilao|melitta|3\s*coracoes|l\s*or|nespresso|capsula.*cafe|cafe.*capsula|cappuccino|achocolatado|nescau|toddy|cacau\s*em\s*po|refresco\s*(?:em\s*)?po|suco\s*(?:em\s*)?po|bebida\s*(?:em\s*)?po|\btang\b|\bclight\b)/.test(n) ||
    (/\b(?:cha|matte)\b/.test(n) && !isReadyToDrinkBeverage(n))
  ) {
    return {
      ondeGuardamos: 'Despensa/Armário',
      categoria: 'Padaria e café da manhã',
      subcategoria: 'Cafés e chás',
    };
  }
  if (/(granola|aveia|cereal\s*matinal|sucrilhos|muesli|grano\s*square|chia|linhaça|linhaca|geleia|mel\b|pasta\s*de\s*amendoim|nutella|creme\s*de\s*avela|doce\s*de\s*leite|bolo\b|panetone|muffin|rocambole)/.test(n)) {
    return {
      ondeGuardamos: 'Despensa/Armário',
      categoria: 'Padaria e café da manhã',
      subcategoria: 'Matinais',
    };
  }
  if (/(pao\s*de\s*forma|pao\s*frances|pao\s*integral|bisnaguinha|brioche|baguete|croissant|ciabatta|pao\b|wickbold|pullman|plus\s*vita|nutrella|torrada)/.test(n)) {
    const isFreshBakery = /(frances|baguete|ciabatta|croissant|padaria|fresco)/.test(n);
    return {
      ondeGuardamos: isFreshBakery ? 'Bancada/Fruteira' : 'Despensa/Armário',
      categoria: 'Padaria e café da manhã',
      subcategoria: 'Pães',
    };
  }

  // 8. Bebidas prontas (Local físico Despensa/Armário ou Geladeira, NUNCA "Bebidas"!)
  const beverageSub = inferBeverageSubcategory(n);
  if (beverageSub) {
    const isChilledJuice = /(natural\s*one|xando|suco\s*fresco|suco\s*integral\s*refrigerado)/.test(n);
    return {
      ondeGuardamos: isChilledJuice ? 'Geladeira' : 'Despensa/Armário',
      categoria: 'Bebidas',
      subcategoria: beverageSub,
    };
  }

  // 9. Hortifrúti
  if (/(alface|couve|brocolis|rucula|espinafre|agriao|acelga|repolho|chicoria|salada)/.test(n)) {
    return {
      ondeGuardamos: 'Geladeira',
      categoria: 'Hortifrúti',
      subcategoria: 'Verduras e folhas',
    };
  }
  if (/(cheiro\s*verde|salsinha|cebolinha|coentro|manjericao|alecrim|hortela|tomilho)/.test(n)) {
    return {
      ondeGuardamos: 'Geladeira',
      categoria: 'Hortifrúti',
      subcategoria: 'Temperos frescos',
    };
  }
  if (/(morango|uva|mirtilo|framboesa|amora|cereja|kiwi|limao)/.test(n)) {
    return {
      ondeGuardamos: 'Geladeira',
      categoria: 'Hortifrúti',
      subcategoria: 'Frutas',
    };
  }
  if (/(banana|maca|laranja|abacate|mamao|manga|abacaxi|melancia|melao|pera|goiaba|tangerina|mexerica|maracuja|fruta)/.test(n)) {
    return {
      ondeGuardamos: 'Bancada/Fruteira',
      categoria: 'Hortifrúti',
      subcategoria: 'Frutas',
    };
  }
  if (/(cenoura|abobrinha|berinjela|pimentao|pepino|chuchu|beterraba|vagem|quiabo|cogumelo)/.test(n)) {
    return {
      ondeGuardamos: 'Geladeira',
      categoria: 'Hortifrúti',
      subcategoria: 'Legumes e raízes',
    };
  }
  if (/(tomate|cebola|alho|batata|mandioca|inhame|abobora|legume)/.test(n)) {
    return {
      ondeGuardamos: 'Bancada/Fruteira',
      categoria: 'Hortifrúti',
      subcategoria: 'Legumes e raízes',
    };
  }

  // 10. Despensa e mercearia
  if (/(macarrao|spaghetti|espaguete|penne|fusilli|talharim|rigatoni|parafuso|massa\s*seca|barilla|de\s*cecco|paganini)/.test(n)) {
    return {
      ondeGuardamos: 'Despensa/Armário',
      categoria: 'Despensa e mercearia',
      subcategoria: 'Massas',
    };
  }
  if (/(farinha|polvilho|fuba|amido\s*de\s*milho|maizena|tapioca|fermento)/.test(n)) {
    return {
      ondeGuardamos: 'Despensa/Armário',
      categoria: 'Despensa e mercearia',
      subcategoria: 'Farinhas',
    };
  }
  if (/(arroz|feijao|lentilha|grao\s*de\s*bico|ervilha\s*seca|quinoa|milho\s*de\s*pipoca|pipoca)/.test(n)) {
    return {
      ondeGuardamos: 'Despensa/Armário',
      categoria: 'Despensa e mercearia',
      subcategoria: 'Grãos e cereais',
    };
  }
  if (/(azeite|oleo\s*de\s*soja|oleo\s*de\s*canola|oleo\s*de\s*girassol|oleo\s*de\s*milho|oleo\s*de\s*coco|oleo\b)/.test(n)) {
    return {
      ondeGuardamos: 'Despensa/Armário',
      categoria: 'Despensa e mercearia',
      subcategoria: 'Óleos e azeites',
    };
  }
  if (/(sal\b|vinagre|tempero|oregano|pimenta\s*do\s*reino|paprica|curcuma|cominho|caldo\s*de|especiaria|aceto)/.test(n)) {
    return {
      ondeGuardamos: 'Despensa/Armário',
      categoria: 'Despensa e mercearia',
      subcategoria: 'Molhos e temperos',
    };
  }
  if (/(acucar|adocante|xilitol|eritritol|stevia)/.test(n)) {
    return {
      ondeGuardamos: 'Despensa/Armário',
      categoria: 'Despensa e mercearia',
      subcategoria: 'Açúcar e adoçantes',
    };
  }
  if (/(chocolate|bombom|bala|doce|goiabada|pacoca|lacta|garoto|lindt|kit\s*kat|kitkat|toblerone)/.test(n)) {
    return {
      ondeGuardamos: 'Despensa/Armário',
      categoria: 'Despensa e mercearia',
      subcategoria: 'Doces e chocolates',
    };
  }
  if (/(biscoito|bolacha|cookie|wafer|cracker|salgadinho|chips|amendoim|castanha|snack|batata\s*chips)/.test(n)) {
    return {
      ondeGuardamos: 'Despensa/Armário',
      categoria: 'Despensa e mercearia',
      subcategoria: 'Biscoitos e snacks',
    };
  }

  // 11. Pet / Outros
  if (/(racao|petisco|whiskas|pedigree|friskies|pipicat|areia\s*sanit|tapete\s*higienic|\bpet\b)/.test(n)) {
    return {
      ondeGuardamos: 'Área de serviço',
      categoria: 'Outros',
      subcategoria: 'Pet',
    };
  }

  // Fallback pela categoria legada
  if (cat.includes('freezer') || cat.includes('congelad')) {
    return { ondeGuardamos: 'Freezer', categoria: 'Congelados e refeições prontas', subcategoria: 'Refeições prontas e salgados' };
  }
  if (cat.includes('laticin') || cat.includes('frio') || cat.includes('queijo') || cat.includes('iogurte')) {
    return { ondeGuardamos: 'Geladeira', categoria: 'Frios e laticínios', subcategoria: 'Queijos' };
  }
  if (cat.includes('carne') || cat.includes('proteina') || cat.includes('acougue') || cat.includes('pescad')) {
    return { ondeGuardamos: 'Geladeira', categoria: 'Carnes, aves e pescados', subcategoria: 'Carnes bovinas' };
  }
  if (cat.includes('hortifruti') || cat.includes('fruta') || cat.includes('legume') || cat.includes('verdura')) {
    return { ondeGuardamos: 'Bancada/Fruteira', categoria: 'Hortifrúti', subcategoria: 'Frutas' };
  }
  if (cat.includes('bebida')) {
    return {
      ondeGuardamos: 'Despensa/Armário',
      categoria: 'Bebidas',
      subcategoria: inferBeverageSubcategory(n) || 'Outras bebidas',
    };
  }
  if (cat.includes('lavanderia') || cat.includes('roupa')) {
    return { ondeGuardamos: 'Área de serviço', categoria: 'Limpeza e lavanderia', subcategoria: 'Cuidado com roupas' };
  }
  if (cat.includes('limpeza')) {
    return { ondeGuardamos: 'Área de serviço', categoria: 'Limpeza e lavanderia', subcategoria: 'Limpeza geral' };
  }
  if (cat.includes('higiene') || cat.includes('cuidado') || cat.includes('banheiro')) {
    return { ondeGuardamos: 'Banheiro', categoria: 'Higiene e cuidados pessoais', subcategoria: 'Cuidados pessoais' };
  }
  if (cat.includes('padaria') || cat.includes('matina') || cat.includes('cafe')) {
    return { ondeGuardamos: 'Despensa/Armário', categoria: 'Padaria e café da manhã', subcategoria: 'Cafés e chás' };
  }
  if (cat.includes('doce') || cat.includes('sobremesa') || cat.includes('chocolate')) {
    return { ondeGuardamos: 'Despensa/Armário', categoria: 'Despensa e mercearia', subcategoria: 'Doces e chocolates' };
  }
  if (cat.includes('mercearia') || cat.includes('basico') || cat.includes('despensa')) {
    return { ondeGuardamos: 'Despensa/Armário', categoria: 'Despensa e mercearia', subcategoria: 'Grãos e cereais' };
  }
  if (cat.includes('pet')) {
    return { ondeGuardamos: 'Área de serviço', categoria: 'Outros', subcategoria: 'Pet' };
  }

  return { ondeGuardamos: 'Não identificado', categoria: 'Outros', subcategoria: 'Outros' };
}

const LEGACY_BANNED_SUBCATEGORY_KEYS = new Set<string>([
  'bebidas geladas',
  'bebida gelada',
  'aguas e sucos',
  'cervejas e alcoolicos',
  'chas e energeticos',
  'energeticos e isotonicos',
  'nao classificado',
  'area de limpeza',
  'sem categoria',
  'desconhecido',
  'geral',
]);

export function isLegacyBannedSubcategory(subcategoria?: string | null): boolean {
  const norm = normalizeEquivalentProductKey(subcategoria || '');
  return !norm || LEGACY_BANNED_SUBCATEGORY_KEYS.has(norm);
}

/**
 * Resolve um subgenérico (Nível 3) garantindo que pertença à Categoria (Nível 2) oficial
 * ou a um padrão pré-existente legítimo do usuário.
 */
export function resolveValidSubgenerico(
  categoria: CategoriaPrincipalOficial,
  rawSubcategoria?: string | null,
  options?: {
    productText?: string;
    ondeGuardamos?: LocalArmazenamentoOficial;
    allowedUserSubcategoriesByLocal?: Record<string, string[]>;
  }
): string {
  const officialList = SUBGENERICOS_POR_CATEGORIA[categoria] || ['Outros'];
  const rawSub = (rawSubcategoria || '').trim();
  const subNorm = normalizeEquivalentProductKey(rawSub);
  const prodNorm = normalizeEquivalentProductKey(options?.productText || '');

  // 1. Exact official subgenérico match in this category
  if (subNorm) {
    const exact = officialList.find((o) => normalizeEquivalentProductKey(o) === subNorm);
    if (exact) return exact;
  }

  // 2. Existing user-adopted non-legacy subcategory
  if (options?.ondeGuardamos && subNorm && !LEGACY_BANNED_SUBCATEGORY_KEYS.has(subNorm)) {
    const userAllowed = options.allowedUserSubcategoriesByLocal?.[options.ondeGuardamos] || [];
    const matchedUser = userAllowed.find(
      (u) => !isLegacyBannedSubcategory(u) && normalizeEquivalentProductKey(u) === subNorm
    );
    if (matchedUser) return matchedUser;
  }

  // 3. Disambiguate critical splits BEFORE generic alias fallback
  if (categoria === 'Bebidas') {
    const inferredBev = inferBeverageSubcategory([options?.productText, rawSub].filter(Boolean).join(' '));
    if (inferredBev && officialList.includes(inferredBev)) {
      return inferredBev;
    }
  }
  if (categoria === 'Despensa e mercearia' && prodNorm) {
    if (/(tomate\s*pelado|azeitona|milho\s*verde|ervilha|palmito|picles|alcaparra|conserva\s*vegetal)/.test(prodNorm)) {
      return 'Conservas vegetais';
    }
    if (/(atum|sardinha)/.test(prodNorm)) {
      return 'Conservas de pescados';
    }
    if (/(molho|extrato\s*de\s*tomate|passata|ketchup|maionese|mostarda|shoyu|barbecue|tempero|vinagre|sal\b)/.test(prodNorm)) {
      return 'Molhos e temperos';
    }
  }
  if (categoria === 'Frios e laticínios' && prodNorm) {
    if (/(cream\s*cheese|requeijao|creme\s*de\s*ricota|catupiry)/.test(prodNorm)) {
      return 'Queijos cremosos';
    }
    if (/(creme\s*de\s*leite|leite\s*condensado|chantilly)/.test(prodNorm)) {
      return 'Laticínios culinários';
    }
    if (/(manteiga|margarina)/.test(prodNorm)) {
      return 'Manteigas e margarinas';
    }
    if (/(iogurte|leite\s*fermentado|yakult|activia|yorgus|danoninho|bebida\s*lactea)/.test(prodNorm)) {
      return 'Iogurtes';
    }
    if (/(homus|hummus|babaganuche|pate|antepasto|presunto|mortadela|salame|peito\s*de\s*peru|blanquet)/.test(prodNorm)) {
      return 'Frios, embutidos e patês';
    }
    if (/\bleite\b/.test(prodNorm)) {
      return 'Leites';
    }
  }

  // 3b. Unified subcategory canonicalizer (eliminates overlapping subcategories)
  const unifiedHit = normalizeUnifiedSubcategoryName(rawSub);
  if (unifiedHit && unifiedHit.categoria === categoria && officialList.includes(unifiedHit.subcategoria)) {
    return unifiedHit.subcategoria;
  }

  // 4. Legacy alias map per Categoria
  const aliasByCat: Record<CategoriaPrincipalOficial, Record<string, string>> = {
    Hortifrúti: {
      'frutas frescas': 'Frutas',
      'frutas verduras e legumes': 'Frutas',
      'legumes': 'Legumes e raízes',
      'raizes': 'Legumes e raízes',
      'verduras': 'Verduras e folhas',
      'folhas': 'Verduras e folhas',
      'temperos': 'Temperos frescos',
    },
    'Carnes, aves e pescados': {
      'carnes e ovos': 'Carnes bovinas',
      'carnes e congelados': 'Carnes bovinas',
      'carnes e aves': 'Carnes bovinas',
      'carnes': 'Carnes bovinas',
      'frango': 'Aves',
      'peixes': 'Pescados e frutos do mar',
      'frutos do mar': 'Pescados e frutos do mar',
      'suinos': 'Carnes suínas',
    },
    'Frios e laticínios': {
      'laticinios': 'Leites',
      'leite': 'Leites',
      'iogurte': 'Iogurtes',
      'queijo': 'Queijos',
      'queijos e cremosos': 'Queijos cremosos',
      'queijos e frios': 'Queijos',
      'frios': 'Frios, embutidos e patês',
      'frios e embutidos': 'Frios, embutidos e patês',
      'pates': 'Frios, embutidos e patês',
      'embutidos': 'Frios, embutidos e patês',
      'manteigas': 'Manteigas e margarinas',
      'culinaria e enlatados': 'Laticínios culinários',
      'molhos e conservas': 'Laticínios culinários',
    },
    'Padaria e café da manhã': {
      'paes frescos': 'Pães',
      'padaria': 'Pães',
      'padaria e massas frescas': 'Pães',
      'cafe e matinais': 'Cafés e chás',
      'cafes': 'Cafés e chás',
      'cafe': 'Cafés e chás',
      'chas e achocolatados': 'Cafés e chás',
      'chas': 'Cafés e chás',
      'paes e biscoitos': 'Matinais',
      'bolos e biscoitos matinais': 'Matinais',
      'cereais e granola': 'Matinais',
      'geleias e pastas': 'Matinais',
      'matinais': 'Matinais',
      'granola': 'Matinais',
      'geleias': 'Matinais',
    },
    'Despensa e mercearia': {
      'graos': 'Grãos e cereais',
      'graos e basicos': 'Grãos e cereais',
      'graos e massas': 'Grãos e cereais',
      'massas e molhos': 'Massas',
      'molhos': 'Molhos e temperos',
      'molhos e temperos': 'Molhos e temperos',
      'molhos e conservas': 'Molhos e temperos',
      'oleos e temperos': 'Óleos e azeites',
      'temperos e condimentos': 'Molhos e temperos',
      'temperos': 'Molhos e temperos',
      'condimentos': 'Molhos e temperos',
      'enlatados': 'Conservas vegetais',
      'culinaria e enlatados': 'Conservas vegetais',
      'conservas': 'Conservas vegetais',
      'paes e biscoitos': 'Biscoitos e snacks',
      'snacks': 'Biscoitos e snacks',
      'doces e sobremesas': 'Doces e chocolates',
      'chocolates': 'Doces e chocolates',
      'acucar': 'Açúcar e adoçantes',
    },
    'Congelados e refeições prontas': {
      'carnes e congelados': 'Refeições prontas e salgados',
      'salgados e pratos prontos': 'Refeições prontas e salgados',
      'salgados congelados': 'Refeições prontas e salgados',
      'refeicoes prontas': 'Refeições prontas e salgados',
      'pratos prontos': 'Refeições prontas e salgados',
      'sobremesas e sorvetes': 'Sorvetes e sobremesas',
      'sorvetes': 'Sorvetes e sobremesas',
      'frutas e polpas congeladas': 'Frutas e vegetais congelados',
    },
    Bebidas: {
      'aguas': 'Água',
      'agua mineral': 'Água',
      'refrigerante': 'Refrigerantes',
      'suco': 'Sucos',
      'cha pronto': 'Chás prontos',
      'chas': 'Chás prontos',
      'isotonico': 'Isotônicos',
      'energetico': 'Energéticos',
      'cerveja': 'Cervejas',
      'vinho': 'Vinhos',
      'destilado': 'Destilados',
    },
    'Limpeza e lavanderia': {
      'limpador multiuso': 'Limpeza geral',
      'sabao para roupas': 'Cuidado com roupas',
      'amaciante': 'Cuidado com roupas',
      'lavanderia': 'Cuidado com roupas',
      'limpeza': 'Limpeza geral',
      'desinfecao': 'Desinfecção e lavagem',
      'cozinha': 'Cozinha e louça',
      'descartaveis': 'Descartáveis e utilidades',
    },
    'Higiene e cuidados pessoais': {
      'higiene pessoal': 'Cuidados pessoais',
      'papel higienico': 'Papéis sanitários',
      'bucal': 'Higiene bucal',
      'banho': 'Banho e corpo',
      'cabelo': 'Cabelos',
    },
    Outros: {
      'alimentacao pet': 'Pet',
      'higiene pet': 'Pet',
      'utilidades': 'Utilidades domésticas',
      'diversos': 'Outros',
    },
  };

  if (subNorm && aliasByCat[categoria]?.[subNorm]) {
    return aliasByCat[categoria][subNorm];
  }

  // 5. Try inferring from product text when same category
  if (options?.productText) {
    const inferred = mapLegacyCategoryToHierarchy(rawSub, options.productText);
    if (inferred.categoria === categoria && officialList.includes(inferred.subcategoria)) {
      return inferred.subcategoria;
    }
  }

  return DEFAULT_SUBGENERICO_BY_CATEGORIA[categoria] || officialList[0] || 'Outros';
}

/**
 * Compatibilidade retroativa para chamadas que resolvem subcategoria a partir de um local.
 */
export function resolveValidSubcategory(
  ondeGuardamos: StorageLocationDisplay,
  rawSubcategoria?: string | null,
  options?: {
    productText?: string;
    categoria?: CategoriaPrincipalOficial;
    allowedUserSubcategoriesByLocal?: Record<string, string[]>;
  }
): string {
  const loc = normalizeStorageLocationForDisplay(ondeGuardamos, options?.productText);
  const categoria =
    options?.categoria ||
    inferCategoriaFromSubgenerico(rawSubcategoria, options?.productText);
  return resolveValidSubgenerico(categoria, rawSubcategoria, {
    productText: options?.productText,
    ondeGuardamos: loc,
    allowedUserSubcategoriesByLocal: options?.allowedUserSubcategoriesByLocal,
  });
}

const SHELF_STABLE_DAIRY_OR_CHOC_EXCLUSION_RX =
  /\b(?:leite\s*(?:em\s*)?po|leite\s*condensado|leite\s*cond\.?|leite\s*(?:de\s*)?coco|creme\s*de\s*leite|cr\.?\s*leite|chocolate|bombom|biscoito|bolacha|cookie|achocolatado|nescau|toddy|doce\s*de\s*leite|pao\s*de\s*leite|sabonete|hidratante|shampoo)\b/;

/**
 * Constringe qualquer classificação candidata à hierarquia oficial de 5 níveis:
 * - Local (Nível 1): estritamente um dos 8 locais físicos (NUNCA "Bebidas", "Lavanderia" ou "Limpeza da casa")
 * - Categoria (Nível 2): estritamente uma das 9 categorias funcionais do MVP (+ "Outros")
 * - Subgenérico (Nível 3): estritamente coerente com a Categoria (e separado: Isotônicos != Energéticos, Conservas vegetais != Molhos, etc.)
 */
export function constrainToOfficialTaxonomy(params: {
  ondeGuardamos?: string | null;
  subcategoria?: string | null;
  categoria?: string | null;
  produtoGenerico?: string | null;
  descricaoOriginal?: string | null;
  manualOverride?: boolean;
  allowedUserSubcategoriesByLocal?: Record<string, string[]>;
}): {
  ondeGuardamos: StorageLocationDisplay;
  categoria: CategoriaPrincipalOficial;
  subcategoria: string;
  subgenerico: string;
} {
  const rawOnde = (params.ondeGuardamos || '').trim();
  const rawCat = (params.categoria || '').trim();
  const rawSub = (params.subcategoria || '').trim();
  const combinedText = [params.produtoGenerico, params.descricaoOriginal]
    .filter(Boolean)
    .join(' ');
  const combinedNorm = normalizeEquivalentProductKey(combinedText);
  const manualOverride = Boolean(params.manualOverride);

  // Infer baseline 5-level mapping from text/legacy metadata
  const inferred = mapLegacyCategoryToHierarchy(rawCat || rawSub, combinedText);

  // Level 1: Physical storage location (NEVER forbidden category labels!)
  const hasExplicitPhysicalOnde = isOfficialStorageLocation(rawOnde);
  let ondeGuardamos: StorageLocationDisplay;
  if (hasExplicitPhysicalOnde && rawOnde !== 'Não identificado') {
    ondeGuardamos = rawOnde;
  } else if (rawOnde) {
    const normalizedOnde = normalizeStorageLocationForDisplay(rawOnde, combinedText);
    ondeGuardamos =
      normalizedOnde === 'Não identificado' && inferred.ondeGuardamos !== 'Não identificado'
        ? inferred.ondeGuardamos
        : normalizedOnde;
  } else {
    ondeGuardamos = inferred.ondeGuardamos;
  }

  // Level 2: Functional Category
  let categoria: CategoriaPrincipalOficial;
  if (rawCat && (CATEGORIAS_OFICIAIS as readonly string[]).includes(rawCat)) {
    categoria = rawCat as CategoriaPrincipalOficial;
  } else if (manualOverride && (rawCat || rawSub)) {
    categoria = normalizeCategoriaOficial(rawCat, rawSub, combinedText);
  } else if (inferred.categoria !== 'Outros') {
    categoria = inferred.categoria;
  } else {
    categoria = normalizeCategoriaOficial(rawCat, rawSub, combinedText);
  }

  // Level 3: Subgenérico
  let candidateSub = rawSub || (!rawCat || (CATEGORIAS_OFICIAIS as readonly string[]).includes(rawCat) ? '' : rawCat);

  // Enforce non-manual domain consistency rules (e.g. Creme de leite UHT -> Despensa/Armário + Frios e laticínios + Laticínios culinários;
  // Tomate pelado -> Conservas vegetais; Carne moída congelada -> Freezer + Carnes, aves e pescados + Carnes bovinas;
  // Isotônico vs Energético; Limpeza -> Área de serviço + Limpeza e lavanderia)
  if (!manualOverride && combinedNorm) {
    const readyDrinkSub = inferBeverageSubcategory(combinedText);
    if (readyDrinkSub) {
      categoria = 'Bebidas';
      candidateSub = readyDrinkSub;
      if (ondeGuardamos !== 'Geladeira' && ondeGuardamos !== 'Despensa/Armário') {
        ondeGuardamos = inferred.ondeGuardamos;
      }
    } else if (/(creme\s*de\s*leite|cr\.?\s*leite)/.test(combinedNorm)) {
      categoria = 'Frios e laticínios';
      candidateSub = 'Laticínios culinários';
      if (!hasExplicitPhysicalOnde) {
        ondeGuardamos = /\b(fresco|pasteurizado|refrigerado)\b/.test(combinedNorm)
          ? 'Geladeira'
          : 'Despensa/Armário';
      }
    } else if (/(cream\s*cheese|cr\.?\s*cheese|requeijao|creme\s*de\s*ricota)/.test(combinedNorm)) {
      categoria = 'Frios e laticínios';
      candidateSub = 'Queijos cremosos';
      ondeGuardamos = 'Geladeira';
    } else if (/(tomate\s*pelado|tom\.?\s*pelado)/.test(combinedNorm)) {
      categoria = 'Despensa e mercearia';
      candidateSub = 'Conservas vegetais';
      ondeGuardamos = 'Despensa/Armário';
    } else if (/(molho\s*(?:de\s*)?tomate|extrato\s*(?:de\s*)?tomate|passata|molho\b)/.test(combinedNorm)) {
      categoria = 'Despensa e mercearia';
      candidateSub = 'Molhos e temperos';
      ondeGuardamos = 'Despensa/Armário';
    } else if (/(homus|hummus|babaganuche|pate|antepasto)/.test(combinedNorm)) {
      categoria = 'Frios e laticínios';
      candidateSub = 'Frios, embutidos e patês';
      ondeGuardamos = 'Geladeira';
    } else if (/\brucula\b/.test(combinedNorm)) {
      categoria = 'Hortifrúti';
      candidateSub = 'Verduras e folhas';
      ondeGuardamos = 'Geladeira';
    } else if (/(carne\s*moida|patinho|alcatra|picanha|contrafile|file\s*mignon)/.test(combinedNorm)) {
      categoria = 'Carnes, aves e pescados';
      candidateSub = 'Carnes bovinas';
      if (/\b(congelad[oa]s?|cong\.?)\b/.test(combinedNorm)) {
        ondeGuardamos = 'Freezer';
      } else if (ondeGuardamos !== 'Freezer') {
        ondeGuardamos = 'Geladeira';
      }
    } else if (
      /\bleite\b/.test(combinedNorm) &&
      !SHELF_STABLE_DAIRY_OR_CHOC_EXCLUSION_RX.test(combinedNorm) &&
      !/(iogurte|leite\s*fermentado|yakult)/.test(combinedNorm)
    ) {
      categoria = 'Frios e laticínios';
      candidateSub = 'Leites';
      if (!hasExplicitPhysicalOnde) {
        ondeGuardamos = /\b(tipo\s*a|fresco|pasteurizado|saquinho|xando|fazenda|atilatte)\b/.test(combinedNorm)
          ? 'Geladeira'
          : 'Despensa/Armário';
      }
    } else if (inferred.categoria === 'Limpeza e lavanderia') {
      categoria = 'Limpeza e lavanderia';
      candidateSub = inferred.subcategoria;
      ondeGuardamos = 'Área de serviço';
    }
  }

  // Always guarantee Local is one of the 8 pure storage locations (never Bebidas/Lavanderia/Limpeza da casa)
  ondeGuardamos = normalizeStorageLocationForDisplay(ondeGuardamos, combinedText);
  if (ondeGuardamos === 'Não identificado' && categoria !== 'Outros') {
    ondeGuardamos = DEFAULT_LOCAL_BY_CATEGORIA[categoria];
  }

  const validSub = resolveValidSubgenerico(categoria, candidateSub, {
    productText: combinedText,
    ondeGuardamos,
    allowedUserSubcategoriesByLocal: params.allowedUserSubcategoriesByLocal,
  });

  return {
    ondeGuardamos,
    categoria,
    subcategoria: validSub,
    subgenerico: validSub,
  };
}

export function getConfidenceBadgeLabel(conf?: ClassificationConfidence): string | null {
  if (conf === 'nao_classificado') return 'Não classificado';
  if (conf === 'baixa') return 'Baixa confiança';
  return null;
}

/**
 * Formata o caminho hierárquico completo (suporta 3 argumentos legados ou 4 argumentos da hierarquia de 5 níveis):
 * Local → Categoria → Subgenérico → Genérico
 */
export function formatHierarchyPath(
  ondeGuardamos?: string | null,
  categoriaOrSub?: string | null,
  subOrGeneric?: string | null,
  produtoGenerico?: string | null
): string {
  const parts =
    produtoGenerico !== undefined
      ? [ondeGuardamos, categoriaOrSub, subOrGeneric, produtoGenerico]
      : [ondeGuardamos, categoriaOrSub, subOrGeneric];

  const deduped: string[] = [];
  for (const raw of parts) {
    const clean = (raw || '').trim();
    if (!clean || clean === 'Não classificado') continue;
    if (deduped.length === 0 || deduped[deduped.length - 1] !== clean) {
      deduped.push(clean);
    }
  }
  return deduped.join(' → ');
}

```

---

## Arquivo: `src/services/productTaxonomyEngine.ts`

```typescript
import {
  CategoriaPrincipalOficial,
  ClassificationConfidence,
  LocalArmazenamentoOficial,
} from '../types';
import { normalizeItemName, sanitizeNfceDescription } from './nfceParser';

/**
 * MOTOR DETERMINÍSTICO DE TAXONOMIA E CLASSIFICAÇÃO DE PRODUTOS — RECOMPRA
 *
 * Arquitetura pura, universal (sem regras de loja ou usuário específico) e isomórfica
 * (executável tanto no cliente quanto no servidor Express `/api/mercados/equivalentes`):
 *
 * 1. Hierarquia determinística 1:1 via `CANONICAL_TAXONOMY_MASTER_TABLE`:
 *    cada `item_key` canônico possui EXATAMENTE UMA `subcategoria_efetiva`,
 *    UMA `categoria_macro` e UM `onde_guardamos_efetivo`.
 * 2. Precedência estrita de 4 níveis:
 *    (a) `override_manual` (override manual / curadoria do catálogo)
 *    (b) `catalogo_gpc_gtin` (GPC / categoria oficial do GTIN compatível)
 *    (c) `nucleo_semantico` (nucleação semântica pelo substantivo-núcleo + dicionário universal de abreviações NFC-e)
 *    (d) `fila_curadoria` (fallback explícito para revisão quando confiança for baixa)
 * 3. Unificação de subcategorias sobrepostas:
 *    - "Cafés" / "Café e matinais" / "Chás e achocolatados" -> "Cafés e chás" | "Matinais"
 *    - "Molhos" / "Temperos e condimentos" / "Molhos e temperos" -> "Molhos e temperos"
 *    - "Frios e embutidos" / "Patês" -> "Frios, embutidos e patês"
 *    - "Refeições prontas" / "Salgados congelados" -> "Refeições prontas e salgados"
 *    - "Pães" estritamente separado de "Biscoitos e snacks"
 * 4. Validação estrita de equivalentes por `subcategoria_efetiva` + dimensão de medida compatível.
 */

export type MeasurementDimension = 'mass' | 'volume' | 'unit';

export type TaxonomyResolutionSource =
  | 'override_manual'
  | 'catalogo_gpc_gtin'
  | 'nucleo_semantico'
  | 'fila_curadoria';

export type ProteinGroup = 'bovino' | 'suino' | 'ave' | 'pescado' | 'embutido';

export interface CanonicalTaxonomyMasterEntry {
  /** Chave canônica única (1:1 com subcategoria_efetiva, categoria_macro e onde_guardamos_efetivo) */
  item_key: string;
  canonical_id: string;
  produto_generico: string;
  subcategoria_efetiva: string;
  categoria_macro: CategoriaPrincipalOficial;
  onde_guardamos_efetivo: LocalArmazenamentoOficial;
  measurement_dimension: MeasurementDimension;
  protein_group?: ProteinGroup | null;
  /** Aliases exatos normalizados que convergem para este `item_key` */
  aliases: string[];
  /** Substantivos-núcleo e frases que disparam esta entrada quando presentes na zona-núcleo */
  head_patterns: RegExp[];
  /** Padrões opcionais que exigem match na descrição completa (ex: núcleo + modificador específico como "molho" + "mostarda" + "mel") */
  compound_patterns?: RegExp[];
  /** Exclusões para evitar falsos positivos (ex: "molho de tomate" nunca casa com "tomate" in natura) */
  exclude_patterns?: RegExp[];
  /** Prioridade relativa no matching por núcleo (maior = avaliado primeiro) */
  priority?: number;
}

export interface RawTaxonomyItemInput {
  descricaoOriginal?: string | null;
  descricaoNormalizada?: string | null;
  nomeComercial?: string | null;
  produtoGenerico?: string | null;
  productTypeKey?: string | null;
  productTypeLabel?: string | null;
  ondeGuardamos?: string | null;
  categoria?: string | null;
  subcategoria?: string | null;
  unidade?: string | null;
  ean?: string | null;
  manualOverride?: boolean;
}

export interface CatalogTaxonomyMatchInput {
  ean?: string | null;
  gtin?: string | null;
  manualOverride?: boolean;
  produtoGenerico?: string | null;
  productTypeKey?: string | null;
  productTypeLabel?: string | null;
  ondeGuardamos?: string | null;
  categoria?: string | null;
  subcategoria?: string | null;
  cosmosDescription?: string | null;
  gpcDescription?: string | null;
  gpc?: string | null;
  ncmCode?: string | null;
  ncm?: string | null;
  ncmDescription?: string | null;
}

export interface ResolvedProductTaxonomy {
  item_key: string;
  canonical_id: string;
  produto_generico: string;
  product_type_key: string;
  product_type_label: string;
  subcategoria_efetiva: string;
  categoria_macro: CategoriaPrincipalOficial;
  onde_guardamos_efetivo: LocalArmazenamentoOficial;
  measurement_dimension: MeasurementDimension;
  protein_group: ProteinGroup | null;
  fonte: TaxonomyResolutionSource;
  confianca: ClassificationConfidence;
  requer_revisao: boolean;
  motivo_revisao: string | null;
  sugestao_curadoria: string | null;
  descricao_expandida: string;
  nucleo_semantico: string;
  is_canonical_master: boolean;
}

/**
 * Dicionário universal de abreviações de NFC-e brasileiras (sem regras de loja ou usuário).
 */
export const UNIVERSAL_NFCE_ABBREVIATIONS: Readonly<Record<string, string>> = {
  // Laticínios & Queijos
  QJO: 'QUEIJO',
  QJ: 'QUEIJO',
  MUSS: 'MUCARELA',
  MUC: 'MUCARELA',
  MUSSAR: 'MUCARELA',
  MUCAR: 'MUCARELA',
  MOZZ: 'MUCARELA',
  PARM: 'PARMESAO',
  PARMES: 'PARMESAO',
  RAL: 'RALADO',
  RALAD: 'RALADO',
  FAT: 'FATIADO',
  FATIAD: 'FATIADO',
  CR: 'CREME',
  CREM: 'CREME',
  REQ: 'REQUEIJAO',
  REQUEIJ: 'REQUEIJAO',
  IOG: 'IOGURTE',
  IOGURT: 'IOGURTE',
  MANT: 'MANTEIGA',
  MANTEIG: 'MANTEIGA',
  MANTG: 'MANTEIGA',
  MARG: 'MARGARINA',
  LTE: 'LEITE',
  COND: 'CONDENSADO',
  DESN: 'DESNATADO',
  DESNAT: 'DESNATADO',
  SDESN: 'SEMIDESNATADO',
  SEMIDESN: 'SEMIDESNATADO',
  INT: 'INTEGRAL',
  INTEG: 'INTEGRAL',
  NAT: 'NATURAL',
  TRAD: 'TRADICIONAL',
  TRADIC: 'TRADICIONAL',
  ORIG: 'ORIGINAL',
  // Frios, Carnes & Congelados
  PRES: 'PRESUNTO',
  PRESUNT: 'PRESUNTO',
  MORT: 'MORTADELA',
  PEIT: 'PEITO',
  FRG: 'FRANGO',
  FRANG: 'FRANGO',
  CARN: 'CARNE',
  BOV: 'BOVINO',
  SUI: 'SUINO',
  SUIN: 'SUINO',
  LING: 'LINGUICA',
  CALABR: 'CALABRESA',
  SALS: 'SALSICHA',
  HAMB: 'HAMBURGUER',
  HAMBURG: 'HAMBURGUER',
  FIL: 'FILE',
  CONG: 'CONGELADO',
  RESF: 'RESFRIADO',
  // Padaria, Biscoitos & Doces
  BISC: 'BISCOITO',
  BOL: 'BOLACHA',
  TORR: 'TORRADA',
  CHOC: 'CHOCOLATE',
  ACHOC: 'ACHOCOLATADO',
  // Bebidas
  REFRIG: 'REFRIGERANTE',
  REFR: 'REFRIGERANTE',
  REF: 'REFRIGERANTE',
  CERV: 'CERVEJA',
  SUC: 'SUCO',
  AG: 'AGUA',
  ENERG: 'ENERGETICO',
  ISOT: 'ISOTONICO',
  // Mercearia, Molhos & Temperos
  MOLH: 'MOLHO',
  MOL: 'MOLHO',
  MOST: 'MOSTARDA',
  MAION: 'MAIONESE',
  TOM: 'TOMATE',
  PEL: 'PELADO',
  EXTR: 'EXTRATO',
  MAC: 'MACARRAO',
  MACAR: 'MACARRAO',
  ESPAG: 'ESPAGUETE',
  ARZ: 'ARROZ',
  ARR: 'ARROZ',
  FEIJ: 'FEIJAO',
  FAR: 'FARINHA',
  ACUC: 'ACUCAR',
  CAF: 'CAFE',
  CAPS: 'CAPSULA',
  AZT: 'AZEITE',
  AZEIT: 'AZEITE',
  OL: 'OLEO',
  VINAG: 'VINAGRE',
  TEMP: 'TEMPERO',
  // Limpeza & Higiene
  LIMP: 'LIMPADOR',
  MULT: 'MULTIUSO',
  DET: 'DETERGENTE',
  DETERG: 'DETERGENTE',
  SAB: 'SABAO',
  AMAC: 'AMACIANTE',
  DESINF: 'DESINFETANTE',
  ALVEJ: 'ALVEJANTE',
  SANIT: 'SANITARIA',
  PAP: 'PAPEL',
  HIG: 'HIGIENICO',
  TOALH: 'TOALHA',
  SHAMP: 'SHAMPOO',
  CONDIC: 'CONDICIONADOR',
  SABON: 'SABONETE',
  DESOD: 'DESODORANTE',
  ABSORV: 'ABSORVENTE',
  DENT: 'DENTAL',
  ESC: 'ESCOVA',
  ENXAG: 'ENXAGUANTE',
  BUC: 'BUCAL',
  ESPONJ: 'ESPONJA',
  LIQ: 'LIQUIDO',
  LQ: 'LIQUIDO',
  RAC: 'RACAO',
  // Hortifrúti & Modificadores
  ORG: 'ORGANICO',
  HIDROP: 'HIDROPONICA',
  BAN: 'BANANA',
  MORANG: 'MORANGO',
  BAUN: 'BAUNILHA',
  PARB: 'PARBOILIZADO',
  SOLUV: 'SOLUVEL',
  DESCAF: 'DESCAFEINADO',
  ALE: 'ALEMAO',
};

/**
 * Mapa oficial de unificação de subcategorias redundantes/legadas -> Subcategoria Efetiva Única.
 */
export const UNIFIED_SUBCATEGORY_ALIAS_MAP: Readonly<Record<string, { subcategoria: string; categoria: CategoriaPrincipalOficial }>> = {
  // Padaria e café da manhã (unifica Cafés / Café e matinais / Chás e achocolatados / Cereais / Geleias / Bolos)
  cafes: { subcategoria: 'Cafés e chás', categoria: 'Padaria e café da manhã' },
  cafe: { subcategoria: 'Cafés e chás', categoria: 'Padaria e café da manhã' },
  'cafes e chas': { subcategoria: 'Cafés e chás', categoria: 'Padaria e café da manhã' },
  'cafe e matinais': { subcategoria: 'Cafés e chás', categoria: 'Padaria e café da manhã' },
  'chas e achocolatados': { subcategoria: 'Cafés e chás', categoria: 'Padaria e café da manhã' },
  matinais: { subcategoria: 'Matinais', categoria: 'Padaria e café da manhã' },
  'cereais e granola': { subcategoria: 'Matinais', categoria: 'Padaria e café da manhã' },
  'geleias e pastas': { subcategoria: 'Matinais', categoria: 'Padaria e café da manhã' },
  'bolos e biscoitos matinais': { subcategoria: 'Matinais', categoria: 'Padaria e café da manhã' },
  paes: { subcategoria: 'Pães', categoria: 'Padaria e café da manhã' },
  'paes frescos': { subcategoria: 'Pães', categoria: 'Padaria e café da manhã' },
  padaria: { subcategoria: 'Pães', categoria: 'Padaria e café da manhã' },
  'padaria e massas frescas': { subcategoria: 'Pães', categoria: 'Padaria e café da manhã' },

  // Despensa e mercearia (unifica Molhos + Temperos e condimentos -> Molhos e temperos)
  molhos: { subcategoria: 'Molhos e temperos', categoria: 'Despensa e mercearia' },
  'molhos e temperos': { subcategoria: 'Molhos e temperos', categoria: 'Despensa e mercearia' },
  'temperos e condimentos': { subcategoria: 'Molhos e temperos', categoria: 'Despensa e mercearia' },
  temperos: { subcategoria: 'Molhos e temperos', categoria: 'Despensa e mercearia' },
  condimentos: { subcategoria: 'Molhos e temperos', categoria: 'Despensa e mercearia' },
  'molhos e conservas': { subcategoria: 'Molhos e temperos', categoria: 'Despensa e mercearia' },
  'conservas vegetais': { subcategoria: 'Conservas vegetais', categoria: 'Despensa e mercearia' },
  'conservas de pescados': { subcategoria: 'Conservas de pescados', categoria: 'Despensa e mercearia' },
  massas: { subcategoria: 'Massas', categoria: 'Despensa e mercearia' },
  'graos e cereais': { subcategoria: 'Grãos e cereais', categoria: 'Despensa e mercearia' },
  graos: { subcategoria: 'Grãos e cereais', categoria: 'Despensa e mercearia' },
  farinhas: { subcategoria: 'Farinhas', categoria: 'Despensa e mercearia' },
  'oleos e azeites': { subcategoria: 'Óleos e azeites', categoria: 'Despensa e mercearia' },
  'azeites e oleos': { subcategoria: 'Óleos e azeites', categoria: 'Despensa e mercearia' },
  'doces e chocolates': { subcategoria: 'Doces e chocolates', categoria: 'Despensa e mercearia' },
  'biscoitos e snacks': { subcategoria: 'Biscoitos e snacks', categoria: 'Despensa e mercearia' },
  'paes e biscoitos': { subcategoria: 'Biscoitos e snacks', categoria: 'Despensa e mercearia' },
  'acucar e adocantes': { subcategoria: 'Açúcar e adoçantes', categoria: 'Despensa e mercearia' },

  // Frios e laticínios (unifica Frios e embutidos + Patês -> Frios, embutidos e patês)
  'frios e embutidos': { subcategoria: 'Frios, embutidos e patês', categoria: 'Frios e laticínios' },
  'frios embutidos e pates': { subcategoria: 'Frios, embutidos e patês', categoria: 'Frios e laticínios' },
  'frios e embutidos pates': { subcategoria: 'Frios, embutidos e patês', categoria: 'Frios e laticínios' },
  pates: { subcategoria: 'Frios, embutidos e patês', categoria: 'Frios e laticínios' },
  'pates e antepastos': { subcategoria: 'Frios, embutidos e patês', categoria: 'Frios e laticínios' },
  leites: { subcategoria: 'Leites', categoria: 'Frios e laticínios' },
  iogurtes: { subcategoria: 'Iogurtes', categoria: 'Frios e laticínios' },
  queijos: { subcategoria: 'Queijos', categoria: 'Frios e laticínios' },
  'queijos cremosos': { subcategoria: 'Queijos cremosos', categoria: 'Frios e laticínios' },
  'laticinios culinarios': { subcategoria: 'Laticínios culinários', categoria: 'Frios e laticínios' },
  'manteigas e margarinas': { subcategoria: 'Manteigas e margarinas', categoria: 'Frios e laticínios' },
  ovos: { subcategoria: 'Ovos', categoria: 'Frios e laticínios' },

  // Congelados e refeições prontas (unifica Refeições prontas + Salgados congelados -> Refeições prontas e salgados)
  'refeicoes prontas': { subcategoria: 'Refeições prontas e salgados', categoria: 'Congelados e refeições prontas' },
  'salgados congelados': { subcategoria: 'Refeições prontas e salgados', categoria: 'Congelados e refeições prontas' },
  'refeicoes prontas e salgados': { subcategoria: 'Refeições prontas e salgados', categoria: 'Congelados e refeições prontas' },
  'salgados e pratos prontos': { subcategoria: 'Refeições prontas e salgados', categoria: 'Congelados e refeições prontas' },
  'empanados e hamburgueres': { subcategoria: 'Empanados e hambúrgueres', categoria: 'Congelados e refeições prontas' },
  'frutas e vegetais congelados': { subcategoria: 'Frutas e vegetais congelados', categoria: 'Congelados e refeições prontas' },
  'sorvetes e sobremesas': { subcategoria: 'Sorvetes e sobremesas', categoria: 'Congelados e refeições prontas' },

  // Hortifrúti
  frutas: { subcategoria: 'Frutas', categoria: 'Hortifrúti' },
  'legumes e raizes': { subcategoria: 'Legumes e raízes', categoria: 'Hortifrúti' },
  'verduras e folhas': { subcategoria: 'Verduras e folhas', categoria: 'Hortifrúti' },
  'temperos frescos': { subcategoria: 'Temperos frescos', categoria: 'Hortifrúti' },

  // Carnes, aves e pescados
  'carnes bovinas': { subcategoria: 'Carnes bovinas', categoria: 'Carnes, aves e pescados' },
  aves: { subcategoria: 'Aves', categoria: 'Carnes, aves e pescados' },
  'carnes suinas': { subcategoria: 'Carnes suínas', categoria: 'Carnes, aves e pescados' },
  'pescados e frutos do mar': { subcategoria: 'Pescados e frutos do mar', categoria: 'Carnes, aves e pescados' },
  'linguicas e defumados': { subcategoria: 'Linguiças e defumados', categoria: 'Carnes, aves e pescados' },

  // Bebidas
  agua: { subcategoria: 'Água', categoria: 'Bebidas' },
  refrigerantes: { subcategoria: 'Refrigerantes', categoria: 'Bebidas' },
  'refrigerantes e aguas': { subcategoria: 'Refrigerantes', categoria: 'Bebidas' },
  'chas prontos': { subcategoria: 'Chás prontos', categoria: 'Bebidas' },
  sucos: { subcategoria: 'Sucos', categoria: 'Bebidas' },
  isotonicos: { subcategoria: 'Isotônicos', categoria: 'Bebidas' },
  energeticos: { subcategoria: 'Energéticos', categoria: 'Bebidas' },
  cervejas: { subcategoria: 'Cervejas', categoria: 'Bebidas' },
  vinhos: { subcategoria: 'Vinhos', categoria: 'Bebidas' },
  destilados: { subcategoria: 'Destilados', categoria: 'Bebidas' },
  'outras bebidas': { subcategoria: 'Outras bebidas', categoria: 'Bebidas' },

  // Limpeza e lavanderia
  'cuidado com roupas': { subcategoria: 'Cuidado com roupas', categoria: 'Limpeza e lavanderia' },
  'limpeza geral': { subcategoria: 'Limpeza geral', categoria: 'Limpeza e lavanderia' },
  'cozinha e louca': { subcategoria: 'Cozinha e louça', categoria: 'Limpeza e lavanderia' },
  'desinfeccao e lavagem': { subcategoria: 'Desinfecção e lavagem', categoria: 'Limpeza e lavanderia' },
  'descartaveis e utilidades': { subcategoria: 'Descartáveis e utilidades', categoria: 'Limpeza e lavanderia' },

  // Higiene e cuidados pessoais
  'higiene bucal': { subcategoria: 'Higiene bucal', categoria: 'Higiene e cuidados pessoais' },
  cabelos: { subcategoria: 'Cabelos', categoria: 'Higiene e cuidados pessoais' },
  'banho e corpo': { subcategoria: 'Banho e corpo', categoria: 'Higiene e cuidados pessoais' },
  desodorantes: { subcategoria: 'Desodorantes', categoria: 'Higiene e cuidados pessoais' },
  'papeis sanitarios': { subcategoria: 'Papéis sanitários', categoria: 'Higiene e cuidados pessoais' },
  'cuidados pessoais': { subcategoria: 'Cuidados pessoais', categoria: 'Higiene e cuidados pessoais' },

  // Outros
  pet: { subcategoria: 'Pet', categoria: 'Outros' },
  'utilidades domesticas': { subcategoria: 'Utilidades domésticas', categoria: 'Outros' },
  outros: { subcategoria: 'Outros', categoria: 'Outros' },
};

function asciiNorm(text?: string | null): string {
  return String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeUnifiedSubcategoryName(
  rawSub?: string | null
): { subcategoria: string; categoria: CategoriaPrincipalOficial } | null {
  const key = asciiNorm(rawSub);
  if (!key) return null;
  return UNIFIED_SUBCATEGORY_ALIAS_MAP[key] || null;
}

/**
 * Expande abreviações universais de NFC-e brasileiras preservando a estrutura
 * original de núcleo vs modificadores (ex.: "C/" -> "COM", "QJO" -> "QUEIJO").
 */
export function expandUniversalNfceAbbreviations(rawText: string): string {
  const original = String(rawText || '').trim();
  if (!original) return '';

  // Lightweight decompaction for glued NFC-e tokens (e.g. "CHAVDEFEELGOODTP1LLIMAO")
  // without introducing circular dependencies with fiscalProductNormalizer.
  let decompacted = original;
  if (/^[A-Za-z0-9]{12,}$/.test(original.replace(/\s+/g, '')) && !original.includes(' ')) {
    decompacted = original
      .replace(/^CHAVDE/i, 'CHA VERDE ')
      .replace(/^CHA(?:BR|PR|MT|MAT)/i, 'CHA ')
      .replace(/(FEEL\s*GOOD|FEELGOOD)/gi, ' FEEL GOOD ')
      .replace(/(MATTE\s*LEAO|MATTELEAO)/gi, ' MATTE LEAO ')
      .replace(/(COCA\s*COLA|COCACOLA)/gi, ' COCA COLA ')
      .replace(/(\d+(?:[.,]\d+)?)(ML|L|KG|G|UN)(?=[A-Z]|$)/gi, ' $1$2 ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  // Pre-pass compound receipt abbreviations
  let pre = decompacted
    .replace(/\s+/g, ' ')
    .replace(/\bC\/\s*/gi, 'COM ')
    .replace(/\bS\/\s*/gi, 'SEM ')
    .replace(/\bCR\.?\s*CHEE(?:SE)?\b/gi, 'CREAM CHEESE')
    .replace(/\bCR\.?\s*LEITE\b/gi, 'CREME DE LEITE')
    .replace(/\bCR\.?\s*RICOTA\b/gi, 'CREME DE RICOTA')
    .replace(/\bCR\.?\s*DENT(?:AL)?\b/gi, 'CREME DENTAL')
    .replace(/\bTOM\.?\s*PEL(?:ADO)?\b/gi, 'TOMATE PELADO')
    .replace(/\bMOL\.?\s*TOM(?:ATE)?\b/gi, 'MOLHO DE TOMATE')
    .replace(/\bEXT(?:R)?\.?\s*TOM(?:ATE)?\b/gi, 'EXTRATO DE TOMATE')
    .replace(/\bPAO\s+(?:DE\s+)?QJO\b/gi, 'PAO DE QUEIJO')
    .replace(/\bPAP\.?\s*HIG(?:IENICO)?\b/gi, 'PAPEL HIGIENICO')
    .replace(/\bP\.?\s*TOALHA\b/gi, 'PAPEL TOALHA')
    .replace(/\bAG\.?\s*SANIT(?:ARIA)?\b/gi, 'AGUA SANITARIA')
    .replace(/\bAG\.?\s*MIN(?:ERAL)?\b/gi, 'AGUA MINERAL')
    .replace(/\bLEITE\s+COND(?:ENSADO)?\b/gi, 'LEITE CONDENSADO')
    .replace(/\bLEITE\s+FERM(?:ENTADO)?\b/gi, 'LEITE FERMENTADO')
    .replace(/\bL\.?\s*ROUPAS?\b/gi, 'LAVA ROUPAS');

  const tokens = pre.split(/\s+/);
  const expanded = tokens.map((tok) => {
    // Keep weights/volumes intact (e.g. 750ML, 200G, 1,5L)
    if (/^\d+(?:[.,]\d+)?(?:kg|g|gr|ml|mg|l|lt|un|und|pct|cx)?$/i.test(tok)) {
      return tok;
    }
    const cleanAlpha = tok
      .toUpperCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^A-Z0-9]/g, '');
    if (!cleanAlpha) return tok;
    const hit = UNIVERSAL_NFCE_ABBREVIATIONS[cleanAlpha];
    return hit || tok;
  });

  return expanded.join(' ').replace(/\s+/g, ' ').trim();
}

const MODIFIER_BOUNDARY_TOKENS = new Set([
  'com',
  'sabor',
  'recheado',
  'recheada',
  'recheio',
  'cobertura',
  'calda',
]);

/**
 * Extrai a Zona de Núcleo Semântico (substantivo-núcleo inicial) separada da
 * Zona de Modificadores/Sabores (após "com", "c/", "sabor", "recheado", etc.).
 *
 * Ex.: "HOMUS SAJ C/ CEBOLA DOURADA"
 *   -> headText: "homus saj", modifierText: "cebola dourada"
 */
export function extractSemanticNucleus(expandedText: string): {
  headTokens: string[];
  modifierTokens: string[];
  headText: string;
  modifierText: string;
  fullNormalized: string;
} {
  const fullNormalized = asciiNorm(expandedText);
  if (!fullNormalized) {
    return {
      headTokens: [],
      modifierTokens: [],
      headText: '',
      modifierText: '',
      fullNormalized: '',
    };
  }

  const tokens = fullNormalized.split(' ').filter(Boolean);
  // Strip pure measurement tokens from nucleus window
  const splitIdx = tokens.findIndex(
    (tok, idx) => idx > 0 && MODIFIER_BOUNDARY_TOKENS.has(tok)
  );

  let rawHead: string[];
  let rawModifier: string[];
  if (splitIdx !== -1) {
    rawHead = tokens.slice(0, splitIdx);
    rawModifier = tokens.slice(splitIdx + 1);
  } else {
    rawHead = tokens;
    rawModifier = [];
  }

  const isMeasureToken = (t: string) =>
    /^\d+(?:[.,]\d+)?(?:kg|g|gr|ml|mg|l|lt|un|und|pct|cx)?$/.test(t);

  const headTokens = rawHead.filter((t) => !isMeasureToken(t));
  const modifierTokens = rawModifier.filter((t) => !isMeasureToken(t));

  return {
    headTokens,
    modifierTokens,
    headText: headTokens.join(' '),
    modifierText: modifierTokens.join(' '),
    fullNormalized,
  };
}

/**
 * TABELA MESTRA CANÔNICA 1:1 CENTRALIZADA
 *
 * Invariante estrito: cada `item_key` aparece exatamente UMA vez e define de forma
 * determinística e imutável sua tripla `(subcategoria_efetiva, categoria_macro, onde_guardamos_efetivo)`.
 */
export const CANONICAL_TAXONOMY_MASTER_TABLE: readonly CanonicalTaxonomyMasterEntry[] = [
  // ==================== LIMPEZA E LAVANDERIA (ALTA PRIORIDADE PARA NÃO CONFUNDIR FRAGRÂNCIAS COMO "LIMÃO" / "COCO") ====================
  {
    item_key: 'sabão líquido',
    canonical_id: 'sabao_liquido',
    produto_generico: 'Sabão líquido',
    subcategoria_efetiva: 'Cuidado com roupas',
    categoria_macro: 'Limpeza e lavanderia',
    onde_guardamos_efetivo: 'Área de serviço',
    measurement_dimension: 'volume',
    aliases: ['sabao liquido', 'lava roupas liquido', 'lava roupas', 'sabao para roupas liquido'],
    head_patterns: [/\b(?:sabao\s*liquido|lava\s*roupas)\b/],
    priority: 100,
  },
  {
    item_key: 'sabão em pó',
    canonical_id: 'sabao_em_po',
    produto_generico: 'Sabão em pó',
    subcategoria_efetiva: 'Cuidado com roupas',
    categoria_macro: 'Limpeza e lavanderia',
    onde_guardamos_efetivo: 'Área de serviço',
    measurement_dimension: 'mass',
    aliases: ['sabao em po', 'sabao po', 'lava roupas em po'],
    head_patterns: [/\b(?:sabao\s*(?:em\s*)?po|lava\s*roupas\s*(?:em\s*)?po)\b/],
    priority: 100,
  },
  {
    item_key: 'amaciante',
    canonical_id: 'amaciante',
    produto_generico: 'Amaciante',
    subcategoria_efetiva: 'Cuidado com roupas',
    categoria_macro: 'Limpeza e lavanderia',
    onde_guardamos_efetivo: 'Área de serviço',
    measurement_dimension: 'volume',
    aliases: ['amaciante', 'amaciante concentrado', 'amaciante de roupas'],
    head_patterns: [/\bamaciante\b/],
    priority: 100,
  },
  {
    item_key: 'alvejante',
    canonical_id: 'alvejante',
    produto_generico: 'Alvejante',
    subcategoria_efetiva: 'Cuidado com roupas',
    categoria_macro: 'Limpeza e lavanderia',
    onde_guardamos_efetivo: 'Área de serviço',
    measurement_dimension: 'volume',
    aliases: ['alvejante', 'tira manchas', 'vanish'],
    head_patterns: [/\b(?:alvejante|tira\s*manchas|vanish)\b/],
    priority: 100,
  },
  {
    item_key: 'detergente',
    canonical_id: 'detergente',
    produto_generico: 'Detergente',
    subcategoria_efetiva: 'Cozinha e louça',
    categoria_macro: 'Limpeza e lavanderia',
    onde_guardamos_efetivo: 'Área de serviço',
    measurement_dimension: 'volume',
    aliases: ['detergente', 'detergente liquido', 'detergente neutro', 'detergente lava loucas'],
    head_patterns: [/\b(?:detergente|lava\s*loucas?)\b/],
    priority: 100,
  },
  {
    item_key: 'esponja',
    canonical_id: 'esponja',
    produto_generico: 'Esponja',
    subcategoria_efetiva: 'Cozinha e louça',
    categoria_macro: 'Limpeza e lavanderia',
    onde_guardamos_efetivo: 'Área de serviço',
    measurement_dimension: 'unit',
    aliases: ['esponja', 'esponja multiuso', 'esponja de aco', 'la de aco'],
    head_patterns: [/\b(?:esponja|la\s*de\s*aco|bombril)\b/],
    exclude_patterns: [/\bbanho\b/],
    priority: 95,
  },
  {
    item_key: 'água sanitária',
    canonical_id: 'agua_sanitaria',
    produto_generico: 'Água sanitária',
    subcategoria_efetiva: 'Desinfecção e lavagem',
    categoria_macro: 'Limpeza e lavanderia',
    onde_guardamos_efetivo: 'Área de serviço',
    measurement_dimension: 'volume',
    aliases: ['agua sanitaria', 'cloro', 'qboa'],
    head_patterns: [/\b(?:agua\s*sanitaria|cloro|qboa)\b/],
    priority: 100,
  },
  {
    item_key: 'desinfetante',
    canonical_id: 'desinfetante',
    produto_generico: 'Desinfetante',
    subcategoria_efetiva: 'Desinfecção e lavagem',
    categoria_macro: 'Limpeza e lavanderia',
    onde_guardamos_efetivo: 'Área de serviço',
    measurement_dimension: 'volume',
    aliases: ['desinfetante', 'pinho sol', 'lysoform'],
    head_patterns: [/\b(?:desinfetante|pinho\s*sol|lysoform)\b/],
    priority: 100,
  },
  {
    item_key: 'limpador multiuso',
    canonical_id: 'limpador_multiuso',
    produto_generico: 'Limpador multiuso',
    subcategoria_efetiva: 'Limpeza geral',
    categoria_macro: 'Limpeza e lavanderia',
    onde_guardamos_efetivo: 'Área de serviço',
    measurement_dimension: 'volume',
    aliases: ['limpador multiuso', 'multiuso', 'veja multiuso', 'limpador', 'desengordurante', 'limpa vidros'],
    head_patterns: [/\b(?:limpador|multiuso|veja|desengordurante|limpa\s*vidros?|limpa\s*piso)\b/],
    priority: 100,
  },
  {
    item_key: 'papel toalha',
    canonical_id: 'papel_toalha',
    produto_generico: 'Papel toalha',
    subcategoria_efetiva: 'Descartáveis e utilidades',
    categoria_macro: 'Limpeza e lavanderia',
    onde_guardamos_efetivo: 'Área de serviço',
    measurement_dimension: 'unit',
    aliases: ['papel toalha', 'toalha de papel'],
    head_patterns: [/\b(?:papel\s*toalha|toalha\s*de\s*papel)\b/],
    priority: 98,
  },
  {
    item_key: 'saco de lixo',
    canonical_id: 'saco_de_lixo',
    produto_generico: 'Saco de lixo',
    subcategoria_efetiva: 'Descartáveis e utilidades',
    categoria_macro: 'Limpeza e lavanderia',
    onde_guardamos_efetivo: 'Área de serviço',
    measurement_dimension: 'unit',
    aliases: ['saco de lixo', 'saco lixo', 'sacos de lixo'],
    head_patterns: [/\bsacos?\s*(?:de\s*)?lixo\b/],
    priority: 98,
  },
  {
    item_key: 'guardanapo',
    canonical_id: 'guardanapo',
    produto_generico: 'Guardanapo',
    subcategoria_efetiva: 'Descartáveis e utilidades',
    categoria_macro: 'Limpeza e lavanderia',
    onde_guardamos_efetivo: 'Área de serviço',
    measurement_dimension: 'unit',
    aliases: ['guardanapo', 'guardanapos'],
    head_patterns: [/\bguardanapos?\b/],
    priority: 95,
  },

  // ==================== HIGIENE E CUIDADOS PESSOAIS ====================
  {
    item_key: 'papel higiênico',
    canonical_id: 'papel_higienico',
    produto_generico: 'Papel higiênico',
    subcategoria_efetiva: 'Papéis sanitários',
    categoria_macro: 'Higiene e cuidados pessoais',
    onde_guardamos_efetivo: 'Banheiro',
    measurement_dimension: 'unit',
    aliases: ['papel higienico', 'papel hig', 'papel higienico folha dupla', 'papel higienico folha tripla'],
    head_patterns: [/\bpapel\s*higienico\b/],
    priority: 100,
  },
  {
    item_key: 'creme dental',
    canonical_id: 'creme_dental',
    produto_generico: 'Creme dental',
    subcategoria_efetiva: 'Higiene bucal',
    categoria_macro: 'Higiene e cuidados pessoais',
    onde_guardamos_efetivo: 'Banheiro',
    measurement_dimension: 'mass',
    aliases: ['creme dental', 'pasta de dente', 'pasta dental'],
    head_patterns: [/\b(?:creme\s*dental|pasta\s*(?:de\s*)?dente|pasta\s*dental)\b/],
    priority: 100,
  },
  {
    item_key: 'escova dental',
    canonical_id: 'escova_dental',
    produto_generico: 'Escova dental',
    subcategoria_efetiva: 'Higiene bucal',
    categoria_macro: 'Higiene e cuidados pessoais',
    onde_guardamos_efetivo: 'Banheiro',
    measurement_dimension: 'unit',
    aliases: ['escova dental', 'escova de dente', 'escova de dentes'],
    head_patterns: [/\bescova\s*(?:de\s*)?dentes?\b|\bescova\s*dental\b/],
    priority: 98,
  },
  {
    item_key: 'enxaguante bucal',
    canonical_id: 'enxaguante_bucal',
    produto_generico: 'Enxaguante bucal',
    subcategoria_efetiva: 'Higiene bucal',
    categoria_macro: 'Higiene e cuidados pessoais',
    onde_guardamos_efetivo: 'Banheiro',
    measurement_dimension: 'volume',
    aliases: ['enxaguante bucal', 'antisseptico bucal', 'listerine'],
    head_patterns: [/\b(?:enxaguante\s*bucal|antisseptico\s*bucal|listerine)\b/],
    priority: 98,
  },
  {
    item_key: 'shampoo',
    canonical_id: 'shampoo',
    produto_generico: 'Shampoo',
    subcategoria_efetiva: 'Cabelos',
    categoria_macro: 'Higiene e cuidados pessoais',
    onde_guardamos_efetivo: 'Banheiro',
    measurement_dimension: 'volume',
    aliases: ['shampoo', 'xampu'],
    head_patterns: [/\b(?:shampoo|xampu)\b/],
    priority: 98,
  },
  {
    item_key: 'condicionador',
    canonical_id: 'condicionador',
    produto_generico: 'Condicionador',
    subcategoria_efetiva: 'Cabelos',
    categoria_macro: 'Higiene e cuidados pessoais',
    onde_guardamos_efetivo: 'Banheiro',
    measurement_dimension: 'volume',
    aliases: ['condicionador'],
    head_patterns: [/\bcondicionador\b/],
    priority: 98,
  },
  {
    item_key: 'sabonete',
    canonical_id: 'sabonete',
    produto_generico: 'Sabonete',
    subcategoria_efetiva: 'Banho e corpo',
    categoria_macro: 'Higiene e cuidados pessoais',
    onde_guardamos_efetivo: 'Banheiro',
    measurement_dimension: 'mass',
    aliases: ['sabonete', 'sabonete liquido', 'sabonete em barra'],
    head_patterns: [/\bsabonete\b/],
    priority: 98,
  },
  {
    item_key: 'desodorante',
    canonical_id: 'desodorante',
    produto_generico: 'Desodorante',
    subcategoria_efetiva: 'Desodorantes',
    categoria_macro: 'Higiene e cuidados pessoais',
    onde_guardamos_efetivo: 'Banheiro',
    measurement_dimension: 'volume',
    aliases: ['desodorante', 'antitranspirante'],
    head_patterns: [/\b(?:desodorante|antitranspirante)\b/],
    priority: 98,
  },

  // ==================== FRIOS, EMBUTIDOS E PATÊS (EX.: HOMUS C/ CEBOLA DOURADA -> HOMUS, NUNCA CEBOLA!) ====================
  {
    item_key: 'homus',
    canonical_id: 'homus',
    produto_generico: 'Homus',
    subcategoria_efetiva: 'Frios, embutidos e patês',
    categoria_macro: 'Frios e laticínios',
    onde_guardamos_efetivo: 'Geladeira',
    measurement_dimension: 'mass',
    aliases: ['homus', 'hummus', 'pasta de grao de bico', 'homus tahine'],
    head_patterns: [/\b(?:homus|hummus|pasta\s*de\s*grao\s*de\s*bico)\b/],
    priority: 97,
  },
  {
    item_key: 'babaganuche',
    canonical_id: 'babaganuche',
    produto_generico: 'Babaganuche',
    subcategoria_efetiva: 'Frios, embutidos e patês',
    categoria_macro: 'Frios e laticínios',
    onde_guardamos_efetivo: 'Geladeira',
    measurement_dimension: 'mass',
    aliases: ['babaganuche', 'babaganoush', 'pasta de berinjela'],
    head_patterns: [/\b(?:babaganuche|babaganoush|pasta\s*de\s*berinjela)\b/],
    priority: 97,
  },
  {
    item_key: 'coalhada seca',
    canonical_id: 'coalhada_seca',
    produto_generico: 'Coalhada seca',
    subcategoria_efetiva: 'Frios, embutidos e patês',
    categoria_macro: 'Frios e laticínios',
    onde_guardamos_efetivo: 'Geladeira',
    measurement_dimension: 'mass',
    aliases: ['coalhada seca', 'coalhada'],
    head_patterns: [/\bcoalhada\b/],
    priority: 96,
  },
  {
    item_key: 'patê',
    canonical_id: 'pate',
    produto_generico: 'Patê',
    subcategoria_efetiva: 'Frios, embutidos e patês',
    categoria_macro: 'Frios e laticínios',
    onde_guardamos_efetivo: 'Geladeira',
    measurement_dimension: 'mass',
    aliases: ['pate', 'pates', 'antepasto', 'pasta salgada'],
    head_patterns: [/\b(?:pate|pates|antepasto)\b/],
    priority: 96,
  },
  {
    item_key: 'presunto',
    canonical_id: 'presunto',
    produto_generico: 'Presunto',
    subcategoria_efetiva: 'Frios, embutidos e patês',
    categoria_macro: 'Frios e laticínios',
    onde_guardamos_efetivo: 'Geladeira',
    measurement_dimension: 'mass',
    aliases: ['presunto', 'presunto cozido', 'presunto parma', 'presunto fatiado', 'apresuntado'],
    head_patterns: [/\b(?:presunto|apresuntado)\b/],
    priority: 94,
  },
  {
    item_key: 'peito de peru',
    canonical_id: 'peito_de_peru',
    produto_generico: 'Peito de peru',
    subcategoria_efetiva: 'Frios, embutidos e patês',
    categoria_macro: 'Frios e laticínios',
    onde_guardamos_efetivo: 'Geladeira',
    measurement_dimension: 'mass',
    aliases: ['peito de peru', 'blanquet de peru', 'blanquet'],
    head_patterns: [/\b(?:peito\s*(?:de\s*)?peru|blanquet)\b/],
    priority: 94,
  },
  {
    item_key: 'salame',
    canonical_id: 'salame',
    produto_generico: 'Salame',
    subcategoria_efetiva: 'Frios, embutidos e patês',
    categoria_macro: 'Frios e laticínios',
    onde_guardamos_efetivo: 'Geladeira',
    measurement_dimension: 'mass',
    aliases: ['salame', 'salame italiano', 'salame hamburges'],
    head_patterns: [/\bsalame\b/],
    priority: 94,
  },
  {
    item_key: 'mortadela',
    canonical_id: 'mortadela',
    produto_generico: 'Mortadela',
    subcategoria_efetiva: 'Frios, embutidos e patês',
    categoria_macro: 'Frios e laticínios',
    onde_guardamos_efetivo: 'Geladeira',
    measurement_dimension: 'mass',
    aliases: ['mortadela', 'mortadela defumada', 'mortadela bologna'],
    head_patterns: [/\bmortadela\b/],
    priority: 94,
  },

  // ==================== FRIOS E LATICÍNIOS ====================
  {
    item_key: 'cream cheese',
    canonical_id: 'cream_cheese',
    produto_generico: 'Cream cheese',
    subcategoria_efetiva: 'Queijos cremosos',
    categoria_macro: 'Frios e laticínios',
    onde_guardamos_efetivo: 'Geladeira',
    measurement_dimension: 'mass',
    aliases: ['cream cheese', 'cr cheese', 'creme cheese', 'cream cheese light', 'cream cheese tradicional'],
    head_patterns: [/\b(?:cream\s*cheese|creme\s*cheese)\b/],
    priority: 96,
  },
  {
    item_key: 'requeijão',
    canonical_id: 'requeijao',
    produto_generico: 'Requeijão',
    subcategoria_efetiva: 'Queijos cremosos',
    categoria_macro: 'Frios e laticínios',
    onde_guardamos_efetivo: 'Geladeira',
    measurement_dimension: 'mass',
    aliases: ['requeijao', 'requeijao cremoso', 'requeijao light', 'requeijao tradicional', 'catupiry'],
    head_patterns: [/\b(?:requeijao|catupiry)\b/],
    priority: 96,
  },
  {
    item_key: 'creme de ricota',
    canonical_id: 'creme_de_ricota',
    produto_generico: 'Creme de ricota',
    subcategoria_efetiva: 'Queijos cremosos',
    categoria_macro: 'Frios e laticínios',
    onde_guardamos_efetivo: 'Geladeira',
    measurement_dimension: 'mass',
    aliases: ['creme de ricota', 'cr ricota', 'creme de ricota light'],
    head_patterns: [/\bcreme\s*(?:de\s*)?ricota\b/],
    priority: 96,
  },
  {
    item_key: 'creme de leite',
    canonical_id: 'creme_de_leite',
    produto_generico: 'Creme de leite',
    subcategoria_efetiva: 'Laticínios culinários',
    categoria_macro: 'Frios e laticínios',
    onde_guardamos_efetivo: 'Despensa/Armário',
    measurement_dimension: 'mass',
    aliases: ['creme de leite', 'cr leite', 'creme de leite uht', 'creme de leite tradicional', 'creme de leite leve'],
    head_patterns: [/\bcreme\s*(?:de\s*)?leite\b/],
    priority: 96,
  },
  {
    item_key: 'leite condensado',
    canonical_id: 'leite_condensado',
    produto_generico: 'Leite condensado',
    subcategoria_efetiva: 'Laticínios culinários',
    categoria_macro: 'Frios e laticínios',
    onde_guardamos_efetivo: 'Despensa/Armário',
    measurement_dimension: 'mass',
    aliases: ['leite condensado', 'leite cond', 'leite moca'],
    head_patterns: [/\bleite\s*condensado\b/],
    priority: 96,
  },
  {
    item_key: 'queijo muçarela',
    canonical_id: 'mucarela',
    produto_generico: 'Queijo muçarela',
    subcategoria_efetiva: 'Queijos',
    categoria_macro: 'Frios e laticínios',
    onde_guardamos_efetivo: 'Geladeira',
    measurement_dimension: 'mass',
    aliases: [
      'mucarela',
      'mussarela',
      'mozzarella',
      'queijo mucarela',
      'queijo mussarela',
      'queijo mozzarella',
      'mussarela fatiada',
      'mucarela fatiada',
    ],
    head_patterns: [/\b(?:queijo\s*)?(?:mucarela|mussarela|mozzarella)\b/],
    exclude_patterns: [/\b(?:pizza|lasanha|pao\s*de\s*queijo|salgado|coxinha|pastel|tapioca)\b/],
    priority: 95,
  },
  {
    item_key: 'queijo parmesão',
    canonical_id: 'queijo_parmesao',
    produto_generico: 'Queijo parmesão',
    subcategoria_efetiva: 'Queijos',
    categoria_macro: 'Frios e laticínios',
    onde_guardamos_efetivo: 'Geladeira',
    measurement_dimension: 'mass',
    aliases: ['queijo parmesao', 'parmesao', 'parmesao ralado', 'queijo parmesao ralado'],
    head_patterns: [/\b(?:queijo\s*)?parmesao\b/],
    exclude_patterns: [/\b(?:biscoito|salgadinho|molho|pao\s*de\s*queijo)\b/],
    priority: 95,
  },
  {
    item_key: 'queijo prato',
    canonical_id: 'queijo_prato',
    produto_generico: 'Queijo prato',
    subcategoria_efetiva: 'Queijos',
    categoria_macro: 'Frios e laticínios',
    onde_guardamos_efetivo: 'Geladeira',
    measurement_dimension: 'mass',
    aliases: ['queijo prato', 'queijo prato fatiado'],
    head_patterns: [/\bqueijo\s*prato\b/],
    priority: 95,
  },
  {
    item_key: 'queijo minas',
    canonical_id: 'queijo_minas',
    produto_generico: 'Queijo minas',
    subcategoria_efetiva: 'Queijos',
    categoria_macro: 'Frios e laticínios',
    onde_guardamos_efetivo: 'Geladeira',
    measurement_dimension: 'mass',
    aliases: ['queijo minas', 'queijo minas frescal', 'queijo minas padrao', 'minas frescal', 'minas padrao'],
    head_patterns: [/\b(?:queijo\s*)?minas(?:\s*(?:frescal|padrao))?\b/],
    priority: 95,
  },
  {
    item_key: 'queijo',
    canonical_id: 'queijo',
    produto_generico: 'Queijo',
    subcategoria_efetiva: 'Queijos',
    categoria_macro: 'Frios e laticínios',
    onde_guardamos_efetivo: 'Geladeira',
    measurement_dimension: 'mass',
    aliases: ['queijo', 'queijo brie', 'queijo gorgonzola', 'queijo gouda', 'queijo provolone', 'queijo coalho', 'queijo cheddar', 'ricota', 'cottage'],
    head_patterns: [/\b(?:queijo|ricota|cottage|gorgonzola|provolone|brie|gouda|gruyere|emmental|cheddar|coalho)\b/],
    exclude_patterns: [/\b(?:pao\s*de\s*queijo|cream\s*cheese|creme\s*de\s*ricota|biscoito|salgadinho|molho|macarrao|lasanha)\b/],
    priority: 85,
  },
  {
    item_key: 'iogurte',
    canonical_id: 'iogurte',
    produto_generico: 'Iogurte',
    subcategoria_efetiva: 'Iogurtes',
    categoria_macro: 'Frios e laticínios',
    onde_guardamos_efetivo: 'Geladeira',
    measurement_dimension: 'mass',
    aliases: [
      'iogurte',
      'iogurtes',
      'iogurte natural',
      'iogurte grego',
      'iogurte integral',
      'iogurte desnatado',
      'iogurte liquido',
      'leite fermentado',
      'bebida lactea',
      'yakult',
      'activia',
      'yorgus',
    ],
    head_patterns: [/\b(?:iogurte|yogurt|leite\s*fermentado|bebida\s*lactea|yakult|activia|yorgus|danoninho|chamyto)\b/],
    priority: 95,
  },
  {
    item_key: 'manteiga',
    canonical_id: 'manteiga',
    produto_generico: 'Manteiga',
    subcategoria_efetiva: 'Manteigas e margarinas',
    categoria_macro: 'Frios e laticínios',
    onde_guardamos_efetivo: 'Geladeira',
    measurement_dimension: 'mass',
    aliases: ['manteiga', 'manteiga com sal', 'manteiga sem sal', 'manteiga extra'],
    head_patterns: [/\bmanteiga\b/],
    exclude_patterns: [/\b(?:biscoito|bolacha|pipoca|pao)\b/],
    priority: 93,
  },
  {
    item_key: 'margarina',
    canonical_id: 'margarina',
    produto_generico: 'Margarina',
    subcategoria_efetiva: 'Manteigas e margarinas',
    categoria_macro: 'Frios e laticínios',
    onde_guardamos_efetivo: 'Geladeira',
    measurement_dimension: 'mass',
    aliases: ['margarina', 'margarina com sal', 'margarina sem sal', 'margarina cremosa'],
    head_patterns: [/\bmargarina\b/],
    priority: 93,
  },
  {
    item_key: 'ovos',
    canonical_id: 'ovos',
    produto_generico: 'Ovos',
    subcategoria_efetiva: 'Ovos',
    categoria_macro: 'Frios e laticínios',
    onde_guardamos_efetivo: 'Geladeira',
    measurement_dimension: 'unit',
    aliases: ['ovo', 'ovos', 'ovo branco', 'ovos brancos', 'ovo vermelho', 'ovos vermelhos', 'ovos caipira'],
    head_patterns: [/\bovos?\b/],
    exclude_patterns: [/\b(?:chocolate|pascoa|codorna\s*em\s*conserva)\b/],
    priority: 92,
  },
  {
    item_key: 'leite',
    canonical_id: 'leite',
    produto_generico: 'Leite',
    subcategoria_efetiva: 'Leites',
    categoria_macro: 'Frios e laticínios',
    onde_guardamos_efetivo: 'Despensa/Armário',
    measurement_dimension: 'volume',
    aliases: [
      'leite',
      'leite integral',
      'leite desnatado',
      'leite semidesnatado',
      'leite semi desnatado',
      'leite uht',
      'leite uht integral',
      'leite uht semidesnatado',
      'leite uht desnatado',
      'leite longa vida',
      'leite zero lactose',
      'leite sem lactose',
      'leite tipo a',
      'leite em po',
    ],
    head_patterns: [/\bleite\b/],
    exclude_patterns: [/\b(?:condensado|creme\s*de\s*leite|fermentado|coco|chocolate|biscoito|bolacha|doce\s*de\s*leite|pao|sabonete)\b/],
    priority: 88,
  },

  // ==================== MOLHOS E TEMPEROS (EX.: MOLHO MOST MEL -> MOLHO DE MOSTARDA E MEL, NUNCA GELEIA!) ====================
  {
    item_key: 'molho de mostarda e mel',
    canonical_id: 'molho_de_mostarda_e_mel',
    produto_generico: 'Molho de mostarda e mel',
    subcategoria_efetiva: 'Molhos e temperos',
    categoria_macro: 'Despensa e mercearia',
    onde_guardamos_efetivo: 'Despensa/Armário',
    measurement_dimension: 'volume',
    aliases: ['molho de mostarda e mel', 'molho mostarda e mel', 'molho mostarda mel', 'mostarda e mel'],
    head_patterns: [/\bmolho\b/],
    compound_patterns: [/\bmolho\b.*\bmostarda\b.*\bmel\b/, /\bmostarda\b.*\bmel\b/],
    priority: 99,
  },
  {
    item_key: 'molho de tomate',
    canonical_id: 'molho_de_tomate',
    produto_generico: 'Molho de tomate',
    subcategoria_efetiva: 'Molhos e temperos',
    categoria_macro: 'Despensa e mercearia',
    onde_guardamos_efetivo: 'Despensa/Armário',
    measurement_dimension: 'mass',
    aliases: ['molho de tomate', 'molho tomate', 'passata', 'passata de tomate'],
    head_patterns: [/\b(?:molho\s*(?:de\s*)?tomate|passata)\b/],
    exclude_patterns: [/\btomate\s*pelado\b/],
    priority: 97,
  },
  {
    item_key: 'extrato de tomate',
    canonical_id: 'extrato_de_tomate',
    produto_generico: 'Extrato de tomate',
    subcategoria_efetiva: 'Molhos e temperos',
    categoria_macro: 'Despensa e mercearia',
    onde_guardamos_efetivo: 'Despensa/Armário',
    measurement_dimension: 'mass',
    aliases: ['extrato de tomate', 'extrato tomate'],
    head_patterns: [/\bextrato\s*(?:de\s*)?tomate\b/],
    priority: 97,
  },
  {
    item_key: 'molho',
    canonical_id: 'molho',
    produto_generico: 'Molho',
    subcategoria_efetiva: 'Molhos e temperos',
    categoria_macro: 'Despensa e mercearia',
    onde_guardamos_efetivo: 'Despensa/Armário',
    measurement_dimension: 'volume',
    aliases: ['molho', 'molho shoyu', 'shoyu', 'molho barbecue', 'barbecue', 'molho ingles', 'molho pesto', 'molho de pimenta', 'molho para salada'],
    head_patterns: [/\b(?:molho|shoyu|barbecue|pesto)\b/],
    priority: 94,
  },
  {
    item_key: 'ketchup',
    canonical_id: 'ketchup',
    produto_generico: 'Ketchup',
    subcategoria_efetiva: 'Molhos e temperos',
    categoria_macro: 'Despensa e mercearia',
    onde_guardamos_efetivo: 'Despensa/Armário',
    measurement_dimension: 'mass',
    aliases: ['ketchup', 'catchup'],
    head_patterns: [/\b(?:ketchup|catchup)\b/],
    priority: 95,
  },
  {
    item_key: 'maionese',
    canonical_id: 'maionese',
    produto_generico: 'Maionese',
    subcategoria_efetiva: 'Molhos e temperos',
    categoria_macro: 'Despensa e mercearia',
    onde_guardamos_efetivo: 'Despensa/Armário',
    measurement_dimension: 'mass',
    aliases: ['maionese'],
    head_patterns: [/\bmaionese\b/],
    priority: 95,
  },
  {
    item_key: 'mostarda',
    canonical_id: 'mostarda',
    produto_generico: 'Mostarda',
    subcategoria_efetiva: 'Molhos e temperos',
    categoria_macro: 'Despensa e mercearia',
    onde_guardamos_efetivo: 'Despensa/Armário',
    measurement_dimension: 'mass',
    aliases: ['mostarda', 'mostarda amarela', 'mostarda dijon'],
    head_patterns: [/\bmostarda\b/],
    exclude_patterns: [/\bmel\b/],
    priority: 93,
  },
  {
    item_key: 'vinagre',
    canonical_id: 'vinagre',
    produto_generico: 'Vinagre',
    subcategoria_efetiva: 'Molhos e temperos',
    categoria_macro: 'Despensa e mercearia',
    onde_guardamos_efetivo: 'Despensa/Armário',
    measurement_dimension: 'volume',
    aliases: ['vinagre', 'vinagre de alcool', 'vinagre de maca', 'vinagre de vinho', 'vinagre balsamico', 'aceto balsamico'],
    head_patterns: [/\b(?:vinagre|aceto)\b/],
    priority: 97,
  },
  {
    item_key: 'sal',
    canonical_id: 'sal',
    produto_generico: 'Sal',
    subcategoria_efetiva: 'Molhos e temperos',
    categoria_macro: 'Despensa e mercearia',
    onde_guardamos_efetivo: 'Despensa/Armário',
    measurement_dimension: 'mass',
    aliases: ['sal', 'sal refinado', 'sal grosso', 'sal marinho', 'sal rosa'],
    head_patterns: [/^sal\b/, /\bsal\s*(?:refinado|grosso|marinho|rosa|himalaia|cisne|lebre)\b/],
    exclude_patterns: [/\b(?:sem\s*sal|com\s*sal|manteiga|margarina|biscoito|bolacha|amendoim|castanha)\b/],
    priority: 92,
  },
  {
    item_key: 'tempero',
    canonical_id: 'tempero',
    produto_generico: 'Tempero',
    subcategoria_efetiva: 'Molhos e temperos',
    categoria_macro: 'Despensa e mercearia',
    onde_guardamos_efetivo: 'Despensa/Armário',
    measurement_dimension: 'mass',
    aliases: ['tempero', 'oregano', 'pimenta do reino', 'paprica', 'curcuma', 'cominho', 'caldo', 'leite de coco'],
    head_patterns: [/\b(?:tempero|oregano|pimenta\s*do\s*reino|paprica|curcuma|cominho|especiaria|sazon|leite\s*de\s*coco)\b/],
    priority: 90,
  },

  // ==================== CONSERVAS (SEPARADAS DE MOLHOS E TEMPEROS E DE HORTIFRÚTI!) ====================
  {
    item_key: 'tomate pelado',
    canonical_id: 'tomate_pelado',
    produto_generico: 'Tomate pelado',
    subcategoria_efetiva: 'Conservas vegetais',
    categoria_macro: 'Despensa e mercearia',
    onde_guardamos_efetivo: 'Despensa/Armário',
    measurement_dimension: 'mass',
    aliases: ['tomate pelado', 'tomates pelados', 'tomate pelado italiano'],
    head_patterns: [/\btomates?\s*pelados?\b/],
    priority: 98,
  },
  {
    item_key: 'azeitona',
    canonical_id: 'azeitona',
    produto_generico: 'Azeitona',
    subcategoria_efetiva: 'Conservas vegetais',
    categoria_macro: 'Despensa e mercearia',
    onde_guardamos_efetivo: 'Despensa/Armário',
    measurement_dimension: 'mass',
    aliases: ['azeitona', 'azeitonas', 'azeitona verde', 'azeitona preta'],
    head_patterns: [/\bazeitonas?\b/],
    priority: 94,
  },
  {
    item_key: 'milho verde',
    canonical_id: 'milho_verde',
    produto_generico: 'Milho verde',
    subcategoria_efetiva: 'Conservas vegetais',
    categoria_macro: 'Despensa e mercearia',
    onde_guardamos_efetivo: 'Despensa/Armário',
    measurement_dimension: 'mass',
    aliases: ['milho verde', 'milho em conserva'],
    head_patterns: [/\bmilho\s*(?:verde|em\s*conserva)\b/],
    priority: 94,
  },
  {
    item_key: 'palmito',
    canonical_id: 'palmito',
    produto_generico: 'Palmito',
    subcategoria_efetiva: 'Conservas vegetais',
    categoria_macro: 'Despensa e mercearia',
    onde_guardamos_efetivo: 'Despensa/Armário',
    measurement_dimension: 'mass',
    aliases: ['palmito', 'palmito pupunha'],
    head_patterns: [/\bpalmito\b/],
    priority: 94,
  },
  {
    item_key: 'atum em conserva',
    canonical_id: 'atum_em_conserva',
    produto_generico: 'Atum em conserva',
    subcategoria_efetiva: 'Conservas de pescados',
    categoria_macro: 'Despensa e mercearia',
    onde_guardamos_efetivo: 'Despensa/Armário',
    measurement_dimension: 'mass',
    aliases: ['atum', 'atum em conserva', 'atum solido', 'atum ralado', 'atum em lata'],
    head_patterns: [/\batum\b/],
    exclude_patterns: [/\b(?:fresco|posta|file|pate)\b/],
    priority: 93,
  },
  {
    item_key: 'sardinha em conserva',
    canonical_id: 'sardinha_em_conserva',
    produto_generico: 'Sardinha em conserva',
    subcategoria_efetiva: 'Conservas de pescados',
    categoria_macro: 'Despensa e mercearia',
    onde_guardamos_efetivo: 'Despensa/Armário',
    measurement_dimension: 'mass',
    aliases: ['sardinha', 'sardinha em conserva', 'sardinha em lata'],
    head_patterns: [/\bsardinha\b/],
    exclude_patterns: [/\b(?:fresca|pate)\b/],
    priority: 93,
  },

  // ==================== CONGELADOS E REFEIÇÕES PRONTAS (ANTES DE CARNES CRUAS PARA "MARMITA CARNE MOIDA" -> MARMITA!) ====================
  {
    item_key: 'marmita pronta',
    canonical_id: 'marmita_pronta',
    produto_generico: 'Marmita pronta',
    subcategoria_efetiva: 'Refeições prontas e salgados',
    categoria_macro: 'Congelados e refeições prontas',
    onde_guardamos_efetivo: 'Freezer',
    measurement_dimension: 'mass',
    aliases: ['marmita', 'marmitas', 'marmita pronta', 'marmita congelada', 'marmita fitness', 'prato pronto', 'refeicao pronta'],
    head_patterns: [/\b(?:marmitas?|prato\s*pronto|refeicao\s*pronta|liv\s*up|livup|escondidinho)\b/],
    priority: 97,
  },
  {
    item_key: 'lasanha congelada',
    canonical_id: 'lasanha_congelada',
    produto_generico: 'Lasanha congelada',
    subcategoria_efetiva: 'Refeições prontas e salgados',
    categoria_macro: 'Congelados e refeições prontas',
    onde_guardamos_efetivo: 'Freezer',
    measurement_dimension: 'mass',
    aliases: ['lasanha', 'lasanha congelada', 'lasanha bolonhesa'],
    head_patterns: [/\blasanha\b/],
    priority: 96,
  },
  {
    item_key: 'pizza congelada',
    canonical_id: 'pizza_congelada',
    produto_generico: 'Pizza congelada',
    subcategoria_efetiva: 'Refeições prontas e salgados',
    categoria_macro: 'Congelados e refeições prontas',
    onde_guardamos_efetivo: 'Freezer',
    measurement_dimension: 'mass',
    aliases: ['pizza', 'pizza congelada'],
    head_patterns: [/\bpizza\b/],
    priority: 96,
  },
  {
    item_key: 'pão de queijo',
    canonical_id: 'pao_de_queijo',
    produto_generico: 'Pão de queijo',
    subcategoria_efetiva: 'Refeições prontas e salgados',
    categoria_macro: 'Congelados e refeições prontas',
    onde_guardamos_efetivo: 'Freezer',
    measurement_dimension: 'mass',
    aliases: ['pao de queijo', 'pao queijo', 'pao de queijo congelado'],
    head_patterns: [/\bpao\s*(?:de\s*)?queijo\b/],
    priority: 97,
  },
  {
    item_key: 'guioza',
    canonical_id: 'guioza',
    produto_generico: 'Guioza',
    subcategoria_efetiva: 'Refeições prontas e salgados',
    categoria_macro: 'Congelados e refeições prontas',
    onde_guardamos_efetivo: 'Freezer',
    measurement_dimension: 'mass',
    aliases: ['guioza', 'gyoza', 'guioza congelado'],
    head_patterns: [/\b(?:guioza|gyoza)\b/],
    priority: 96,
  },
  {
    item_key: 'hambúrguer',
    canonical_id: 'hamburguer',
    produto_generico: 'Hambúrguer',
    subcategoria_efetiva: 'Empanados e hambúrgueres',
    categoria_macro: 'Congelados e refeições prontas',
    onde_guardamos_efetivo: 'Freezer',
    measurement_dimension: 'mass',
    aliases: ['hamburguer', 'burger', 'nuggets', 'empanado'],
    head_patterns: [/\b(?:hamburguer|nuggets?|empanado|steak)\b/],
    priority: 95,
  },
  {
    item_key: 'fruta congelada',
    canonical_id: 'fruta_congelada',
    produto_generico: 'Fruta congelada',
    subcategoria_efetiva: 'Frutas e vegetais congelados',
    categoria_macro: 'Congelados e refeições prontas',
    onde_guardamos_efetivo: 'Freezer',
    measurement_dimension: 'mass',
    aliases: ['fruta congelada', 'frutas congeladas', 'morango congelado', 'framboesa congelada', 'polpa de fruta'],
    head_patterns: [/\b(?:frutas?\s*congeladas?|morango\s*congelado|framboesa\s*congelada|polpa\s*de\s*fruta)\b/],
    priority: 96,
  },
  {
    item_key: 'sorvete',
    canonical_id: 'sorvete',
    produto_generico: 'Sorvete',
    subcategoria_efetiva: 'Sorvetes e sobremesas',
    categoria_macro: 'Congelados e refeições prontas',
    onde_guardamos_efetivo: 'Freezer',
    measurement_dimension: 'volume',
    aliases: ['sorvete', 'picole', 'acai'],
    head_patterns: [/\b(?:sorvete|picole|acai)\b/],
    priority: 95,
  },

  // ==================== CARNES, AVES E PESCADOS (COM SEPARAÇÃO ESTRITA BOVINO vs SUÍNO vs AVE vs PESCADO) ====================
  {
    item_key: 'carne moída',
    canonical_id: 'carne_moida',
    produto_generico: 'Carne moída',
    subcategoria_efetiva: 'Carnes bovinas',
    categoria_macro: 'Carnes, aves e pescados',
    onde_guardamos_efetivo: 'Geladeira',
    measurement_dimension: 'mass',
    protein_group: 'bovino',
    aliases: ['carne moida', 'carne moida bovina', 'carne bovina moida', 'carne moida congelada', 'carne moida patinho', 'patinho moido'],
    head_patterns: [/\b(?:carne\s*moida|patinho\s*moido)\b/],
    exclude_patterns: [/\b(?:marmita|lasanha|pastel|escondidinho|molho)\b/],
    priority: 94,
  },
  {
    item_key: 'carne bovina',
    canonical_id: 'carne_bovina',
    produto_generico: 'Carne bovina',
    subcategoria_efetiva: 'Carnes bovinas',
    categoria_macro: 'Carnes, aves e pescados',
    onde_guardamos_efetivo: 'Geladeira',
    measurement_dimension: 'mass',
    protein_group: 'bovino',
    aliases: ['carne bovina', 'patinho', 'alcatra', 'picanha', 'contrafile', 'contra file', 'file mignon', 'acem', 'coxao mole', 'coxao duro', 'maminha', 'fraldinha', 'costela bovina', 'bife', 'bife ancho', 'bife chorizo', 'entrecote', 'lagarto', 'musculo', 'cupim', 'paleta bovina'],
    head_patterns: [/\b(?:carne\s*bovina|patinho|alcatra|picanha|contra\s*file|file\s*mignon|acem|coxao|maminha|fraldinha|costela\s*bovina|bife|ancho|chorizo|entrecote|lagarto|musculo|cupim|paleta\s*bovina)\b/],
    exclude_patterns: [/\b(?:suin[oa]|porco|marmita|lasanha|caldo|tempero|racao)\b/],
    priority: 92,
  },
  {
    item_key: 'carne suína',
    canonical_id: 'carne_suina',
    produto_generico: 'Carne suína',
    subcategoria_efetiva: 'Carnes suínas',
    categoria_macro: 'Carnes, aves e pescados',
    onde_guardamos_efetivo: 'Geladeira',
    measurement_dimension: 'mass',
    protein_group: 'suino',
    aliases: ['carne suina', 'lombo suino', 'bisteca suina', 'bisteca', 'pernil', 'pernil suino', 'costelinha suina', 'file mignon suino', 'porco'],
    head_patterns: [/\b(?:carne\s*suina|lombo\s*suino|bisteca|pernil|costelinha\s*suina|suin[oa]|porco)\b/],
    exclude_patterns: [/\b(?:marmita|lasanha|linguica|presunto|bacon)\b/],
    priority: 94,
  },
  {
    item_key: 'peito de frango',
    canonical_id: 'peito_de_frango',
    produto_generico: 'Peito de frango',
    subcategoria_efetiva: 'Aves',
    categoria_macro: 'Carnes, aves e pescados',
    onde_guardamos_efetivo: 'Geladeira',
    measurement_dimension: 'mass',
    protein_group: 'ave',
    aliases: ['peito de frango', 'peito frango', 'file de peito de frango', 'file peito frango', 'file de frango', 'sassami'],
    head_patterns: [/\b(?:peito\s*(?:de\s*)?frango|file\s*(?:de\s*)?(?:peito\s*(?:de\s*)?)?frango|sassami)\b/],
    exclude_patterns: [/\b(?:marmita|lasanha|nugget|empanado|caldo|pate)\b/],
    priority: 94,
  },
  {
    item_key: 'frango',
    canonical_id: 'frango',
    produto_generico: 'Frango',
    subcategoria_efetiva: 'Aves',
    categoria_macro: 'Carnes, aves e pescados',
    onde_guardamos_efetivo: 'Geladeira',
    measurement_dimension: 'mass',
    protein_group: 'ave',
    aliases: ['frango', 'coxa de frango', 'sobrecoxa', 'coxa e sobrecoxa', 'asa de frango'],
    head_patterns: [/\b(?:frango|sobrecoxa|coxa\s*de\s*frango|asa\s*de\s*frango)\b/],
    exclude_patterns: [/\b(?:marmita|lasanha|nugget|empanado|caldo|tempero|pate|racao)\b/],
    priority: 88,
  },
  {
    item_key: 'camarão',
    canonical_id: 'camarao',
    produto_generico: 'Camarão',
    subcategoria_efetiva: 'Pescados e frutos do mar',
    categoria_macro: 'Carnes, aves e pescados',
    onde_guardamos_efetivo: 'Freezer',
    measurement_dimension: 'mass',
    protein_group: 'pescado',
    aliases: ['camarao', 'camarao cinza', 'camarao rosa', 'camarao descascado', 'camarao congelado'],
    head_patterns: [/\bcamarao\b/],
    priority: 93,
  },
  {
    item_key: 'peixe',
    canonical_id: 'peixe',
    produto_generico: 'Peixe',
    subcategoria_efetiva: 'Pescados e frutos do mar',
    categoria_macro: 'Carnes, aves e pescados',
    onde_guardamos_efetivo: 'Geladeira',
    measurement_dimension: 'mass',
    protein_group: 'pescado',
    aliases: ['peixe', 'salmao', 'tilapia', 'file de tilapia', 'bacalhau', 'merluza', 'pescada'],
    head_patterns: [/\b(?:peixe|salmao|tilapia|bacalhau|merluza|pescada)\b/],
    exclude_patterns: [/\b(?:racao|molho|pate|marmita)\b/],
    priority: 91,
  },
  {
    item_key: 'linguiça',
    canonical_id: 'linguica',
    produto_generico: 'Linguiça',
    subcategoria_efetiva: 'Linguiças e defumados',
    categoria_macro: 'Carnes, aves e pescados',
    onde_guardamos_efetivo: 'Geladeira',
    measurement_dimension: 'mass',
    protein_group: 'embutido',
    aliases: ['linguica', 'linguica toscana', 'linguica calabresa', 'calabresa', 'bacon', 'salsicha'],
    head_patterns: [/\b(?:linguica|calabresa|bacon|salsicha|paio)\b/],
    exclude_patterns: [/\b(?:pizza|biscoito|salgadinho|feijoada)\b/],
    priority: 92,
  },

  // ==================== BEBIDAS ====================
  {
    item_key: 'refrigerante',
    canonical_id: 'refrigerante',
    produto_generico: 'Refrigerante',
    subcategoria_efetiva: 'Refrigerantes',
    categoria_macro: 'Bebidas',
    onde_guardamos_efetivo: 'Despensa/Armário',
    measurement_dimension: 'volume',
    aliases: [
      'refrigerante',
      'refrigerantes',
      'refrigerante cola',
      'refri',
      'refrig',
      'coca',
      'coca cola',
      'coca cola zero',
      'coca zero',
      'pepsi',
      'guarana',
      'guarana antarctica',
      'fanta',
      'sprite',
      'schweppes',
      'tonica',
      'agua tonica',
      'h2oh',
    ],
    head_patterns: [/\b(?:refrigerante|coca\s*cola|coca\s*zero|pepsi|guarana|fanta|sprite|schweppes|agua\s*tonica|tonica|h2oh)\b/],
    priority: 96,
  },
  {
    item_key: 'água de coco',
    canonical_id: 'agua_de_coco',
    produto_generico: 'Água de coco',
    subcategoria_efetiva: 'Água',
    categoria_macro: 'Bebidas',
    onde_guardamos_efetivo: 'Despensa/Armário',
    measurement_dimension: 'volume',
    aliases: ['agua de coco', 'agua coco', 'kero coco'],
    head_patterns: [/\b(?:agua\s*(?:de\s*)?coco|kero\s*coco)\b/],
    priority: 96,
  },
  {
    item_key: 'água mineral',
    canonical_id: 'agua_mineral',
    produto_generico: 'Água mineral',
    subcategoria_efetiva: 'Água',
    categoria_macro: 'Bebidas',
    onde_guardamos_efetivo: 'Despensa/Armário',
    measurement_dimension: 'volume',
    aliases: ['agua', 'agua mineral', 'agua com gas', 'agua sem gas', 'minalba', 'crystal', 'bonafont', 'perrier', 'sao lourenco'],
    head_patterns: [/\b(?:agua\s*(?:mineral|com\s*gas|sem\s*gas)|minalba|bonafont|perrier)\b/, /^agua\b/],
    exclude_patterns: [/\b(?:sanitaria|oxigenada|micelar|coco|tonica|de\s*cheiro)\b/],
    priority: 92,
  },
  {
    item_key: 'chá pronto',
    canonical_id: 'cha_pronto',
    produto_generico: 'Chá pronto',
    subcategoria_efetiva: 'Chás prontos',
    categoria_macro: 'Bebidas',
    onde_guardamos_efetivo: 'Despensa/Armário',
    measurement_dimension: 'volume',
    aliases: ['cha pronto', 'chas prontos', 'cha gelado', 'ice tea', 'icetea', 'nestea', 'matte leao', 'feel good', 'kombucha'],
    head_patterns: [/\b(?:cha\s*(?:pronto|gelado|verde|branco|preto|mate)|ice\s*tea|nestea|matte\s*leao|feel\s*good|kombucha)\b/],
    exclude_patterns: [/\b(?:sache|saquinho|saquinhos|camomila|cidreira|erva\s*doce|boldo)\b/],
    priority: 94,
  },
  {
    item_key: 'suco',
    canonical_id: 'suco',
    produto_generico: 'Suco',
    subcategoria_efetiva: 'Sucos',
    categoria_macro: 'Bebidas',
    onde_guardamos_efetivo: 'Despensa/Armário',
    measurement_dimension: 'volume',
    aliases: [
      'suco',
      'sucos',
      'suco integral',
      'suco natural',
      'nectar',
      'suco de laranja',
      'suco de uva',
      'del valle',
      'natural one',
    ],
    head_patterns: [/\b(?:suco|nectar|del\s*valle|natural\s*one)\b/],
    exclude_patterns: [/\b(?:em\s*po|refresco|tang|clight|mid)\b/],
    priority: 94,
  },
  {
    item_key: 'refresco em pó',
    canonical_id: 'refresco_em_po',
    produto_generico: 'Refresco em pó',
    subcategoria_efetiva: 'Outras bebidas',
    categoria_macro: 'Bebidas',
    onde_guardamos_efetivo: 'Despensa/Armário',
    measurement_dimension: 'mass',
    aliases: ['refresco em po', 'refresco', 'suco em po', 'bebida em po', 'tang', 'clight'],
    head_patterns: [/\b(?:refresco(?:\s*em\s*po)?|suco\s*em\s*po|tang|clight)\b/],
    priority: 95,
  },
  {
    item_key: 'isotônico',
    canonical_id: 'isotonico',
    produto_generico: 'Isotônico',
    subcategoria_efetiva: 'Isotônicos',
    categoria_macro: 'Bebidas',
    onde_guardamos_efetivo: 'Despensa/Armário',
    measurement_dimension: 'volume',
    aliases: ['isotonico', 'isotonicos', 'gatorade', 'powerade'],
    head_patterns: [/\b(?:isotonico|gatorade|powerade)\b/],
    priority: 96,
  },
  {
    item_key: 'energético',
    canonical_id: 'energetico',
    produto_generico: 'Energético',
    subcategoria_efetiva: 'Energéticos',
    categoria_macro: 'Bebidas',
    onde_guardamos_efetivo: 'Despensa/Armário',
    measurement_dimension: 'volume',
    aliases: ['energetico', 'energeticos', 'red bull', 'monster'],
    head_patterns: [/\b(?:energetico|red\s*bull|monster\s*energy)\b/],
    priority: 96,
  },
  {
    item_key: 'cerveja',
    canonical_id: 'cerveja',
    produto_generico: 'Cerveja',
    subcategoria_efetiva: 'Cervejas',
    categoria_macro: 'Bebidas',
    onde_guardamos_efetivo: 'Despensa/Armário',
    measurement_dimension: 'volume',
    aliases: [
      'cerveja',
      'cervejas',
      'cerv',
      'chopp',
      'heineken',
      'amstel',
      'stella',
      'stella artois',
      'budweiser',
      'brahma',
      'skol',
      'corona',
      'spaten',
      'eisenbahn',
      'goose island',
      'goose islan',
      'becks',
      'bohemia',
      'colorado',
      'hoegaarden',
      'blue moon',
      'lagunitas',
      'baden baden',
      'michelob',
      'patagonia',
      'itaipava',
      'devassa',
      'serramalte',
      'imperio',
      'ipa',
      'pilsen',
      'lager',
    ],
    head_patterns: [
      /\b(?:cerveja|chopp|heineken|amstel|stella(?:\s*artois)?|budweiser|brahma|skol|corona|spaten|eisenbahn|goose\s*islan(?:d)?|becks|bohemia|colorado|hoegaarden|blue\s*moon|lagunitas|baden\s*baden|michelob|patagonia|itaipava|devassa|serramalte|imperio|lager|pilsen|ipa)\b/,
    ],
    exclude_patterns: [/\b(?:guarana|tonica|refrigerante|suco|sabao|amaciante|detergente)\b/],
    priority: 96,
  },
  {
    item_key: 'vinho',
    canonical_id: 'vinho',
    produto_generico: 'Vinho',
    subcategoria_efetiva: 'Vinhos',
    categoria_macro: 'Bebidas',
    onde_guardamos_efetivo: 'Despensa/Armário',
    measurement_dimension: 'volume',
    aliases: ['vinho', 'vinhos', 'vinho tinto', 'vinho branco', 'vinho rose', 'espumante', 'prosecco'],
    head_patterns: [/\b(?:vinho|espumante|prosecco|champagne)\b/],
    exclude_patterns: [/\bvinagre\b/],
    priority: 95,
  },
  {
    item_key: 'destilado',
    canonical_id: 'destilado',
    produto_generico: 'Destilado',
    subcategoria_efetiva: 'Destilados',
    categoria_macro: 'Bebidas',
    onde_guardamos_efetivo: 'Despensa/Armário',
    measurement_dimension: 'volume',
    aliases: ['destilado', 'whisky', 'vodka', 'gin', 'cachaca', 'tequila', 'rum', 'licor'],
    head_patterns: [/\b(?:whisky|whiskey|uisque|vodka|gin|cachaca|tequila|rum|licor|destilado)\b/],
    priority: 95,
  },

  // ==================== BISCOITOS E SNACKS vs PÃES (ESTRITAMENTE SEPARADOS; BISCOITO DE ARROZ != BISCOITO DOCE) ====================
  {
    item_key: 'biscoito de arroz',
    canonical_id: 'biscoito_de_arroz',
    produto_generico: 'Biscoito de arroz',
    subcategoria_efetiva: 'Biscoitos e snacks',
    categoria_macro: 'Despensa e mercearia',
    onde_guardamos_efetivo: 'Despensa/Armário',
    measurement_dimension: 'mass',
    aliases: ['biscoito de arroz', 'biscoito arroz', 'bolacha de arroz', 'biscoito de arroz integral'],
    head_patterns: [/\b(?:biscoito|bolacha)\s*(?:de\s*)?arroz\b/],
    priority: 99,
  },
  {
    item_key: 'cookie',
    canonical_id: 'cookie',
    produto_generico: 'Cookie',
    subcategoria_efetiva: 'Biscoitos e snacks',
    categoria_macro: 'Despensa e mercearia',
    onde_guardamos_efetivo: 'Despensa/Armário',
    measurement_dimension: 'mass',
    aliases: ['cookie', 'cookies', 'cookie integral', 'cookies integrais'],
    head_patterns: [/\bcookies?\b/],
    priority: 95,
  },
  {
    item_key: 'biscoito',
    canonical_id: 'biscoito',
    produto_generico: 'Biscoito',
    subcategoria_efetiva: 'Biscoitos e snacks',
    categoria_macro: 'Despensa e mercearia',
    onde_guardamos_efetivo: 'Despensa/Armário',
    measurement_dimension: 'mass',
    aliases: ['biscoito', 'biscoitos', 'biscoito recheado', 'biscoito doce', 'bolacha', 'wafer', 'cracker', 'cream cracker', 'club social', 'oreo'],
    head_patterns: [/\b(?:biscoitos?|bolachas?|wafer|cracker|club\s*social|oreo|passatempo)\b/],
    exclude_patterns: [/\b(?:biscoito|bolacha)\s*(?:de\s*)?arroz\b/],
    priority: 93,
  },
  {
    item_key: 'salgadinho',
    canonical_id: 'salgadinho',
    produto_generico: 'Salgadinho',
    subcategoria_efetiva: 'Biscoitos e snacks',
    categoria_macro: 'Despensa e mercearia',
    onde_guardamos_efetivo: 'Despensa/Armário',
    measurement_dimension: 'mass',
    aliases: ['salgadinho', 'chips', 'batata chips', 'snack', 'doritos', 'ruffles'],
    head_patterns: [/\b(?:salgadinho|batata\s*chips|chips|snack|doritos|ruffles|pringles)\b/],
    priority: 92,
  },
  {
    item_key: 'castanha',
    canonical_id: 'castanha',
    produto_generico: 'Castanha',
    subcategoria_efetiva: 'Biscoitos e snacks',
    categoria_macro: 'Despensa e mercearia',
    onde_guardamos_efetivo: 'Despensa/Armário',
    measurement_dimension: 'mass',
    aliases: ['castanha', 'castanha de caju', 'castanha do para', 'amendoim', 'amendoa', 'nozes', 'mix de nuts'],
    head_patterns: [/\b(?:castanha|amendoim|amendoa|nozes|pistache|nuts)\b/],
    exclude_patterns: [/\b(?:pasta\s*de\s*amendoim|leite\s*de\s*amendoa|chocolate)\b/],
    priority: 88,
  },

  // ==================== PADARIA E CAFÉ DA MANHÃ (CAFÉS E CHÁS | MATINAIS | PÃES) ====================
  {
    item_key: 'café em cápsula',
    canonical_id: 'cafe_em_capsula',
    produto_generico: 'Café em cápsula',
    subcategoria_efetiva: 'Cafés e chás',
    categoria_macro: 'Padaria e café da manhã',
    onde_guardamos_efetivo: 'Despensa/Armário',
    measurement_dimension: 'unit',
    aliases: ['cafe em capsula', 'cafe capsula', 'capsula de cafe', 'capsulas de cafe', 'cafe nespresso', 'cafe dolce gusto'],
    head_patterns: [/\b(?:cafe.*capsula|capsula.*cafe|nespresso|dolce\s*gusto)\b/],
    priority: 97,
  },
  {
    item_key: 'café',
    canonical_id: 'cafe',
    produto_generico: 'Café',
    subcategoria_efetiva: 'Cafés e chás',
    categoria_macro: 'Padaria e café da manhã',
    onde_guardamos_efetivo: 'Despensa/Armário',
    measurement_dimension: 'mass',
    aliases: ['cafe', 'cafe em po', 'cafe torrado', 'cafe torrado e moido', 'cafe moido', 'cafe soluvel', 'cappuccino'],
    head_patterns: [/\b(?:cafe|cappuccino|nescafe|pilao|melitta)\b/],
    exclude_patterns: [/\b(?:capsula|biscoito|bolacha|chocolate)\b/],
    priority: 94,
  },
  {
    item_key: 'chá em sachê',
    canonical_id: 'cha_em_sache',
    produto_generico: 'Chá em sachê',
    subcategoria_efetiva: 'Cafés e chás',
    categoria_macro: 'Padaria e café da manhã',
    onde_guardamos_efetivo: 'Despensa/Armário',
    measurement_dimension: 'unit',
    aliases: ['cha em sache', 'cha sache', 'cha de camomila', 'cha de erva doce', 'cha de cidreira', 'cha de boldo'],
    head_patterns: [/\bcha\b.*\b(?:sache|saquinho|camomila|cidreira|erva\s*doce|boldo|hortela)\b/, /\b(?:camomila|cidreira|erva\s*doce)\b/],
    priority: 94,
  },
  {
    item_key: 'achocolatado',
    canonical_id: 'achocolatado',
    produto_generico: 'Achocolatado',
    subcategoria_efetiva: 'Cafés e chás',
    categoria_macro: 'Padaria e café da manhã',
    onde_guardamos_efetivo: 'Despensa/Armário',
    measurement_dimension: 'mass',
    aliases: ['achocolatado', 'nescau', 'toddy', 'cacau em po'],
    head_patterns: [/\b(?:achocolatado|nescau|toddy|cacau\s*em\s*po)\b/],
    priority: 95,
  },
  {
    item_key: 'granola',
    canonical_id: 'granola',
    produto_generico: 'Granola',
    subcategoria_efetiva: 'Matinais',
    categoria_macro: 'Padaria e café da manhã',
    onde_guardamos_efetivo: 'Despensa/Armário',
    measurement_dimension: 'mass',
    aliases: ['granola', 'granola tradicional', 'granola integral', 'muesli'],
    head_patterns: [/\b(?:granola|muesli)\b/],
    priority: 94,
  },
  {
    item_key: 'aveia',
    canonical_id: 'aveia',
    produto_generico: 'Aveia',
    subcategoria_efetiva: 'Matinais',
    categoria_macro: 'Padaria e café da manhã',
    onde_guardamos_efetivo: 'Despensa/Armário',
    measurement_dimension: 'mass',
    aliases: ['aveia', 'aveia em flocos', 'farelo de aveia', 'farinha de aveia', 'cereal matinal', 'sucrilhos'],
    head_patterns: [/\b(?:aveia|cereal\s*matinal|sucrilhos)\b/],
    exclude_patterns: [/\b(?:biscoito|cookie|leite\s*de\s*aveia)\b/],
    priority: 93,
  },
  {
    item_key: 'geleia',
    canonical_id: 'geleia',
    produto_generico: 'Geleia',
    subcategoria_efetiva: 'Matinais',
    categoria_macro: 'Padaria e café da manhã',
    onde_guardamos_efetivo: 'Despensa/Armário',
    measurement_dimension: 'mass',
    aliases: ['geleia', 'geleia de morango', 'geleia de uva', 'geleia de frutas vermelhas'],
    head_patterns: [/\bgeleia\b/],
    exclude_patterns: [/\bmolho\b/],
    priority: 94,
  },
  {
    item_key: 'mel',
    canonical_id: 'mel',
    produto_generico: 'Mel',
    subcategoria_efetiva: 'Matinais',
    categoria_macro: 'Padaria e café da manhã',
    onde_guardamos_efetivo: 'Despensa/Armário',
    measurement_dimension: 'mass',
    aliases: ['mel', 'mel de abelha', 'mel puro'],
    head_patterns: [/^mel\b/, /\bmel\s*(?:de\s*abelha|puro|organico|silvestre|florada)\b/],
    exclude_patterns: [/\b(?:molho|mostarda|granola|cereal|biscoito|pao|iogurte|sabonete|shampoo)\b/],
    priority: 90,
  },
  {
    item_key: 'pasta de amendoim',
    canonical_id: 'pasta_de_amendoim',
    produto_generico: 'Pasta de amendoim',
    subcategoria_efetiva: 'Matinais',
    categoria_macro: 'Padaria e café da manhã',
    onde_guardamos_efetivo: 'Despensa/Armário',
    measurement_dimension: 'mass',
    aliases: ['pasta de amendoim', 'creme de avela', 'nutella', 'doce de leite'],
    head_patterns: [/\b(?:pasta\s*de\s*amendoim|creme\s*de\s*avela|nutella|doce\s*de\s*leite)\b/],
    priority: 95,
  },
  {
    item_key: 'bolo',
    canonical_id: 'bolo',
    produto_generico: 'Bolo',
    subcategoria_efetiva: 'Matinais',
    categoria_macro: 'Padaria e café da manhã',
    onde_guardamos_efetivo: 'Despensa/Armário',
    measurement_dimension: 'mass',
    aliases: ['bolo', 'bolinho', 'panetone', 'muffin', 'rocambole'],
    head_patterns: [/\b(?:bolo|bolinho|panetone|muffin|rocambole)\b/],
    exclude_patterns: [/\bmistura\s*para\s*bolo\b/],
    priority: 91,
  },
  {
    item_key: 'pão de forma',
    canonical_id: 'pao_de_forma',
    produto_generico: 'Pão de forma',
    subcategoria_efetiva: 'Pães',
    categoria_macro: 'Padaria e café da manhã',
    onde_guardamos_efetivo: 'Despensa/Armário',
    measurement_dimension: 'mass',
    aliases: ['pao de forma', 'pao forma', 'pao integral', 'pao 100 integral', 'pao pullman', 'pao wickbold', 'pao', 'bisnaguinha', 'torrada', 'pao frances', 'brioche', 'baguete', 'croissant', 'ciabatta'],
    head_patterns: [/\b(?:pao\s*(?:de\s*)?forma|pao\s*integral|pao\s*frances|bisnaguinha|brioche|baguete|croissant|ciabatta|torrada|pao)\b/],
    exclude_patterns: [/\b(?:pao\s*(?:de\s*)?queijo|farinha\s*de\s*rosca)\b/],
    priority: 93,
  },

  // ==================== HORTIFRÚTI (VERDURAS E FOLHAS -> GELADEIRA; NUNCA FRUTAS!) ====================
  {
    item_key: 'rúcula',
    canonical_id: 'rucula',
    produto_generico: 'Rúcula',
    subcategoria_efetiva: 'Verduras e folhas',
    categoria_macro: 'Hortifrúti',
    onde_guardamos_efetivo: 'Geladeira',
    measurement_dimension: 'unit',
    aliases: ['rucula', 'rucula hidroponica', 'rucula organica', 'rucula selecionada', 'baby rucula'],
    head_patterns: [/\brucula\b/],
    priority: 95,
  },
  {
    item_key: 'alface',
    canonical_id: 'alface',
    produto_generico: 'Alface',
    subcategoria_efetiva: 'Verduras e folhas',
    categoria_macro: 'Hortifrúti',
    onde_guardamos_efetivo: 'Geladeira',
    measurement_dimension: 'unit',
    aliases: ['alface', 'alface americana', 'alface crespa', 'alface lisa', 'alface roxa'],
    head_patterns: [/\balface\b/],
    priority: 95,
  },
  {
    item_key: 'couve',
    canonical_id: 'couve',
    produto_generico: 'Couve',
    subcategoria_efetiva: 'Verduras e folhas',
    categoria_macro: 'Hortifrúti',
    onde_guardamos_efetivo: 'Geladeira',
    measurement_dimension: 'unit',
    aliases: ['couve', 'couve manteiga', 'couve flor'],
    head_patterns: [/\bcouve\b/],
    priority: 94,
  },
  {
    item_key: 'espinafre',
    canonical_id: 'espinafre',
    produto_generico: 'Espinafre',
    subcategoria_efetiva: 'Verduras e folhas',
    categoria_macro: 'Hortifrúti',
    onde_guardamos_efetivo: 'Geladeira',
    measurement_dimension: 'unit',
    aliases: ['espinafre', 'agriao', 'acelga', 'repolho', 'chicoria', 'brocolis', 'salada'],
    head_patterns: [/\b(?:espinafre|agriao|acelga|repolho|chicoria|brocolis|salada)\b/],
    exclude_patterns: [/\b(?:molho|congelad[oa]|marmita)\b/],
    priority: 93,
  },
  {
    item_key: 'cheiro-verde',
    canonical_id: 'cheiro_verde',
    produto_generico: 'Cheiro-verde',
    subcategoria_efetiva: 'Temperos frescos',
    categoria_macro: 'Hortifrúti',
    onde_guardamos_efetivo: 'Geladeira',
    measurement_dimension: 'unit',
    aliases: ['cheiro verde', 'salsinha', 'cebolinha', 'coentro', 'manjericao', 'alecrim', 'hortela', 'tomilho'],
    head_patterns: [/\b(?:cheiro\s*verde|salsinha|cebolinha|coentro|manjericao|alecrim|hortela|tomilho)\b/],
    exclude_patterns: [/\b(?:molho|cha|biscoito|tempero\s*seco)\b/],
    priority: 91,
  },
  {
    item_key: 'banana',
    canonical_id: 'banana',
    produto_generico: 'Banana',
    subcategoria_efetiva: 'Frutas',
    categoria_macro: 'Hortifrúti',
    onde_guardamos_efetivo: 'Bancada/Fruteira',
    measurement_dimension: 'mass',
    aliases: ['banana', 'banana nanica', 'banana prata', 'banana maca', 'banana da terra'],
    head_patterns: [/\bbanana\b/],
    exclude_patterns: [/\b(?:iogurte|vitamina|doce|bolo|chips|cereal|granola)\b/],
    priority: 90,
  },
  {
    item_key: 'limão',
    canonical_id: 'limao',
    produto_generico: 'Limão',
    subcategoria_efetiva: 'Frutas',
    categoria_macro: 'Hortifrúti',
    onde_guardamos_efetivo: 'Geladeira',
    measurement_dimension: 'mass',
    aliases: ['limao', 'limoes', 'limao tahiti', 'limao taiti', 'limao siciliano'],
    head_patterns: [/\blimao\b|\blimoes\b/],
    exclude_patterns: [/\b(?:detergente|limpador|desinfetante|veja|ype|refrigerante|suco|cha|isotonico|gatorade|biscoito|bolo|sorvete|torta)\b/],
    priority: 89,
  },
  {
    item_key: 'maçã',
    canonical_id: 'maca',
    produto_generico: 'Maçã',
    subcategoria_efetiva: 'Frutas',
    categoria_macro: 'Hortifrúti',
    onde_guardamos_efetivo: 'Geladeira',
    measurement_dimension: 'mass',
    aliases: ['maca', 'maca gala', 'maca fuji', 'maca verde'],
    head_patterns: [/\bmaca\b/],
    exclude_patterns: [/\b(?:vinagre|suco|banana|cha|torta|bolo)\b/],
    priority: 88,
  },
  {
    item_key: 'laranja',
    canonical_id: 'laranja',
    produto_generico: 'Laranja',
    subcategoria_efetiva: 'Frutas',
    categoria_macro: 'Hortifrúti',
    onde_guardamos_efetivo: 'Bancada/Fruteira',
    measurement_dimension: 'mass',
    aliases: ['laranja', 'laranja pera', 'laranja lima', 'laranja bahia'],
    head_patterns: [/\blaranja\b/],
    exclude_patterns: [/\b(?:suco|refrigerante|fanta|cha|bolo|biscoito|geleia)\b/],
    priority: 88,
  },
  {
    item_key: 'morango',
    canonical_id: 'morango',
    produto_generico: 'Morango',
    subcategoria_efetiva: 'Frutas',
    categoria_macro: 'Hortifrúti',
    onde_guardamos_efetivo: 'Geladeira',
    measurement_dimension: 'mass',
    aliases: ['morango', 'morangos', 'uva', 'mirtilo', 'framboesa', 'amora', 'kiwi'],
    head_patterns: [/\b(?:morangos?|uvas?|mirtilo|framboesa|amora|kiwi)\b/],
    exclude_patterns: [/\b(?:iogurte|geleia|suco|congelad[oa]|biscoito|bolacha|chocolate|sorvete|leite|bebida)\b/],
    priority: 88,
  },
  {
    item_key: 'abacate',
    canonical_id: 'abacate',
    produto_generico: 'Abacate',
    subcategoria_efetiva: 'Frutas',
    categoria_macro: 'Hortifrúti',
    onde_guardamos_efetivo: 'Bancada/Fruteira',
    measurement_dimension: 'mass',
    aliases: ['abacate', 'avocado', 'mamao', 'manga', 'abacaxi', 'melancia', 'melao', 'pera', 'goiaba', 'tangerina', 'mexerica', 'maracuja'],
    head_patterns: [/\b(?:abacate|avocado|mamao|manga|abacaxi|melancia|melao|pera|goiaba|tangerina|mexerica|maracuja)\b/],
    exclude_patterns: [/\b(?:suco|iogurte|geleia|cha|sorvete|polpa|shampoo|sabonete)\b/],
    priority: 88,
  },
  {
    item_key: 'cebola',
    canonical_id: 'cebola',
    produto_generico: 'Cebola',
    subcategoria_efetiva: 'Legumes e raízes',
    categoria_macro: 'Hortifrúti',
    onde_guardamos_efetivo: 'Bancada/Fruteira',
    measurement_dimension: 'mass',
    aliases: ['cebola', 'cebola nacional', 'cebola roxa', 'cebola branca'],
    head_patterns: [/\bcebola\b/],
    exclude_patterns: [/\b(?:homus|hummus|pate|molho|salgadinho|biscoito|creme|sopa|tempero|farofa|aneis)\b/],
    priority: 86,
  },
  {
    item_key: 'tomate',
    canonical_id: 'tomate',
    produto_generico: 'Tomate',
    subcategoria_efetiva: 'Legumes e raízes',
    categoria_macro: 'Hortifrúti',
    onde_guardamos_efetivo: 'Bancada/Fruteira',
    measurement_dimension: 'mass',
    aliases: ['tomate', 'tomate italiano', 'tomate carmen', 'tomate cereja', 'tomate grape'],
    head_patterns: [/\btomate\b/],
    exclude_patterns: [/\b(?:pelado|molho|extrato|passata|seco|suco|ketchup)\b/],
    priority: 86,
  },
  {
    item_key: 'batata',
    canonical_id: 'batata',
    produto_generico: 'Batata',
    subcategoria_efetiva: 'Legumes e raízes',
    categoria_macro: 'Hortifrúti',
    onde_guardamos_efetivo: 'Bancada/Fruteira',
    measurement_dimension: 'mass',
    aliases: ['batata', 'batata lavada', 'batata inglesa', 'batata doce', 'alho', 'mandioca', 'inhame', 'abobora'],
    head_patterns: [/\b(?:batata|alho|mandioca|inhame|abobora)\b/],
    exclude_patterns: [/\b(?:chips|palha|congelad[oa]|palito|pao|molho|tempero|salgadinho)\b/],
    priority: 86,
  },
  {
    item_key: 'cenoura',
    canonical_id: 'cenoura',
    produto_generico: 'Cenoura',
    subcategoria_efetiva: 'Legumes e raízes',
    categoria_macro: 'Hortifrúti',
    onde_guardamos_efetivo: 'Geladeira',
    measurement_dimension: 'mass',
    aliases: ['cenoura', 'abobrinha', 'berinjela', 'pimentao', 'pepino', 'chuchu', 'beterraba', 'vagem', 'quiabo', 'cogumelo'],
    head_patterns: [/\b(?:cenoura|abobrinha|berinjela|pimentao|pepino|chuchu|beterraba|vagem|quiabo|cogumelo)\b/],
    exclude_patterns: [/\b(?:bolo|suco|pasta|babaganuche|conserva)\b/],
    priority: 86,
  },

  // ==================== DESPENSA E MERCEARIA ====================
  {
    item_key: 'arroz',
    canonical_id: 'arroz',
    produto_generico: 'Arroz',
    subcategoria_efetiva: 'Grãos e cereais',
    categoria_macro: 'Despensa e mercearia',
    onde_guardamos_efetivo: 'Despensa/Armário',
    measurement_dimension: 'mass',
    aliases: ['arroz', 'arroz branco', 'arroz integral', 'arroz parboilizado', 'arroz tipo 1', 'arroz arboreo'],
    head_patterns: [/\barroz\b/],
    exclude_patterns: [/\b(?:biscoito|bolacha|farinha|vinagre|bebida|leite|marmita)\b/],
    priority: 89,
  },
  {
    item_key: 'feijão',
    canonical_id: 'feijao',
    produto_generico: 'Feijão',
    subcategoria_efetiva: 'Grãos e cereais',
    categoria_macro: 'Despensa e mercearia',
    onde_guardamos_efetivo: 'Despensa/Armário',
    measurement_dimension: 'mass',
    aliases: ['feijao', 'feijao carioca', 'feijao preto', 'feijao fradinho', 'lentilha', 'grao de bico', 'quinoa'],
    head_patterns: [/\b(?:feijao|lentilha|grao\s*de\s*bico|quinoa)\b/],
    exclude_patterns: [/\b(?:homus|pasta|marmita|salada)\b/],
    priority: 89,
  },
  {
    item_key: 'macarrão',
    canonical_id: 'macarrao',
    produto_generico: 'Macarrão',
    subcategoria_efetiva: 'Massas',
    categoria_macro: 'Despensa e mercearia',
    onde_guardamos_efetivo: 'Despensa/Armário',
    measurement_dimension: 'mass',
    aliases: ['macarrao', 'espaguete', 'spaghetti', 'penne', 'fusilli', 'talharim', 'rigatoni', 'massa', 'massa grano duro'],
    head_patterns: [/\b(?:macarrao|espaguete|spaghetti|penne|fusilli|talharim|rigatoni|massa\s*(?:seca|artesanal|italiana|grano\s*duro))\b/],
    exclude_patterns: [/\b(?:marmita|lasanha|molho)\b/],
    priority: 92,
  },
  {
    item_key: 'farinha',
    canonical_id: 'farinha',
    produto_generico: 'Farinha',
    subcategoria_efetiva: 'Farinhas',
    categoria_macro: 'Despensa e mercearia',
    onde_guardamos_efetivo: 'Despensa/Armário',
    measurement_dimension: 'mass',
    aliases: ['farinha', 'farinha de trigo', 'farinha de mandioca', 'polvilho', 'fuba', 'amido de milho', 'tapioca', 'fermento'],
    head_patterns: [/\b(?:farinha|polvilho|fuba|amido\s*de\s*milho|maizena|tapioca|fermento)\b/],
    priority: 91,
  },
  {
    item_key: 'azeite',
    canonical_id: 'azeite',
    produto_generico: 'Azeite',
    subcategoria_efetiva: 'Óleos e azeites',
    categoria_macro: 'Despensa e mercearia',
    onde_guardamos_efetivo: 'Despensa/Armário',
    measurement_dimension: 'volume',
    aliases: [
      'azeite',
      'azeite de oliva',
      'azeite extra virgem',
      'azeite extravirgem',
      'azeite de oliva extra virgem',
      'azeite de oliva extravirgem',
    ],
    head_patterns: [/\bazeite\b/],
    priority: 94,
  },
  {
    item_key: 'óleo',
    canonical_id: 'oleo',
    produto_generico: 'Óleo',
    subcategoria_efetiva: 'Óleos e azeites',
    categoria_macro: 'Despensa e mercearia',
    onde_guardamos_efetivo: 'Despensa/Armário',
    measurement_dimension: 'volume',
    aliases: ['oleo', 'oleo de soja', 'oleo de canola', 'oleo de girassol', 'oleo de milho', 'oleo de coco'],
    head_patterns: [/\boleo\b/],
    exclude_patterns: [/\b(?:atum|sardinha|corporal|capilar|cabelo|essencial)\b/],
    priority: 90,
  },
  {
    item_key: 'açúcar',
    canonical_id: 'acucar',
    produto_generico: 'Açúcar',
    subcategoria_efetiva: 'Açúcar e adoçantes',
    categoria_macro: 'Despensa e mercearia',
    onde_guardamos_efetivo: 'Despensa/Armário',
    measurement_dimension: 'mass',
    aliases: ['acucar', 'acucar refinado', 'acucar cristal', 'acucar demerara', 'acucar mascavo'],
    head_patterns: [/^acucar\b/, /\bacucar\s*(?:refinado|cristal|demerara|mascavo|organico|uniao|guarani)\b/],
    exclude_patterns: [/\b(?:sem\s*acucar|zero\s*acucar|refrigerante|suco|iogurte|biscoito|chocolate|geleia)\b/],
    priority: 91,
  },
  {
    item_key: 'adoçante',
    canonical_id: 'adocante',
    produto_generico: 'Adoçante',
    subcategoria_efetiva: 'Açúcar e adoçantes',
    categoria_macro: 'Despensa e mercearia',
    onde_guardamos_efetivo: 'Despensa/Armário',
    measurement_dimension: 'volume',
    aliases: ['adocante', 'stevia', 'xilitol', 'eritritol'],
    head_patterns: [/\b(?:adocante|stevia|xilitol|eritritol)\b/],
    priority: 92,
  },
  {
    item_key: 'chocolate',
    canonical_id: 'chocolate',
    produto_generico: 'Chocolate',
    subcategoria_efetiva: 'Doces e chocolates',
    categoria_macro: 'Despensa e mercearia',
    onde_guardamos_efetivo: 'Despensa/Armário',
    measurement_dimension: 'mass',
    aliases: ['chocolate', 'chocolate ao leite', 'chocolate meio amargo', 'chocolate amargo', 'bombom', 'goiabada', 'pacoca'],
    head_patterns: [/\b(?:chocolate|bombom|goiabada|pacoca|kit\s*kat|lindt)\b/],
    exclude_patterns: [/\b(?:biscoito|bolacha|cookie|bolo|iogurte|leite\s*com\s*chocolate|achocolatado|sorvete)\b/],
    priority: 92,
  },

  // ==================== OUTROS ====================
  {
    item_key: 'ração',
    canonical_id: 'racao',
    produto_generico: 'Ração',
    subcategoria_efetiva: 'Pet',
    categoria_macro: 'Outros',
    onde_guardamos_efetivo: 'Área de serviço',
    measurement_dimension: 'mass',
    aliases: ['racao', 'petisco pet', 'areia sanitaria', 'tapete higienico'],
    head_patterns: [/\b(?:racao|areia\s*sanitaria|tapete\s*higienico|whiskas|pedigree)\b/],
    priority: 95,
  },
];

// Indexação 1:1 estrita por `item_key` e por alias normalizado
export const CANONICAL_TAXONOMY_BY_ITEM_KEY = new Map<string, CanonicalTaxonomyMasterEntry>();
const MASTER_BY_ASCII_KEY = new Map<string, CanonicalTaxonomyMasterEntry>();
const MASTER_BY_ALIAS = new Map<string, CanonicalTaxonomyMasterEntry>();

for (const entry of CANONICAL_TAXONOMY_MASTER_TABLE) {
  const normKey = normalizeItemName(entry.item_key);
  if (CANONICAL_TAXONOMY_BY_ITEM_KEY.has(normKey)) {
    throw new Error(`Chave canônica duplicada na Tabela Mestra: "${normKey}"`);
  }
  CANONICAL_TAXONOMY_BY_ITEM_KEY.set(normKey, entry);
  MASTER_BY_ASCII_KEY.set(asciiNorm(entry.item_key), entry);
  MASTER_BY_ALIAS.set(asciiNorm(entry.item_key), entry);
  MASTER_BY_ALIAS.set(asciiNorm(entry.produto_generico), entry);
  for (const alias of entry.aliases) {
    const a = asciiNorm(alias);
    if (a && !MASTER_BY_ALIAS.has(a)) {
      MASTER_BY_ALIAS.set(a, entry);
    }
  }
}

const SORTED_MASTER_ENTRIES = [...CANONICAL_TAXONOMY_MASTER_TABLE].sort(
  (a, b) => (b.priority || 50) - (a.priority || 50)
);

/**
 * Busca a entrada 1:1 na Tabela Mestra Canônica por `item_key`, nome genérico ou alias.
 */
export function lookupCanonicalMasterEntry(
  rawNameOrKey?: string | null
): CanonicalTaxonomyMasterEntry | null {
  const norm = asciiNorm(rawNameOrKey);
  if (!norm || norm === 'nao classificado') return null;
  return MASTER_BY_ASCII_KEY.get(norm) || MASTER_BY_ALIAS.get(norm) || null;
}

/**
 * Aplica aliases canônicos ANTES de gerar `item_key` para impedir fragmentação de histórico
 * (ex.: "muçarela" -> "queijo muçarela", "coca cola zero" -> "refrigerante",
 * "biscoito de arroz" mantido distinto de "biscoito").
 */
export function normalizeCanonicalItemKey(
  rawGenericOrDesc: string
): {
  itemKey: string;
  produtoGenerico: string;
  masterEntry: CanonicalTaxonomyMasterEntry | null;
  wasAliased: boolean;
} {
  const trimmed = String(rawGenericOrDesc || '').trim();
  if (!trimmed || trimmed === 'Não classificado') {
    return {
      itemKey: '',
      produtoGenerico: 'Não classificado',
      masterEntry: null,
      wasAliased: false,
    };
  }

  const direct = lookupCanonicalMasterEntry(trimmed);
  if (direct) {
    const rawKey = normalizeItemName(trimmed);
    const canonicalKey = normalizeItemName(direct.item_key);
    return {
      itemKey: canonicalKey,
      produtoGenerico: direct.produto_generico,
      masterEntry: direct,
      wasAliased: rawKey !== canonicalKey,
    };
  }

  const expanded = expandUniversalNfceAbbreviations(trimmed);
  const expandedDirect = lookupCanonicalMasterEntry(expanded);
  if (expandedDirect) {
    const rawKey = normalizeItemName(trimmed);
    const canonicalKey = normalizeItemName(expandedDirect.item_key);
    return {
      itemKey: canonicalKey,
      produtoGenerico: expandedDirect.produto_generico,
      masterEntry: expandedDirect,
      wasAliased: rawKey !== canonicalKey,
    };
  }

  return {
    itemKey: normalizeItemName(trimmed),
    produtoGenerico: trimmed,
    masterEntry: null,
    wasAliased: false,
  };
}

/**
 * Infere dimensão física de medida (`mass` | `volume` | `unit`) a partir do texto do produto
 * e/ou unidade comercial.
 */
export function inferMeasurementDimension(
  text?: string | null,
  rawUnit?: string | null,
  fallbackDimension: MeasurementDimension = 'unit'
): MeasurementDimension {
  const unitClean = String(rawUnit || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z]/g, '');

  if (['KG', 'G', 'GR', 'MG', 'KILO', 'QUILO'].includes(unitClean)) {
    return 'mass';
  }
  if (['L', 'LT', 'LTS', 'ML', 'LITRO', 'LITROS'].includes(unitClean)) {
    return 'volume';
  }

  const normText = String(text || '').toLowerCase();
  if (normText) {
    // Check explicit numeric measure in product name (e.g. "350ml", "1,5L", "500g", "1kg")
    const volMatch = normText.match(/\b\d+(?:[.,]\d+)?\s*(?:ml|litros?|lt|l)\b/i);
    const massMatch = normText.match(/\b\d+(?:[.,]\d+)?\s*(?:kg|gr|g|mg)\b/i);
    if (volMatch && !massMatch) return 'volume';
    if (massMatch && !volMatch) return 'mass';
    if (/\b(?:kg|quilo)\b/i.test(normText)) return 'mass';
  }

  return fallbackDimension;
}

/**
 * Detecta siglas/códigos crípticos sem identificação universal (ex.: "VH CONQUEST 750ML", "PD 4481")
 * para encaminhar à fila de curadoria com sugestão opcional sem classificar cegamente com alta confiança.
 */
function detectCrypticCuradoriaHint(rawOriginal: string, expandedText: string): {
  isCryptic: boolean;
  sugestaoCuradoria: string | null;
  motivo: string | null;
} {
  const origNorm = asciiNorm(rawOriginal);
  const expNorm = asciiNorm(expandedText);
  if (!origNorm) {
    return {
      isCryptic: true,
      sugestaoCuradoria: null,
      motivo: 'Descrição vazia ou ausente; enviado para fila de curadoria.',
    };
  }

  const tokens = origNorm.split(' ').filter(Boolean);
  const firstToken = tokens[0] || '';

  // Ex.: "VH CONQUEST 750ML" -> sigla ambígua "VH" com garrafa 750ml -> sugere "Vinho" para curadoria
  if (/^vh$/.test(firstToken) && /\b(?:750\s*ml|375\s*ml|187\s*ml|1\s*l|tinto|branco|rose|cabernet|malbec|merlot|carmenere|syrah|sauvignon|chardonnay|pinot)\b/i.test(origNorm)) {
    return {
      isCryptic: true,
      sugestaoCuradoria: 'Vinho',
      motivo: 'Sigla de cupom não universal ("VH") detectada; sugerido "Vinho" para confirmação na fila de curadoria.',
    };
  }

  // Sigla curta de 1-2 letras no início sem expansão conhecida no dicionário universal
  if (
    firstToken.length <= 2 &&
    expNorm === origNorm &&
    !/^(?:de|da|do|la|el|ok)$/.test(firstToken)
  ) {
    return {
      isCryptic: true,
      sugestaoCuradoria: /\b750\s*ml\b/i.test(origNorm) ? 'Vinho' : null,
      motivo: `Sigla ou código curto sem identificação universal ("${firstToken.toUpperCase()}"); enviado para fila de curadoria.`,
    };
  }

  // Apenas números/códigos ou palavras genéricas sem substantivo
  const alphaTokens = tokens.filter((t) => /[a-z]{3,}/.test(t) && !/^\d+(?:g|kg|ml|l|un)$/.test(t));
  if (alphaTokens.length === 0) {
    return {
      isCryptic: true,
      sugestaoCuradoria: null,
      motivo: 'Descrição composta apenas por código/medida sem substantivo identificável.',
    };
  }

  return { isCryptic: false, sugestaoCuradoria: null, motivo: null };
}

/**
 * Classificação estruturada via GPC / NCM oficial do catálogo GTIN (Precedência B).
 */
function matchFromCatalogGpcOrNcm(
  catalogMatch: CatalogTaxonomyMatchInput
): CanonicalTaxonomyMasterEntry | null {
  const gpcText = asciiNorm(
    [catalogMatch.gpcDescription, catalogMatch.gpc, catalogMatch.ncmDescription, catalogMatch.cosmosDescription]
      .filter(Boolean)
      .join(' ')
  );
  const ncmDigits = String(catalogMatch.ncmCode || catalogMatch.ncm || '').replace(/\D/g, '');

  // 1. Try direct canonical match on Cosmos description / GPC using nucleus
  if (catalogMatch.cosmosDescription) {
    const exp = expandUniversalNfceAbbreviations(catalogMatch.cosmosDescription);
    const match = matchMasterBySemanticNucleus(exp);
    if (match) return match;
  }

  // 2. Structured GPC mapping
  if (gpcText) {
    const gpcRules: Array<{ rx: RegExp; itemKey: string }> = [
      { rx: /\b(?:refrigerante|bebidas?\s*carbonatad|soft\s*drink)/, itemKey: 'refrigerante' },
      { rx: /\b(?:agua\s*de\s*coco)/, itemKey: 'água de coco' },
      { rx: /\b(?:agua\s*mineral|agua\s*engarrafada)/, itemKey: 'água mineral' },
      { rx: /\b(?:isotonico|bebidas?\s*esportiv)/, itemKey: 'isotônico' },
      { rx: /\b(?:energetico|energy\s*drink)/, itemKey: 'energético' },
      { rx: /\b(?:cerveja|chopp)/, itemKey: 'cerveja' },
      { rx: /\b(?:vinho|espumante)/, itemKey: 'vinho' },
      { rx: /\b(?:cream\s*cheese)/, itemKey: 'cream cheese' },
      { rx: /\b(?:requeijao)/, itemKey: 'requeijão' },
      { rx: /\b(?:creme\s*de\s*leite)/, itemKey: 'creme de leite' },
      { rx: /\b(?:leite\s*condensado)/, itemKey: 'leite condensado' },
      { rx: /\b(?:iogurte|leite\s*fermentado)/, itemKey: 'iogurte' },
      { rx: /\b(?:mucarela|mussarela|mozzarella)/, itemKey: 'queijo muçarela' },
      { rx: /\b(?:parmesao)/, itemKey: 'queijo parmesão' },
      { rx: /\b(?:queijo)/, itemKey: 'queijo' },
      { rx: /\b(?:manteiga)/, itemKey: 'manteiga' },
      { rx: /\b(?:margarina)/, itemKey: 'margarina' },
      { rx: /\b(?:homus|hummus)/, itemKey: 'homus' },
      { rx: /\b(?:pate|antepasto)/, itemKey: 'patê' },
      { rx: /\b(?:presunto|frios|embutido)/, itemKey: 'presunto' },
      { rx: /\b(?:molho.*mostarda.*mel)/, itemKey: 'molho de mostarda e mel' },
      { rx: /\b(?:molho\s*de\s*tomate)/, itemKey: 'molho de tomate' },
      { rx: /\b(?:molho|condimento|tempero)/, itemKey: 'molho' },
      { rx: /\b(?:biscoito\s*de\s*arroz)/, itemKey: 'biscoito de arroz' },
      { rx: /\b(?:biscoito|bolacha|cracker|wafer)/, itemKey: 'biscoito' },
      { rx: /\b(?:pao|paes|padaria)/, itemKey: 'pão de forma' },
      { rx: /\b(?:cafe.*capsula)/, itemKey: 'café em cápsula' },
      { rx: /\b(?:cafe)/, itemKey: 'café' },
      { rx: /\b(?:detergente.*louca|lava\s*louca)/, itemKey: 'detergente' },
      { rx: /\b(?:sabao\s*liquido|lava\s*roupas)/, itemKey: 'sabão líquido' },
      { rx: /\b(?:amaciante)/, itemKey: 'amaciante' },
      { rx: /\b(?:limpador|multiuso)/, itemKey: 'limpador multiuso' },
      { rx: /\b(?:papel\s*higienico)/, itemKey: 'papel higiênico' },
      { rx: /\b(?:creme\s*dental)/, itemKey: 'creme dental' },
      { rx: /\b(?:shampoo)/, itemKey: 'shampoo' },
      { rx: /\b(?:rucula)/, itemKey: 'rúcula' },
      { rx: /\b(?:alface)/, itemKey: 'alface' },
      { rx: /\b(?:carne\s*suina|suino)/, itemKey: 'carne suína' },
      { rx: /\b(?:carne\s*bovina|bovino)/, itemKey: 'carne bovina' },
      { rx: /\b(?:marmita|refeicao\s*pronta)/, itemKey: 'marmita pronta' },
    ];
    for (const rule of gpcRules) {
      if (rule.rx.test(gpcText)) {
        return lookupCanonicalMasterEntry(rule.itemKey);
      }
    }
  }

  // 3. High-signal Brazilian NCM 4-digit prefixes
  if (ncmDigits.length >= 4) {
    const p4 = ncmDigits.slice(0, 4);
    const ncmMap: Record<string, string> = {
      '2202': 'refrigerante',
      '2203': 'cerveja',
      '2204': 'vinho',
      '0901': 'café',
      '1509': 'azeite',
      '2103': 'molho',
      '0403': 'iogurte',
      '0405': 'manteiga',
      '0406': 'queijo',
      '0407': 'ovos',
      '1006': 'arroz',
      '0713': 'feijão',
      '1902': 'macarrão',
      '1806': 'chocolate',
      '3306': 'creme dental',
      '4818': 'papel higiênico',
    };
    if (ncmMap[p4]) {
      return lookupCanonicalMasterEntry(ncmMap[p4]);
    }
  }

  return null;
}

/**
 * Núcleo Semântico (Precedência C):
 * Avalia PRIMEIRO a Zona-Núcleo (tokens antes de "com"/"c/"/"sabor"/etc.) e padrões compostos
 * explícitos de núcleo+modificador, só recorrendo à descrição completa quando nenhum substantivo
 * nuclear casou, impedindo que sabores/ingredientes secundários sequestrem a categoria!
 */
function matchMasterBySemanticNucleus(expandedText: string): CanonicalTaxonomyMasterEntry | null {
  const { headText, fullNormalized } = extractSemanticNucleus(expandedText);
  if (!fullNormalized) return null;

  // Pass 1: Compound patterns where nucleus + specific modifier define a dedicated canonical item
  // (e.g., "molho ... mostarda ... mel" -> "molho de mostarda e mel")
  for (const entry of SORTED_MASTER_ENTRIES) {
    if (!entry.compound_patterns || entry.compound_patterns.length === 0) continue;
    if (entry.exclude_patterns?.some((rx) => rx.test(fullNormalized))) continue;
    const headOk = entry.head_patterns.some((rx) => rx.test(headText || fullNormalized));
    const compoundOk = entry.compound_patterns.some((rx) => rx.test(fullNormalized));
    if (headOk && compoundOk) {
      return entry;
    }
  }

  // Pass 2: Match strictly on Head Zone (first relevant tokens before "com"/"c/"/"sabor")
  // Prefer earliest token position in the head zone (left-most substantive noun wins!),
  // breaking ties by priority.
  if (headText) {
    let bestHeadMatch: { entry: CanonicalTaxonomyMasterEntry; pos: number; priority: number } | null = null;
    for (const entry of SORTED_MASTER_ENTRIES) {
      // Entries that require a compound modifier (e.g., "molho de mostarda e mel") are ONLY eligible in Pass 1
      if (entry.compound_patterns && entry.compound_patterns.length > 0) continue;
      if (entry.exclude_patterns?.some((rx) => rx.test(headText))) continue;
      for (const rx of entry.head_patterns) {
        const m = rx.exec(headText);
        if (!m) continue;
        // Ensure exclude_patterns don't fire on fullNormalized for cases like "tomate pelado" vs "tomate"
        if (entry.exclude_patterns?.some((ex) => ex.test(fullNormalized))) continue;
        const pos = m.index;
        const prio = entry.priority || 50;
        if (
          !bestHeadMatch ||
          pos < bestHeadMatch.pos ||
          (pos === bestHeadMatch.pos && prio > bestHeadMatch.priority)
        ) {
          bestHeadMatch = { entry, pos, priority: prio };
        }
      }
    }
    if (bestHeadMatch) {
      return bestHeadMatch.entry;
    }
  }

  // Pass 3: Fallback over fullNormalized ONLY if nothing matched the Head Zone
  for (const entry of SORTED_MASTER_ENTRIES) {
    if (entry.compound_patterns && entry.compound_patterns.length > 0) continue;
    if (entry.exclude_patterns?.some((rx) => rx.test(fullNormalized))) continue;
    if (entry.head_patterns.some((rx) => rx.test(fullNormalized))) {
      return entry;
    }
  }

  return null;
}

function normalizeLocalForTaxonomy(
  rawOnde?: string | null,
  fallback: LocalArmazenamentoOficial = 'Despensa/Armário'
): LocalArmazenamentoOficial {
  const n = asciiNorm(rawOnde);
  if (!n || n === 'nao classificado' || n === 'nao identificado') return fallback;
  if (n === 'geladeira' || n === 'refrigerador' || n === 'refrigerado') return 'Geladeira';
  if (n === 'freezer' || n === 'congelador' || n === 'congelado' || n === 'congelados') return 'Freezer';
  if (n === 'despensa' || n === 'despensa armario' || n === 'armario' || n === 'mercearia' || n === 'bebidas') {
    return 'Despensa/Armário';
  }
  if (n === 'bancada' || n === 'fruteira' || n === 'bancada fruteira') return 'Bancada/Fruteira';
  if (n === 'area de servico' || n === 'lavanderia' || n === 'limpeza da casa' || n === 'limpeza') {
    return 'Área de serviço';
  }
  if (n === 'banheiro' || n === 'higiene') return 'Banheiro';
  if (n === 'outro' || n === 'outros') return 'Outro';
  return fallback;
}

/**
 * Tabela canônica de rótulos legíveis para a 5ª camada intermediária (`product_type_key` -> `product_type_label`).
 */
export const CANONICAL_PRODUCT_TYPE_LABELS: Readonly<Record<string, string>> = {
  // Carne bovina
  carne_bovina__file_mignon: 'Filé mignon',
  carne_bovina__patinho_moida: 'Patinho / Carne moída',
  carne_bovina__hamburguer: 'Hambúrguer bovino',
  carne_bovina__cortes_gerais: 'Cortes bovinos gerais',
  ave__hamburguer_frango: 'Hambúrguer de frango',
  vegetal__hamburguer_vegetal: 'Hambúrguer vegetal',
  // Queijos e laticínios
  queijo__minas_frescal: 'Queijo minas frescal',
  queijo__minas_padrao: 'Queijo minas padrão',
  queijo__mucarela_fatiado: 'Queijo muçarela fatiado',
  queijo__mucarela_bufala: 'Queijo muçarela de búfala',
  queijo__mucarela_peca: 'Queijo muçarela em peça/ralado',
  queijo__parmesao_ralado: 'Queijo parmesão ralado',
  queijo__parmesao_peca: 'Queijo parmesão em peça',
  queijo__cream_cheese: 'Cream cheese',
  queijo__creme_de_ricota: 'Creme de ricota',
  queijo__prato: 'Queijo prato',
  queijo__requeijao: 'Requeijão',
  queijo__cottage: 'Queijo cottage',
  queijo__ricota_fresca: 'Ricota fresca',
  queijo__outros: 'Queijo',
  // Cafés
  cafe__capsula: 'Café em cápsula',
  cafe__torrado_moido: 'Café torrado/moído',
  cafe__soluvel: 'Café solúvel',
  // Cervejas
  cerveja__lata_long_neck: 'Cerveja lata/long neck',
  cerveja__sem_alcool: 'Cerveja sem álcool',
  cerveja__garrafa_grande: 'Cerveja garrafa grande',
  // Biscoitos e matinais
  biscoito__arroz: 'Biscoito de arroz',
  biscoito__cookie: 'Cookie',
  biscoito__salgado_doce: 'Biscoito salgado/doce',
  matinais__granola: 'Granola',
  // Refrigerantes
  refrigerante__cola_zero_diet: 'Refrigerante cola zero/diet',
  refrigerante__regular: 'Refrigerante regular',
};

function slugifyProductTypeSegment(raw?: string | null): string {
  return asciiNorm(raw)
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'geral';
}

export function normalizeProductTypeKey(rawKey?: string | null): string | null {
  const clean = String(rawKey || '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return clean || null;
}

/**
 * Resolve determinísticamente a 5ª camada intermediária (`product_type_key` e `product_type_label`)
 * a partir do núcleo semântico, corte/formato funcional e embalagem, posicionada entre
 * `produto_generico` e o `SKU` (marca + tamanho + EAN).
 */
export function resolveProductTypeFromEntry(
  entry: CanonicalTaxonomyMasterEntry,
  expandedDesc: string,
  rawDesc: string,
  manualOverrideType?: { key?: string | null; label?: string | null }
): { product_type_key: string; product_type_label: string } {
  const overrideKey = normalizeProductTypeKey(manualOverrideType?.key);
  if (overrideKey) {
    const label =
      String(manualOverrideType?.label || '').trim() ||
      CANONICAL_PRODUCT_TYPE_LABELS[overrideKey] ||
      entry.produto_generico;
    return { product_type_key: overrideKey, product_type_label: label };
  }

  const combinedText = asciiNorm(`${expandedDesc || ''} ${rawDesc || ''} ${entry.produto_generico || ''}`);
  const cid = entry.canonical_id;

  // 1. CARNE BOVINA (e hambúrguer)
  if (cid === 'hamburguer') {
    if (/\b(?:frango|ave|peru)\b/.test(combinedText)) {
      return {
        product_type_key: 'ave__hamburguer_frango',
        product_type_label: CANONICAL_PRODUCT_TYPE_LABELS.ave__hamburguer_frango,
      };
    }
    if (/\b(?:vegetal|vegano|vegana|soja|futuro|plant|grao de bico)\b/.test(combinedText)) {
      return {
        product_type_key: 'vegetal__hamburguer_vegetal',
        product_type_label: CANONICAL_PRODUCT_TYPE_LABELS.vegetal__hamburguer_vegetal,
      };
    }
    return {
      product_type_key: 'carne_bovina__hamburguer',
      product_type_label: CANONICAL_PRODUCT_TYPE_LABELS.carne_bovina__hamburguer,
    };
  }

  if (cid === 'carne_moida') {
    return {
      product_type_key: 'carne_bovina__patinho_moida',
      product_type_label: CANONICAL_PRODUCT_TYPE_LABELS.carne_bovina__patinho_moida,
    };
  }

  if (cid === 'carne_bovina' || entry.subcategoria_efetiva === 'Carnes bovinas') {
    if (/\b(?:hamburguer|hamb|burger)\b/.test(combinedText)) {
      return {
        product_type_key: 'carne_bovina__hamburguer',
        product_type_label: CANONICAL_PRODUCT_TYPE_LABELS.carne_bovina__hamburguer,
      };
    }
    if (/\b(?:file\s*mignon|mignon|mign\b|medalhao\s+(?:de\s+)?file|escalope\s+(?:de\s+)?file|tornedor)\b/.test(combinedText)) {
      return {
        product_type_key: 'carne_bovina__file_mignon',
        product_type_label: CANONICAL_PRODUCT_TYPE_LABELS.carne_bovina__file_mignon,
      };
    }
    if (/\b(?:patinho|carne\s+moida|moida|moido)\b/.test(combinedText)) {
      return {
        product_type_key: 'carne_bovina__patinho_moida',
        product_type_label: CANONICAL_PRODUCT_TYPE_LABELS.carne_bovina__patinho_moida,
      };
    }
    return {
      product_type_key: 'carne_bovina__cortes_gerais',
      product_type_label: CANONICAL_PRODUCT_TYPE_LABELS.carne_bovina__cortes_gerais,
    };
  }

  // 2. QUEIJOS E LATICÍNIOS CREMOSOS
  if (cid === 'cream_cheese') {
    return {
      product_type_key: 'queijo__cream_cheese',
      product_type_label: CANONICAL_PRODUCT_TYPE_LABELS.queijo__cream_cheese,
    };
  }
  if (cid === 'creme_de_ricota') {
    return {
      product_type_key: 'queijo__creme_de_ricota',
      product_type_label: CANONICAL_PRODUCT_TYPE_LABELS.queijo__creme_de_ricota,
    };
  }
  if (cid === 'queijo_minas') {
    if (/\b(?:padrao|meia\s+cura|curado)\b/.test(combinedText) && !/\bfrescal\b/.test(combinedText)) {
      return {
        product_type_key: 'queijo__minas_padrao',
        product_type_label: CANONICAL_PRODUCT_TYPE_LABELS.queijo__minas_padrao,
      };
    }
    return {
      product_type_key: 'queijo__minas_frescal',
      product_type_label: CANONICAL_PRODUCT_TYPE_LABELS.queijo__minas_frescal,
    };
  }
  if (cid === 'mucarela') {
    if (/\b(?:bufala|bolinha|nozinho|tranca|cereja)\b/.test(combinedText)) {
      return {
        product_type_key: 'queijo__mucarela_bufala',
        product_type_label: CANONICAL_PRODUCT_TYPE_LABELS.queijo__mucarela_bufala,
      };
    }
    if (/\b(?:peca|inteiro|ralad[oa]|cubo|barra)\b/.test(combinedText) && !/\b(?:fatiad[oa]|fatia|fat\b)\b/.test(combinedText)) {
      return {
        product_type_key: 'queijo__mucarela_peca',
        product_type_label: CANONICAL_PRODUCT_TYPE_LABELS.queijo__mucarela_peca,
      };
    }
    return {
      product_type_key: 'queijo__mucarela_fatiado',
      product_type_label: CANONICAL_PRODUCT_TYPE_LABELS.queijo__mucarela_fatiado,
    };
  }
  if (cid === 'queijo_parmesao') {
    if (/\b(?:peca|cunha|fracionado|pedaco|lascas|inteiro)\b/.test(combinedText) && !/\b(?:ralad[oa]|ral\b)\b/.test(combinedText)) {
      return {
        product_type_key: 'queijo__parmesao_peca',
        product_type_label: CANONICAL_PRODUCT_TYPE_LABELS.queijo__parmesao_peca,
      };
    }
    return {
      product_type_key: 'queijo__parmesao_ralado',
      product_type_label: CANONICAL_PRODUCT_TYPE_LABELS.queijo__parmesao_ralado,
    };
  }
  if (cid === 'queijo_prato') {
    return {
      product_type_key: 'queijo__prato',
      product_type_label: CANONICAL_PRODUCT_TYPE_LABELS.queijo__prato,
    };
  }
  if (cid === 'requeijao') {
    return {
      product_type_key: 'queijo__requeijao',
      product_type_label: CANONICAL_PRODUCT_TYPE_LABELS.queijo__requeijao,
    };
  }
  if (cid === 'cottage') {
    return {
      product_type_key: 'queijo__cottage',
      product_type_label: CANONICAL_PRODUCT_TYPE_LABELS.queijo__cottage,
    };
  }
  if (cid === 'ricota') {
    return {
      product_type_key: 'queijo__ricota_fresca',
      product_type_label: CANONICAL_PRODUCT_TYPE_LABELS.queijo__ricota_fresca,
    };
  }
  if (cid === 'queijo') {
    if (/\b(?:minas\s*frescal|frescal)\b/.test(combinedText)) {
      return {
        product_type_key: 'queijo__minas_frescal',
        product_type_label: CANONICAL_PRODUCT_TYPE_LABELS.queijo__minas_frescal,
      };
    }
    if (/\b(?:mucarela|mussarela|mozzarella)\b/.test(combinedText)) {
      return {
        product_type_key: 'queijo__mucarela_fatiado',
        product_type_label: CANONICAL_PRODUCT_TYPE_LABELS.queijo__mucarela_fatiado,
      };
    }
    if (/\b(?:parmesao|parm\b)\b/.test(combinedText)) {
      return {
        product_type_key: 'queijo__parmesao_ralado',
        product_type_label: CANONICAL_PRODUCT_TYPE_LABELS.queijo__parmesao_ralado,
      };
    }
    return {
      product_type_key: 'queijo__outros',
      product_type_label: CANONICAL_PRODUCT_TYPE_LABELS.queijo__outros,
    };
  }

  // 3. CAFÉS
  if (cid === 'cafe_em_capsula') {
    return {
      product_type_key: 'cafe__capsula',
      product_type_label: CANONICAL_PRODUCT_TYPE_LABELS.cafe__capsula,
    };
  }
  if (cid === 'cafe') {
    if (/\b(?:capsula|capsulas|caps\b|nespresso|dolce\s*gusto|vertuo|compat[i]?vel\s+nespresso)\b/.test(combinedText)) {
      return {
        product_type_key: 'cafe__capsula',
        product_type_label: CANONICAL_PRODUCT_TYPE_LABELS.cafe__capsula,
      };
    }
    if (/\b(?:soluvel|soluv\b|instantaneo|instant\b|liofilizado|granulado)\b/.test(combinedText)) {
      return {
        product_type_key: 'cafe__soluvel',
        product_type_label: CANONICAL_PRODUCT_TYPE_LABELS.cafe__soluvel,
      };
    }
    return {
      product_type_key: 'cafe__torrado_moido',
      product_type_label: CANONICAL_PRODUCT_TYPE_LABELS.cafe__torrado_moido,
    };
  }

  // 4. CERVEJAS (ordem obrigatória: sem álcool -> garrafa grande -> lata/long neck)
  if (cid === 'cerveja') {
    if (
      /\b(?:sem\s+alcool|s\s+alcool|zero\s+alcool|0\s*0\b|alcohol\s+free|desalcoolizada|heineken\s+0|corona\s+cero|budweiser\s+zero|stella\s+(?:artois\s+)?zero|brahma\s+zero|skol\s+zero|itaipava\s+zero|becks\s+zero|zero\s+0)\b/.test(
        combinedText
      ) ||
      /(?:^|\s)0[.,]0\s*%?(?:\s|$)/.test(rawDesc || '')
    ) {
      return {
        product_type_key: 'cerveja__sem_alcool',
        product_type_label: CANONICAL_PRODUCT_TYPE_LABELS.cerveja__sem_alcool,
      };
    }
    if (
      /\b(?:500\s*ml|550\s*ml|600\s*ml|750\s*ml|990\s*ml|1000\s*ml|1\s*l\b|1\s*litro|litrao|garrafa\s+grande|garrafa\s+600|grf\s+600|barril|keg)\b/.test(
        combinedText
      )
    ) {
      return {
        product_type_key: 'cerveja__garrafa_grande',
        product_type_label: CANONICAL_PRODUCT_TYPE_LABELS.cerveja__garrafa_grande,
      };
    }
    return {
      product_type_key: 'cerveja__lata_long_neck',
      product_type_label: CANONICAL_PRODUCT_TYPE_LABELS.cerveja__lata_long_neck,
    };
  }

  // 5. BISCOITOS E MATINAIS
  if (cid === 'biscoito_de_arroz') {
    return {
      product_type_key: 'biscoito__arroz',
      product_type_label: CANONICAL_PRODUCT_TYPE_LABELS.biscoito__arroz,
    };
  }
  if (cid === 'cookie') {
    return {
      product_type_key: 'biscoito__cookie',
      product_type_label: CANONICAL_PRODUCT_TYPE_LABELS.biscoito__cookie,
    };
  }
  if (cid === 'biscoito') {
    if (/\b(?:arroz|rice)\b/.test(combinedText)) {
      return {
        product_type_key: 'biscoito__arroz',
        product_type_label: CANONICAL_PRODUCT_TYPE_LABELS.biscoito__arroz,
      };
    }
    if (/\bcookies?\b/.test(combinedText)) {
      return {
        product_type_key: 'biscoito__cookie',
        product_type_label: CANONICAL_PRODUCT_TYPE_LABELS.biscoito__cookie,
      };
    }
    return {
      product_type_key: 'biscoito__salgado_doce',
      product_type_label: CANONICAL_PRODUCT_TYPE_LABELS.biscoito__salgado_doce,
    };
  }
  if (cid === 'granola') {
    return {
      product_type_key: 'matinais__granola',
      product_type_label: CANONICAL_PRODUCT_TYPE_LABELS.matinais__granola,
    };
  }

  // 6. REFRIGERANTES
  if (cid === 'refrigerante') {
    if (
      /\b(?:zero|sem\s+acucar|s\s+acucar|s\s+acuc|diet|light|pepsi\s+black|zero\s+acucar|sem\s+azucar)\b/.test(
        combinedText
      )
    ) {
      return {
        product_type_key: 'refrigerante__cola_zero_diet',
        product_type_label: CANONICAL_PRODUCT_TYPE_LABELS.refrigerante__cola_zero_diet,
      };
    }
    return {
      product_type_key: 'refrigerante__regular',
      product_type_label: CANONICAL_PRODUCT_TYPE_LABELS.refrigerante__regular,
    };
  }

  // 7. Fallback canônico universal 1:1 para os demais itens da Tabela Mestra
  const domainSlug = slugifyProductTypeSegment(entry.subcategoria_efetiva);
  return {
    product_type_key: `${domainSlug}__${entry.canonical_id}`,
    product_type_label: entry.produto_generico,
  };
}

function buildResultFromMaster(
  entry: CanonicalTaxonomyMasterEntry,
  params: {
    fonte: TaxonomyResolutionSource;
    confianca: ClassificationConfidence;
    requerRevisao?: boolean;
    motivoRevisao?: string | null;
    sugestaoCuradoria?: string | null;
    descricaoExpandida: string;
    rawDesc?: string;
    nucleoSemantico: string;
    overrideOnde?: LocalArmazenamentoOficial;
    overrideSubcategoria?: string;
    overrideCategoria?: CategoriaPrincipalOficial;
    overrideProductTypeKey?: string | null;
    overrideProductTypeLabel?: string | null;
    unitHint?: string | null;
  }
): ResolvedProductTaxonomy {
  const dim = inferMeasurementDimension(
    params.descricaoExpandida,
    params.unitHint,
    entry.measurement_dimension
  );
  const resolvedType = resolveProductTypeFromEntry(
    entry,
    params.descricaoExpandida,
    params.rawDesc || params.descricaoExpandida,
    {
      key: params.overrideProductTypeKey,
      label: params.overrideProductTypeLabel,
    }
  );
  return {
    item_key: normalizeItemName(entry.item_key),
    canonical_id: entry.canonical_id,
    produto_generico: entry.produto_generico,
    product_type_key: resolvedType.product_type_key,
    product_type_label: resolvedType.product_type_label,
    subcategoria_efetiva: params.overrideSubcategoria || entry.subcategoria_efetiva,
    categoria_macro: params.overrideCategoria || entry.categoria_macro,
    onde_guardamos_efetivo: params.overrideOnde || entry.onde_guardamos_efetivo,
    measurement_dimension: dim,
    protein_group: entry.protein_group ?? null,
    fonte: params.fonte,
    confianca: params.confianca,
    requer_revisao: Boolean(params.requerRevisao),
    motivo_revisao: params.motivoRevisao ?? null,
    sugestao_curadoria: params.sugestaoCuradoria ?? null,
    descricao_expandida: params.descricaoExpandida,
    nucleo_semantico: params.nucleoSemantico,
    is_canonical_master: true,
  };
}

const TAXONOMY_RESOLUTION_CACHE = new Map<string, ResolvedProductTaxonomy>();
const MAX_TAXONOMY_CACHE_ENTRIES = 3000;

function buildTaxonomyMemoKey(
  rawItem: RawTaxonomyItemInput,
  catalogMatch?: CatalogTaxonomyMatchInput | null
): string {
  return [
    rawItem.descricaoOriginal || '',
    rawItem.descricaoNormalizada || '',
    rawItem.nomeComercial || '',
    rawItem.produtoGenerico || '',
    rawItem.productTypeKey || '',
    rawItem.productTypeLabel || '',
    rawItem.ondeGuardamos || '',
    rawItem.categoria || '',
    rawItem.subcategoria || '',
    rawItem.unidade || '',
    rawItem.manualOverride ? '1' : '0',
    catalogMatch ? 'C' : '',
    catalogMatch?.manualOverride ? '1' : '0',
    catalogMatch?.produtoGenerico || '',
    catalogMatch?.productTypeKey || '',
    catalogMatch?.productTypeLabel || '',
    catalogMatch?.ondeGuardamos || '',
    catalogMatch?.subcategoria || '',
    catalogMatch?.cosmosDescription || '',
    catalogMatch?.gpcDescription || catalogMatch?.gpc || '',
    catalogMatch?.ncmCode || catalogMatch?.ncm || '',
  ].join('\u0001');
}

function resolveProductTaxonomyUncached(
  rawItem: RawTaxonomyItemInput,
  catalogMatch?: CatalogTaxonomyMatchInput | null
): ResolvedProductTaxonomy {
  const rawDesc = sanitizeNfceDescription(
    String(
      rawItem.descricaoOriginal ||
        rawItem.nomeComercial ||
        rawItem.descricaoNormalizada ||
        rawItem.produtoGenerico ||
        ''
    )
  );
  const expandedDesc = expandUniversalNfceAbbreviations(rawDesc);
  const nucleus = extractSemanticNucleus(expandedDesc);
  const rawGeneric = String(rawItem.produtoGenerico || '').trim();
  const hasRealGeneric = Boolean(rawGeneric && rawGeneric !== 'Não classificado');

  // -------------------------------------------------------------------------
  // (a) OVERRIDE MANUAL / CURADORIA DO CATÁLOGO
  // -------------------------------------------------------------------------
  const isManual = Boolean(rawItem.manualOverride || catalogMatch?.manualOverride);
  if (isManual) {
    const chosenGeneric = String(
      (rawItem.manualOverride ? rawItem.produtoGenerico : catalogMatch?.produtoGenerico) ||
        rawItem.produtoGenerico ||
        catalogMatch?.produtoGenerico ||
        ''
    ).trim();
    const chosenSubRaw =
      (rawItem.manualOverride ? rawItem.subcategoria : catalogMatch?.subcategoria) ||
      rawItem.subcategoria ||
      catalogMatch?.subcategoria;
    const chosenOndeRaw =
      (rawItem.manualOverride ? rawItem.ondeGuardamos : catalogMatch?.ondeGuardamos) ||
      rawItem.ondeGuardamos ||
      catalogMatch?.ondeGuardamos;
    const chosenTypeKey =
      (rawItem.manualOverride ? rawItem.productTypeKey : catalogMatch?.productTypeKey) ||
      rawItem.productTypeKey ||
      catalogMatch?.productTypeKey ||
      null;
    const chosenTypeLabel =
      (rawItem.manualOverride ? rawItem.productTypeLabel : catalogMatch?.productTypeLabel) ||
      rawItem.productTypeLabel ||
      catalogMatch?.productTypeLabel ||
      null;

    const canonical = normalizeCanonicalItemKey(chosenGeneric);
    const unifiedSub = normalizeUnifiedSubcategoryName(chosenSubRaw);

    if (canonical.masterEntry) {
      return buildResultFromMaster(canonical.masterEntry, {
        fonte: 'override_manual',
        confianca: 'alta',
        requerRevisao: false,
        descricaoExpandida: expandedDesc || canonical.masterEntry.produto_generico,
        rawDesc,
        nucleoSemantico: nucleus.headText || asciiNorm(canonical.masterEntry.produto_generico),
        overrideSubcategoria: unifiedSub?.subcategoria || canonical.masterEntry.subcategoria_efetiva,
        overrideCategoria: unifiedSub?.categoria || canonical.masterEntry.categoria_macro,
        overrideOnde: chosenOndeRaw
          ? normalizeLocalForTaxonomy(chosenOndeRaw, canonical.masterEntry.onde_guardamos_efetivo)
          : canonical.masterEntry.onde_guardamos_efetivo,
        overrideProductTypeKey: chosenTypeKey,
        overrideProductTypeLabel: chosenTypeLabel,
        unitHint: rawItem.unidade,
      });
    }

    const fallbackSub = unifiedSub?.subcategoria || (chosenSubRaw && chosenSubRaw !== 'Não classificado' ? chosenSubRaw.trim() : 'Outros');
    const fallbackCat: CategoriaPrincipalOficial = unifiedSub?.categoria || 'Outros';
    const fallbackOnde = normalizeLocalForTaxonomy(chosenOndeRaw, 'Despensa/Armário');
    const itemKey = normalizeItemName(chosenGeneric || rawDesc) || 'nao_classificado';
    const manualTypeKey =
      normalizeProductTypeKey(chosenTypeKey) ||
      `${slugifyProductTypeSegment(fallbackSub)}__${slugifyProductTypeSegment(itemKey)}`;
    const manualTypeLabel =
      String(chosenTypeLabel || '').trim() ||
      CANONICAL_PRODUCT_TYPE_LABELS[manualTypeKey] ||
      chosenGeneric ||
      'Não classificado';

    return {
      item_key: itemKey,
      canonical_id: `manual__${asciiNorm(itemKey).replace(/\s+/g, '_')}`,
      produto_generico: chosenGeneric || 'Não classificado',
      product_type_key: manualTypeKey,
      product_type_label: manualTypeLabel,
      subcategoria_efetiva: fallbackSub,
      categoria_macro: fallbackCat,
      onde_guardamos_efetivo: fallbackOnde,
      measurement_dimension: inferMeasurementDimension(expandedDesc, rawItem.unidade, 'unit'),
      protein_group: null,
      fonte: 'override_manual',
      confianca: chosenGeneric ? 'alta' : 'nao_classificado',
      requer_revisao: !chosenGeneric,
      motivo_revisao: chosenGeneric ? null : 'Override manual sem produto genérico informado.',
      sugestao_curadoria: null,
      descricao_expandida: expandedDesc,
      nucleo_semantico: nucleus.headText,
      is_canonical_master: false,
    };
  }

  // Optional non-manual explicit product_type hint (only applied when canonical entry doesn't contradict)
  const explicitTypeKey = normalizeProductTypeKey(
    rawItem.productTypeKey || catalogMatch?.productTypeKey
  );
  const explicitTypeLabel =
    String(rawItem.productTypeLabel || catalogMatch?.productTypeLabel || '').trim() || null;

  // Precompute semantic nucleus candidate so we can guard against conflicting GTIN/GPC data
  const semanticFromDesc = expandedDesc ? matchMasterBySemanticNucleus(expandedDesc) : null;
  const semanticFromGeneric = hasRealGeneric
    ? lookupCanonicalMasterEntry(rawGeneric) ||
      matchMasterBySemanticNucleus(expandUniversalNfceAbbreviations(rawGeneric))
    : null;

  // -------------------------------------------------------------------------
  // (b) MAPEAMENTO ESTRUTURADO A PARTIR DE GPC / CATEGORIA OFICIAL DO GTIN
  // -------------------------------------------------------------------------
  if (
    catalogMatch &&
    (catalogMatch.gpc || catalogMatch.gpcDescription || catalogMatch.ncm || catalogMatch.ncmCode || catalogMatch.cosmosDescription)
  ) {
    const catalogMaster = matchFromCatalogGpcOrNcm(catalogMatch);
    if (catalogMaster) {
      // Conflict check: if the fiscal head noun clearly belongs to a completely different macro category
      // (e.g., Cleaning vs Food), flag for curation instead of trusting corrupted GTIN metadata!
      const hasHardConflict =
        semanticFromDesc !== null &&
        semanticFromDesc.categoria_macro !== catalogMaster.categoria_macro &&
        ((semanticFromDesc.categoria_macro === 'Limpeza e lavanderia' ||
          semanticFromDesc.categoria_macro === 'Higiene e cuidados pessoais') !==
          (catalogMaster.categoria_macro === 'Limpeza e lavanderia' ||
            catalogMaster.categoria_macro === 'Higiene e cuidados pessoais'));

      if (hasHardConflict && semanticFromDesc) {
        return buildResultFromMaster(semanticFromDesc, {
          fonte: 'fila_curadoria',
          confianca: 'baixa',
          requerRevisao: true,
          motivoRevisao: `Conflito entre GPC/GTIN ("${catalogMaster.categoria_macro}") e descrição fiscal ("${semanticFromDesc.categoria_macro}").`,
          sugestaoCuradoria: semanticFromDesc.produto_generico,
          descricaoExpandida: expandedDesc,
          rawDesc,
          nucleoSemantico: nucleus.headText,
          unitHint: rawItem.unidade,
        });
      }

      const catalogCombinedRaw = [rawDesc, catalogMatch.cosmosDescription].filter(Boolean).join(' ');
      return buildResultFromMaster(catalogMaster, {
        fonte: 'catalogo_gpc_gtin',
        confianca: 'alta',
        requerRevisao: false,
        descricaoExpandida:
          expandUniversalNfceAbbreviations(catalogCombinedRaw) ||
          expandedDesc ||
          catalogMaster.produto_generico,
        rawDesc: catalogCombinedRaw || rawDesc,
        nucleoSemantico: nucleus.headText || asciiNorm(catalogMaster.produto_generico),
        overrideProductTypeKey: explicitTypeKey,
        overrideProductTypeLabel: explicitTypeLabel,
        unitHint: rawItem.unidade,
      });
    }
  }

  // -------------------------------------------------------------------------
  // (c) NORMALIZADOR SEMÂNTICO POR NÚCLEO + DICIONÁRIO UNIVERSAL NFC-e
  // -------------------------------------------------------------------------
  const resolvedMaster = semanticFromDesc || semanticFromGeneric;
  if (resolvedMaster) {
    return buildResultFromMaster(resolvedMaster, {
      fonte: 'nucleo_semantico',
      confianca: 'alta',
      requerRevisao: false,
      descricaoExpandida: expandedDesc || resolvedMaster.produto_generico,
      rawDesc,
      nucleoSemantico: nucleus.headText || asciiNorm(resolvedMaster.produto_generico),
      overrideProductTypeKey: explicitTypeKey,
      overrideProductTypeLabel: explicitTypeLabel,
      unitHint: rawItem.unidade,
    });
  }

  // -------------------------------------------------------------------------
  // (d) FALLBACK EXPLÍCITO PARA FILA DE CURADORIA (CONFIANÇA BAIXA)
  // -------------------------------------------------------------------------
  const crypticCheck = detectCrypticCuradoriaHint(rawDesc, expandedDesc);

  // If the item already has an explicit non-cryptic generic + valid unified subcategory (e.g., from persisted catalog)
  const unifiedFromInput = normalizeUnifiedSubcategoryName(rawItem.subcategoria || rawItem.categoria);
  if (hasRealGeneric && !crypticCheck.isCryptic && unifiedFromInput && unifiedFromInput.subcategoria !== 'Outros') {
    const normKey = normalizeItemName(rawGeneric);
    const dynTypeKey =
      explicitTypeKey ||
      `${slugifyProductTypeSegment(unifiedFromInput.subcategoria)}__${slugifyProductTypeSegment(normKey)}`;
    const dynTypeLabel =
      explicitTypeLabel || CANONICAL_PRODUCT_TYPE_LABELS[dynTypeKey] || rawGeneric;
    return {
      item_key: normKey,
      canonical_id: `dyn__${asciiNorm(unifiedFromInput.subcategoria).replace(/\s+/g, '_')}__${asciiNorm(normKey).replace(/\s+/g, '_')}`,
      produto_generico: rawGeneric,
      product_type_key: dynTypeKey,
      product_type_label: dynTypeLabel,
      subcategoria_efetiva: unifiedFromInput.subcategoria,
      categoria_macro: unifiedFromInput.categoria,
      onde_guardamos_efetivo: normalizeLocalForTaxonomy(rawItem.ondeGuardamos, 'Despensa/Armário'),
      measurement_dimension: inferMeasurementDimension(expandedDesc, rawItem.unidade, 'unit'),
      protein_group: null,
      fonte: 'fila_curadoria',
      confianca: 'baixa',
      requer_revisao: true,
      motivo_revisao: 'Produto fora da Tabela Mestra Canônica; recomendado revisar na fila de curadoria.',
      sugestao_curadoria: rawGeneric,
      descricao_expandida: expandedDesc,
      nucleo_semantico: nucleus.headText,
      is_canonical_master: false,
    };
  }

  const slug = asciiNorm(rawDesc).replace(/\s+/g, '_') || 'item';
  return {
    item_key: normalizeItemName(rawDesc) || `nao_classificado_${slug}`,
    canonical_id: `nao_classificado__${slug}`,
    produto_generico: 'Não classificado',
    product_type_key: explicitTypeKey || `nao_classificado__${slug}`,
    product_type_label:
      explicitTypeLabel ||
      (explicitTypeKey ? CANONICAL_PRODUCT_TYPE_LABELS[explicitTypeKey] : null) ||
      'Não classificado',
    subcategoria_efetiva: 'Outros',
    categoria_macro: 'Outros',
    onde_guardamos_efetivo: 'Não identificado',
    measurement_dimension: inferMeasurementDimension(expandedDesc, rawItem.unidade, 'unit'),
    protein_group: null,
    fonte: 'fila_curadoria',
    confianca: crypticCheck.sugestaoCuradoria ? 'baixa' : 'nao_classificado',
    requer_revisao: true,
    motivo_revisao:
      crypticCheck.motivo ||
      'Produto não identificado com alta confiança pelo núcleo semântico; enviado para fila de curadoria.',
    sugestao_curadoria: crypticCheck.sugestaoCuradoria,
    descricao_expandida: expandedDesc,
    nucleo_semantico: nucleus.headText,
    is_canonical_master: false,
  };
}

/**
 * FUNÇÃO PURA CENTRALIZADA: `resolveProductTaxonomy(rawItem, catalogMatch)`
 *
 * Usada na importação de NFC-e, consolidação da `Cesta_Recorrente`,
 * `Auditoria_Economizar` e comparador `/api/mercados/equivalentes`.
 *
 * Hierarquia determinística de 5 níveis:
 *  `categoria_macro` -> `subcategoria_efetiva` -> `produto_generico`
 *  -> `product_type_key` / `product_type_label` -> `SKU` (marca, tamanho, variante, GTIN).
 *
 * Precedência estrita:
 *  (a) Override manual / curadoria do catálogo
 *  (b) Mapeamento estruturado a partir de GPC/categoria oficial do GTIN (quando compatível)
 *  (c) Normalizador semântico por núcleo + dicionário universal de abreviações NFC-e
 *  (d) Fallback explícito para fila de curadoria quando a confiança for baixa
 */
export function resolveProductTaxonomy(
  rawItem: RawTaxonomyItemInput,
  catalogMatch?: CatalogTaxonomyMatchInput | null
): ResolvedProductTaxonomy {
  const cacheKey = buildTaxonomyMemoKey(rawItem, catalogMatch);
  const cached = TAXONOMY_RESOLUTION_CACHE.get(cacheKey);
  if (cached) return cached;

  const computed = resolveProductTaxonomyUncached(rawItem, catalogMatch);
  if (TAXONOMY_RESOLUTION_CACHE.size >= MAX_TAXONOMY_CACHE_ENTRIES) {
    TAXONOMY_RESOLUTION_CACHE.clear();
  }
  TAXONOMY_RESOLUTION_CACHE.set(cacheKey, computed);
  return computed;
}

/**
 * Trava determinística para o comparador de equivalentes (`/api/mercados/equivalentes`,
 * Lista de Compras e Radar Economizar):
 *  1. Exige exatamente a MESMA `subcategoria_efetiva` (bloqueia refrigerante vs sal,
 *     carne crua vs marmita pronta, corte bovino vs corte suíno, verdura vs fruta).
 *  2. Bloqueia troca entre grupos de proteína distintos (bovino vs suíno vs ave vs pescado).
 *  3. Exige dimensão de medida compatível (bloqueia líquido `volume` vs sólido `mass`,
 *     e bloqueia item pesável em `mass` (kg) contra bebida em `volume` (L/ml)).
 *  4. Trava estrita de 5ª camada: exige correspondência EXATA de `product_type_key`
 *     (bloqueia filé mignon vs carne moída, biscoito de arroz vs cookie,
 *      café em cápsula vs café moído, cerveja lata/LN vs cerveja sem álcool ou garrafa grande,
 *      refrigerante cola zero/diet vs refrigerante regular).
 */
export function areTaxonomiesEquivalentForComparison(
  target: ResolvedProductTaxonomy,
  candidate: ResolvedProductTaxonomy,
  options?: {
    targetExplicitDimension?: MeasurementDimension | null;
    candidateExplicitDimension?: MeasurementDimension | null;
  }
): { compatible: boolean; reason?: string } {
  const targetSubKnown = Boolean(
    target.subcategoria_efetiva && target.subcategoria_efetiva !== 'Outros'
  );
  const candSubKnown = Boolean(
    candidate.subcategoria_efetiva && candidate.subcategoria_efetiva !== 'Outros'
  );

  // 1. Strict same subcategoria_efetiva lock
  if (targetSubKnown && candSubKnown) {
    if (asciiNorm(target.subcategoria_efetiva) !== asciiNorm(candidate.subcategoria_efetiva)) {
      return {
        compatible: false,
        reason: `Subcategoria incompatível: alvo "${target.subcategoria_efetiva}" ≠ substituto "${candidate.subcategoria_efetiva}"`,
      };
    }
  }

  // 2. Strict protein group lock (extra safeguard even within meat/prepared categories)
  if (target.protein_group && candidate.protein_group && target.protein_group !== candidate.protein_group) {
    return {
      compatible: false,
      reason: `Proteína incompatível: alvo "${target.protein_group}" ≠ substituto "${candidate.protein_group}"`,
    };
  }

  // 3. Measurement dimension compatibility lock (mass vs volume strictly blocked!)
  const targetDim = options?.targetExplicitDimension || target.measurement_dimension;
  const candDim = options?.candidateExplicitDimension || candidate.measurement_dimension;
  if (
    (targetDim === 'mass' && candDim === 'volume') ||
    (targetDim === 'volume' && candDim === 'mass')
  ) {
    return {
      compatible: false,
      reason: `Dimensão de medida incompatível: alvo "${targetDim}" ≠ substituto "${candDim}"`,
    };
  }

  // 4. Strict 5th-layer exact product_type_key lock (blocks cross-cut / cross-format swaps)
  const targetTypeKnown = Boolean(
    target.product_type_key && !target.product_type_key.startsWith('nao_classificado__')
  );
  const candTypeKnown = Boolean(
    candidate.product_type_key && !candidate.product_type_key.startsWith('nao_classificado__')
  );
  if (targetTypeKnown && candTypeKnown && target.product_type_key !== candidate.product_type_key) {
    return {
      compatible: false,
      reason: `Tipo funcional incompatível: alvo "${target.product_type_label}" (${target.product_type_key}) ≠ substituto "${candidate.product_type_label}" (${candidate.product_type_key})`,
    };
  }

  return { compatible: true };
}

```

---

## Arquivo: `src/services/productClassifier.ts`

```typescript
import {
  PurchaseItem,
  Compra,
  GenericProductGroup,
  BrandPriceDetail,
  EANMapping,
  ItemPreference,
  ProductRecord,
  ShoppingItem,
  ClassificationConfidence,
  GenericPurchaseHistoryEntry,
} from '../types';
import {
  getAllCompras,
  getAllEANMappings,
  getAllItemPreferences,
  getAllProducts,
  getShoppingList,
  saveCompra,
  saveItemPreference,
  saveMultipleEANMappings,
  saveShoppingItem,
} from './db';
import { normalizeItemName } from './nfceParser';
import {
  isValidEanCode,
  isGlobalGtinCode,
  normalizeMeasureUnit,
  normalizeCnpjDigits,
  normalizeCompactKey,
  normalizeCompactCoreKey,
  isWeighableOrInternalScaleItem,
  buildStoreScopedItemKey,
  normalizeEquivalentProductKey,
  extractCoreProductTokens,
  normalizeStorageLocationForDisplay,
  constrainToOfficialTaxonomy,
  inferCategoriaFromSubgenerico,
  isLegacyBannedSubcategory,
  SUBCATEGORIAS_POR_LOCAL,
} from './taxonomy';
import {
  getAliasItemKeysForCanonicalFamily,
  resolveCanonicalAliasKey,
  resolveCanonicalProductFamily,
  roundMoney,
  roundQuantity,
} from './canonicalTaxonomy';
import { decompactGluedFiscalText, normalizeFiscalProduct } from './fiscalProductNormalizer';
import {
  applyCosmosMappingToPurchaseItem,
  COSMOS_THROTTLE_DELAY_MS,
  isEligibleIndustrialGtin,
  lookupProductByGtinLocalFirst,
  lookupWeighableOrUnmatchedByDescriptionLocalFirst,
  recordCosmosApiMetricEvent,
} from './cosmosApi';
import { resolveProductTaxonomy } from './productTaxonomyEngine';

interface LearnedMatchResult {
  mapping: EANMapping;
  isEquivalentOnly: boolean;
}

export interface ClassificationContext {
  existingMappings: Record<string, EANMapping>;
  itemPreferences: Record<string, ItemPreference>;
  historicalCompras: Compra[];
  catalogProducts?: ProductRecord[];
  existingGenerics?: string[];
  issuerCnpj?: string;
}

export interface RemoteClassifyPayload {
  items: Array<{
    id: string;
    descricaoOriginal: string;
    ean?: string;
    quantidade: number;
    unidade: string;
    valorUnitario: number;
  }>;
  existingGenericProducts: string[];
  learnedExamples: Array<{
    descricaoOriginal: string;
    ondeGuardamos: string;
    subcategoria: string;
    produtoGenerico: string;
    marca?: string;
  }>;
  allowedSubcategoriesByLocal: Record<string, string[]>;
}

export interface ClassifyPurchaseItemsOptions {
  forceReclassify?: boolean;
  issuerCnpj?: string;
  context?: ClassificationContext;
  skipPersistMappings?: boolean;
  skipRemoteClassifier?: boolean;
  skipCosmosLookup?: boolean;
  enableCosmosWeighableSearch?: boolean;
  cosmosThrottleDelayMs?: number;
  cosmosSleepFn?: (ms: number) => Promise<void>;
  cosmosFetcher?: typeof fetch;
  remoteClassifier?: (payload: RemoteClassifyPayload) => Promise<any[]>;
}

interface HistoricalClassificationMatch {
  produtoGenerico: string;
  ondeGuardamos: string;
  subcategoria: string;
  marca?: string;
  tamanho?: string;
  variante?: string;
  descricaoOriginal?: string;
  matchType: 'ean' | 'store_exact' | 'compact_exact' | 'exact_key' | 'similarity';
  score: number;
}

interface HistoricalCandidateEntry {
  ean: string;
  cnpjDigits: string;
  isStoreScoped: boolean;
  compactKey: string;
  compactCoreKey: string;
  eqKey: string;
  normName: string;
  coreTokens: string[];
  descricaoOriginal: string;
  produtoGenerico: string;
  ondeGuardamos: string;
  subcategoria: string;
  marca?: string;
  tamanho?: string;
  variante?: string;
  date: string;
  count: number;
  hasUserPreference: boolean;
}

interface HistoricalClassificationIndex {
  byEan: Map<string, HistoricalCandidateEntry>;
  byCnpjAndCompactKey: Map<string, HistoricalCandidateEntry>;
  byCompactKey: Map<string, HistoricalCandidateEntry>;
  byCompactCoreKey: Map<string, HistoricalCandidateEntry>;
  byEqKey: Map<string, HistoricalCandidateEntry>;
  byNormName: Map<string, HistoricalCandidateEntry>;
  byGenericKey: Map<string, { produtoGenerico: string; ondeGuardamos: string; subcategoria: string; count: number; date: string }>;
  entries: HistoricalCandidateEntry[];
}

interface StructuredCalibrationProfile {
  id: string;
  compactPatterns: RegExp[];
  produtoGenerico: string;
  ondeGuardamos: string;
  categoria: string;
  subcategoria: string;
  expectedCycleDays: number;
  defaultMarca?: string;
}

/**
 * Structured household calibration profiles (Rule 5) covering high-frequency supermarket items
 * and glued-text NFC-e descriptions (e.g., Mambo) in the official 5-level hierarchy
 * (Local → Categoria → Subgenérico → Genérico → SKU).
 */
export const STRUCTURED_CALIBRATION_PROFILES: StructuredCalibrationProfile[] = [
  {
    id: 'banana_nanica',
    compactPatterns: [/bananananica/, /banana/],
    produtoGenerico: 'Banana nanica',
    ondeGuardamos: 'Bancada/Fruteira',
    categoria: 'Hortifrúti',
    subcategoria: 'Frutas',
    expectedCycleDays: 7,
  },
  {
    id: 'carne_moida_patinho',
    compactPatterns: [/carnemoida/, /patinho/],
    produtoGenerico: 'Carne moída',
    ondeGuardamos: 'Freezer',
    categoria: 'Carnes, aves e pescados',
    subcategoria: 'Carnes bovinas',
    expectedCycleDays: 7,
  },
  {
    id: 'cha_feel_good',
    compactPatterns: [/feelgood/, /chavde/, /chagela/, /chapronto/, /matteleao/, /icetea/, /nestea/, /chaleao/],
    produtoGenerico: 'Chá pronto',
    ondeGuardamos: 'Despensa/Armário',
    categoria: 'Bebidas',
    subcategoria: 'Chás prontos',
    expectedCycleDays: 7,
    defaultMarca: 'Feel Good',
  },
  {
    id: 'cookie_jasmine',
    compactPatterns: [/cookie.*jasmine|jasmine.*cookie/, /cookie/],
    produtoGenerico: 'Cookie',
    ondeGuardamos: 'Despensa/Armário',
    categoria: 'Despensa e mercearia',
    subcategoria: 'Biscoitos e snacks',
    expectedCycleDays: 14,
  },
  {
    id: 'fruta_congelada_morango',
    compactPatterns: [/frutas?congelad/, /morangocongelad/],
    produtoGenerico: 'Fruta congelada',
    ondeGuardamos: 'Freezer',
    categoria: 'Congelados e refeições prontas',
    subcategoria: 'Frutas e vegetais congelados',
    expectedCycleDays: 20,
  },
  {
    id: 'gatorade_zero',
    compactPatterns: [/gatorade/, /isotonico/],
    produtoGenerico: 'Isotônico',
    ondeGuardamos: 'Despensa/Armário',
    categoria: 'Bebidas',
    subcategoria: 'Isotônicos',
    expectedCycleDays: 7,
    defaultMarca: 'Gatorade',
  },
  {
    id: 'granola_grano_square',
    compactPatterns: [/granosquare/, /granola/],
    produtoGenerico: 'Granola',
    ondeGuardamos: 'Despensa/Armário',
    categoria: 'Padaria e café da manhã',
    subcategoria: 'Matinais e cereais',
    expectedCycleDays: 15,
  },
  {
    id: 'guioza_long_way',
    compactPatterns: [/guioza|gyoza/, /longway/],
    produtoGenerico: 'Guioza',
    ondeGuardamos: 'Freezer',
    categoria: 'Congelados e refeições prontas',
    subcategoria: 'Salgados congelados',
    expectedCycleDays: 14,
  },
  {
    id: 'iogurte_atilatte',
    compactPatterns: [/atilatte.*iog|iog.*atilatte/, /iogurte|yogurt/],
    produtoGenerico: 'Iogurte',
    ondeGuardamos: 'Geladeira',
    categoria: 'Frios e laticínios',
    subcategoria: 'Iogurtes',
    expectedCycleDays: 7,
  },
  {
    id: 'leite_parmalat',
    compactPatterns: [/leite.*parmalat|parmalat.*leite/, /leitedesnatado|leiteintegral|leitesemidesnatado/],
    produtoGenerico: 'Leite',
    ondeGuardamos: 'Despensa/Armário',
    categoria: 'Frios e laticínios',
    subcategoria: 'Leites',
    expectedCycleDays: 7,
  },
  {
    id: 'limao_tahiti',
    compactPatterns: [/limaotahiti|limaota?iti/, /limao/],
    produtoGenerico: 'Limão',
    ondeGuardamos: 'Geladeira',
    categoria: 'Hortifrúti',
    subcategoria: 'Frutas',
    expectedCycleDays: 14,
  },
  {
    id: 'marmita_livup',
    compactPatterns: [/livup/, /marmita/],
    produtoGenerico: 'Marmita pronta',
    ondeGuardamos: 'Freezer',
    categoria: 'Congelados e refeições prontas',
    subcategoria: 'Pratos prontos congelados',
    expectedCycleDays: 7,
  },
  {
    id: 'pao_de_queijo',
    compactPatterns: [/paodequeijo|paoqjo|paoqueijo/],
    produtoGenerico: 'Pão de queijo',
    ondeGuardamos: 'Freezer',
    categoria: 'Congelados e refeições prontas',
    subcategoria: 'Salgados congelados',
    expectedCycleDays: 10,
  },
  {
    id: 'queijo_minas_frescal',
    compactPatterns: [/queijominas|qjominas|minasfrescal/],
    produtoGenerico: 'Queijo minas',
    ondeGuardamos: 'Geladeira',
    categoria: 'Frios e laticínios',
    subcategoria: 'Queijos',
    expectedCycleDays: 7,
  },
  {
    id: 'coca_cola_zero',
    compactPatterns: [/cocacola/, /refrig.*coca/],
    produtoGenerico: 'Refrigerante',
    ondeGuardamos: 'Despensa/Armário',
    categoria: 'Bebidas',
    subcategoria: 'Refrigerantes',
    expectedCycleDays: 7,
    defaultMarca: 'Coca-Cola',
  },
];

export function matchStructuredCalibrationProfile(
  descricaoOriginal?: string | null,
  produtoGenerico?: string | null
): StructuredCalibrationProfile | null {
  const descCompact = normalizeCompactKey(descricaoOriginal || '');
  const genericCompact = normalizeCompactKey(produtoGenerico || '');
  if (!descCompact && !genericCompact) return null;

  // Exclude false positives where a word like "limao" appears inside "cha feel good limao"
  // Order of STRUCTURED_CALIBRATION_PROFILES puts compound/specific items (cha_feel_good, fruta_congelada, pao_de_queijo, queijo_minas) first,
  // and we check specific compound profiles before raw fruit/dairy roots.
  const orderedIds = [
    'cha_feel_good',
    'gatorade_zero',
    'coca_cola_zero',
    'marmita_livup',
    'fruta_congelada_morango',
    'pao_de_queijo',
    'guioza_long_way',
    'carne_moida_patinho',
    'queijo_minas_frescal',
    'iogurte_atilatte',
    'leite_parmalat',
    'cookie_jasmine',
    'granola_grano_square',
    'banana_nanica',
    'limao_tahiti',
  ];

  // Always evaluate the raw fiscal description first so a previously polluted produtoGenerico
  // (e.g. "LIMAO TAHITI KG" trapped under "Chá pronto") can never hijack the calibration profile.
  if (descCompact) {
    for (const id of orderedIds) {
      const profile = STRUCTURED_CALIBRATION_PROFILES.find((p) => p.id === id);
      if (!profile) continue;
      if (profile.compactPatterns.some((rx) => rx.test(descCompact))) {
        return profile;
      }
    }
  }

  if (genericCompact) {
    for (const id of orderedIds) {
      const profile = STRUCTURED_CALIBRATION_PROFILES.find((p) => p.id === id);
      if (!profile) continue;
      if (profile.compactPatterns.some((rx) => rx.test(genericCompact))) {
        return profile;
      }
    }
  }

  return null;
}

/**
 * High-signal contained root/keyword matchers for glued or abbreviated receipt text (Rule 1).
 */
const CONTAINED_KEYWORD_ROOTS: string[] = [
  'marmitalivup', 'livup', 'granosquare', 'feelgood', 'longway', 'atilatte', 'parmalat',
  'jasmine', 'gatorade', 'cocacola', 'carnemoida', 'patinho', 'paodequeijo', 'queijominas',
  'frutacongelada', 'guioza', 'gyoza', 'granola', 'cookie', 'banana', 'limao', 'iogurte',
  'morango', 'creamcheese', 'requeijao', 'mussarela', 'mucarela', 'manteiga', 'margarina',
  'detergente', 'amaciante', 'desinfetante', 'aguasanitaria', 'cremedental', 'papelhigienico',
  'papeltoalha', 'shampoo', 'condicionador', 'sabonete', 'desodorante', 'heineken', 'azeite',
];

function extractContainedRoots(compactText: string): string[] {
  if (!compactText) return [];
  return CONTAINED_KEYWORD_ROOTS.filter((root) => compactText.includes(root));
}

function sanitizeIncomingItemUnitAndEan(item: PurchaseItem): PurchaseItem {
  const cleanUnit = normalizeMeasureUnit(item.unidade);
  const cleanQty =
    cleanUnit === 'KG'
      ? Math.round((Number(item.quantidade) || 0) * 1000) / 1000
      : Number(item.quantidade) || 1;

  const rawEan = item.ean ? String(item.ean).trim() : '';
  const validGlobalEan = isGlobalGtinCode(rawEan) ? rawEan.replace(/\D/g, '') : undefined;
  const fallbackCodigo =
    item.codigoProduto || (!validGlobalEan && rawEan ? rawEan : undefined);

  return {
    ...item,
    unidade: cleanUnit,
    quantidade: cleanQty,
    ean: validGlobalEan,
    codigoProduto: fallbackCodigo,
  };
}

/**
 * Mutually exclusive product-family detectors to guarantee description similarity
 * NEVER merges distinct products (e.g., Cream cheese != Requeijão, Sabão em pó != Sabão líquido).
 */
const EXCLUSIVE_FAMILY_GROUPS: Array<Array<{ tag: string; rx: RegExp }>> = [
  [
    // Laticínios mutuamente exclusivos: Iogurte NUNCA pode ser mesclado com Creme de ricota, Cream cheese, Requeijão ou Queijos!
    { tag: 'iogurte', rx: /\b(?:iogurte|iog\.?|yogurt|activia|yorgus|danoninho|danone|danio)\b/ },
    { tag: 'leite_fermentado', rx: /\b(?:leite\s*fermentado|yakult|chamyto)\b/ },
    { tag: 'bebida_lactea', rx: /\bbebida\s*lactea\b/ },
    { tag: 'cream_cheese', rx: /\b(?:cream\s*cheese|cr\.?\s*cheese)\b/ },
    { tag: 'creme_ricota', rx: /\b(?:creme\s*(?:de\s*)?ricota|cr\.?\s*ricota)\b/ },
    { tag: 'requeijao', rx: /\b(?:requeijao|req\.?)\b/ },
    { tag: 'cottage', rx: /\bcottage\b/ },
    { tag: 'mucarela', rx: /\b(?:mussarela|mucarela|mozzarella|muss\.?|mozz\.?)\b/ },
    { tag: 'parmesao', rx: /\bparmesao\b/ },
    { tag: 'queijo_prato', rx: /\b(?:queijo|qjo)\s+prato\b/ },
    { tag: 'queijo_minas', rx: /\b(?:queijo|qjo)\s+minas\b|\bminas\s+(?:frescal|padrao)\b/ },
    { tag: 'ricota', rx: /\bricota\b/ },
    { tag: 'leite_condensado', rx: /\b(?:leite\s*condensado|leite\s*cond\.?)\b/ },
    { tag: 'leite_po', rx: /\bleite\s*(?:em\s*)?po\b/ },
    { tag: 'leite_coco', rx: /\bleite\s*(?:de\s*)?coco\b/ },
    { tag: 'creme_leite', rx: /\b(?:creme\s*de\s*leite|cr\.?\s*leite)\b/ },
    { tag: 'leite_fluido', rx: /\bleite\b/ },
  ],
  [
    { tag: 'sabao_po', rx: /\b(?:sabao|lava[\s-]*roupas?)\s*(?:em\s*)?po\b|\b(?:omo|brilhante|tixan|ariel)\b.*\bpo\b/ },
    { tag: 'sabao_liquido', rx: /\b(?:sabao|lava[\s-]*roupas?)\s*liquido\b|\b(?:omo|brilhante|ariel)\b.*\bliquido\b/ },
    { tag: 'amaciante', rx: /\b(?:amaciante|downy|comfort)\b/ },
    { tag: 'detergente', rx: /\b(?:detergente|ype|limpol|minuano)\b/ },
    { tag: 'agua_sanitaria', rx: /\b(?:agua\s*sanitaria|qboa|candida)\b/ },
    { tag: 'desinfetante', rx: /\b(?:desinfetante|pinho\s*sol|lysoform)\b/ },
  ],
  [
    { tag: 'manteiga', rx: /\bmanteiga\b/ },
    { tag: 'margarina', rx: /\bmargarina\b/ },
  ],
  [
    { tag: 'tomate_pelado', rx: /\b(?:tomate\s*pelado|tom\.?\s*pel(?:ado)?)\b/ },
    { tag: 'extrato_tomate', rx: /\b(?:extrato\s*(?:de\s*)?tomate|extr\.?\s*tom(?:ate)?)\b/ },
    { tag: 'passata', rx: /\bpassata\b/ },
    { tag: 'molho_tomate', rx: /\b(?:molho\s*(?:de\s*)?tomate|mol\.?\s*tom(?:ate)?)\b/ },
    { tag: 'tomate_fresco', rx: /\btomate\b/ },
  ],
  [
    { tag: 'guioza', rx: /\b(?:guioza|gyoza)\b/ },
    { tag: 'hamburguer', rx: /\bhamburguer\b/ },
    { tag: 'nuggets', rx: /\bnuggets?\b/ },
    { tag: 'lasanha', rx: /\blasanha\b/ },
    { tag: 'pao_queijo', rx: /\bpao\s*(?:de\s*)?queijo\b/ },
  ],
  [
    { tag: 'papel_higienico', rx: /\bpapel\s*higienico\b/ },
    { tag: 'papel_toalha', rx: /\bpapel\s*toalha\b/ },
    { tag: 'guardanapo', rx: /\bguardanapo\b/ },
  ],
  [
    { tag: 'shampoo', rx: /\b(?:shampoo|xampu)\b/ },
    { tag: 'condicionador', rx: /\bcondicionador\b/ },
    { tag: 'sabonete', rx: /\bsabonete\b/ },
    { tag: 'desodorante', rx: /\bdesodorante\b/ },
    { tag: 'creme_dental', rx: /\b(?:creme\s*dental|pasta\s*de\s*dente)\b/ },
    { tag: 'fio_dental', rx: /\bfio\s*dental\b/ },
    { tag: 'enxaguante', rx: /\benxaguante\b/ },
  ],
  [
    { tag: 'agua_sanitaria_vs_agua', rx: /\b(?:agua\s*sanitaria|agua\s*oxigenada|agua\s*micelar)\b/ },
    { tag: 'agua_potavel', rx: /\bagua\b/ },
  ],
];

export function areDescriptionsFamilyCompatible(descA: string, descB: string): boolean {
  const normA = normalizeEquivalentProductKey(decompactGluedFiscalText(descA || ''));
  const normB = normalizeEquivalentProductKey(decompactGluedFiscalText(descB || ''));
  if (!normA || !normB) return true;

  for (const group of EXCLUSIVE_FAMILY_GROUPS) {
    const tagA = group.find((g) => g.rx.test(normA))?.tag;
    const tagB = group.find((g) => g.rx.test(normB))?.tag;
    if (tagA && tagB && tagA !== tagB) {
      return false;
    }
  }
  return true;
}

function computeConservativeTokenSimilarity(
  tokensA: string[],
  tokensB: string[],
  descA: string,
  descB: string
): number {
  if (!areDescriptionsFamilyCompatible(descA, descB)) return 0;

  // Compact glued-word exact/core check before token comparison (Rule 1)
  const compactA = normalizeCompactKey(descA);
  const compactB = normalizeCompactKey(descB);
  if (compactA && compactB) {
    if (compactA === compactB) return 0.99;
    const coreA = normalizeCompactCoreKey(descA);
    const coreB = normalizeCompactCoreKey(descB);
    if (coreA && coreB && coreA.length >= 5 && coreA === coreB) {
      return 0.96;
    }
  }

  if (tokensA.length === 0 || tokensB.length === 0) return 0;

  const setA = new Set(tokensA);
  const setB = new Set(tokensB);
  let sharedCount = 0;
  let longestSharedLen = 0;
  for (const t of setA) {
    if (setB.has(t)) {
      sharedCount++;
      if (t.length > longestSharedLen) longestSharedLen = t.length;
    }
  }

  if (sharedCount > 0) {
    const unionSize = new Set([...setA, ...setB]).size;
    const jaccard = sharedCount / unionSize;
    const minSize = Math.min(setA.size, setB.size);
    const containment = sharedCount / minSize;

    // Exact single meaningful core token match (e.g., "cafe" vs "cafe", "azeite" vs "azeite")
    if (setA.size === 1 && setB.size === 1 && sharedCount === 1 && longestSharedLen >= 4) {
      return 0.92;
    }

    // Multi-token match with strong overlap (e.g., "cream cheese philadelphia" vs "cream cheese danubio")
    if (sharedCount >= 2 && (jaccard >= 0.45 || containment >= 0.6)) {
      return 0.78 + Math.min(0.18, jaccard * 0.18);
    }

    // Single token completely contained on smaller side with high overall overlap and long specific token
    if (sharedCount === 1 && containment === 1 && jaccard >= 0.5 && longestSharedLen >= 5) {
      return 0.76;
    }
  }

  // Contained root/keyword matching (Rule 1: e.g. BANANA, LIMAO, MARMITA LIVUP, PARMALAT, GRANO SQUARE, JASMINE)
  if (compactA && compactB) {
    const rootsA = extractContainedRoots(compactA);
    const rootsB = extractContainedRoots(compactB);
    if (rootsA.length > 0 && rootsB.length > 0) {
      const sharedRoots = rootsA.filter((r) => rootsB.includes(r));
      if (sharedRoots.length >= 2) {
        return 0.84;
      }
      if (sharedRoots.length === 1) {
        const root = sharedRoots[0];
        // Brand+product specific roots that uniquely identify a single product line
        // Nota: marcas multi-produto de laticínios (ex: 'atilatte') NUNCA entram sozinhas aqui
        // para impedir que "Iogurte Atilatte 170g" herde "Creme de ricota Atilatte".
        const highSpecificityRoots = new Set([
          'marmitalivup', 'livup', 'granosquare', 'feelgood', 'longway',
          'gatorade', 'cocacola', 'carnemoida', 'patinho', 'paodequeijo', 'queijominas',
          'frutacongelada', 'guioza', 'gyoza', 'granola', 'cookie', 'banana', 'limao',
          'creamcheese', 'requeijao', 'mussarela', 'mucarela', 'heineken', 'azeite',
        ]);
        if (highSpecificityRoots.has(root)) {
          return 0.77;
        }
      }
    }
  }

  return 0;
}

/**
 * Collects pre-existing non-legacy subcategories explicitly adopted by the user
 * in `manualOverride` `ean_mappings` or `item_preferences`.
 * Used ONLY to preserve already-established user patterns without inventing new labels.
 */
export function collectAllowedUserSubcategoriesByLocal(
  existingMappings: Record<string, EANMapping>,
  itemPreferences: Record<string, ItemPreference>
): Record<string, string[]> {
  const byLocal: Record<string, Set<string>> = {};

  const register = (rawOnde?: string | null, rawSub?: string | null) => {
    const cleanOnde = (rawOnde || '').trim();
    const cleanSub = (rawSub || '').trim();
    if (!cleanOnde || !cleanSub || isLegacyBannedSubcategory(cleanSub)) return;
    const loc = normalizeStorageLocationForDisplay(cleanOnde);
    const officialList = SUBCATEGORIAS_POR_LOCAL[loc] || [];
    const subNorm = normalizeEquivalentProductKey(cleanSub);
    if (officialList.some((s) => normalizeEquivalentProductKey(s) === subNorm)) {
      return; // Already official
    }
    if (!byLocal[loc]) byLocal[loc] = new Set<string>();
    byLocal[loc].add(cleanSub);
  };

  for (const m of Object.values(existingMappings || {})) {
    if (m.manualOverride) {
      register(m.ondeGuardamos, m.subcategoria || m.categoria);
    }
  }

  for (const pref of Object.values(itemPreferences || {})) {
    register(pref.ondeGuardamos, pref.subcategoria || pref.category);
  }

  const out: Record<string, string[]> = {};
  for (const [loc, set] of Object.entries(byLocal)) {
    if (set.size > 0) out[loc] = Array.from(set);
  }
  return out;
}

/**
 * Finds a learned mapping for an item:
 * 1. Exact valid EAN match (all 4 levels + SKU if manual override).
 * 2. Exact normalized original description match (eq::<norm>).
 * 3. Conservative core-token match against manual overrides (inherits Onde guardamos -> Subcategoria -> Produto genérico, preserving the item's own SKU!).
 */
export function findLearnedMappingForItem(
  item: Pick<PurchaseItem, 'ean' | 'codigoProduto' | 'unidade' | 'descricaoOriginal' | 'marca'>,
  existingMappings: Record<string, EANMapping>,
  options?: { manualOnly?: boolean; issuerCnpj?: string }
): LearnedMatchResult | null {
  const manualOnly = Boolean(options?.manualOnly);
  const issuerCnpjDigits = normalizeCnpjDigits(options?.issuerCnpj);
  const isStoreLocked = isWeighableOrInternalScaleItem(item);

  // Rule 2: Global GTIN/EAN priority (ONLY when NOT an internal '2...' scale/weighable item)
  const cleanEan = !isStoreLocked && isGlobalGtinCode(item.ean) ? String(item.ean).trim().replace(/\D/g, '') : '';
  if (cleanEan && existingMappings[cleanEan]) {
    const m = existingMappings[cleanEan];
    if (!manualOnly || m.manualOverride) {
      return { mapping: m, isEquivalentOnly: false };
    }
  }

  // Rule 3: Strict [Compact Description + Issuer CNPJ] key for weighable / internal-scale ("2...") items
  if (isStoreLocked) {
    const storeKey = buildStoreScopedItemKey(issuerCnpjDigits, item.descricaoOriginal);
    if (storeKey && existingMappings[storeKey]) {
      const m = existingMappings[storeKey];
      if (!manualOnly || m.manualOverride) {
        return { mapping: m, isEquivalentOnly: false };
      }
    }
  }

  const eqKey = normalizeEquivalentProductKey(item.descricaoOriginal || '');
  if (!isStoreLocked && eqKey && existingMappings[`eq::${eqKey}`]) {
    const m = existingMappings[`eq::${eqKey}`];
    if (!manualOnly || m.manualOverride) {
      return { mapping: m, isEquivalentOnly: false };
    }
  }

  const itemCompact = normalizeCompactKey(item.descricaoOriginal || '');
  const itemCompactCore = normalizeCompactCoreKey(item.descricaoOriginal || '');
  if (!itemCompact) return null;

  // Compact exact/core check across saved mappings (respecting store isolation for store_item entries)
  for (const m of Object.values(existingMappings)) {
    if (manualOnly && !m.manualOverride) continue;
    if (m.lookupType === 'store_item' || m.ean.startsWith('store::')) {
      if (!issuerCnpjDigits || !m.ean.startsWith(`store::${issuerCnpjDigits}::`)) {
        continue;
      }
    } else if (isStoreLocked && issuerCnpjDigits && !m.manualOverride) {
      // Non-manual global mappings must NOT cross-match weighable/scale items across different markets
      continue;
    }

    const mCompact = normalizeCompactKey(m.descricaoOriginal || '');
    const mCompactCore = normalizeCompactCoreKey(m.descricaoOriginal || '');
    if (mCompact && (mCompact === itemCompact || (itemCompactCore.length >= 5 && mCompactCore === itemCompactCore))) {
      return { mapping: m, isEquivalentOnly: false };
    }
  }

  const decompactedDesc = decompactGluedFiscalText(item.descricaoOriginal || '');
  const itemTokens = extractCoreProductTokens(decompactedDesc, item.marca);
  if (itemTokens.length === 0) return null;

  const manualEntries = Object.values(existingMappings).filter((m) => {
    if (!m.manualOverride) return false;
    if (m.lookupType === 'store_item' || m.ean.startsWith('store::')) {
      return Boolean(issuerCnpjDigits && m.ean.startsWith(`store::${issuerCnpjDigits}::`));
    }
    return true;
  });

  let bestMatch: { mapping: EANMapping; score: number } | null = null;
  for (const m of manualEntries) {
    const sourceText = m.descricaoOriginal || m.produtoGenerico || '';
    const mTokens = extractCoreProductTokens(decompactGluedFiscalText(sourceText), m.marca);
    if (mTokens.length === 0) continue;

    const score = computeConservativeTokenSimilarity(
      itemTokens,
      mTokens,
      item.descricaoOriginal || '',
      sourceText
    );
    if (score > 0 && (!bestMatch || score > bestMatch.score)) {
      bestMatch = { mapping: m, score };
    }
  }

  if (bestMatch) {
    return { mapping: bestMatch.mapping, isEquivalentOnly: true };
  }

  return null;
}

/**
 * Builds an index over the user's previous purchases (`compras`) so newly imported items
 * reuse the exact classification (`produtoGenerico`, `ondeGuardamos`, `subcategoria`/`category`)
 * already adopted by the user before invoking AI or local heuristics.
 */
export function buildHistoricalClassificationIndex(
  historicalCompras: Compra[],
  itemPreferences: Record<string, ItemPreference>,
  allowedUserSubcategoriesByLocal?: Record<string, string[]>
): HistoricalClassificationIndex {
  const byEan = new Map<string, HistoricalCandidateEntry>();
  const byCnpjAndCompactKey = new Map<string, HistoricalCandidateEntry>();
  const byCompactKey = new Map<string, HistoricalCandidateEntry>();
  const byCompactCoreKey = new Map<string, HistoricalCandidateEntry>();
  const byEqKey = new Map<string, HistoricalCandidateEntry>();
  const byNormName = new Map<string, HistoricalCandidateEntry>();
  const byGenericKey = new Map<
    string,
    { produtoGenerico: string; ondeGuardamos: string; subcategoria: string; count: number; date: string }
  >();
  const dedupedEntries = new Map<string, HistoricalCandidateEntry>();

  // Sort newest first so ties naturally prefer the user's latest established classification
  const sortedCompras = [...(historicalCompras || [])].sort((a, b) =>
    (b.data || b.createdAt || '').localeCompare(a.data || a.createdAt || '')
  );

  const registerBest = (
    map: Map<string, HistoricalCandidateEntry>,
    key: string,
    candidate: HistoricalCandidateEntry
  ) => {
    const existing = map.get(key);
    if (!existing) {
      map.set(key, { ...candidate });
      return;
    }
    // Same generic classification -> increment frequency count
    if (
      normalizeItemName(existing.produtoGenerico) === normalizeItemName(candidate.produtoGenerico) &&
      existing.ondeGuardamos === candidate.ondeGuardamos &&
      existing.subcategoria === candidate.subcategoria
    ) {
      existing.count += 1;
      if (candidate.date > existing.date) existing.date = candidate.date;
      return;
    }
    // Prefer candidate with explicit user preference, otherwise keep newest (sortedCompras is newest-first)
    if (candidate.hasUserPreference && !existing.hasUserPreference) {
      map.set(key, { ...candidate });
    }
  };

  for (const compra of sortedCompras) {
    const compraDate = compra.data || compra.createdAt || '';
    const cnpjDigits = normalizeCnpjDigits(compra.cnpj);

    for (const item of compra.itens || []) {
      const prodGen = (item.produtoGenerico || '').trim();
      if (
        !prodGen ||
        prodGen === 'Não classificado' ||
        item.confiancaClassificacao === 'nao_classificado'
      ) {
        continue;
      }

      const genericKey = normalizeItemName(prodGen);
      const pref = genericKey ? itemPreferences[genericKey] : undefined;
      const hasPrefHierarchy = Boolean(pref && (pref.ondeGuardamos || pref.subcategoria || pref.category));

      const constrained = constrainToOfficialTaxonomy({
        ondeGuardamos: hasPrefHierarchy ? pref?.ondeGuardamos || item.ondeGuardamos : item.ondeGuardamos,
        subcategoria: hasPrefHierarchy
          ? pref?.subcategoria || pref?.category || item.subcategoria || item.categoria
          : item.subcategoria || item.categoria,
        categoria: hasPrefHierarchy ? pref?.category || item.categoria : item.categoria,
        produtoGenerico: prodGen,
        descricaoOriginal: item.descricaoOriginal,
        manualOverride: hasPrefHierarchy,
        allowedUserSubcategoriesByLocal,
      });

      const isStoreScoped = isWeighableOrInternalScaleItem(item);
      const cleanEan = !isStoreScoped && isGlobalGtinCode(item.ean)
        ? String(item.ean).trim().replace(/\D/g, '')
        : '';
      const compactKey = normalizeCompactKey(item.descricaoOriginal || '');
      const compactCoreKey = normalizeCompactCoreKey(item.descricaoOriginal || '');
      const eqKey = normalizeEquivalentProductKey(item.descricaoOriginal || '');
      const normName = normalizeItemName(item.descricaoOriginal || '');
      const decompacted = decompactGluedFiscalText(item.descricaoOriginal || prodGen);
      const coreTokens = extractCoreProductTokens(decompacted, item.marca);

      const entry: HistoricalCandidateEntry = {
        ean: cleanEan,
        cnpjDigits,
        isStoreScoped,
        compactKey,
        compactCoreKey,
        eqKey,
        normName,
        coreTokens,
        descricaoOriginal: item.descricaoOriginal || prodGen,
        produtoGenerico: prodGen,
        ondeGuardamos: constrained.ondeGuardamos,
        subcategoria: constrained.subcategoria,
        marca: item.marca && item.marca !== 'Não identificada' ? item.marca : undefined,
        tamanho: item.tamanho && item.tamanho !== 'Padrão' ? item.tamanho : undefined,
        variante: item.variante || undefined,
        date: compraDate,
        count: 1,
        hasUserPreference: Boolean(pref),
      };

      // Global GTIN index (strictly excludes internal '2...' scale codes)
      if (cleanEan) registerBest(byEan, cleanEan, entry);

      // Strict [CNPJ + Compact Description] index for Rule 3
      if (cnpjDigits && compactKey) {
        registerBest(byCnpjAndCompactKey, `${cnpjDigits}::${compactKey}`, entry);
      }
      if (cnpjDigits && compactCoreKey && compactCoreKey.length >= 5) {
        registerBest(byCnpjAndCompactKey, `${cnpjDigits}::core::${compactCoreKey}`, entry);
      }

      // General description indexes (for non-store-locked items)
      if (!isStoreScoped) {
        if (compactKey) registerBest(byCompactKey, compactKey, entry);
        if (compactCoreKey && compactCoreKey.length >= 5) {
          registerBest(byCompactCoreKey, compactCoreKey, entry);
        }
        if (eqKey) registerBest(byEqKey, eqKey, entry);
        if (normName) registerBest(byNormName, normName, entry);
      }

      if (genericKey) {
        const curGen = byGenericKey.get(genericKey);
        if (!curGen) {
          byGenericKey.set(genericKey, {
            produtoGenerico: prodGen,
            ondeGuardamos: constrained.ondeGuardamos,
            subcategoria: constrained.subcategoria,
            count: 1,
            date: compraDate,
          });
        } else if (
          curGen.ondeGuardamos === constrained.ondeGuardamos &&
          curGen.subcategoria === constrained.subcategoria
        ) {
          curGen.count += 1;
        }
      }

      const dedupKey = `${genericKey}::${cnpjDigits || 'global'}::${compactKey || cleanEan || prodGen.toLowerCase()}`;
      registerBest(dedupedEntries, dedupKey, entry);
    }
  }

  return {
    byEan,
    byCnpjAndCompactKey,
    byCompactKey,
    byCompactCoreKey,
    byEqKey,
    byNormName,
    byGenericKey,
    entries: Array.from(dedupedEntries.values()),
  };
}

export function findHistoricalMatchForItem(
  item: Pick<PurchaseItem, 'ean' | 'codigoProduto' | 'unidade' | 'descricaoOriginal' | 'marca'>,
  index: HistoricalClassificationIndex,
  options?: { issuerCnpj?: string }
): HistoricalClassificationMatch | null {
  const issuerCnpjDigits = normalizeCnpjDigits(options?.issuerCnpj);
  const isStoreLocked = isWeighableOrInternalScaleItem(item);
  const compactKey = normalizeCompactKey(item.descricaoOriginal || '');
  const compactCoreKey = normalizeCompactCoreKey(item.descricaoOriginal || '');

  // Priority 1 (Rule 2): Global EAN/GTIN lookup (strictly excludes internal '2...' scale codes)
  const cleanEan = !isStoreLocked && isGlobalGtinCode(item.ean)
    ? String(item.ean).trim().replace(/\D/g, '')
    : '';
  if (cleanEan && index.byEan.has(cleanEan)) {
    const hit = index.byEan.get(cleanEan)!;
    return {
      produtoGenerico: hit.produtoGenerico,
      ondeGuardamos: hit.ondeGuardamos,
      subcategoria: hit.subcategoria,
      marca: hit.marca,
      tamanho: hit.tamanho,
      variante: hit.variante,
      descricaoOriginal: hit.descricaoOriginal,
      matchType: 'ean',
      score: 1.0,
    };
  }

  // Priority 2 (Rule 3): Strict [Compact Description + Issuer CNPJ] guard for weighable / internal-scale ("2...") items
  if (isStoreLocked) {
    if (issuerCnpjDigits && compactKey) {
      const exactStoreHit =
        index.byCnpjAndCompactKey.get(`${issuerCnpjDigits}::${compactKey}`) ||
        (compactCoreKey.length >= 5
          ? index.byCnpjAndCompactKey.get(`${issuerCnpjDigits}::core::${compactCoreKey}`)
          : undefined);
      if (exactStoreHit) {
        return {
          produtoGenerico: exactStoreHit.produtoGenerico,
          ondeGuardamos: exactStoreHit.ondeGuardamos,
          subcategoria: exactStoreHit.subcategoria,
          marca: exactStoreHit.marca,
          tamanho: exactStoreHit.tamanho,
          variante: exactStoreHit.variante,
          descricaoOriginal: exactStoreHit.descricaoOriginal,
          matchType: 'store_exact',
          score: 0.99,
        };
      }
    }

    // For weighable / internal-scale items, only allow similarity matching within the SAME issuer CNPJ
    // (or if neither item has a CNPJ recorded). NEVER cross-match across different supermarket CNPJs!
    const decompactedDesc = decompactGluedFiscalText(item.descricaoOriginal || '');
    const itemTokens = extractCoreProductTokens(decompactedDesc, item.marca);
    let bestStore: { entry: HistoricalCandidateEntry; score: number } | null = null;
    for (const candidate of index.entries) {
      if (issuerCnpjDigits && candidate.cnpjDigits && candidate.cnpjDigits !== issuerCnpjDigits) {
        continue;
      }
      if (issuerCnpjDigits && !candidate.cnpjDigits && candidate.isStoreScoped) {
        continue;
      }
      const score = computeConservativeTokenSimilarity(
        itemTokens,
        candidate.coreTokens,
        item.descricaoOriginal || '',
        candidate.descricaoOriginal || candidate.produtoGenerico
      );
      if (score >= 0.78 && (!bestStore || score > bestStore.score)) {
        bestStore = { entry: candidate, score };
      }
    }
    if (bestStore) {
      return {
        produtoGenerico: bestStore.entry.produtoGenerico,
        ondeGuardamos: bestStore.entry.ondeGuardamos,
        subcategoria: bestStore.entry.subcategoria,
        descricaoOriginal: bestStore.entry.descricaoOriginal,
        matchType: 'similarity',
        score: bestStore.score,
      };
    }
    return null;
  }

  // Priority 3 (Rule 1): Smart compact text match (handles glued Mambo words without spaces!)
  if (compactKey && index.byCompactKey.has(compactKey)) {
    const hit = index.byCompactKey.get(compactKey)!;
    return {
      produtoGenerico: hit.produtoGenerico,
      ondeGuardamos: hit.ondeGuardamos,
      subcategoria: hit.subcategoria,
      marca: hit.marca,
      tamanho: hit.tamanho,
      variante: hit.variante,
      descricaoOriginal: hit.descricaoOriginal,
      matchType: 'compact_exact',
      score: 0.99,
    };
  }
  if (compactCoreKey && compactCoreKey.length >= 5 && index.byCompactCoreKey.has(compactCoreKey)) {
    const hit = index.byCompactCoreKey.get(compactCoreKey)!;
    return {
      produtoGenerico: hit.produtoGenerico,
      ondeGuardamos: hit.ondeGuardamos,
      subcategoria: hit.subcategoria,
      marca: hit.marca,
      tamanho: hit.tamanho,
      variante: hit.variante,
      descricaoOriginal: hit.descricaoOriginal,
      matchType: 'compact_exact',
      score: 0.97,
    };
  }

  // Priority 4: Exact normalized description key
  const eqKey = normalizeEquivalentProductKey(item.descricaoOriginal || '');
  if (eqKey && index.byEqKey.has(eqKey)) {
    const hit = index.byEqKey.get(eqKey)!;
    return {
      produtoGenerico: hit.produtoGenerico,
      ondeGuardamos: hit.ondeGuardamos,
      subcategoria: hit.subcategoria,
      marca: hit.marca,
      tamanho: hit.tamanho,
      variante: hit.variante,
      descricaoOriginal: hit.descricaoOriginal,
      matchType: 'exact_key',
      score: 0.98,
    };
  }

  const normName = normalizeItemName(item.descricaoOriginal || '');
  if (normName && index.byNormName.has(normName)) {
    const hit = index.byNormName.get(normName)!;
    return {
      produtoGenerico: hit.produtoGenerico,
      ondeGuardamos: hit.ondeGuardamos,
      subcategoria: hit.subcategoria,
      marca: hit.marca,
      tamanho: hit.tamanho,
      variante: hit.variante,
      descricaoOriginal: hit.descricaoOriginal,
      matchType: 'exact_key',
      score: 0.96,
    };
  }

  // Priority 5 (Rule 1): Decompacted token similarity + contained keyword/radical matching
  const decompactedDesc = decompactGluedFiscalText(item.descricaoOriginal || '');
  const itemTokens = extractCoreProductTokens(decompactedDesc, item.marca);

  let best: { entry: HistoricalCandidateEntry; score: number } | null = null;
  for (const candidate of index.entries) {
    const score = computeConservativeTokenSimilarity(
      itemTokens,
      candidate.coreTokens,
      item.descricaoOriginal || '',
      candidate.descricaoOriginal || candidate.produtoGenerico
    );
    if (score <= 0) continue;

    if (
      !best ||
      score > best.score + 0.01 ||
      (Math.abs(score - best.score) <= 0.01 &&
        ((candidate.hasUserPreference && !best.entry.hasUserPreference) ||
          candidate.count > best.entry.count ||
          (candidate.count === best.entry.count && candidate.date > best.entry.date)))
    ) {
      best = { entry: candidate, score };
    }
  }

  if (best) {
    return {
      produtoGenerico: best.entry.produtoGenerico,
      ondeGuardamos: best.entry.ondeGuardamos,
      subcategoria: best.entry.subcategoria,
      descricaoOriginal: best.entry.descricaoOriginal,
      matchType: 'similarity',
      score: best.score,
    };
  }

  return null;
}

function buildLearnedExamplesPayload(
  existingMappings: Record<string, EANMapping>,
  historicalIndex: HistoricalClassificationIndex,
  allowedUserSubcategoriesByLocal?: Record<string, string[]>
) {
  const examples: Array<{
    descricaoOriginal: string;
    ondeGuardamos: string;
    subcategoria: string;
    produtoGenerico: string;
    marca?: string;
  }> = [];
  const seen = new Set<string>();

  // 1. Prioritize manual overrides first
  for (const m of Object.values(existingMappings)) {
    if (!m.manualOverride || !m.produtoGenerico || m.produtoGenerico === 'Não classificado') continue;
    const key = `${normalizeEquivalentProductKey(m.descricaoOriginal || m.produtoGenerico)}::${normalizeItemName(m.produtoGenerico)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const constrained = constrainToOfficialTaxonomy({
      ondeGuardamos: m.ondeGuardamos,
      subcategoria: m.subcategoria || m.categoria,
      categoria: m.categoria,
      produtoGenerico: m.produtoGenerico,
      descricaoOriginal: m.descricaoOriginal,
      manualOverride: true,
      allowedUserSubcategoriesByLocal,
    });
    examples.push({
      descricaoOriginal: m.descricaoOriginal || m.produtoGenerico,
      ondeGuardamos: constrained.ondeGuardamos,
      subcategoria: constrained.subcategoria,
      produtoGenerico: m.produtoGenerico,
      marca: m.marca,
    });
    if (examples.length >= 25) break;
  }

  // 2. Complement with user's most established historical patterns
  const sortedHistory = [...historicalIndex.entries].sort(
    (a, b) =>
      Number(b.hasUserPreference) - Number(a.hasUserPreference) ||
      b.count - a.count ||
      b.date.localeCompare(a.date)
  );
  for (const h of sortedHistory) {
    if (examples.length >= 40) break;
    const key = `${normalizeEquivalentProductKey(h.descricaoOriginal || h.produtoGenerico)}::${normalizeItemName(h.produtoGenerico)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    examples.push({
      descricaoOriginal: h.descricaoOriginal || h.produtoGenerico,
      ondeGuardamos: h.ondeGuardamos,
      subcategoria: h.subcategoria,
      produtoGenerico: h.produtoGenerico,
      marca: h.marca,
    });
  }

  return examples;
}

function resolveHierarchyFields(
  rawOnde?: string,
  rawSubcat?: string,
  rawLegacyCat?: string,
  genericName?: string,
  rawDescOriginal?: string,
  manualOverride?: boolean,
  allowedUserSubcategoriesByLocal?: Record<string, string[]>
): { ondeGuardamos: string; categoria: string; subcategoria: string; subgenerico: string } {
  return constrainToOfficialTaxonomy({
    ondeGuardamos: rawOnde,
    subcategoria: rawSubcat,
    categoria: rawLegacyCat,
    produtoGenerico: genericName,
    descricaoOriginal: rawDescOriginal,
    manualOverride,
    allowedUserSubcategoriesByLocal,
  });
}

function applyItemPreferenceAndHistoryConsistency(
  item: PurchaseItem,
  itemPreferences: Record<string, ItemPreference>,
  historicalIndex: HistoricalClassificationIndex,
  allowedUserSubcategoriesByLocal?: Record<string, string[]>,
  options?: { isManualMapping?: boolean; mappingUpdatedAt?: string }
): void {
  let prodGen = (item.produtoGenerico || '').trim();
  if (prodGen && prodGen !== 'Não classificado') {
    const canonical = resolveCanonicalProductFamily({
      produtoGenerico: prodGen,
      ondeGuardamos: item.ondeGuardamos,
      subcategoria: item.subcategoria,
      categoria: item.categoria,
      descricaoOriginal: item.descricaoOriginal,
      manualOverride: Boolean(options?.isManualMapping),
    });
    if (canonical.isCanonicalFamily) {
      prodGen = canonical.produtoGenerico;
      item.produtoGenerico = canonical.produtoGenerico;
      if (!options?.isManualMapping) {
        item.ondeGuardamos = canonical.ondeGuardamos;
        item.categoria = canonical.categoria;
        item.subcategoria = canonical.subcategoria;
        item.subgenerico = canonical.subgenerico;
      }
    }
  }

  const genericKey = prodGen && prodGen !== 'Não classificado' ? normalizeItemName(prodGen) : '';
  let pref = genericKey ? itemPreferences[genericKey] : undefined;
  if (!pref && prodGen && prodGen !== 'Não classificado') {
    const canonical = resolveCanonicalProductFamily({
      produtoGenerico: prodGen,
      ondeGuardamos: item.ondeGuardamos,
      subcategoria: item.subcategoria,
      categoria: item.categoria,
      descricaoOriginal: item.descricaoOriginal,
      manualOverride: Boolean(options?.isManualMapping),
    });
    if (canonical.isCanonicalFamily) {
      for (const aliasKey of getAliasItemKeysForCanonicalFamily(canonical.canonicalId)) {
        const candidate = itemPreferences[aliasKey];
        if (candidate && (!pref || (candidate.updatedAt || '') > (pref.updatedAt || ''))) {
          pref = candidate;
        }
      }
    }
  }

  // Check if item_preferences has an explicit user category/location preference
  const prefHasHierarchy = Boolean(pref && (pref.ondeGuardamos || pref.subcategoria || pref.category));
  const prefIsNewerOrAuthoritative =
    prefHasHierarchy &&
    (!options?.isManualMapping ||
      !options.mappingUpdatedAt ||
      (pref?.updatedAt || '') >= options.mappingUpdatedAt);

  if (prefIsNewerOrAuthoritative && pref) {
    const constrained = resolveHierarchyFields(
      pref.ondeGuardamos || item.ondeGuardamos,
      pref.subcategoria || item.subcategoria,
      pref.category || item.categoria,
      prodGen,
      item.descricaoOriginal,
      true,
      allowedUserSubcategoriesByLocal
    );
    item.ondeGuardamos = constrained.ondeGuardamos;
    item.categoria = constrained.categoria;
    item.subcategoria = constrained.subcategoria;
    item.subgenerico = constrained.subgenerico;
    return;
  }

  // If not protected by a manual override, align with the user's already-adopted location/subcategory
  // for this exact generic product in previous purchases
  if (!options?.isManualMapping && genericKey && historicalIndex.byGenericKey.has(genericKey)) {
    const histGroup = historicalIndex.byGenericKey.get(genericKey)!;
    const histCanonical = resolveCanonicalProductFamily({
      produtoGenerico: histGroup.produtoGenerico,
      ondeGuardamos: histGroup.ondeGuardamos,
      subcategoria: histGroup.subcategoria,
      descricaoOriginal: item.descricaoOriginal,
      manualOverride: false,
    });
    const constrained = resolveHierarchyFields(
      histCanonical.ondeGuardamos,
      histCanonical.subcategoria,
      histCanonical.categoria,
      histCanonical.produtoGenerico,
      item.descricaoOriginal,
      false,
      allowedUserSubcategoriesByLocal
    );
    item.produtoGenerico = histCanonical.produtoGenerico;
    item.ondeGuardamos = constrained.ondeGuardamos;
    item.categoria = constrained.categoria;
    item.subcategoria = constrained.subcategoria;
    item.subgenerico = constrained.subgenerico;
    return;
  }

  // Always guarantee strict official 5-level taxonomy compliance
  const constrained = resolveHierarchyFields(
    item.ondeGuardamos,
    item.subcategoria,
    item.categoria,
    prodGen,
    item.descricaoOriginal,
    Boolean(options?.isManualMapping),
    allowedUserSubcategoriesByLocal
  );
  item.ondeGuardamos = constrained.ondeGuardamos;
  item.categoria = constrained.categoria;
  item.subcategoria = constrained.subcategoria;
  item.subgenerico = constrained.subgenerico;
}

function enrichItemSkuFromDeterministicNormalizer(
  item: PurchaseItem,
  accumulatedGenerics: Set<string>,
  options?: { overwriteHierarchy?: boolean; allowedUserSubcategoriesByLocal?: Record<string, string[]> }
): void {
  const fallback = normalizeFiscalProduct(
    {
      descricao_original: item.descricaoOriginal,
      ean: isValidEanCode(item.ean) ? item.ean : null,
      unidade: item.unidade,
      quantidade: item.quantidade,
    },
    { existingGenericProducts: Array.from(accumulatedGenerics) }
  );

  item.descricaoNormalizada = item.descricaoNormalizada || fallback.descricao_normalizada;
  item.marca =
    item.marca && item.marca !== 'Não identificada'
      ? item.marca
      : fallback.marca || 'Não identificada';
  item.linha = item.linha ?? fallback.linha;
  item.tamanho =
    item.tamanho && item.tamanho !== 'Padrão'
      ? item.tamanho
      : fallback.tamanho || 'Padrão';
  item.variante =
    item.variante || [fallback.variante, fallback.sabor].filter(Boolean).join(', ');
  item.sabor = item.sabor ?? fallback.sabor;
  item.formato = item.formato ?? fallback.formato;
  item.skuDescritivo = item.skuDescritivo ?? fallback.sku_descritivo;
  item.unidadeMedidaSku = item.unidadeMedidaSku ?? fallback.unidade_medida;
  item.quantidadeEmbalagem = item.quantidadeEmbalagem ?? fallback.quantidade_embalagem;
  item.eanConfirmado = item.eanConfirmado ?? fallback.ean_confirmado;
  item.skuConfirmado = item.skuConfirmado ?? fallback.sku_confirmado;
  item.confiancaSku = item.confiancaSku ?? fallback.confianca_sku;

  if (options?.overwriteHierarchy) {
    let targetLocal: string = fallback.local_armazenamento;
    let targetCategoria: string = fallback.categoria;
    let targetSub: string = fallback.subcategoria;
    let targetGeneric: string = fallback.produto_generico;
    let targetConf: ClassificationConfidence =
      fallback.produto_generico === 'Não classificado'
        ? 'nao_classificado'
        : fallback.revisao_necessaria
        ? 'baixa'
        : 'alta';

    // If deterministic normalizer still couldn't classify, consult structured calibration profile (Rule 5)
    if (targetGeneric === 'Não classificado') {
      const profile = matchStructuredCalibrationProfile(item.descricaoOriginal);
      if (profile) {
        targetLocal = profile.ondeGuardamos;
        targetCategoria = profile.categoria;
        targetSub = profile.subcategoria;
        targetGeneric = profile.produtoGenerico;
        targetConf = 'alta';
        if (profile.defaultMarca && (!item.marca || item.marca === 'Não identificada')) {
          item.marca = profile.defaultMarca;
        }
      }
    }

    const constrained = resolveHierarchyFields(
      targetLocal,
      targetSub,
      targetCategoria,
      targetGeneric,
      item.descricaoOriginal,
      false,
      options.allowedUserSubcategoriesByLocal
    );
    item.ondeGuardamos = constrained.ondeGuardamos;
    item.categoria = constrained.categoria;
    item.subcategoria = constrained.subcategoria;
    item.subgenerico = constrained.subgenerico;
    item.produtoGenerico = targetGeneric;
    item.confiancaClassificacao = targetConf;
    item.fonteClassificacao = item.fonteClassificacao || 'descricao_fiscal';
    item.confiancaProdutoGenerico =
      targetGeneric !== 'Não classificado' && fallback.produto_generico === 'Não classificado'
        ? 0.92
        : fallback.confianca_produto_generico;
    item.confiancaSubcategoria =
      targetGeneric !== 'Não classificado' && fallback.produto_generico === 'Não classificado'
        ? 0.9
        : fallback.confianca_subcategoria;
    item.confiancaLocal =
      targetGeneric !== 'Não classificado' && fallback.produto_generico === 'Não classificado'
        ? 0.9
        : fallback.confianca_local;
    const needsRev =
      targetGeneric !== 'Não classificado' && fallback.produto_generico === 'Não classificado'
        ? false
        : fallback.revisao_necessaria;
    item.revisaoNecessaria = needsRev;
    item.requerRevisao = needsRev;
    item.motivoRevisao =
      targetGeneric !== 'Não classificado' && fallback.produto_generico === 'Não classificado'
        ? null
        : fallback.motivo_revisao;
  }
}

function collectKnownGenerics(
  existingMappings: Record<string, EANMapping>,
  historicalCompras: Compra[],
  extraGenerics?: string[]
): string[] {
  const set = new Set<string>();
  for (const g of extraGenerics || []) {
    const clean = (g || '').trim();
    if (clean && clean !== 'Não classificado') set.add(clean);
  }
  for (const m of Object.values(existingMappings || {})) {
    const name = (m.produtoGenerico || '').trim();
    if (name && name !== 'Não classificado') set.add(name);
  }
  for (const c of historicalCompras || []) {
    for (const it of c.itens || []) {
      const name = (it.produtoGenerico || '').trim();
      if (name && name !== 'Não classificado') set.add(name);
    }
  }
  return Array.from(set).sort();
}

/**
 * Classifies purchase items into Recompra's 4-level household hierarchy:
 * Onde guardamos -> Subcategoria -> Produto genérico -> SKU (marca, tamanho, variante).
 *
 * Strict priority order:
 * 1. `manualOverride` in `ean_mappings` and saved user preferences in `item_preferences`
 * 2. Non-manual saved `ean_mappings` and previous purchase history (`compras`) by EAN,
 *    normalized description key, and conservative description similarity
 * 3. Pre-filled item fields (only if already valid and after checking overrides/preferences/history)
 * 4. Remote Gemini classifier / local deterministic normalizer, strictly constrained to
 *    Recompra's 10 official main categories, official subcategories, and pre-existing user patterns
 *    (NEVER invents new categories, subcategories, or storage locations, and NEVER overwrites manualOverride).
 */
export async function classifyPurchaseItems(
  rawItems: PurchaseItem[],
  options?: ClassifyPurchaseItemsOptions
): Promise<PurchaseItem[]> {
  if (!rawItems || rawItems.length === 0) return [];

  const forceReclassify = Boolean(options?.forceReclassify);
  const issuerCnpj = options?.issuerCnpj || options?.context?.issuerCnpj;
  const issuerCnpjDigits = normalizeCnpjDigits(issuerCnpj);

  let existingMappings: Record<string, EANMapping>;
  let itemPreferences: Record<string, ItemPreference>;
  let historicalCompras: Compra[];
  let catalogProducts: ProductRecord[];

  if (options?.context) {
    existingMappings = options.context.existingMappings || {};
    itemPreferences = options.context.itemPreferences || {};
    historicalCompras = options.context.historicalCompras || [];
    catalogProducts = options.context.catalogProducts || [];
  } else {
    [existingMappings, itemPreferences, historicalCompras, catalogProducts] = await Promise.all([
      getAllEANMappings(),
      getAllItemPreferences(),
      getAllCompras(),
      getAllProducts().catch(() => [] as ProductRecord[]),
    ]);
  }

  // Index product catalog strictly by global GTIN/EAN (Rule 2; excludes internal '2...' codes)
  const catalogByGlobalEan = new Map<string, ProductRecord>();
  for (const prod of catalogProducts || []) {
    if (isGlobalGtinCode(prod.barcode)) {
      catalogByGlobalEan.set(prod.barcode.trim().replace(/\D/g, ''), prod);
    }
  }

  const existingGenerics = collectKnownGenerics(
    existingMappings,
    historicalCompras,
    options?.context?.existingGenerics
  );
  const accumulatedGenerics = new Set<string>(existingGenerics);
  const allowedUserSubcategoriesByLocal = collectAllowedUserSubcategoriesByLocal(
    existingMappings,
    itemPreferences
  );
  const historicalIndex = buildHistoricalClassificationIndex(
    historicalCompras,
    itemPreferences,
    allowedUserSubcategoriesByLocal
  );

  // Rule 4 & Rule 3 sanitization upfront: clean KG1/UN1 units, preserve 3-decimal KG quantities,
  // and move internal '2...' scale barcodes out of `ean` into `codigoProduto`.
  const items: PurchaseItem[] = rawItems.map((it) => sanitizeIncomingItemUnitAndEan(it));
  const unclassifiedItems: { item: PurchaseItem; index: number }[] = [];
  const newMappingsToSave: EANMapping[] = [];

  const queueLearnedEanMappingIfSafe = (item: PurchaseItem) => {
    if (
      !item.produtoGenerico ||
      item.produtoGenerico === 'Não classificado' ||
      item.confiancaClassificacao === 'nao_classificado'
    ) {
      return;
    }

    const eqKey = normalizeEquivalentProductKey(item.descricaoOriginal || '');
    const isStoreLocked = isWeighableOrInternalScaleItem(item);

    // Rule 3: For weighable / internal-scale ("2...") items, persist ONLY under strict store-scoped key
    if (isStoreLocked) {
      const storeKey = buildStoreScopedItemKey(issuerCnpjDigits, item.descricaoOriginal);
      if (!storeKey || existingMappings[storeKey]?.manualOverride) {
        return;
      }
      const resolvedCat =
        item.categoria || inferCategoriaFromSubgenerico(item.subcategoria, item.produtoGenerico, item.descricaoOriginal);
      newMappingsToSave.push({
        ean: storeKey,
        lookupType: 'store_item',
        equivalentKey: eqKey || undefined,
        ondeGuardamos: item.ondeGuardamos,
        categoria: resolvedCat,
        subcategoria: item.subcategoria,
        subgenerico: item.subcategoria,
        produtoGenerico: item.produtoGenerico,
        marca: item.marca || 'Não identificada',
        tamanho: item.tamanho || 'Padrão',
        variante: item.variante || '',
        confiancaClassificacao: item.confiancaClassificacao,
        descricaoOriginal: item.descricaoOriginal,
        updatedAt: new Date().toISOString(),
        manualOverride: false,
      });
      return;
    }

    // Rule 2: Global GTIN/EAN mapping ONLY for valid global barcodes
    if (!isGlobalGtinCode(item.ean)) {
      return;
    }
    const cleanEan = item.ean!.trim().replace(/\D/g, '');
    // NEVER overwrite an existing user manualOverride in ean_mappings
    if (existingMappings[cleanEan]?.manualOverride) {
      return;
    }
    const resolvedCat =
      item.categoria || inferCategoriaFromSubgenerico(item.subcategoria, item.produtoGenerico, item.descricaoOriginal);
    newMappingsToSave.push({
      ean: cleanEan,
      lookupType: 'ean',
      equivalentKey: eqKey || undefined,
      ondeGuardamos: item.ondeGuardamos,
      categoria: resolvedCat,
      subcategoria: item.subcategoria,
      subgenerico: item.subcategoria,
      produtoGenerico: item.produtoGenerico,
      marca: item.marca || 'Não identificada',
      tamanho: item.tamanho || 'Padrão',
      variante: item.variante || '',
      confiancaClassificacao: item.confiancaClassificacao,
      descricaoOriginal: item.descricaoOriginal,
      updatedAt: new Date().toISOString(),
      manualOverride: false,
    });
  };

  // Pass 1: Respect manualOverride -> global EAN (mappings/catalog/history) -> strict [CNPJ+Desc] -> compact & similarity history -> item_preferences
  items.forEach((item, index) => {
    // Priority 1A & 1B: Explicit manualOverride in ean_mappings (exact EAN, strict store key, exact eq::key, compact match, or conservative equivalent)
    const manualLearned = findLearnedMappingForItem(item, existingMappings, {
      manualOnly: true,
      issuerCnpj: issuerCnpjDigits,
    });
    if (manualLearned) {
      const { mapping, isEquivalentOnly } = manualLearned;
      item.produtoGenerico = mapping.produtoGenerico;
      item.ondeGuardamos = mapping.ondeGuardamos;
      item.subcategoria = mapping.subgenerico || mapping.subcategoria || mapping.categoria;
      item.subgenerico = item.subcategoria;
      item.categoria = inferCategoriaFromSubgenerico(
        item.subcategoria,
        item.produtoGenerico,
        item.descricaoOriginal
      );
      item.fonteClassificacao = 'correcao_humana';
      item.requerRevisao = false;
      item.confiancaClassificacao =
        mapping.confiancaClassificacao ||
        (mapping.produtoGenerico === 'Não classificado' ? 'nao_classificado' : 'alta');

      applyItemPreferenceAndHistoryConsistency(
        item,
        itemPreferences,
        historicalIndex,
        allowedUserSubcategoriesByLocal,
        { isManualMapping: true, mappingUpdatedAt: mapping.updatedAt }
      );

      if (!isEquivalentOnly) {
        item.marca = mapping.marca || item.marca || 'Não identificada';
        item.tamanho = mapping.tamanho || item.tamanho || 'Padrão';
        if (mapping.variante !== undefined) {
          item.variante = mapping.variante;
        }
      } else {
        // Equivalent manual override: keep top 3 levels from user pattern, extract THIS item's own SKU
        enrichItemSkuFromDeterministicNormalizer(item, accumulatedGenerics, {
          overwriteHierarchy: false,
          allowedUserSubcategoriesByLocal,
        });
      }

      if (item.produtoGenerico && item.produtoGenerico !== 'Não classificado') {
        accumulatedGenerics.add(item.produtoGenerico);
      }
      queueLearnedEanMappingIfSafe(item);
      return;
    }

    // Priority 2A: Non-manual saved ean_mappings (exact global EAN, strict store key, or compact exact description)
    const savedMapping = !forceReclassify
      ? findLearnedMappingForItem(item, existingMappings, {
          manualOnly: false,
          issuerCnpj: issuerCnpjDigits,
        })
      : null;
    if (savedMapping && !savedMapping.isEquivalentOnly) {
      const { mapping } = savedMapping;
      item.produtoGenerico = mapping.produtoGenerico;
      item.ondeGuardamos = mapping.ondeGuardamos;
      item.subcategoria = mapping.subgenerico || mapping.subcategoria || mapping.categoria;
      item.subgenerico = item.subcategoria;
      item.categoria = inferCategoriaFromSubgenerico(
        item.subcategoria,
        item.produtoGenerico,
        item.descricaoOriginal
      );
      item.fonteClassificacao = mapping.fonteClassificacao || 'mapeamento_ean_validado';
      item.confiancaClassificacao = mapping.requerRevisao
        ? 'baixa'
        : mapping.confiancaClassificacao ||
          (mapping.produtoGenerico === 'Não classificado' ? 'nao_classificado' : 'alta');
      item.marca = mapping.marca || item.marca || 'Não identificada';
      item.tamanho = mapping.tamanho || item.tamanho || 'Padrão';
      if (mapping.variante !== undefined) {
        item.variante = mapping.variante;
      }
      if (mapping.requerRevisao) {
        item.requerRevisao = true;
        if (mapping.motivoRevisao) {
          item.motivoRevisao = mapping.motivoRevisao;
        }
      } else {
        if (mapping.resolvedGtin && !isEligibleIndustrialGtin(item.ean)) {
          item.ean = mapping.resolvedGtin;
        }
        const commercialDesc = String(
          mapping.cosmos_description || mapping.cosmosDescription || mapping.description || ''
        ).trim();
        if (commercialDesc.length >= 2) {
          item.cosmosDescription = commercialDesc;
          item.nome_comercial = commercialDesc;
          item.skuDescritivo = commercialDesc;
        }
      }
      if (mapping.ncm) item.ncm = mapping.ncm;
      if (mapping.gpc) item.gpc = mapping.gpc;
      const mappedPhoto = mapping.foto_url || mapping.thumbnail;
      if (mappedPhoto) {
        item.thumbnail = mappedPhoto;
        item.foto_url = mappedPhoto;
      }

      applyItemPreferenceAndHistoryConsistency(
        item,
        itemPreferences,
        historicalIndex,
        allowedUserSubcategoriesByLocal,
        { isManualMapping: false, mappingUpdatedAt: mapping.updatedAt }
      );

      if (item.produtoGenerico && item.produtoGenerico !== 'Não classificado') {
        accumulatedGenerics.add(item.produtoGenerico);
      }
      return;
    }

    // Priority 2B (Rule 2): Product catalog direct lookup by global EAN/GTIN before text comparison
    const cleanGlobalEan =
      !isWeighableOrInternalScaleItem(item) && isGlobalGtinCode(item.ean)
        ? item.ean!.trim().replace(/\D/g, '')
        : '';
    if (!forceReclassify && cleanGlobalEan && catalogByGlobalEan.has(cleanGlobalEan)) {
      const catalogHit = catalogByGlobalEan.get(cleanGlobalEan)!;
      // Check if historical purchases ALSO know this global EAN (to inherit user's exact generic/location)
      const histByEan = historicalIndex.byEan.get(cleanGlobalEan);
      if (histByEan) {
        item.produtoGenerico = histByEan.produtoGenerico;
        item.ondeGuardamos = histByEan.ondeGuardamos;
        item.subcategoria = histByEan.subcategoria;
        item.subgenerico = histByEan.subcategoria;
        item.categoria = inferCategoriaFromSubgenerico(
          histByEan.subcategoria,
          histByEan.produtoGenerico,
          item.descricaoOriginal
        );
      } else {
        const normalizedCatalog = normalizeFiscalProduct(
          {
            descricao_original: catalogHit.name || item.descricaoOriginal,
            ean: cleanGlobalEan,
            unidade: item.unidade,
            quantidade: item.quantidade,
          },
          { existingGenericProducts: Array.from(accumulatedGenerics) }
        );
        const targetGen =
          normalizedCatalog.produto_generico !== 'Não classificado'
            ? normalizedCatalog.produto_generico
            : catalogHit.name || item.descricaoOriginal;
        const constrained = resolveHierarchyFields(
          normalizedCatalog.local_armazenamento,
          normalizedCatalog.subcategoria || catalogHit.category,
          normalizedCatalog.categoria || catalogHit.category,
          targetGen,
          catalogHit.name || item.descricaoOriginal,
          false,
          allowedUserSubcategoriesByLocal
        );
        item.produtoGenerico = targetGen;
        item.ondeGuardamos = constrained.ondeGuardamos;
        item.subcategoria = constrained.subcategoria;
        item.subgenerico = constrained.subgenerico;
        item.categoria = constrained.categoria;
      }
      item.confiancaClassificacao = 'alta';
      item.marca = catalogHit.brand || item.marca || 'Não identificada';
      item.tamanho = catalogHit.size || item.tamanho || 'Padrão';
      enrichItemSkuFromDeterministicNormalizer(item, accumulatedGenerics, {
        overwriteHierarchy: false,
        allowedUserSubcategoriesByLocal,
      });
      applyItemPreferenceAndHistoryConsistency(
        item,
        itemPreferences,
        historicalIndex,
        allowedUserSubcategoriesByLocal
      );
      if (item.produtoGenerico && item.produtoGenerico !== 'Não classificado') {
        accumulatedGenerics.add(item.produtoGenerico);
      }
      queueLearnedEanMappingIfSafe(item);
      return;
    }

    // Priority 2C: Previous purchase history match (Global EAN -> strict [CNPJ+Compact] -> compact glued match -> normalized key -> conservative similarity + contained roots)
    const histMatch = !forceReclassify
      ? findHistoricalMatchForItem(item, historicalIndex, { issuerCnpj: issuerCnpjDigits })
      : null;
    if (histMatch) {
      item.produtoGenerico = histMatch.produtoGenerico;
      item.ondeGuardamos = histMatch.ondeGuardamos;
      item.subcategoria = histMatch.subcategoria;
      item.subgenerico = histMatch.subcategoria;
      item.categoria = inferCategoriaFromSubgenerico(
        histMatch.subcategoria,
        histMatch.produtoGenerico,
        item.descricaoOriginal
      );
      item.confiancaClassificacao = 'alta';

      if (
        histMatch.matchType === 'ean' ||
        histMatch.matchType === 'store_exact' ||
        histMatch.matchType === 'compact_exact' ||
        histMatch.matchType === 'exact_key'
      ) {
        item.marca = item.marca && item.marca !== 'Não identificada'
          ? item.marca
          : histMatch.marca || 'Não identificada';
        item.tamanho = item.tamanho && item.tamanho !== 'Padrão'
          ? item.tamanho
          : histMatch.tamanho || 'Padrão';
        if (!item.variante && histMatch.variante) {
          item.variante = histMatch.variante;
        }
      }

      // Extract own SKU metadata if still missing (especially important for similarity matches)
      enrichItemSkuFromDeterministicNormalizer(item, accumulatedGenerics, {
        overwriteHierarchy: false,
        allowedUserSubcategoriesByLocal,
      });

      applyItemPreferenceAndHistoryConsistency(
        item,
        itemPreferences,
        historicalIndex,
        allowedUserSubcategoriesByLocal
      );

      if (item.produtoGenerico && item.produtoGenerico !== 'Não classificado') {
        accumulatedGenerics.add(item.produtoGenerico);
      }
      queueLearnedEanMappingIfSafe(item);
      return;
    }

    // Priority 1C: Direct item_preferences hit by normalized description or pre-filled generic name
    const directDescKey = normalizeItemName(item.descricaoOriginal || '');
    const prefilledGenKey =
      item.produtoGenerico && item.produtoGenerico !== 'Não classificado'
        ? normalizeItemName(item.produtoGenerico)
        : '';
    const directPref =
      (prefilledGenKey && itemPreferences[prefilledGenKey]) ||
      (directDescKey && itemPreferences[directDescKey]) ||
      undefined;
    if (
      !forceReclassify &&
      directPref &&
      (directPref.ondeGuardamos || directPref.subcategoria || directPref.category)
    ) {
      const resolvedGeneric =
        (item.produtoGenerico && item.produtoGenerico !== 'Não classificado'
          ? item.produtoGenerico
          : historicalIndex.byGenericKey.get(directPref.itemKey)?.produtoGenerico) ||
        item.descricaoOriginal;
      item.produtoGenerico = resolvedGeneric;
      item.ondeGuardamos = directPref.ondeGuardamos || item.ondeGuardamos;
      item.subcategoria = directPref.subcategoria || directPref.category || item.subcategoria;
      item.subgenerico = item.subcategoria;
      item.categoria = inferCategoriaFromSubgenerico(
        item.subcategoria,
        resolvedGeneric,
        item.descricaoOriginal
      );
      item.fonteClassificacao = 'correcao_humana';
      item.confiancaClassificacao = 'alta';

      enrichItemSkuFromDeterministicNormalizer(item, accumulatedGenerics, {
        overwriteHierarchy: false,
        allowedUserSubcategoriesByLocal,
      });
      applyItemPreferenceAndHistoryConsistency(
        item,
        itemPreferences,
        historicalIndex,
        allowedUserSubcategoriesByLocal,
        { isManualMapping: true, mappingUpdatedAt: directPref.updatedAt }
      );
      if (item.produtoGenerico && item.produtoGenerico !== 'Não classificado') {
        accumulatedGenerics.add(item.produtoGenerico);
      }
      queueLearnedEanMappingIfSafe(item);
      return;
    }

    // Priority 3: Already pre-classified item (e.g. from XML preview or Barcode modal)
    // Still enforce item_preferences, historical group consistency, and strict official taxonomy!
    if (
      !forceReclassify &&
      item.produtoGenerico &&
      item.produtoGenerico !== 'Não classificado' &&
      item.confiancaClassificacao !== 'nao_classificado' &&
      item.ondeGuardamos &&
      item.subcategoria
    ) {
      applyItemPreferenceAndHistoryConsistency(
        item,
        itemPreferences,
        historicalIndex,
        allowedUserSubcategoriesByLocal
      );
      accumulatedGenerics.add(item.produtoGenerico);
      queueLearnedEanMappingIfSafe(item);
      return;
    }

    unclassifiedItems.push({ item, index });
  });

  if (unclassifiedItems.length === 0) {
    if (!options?.skipPersistMappings && newMappingsToSave.length > 0) {
      const deduped = new Map<string, EANMapping>();
      for (const m of newMappingsToSave) deduped.set(m.ean, m);
      await saveMultipleEANMappings(Array.from(deduped.values()));
    }
    return items;
  }

  // Pass 2: Local deterministic path if remote classifier explicitly skipped
  if (options?.skipRemoteClassifier) {
    unclassifiedItems.forEach(({ item }) => {
      enrichItemSkuFromDeterministicNormalizer(item, accumulatedGenerics, {
        overwriteHierarchy: true,
        allowedUserSubcategoriesByLocal,
      });
      applyItemPreferenceAndHistoryConsistency(
        item,
        itemPreferences,
        historicalIndex,
        allowedUserSubcategoriesByLocal
      );
      if (item.produtoGenerico && item.produtoGenerico !== 'Não classificado') {
        accumulatedGenerics.add(item.produtoGenerico);
      }
      queueLearnedEanMappingIfSafe(item);
    });

    if (!options?.skipPersistMappings && newMappingsToSave.length > 0) {
      const deduped = new Map<string, EANMapping>();
      for (const m of newMappingsToSave) deduped.set(m.ean, m);
      await saveMultipleEANMappings(Array.from(deduped.values()));
    }
    return items;
  }

  // Pass 2.5: Bluesoft Cosmos API Local-First Resolution (before Gemini AI)
  // - Primary route: GET /gtins/{codigo}.json for ANY unseen industrial GTIN (8, 12, 13, 14 digits, not prefix "2")
  // - Strictly SEQUENTIAL (1 by 1) with mandatory 2,000 ms throttle delay and HTTP 429 exponential backoff.
  // - Strictly respects Local-First cache (IndexedDB + Firebase global catalog) before any external call.
  let remainingUnclassified = unclassifiedItems;
  const shouldUseCosmos = !options?.skipCosmosLookup;
  if (shouldUseCosmos && remainingUnclassified.length > 0) {
    const stillUnclassified: { item: PurchaseItem; index: number }[] = [];
    let cosmosDisabledForBatch = false;
    let hadPreviousLiveCosmosCall = false;
    const throttleDelayMs = options?.cosmosThrottleDelayMs ?? COSMOS_THROTTLE_DELAY_MS;

    for (const entry of remainingUnclassified) {
      if (cosmosDisabledForBatch) {
        stillUnclassified.push(entry);
        continue;
      }

      const { item } = entry;
      const cleanGtin = isEligibleIndustrialGtin(item.ean);
      let cosmosRes = null;

      if (cleanGtin) {
        cosmosRes = await lookupProductByGtinLocalFirst(cleanGtin, {
          existingMappings,
          fallbackDescription: item.descricaoOriginal,
          throttleBeforeCallMs: hadPreviousLiveCosmosCall ? throttleDelayMs : 0,
          sleepFn: options?.cosmosSleepFn,
          skipPersist: options?.skipPersistMappings,
          fetcher: options?.cosmosFetcher,
        });
        if (cosmosRes.source === 'cosmos_api' || cosmosRes.source === 'not_found') {
          hadPreviousLiveCosmosCall = true;
        }
      } else if (isWeighableOrInternalScaleItem(item)) {
        if (options?.enableCosmosWeighableSearch === true) {
          cosmosRes = await lookupWeighableOrUnmatchedByDescriptionLocalFirst(item.descricaoOriginal, {
            issuerCnpj: issuerCnpjDigits,
            existingMappings,
            throttleBeforeCallMs: hadPreviousLiveCosmosCall ? throttleDelayMs : 0,
            sleepFn: options?.cosmosSleepFn,
            skipPersist: options?.skipPersistMappings,
            fetcher: options?.cosmosFetcher,
          });
          if (cosmosRes.source === 'cosmos_search' || cosmosRes.source === 'not_found') {
            hadPreviousLiveCosmosCall = true;
          }
        } else {
          // Strict rule: weighable/prefix-2 items stay internal store_scoped with ZERO external Cosmos calls
          recordCosmosApiMetricEvent({ weighableSkippedDelta: 1 });
        }
      } else if (
        item.descricaoOriginal &&
        (options?.cosmosFetcher || typeof window !== 'undefined')
      ) {
        // Non-weighable QR/store-internal item without GTIN: expand abbreviations & strictly score Cosmos candidates
        cosmosRes = await lookupWeighableOrUnmatchedByDescriptionLocalFirst(item.descricaoOriginal, {
          issuerCnpj: issuerCnpjDigits,
          existingMappings,
          throttleBeforeCallMs: hadPreviousLiveCosmosCall ? throttleDelayMs : 0,
          sleepFn: options?.cosmosSleepFn,
          skipPersist: options?.skipPersistMappings,
          fetcher: options?.cosmosFetcher,
        });
        if (cosmosRes.source === 'cosmos_search' || cosmosRes.source === 'not_found') {
          hadPreviousLiveCosmosCall = true;
        }
      }

      if (cosmosRes?.tokenNotConfigured || cosmosRes?.rateLimited || cosmosRes?.authError) {
        cosmosDisabledForBatch = true;
      }

      if (cosmosRes?.needsManualReview) {
        item.requerRevisao = true;
        item.confiancaClassificacao = 'baixa';
        if (cosmosRes.reviewReason) {
          item.motivoRevisao = cosmosRes.reviewReason;
        }
        if (cosmosRes.mapping) {
          newMappingsToSave.push(cosmosRes.mapping);
        }
        stillUnclassified.push(entry);
      } else if (cosmosRes?.mapping && cosmosRes.mapping.produtoGenerico !== 'Não classificado') {
        applyCosmosMappingToPurchaseItem(item, cosmosRes.mapping);
        applyItemPreferenceAndHistoryConsistency(
          item,
          itemPreferences,
          historicalIndex,
          allowedUserSubcategoriesByLocal
        );
        if (item.produtoGenerico && item.produtoGenerico !== 'Não classificado') {
          accumulatedGenerics.add(item.produtoGenerico);
        }
        newMappingsToSave.push(cosmosRes.mapping);
      } else {
        stillUnclassified.push(entry);
      }
    }

    remainingUnclassified = stillUnclassified;
    if (remainingUnclassified.length === 0) {
      if (!options?.skipPersistMappings && newMappingsToSave.length > 0) {
        const deduped = new Map<string, EANMapping>();
        for (const m of newMappingsToSave) deduped.set(m.ean, m);
        await saveMultipleEANMappings(Array.from(deduped.values()));
      }
      return items;
    }
  }

  // Pass 3: Send genuinely new items to classifier in batches with learned + historical examples
  const batchSize = 25;
  const learnedExamples = buildLearnedExamplesPayload(
    existingMappings,
    historicalIndex,
    allowedUserSubcategoriesByLocal
  );

  const invokeRemoteClassifier = async (payload: RemoteClassifyPayload): Promise<any[]> => {
    if (options?.remoteClassifier) {
      return options.remoteClassifier(payload);
    }
    const res = await fetch('/api/gemini/classify-items', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      throw new Error(`Servidor retornou status ${res.status}`);
    }
    const data = await res.json();
    return Array.isArray(data.classifications) ? data.classifications : [];
  };

  try {
    for (let start = 0; start < remainingUnclassified.length; start += batchSize) {
      const batch = remainingUnclassified.slice(start, start + batchSize);
      const payloadItems = batch.map(({ item }) => ({
        id: item.id,
        descricaoOriginal: item.descricaoOriginal,
        ean: isGlobalGtinCode(item.ean) ? item.ean : undefined,
        quantidade: item.quantidade,
        unidade: item.unidade,
        valorUnitario: item.valorUnitario,
      }));

      const classifications = await invokeRemoteClassifier({
        items: payloadItems,
        existingGenericProducts: Array.from(accumulatedGenerics),
        learnedExamples,
        allowedSubcategoriesByLocal: allowedUserSubcategoriesByLocal,
      });

      batch.forEach(({ item }) => {
        const match = classifications.find((c) => String(c.id) === String(item.id));
        const learned = findLearnedMappingForItem(item, existingMappings, {
          manualOnly: true,
          issuerCnpj: issuerCnpjDigits,
        });

        if (match && String(match.produtoGenerico || match.produto_generico || '').trim() !== 'Não classificado') {
          const prodGen = String(match.produtoGenerico || match.produto_generico || 'Não classificado').trim();
          const { ondeGuardamos, categoria, subcategoria, subgenerico } = resolveHierarchyFields(
            match.ondeGuardamos || match.local_armazenamento,
            match.subgenerico || match.subcategoria,
            match.categoria,
            prodGen,
            item.descricaoOriginal,
            false,
            allowedUserSubcategoriesByLocal
          );
          const rawConf = String(match.confiancaClassificacao || '').toLowerCase();
          const conf: ClassificationConfidence =
            rawConf === 'baixa' || rawConf === 'nao_classificado' || rawConf === 'alta'
              ? (rawConf as ClassificationConfidence)
              : prodGen === 'Não classificado'
              ? 'nao_classificado'
              : 'alta';

          if (learned?.isEquivalentOnly && learned.mapping.manualOverride) {
            const lm = learned.mapping;
            const lh = resolveHierarchyFields(
              lm.ondeGuardamos,
              lm.subgenerico || lm.subcategoria,
              lm.categoria,
              lm.produtoGenerico,
              item.descricaoOriginal,
              true,
              allowedUserSubcategoriesByLocal
            );
            item.ondeGuardamos = lh.ondeGuardamos;
            item.categoria = lh.categoria;
            item.subcategoria = lh.subcategoria;
            item.subgenerico = lh.subgenerico;
            item.produtoGenerico = lm.produtoGenerico;
            item.fonteClassificacao = 'correcao_humana';
            item.confiancaClassificacao = 'alta';
          } else {
            item.ondeGuardamos = ondeGuardamos;
            item.categoria = categoria;
            item.subcategoria = subcategoria;
            item.subgenerico = subgenerico;
            item.produtoGenerico = prodGen;
            item.fonteClassificacao = 'descricao_fiscal';
            item.confiancaClassificacao = conf;
          }

          item.descricaoNormalizada = match.descricao_normalizada || item.descricaoNormalizada;
          item.marca = (match.marca && match.marca !== 'null' ? String(match.marca) : 'Não identificada').trim();
          item.linha = match.linha ?? null;
          item.tamanho = (match.tamanho && match.tamanho !== 'null' ? String(match.tamanho) : 'Padrão').trim();
          item.variante = match.variante ? String(match.variante).trim() : '';
          item.sabor = match.sabor ?? null;
          item.formato = match.formato ?? null;
          item.skuDescritivo = match.sku_descritivo ?? null;
          item.unidadeMedidaSku = match.unidade_medida ?? null;
          item.quantidadeEmbalagem =
            typeof match.quantidade_embalagem === 'number' ? match.quantidade_embalagem : null;
          item.eanConfirmado = Boolean(match.ean_confirmado);
          item.skuConfirmado = Boolean(match.sku_confirmado);
          if (typeof match.confianca_produto_generico === 'number') {
            item.confiancaProdutoGenerico = match.confianca_produto_generico;
          }
          if (typeof match.confianca_subcategoria === 'number') {
            item.confiancaSubcategoria = match.confianca_subcategoria;
          }
          if (typeof match.confianca_local === 'number') {
            item.confiancaLocal = match.confianca_local;
          }
          if (typeof match.confianca_sku === 'number') {
            item.confiancaSku = match.confianca_sku;
          }
          if (typeof match.revisao_necessaria === 'boolean') {
            item.revisaoNecessaria = match.revisao_necessaria;
          }
          item.motivoRevisao = match.motivo_revisao ?? null;
        } else {
          enrichItemSkuFromDeterministicNormalizer(item, accumulatedGenerics, {
            overwriteHierarchy: true,
            allowedUserSubcategoriesByLocal,
          });
        }

        // Re-align with user item_preferences / historical generic group & strict official taxonomy
        applyItemPreferenceAndHistoryConsistency(
          item,
          itemPreferences,
          historicalIndex,
          allowedUserSubcategoriesByLocal,
          { isManualMapping: Boolean(learned?.mapping.manualOverride) }
        );

        if (item.produtoGenerico && item.produtoGenerico !== 'Não classificado') {
          accumulatedGenerics.add(item.produtoGenerico);
        }

        queueLearnedEanMappingIfSafe(item);
      });
    }
  } catch (err) {
    console.warn('Erro ao classificar itens via servidor, aplicando normalizador local determinístico:', err);
    unclassifiedItems.forEach(({ item }) => {
      if (
        !item.produtoGenerico ||
        item.produtoGenerico === 'Não classificado' ||
        !item.ondeGuardamos ||
        !item.subcategoria
      ) {
        enrichItemSkuFromDeterministicNormalizer(item, accumulatedGenerics, {
          overwriteHierarchy: true,
          allowedUserSubcategoriesByLocal,
        });
      }
      applyItemPreferenceAndHistoryConsistency(
        item,
        itemPreferences,
        historicalIndex,
        allowedUserSubcategoriesByLocal
      );
      if (item.produtoGenerico && item.produtoGenerico !== 'Não classificado') {
        accumulatedGenerics.add(item.produtoGenerico);
      }
      queueLearnedEanMappingIfSafe(item);
    });
  }

  for (const item of items) {
    if (!item.product_type_key || !item.product_type_label) {
      const resolvedType = resolveProductTaxonomy({
        descricaoOriginal: item.descricaoOriginal,
        descricaoNormalizada: item.descricaoNormalizada,
        nomeComercial: item.nome_comercial || item.cosmosDescription || null,
        produtoGenerico: item.produtoGenerico,
        productTypeKey: item.product_type_key || null,
        productTypeLabel: item.product_type_label || null,
        ondeGuardamos: item.ondeGuardamos,
        subcategoria: item.subcategoria,
        categoria: item.categoria,
        unidade: item.unidade,
        ean: item.ean,
        manualOverride: item.fonteClassificacao === 'correcao_humana',
      });
      item.product_type_key = resolvedType.product_type_key;
      item.product_type_label = resolvedType.product_type_label;
    }
  }

  if (!options?.skipPersistMappings && newMappingsToSave.length > 0) {
    const deduped = new Map<string, EANMapping>();
    for (const m of newMappingsToSave) {
      if (!m.product_type_key || !m.product_type_label) {
        const resolvedMapTax = resolveProductTaxonomy(
          {
            descricaoOriginal: m.cosmos_description || m.cosmosDescription || m.descricaoOriginal || m.produtoGenerico,
            produtoGenerico: m.produtoGenerico,
            productTypeKey: m.product_type_key || null,
            productTypeLabel: m.product_type_label || null,
            ondeGuardamos: m.ondeGuardamos,
            subcategoria: m.subcategoria,
            categoria: m.categoria,
            manualOverride: Boolean(m.manualOverride),
          },
          {
            gtin: m.gtin || m.resolvedGtin || m.ean,
            cosmosDescription: m.cosmos_description || m.cosmosDescription,
            gpcDescription: m.gpc,
            ncmCode: m.ncm,
            manualOverride: Boolean(m.manualOverride),
          }
        );
        m.product_type_key = resolvedMapTax.product_type_key;
        m.product_type_label = resolvedMapTax.product_type_label;
      }
      deduped.set(m.ean, m);
    }
    await saveMultipleEANMappings(Array.from(deduped.values()));
  }

  return items;
}

export interface ReclassifyAllResult {
  totalCompras: number;
  totalItems: number;
  uniqueItemsClassified: number;
  genericGroupsCount: number;
  updatedCompras: Compra[];
}

/**
 * Re-classifies ALL items across ALL stored purchases into the 4-level hierarchy:
 * Onde guardamos -> Subcategoria -> Produto genérico -> SKU.
 * Manual overrides and equivalent-product corrections saved in ean_mappings are preserved and learned.
 */
export async function reclassifyAllComprasItems(options?: {
  onProgress?: (processed: number, total: number) => void;
}): Promise<ReclassifyAllResult> {
  const [allCompras, existingMappings, itemPreferences] = await Promise.all([
    getAllCompras(),
    getAllEANMappings(),
    getAllItemPreferences(),
  ]);

  if (allCompras.length === 0) {
    return {
      totalCompras: 0,
      totalItems: 0,
      uniqueItemsClassified: 0,
      genericGroupsCount: 0,
      updatedCompras: [],
    };
  }

  const allowedUserSubcategoriesByLocal = collectAllowedUserSubcategoriesByLocal(
    existingMappings,
    itemPreferences
  );
  const historicalIndex = buildHistoricalClassificationIndex(
    allCompras,
    itemPreferences,
    allowedUserSubcategoriesByLocal
  );

  interface UniqueTarget {
    key: string;
    sampleItem: PurchaseItem;
    learned?: LearnedMatchResult | null;
  }

  const uniqueMap = new Map<string, UniqueTarget>();
  let totalItems = 0;

  const buildReclassifyTargetKey = (compra: Compra, rawItem: PurchaseItem): string => {
    const item = sanitizeIncomingItemUnitAndEan(rawItem);
    const isStoreLocked = isWeighableOrInternalScaleItem(item);
    if (isStoreLocked) {
      const storeKey = buildStoreScopedItemKey(compra.cnpj, item.descricaoOriginal);
      if (storeKey) return storeKey;
    }
    const validEan = !isStoreLocked && isGlobalGtinCode(item.ean) ? String(item.ean).trim() : '';
    return validEan
      ? `ean:${validEan}`
      : `desc:${normalizeCompactKey(item.descricaoOriginal || '') || (item.descricaoOriginal || '').trim().toLowerCase()}`;
  };

  for (const compra of allCompras) {
    for (const rawItem of compra.itens || []) {
      const item = sanitizeIncomingItemUnitAndEan(rawItem);
      totalItems++;
      const key = buildReclassifyTargetKey(compra, item);

      if (!uniqueMap.has(key)) {
        const learned = findLearnedMappingForItem(item, existingMappings, {
          manualOnly: true,
          issuerCnpj: compra.cnpj,
        });
        uniqueMap.set(key, {
          key,
          sampleItem: item,
          learned: learned?.mapping.manualOverride ? learned : null,
        });
      }
    }
  }

  const accumulatedGenerics = new Set<string>();
  const resolvedByKey = new Map<
    string,
    {
      ondeGuardamos: string;
      subcategoria: string;
      produtoGenerico: string;
      categoria: string;
      marca: string;
      tamanho: string;
      variante: string;
      confiancaClassificacao: ClassificationConfidence;
    }
  >();

  const toClassify: UniqueTarget[] = [];
  for (const target of uniqueMap.values()) {
    if (target.learned && !target.learned.isEquivalentOnly) {
      const ov = target.learned.mapping;
      const prefKey = ov.produtoGenerico ? normalizeItemName(ov.produtoGenerico) : '';
      const pref = prefKey ? itemPreferences[prefKey] : undefined;
      const usePref = Boolean(
        pref &&
          (pref.ondeGuardamos || pref.subcategoria || pref.category) &&
          (!ov.updatedAt || (pref.updatedAt || '') >= ov.updatedAt)
      );
      const { ondeGuardamos, categoria, subcategoria } = resolveHierarchyFields(
        usePref ? pref?.ondeGuardamos || ov.ondeGuardamos : ov.ondeGuardamos,
        usePref ? pref?.subcategoria || pref?.category || ov.subcategoria : ov.subgenerico || ov.subcategoria,
        usePref ? pref?.category || ov.categoria : ov.categoria,
        ov.produtoGenerico,
        target.sampleItem.descricaoOriginal,
        Boolean(ov.manualOverride),
        allowedUserSubcategoriesByLocal
      );
      resolvedByKey.set(target.key, {
        ondeGuardamos,
        subcategoria,
        categoria,
        produtoGenerico: ov.produtoGenerico,
        marca: ov.marca || 'Não identificada',
        tamanho: ov.tamanho || 'Padrão',
        variante: ov.variante || '',
        confiancaClassificacao:
          ov.confiancaClassificacao ||
          (ov.produtoGenerico === 'Não classificado' ? 'nao_classificado' : 'alta'),
      });
      if (ov.produtoGenerico && ov.produtoGenerico !== 'Não classificado') {
        accumulatedGenerics.add(ov.produtoGenerico);
      }
    } else {
      toClassify.push(target);
    }
  }

  const totalToProcess = toClassify.length;
  options?.onProgress?.(0, totalToProcess);

  const batchSize = 25;
  const mappingsToSave: EANMapping[] = [];
  const learnedExamples = buildLearnedExamplesPayload(
    existingMappings,
    historicalIndex,
    allowedUserSubcategoriesByLocal
  );

  for (let start = 0; start < toClassify.length; start += batchSize) {
    const batch = toClassify.slice(start, start + batchSize);
    const payloadItems = batch.map((t, idx) => ({
      id: `${start + idx}_${t.key}`,
      descricaoOriginal: t.sampleItem.descricaoOriginal,
      ean: isValidEanCode(t.sampleItem.ean) ? t.sampleItem.ean : undefined,
      quantidade: t.sampleItem.quantidade,
      unidade: t.sampleItem.unidade,
      valorUnitario: t.sampleItem.valorUnitario,
    }));

    try {
      const res = await fetch('/api/gemini/classify-items', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items: payloadItems,
          existingGenericProducts: Array.from(accumulatedGenerics),
          learnedExamples,
          allowedSubcategoriesByLocal: allowedUserSubcategoriesByLocal,
        }),
      });

      if (!res.ok) {
        throw new Error(`Servidor retornou status ${res.status}`);
      }

      const data = await res.json();
      const classifications: any[] = data.classifications || [];

      batch.forEach((target, idx) => {
        const reqId = `${start + idx}_${target.key}`;
        const match = classifications.find((c) => String(c.id) === reqId);

        let resolved: {
          ondeGuardamos: string;
          subcategoria: string;
          produtoGenerico: string;
          categoria: string;
          marca: string;
          tamanho: string;
          variante: string;
          confiancaClassificacao: ClassificationConfidence;
          descricaoNormalizada?: string;
          linha?: string | null;
          sabor?: string | null;
          formato?: string | null;
          skuDescritivo?: string | null;
          unidadeMedidaSku?: string | null;
          quantidadeEmbalagem?: number | null;
          eanConfirmado?: boolean;
          skuConfirmado?: boolean;
          confiancaProdutoGenerico?: number;
          confiancaSubcategoria?: number;
          confiancaLocal?: number;
          confiancaSku?: number;
          revisaoNecessaria?: boolean;
          motivoRevisao?: string | null;
        };

        if (match) {
          const prodGen = String(match.produtoGenerico || 'Não classificado').trim();
          const { ondeGuardamos, categoria, subcategoria } = resolveHierarchyFields(
            match.ondeGuardamos,
            match.subgenerico || match.subcategoria,
            match.categoria,
            prodGen,
            target.sampleItem.descricaoOriginal,
            false,
            allowedUserSubcategoriesByLocal
          );
          const rawConf = String(match.confiancaClassificacao || '').toLowerCase();
          const conf: ClassificationConfidence =
            rawConf === 'baixa' || rawConf === 'nao_classificado' || rawConf === 'alta'
              ? (rawConf as ClassificationConfidence)
              : prodGen === 'Não classificado'
              ? 'nao_classificado'
              : 'alta';

          if (target.learned?.isEquivalentOnly) {
            const ov = target.learned.mapping;
            const lh = resolveHierarchyFields(
              ov.ondeGuardamos,
              ov.subgenerico || ov.subcategoria,
              ov.categoria,
              ov.produtoGenerico,
              target.sampleItem.descricaoOriginal,
              Boolean(ov.manualOverride),
              allowedUserSubcategoriesByLocal
            );
            resolved = {
              ondeGuardamos: lh.ondeGuardamos,
              subcategoria: lh.subcategoria,
              categoria: lh.categoria,
              produtoGenerico: ov.produtoGenerico,
              marca: (match.marca && match.marca !== 'null' ? String(match.marca) : 'Não identificada').trim(),
              tamanho: (match.tamanho && match.tamanho !== 'null' ? String(match.tamanho) : 'Padrão').trim(),
              variante: match.variante ? String(match.variante).trim() : '',
              confiancaClassificacao: 'alta',
              descricaoNormalizada: match.descricao_normalizada,
              linha: match.linha ?? null,
              sabor: match.sabor ?? null,
              formato: match.formato ?? null,
              skuDescritivo: match.sku_descritivo ?? null,
              unidadeMedidaSku: match.unidade_medida ?? null,
              quantidadeEmbalagem: typeof match.quantidade_embalagem === 'number' ? match.quantidade_embalagem : null,
              eanConfirmado: Boolean(match.ean_confirmado),
              skuConfirmado: Boolean(match.sku_confirmado),
              confiancaProdutoGenerico: match.confianca_produto_generico,
              confiancaSubcategoria: match.confianca_subcategoria,
              confiancaLocal: match.confianca_local,
              confiancaSku: match.confianca_sku,
              revisaoNecessaria: match.revisao_necessaria,
              motivoRevisao: match.motivo_revisao ?? null,
            };
          } else {
            resolved = {
              ondeGuardamos,
              subcategoria,
              categoria,
              produtoGenerico: prodGen,
              marca: (match.marca && match.marca !== 'null' ? String(match.marca) : 'Não identificada').trim(),
              tamanho: (match.tamanho && match.tamanho !== 'null' ? String(match.tamanho) : 'Padrão').trim(),
              variante: match.variante ? String(match.variante).trim() : '',
              confiancaClassificacao: conf,
              descricaoNormalizada: match.descricao_normalizada,
              linha: match.linha ?? null,
              sabor: match.sabor ?? null,
              formato: match.formato ?? null,
              skuDescritivo: match.sku_descritivo ?? null,
              unidadeMedidaSku: match.unidade_medida ?? null,
              quantidadeEmbalagem: typeof match.quantidade_embalagem === 'number' ? match.quantidade_embalagem : null,
              eanConfirmado: Boolean(match.ean_confirmado),
              skuConfirmado: Boolean(match.sku_confirmado),
              confiancaProdutoGenerico: match.confianca_produto_generico,
              confiancaSubcategoria: match.confianca_subcategoria,
              confiancaLocal: match.confianca_local,
              confiancaSku: match.confianca_sku,
              revisaoNecessaria: match.revisao_necessaria,
              motivoRevisao: match.motivo_revisao ?? null,
            };
          }
        } else {
          const fallback = normalizeFiscalProduct(
            {
              descricao_original: target.sampleItem.descricaoOriginal,
              ean: isValidEanCode(target.sampleItem.ean) ? target.sampleItem.ean : null,
              unidade: target.sampleItem.unidade,
              quantidade: target.sampleItem.quantidade,
            },
            { existingGenericProducts: Array.from(accumulatedGenerics) }
          );
          const constrainedFallback = resolveHierarchyFields(
            fallback.local_armazenamento,
            fallback.subcategoria,
            fallback.categoria,
            fallback.produto_generico,
            target.sampleItem.descricaoOriginal,
            false,
            allowedUserSubcategoriesByLocal
          );
          resolved = {
            ondeGuardamos: constrainedFallback.ondeGuardamos,
            subcategoria: constrainedFallback.subcategoria,
            categoria: constrainedFallback.categoria,
            produtoGenerico: fallback.produto_generico,
            marca: fallback.marca || 'Não identificada',
            tamanho: fallback.tamanho || 'Padrão',
            variante: [fallback.variante, fallback.sabor].filter(Boolean).join(', '),
            confiancaClassificacao:
              fallback.produto_generico === 'Não classificado'
                ? 'nao_classificado'
                : fallback.revisao_necessaria
                ? 'baixa'
                : 'alta',
            descricaoNormalizada: fallback.descricao_normalizada,
            linha: fallback.linha,
            sabor: fallback.sabor,
            formato: fallback.formato,
            skuDescritivo: fallback.sku_descritivo,
            unidadeMedidaSku: fallback.unidade_medida,
            quantidadeEmbalagem: fallback.quantidade_embalagem,
            eanConfirmado: fallback.ean_confirmado,
            skuConfirmado: fallback.sku_confirmado,
            confiancaProdutoGenerico: fallback.confianca_produto_generico,
            confiancaSubcategoria: fallback.confianca_subcategoria,
            confiancaLocal: fallback.confianca_local,
            confiancaSku: fallback.confianca_sku,
            revisaoNecessaria: fallback.revisao_necessaria,
            motivoRevisao: fallback.motivo_revisao,
          };
        }

        // Honor saved item_preferences hierarchy if present for the resolved generic product
        const prefKey = resolved.produtoGenerico
          ? normalizeItemName(resolved.produtoGenerico)
          : '';
        const pref = prefKey ? itemPreferences[prefKey] : undefined;
        if (pref && (pref.ondeGuardamos || pref.subcategoria || pref.category)) {
          const prefConstrained = resolveHierarchyFields(
            pref.ondeGuardamos || resolved.ondeGuardamos,
            pref.subcategoria || pref.category || resolved.subcategoria,
            pref.category || resolved.categoria,
            resolved.produtoGenerico,
            target.sampleItem.descricaoOriginal,
            true,
            allowedUserSubcategoriesByLocal
          );
          resolved.ondeGuardamos = prefConstrained.ondeGuardamos;
          resolved.subcategoria = prefConstrained.subcategoria;
          resolved.categoria = prefConstrained.categoria;
        }

        resolvedByKey.set(target.key, resolved as any);
        if (resolved.produtoGenerico && resolved.produtoGenerico !== 'Não classificado') {
          accumulatedGenerics.add(resolved.produtoGenerico);
        }

        const cleanEan = isValidEanCode(target.sampleItem.ean)
          ? target.sampleItem.ean!.trim()
          : '';
        if (
          cleanEan &&
          !existingMappings[cleanEan]?.manualOverride &&
          resolved.confiancaClassificacao !== 'nao_classificado'
        ) {
          mappingsToSave.push({
            ean: cleanEan,
            lookupType: 'ean',
            ondeGuardamos: resolved.ondeGuardamos,
            categoria: resolved.categoria,
            subcategoria: resolved.subcategoria,
            subgenerico: resolved.subcategoria,
            produtoGenerico: resolved.produtoGenerico,
            marca: resolved.marca,
            tamanho: resolved.tamanho,
            variante: resolved.variante,
            confiancaClassificacao: resolved.confiancaClassificacao,
            descricaoOriginal: target.sampleItem.descricaoOriginal,
            updatedAt: new Date().toISOString(),
            manualOverride: false,
          });
        }
      });
    } catch (err) {
      console.warn('Erro no lote de reclassificação, aplicando normalizador local:', err);
      batch.forEach((target) => {
        const s = target.sampleItem;
        const fallback = normalizeFiscalProduct(
          {
            descricao_original: s.descricaoOriginal,
            ean: isValidEanCode(s.ean) ? s.ean : null,
            unidade: s.unidade,
            quantidade: s.quantidade,
          },
          { existingGenericProducts: Array.from(accumulatedGenerics) }
        );
        const prefKey = fallback.produto_generico
          ? normalizeItemName(fallback.produto_generico)
          : '';
        const pref = prefKey ? itemPreferences[prefKey] : undefined;
        const constrainedFallback = resolveHierarchyFields(
          pref?.ondeGuardamos || fallback.local_armazenamento,
          pref?.subcategoria || pref?.category || fallback.subcategoria,
          pref?.category || fallback.categoria,
          fallback.produto_generico,
          s.descricaoOriginal,
          Boolean(pref && (pref.ondeGuardamos || pref.subcategoria || pref.category)),
          allowedUserSubcategoriesByLocal
        );
        resolvedByKey.set(target.key, {
          ondeGuardamos: constrainedFallback.ondeGuardamos,
          subcategoria: constrainedFallback.subcategoria,
          categoria: constrainedFallback.categoria,
          produtoGenerico: fallback.produto_generico,
          marca: fallback.marca || s.marca || 'Não identificada',
          tamanho: fallback.tamanho || s.tamanho || 'Padrão',
          variante: [fallback.variante, fallback.sabor].filter(Boolean).join(', ') || s.variante || '',
          confiancaClassificacao:
            fallback.produto_generico === 'Não classificado'
              ? 'nao_classificado'
              : fallback.revisao_necessaria
              ? 'baixa'
              : 'alta',
          descricaoNormalizada: fallback.descricao_normalizada,
          linha: fallback.linha,
          sabor: fallback.sabor,
          formato: fallback.formato,
          skuDescritivo: fallback.sku_descritivo,
          unidadeMedidaSku: fallback.unidade_medida,
          quantidadeEmbalagem: fallback.quantidade_embalagem,
          eanConfirmado: fallback.ean_confirmado,
          skuConfirmado: fallback.sku_confirmado,
          confiancaProdutoGenerico: fallback.confianca_produto_generico,
          confiancaSubcategoria: fallback.confianca_subcategoria,
          confiancaLocal: fallback.confianca_local,
          confiancaSku: fallback.confianca_sku,
          revisaoNecessaria: fallback.revisao_necessaria,
          motivoRevisao: fallback.motivo_revisao,
        } as any);
      });
    }

    options?.onProgress?.(Math.min(start + batch.length, totalToProcess), totalToProcess);
  }

  if (mappingsToSave.length > 0) {
    const deduped = new Map<string, EANMapping>();
    for (const m of mappingsToSave) deduped.set(m.ean, m);
    await saveMultipleEANMappings(Array.from(deduped.values()));
  }

  const nowIso = new Date().toISOString();
  const updatedCompras: Compra[] = [];

  for (const compra of allCompras) {
    const newItens = (compra.itens || []).map((rawItem) => {
      const item = sanitizeIncomingItemUnitAndEan(rawItem);
      const key = buildReclassifyTargetKey(compra, item);
      const resolved: any = resolvedByKey.get(key);
      if (!resolved) return item;

      return {
        ...item,
        ondeGuardamos: resolved.ondeGuardamos,
        categoria: resolved.categoria,
        subcategoria: resolved.subcategoria,
        subgenerico: resolved.subcategoria,
        produtoGenerico: resolved.produtoGenerico,
        marca: resolved.marca,
        tamanho: resolved.tamanho,
        variante: resolved.variante,
        confiancaClassificacao: resolved.confiancaClassificacao,
        descricaoNormalizada: resolved.descricaoNormalizada ?? item.descricaoNormalizada,
        linha: resolved.linha ?? item.linha,
        sabor: resolved.sabor ?? item.sabor,
        formato: resolved.formato ?? item.formato,
        skuDescritivo: resolved.skuDescritivo ?? item.skuDescritivo,
        unidadeMedidaSku: resolved.unidadeMedidaSku ?? item.unidadeMedidaSku,
        quantidadeEmbalagem: resolved.quantidadeEmbalagem ?? item.quantidadeEmbalagem,
        eanConfirmado: resolved.eanConfirmado ?? item.eanConfirmado,
        skuConfirmado: resolved.skuConfirmado ?? item.skuConfirmado,
        confiancaProdutoGenerico: resolved.confiancaProdutoGenerico ?? item.confiancaProdutoGenerico,
        confiancaSubcategoria: resolved.confiancaSubcategoria ?? item.confiancaSubcategoria,
        confiancaLocal: resolved.confiancaLocal ?? item.confiancaLocal,
        confiancaSku: resolved.confiancaSku ?? item.confiancaSku,
        revisaoNecessaria: resolved.revisaoNecessaria ?? item.revisaoNecessaria,
        motivoRevisao: resolved.motivoRevisao ?? item.motivoRevisao,
      };
    });

    const updatedCompra: Compra = {
      ...compra,
      itens: newItens,
      updatedAt: nowIso,
    };

    await saveCompra(updatedCompra);
    updatedCompras.push(updatedCompra);
  }

  const groups = buildGenericProductGroups(updatedCompras);

  return {
    totalCompras: updatedCompras.length,
    totalItems,
    uniqueItemsClassified: resolvedByKey.size,
    genericGroupsCount: groups.length,
    updatedCompras,
  };
}

export interface StoredPurchasesRepairResult {
  repairedComprasCount: number;
  repairedItemsCount: number;
  cleanedUnitsCount: number;
  calibratedPreferencesCount: number;
  unifiedCanonicalItemsCount?: number;
  updatedCompras: Compra[];
  updatedPreferences: ItemPreference[];
  updatedMappings?: EANMapping[];
  updatedShoppingItems?: ShoppingItem[];
  canonicalKeyRemap?: Record<string, string>;
}

export interface CanonicalMigrationInMemoryInput {
  compras: Compra[];
  existingMappings: Record<string, EANMapping>;
  itemPreferences: Record<string, ItemPreference>;
  shoppingList?: ShoppingItem[];
  nowIso?: string;
}

export interface CanonicalMigrationInMemoryResult {
  updatedCompras: Compra[];
  allCompras: Compra[];
  updatedMappings: EANMapping[];
  updatedPreferences: ItemPreference[];
  updatedShoppingItems: ShoppingItem[];
  canonicalKeyRemap: Record<string, string>;
  unifiedCanonicalItemsCount: number;
}

/**
 * Pure, idempotent retroactive canonical unification routine.
 * Merges redundant generic product names (e.g. "Chá" + "Chá pronto" in Bebidas > Chás prontos,
 * or glued NFC-e lines like "CHAVDEFEELGOODTP1LLIMAO") across purchases, EAN mappings,
 * item_preferences, and shopping_list while strictly preserving all original fiscal metadata
 * (descricaoOriginal, ean, codigoProduto, chaveNFCe, cnpj, quantities, prices, dates).
 */
export function runCanonicalUnificationMigrationInMemory(
  input: CanonicalMigrationInMemoryInput
): CanonicalMigrationInMemoryResult {
  const nowIso = input.nowIso || new Date().toISOString();
  const updatedCompras: Compra[] = [];
  const updatedMappings: EANMapping[] = [];
  const updatedPreferencesMap = new Map<string, ItemPreference>();
  const updatedShoppingItems: ShoppingItem[] = [];
  const canonicalKeyRemap: Record<string, string> = {};
  let unifiedCanonicalItemsCount = 0;

  // 1. Normalize stored compras items into canonical product families
  const allCompras = (input.compras || []).map((compra) => {
    let compraChanged = false;
    const nextItens = (compra.itens || []).map((rawItem) => {
      const sanitized = sanitizeIncomingItemUnitAndEan(rawItem);
      const item: PurchaseItem = { ...sanitized };

      const rawGeneric = (item.produtoGenerico || '').trim();
      const isUnclassified =
        !rawGeneric ||
        rawGeneric === 'Não classificado' ||
        item.confiancaClassificacao === 'nao_classificado';

      if (isUnclassified) {
        if (item.unidade !== rawItem.unidade || item.ean !== rawItem.ean) {
          compraChanged = true;
        }
        return item;
      }

      const canonical = resolveCanonicalProductFamily({
        produtoGenerico: rawGeneric,
        ondeGuardamos: item.ondeGuardamos,
        subcategoria: item.subcategoria,
        categoria: item.categoria,
        descricaoOriginal: item.descricaoOriginal,
        manualOverride: false,
      });

      const oldKey = normalizeItemName(rawGeneric);
      const newKey = normalizeItemName(canonical.produtoGenerico);
      if (oldKey && newKey && oldKey !== newKey) {
        canonicalKeyRemap[oldKey] = newKey;
      }

      let itemChanged =
        item.unidade !== rawItem.unidade ||
        item.ean !== rawItem.ean ||
        item.quantidade !== rawItem.quantidade;

      if (
        canonical.wasUnified ||
        item.produtoGenerico !== canonical.produtoGenerico ||
        item.ondeGuardamos !== canonical.ondeGuardamos ||
        item.subcategoria !== canonical.subcategoria ||
        item.categoria !== canonical.categoria
      ) {
        item.produtoGenerico = canonical.produtoGenerico;
        item.ondeGuardamos = canonical.ondeGuardamos;
        item.categoria = canonical.categoria;
        item.subcategoria = canonical.subcategoria;
        item.subgenerico = canonical.subgenerico;
        itemChanged = true;
        unifiedCanonicalItemsCount++;

        // Enrich missing brand/size/variant from deterministic fiscal normalizer (e.g. CHAVDEFEELGOODTP1LLIMAO -> Feel Good 1 L, Limão)
        const needsSkuEnrich =
          !item.marca ||
          item.marca === 'Não identificada' ||
          !item.tamanho ||
          item.tamanho === 'Padrão' ||
          !item.variante;
        if (needsSkuEnrich && item.descricaoOriginal) {
          const parsed = normalizeFiscalProduct({
            descricao_original: item.descricaoOriginal,
            ean: isValidEanCode(item.ean) ? item.ean : null,
            unidade: item.unidade,
            quantidade: item.quantidade,
          });
          if ((!item.marca || item.marca === 'Não identificada') && parsed.marca) {
            item.marca = parsed.marca;
          }
          if ((!item.tamanho || item.tamanho === 'Padrão') && parsed.tamanho) {
            item.tamanho = parsed.tamanho;
          }
          if (!item.variante) {
            const combinedVar = [parsed.variante, parsed.sabor].filter(Boolean).join(', ');
            if (combinedVar) item.variante = combinedVar;
          }
          if (!item.sabor && parsed.sabor) item.sabor = parsed.sabor;
          if (!item.formato && parsed.formato) item.formato = parsed.formato;
        }
      }

      if (itemChanged) {
        compraChanged = true;
      }
      return item;
    });

    if (compraChanged) {
      const updated: Compra = {
        ...compra,
        itens: nextItens,
        updatedAt: nowIso,
      };
      updatedCompras.push(updated);
      return updated;
    }
    return compra;
  });

  // 2. Retroactively unify redundant product names in ean_mappings (preserving manualOverride!)
  for (const mapping of Object.values(input.existingMappings || {})) {
    if (!mapping?.ean || !mapping.produtoGenerico || mapping.produtoGenerico === 'Não classificado') {
      continue;
    }
    const canonical = resolveCanonicalProductFamily({
      produtoGenerico: mapping.produtoGenerico,
      ondeGuardamos: mapping.ondeGuardamos,
      subcategoria: mapping.subcategoria || mapping.categoria,
      categoria: mapping.categoria,
      descricaoOriginal: mapping.descricaoOriginal,
      manualOverride: Boolean(mapping.manualOverride),
    });

    const oldKey = normalizeItemName(mapping.produtoGenerico);
    const newKey = normalizeItemName(canonical.produtoGenerico);
    if (oldKey && newKey && oldKey !== newKey) {
      canonicalKeyRemap[oldKey] = newKey;
    }

    if (
      canonical.isCanonicalFamily &&
      (mapping.produtoGenerico !== canonical.produtoGenerico ||
        mapping.ondeGuardamos !== canonical.ondeGuardamos ||
        mapping.subcategoria !== canonical.subcategoria ||
        mapping.categoria !== canonical.categoria)
    ) {
      updatedMappings.push({
        ...mapping,
        produtoGenerico: canonical.produtoGenerico,
        ondeGuardamos: canonical.ondeGuardamos,
        categoria: canonical.categoria,
        subcategoria: canonical.subcategoria,
        subgenerico: canonical.subgenerico,
        updatedAt: nowIso,
      });
    }
  }

  // 3. Merge aliased item_preferences into canonical itemKey (prioritizing explicit user overrides)
  const workingPrefs: Record<string, ItemPreference> = { ...(input.itemPreferences || {}) };
  for (const [oldKey, newKey] of Object.entries(canonicalKeyRemap)) {
    const oldPref = workingPrefs[oldKey];
    if (!oldPref) continue;
    const existingCanonical = workingPrefs[newKey];

    const preferOldFrequency =
      Boolean(oldPref.isManualFrequency) && !existingCanonical?.isManualFrequency;
    const preferOldCycle =
      Boolean(oldPref.customCycleDays && oldPref.customCycleDays >= 1) &&
      !(existingCanonical?.customCycleDays && existingCanonical.customCycleDays >= 1);
    const oldIsNewer = (oldPref.updatedAt || '') > (existingCanonical?.updatedAt || '');

    const merged: ItemPreference = {
      itemKey: newKey,
      isSpot: preferOldFrequency
        ? oldPref.isSpot
        : existingCanonical
        ? existingCanonical.isSpot
        : oldPref.isSpot,
      frequencyClassification: preferOldFrequency
        ? oldPref.frequencyClassification
        : existingCanonical?.frequencyClassification || oldPref.frequencyClassification,
      isManualFrequency: Boolean(
        existingCanonical?.isManualFrequency || oldPref.isManualFrequency
      ),
      ondeGuardamos: existingCanonical?.ondeGuardamos || oldPref.ondeGuardamos,
      subcategoria: existingCanonical?.subcategoria || oldPref.subcategoria,
      category: existingCanonical?.category || oldPref.category,
      customCycleDays: preferOldCycle
        ? oldPref.customCycleDays
        : existingCanonical?.customCycleDays ?? oldPref.customCycleDays,
      updatedAt: oldIsNewer ? oldPref.updatedAt || nowIso : existingCanonical?.updatedAt || nowIso,
    };

    const changed =
      !existingCanonical ||
      existingCanonical.isSpot !== merged.isSpot ||
      existingCanonical.frequencyClassification !== merged.frequencyClassification ||
      existingCanonical.isManualFrequency !== merged.isManualFrequency ||
      existingCanonical.customCycleDays !== merged.customCycleDays ||
      existingCanonical.ondeGuardamos !== merged.ondeGuardamos ||
      existingCanonical.subcategoria !== merged.subcategoria;

    if (changed) {
      workingPrefs[newKey] = merged;
      updatedPreferencesMap.set(newKey, merged);
    }
  }

  // 4. Remap shopping_list entries pointing to aliased product names
  for (const sItem of input.shoppingList || []) {
    const currentGen = (sItem.produtoGenerico || '').trim();
    const oldGenKey = currentGen ? normalizeItemName(currentGen) : '';
    const mappedKey = oldGenKey ? canonicalKeyRemap[oldGenKey] : undefined;
    if (mappedKey) {
      const canonical = resolveCanonicalProductFamily({
        produtoGenerico: currentGen,
        descricaoOriginal: sItem.descricaoOriginal,
      });
      const nextGen = canonical.isCanonicalFamily ? canonical.produtoGenerico : sItem.produtoGenerico;
      if (nextGen && nextGen !== sItem.produtoGenerico) {
        const nextNome =
          normalizeItemName(sItem.nome) === oldGenKey ? nextGen : sItem.nome;
        updatedShoppingItems.push({
          ...sItem,
          nome: nextNome,
          produtoGenerico: nextGen,
          updatedAt: nowIso,
        });
      }
    }
  }

  return {
    updatedCompras,
    allCompras,
    updatedMappings,
    updatedPreferences: Array.from(updatedPreferencesMap.values()),
    updatedShoppingItems,
    canonicalKeyRemap,
    unifiedCanonicalItemsCount,
  };
}

/**
 * Idempotent automatic repair & reclassification pass for stored purchases:
 * - Cleans dirty unit suffixes (e.g. "KG1" -> "KG", "UN1" -> "UN") and preserves 3-decimal KG quantities
 * - Strips internal store/scale barcodes starting with "2" from global `ean`
 * - Reclassifies any `[Não classificado]` items and Compra #1 (20/11 - Mambo) reusing prior history
 *   first (Rules 1-3) and deterministic + Rule 5 structured calibration profiles (0 unclassified items)
 * - Retroactively unifies duplicate canonical product families (e.g. "Chá" + "Chá pronto" in Bebidas > Chás prontos)
 *   across compras, ean_mappings, item_preferences, and shopping_list while preserving all original fiscal metadata
 * - Calibrates `customCycleDays` in `item_preferences` without overwriting existing user overrides
 */
export async function repairAndReclassifyStoredPurchases(): Promise<StoredPurchasesRepairResult> {
  const [allCompras, existingMappings, itemPreferences, catalogProducts, shoppingList] = await Promise.all([
    getAllCompras(),
    getAllEANMappings(),
    getAllItemPreferences(),
    getAllProducts().catch(() => [] as ProductRecord[]),
    getShoppingList().catch(() => [] as ShoppingItem[]),
  ]);

  if (allCompras.length === 0) {
    return {
      repairedComprasCount: 0,
      repairedItemsCount: 0,
      cleanedUnitsCount: 0,
      calibratedPreferencesCount: 0,
      unifiedCanonicalItemsCount: 0,
      updatedCompras: [],
      updatedPreferences: [],
      updatedMappings: [],
      updatedShoppingItems: [],
      canonicalKeyRemap: {},
    };
  }

  const nowIso = new Date().toISOString();
  const updatedComprasById = new Map<string, Compra>();
  const updatedPreferencesMap = new Map<string, ItemPreference>();
  let repairedItemsCount = 0;
  let cleanedUnitsCount = 0;

  // Sort oldest-first so earlier well-classified purchases feed history for newer purchases (e.g. 20/11 Mambo)
  const chronologicalCompras = [...allCompras].sort((a, b) =>
    (a.data || a.createdAt || '').localeCompare(b.data || b.createdAt || '')
  );

  const workingCompras = chronologicalCompras.map((c) => ({ ...c, itens: [...(c.itens || [])] }));

  for (let i = 0; i < workingCompras.length; i++) {
    const compra = workingCompras[i];
    const items = compra.itens || [];
    const isMamboPurchase =
      normalizeCompactKey(compra.estabelecimento).includes('mambo') ||
      (compra.data || '').endsWith('-11-20');

    let compraNeedsRepair = false;
    for (const it of items) {
      const normUnit = normalizeMeasureUnit(it.unidade);
      if ((it.unidade || '') !== normUnit) {
        compraNeedsRepair = true;
      }
      if (it.ean && !isGlobalGtinCode(it.ean)) {
        compraNeedsRepair = true;
      }
      const isUnclassified =
        !it.produtoGenerico ||
        it.produtoGenerico === 'Não classificado' ||
        it.confiancaClassificacao === 'nao_classificado' ||
        !it.ondeGuardamos ||
        !it.subcategoria;
      if (isUnclassified) {
        compraNeedsRepair = true;
      }
    }

    let nextItems = items;
    if (compraNeedsRepair) {
      // Build historical context from all OTHER purchases (already repaired earlier ones + remaining well-classified ones)
      const otherCompras = workingCompras.filter((_, idx) => idx !== i);
      const classified = await classifyPurchaseItems(items, {
        issuerCnpj: compra.cnpj,
        skipRemoteClassifier: true,
        context: {
          existingMappings,
          itemPreferences,
          historicalCompras: otherCompras,
          catalogProducts,
          issuerCnpj: compra.cnpj,
        },
      });

      let anyItemChanged = false;
      for (let j = 0; j < items.length; j++) {
        const before = items[j];
        const after = classified[j];
        if (!after) continue;
        if ((before.unidade || '') !== after.unidade) cleanedUnitsCount++;
        if (
          before.produtoGenerico !== after.produtoGenerico ||
          before.ondeGuardamos !== after.ondeGuardamos ||
          before.subcategoria !== after.subcategoria ||
          before.unidade !== after.unidade ||
          before.ean !== after.ean ||
          before.confiancaClassificacao !== after.confiancaClassificacao
        ) {
          anyItemChanged = true;
          repairedItemsCount++;
        }
      }

      if (anyItemChanged) {
        nextItems = classified;
        const nextCompra: Compra = {
          ...compra,
          itens: nextItems,
          updatedAt: nowIso,
        };
        workingCompras[i] = nextCompra;
        await saveCompra(nextCompra);
        updatedComprasById.set(nextCompra.id, nextCompra);
      }
    }

    // Calibrate expected cycle days in item_preferences for Rule 5 profiles on Mambo / newly repaired items
    if (isMamboPurchase || compraNeedsRepair) {
      for (const it of nextItems) {
        const prodGen = (it.produtoGenerico || '').trim();
        if (!prodGen || prodGen === 'Não classificado') continue;
        const profile = matchStructuredCalibrationProfile(it.descricaoOriginal, prodGen);
        if (!profile) continue;

        const canonical = resolveCanonicalProductFamily({
          produtoGenerico: prodGen,
          ondeGuardamos: it.ondeGuardamos,
          subcategoria: it.subcategoria,
          descricaoOriginal: it.descricaoOriginal,
        });
        const itemKey = normalizeItemName(canonical.produtoGenerico);
        if (!itemKey) continue;

        const existingPref = updatedPreferencesMap.get(itemKey) || itemPreferences[itemKey];
        if (existingPref?.customCycleDays && existingPref.customCycleDays >= 1) {
          continue; // Already calibrated; idempotent no-op
        }

        const nextPref: ItemPreference = {
          itemKey,
          isSpot: existingPref ? existingPref.isSpot : false,
          frequencyClassification: existingPref?.frequencyClassification || 'recorrente',
          isManualFrequency: existingPref?.isManualFrequency ?? false,
          ondeGuardamos: existingPref?.ondeGuardamos || canonical.ondeGuardamos,
          subcategoria: existingPref?.subcategoria || canonical.subcategoria,
          category: existingPref?.category || canonical.subcategoria || it.categoria,
          customCycleDays: profile.expectedCycleDays,
          updatedAt: nowIso,
        };
        await saveItemPreference(nextPref);
        itemPreferences[itemKey] = nextPref;
        updatedPreferencesMap.set(itemKey, nextPref);
      }
    }
  }

  // Retroactive canonical family unification pass across all stored purchases, mappings, preferences & shopping_list
  const canonicalMigration = runCanonicalUnificationMigrationInMemory({
    compras: workingCompras,
    existingMappings,
    itemPreferences,
    shoppingList,
    nowIso,
  });

  for (const c of canonicalMigration.updatedCompras) {
    await saveCompra(c);
    updatedComprasById.set(c.id, c);
  }
  if (canonicalMigration.updatedMappings.length > 0) {
    await saveMultipleEANMappings(canonicalMigration.updatedMappings);
  }
  for (const p of canonicalMigration.updatedPreferences) {
    await saveItemPreference(p);
    updatedPreferencesMap.set(p.itemKey, p);
  }
  for (const sItem of canonicalMigration.updatedShoppingItems) {
    await saveShoppingItem(sItem);
  }

  const finalUpdatedCompras = Array.from(updatedComprasById.values());
  const finalUpdatedPrefs = Array.from(updatedPreferencesMap.values());

  return {
    repairedComprasCount: finalUpdatedCompras.length,
    repairedItemsCount: repairedItemsCount + canonicalMigration.unifiedCanonicalItemsCount,
    cleanedUnitsCount,
    calibratedPreferencesCount: finalUpdatedPrefs.length,
    unifiedCanonicalItemsCount: canonicalMigration.unifiedCanonicalItemsCount,
    updatedCompras: finalUpdatedCompras,
    updatedPreferences: finalUpdatedPrefs,
    updatedMappings: canonicalMigration.updatedMappings,
    updatedShoppingItems: canonicalMigration.updatedShoppingItems,
    canonicalKeyRemap: canonicalMigration.canonicalKeyRemap,
  };
}

/**
 * Builds generic product groups supporting the 4-level household hierarchy:
 * Onde guardamos -> Subcategoria -> Produto genérico -> SKU.
 */
export function buildGenericProductGroups(compras: Compra[]): GenericProductGroup[] {
  interface BrandAcc extends BrandPriceDetail {
    comprasSet: Set<string>;
    totalGastoCents: number;
  }

  interface GroupAcc {
    canonicalId: string;
    product_type_key?: string;
    product_type_label?: string;
    produtoGenerico: string;
    ondeGuardamosCounts: Map<string, number>;
    categoriaCounts: Map<string, number>;
    subcategoriaCounts: Map<string, number>;
    unitCounts: Map<string, number>;
    confidenceCounts: Map<ClassificationConfidence, number>;
    requerRevisao: boolean;
    motivoRevisao?: string;
    comprasSet: Set<string>;
    ultimaCompraData: string;
    ultimaCompraEstabelecimento?: string;
    ultimaCompraQuantidade?: number;
    ultimaCompraUnidade?: string;
    ultimaCompraPreco?: number;
    comprasAnteriores: GenericPurchaseHistoryEntry[];
    marcasMap: Map<string, BrandAcc>;
  }

  const groupsMap = new Map<string, GroupAcc>();

  for (const compra of compras) {
    for (const item of compra.itens) {
      const rawGenericName = (item.produtoGenerico || item.descricaoOriginal || '').trim();
      if (!rawGenericName) continue;

      const isUnclassified =
        rawGenericName === 'Não classificado' ||
        item.confiancaClassificacao === 'nao_classificado';

      const isManualItem = item.fonteClassificacao === 'correcao_humana';

      const baseLoc = isUnclassified
        ? {
            ondeGuardamos: normalizeStorageLocationForDisplay(item.ondeGuardamos),
            categoria: inferCategoriaFromSubgenerico(item.subcategoria, rawGenericName, item.descricaoOriginal),
            subcategoria:
              item.subcategoria && item.subcategoria !== 'Não classificado'
                ? item.subcategoria
                : 'Outros',
            subgenerico:
              item.subcategoria && item.subcategoria !== 'Não classificado'
                ? item.subcategoria
                : 'Outros',
          }
        : isManualItem
          ? {
              ondeGuardamos: normalizeStorageLocationForDisplay(item.ondeGuardamos),
              subcategoria:
                item.subcategoria && item.subcategoria !== 'Não classificado'
                  ? item.subcategoria
                  : 'Outros',
              subgenerico:
                item.subcategoria && item.subcategoria !== 'Não classificado'
                  ? item.subcategoria
                  : 'Outros',
              categoria:
                item.categoria && item.categoria !== 'Não classificado'
                  ? item.categoria
                  : inferCategoriaFromSubgenerico(item.subcategoria, rawGenericName, item.descricaoOriginal),
            }
          : resolveHierarchyFields(
              item.ondeGuardamos,
              item.subcategoria,
              item.categoria,
              rawGenericName,
              item.descricaoOriginal
            );

      const canonical = isUnclassified
        ? {
            canonicalId: `nao_classificado::${normalizeEquivalentProductKey(item.descricaoOriginal) || item.id}`,
            produtoGenerico: 'Não classificado',
            ondeGuardamos: baseLoc.ondeGuardamos,
            categoria: baseLoc.categoria,
            subcategoria: baseLoc.subcategoria,
            subgenerico: baseLoc.subgenerico,
            isCanonicalFamily: false,
            wasUnified: false,
          }
        : isManualItem
          ? {
              canonicalId: `manual::${normalizeItemName(rawGenericName) || item.id}`,
              produtoGenerico: rawGenericName,
              ondeGuardamos: baseLoc.ondeGuardamos,
              categoria: baseLoc.categoria,
              subcategoria: baseLoc.subcategoria,
              subgenerico: baseLoc.subgenerico,
              isCanonicalFamily: false,
              wasUnified: false,
            }
          : resolveCanonicalProductFamily({
              produtoGenerico: rawGenericName,
              ondeGuardamos: baseLoc.ondeGuardamos,
              subcategoria: baseLoc.subcategoria,
              categoria: baseLoc.categoria,
              descricaoOriginal: item.descricaoOriginal,
            });

      const resolvedTax = resolveProductTaxonomy(
        {
          descricaoOriginal: item.descricaoOriginal,
          descricaoNormalizada: item.descricaoNormalizada,
          produtoGenerico: isUnclassified ? null : canonical.produtoGenerico,
          productTypeKey: item.product_type_key,
          productTypeLabel: item.product_type_label,
          ondeGuardamos: canonical.ondeGuardamos,
          categoria: canonical.categoria,
          subcategoria: canonical.subcategoria,
          unidade: item.unidade,
          ean: item.ean,
          manualOverride: isManualItem,
        },
        item.cosmosDescription || item.gpc || item.ncm
          ? {
              cosmosDescription: item.cosmosDescription,
              gpc: item.gpc,
              ncm: item.ncm,
              manualOverride: isManualItem,
            }
          : null
      );

      const hasValidProductType = Boolean(
        !isUnclassified &&
          resolvedTax.product_type_key &&
          !resolvedTax.product_type_key.startsWith('nao_classificado__')
      );

      const useCanonicalMasterTax = Boolean(
        !isUnclassified && !isManualItem && resolvedTax.is_canonical_master
      );

      const genericName = isUnclassified
        ? 'Não classificado'
        : isManualItem
          ? canonical.produtoGenerico
          : canonical.wasUnified
            ? canonical.produtoGenerico
            : useCanonicalMasterTax
              ? resolvedTax.produto_generico
              : canonical.produtoGenerico;

      const resolvedLoc = isUnclassified
        ? {
            ondeGuardamos: canonical.ondeGuardamos,
            categoria: canonical.categoria,
            subcategoria: canonical.subcategoria,
          }
        : isManualItem
          ? {
              ondeGuardamos: canonical.ondeGuardamos,
              categoria: canonical.categoria,
              subcategoria: canonical.subcategoria,
            }
          : useCanonicalMasterTax
            ? {
                ondeGuardamos: resolvedTax.onde_guardamos_efetivo,
                categoria: resolvedTax.categoria_macro,
                subcategoria: resolvedTax.subcategoria_efetiva,
              }
            : {
                ondeGuardamos: canonical.ondeGuardamos,
                categoria: canonical.categoria,
                subcategoria: canonical.subcategoria,
              };

      // Keep distinct unclassified receipt lines separate; group classified products at 5th-layer product_type_key
      // so SKU switchers NEVER mix incompatible cuts/formats (e.g. file mignon vs patinho, capsule vs ground coffee).
      const groupKey = isUnclassified
        ? canonical.canonicalId
        : hasValidProductType
          ? resolvedTax.product_type_key
          : normalizeItemName(genericName) || `canonical::${canonical.canonicalId}`;

      const conf: ClassificationConfidence =
        item.confiancaClassificacao ||
        (isUnclassified ? 'nao_classificado' : 'alta');

      let brandName =
        item.marca && item.marca !== 'Não identificada'
          ? item.marca.trim()
          : 'Não identificada';
      let sizeStr = (item.tamanho || 'Padrão').trim();
      let varianteStr = (item.variante || '').trim();

      // If glued/legacy item lacks parsed SKU attributes, extract them deterministically without mutating fiscal metadata
      if (
        !isUnclassified &&
        item.descricaoOriginal &&
        (brandName === 'Não identificada' || sizeStr === 'Padrão' || !varianteStr)
      ) {
        const parsedSku = normalizeFiscalProduct({
          descricao_original: item.descricaoOriginal,
          ean: isValidEanCode(item.ean) ? item.ean : null,
          unidade: item.unidade,
          quantidade: item.quantidade,
        });
        if (brandName === 'Não identificada' && parsedSku.marca) {
          brandName = parsedSku.marca;
        }
        if (sizeStr === 'Padrão' && parsedSku.tamanho) {
          sizeStr = parsedSku.tamanho;
        }
        if (!varianteStr) {
          varianteStr = [parsedSku.variante, parsedSku.sabor].filter(Boolean).join(', ');
        }
      }

      const validEan = isValidEanCode(item.ean) ? item.ean!.trim() : undefined;
      const cleanUnit = normalizeMeasureUnit(item.unidade);
      const itemQty = Number.isFinite(item.quantidade) ? item.quantidade : 0;
      const itemTotalValue = Number.isFinite(item.valorTotal)
        ? item.valorTotal
        : roundMoney(itemQty * (Number.isFinite(item.valorUnitario) ? item.valorUnitario : 0));
      const itemTotalCents = Math.round((itemTotalValue + Number.EPSILON) * 100);

      const existing = groupsMap.get(groupKey) || {
        canonicalId: canonical.canonicalId,
        product_type_key: hasValidProductType ? resolvedTax.product_type_key : undefined,
        product_type_label: hasValidProductType ? resolvedTax.product_type_label : undefined,
        produtoGenerico: isUnclassified ? 'Não classificado' : genericName,
        ondeGuardamosCounts: new Map<string, number>(),
        categoriaCounts: new Map<string, number>(),
        subcategoriaCounts: new Map<string, number>(),
        unitCounts: new Map<string, number>(),
        confidenceCounts: new Map<ClassificationConfidence, number>(),
        requerRevisao: false,
        motivoRevisao: undefined as string | undefined,
        comprasSet: new Set<string>(),
        ultimaCompraData: '',
        comprasAnteriores: [],
        marcasMap: new Map<string, BrandAcc>(),
      };

      if (
        !isUnclassified &&
        (isManualItem ||
          (existing.produtoGenerico === existing.produtoGenerico.toLowerCase() &&
            genericName !== genericName.toLowerCase()))
      ) {
        existing.produtoGenerico = genericName;
      }
      if (isManualItem && hasValidProductType) {
        existing.product_type_key = resolvedTax.product_type_key;
        existing.product_type_label = resolvedTax.product_type_label;
      }

      const locWeight = isManualItem ? 1000 : 1;
      existing.ondeGuardamosCounts.set(
        resolvedLoc.ondeGuardamos,
        (existing.ondeGuardamosCounts.get(resolvedLoc.ondeGuardamos) || 0) + locWeight
      );
      existing.categoriaCounts.set(
        resolvedLoc.categoria,
        (existing.categoriaCounts.get(resolvedLoc.categoria) || 0) + locWeight
      );
      existing.subcategoriaCounts.set(
        resolvedLoc.subcategoria,
        (existing.subcategoriaCounts.get(resolvedLoc.subcategoria) || 0) + locWeight
      );
      if (item.requerRevisao || item.revisaoNecessaria) {
        existing.requerRevisao = true;
        if (!existing.motivoRevisao && item.motivoRevisao) {
          existing.motivoRevisao = item.motivoRevisao;
        }
      }
      existing.unitCounts.set(cleanUnit, (existing.unitCounts.get(cleanUnit) || 0) + 1);
      existing.confidenceCounts.set(conf, (existing.confidenceCounts.get(conf) || 0) + 1);
      existing.comprasSet.add(compra.id);

      existing.comprasAnteriores.push({
        data: compra.data || '',
        hora: compra.hora,
        estabelecimento: compra.estabelecimento || '',
        quantidade: roundQuantity(itemQty, cleanUnit),
        unidade: cleanUnit,
        valorUnitario: item.valorUnitario,
        valorTotal: roundMoney(itemTotalValue),
        marca: brandName !== 'Não identificada' ? brandName : undefined,
        tamanho: sizeStr !== 'Padrão' ? sizeStr : undefined,
        variante: varianteStr || undefined,
        descricaoOriginal: item.descricaoOriginal,
      });

      if (!existing.ultimaCompraData || (compra.data && compra.data >= existing.ultimaCompraData)) {
        existing.ultimaCompraData = compra.data;
        existing.ultimaCompraEstabelecimento = compra.estabelecimento || undefined;
        existing.ultimaCompraQuantidade = roundQuantity(itemQty, cleanUnit);
        existing.ultimaCompraUnidade = cleanUnit;
        existing.ultimaCompraPreco = item.valorUnitario > 0 ? item.valorUnitario : undefined;
      }

      const brandKey = isUnclassified
        ? `${getBrandSkuKey({ marca: brandName, tamanho: sizeStr, variante: varianteStr })}__${normalizeEquivalentProductKey(item.descricaoOriginal)}`
        : getBrandSkuKey({
            marca: brandName,
            tamanho: sizeStr,
            variante: varianteStr,
          });

      const existingBrand = existing.marcasMap.get(brandKey);

      const itemPhoto = item.foto_url || item.thumbnail || undefined;
      const itemCosmosDesc = (item.cosmosDescription || '').trim() || undefined;
      const itemNomeComercial = (item.nome_comercial || item.cosmosDescription || '').trim() || undefined;
      const itemSkuDescritivo = (item.skuDescritivo || '').trim() || undefined;

      if (existingBrand) {
        existingBrand.comprasSet.add(compra.id);
        existingBrand.comprasCount = existingBrand.comprasSet.size;
        existingBrand.quantidadeTotal = roundQuantity(
          existingBrand.quantidadeTotal + itemQty,
          existingBrand.unidade
        );
        existingBrand.totalGastoCents += itemTotalCents;
        existingBrand.valorTotalAcumulado = existingBrand.totalGastoCents / 100;
        if (item.valorUnitario > 0) {
          existingBrand.menorPreco =
            existingBrand.menorPreco > 0
              ? Math.min(existingBrand.menorPreco, item.valorUnitario)
              : item.valorUnitario;
          existingBrand.maiorPreco = Math.max(existingBrand.maiorPreco, item.valorUnitario);
        }
        if (compra.data >= existingBrand.ultimaData) {
          existingBrand.ultimoPreco = item.valorUnitario;
          existingBrand.estabelecimento = compra.estabelecimento;
          existingBrand.ultimaData = compra.data;
          if (itemPhoto) {
            existingBrand.thumbnail = itemPhoto;
            existingBrand.foto_url = itemPhoto;
          }
          if (itemCosmosDesc) {
            existingBrand.cosmosDescription = itemCosmosDesc;
          }
          if (itemNomeComercial) {
            existingBrand.nome_comercial = itemNomeComercial;
          }
          if (itemSkuDescritivo) {
            existingBrand.skuDescritivo = itemSkuDescritivo;
          }
        }
        if (!existingBrand.foto_url && itemPhoto) {
          existingBrand.thumbnail = itemPhoto;
          existingBrand.foto_url = itemPhoto;
        }
        if (!existingBrand.cosmosDescription && itemCosmosDesc) {
          existingBrand.cosmosDescription = itemCosmosDesc;
        }
        if (!existingBrand.nome_comercial && itemNomeComercial) {
          existingBrand.nome_comercial = itemNomeComercial;
        }
        if (!existingBrand.skuDescritivo && itemSkuDescritivo) {
          existingBrand.skuDescritivo = itemSkuDescritivo;
        }
        if (!existingBrand.ean && validEan) {
          existingBrand.ean = validEan;
        }
        if (!existingBrand.codigoProduto && item.codigoProduto) {
          existingBrand.codigoProduto = item.codigoProduto;
        }
      } else {
        const comprasSet = new Set<string>([compra.id]);
        existing.marcasMap.set(brandKey, {
          marca: brandName,
          tamanho: sizeStr,
          variante: varianteStr || undefined,
          comprasCount: 1,
          comprasSet,
          totalGastoCents: itemTotalCents,
          valorTotalAcumulado: itemTotalCents / 100,
          ultimoPreco: item.valorUnitario,
          menorPreco: item.valorUnitario,
          maiorPreco: item.valorUnitario,
          quantidadeTotal: roundQuantity(itemQty, cleanUnit),
          unidade: cleanUnit,
          estabelecimento: compra.estabelecimento,
          ultimaData: compra.data,
          ean: validEan,
          codigoProduto: item.codigoProduto,
          descricaoOriginal: item.descricaoOriginal,
          cosmosDescription: itemCosmosDesc,
          nome_comercial: itemNomeComercial,
          skuDescritivo: itemSkuDescritivo,
          confiancaClassificacao: conf,
          thumbnail: itemPhoto,
          foto_url: itemPhoto,
        });
      }

      groupsMap.set(groupKey, existing);
    }
  }

  const pickDominant = (counts: Map<string, number>, fallback: string): string => {
    let best = fallback;
    let bestScore = -1;
    for (const [label, count] of counts.entries()) {
      const score = label === 'Outros' || label === 'Não classificado' ? count * 0.1 : count;
      if (score > bestScore) {
        bestScore = score;
        best = label;
      }
    }
    return best;
  };

  const result: GenericProductGroup[] = Array.from(groupsMap.values()).map((acc) => {
    const ondeGuardamos = normalizeStorageLocationForDisplay(
      pickDominant(acc.ondeGuardamosCounts, 'Não identificado')
    );
    const rawSub = pickDominant(acc.subcategoriaCounts, 'Outros');
    const subcategoria = rawSub === 'Não classificado' ? 'Outros' : rawSub;
    const rawCat = pickDominant(
      acc.categoriaCounts,
      inferCategoriaFromSubgenerico(subcategoria, acc.produtoGenerico)
    );
    const categoria = rawCat === 'Não classificado' ? 'Outros' : rawCat;
    const unidadePrincipal = pickDominant(acc.unitCounts, 'UN');

    let groupConf: ClassificationConfidence = 'alta';
    if (acc.produtoGenerico === 'Não classificado') {
      groupConf = 'nao_classificado';
    } else if (acc.requerRevisao) {
      groupConf = 'baixa';
    } else if ((acc.confidenceCounts.get('alta') || 0) > 0) {
      groupConf = 'alta';
    } else if ((acc.confidenceCounts.get('baixa') || 0) > 0) {
      groupConf = 'baixa';
    } else if ((acc.confidenceCounts.get('nao_classificado') || 0) > 0) {
      groupConf = 'nao_classificado';
    }

    const brandEntries = Array.from(acc.marcasMap.values());
    // Derive card totals dynamically & EXACTLY from the linked SKUs so header and SKU list NEVER diverge
    const exactTotalCents = brandEntries.reduce((sum, b) => sum + b.totalGastoCents, 0);
    const valorTotalAcumulado = exactTotalCents / 100;
    const rawTotalUnits = brandEntries.reduce((sum, b) => sum + b.quantidadeTotal, 0);
    const totalUnidades = roundQuantity(rawTotalUnits, unidadePrincipal);

    const marcas: BrandPriceDetail[] = brandEntries
      .map(({ comprasSet: _ignoredSet, totalGastoCents: _ignoredCents, ...rest }) => rest)
      .sort((a, b) => {
        const diffCompras = (b.comprasCount || 1) - (a.comprasCount || 1);
        if (diffCompras !== 0) return diffCompras;
        return b.quantidadeTotal - a.quantidadeTotal;
      });

    const comprasAnteriores = [...acc.comprasAnteriores].sort((a, b) =>
      (b.data || '').localeCompare(a.data || '')
    );

    const topBrand = marcas[0];
    const preferenciaPrincipal = topBrand
      ? {
          marca: topBrand.marca,
          tamanho: topBrand.tamanho,
          variante: topBrand.variante,
          comprasCount: topBrand.comprasCount || 1,
          quantidadeTotal: topBrand.quantidadeTotal,
        }
      : undefined;

    const ultimoPrecoMedio =
      totalUnidades > 0 ? roundMoney(valorTotalAcumulado / totalUnidades) : 0;

    const groupPhoto =
      topBrand?.foto_url ||
      topBrand?.thumbnail ||
      marcas.find((m) => m.foto_url || m.thumbnail)?.foto_url ||
      marcas.find((m) => m.foto_url || m.thumbnail)?.thumbnail;

    const groupCosmosDesc =
      topBrand?.cosmosDescription || marcas.find((m) => m.cosmosDescription)?.cosmosDescription;
    const groupNomeComercial =
      topBrand?.nome_comercial || marcas.find((m) => m.nome_comercial)?.nome_comercial;
    const groupSkuDescritivo =
      topBrand?.skuDescritivo || marcas.find((m) => m.skuDescritivo)?.skuDescritivo || undefined;

    return {
      canonicalId: acc.canonicalId,
      ondeGuardamos,
      categoria,
      subcategoria,
      subgenerico: subcategoria,
      produtoGenerico: acc.produtoGenerico,
      product_type_key: acc.product_type_key,
      product_type_label: acc.product_type_label,
      confiancaClassificacao: groupConf,
      requerRevisao: acc.requerRevisao || undefined,
      motivoRevisao: acc.motivoRevisao || undefined,
      cosmosDescription: groupCosmosDesc,
      nome_comercial: groupNomeComercial,
      skuDescritivo: groupSkuDescritivo,
      totalCompras: acc.comprasSet.size,
      totalUnidades,
      valorTotalAcumulado,
      unidadePrincipal,
      ultimoPrecoMedio,
      ultimaCompraData: acc.ultimaCompraData,
      ultimaCompraEstabelecimento: acc.ultimaCompraEstabelecimento,
      ultimaCompraQuantidade: acc.ultimaCompraQuantidade,
      ultimaCompraUnidade: acc.ultimaCompraUnidade,
      ultimaCompraPreco: acc.ultimaCompraPreco,
      comprasAnteriores,
      preferenciaPrincipal,
      thumbnail: groupPhoto,
      foto_url: groupPhoto,
      marcas,
    };
  });

  result.sort((a, b) => {
    if (b.totalCompras !== a.totalCompras) {
      return b.totalCompras - a.totalCompras;
    }
    return b.totalUnidades - a.totalUnidades;
  });

  return result;
}

/**
 * Generates a deterministic key for a SKU inside a GenericProductGroup.
 */
export function getBrandSkuKey(sku: {
  marca?: string;
  tamanho?: string;
  variante?: string;
}): string {
  const brand =
    sku.marca && sku.marca !== 'Não identificada'
      ? sku.marca.trim()
      : 'Não identificada';
  const size = (sku.tamanho || 'Padrão').trim();
  const variant = (sku.variante || '').trim();
  return `${brand.toLowerCase()}__${size.toLowerCase()}__${variant.toLowerCase()}`;
}

/**
 * Finds the matching GenericProductGroup for a shopping list item.
 */
export function findMatchingGenericGroup(
  groups: GenericProductGroup[],
  item: {
    produtoGenerico?: string;
    product_type_key?: string;
    product_type_label?: string;
    nome: string;
    descricaoOriginal?: string;
    ean?: string;
  }
): GenericProductGroup | null {
  if (!groups || groups.length === 0) return null;

  // Priority 1: Exact 5th-layer `product_type_key` match (strictly separates cuts/formats under same generic)
  const explicitTypeKey = (item.product_type_key || '').trim();
  if (explicitTypeKey) {
    const byTypeKey = groups.find((g) => g.product_type_key === explicitTypeKey);
    if (byTypeKey) return byTypeKey;
  }

  // Priority 1b: Exact match by `product_type_label` (e.g. "Filé mignon", "Café em cápsula", "Refrigerante cola zero/diet")
  const stripBrandParens = (str: string) => str.replace(/\s*\([^)]*\)\s*$/, '').trim();
  const labelCandidates = Array.from(
    new Set(
      [
        item.product_type_label ? normalizeItemName(item.product_type_label) : '',
        normalizeItemName(item.nome),
        normalizeItemName(stripBrandParens(item.nome)),
      ].filter(Boolean)
    )
  );
  for (const lbl of labelCandidates) {
    const byTypeLabel = groups.find(
      (g) => g.product_type_label && normalizeItemName(g.product_type_label) === lbl
    );
    if (byTypeLabel) return byTypeLabel;
  }

  // Priority 1c: Infer product_type_key from descricaoOriginal/nome when available
  const textForType = item.descricaoOriginal || item.nome || item.produtoGenerico || '';
  if (textForType) {
    const inferredTax = resolveProductTaxonomy({
      descricaoOriginal: textForType,
      produtoGenerico: item.produtoGenerico,
    });
    if (
      inferredTax.product_type_key &&
      !inferredTax.product_type_key.startsWith('nao_classificado__')
    ) {
      const byInferredType = groups.find(
        (g) => g.product_type_key === inferredTax.product_type_key
      );
      if (byInferredType) return byInferredType;
    }
  }

  const candidateKeys = Array.from(
    new Set(
      [
        item.produtoGenerico && item.produtoGenerico !== 'Não classificado'
          ? normalizeItemName(item.produtoGenerico)
          : '',
        item.produtoGenerico && item.produtoGenerico !== 'Não classificado'
          ? resolveCanonicalAliasKey(item.produtoGenerico)
          : '',
        normalizeItemName(item.nome),
        resolveCanonicalAliasKey(item.nome),
        normalizeItemName(stripBrandParens(item.nome)),
        resolveCanonicalAliasKey(stripBrandParens(item.nome)),
        item.descricaoOriginal ? normalizeItemName(item.descricaoOriginal) : '',
      ].filter(Boolean)
    )
  );

  for (const key of candidateKeys) {
    const exact = groups.find(
      (g) => g.produtoGenerico !== 'Não classificado' && normalizeItemName(g.produtoGenerico) === key
    );
    if (exact) return exact;
  }

  const cleanEan = isValidEanCode(item.ean) ? item.ean!.trim() : '';
  const cleanDesc = (item.descricaoOriginal || '').trim().toLowerCase();
  const cleanNome = stripBrandParens(item.nome).toLowerCase();

  for (const group of groups) {
    for (const sku of group.marcas) {
      if (cleanEan && sku.ean && sku.ean.trim() === cleanEan) {
        return group;
      }
      if (cleanDesc && sku.descricaoOriginal.trim().toLowerCase() === cleanDesc) {
        return group;
      }
      if (cleanNome && normalizeItemName(sku.descricaoOriginal) === normalizeItemName(cleanNome)) {
        return group;
      }
    }
  }

  return null;
}

/**
 * Resolves the active SKU for a shopping list item within its GenericProductGroup.
 * Defaults strictly to the most-bought SKU (group.marcas[0]) unless a different
 * SKU was explicitly chosen.
 */
export function resolveActiveSku(
  group: GenericProductGroup | null,
  item: {
    selectedSkuKey?: string;
    ean?: string;
    skuMarca?: string;
  }
): {
  defaultSku: BrandPriceDetail | null;
  activeSku: BrandPriceDetail | null;
  isDefaultMostBought: boolean;
} {
  if (!group || !group.marcas || group.marcas.length === 0) {
    return { defaultSku: null, activeSku: null, isDefaultMostBought: true };
  }

  const defaultSku = group.marcas[0];
  let activeSku: BrandPriceDetail | undefined;

  if (item.selectedSkuKey) {
    activeSku = group.marcas.find((m) => getBrandSkuKey(m) === item.selectedSkuKey);
    // Explicit catalog substitution from a target supermarket (Fonte 2) overrides the household default
    if (!activeSku && item.selectedSkuKey.startsWith('catalog::')) {
      return {
        defaultSku,
        activeSku: null,
        isDefaultMostBought: false,
      };
    }
  }
  if (!activeSku && item.ean) {
    activeSku = group.marcas.find((m) => m.ean && m.ean === item.ean);
  }
  if (!activeSku && item.skuMarca) {
    activeSku = group.marcas.find(
      (m) => m.marca.toLowerCase() === item.skuMarca!.trim().toLowerCase()
    );
  }

  const resolved = activeSku || defaultSku;
  const isDefaultMostBought = getBrandSkuKey(resolved) === getBrandSkuKey(defaultSku);

  return {
    defaultSku,
    activeSku: resolved,
    isDefaultMostBought,
  };
}

```

---

## Arquivo: `src/services/skuPlausibilityValidator.ts`

```typescript
/**
 * Shared Catalog Plausibility & Sanitization Validator (`isPlausibleEquivalentSku`).
 *
 * Eliminates cross-category, composite kit/combo, volume-scale, and extreme price outlier
 * false positives returned by partner supermarket catalogs (Mambo, Pão de Açúcar,
 * St. Marche, Natural da Terra).
 *
 * Isomorphic: safe for both client-side engines (`savingsRadarEngine`, `economizarMatrixEngine`,
 * `marketPriceService`) and server-side Express routes (`/api/mercados/equivalentes`).
 */

import {
  areTaxonomiesEquivalentForComparison,
  inferMeasurementDimension,
  MeasurementDimension,
  resolveProductTaxonomy,
} from './productTaxonomyEngine';

export interface CandidateSku {
  name: string;
  price: number;
  categoryName?: string;
  unitMultiplier?: number;
}

export interface TargetItemContext {
  genericName: string;
  storageLocation: string; // 'Freezer', 'Geladeira', 'Despensa/Armário', 'Área de serviço', etc.
  historicalRefPrice: number;
  habitualDoseUnit: string; // 'un', 'kg', 'L'
  /** Optional unified subcategory from resolveProductTaxonomy */
  subcategoria?: string | null;
  categoriaMacro?: string | null;
  /** Optional 5th-layer functional product type lock (e.g. "carne_bovina__file_mignon", "cafe__capsula") */
  productTypeKey?: string | null;
  productTypeLabel?: string | null;
  /** Optional extra anchor/packaging hint (e.g. "Coca-Cola Sem Açúcar Lata 220ml", "350ml") */
  anchorSkuName?: string | null;
  preferredSize?: string | null;
}

export interface SkuPlausibilityResult {
  isValid: boolean;
  reason?: string;
}

const ALCOHOL_NAME_REGEX =
  /\b(cerveja|chopp|chope|vinho|whisky|whiskey|vodka|gin|espumante|corona|heineken|spaten)\b/i;
const ALCOHOL_CATEGORY_REGEX = /alco[oó]lic|adega/i;
const CULINARY_NON_ALCOHOL_REGEX = /\b(vinagre|molho|tempero|redu[cç][aã]o)\b/i;

const TARGET_FOOD_OR_CLEANING_LOCATIONS = [
  'freezer',
  'limpeza',
  'área de serviço',
  'area de servico',
  'carnes',
  'hortifrúti',
  'hortifruti',
  'bancada',
  'fruteira',
  'banheiro',
] as const;

const TARGET_ALCOHOL_OR_BEVERAGE_REGEX =
  /cerveja|chopp|chope|bebida|adega|vinho|espumante|whisky|vodka|gin|corona|heineken|spaten|alco[oó]l/i;

const COMBO_KIT_REGEX = /\bkit\b|\bcombo\b|\+|\bpack\s*(?:c\/|com)?\s*\d{2}|\bfardo\b/i;

const SMALL_PORTION_TARGET_REGEX =
  /\b(200\s*ml|220\s*ml|250\s*ml|269\s*ml|310\s*ml|350\s*ml|lata|latinha|mini)\b/i;

function detectExplicitDimensionFromHint(text?: string | null, unit?: string | null): MeasurementDimension | null {
  const unitClean = String(unit || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z]/g, '');
  if (['KG', 'G', 'GR', 'MG', 'KILO', 'QUILO'].includes(unitClean)) return 'mass';
  if (['L', 'LT', 'LTS', 'ML', 'LITRO', 'LITROS'].includes(unitClean)) return 'volume';

  const inferred = inferMeasurementDimension(text, undefined, 'unit');
  return inferred === 'unit' ? null : inferred;
}

export function isPlausibleEquivalentSku(
  target: TargetItemContext,
  candidate: CandidateSku
): SkuPlausibilityResult {
  const candNameLower = (candidate.name || '').toLowerCase();
  const candCatLower = (candidate.categoryName || '').toLowerCase();
  const targetLocLower = (target.storageLocation || '').toLowerCase();
  const targetNameLower = (target.genericName || '').toLowerCase();
  const targetVolumeHint = [target.genericName, target.anchorSkuName, target.preferredSize]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();

  // 1. TRAVA DE CATEGORIA CRUZADA: Comida/Limpeza NUNCA pode mapear Bebida Alcoólica
  const isCulinaryVinegarOrSauce = CULINARY_NON_ALCOHOL_REGEX.test(candNameLower);
  const isAlcohol =
    !isCulinaryVinegarOrSauce &&
    (ALCOHOL_NAME_REGEX.test(candNameLower) || ALCOHOL_CATEGORY_REGEX.test(candCatLower));

  const isTargetFoodOrCleaning =
    TARGET_FOOD_OR_CLEANING_LOCATIONS.some((loc) => targetLocLower.includes(loc)) &&
    !TARGET_ALCOHOL_OR_BEVERAGE_REGEX.test(targetVolumeHint);

  if (isTargetFoodOrCleaning && isAlcohol) {
    return { isValid: false, reason: 'Comida/Limpeza associada a Bebida Alcoólica' };
  }

  // 1B. TRAVA DETERMINÍSTICA DE SUBCATEGORIA + PROTEÍNA + DIMENSÃO DE MEDIDA (via resolveProductTaxonomy)
  // Bloqueia substituições cruzadas como: refrigerante vs sal, carne crua vs marmita pronta,
  // corte bovino vs corte suíno, verdura vs fruta, líquido (volume) vs sólido (massa).
  const targetTaxonomy = resolveProductTaxonomy({
    descricaoOriginal: target.anchorSkuName || target.genericName,
    produtoGenerico: target.genericName,
    productTypeKey: target.productTypeKey,
    productTypeLabel: target.productTypeLabel,
    subcategoria: target.subcategoria,
    categoria: target.categoriaMacro,
    ondeGuardamos: target.storageLocation,
    unidade: target.habitualDoseUnit,
  });
  const candidateTaxonomy = resolveProductTaxonomy({
    descricaoOriginal: candidate.name,
    categoria: candidate.categoryName,
  });

  const taxonomyCompatibility = areTaxonomiesEquivalentForComparison(
    targetTaxonomy,
    candidateTaxonomy,
    {
      targetExplicitDimension: detectExplicitDimensionFromHint(
        targetVolumeHint,
        target.habitualDoseUnit
      ),
      candidateExplicitDimension: detectExplicitDimensionFromHint(candidate.name, null),
    }
  );
  if (!taxonomyCompatibility.compatible) {
    return {
      isValid: false,
      reason: taxonomyCompatibility.reason || 'Subcategoria ou dimensão de medida incompatível',
    };
  }

  // 2. TRAVA DE KIT/COMBO: Se a dose for unitária ou em kg, barrar kits e pacotes compostos caros
  const normalizedDoseUnit = (target.habitualDoseUnit || '').trim().toLowerCase();
  if (
    normalizedDoseUnit === 'un' ||
    normalizedDoseUnit === 'und' ||
    normalizedDoseUnit === 'unidade' ||
    normalizedDoseUnit === 'kg'
  ) {
    const isCombo = COMBO_KIT_REGEX.test(candNameLower);
    if (
      isCombo &&
      target.historicalRefPrice > 0 &&
      candidate.price > target.historicalRefPrice * 2.2
    ) {
      return { isValid: false, reason: 'Combo/Kit ofertado para dose unitária' };
    }
  }

  // 3. TRAVA DE ESCALA DE VOLUME: Impedir garrafas (>=1L) para doses de latinha/porção pequena
  const candVolMatch = candNameLower.match(/(\d+(?:[.,]\d+)?)\s*(litros|litro|ml|l)\b/i);
  if (candVolMatch) {
    let candVolMl = parseFloat(candVolMatch[1].replace(',', '.'));
    const unitToken = candVolMatch[2].toLowerCase();
    if (unitToken === 'l' || unitToken.startsWith('litro')) {
      candVolMl *= 1000;
    }

    const isSmallTarget =
      SMALL_PORTION_TARGET_REGEX.test(targetNameLower) ||
      SMALL_PORTION_TARGET_REGEX.test(targetVolumeHint);
    if (isSmallTarget && Number.isFinite(candVolMl) && candVolMl >= 1000) {
      return {
        isValid: false,
        reason: 'Volume incompatível (garrafa >=1L para dose individual/lata)',
      };
    }
  }

  // 4. TRAVA DE OUTLIER DE PREÇO: Candidato com preço mais de 3.5x acima do histórico da casa
  if (
    Number.isFinite(target.historicalRefPrice) &&
    target.historicalRefPrice > 0 &&
    Number.isFinite(candidate.price) &&
    candidate.price > target.historicalRefPrice * 3.5
  ) {
    return { isValid: false, reason: 'Preço outlier (> 3.5x do histórico da casa)' };
  }

  return { isValid: true };
}

```

---

## Arquivo: `src/services/fiscalProductNormalizer.ts`

```typescript
import {
  LocalArmazenamentoOficial,
  NormalizedFiscalProductInput,
  NormalizedFiscalProductOutput,
} from '../types';
import { constrainToOfficialTaxonomy, migrateBeverageFieldsIfNeeded } from './taxonomy';
import { resolveCanonicalProductFamily } from './canonicalTaxonomy';
import { resolveProductTaxonomy } from './productTaxonomyEngine';

export const LOCAL_ARMAZENAMENTO_OFICIAL_LIST: readonly LocalArmazenamentoOficial[] = [
  'Geladeira',
  'Freezer',
  'Despensa/Armário',
  'Bancada/Fruteira',
  'Área de serviço',
  'Banheiro',
  'Outro',
  'Não identificado',
] as const;

export const NORMALIZED_OUTPUT_KEYS: readonly (keyof NormalizedFiscalProductOutput)[] = [
  'descricao_original',
  'descricao_normalizada',
  'local_armazenamento',
  'categoria',
  'subcategoria',
  'produto_generico',
  'sku_descritivo',
  'marca',
  'linha',
  'variante',
  'sabor',
  'formato',
  'tamanho',
  'unidade_medida',
  'quantidade_embalagem',
  'ean',
  'ean_confirmado',
  'sku_confirmado',
  'confianca_produto_generico',
  'confianca_subcategoria',
  'confianca_local',
  'confianca_sku',
  'revisao_necessaria',
  'motivo_revisao',
] as const;

export interface LearnedClassificationRule {
  descricaoOriginal?: string;
  ondeGuardamos?: string;
  subcategoria?: string;
  produtoGenerico?: string;
  marca?: string;
}

function normAscii(text: string): string {
  return (text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s./-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function clampConfidence(val: number): number {
  const n = Number.isFinite(val) ? val : 0;
  return Math.round(Math.max(0, Math.min(1, n)) * 100) / 100;
}

/**
 * Validates whether a string is a real GS1 GTIN/EAN (8, 12, 13, or 14 digits).
 * Rejects internal supermarket PLU/weight-scale codes (prefix '2' in EAN-13, < 8 digits,
 * alphanumeric codes, or all-zeros).
 */
export function validateStrictEan(rawEan?: string | null): string | null {
  if (!rawEan) return null;
  const trimmed = String(rawEan).trim();
  // If it contains letters (e.g. INT12345, COD-999), it is an internal code, NOT EAN
  if (/[a-zA-Z]/.test(trimmed)) return null;
  const digits = trimmed.replace(/\D/g, '');
  if (![8, 12, 13, 14].includes(digits.length)) return null;
  if (/^0+$/.test(digits)) return null;
  // GS1 prefix '2' (20..29) is strictly reserved for internal store weighing/pricing
  if (digits.startsWith('2')) return null;
  return digits;
}

/**
 * Dictionary of common Brazilian supermarket product roots, brands, flavors, and variants
 * (ordered longest-first) used to segment glued NFC-e strings such as
 * "CARNEMOIDAPATINHODOCHEF500G" -> "carne moida patinho do chef 500g".
 */
const GLUED_TOKEN_DICTIONARY: string[] = Array.from(
  new Set([
    // Multi-word / long brand & product compounds first
    'semidesnatado', 'semidesnatada', 'descafeinado', 'parboilizado', 'extra virgem', 'extravirgem',
    'refrigerante', 'condicionador', 'desinfetante', 'desodorante', 'achocolatado', 'enxaguante',
    'aguasanitaria', 'papelhigienico', 'papeltoalha', 'cremedental', 'creamcheese', 'paodequeijo',
    'peitodefrango', 'peitodeperu', 'carnemoida', 'frutacongelada', 'frutascongeladas', 'granosquare',
    'fornodeminas', 'philadelphia', 'piracanjuba', 'três coracoes', 'trescoracoes', 'stellaartois',
    'naturalone', 'aguamineral', 'leitecondensado', 'cremedeleite', 'molhodetomate', 'extratodetomate',
    'tomatepelado', 'sabaoliquido', 'sabaoempo', 'lavaroupas', 'tiramanhas', 'tiramanhas',
    'queijominas', 'minasfrescal', 'minaspadrao', 'queijoprato', 'cocacola', 'feelgood', 'longway',
    'chaverde', 'chavde', 'chabranco', 'chapreto', 'chagelado', 'chapronto', 'chamate', 'matteleao',
    'icetea', 'nestea', 'kombucha', 'tetrapak', 'gengibre', 'pessego', 'cranberry', 'hibisco',
    'hortela', 'leao', 'matte', 'verde', 'branco', 'preto', 'tp',
    'delvalle', 'kero coco', 'kerococo', 'redbull', 'hellmanns', 'sensodyne', 'listerine', 'tresemme',
    'predilecta', 'carbonell', 'andorinha', 'wickbold', 'plusvita', 'nutrella', 'bauducco', 'perdigao',
    'catupiry', 'polenghi', 'president', 'atalatte', 'atilatte', 'parmalat', 'brilhante', 'amaciante',
    'detergente', 'mussarela', 'mucarela', 'requeijao', 'margarina', 'manteiga', 'mortadela', 'hamburguer',
    'calabresa', 'sobrecoxa', 'contrafile', 'filemignon', 'congelada', 'congelado', 'desnatado',
    'desnatada', 'baunilha', 'chocolate', 'morango', 'framboesa', 'maracuja', 'abacaxi', 'melancia',
    'tangerina', 'mexerica', 'abobrinha', 'berinjela', 'pimentao', 'espinafre', 'beterraba', 'mandioca',
    'gatorade', 'powerade', 'isotonico', 'energetico', 'heineken', 'budweiser', 'eisenbahn', 'chamyto',
    'danoninho', 'chandelle', 'activia', 'danubio', 'tirolez', 'italac', 'batavo', 'itambe', 'nestle',
    'danone', 'yorgus', 'yakult', 'barilla', 'kicaldo', 'quaker', 'jasmine', 'granola', 'cookies',
    'cookie', 'biscoito', 'bolacha', 'torrada', 'macarrao', 'spaghetti', 'lasanha', 'nuggets',
    'guioza', 'gyoza', 'marmita', 'fitness', 'livup', 'patinho', 'alcatra', 'picanha', 'frango',
    'salmao', 'tilapia', 'linguica', 'salsicha', 'presunto', 'queijo', 'iogurte', 'banana', 'nanica',
    'prata', 'limao', 'tahiti', 'taiti', 'siciliano', 'laranja', 'tomate', 'cebola', 'batata',
    'cenoura', 'alface', 'brocolis', 'rucula', 'fruta', 'frutas', 'leite', 'carne', 'moida', 'bovino',
    'bovina', 'suino', 'peixe', 'arroz', 'feijao', 'acucar', 'farinha', 'azeite', 'vinagre', 'molho',
    'extrato', 'maionese', 'ketchup', 'mostarda', 'cafe', 'nescafe', 'pilao', 'melitta', 'nescau',
    'toddy', 'cappuccino', 'cerveja', 'brahma', 'amstel', 'corona', 'spaten', 'vinho', 'whisky',
    'vodka', 'suco', 'nectar', 'agua', 'minalba', 'crystal', 'bonafont', 'pepsi', 'fanta', 'sprite',
    'guarana', 'schweppes', 'tonica', 'coca', 'cola', 'zero', 'light', 'diet', 'integral', 'natural',
    'tradicional', 'original', 'frescal', 'fresco', 'padrao', 'fatiado', 'ralado', 'lata', 'lta',
    'garrafa', 'pote', 'pacote', 'caixa', 'bisnaga', 'sabonete', 'shampoo', 'sabao', 'cloro',
    'esponja', 'papel', 'toalha', 'racao', 'petisco', 'whiskas', 'pedigree', 'mambo', 'sadia',
    'seara', 'friboi', 'swift', 'aurora', 'korin', 'qualita', 'taeq', 'vigor', 'scala', 'camil',
    'uniao', 'heinz', 'fugini', 'gallo', 'liza', 'soya', 'downy', 'comfort', 'vanish', 'colgate',
    'rexona', 'nivea', 'dove', 'protex', 'pantene', 'neve', 'pampers', 'huggies', 'kibon', 'magnum',
    'lacta', 'garoto', 'lindt', 'panco', 'pullman', 'marilan', 'mabel', 'do', 'de', 'da', 'chef',
    'cha', 'pao', 'ovo', 'ovos', 'sal', 'oleo', 'mel', 'uva', 'maca', 'pera', 'pet', 'feel', 'good',
    'grano', 'square', 'long', 'way', 'refrig', 'minas', 'doce', 'prato', 'pronto', 'prontos',
    'condensado', 'fermentado', 'concentrado', 'pasteurizado', 'refrigerado', 'temperado', 'defumado',
    'desfiada', 'desfiado', 'grelhado', 'grelhada', 'cozido', 'cozida', 'assado', 'assada', 'empanado',
    'fatiada', 'organico', 'organica', 'cremoso', 'cremosa', 'artesanal', 'premium', 'especial',
    'higienico', 'sanitaria', 'lactose', 'gluten', 'arrasb', 'forma',
  ].map((w) => w.replace(/\s+/g, '')))
).sort((a, b) => b.length - a.length);

/**
 * Segments glued uppercase/lowercase fiscal strings without spaces into readable tokens
 * (e.g. "CARNEMOIDAPATINHODOCHEF500G" -> "carne moida patinho do chef 500g").
 * Preserves already well-spaced strings untouched (only inserts spaces before attached units).
 */
export function decompactGluedFiscalText(raw: string): string {
  const original = String(raw || '').trim();
  if (!original) return '';

  // Always separate letters glued directly to packaging size+unit (e.g. CHEF500G -> CHEF 500G, LATA350ML -> LATA 350ML)
  let pre = original
    .replace(/([a-zA-ZÀ-Úà-ú])(\d+(?:[.,]\d+)?\s*(?:kg|g|gr|ml|mg|l|lt|un|unid|pct|cx|lta)\b)/gi, '$1 $2')
    .replace(/(\d+(?:[.,]\d+)?(?:kg|g|gr|ml|mg|l|lt))([a-zA-ZÀ-Úà-ú])/gi, '$1 $2');

  const rawTokens = pre.split(/\s+/).filter(Boolean);
  const outTokens: string[] = [];

  for (const tok of rawTokens) {
    const cleanAlpha = tok
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]/g, '');

    // Only attempt segmentation on long glued tokens (>= 8 chars) that aren't a single dictionary word
    if (cleanAlpha.length < 8 || !/[a-z]/.test(cleanAlpha) || GLUED_TOKEN_DICTIONARY.includes(cleanAlpha)) {
      outTokens.push(tok);
      continue;
    }

    // Greedy left-to-right longest dictionary match with single-char fallback buffering
    const segments: string[] = [];
    let pos = 0;
    let unknownBuf = '';
    let significantMatchedWords = 0;
    let matchedChars = 0;

    while (pos < cleanAlpha.length) {
      // Check numeric size token at current position (e.g. 500g, 330ml, 1l)
      const numUnitMatch = cleanAlpha.slice(pos).match(/^(\d+(?:kg|g|gr|ml|mg|l|lt|un)?)/);
      if (numUnitMatch && numUnitMatch[1].length > 0) {
        if (unknownBuf) {
          segments.push(unknownBuf);
          unknownBuf = '';
        }
        segments.push(numUnitMatch[1]);
        pos += numUnitMatch[1].length;
        matchedChars += numUnitMatch[1].length;
        significantMatchedWords++;
        continue;
      }

      let foundWord = '';
      for (const word of GLUED_TOKEN_DICTIONARY) {
        if (word.length < 2) continue;
        if (cleanAlpha.startsWith(word, pos)) {
          // Avoid splitting the middle/end of a longer unknown word with a tiny 2-letter preposition
          if (word.length <= 2) {
            if (unknownBuf.length > 0) continue;
            const rest = cleanAlpha.slice(pos + word.length);
            const restStartsKnown =
              /^\d/.test(rest) ||
              GLUED_TOKEN_DICTIONARY.some((w) => w.length >= 3 && rest.startsWith(w));
            if (!restStartsKnown) continue;
          }
          foundWord = word;
          break;
        }
      }

      if (foundWord) {
        if (unknownBuf) {
          segments.push(unknownBuf);
          unknownBuf = '';
        }
        // Expand known glued compounds back to spaced words
        const compoundExpansions: Record<string, string> = {
          carnemoida: 'carne moida',
          frutacongelada: 'fruta congelada',
          frutascongeladas: 'frutas congeladas',
          paodequeijo: 'pao de queijo',
          queijominas: 'queijo minas',
          minasfrescal: 'minas frescal',
          minaspadrao: 'minas padrao',
          granosquare: 'grano square',
          feelgood: 'feel good',
          chavde: 'cha verde',
          chaverde: 'cha verde',
          chabranco: 'cha branco',
          chapreto: 'cha preto',
          chagelado: 'cha gelado',
          chapronto: 'cha pronto',
          chamate: 'cha mate',
          matteleao: 'matte leao',
          icetea: 'ice tea',
          tetrapak: 'tetra pak',
          longway: 'long way',
          cocacola: 'coca cola',
          fornodeminas: 'forno de minas',
          creamcheese: 'cream cheese',
          aguasanitaria: 'agua sanitaria',
          aguamineral: 'agua mineral',
          papelhigienico: 'papel higienico',
          papeltoalha: 'papel toalha',
          cremedental: 'creme dental',
          peitodefrango: 'peito de frango',
          peitodeperu: 'peito de peru',
          leitecondensado: 'leite condensado',
          cremedeleite: 'creme de leite',
          molhodetomate: 'molho de tomate',
          extratodetomate: 'extrato de tomate',
          tomatepelado: 'tomate pelado',
          sabaoliquido: 'sabao liquido',
          sabaoempo: 'sabao em po',
          lavaroupas: 'lava roupas',
          extravirgem: 'extra virgem',
          naturalone: 'natural one',
          delvalle: 'del valle',
          kerococo: 'kero coco',
          redbull: 'red bull',
          trescoracoes: '3 coracoes',
          stellaartois: 'stella artois',
          plusvita: 'plus vita',
        };
        segments.push(compoundExpansions[foundWord] || foundWord);
        pos += foundWord.length;
        matchedChars += foundWord.length;
        if (foundWord.length >= 3) {
          significantMatchedWords++;
        }
      } else {
        unknownBuf += cleanAlpha[pos];
        pos += 1;
      }
    }

    if (unknownBuf) {
      segments.push(unknownBuf);
    }

    // Use segmented version only if we found >= 2 real product/number tokens (or a strong coverage split),
    // preventing accidental fragmentation of normal single Portuguese words.
    const expanded = segments.join(' ').trim();
    const expandedWords = expanded.split(/\s+/).filter(Boolean);
    const coverage = matchedChars / cleanAlpha.length;
    if (
      expandedWords.length >= 2 &&
      (significantMatchedWords >= 2 || (significantMatchedWords >= 1 && coverage >= 0.65))
    ) {
      outTokens.push(expanded);
    } else {
      outTokens.push(tok);
    }
  }

  return outTokens.join(' ').replace(/\s+/g, ' ').trim();
}

/**
 * Normalizes Brazilian NFC-e / NF-e fiscal abbreviations into readable Portuguese
 * without modifying or overwriting `descricao_original`.
 */
export function expandFiscalAbbreviations(raw: string): string {
  const original = String(raw || '').trim();
  if (!original) return '';

  // Segment glued NFC-e strings (e.g. CARNEMOIDAPATINHODOCHEF500G) before expanding abbreviations
  const decompacted = decompactGluedFiscalText(original);

  // Work token-by-token on whitespace-separated segments while preserving original casing rules
  let text = decompacted
    .replace(/\s+/g, ' ')
    .replace(/\bS\/\s*LACTOSE\b/gi, 'Sem Lactose')
    .replace(/\bS\/\s*ACUCAR\b/gi, 'Sem Açúcar')
    .replace(/\bS\/\s*GAS\b/gi, 'Sem Gás')
    .replace(/\bC\/\s*GAS\b/gi, 'Com Gás')
    .replace(/\bS\/\s*SAL\b/gi, 'Sem Sal')
    .replace(/\bC\/\s*SAL\b/gi, 'Com Sal')
    .replace(/\bEXT\.?\s*VIRG(?:EM)?\b/gi, 'Extra Virgem')
    .replace(/\bEXT\s+VIR\b/gi, 'Extra Virgem')
    .replace(/\bTORR\.?\s*(?:E\s*)?MOID[OA]?\b/gi, 'Torrado e Moído')
    .replace(/\bCR\.?\s*CHEE(?:SE)?\b/gi, 'Cream Cheese')
    .replace(/\bCR\.?\s*DENT(?:AL)?\b/gi, 'Creme Dental')
    .replace(/\bCR\.?\s*LEITE\b/gi, 'Creme de Leite')
    .replace(/\bCR\.?\s*RICOTA\b/gi, 'Creme de Ricota')
    .replace(/\bTOM\.?\s*PEL(?:ADO)?\b/gi, 'Tomate Pelado')
    .replace(/\bMOL\.?\s*TOM(?:ATE)?\b/gi, 'Molho de Tomate')
    .replace(/\bEXT(?:R)?\.?\s*TOM(?:ATE)?\b/gi, 'Extrato de Tomate')
    .replace(/\bP\.?\s*TOALHA\b/gi, 'Papel Toalha')
    .replace(/\bPAP\.?\s*HIG(?:IENICO)?\b/gi, 'Papel Higiênico')
    .replace(/\bL\.?\s*ROUPAS?\b/gi, 'Lava Roupas')
    .replace(/\bAG\.?\s*SANIT(?:ARIA)?\b/gi, 'Água Sanitária')
    .replace(/\bAG\.?\s*MIN(?:ERAL)?\b/gi, 'Água Mineral')
    .replace(/\bPAO\s+DE\s+QJO\b/gi, 'Pão de Queijo')
    .replace(/\bPAO\s+QJO\b/gi, 'Pão de Queijo')
    .replace(/\bLEITE\s+COND(?:ENSADO)?\b/gi, 'Leite Condensado')
    .replace(/\bLEITE\s+FERM(?:ENTADO)?\b/gi, 'Leite Fermentado')
    .replace(/\bFRUT\.?\s*VERM(?:ELHAS)?\b/gi, 'Frutas Vermelhas')
    .replace(/\bPEITO\s+PERU\b/gi, 'Peito de Peru')
    .replace(/\bFLOCOS?\s+FINOS?\b/gi, 'Flocos Finos')
    .replace(/\bC\/\s+/gi, 'com ')
    .replace(/\bTP\.?\s+(\d+(?:[.,]\d+)?\s*(?:ml|l|lt)\b)/gi, 'Tetra Pak $1');

  const tokenReplacements: Array<[RegExp, string]> = [
    [/^QJO\.?$/i, 'Queijo'],
    [/^MUSS\.?$|^MUSSARELA$|^MOZZ\.?$|^MOZZARELLA$|^MUCARELA$/i, 'Muçarela'],
    [/^REQ\.?$|^REQUEIJ\.?$|^REQUEIJAO$/i, 'Requeijão'],
    [/^IOG\.?$|^IOGURT\.?$/i, 'Iogurte'],
    [/^MANTEIG\.?$/i, 'Manteiga'],
    [/^MARG\.?$/i, 'Margarina'],
    [/^PRES\.?$/i, 'Presunto'],
    [/^MORT\.?$/i, 'Mortadela'],
    [/^HAMB\.?$|^HAMBURG\.?$/i, 'Hambúrguer'],
    [/^SAB\.?$/i, 'Sabão'],
    [/^DETERG\.?$|^DET\.?$/i, 'Detergente'],
    [/^AMAC\.?$/i, 'Amaciante'],
    [/^DESINF\.?$/i, 'Desinfetante'],
    [/^DESOD\.?$/i, 'Desodorante'],
    [/^SHAMP\.?$|^SH\.?$/i, 'Shampoo'],
    [/^CONDIC\.?$|^COND\.?$/i, 'Condicionador'],
    [/^SABON\.?$/i, 'Sabonete'],
    [/^ABSORV\.?$/i, 'Absorvente'],
    [/^REFRIG\.?$|^REF\.?$/i, 'Refrigerante'],
    [/^CERV\.?$/i, 'Cerveja'],
    [/^ENERG\.?$/i, 'Energético'],
    [/^BISC\.?$/i, 'Biscoito'],
    [/^BOL\.?$/i, 'Bolacha'],
    [/^MAC\.?$|^MACAR\.?$/i, 'Macarrão'],
    [/^ARR\.?$/i, 'Arroz'],
    [/^FEIJ\.?$/i, 'Feijão'],
    [/^ACUC\.?$/i, 'Açúcar'],
    [/^FAR\.?$/i, 'Farinha'],
    [/^MAION\.?$/i, 'Maionese'],
    [/^CHOC\.?$/i, 'Chocolate'],
    [/^SORV\.?$/i, 'Sorvete'],
    [/^LING\.?$/i, 'Linguiça'],
    [/^CALABR\.?$/i, 'Calabresa'],
    [/^FRANG\.?$/i, 'Frango'],
    [/^FIL\.?$/i, 'Filé'],
    [/^BOV\.?$/i, 'Bovino'],
    [/^CONG\.?$/i, 'Congelado'],
    [/^LIQ\.?$|^LQ\.?$/i, 'Líquido'],
    [/^NAT\.?$/i, 'Natural'],
    [/^BAUN\.?$/i, 'Baunilha'],
    [/^MORANG\.?$/i, 'Morango'],
    [/^DESN\.?$|^DESNAT\.?$/i, 'Desnatado'],
    [/^SEMIDESN\.?$/i, 'Semidesnatado'],
    [/^INT\.?$|^INTEG\.?$/i, 'Integral'],
    [/^TRAD\.?$|^TRADIC\.?$/i, 'Tradicional'],
    [/^ORIG\.?$/i, 'Original'],
    [/^PARB\.?$/i, 'Parboilizado'],
    [/^TP\.?$/i, 'Tipo'],
    [/^FAT\.?$/i, 'Fatiado'],
    [/^RAL\.?$/i, 'Ralado'],
    [/^SOLUV\.?$/i, 'Solúvel'],
    [/^DESCAF\.?$/i, 'Descafeinado'],
    [/^AZEIT\.?$/i, 'Azeite'],
    [/^RAC\.?$/i, 'Ração'],
    [/^ESC\.?$/i, 'Escova'],
    [/^DENT\.?$/i, 'Dental'],
    [/^ENXAG\.?$/i, 'Enxaguante'],
    [/^BUC\.?$/i, 'Bucal'],
    [/^ESPONJ\.?$/i, 'Esponja'],
    [/^MULT\.?$|^MULTIUSO$/i, 'Multiuso'],
    [/^LIMP\.?$/i, 'Limpador'],
    [/^MOST\.?$/i, 'Mostarda'],
    [/^MOL\.?$|^MOLH\.?$/i, 'Molho'],
    [/^PARM\.?$|^PARMES\.?$/i, 'Parmesão'],
    [/^SUI\.?$|^SUIN\.?$/i, 'Suíno'],
    [/^UNID\.?$/i, 'Unidades'],
    [/^PCT\.?$/i, 'Pacote'],
  ];

  const smallLowerWords = new Set(['de', 'da', 'do', 'das', 'dos', 'e', 'em', 'com', 'sem', 'para', 'a', 'o']);

  const tokens = text.split(' ').map((rawTok, idx) => {
    // Normalize measurement spacing like 300G -> 300 g, 1,5L -> 1,5 L
    const unitTight = rawTok.match(/^(\d+(?:[.,]\d+)?)(kg|g|ml|mg|l|un|rolos?)$/i);
    if (unitTight) {
      const u = unitTight[2].toLowerCase() === 'l' ? 'L' : unitTight[2].toLowerCase();
      return `${unitTight[1]} ${u}`;
    }

    for (const [rx, replacement] of tokenReplacements) {
      if (rx.test(rawTok)) return replacement;
    }

    // Preserve numeric codes or already Title-Cased brands cleanly
    if (/^\d+([.,]\d+)?$/.test(rawTok)) return rawTok;
    const lower = rawTok.toLowerCase();
    if (idx > 0 && smallLowerWords.has(lower)) return lower;
    if (/^[A-ZÀ-Ú0-9-]{2,}$/.test(rawTok)) {
      return lower.charAt(0).toUpperCase() + lower.slice(1);
    }
    return rawTok;
  });

  return tokens.join(' ').replace(/\s+/g, ' ').trim();
}

const KNOWN_BRANDS: Array<{ pattern: RegExp; display: string }> = [
  { pattern: /\bphiladelphia\b/, display: 'Philadelphia' },
  { pattern: /\bdanubio\b/, display: 'Danúbio' },
  { pattern: /\bpolenghi\b/, display: 'Polenghi' },
  { pattern: /\btirolez\b/, display: 'Tirolez' },
  { pattern: /\bcatupiry\b/, display: 'Catupiry' },
  { pattern: /\bscala\b/, display: 'Scala' },
  { pattern: /\bpresident\b/, display: 'President' },
  { pattern: /\bfaixa azul\b/, display: 'Faixa Azul' },
  { pattern: /\batilatte\b/, display: 'Atilatte' },
  { pattern: /\byorgus\b/, display: 'Yorgus' },
  { pattern: /\bverde campo\b/, display: 'Verde Campo' },
  { pattern: /\bfazenda bela vista\b/, display: 'Fazenda Bela Vista' },
  { pattern: /\bactivia\b/, display: 'Activia' },
  { pattern: /\bchamyto\b/, display: 'Chamyto' },
  { pattern: /\bdanoninho\b/, display: 'Danoninho' },
  { pattern: /\bchandelle\b/, display: 'Chandelle' },
  { pattern: /\byakult\b/, display: 'Yakult' },
  { pattern: /\bpiracanjuba\b/, display: 'Piracanjuba' },
  { pattern: /\bitambe\b/, display: 'Itambé' },
  { pattern: /\bparmalat\b/, display: 'Parmalat' },
  { pattern: /\bvigor\b/, display: 'Vigor' },
  { pattern: /\bdanone\b/, display: 'Danone' },
  { pattern: /\bnestle\b/, display: 'Nestlé' },
  { pattern: /\bbatavo\b/, display: 'Batavo' },
  { pattern: /\belege\b/, display: 'Elegê' },
  { pattern: /\bleco\b/, display: 'Leco' },
  { pattern: /\bpaulista\b/, display: 'Paulista' },
  { pattern: /\bitalac\b/, display: 'Italac' },
  { pattern: /\bmococa\b/, display: 'Mococa' },
  { pattern: /\bquata\b/, display: 'Quatá' },
  { pattern: /\bcamil\b/, display: 'Camil' },
  { pattern: /\btio joao\b/, display: 'Tio João' },
  { pattern: /\bprato fino\b/, display: 'Prato Fino' },
  { pattern: /\bkicaldo\b/, display: 'Kicaldo' },
  { pattern: /\bbroto legal\b/, display: 'Broto Legal' },
  { pattern: /\buniao\b/, display: 'União' },
  { pattern: /\bcaravelas\b/, display: 'Caravelas' },
  { pattern: /\bcisne\b/, display: 'Cisne' },
  { pattern: /\blebre\b/, display: 'Lebre' },
  { pattern: /\bbarilla\b/, display: 'Barilla' },
  { pattern: /\bdona benta\b/, display: 'Dona Benta' },
  { pattern: /\brenata\b/, display: 'Renata' },
  { pattern: /\badria\b/, display: 'Adria' },
  { pattern: /\bpaganini\b/, display: 'Paganini' },
  { pattern: /\bde cecco\b/, display: 'De Cecco' },
  { pattern: /\bheinz\b/, display: 'Heinz' },
  { pattern: /\bfugini\b/, display: 'Fugini' },
  { pattern: /\bpredilecta\b/, display: 'Predilecta' },
  { pattern: /\bpomodoro\b/, display: 'Pomodoro' },
  { pattern: /\bmutti\b/, display: 'Mutti' },
  { pattern: /\bhellmanns\b|\bhellmann\b/, display: "Hellmann's" },
  { pattern: /\bgallo\b/, display: 'Gallo' },
  { pattern: /\bborges\b/, display: 'Borges' },
  { pattern: /\bandorinha\b/, display: 'Andorinha' },
  { pattern: /\bcarbonell\b/, display: 'Carbonell' },
  { pattern: /\bliza\b/, display: 'Liza' },
  { pattern: /\bsoya\b/, display: 'Soya' },
  { pattern: /\bype\b/, display: 'Ypê' },
  { pattern: /\bomo\b/, display: 'Omo' },
  { pattern: /\bbrilhante\b/, display: 'Brilhante' },
  { pattern: /\bariel\b/, display: 'Ariel' },
  { pattern: /\btixan\b/, display: 'Tixan' },
  { pattern: /\bminuano\b/, display: 'Minuano' },
  { pattern: /\blimpol\b/, display: 'Limpol' },
  { pattern: /\bveja\b/, display: 'Veja' },
  { pattern: /\bdowny\b/, display: 'Downy' },
  { pattern: /\bcomfort\b/, display: 'Comfort' },
  { pattern: /\bfofo\b/, display: 'Fofo' },
  { pattern: /\bvanish\b/, display: 'Vanish' },
  { pattern: /\bbombril\b/, display: 'Bombril' },
  { pattern: /\bscotch[\s-]*brite\b/, display: 'Scotch-Brite' },
  { pattern: /\blysol\b/, display: 'Lysol' },
  { pattern: /\bpinho sol\b/, display: 'Pinho Sol' },
  { pattern: /\bqboa\b/, display: 'Qboa' },
  { pattern: /\bcolgate\b/, display: 'Colgate' },
  { pattern: /\boral[\s-]*b\b/, display: 'Oral-B' },
  { pattern: /\bsensodyne\b/, display: 'Sensodyne' },
  { pattern: /\bsorriso\b/, display: 'Sorriso' },
  { pattern: /\blisterine\b/, display: 'Listerine' },
  { pattern: /\brexona\b/, display: 'Rexona' },
  { pattern: /\bdove\b/, display: 'Dove' },
  { pattern: /\bnivea\b/, display: 'Nivea' },
  { pattern: /\blux\b/, display: 'Lux' },
  { pattern: /\bprotex\b/, display: 'Protex' },
  { pattern: /\bpalmolive\b/, display: 'Palmolive' },
  { pattern: /\bpantene\b/, display: 'Pantene' },
  { pattern: /\btresemme\b/, display: 'TRESemmé' },
  { pattern: /\bneve\b/, display: 'Neve' },
  { pattern: /\bpersonal\b/, display: 'Personal' },
  { pattern: /\bscott\b/, display: 'Scott' },
  { pattern: /\bsnug\b|\bkitchen\b/, display: 'Kitchen' },
  { pattern: /\balways\b/, display: 'Always' },
  { pattern: /\bintimus\b/, display: 'Intimus' },
  { pattern: /\bpampers\b/, display: 'Pampers' },
  { pattern: /\bhuggies\b/, display: 'Huggies' },
  { pattern: /\bmelitta\b/, display: 'Melitta' },
  { pattern: /\bpilao\b/, display: 'Pilão' },
  { pattern: /\b3 coracoes\b|\btres coracoes\b/, display: '3 Corações' },
  { pattern: /\bcaboclo\b/, display: 'Caboclo' },
  { pattern: /\bl'or\b|\blor\b/, display: "L'Or" },
  { pattern: /\bnescafe\b/, display: 'Nescafé' },
  { pattern: /\bnescau\b/, display: 'Nescau' },
  { pattern: /\btoddy\b/, display: 'Toddy' },
  { pattern: /\bsadia\b/, display: 'Sadia' },
  { pattern: /\bseara\b/, display: 'Seara' },
  { pattern: /\bperdigao\b/, display: 'Perdigão' },
  { pattern: /\bfriboi\b/, display: 'Friboi' },
  { pattern: /\bswift\b/, display: 'Swift' },
  { pattern: /\baurora\b/, display: 'Aurora' },
  { pattern: /\bkorin\b/, display: 'Korin' },
  { pattern: /\bforno de minas\b/, display: 'Forno de Minas' },
  { pattern: /\bbib's\b|\bbibs\b/, display: "Bib's" },
  { pattern: /\bcoca[\s-]*cola\b|\bcoca\b/, display: 'Coca-Cola' },
  { pattern: /\bpepsi\b/, display: 'Pepsi' },
  { pattern: /\bguarana antarctica\b|\bantarctica\b/, display: 'Antarctica' },
  { pattern: /\bfanta\b/, display: 'Fanta' },
  { pattern: /\bsprite\b/, display: 'Sprite' },
  { pattern: /\bh2oh\b/, display: 'H2OH!' },
  { pattern: /\bdel valle\b/, display: 'Del Valle' },
  { pattern: /\bmaguary\b/, display: 'Maguary' },
  { pattern: /\bnatural one\b/, display: 'Natural One' },
  { pattern: /\bsufresh\b/, display: 'Sufresh' },
  { pattern: /\bxando\b/, display: 'Xandô' },
  { pattern: /\bkero coco\b/, display: 'Kero Coco' },
  { pattern: /\bfeel good\b/, display: 'Feel Good' },
  { pattern: /\bleao\b/, display: 'Leão' },
  { pattern: /\blipton\b/, display: 'Lipton' },
  { pattern: /\bnestea\b/, display: 'Nestea' },
  { pattern: /\bminalba\b/, display: 'Minalba' },
  { pattern: /\bcrystal\b/, display: 'Crystal' },
  { pattern: /\bbonafont\b/, display: 'Bonafont' },
  { pattern: /\bschweppes\b/, display: 'Schweppes' },
  { pattern: /\bred bull\b/, display: 'Red Bull' },
  { pattern: /\bmonster\b/, display: 'Monster' },
  { pattern: /\bgatorade\b/, display: 'Gatorade' },
  { pattern: /\btang\b/, display: 'Tang' },
  { pattern: /\bclight\b/, display: 'Clight' },
  { pattern: /\bheineken\b/, display: 'Heineken' },
  { pattern: /\bamstel\b/, display: 'Amstel' },
  { pattern: /\bstella artois\b/, display: 'Stella Artois' },
  { pattern: /\bcorona\b/, display: 'Corona' },
  { pattern: /\bbrahma\b/, display: 'Brahma' },
  { pattern: /\bskol\b/, display: 'Skol' },
  { pattern: /\bbudweiser\b/, display: 'Budweiser' },
  { pattern: /\beisenbahn\b/, display: 'Eisenbahn' },
  { pattern: /\bspaten\b/, display: 'Spaten' },
  { pattern: /\bchandon\b/, display: 'Chandon' },
  { pattern: /\bsalton\b/, display: 'Salton' },
  { pattern: /\bjack daniels?\b/, display: "Jack Daniel's" },
  { pattern: /\bjohnnie walker\b/, display: 'Johnnie Walker' },
  { pattern: /\babsolut\b/, display: 'Absolut' },
  { pattern: /\bsmirnoff\b/, display: 'Smirnoff' },
  { pattern: /\btanqueray\b/, display: 'Tanqueray' },
  { pattern: /\baperol\b/, display: 'Aperol' },
  { pattern: /\bcampari\b/, display: 'Campari' },
  { pattern: /\blacta\b/, display: 'Lacta' },
  { pattern: /\bgaroto\b/, display: 'Garoto' },
  { pattern: /\blindt\b/, display: 'Lindt' },
  { pattern: /\bbauducco\b/, display: 'Bauducco' },
  { pattern: /\bpanco\b/, display: 'Panco' },
  { pattern: /\bpullman\b/, display: 'Pullman' },
  { pattern: /\bwickbold\b/, display: 'Wickbold' },
  { pattern: /\bplus vita\b/, display: 'Plus Vita' },
  { pattern: /\bmarilan\b/, display: 'Marilan' },
  { pattern: /\bmabel\b/, display: 'Mabel' },
  { pattern: /\bquaker\b/, display: 'Quaker' },
  { pattern: /\bnutrella\b/, display: 'Nutrella' },
  { pattern: /\bmambo\b/, display: 'Mambo' },
  { pattern: /\bdo\s*chef\b/, display: 'Do Chef' },
  { pattern: /\bliv\s*up\b|\blivup\b/, display: 'LivUp' },
  { pattern: /\bgrano\s*square\b|\bgranosquare\b/, display: 'Grano Square' },
  { pattern: /\bjasmine\b/, display: 'Jasmine' },
  { pattern: /\blong\s*way\b|\blongway\b/, display: 'Long Way' },
  { pattern: /\bqualita\b/, display: 'Qualitá' },
  { pattern: /\btaeq\b/, display: 'Taeq' },
  { pattern: /\bkibon\b/, display: 'Kibon' },
  { pattern: /\bmagnum\b/, display: 'Magnum' },
  { pattern: /\bben & jerry's\b|\bben e jerry\b/, display: "Ben & Jerry's" },
  { pattern: /\bwhiskas\b/, display: 'Whiskas' },
  { pattern: /\bpedigree\b/, display: 'Pedigree' },
  { pattern: /\bfriskies\b/, display: 'Friskies' },
  { pattern: /\bgolden\b/, display: 'Golden' },
  { pattern: /\bpremier\b/, display: 'Premier' },
  { pattern: /\bpipicat\b/, display: 'Pipicat' },
];

const KNOWN_LINES: Array<{ pattern: RegExp; display: string }> = [
  { pattern: /\bluminous white\b/, display: 'Luminous White' },
  { pattern: /\btotal 12\b/, display: 'Total 12' },
  { pattern: /\bmulheres\b/, display: 'Mulheres' },
  { pattern: /\bcompact\b/, display: 'Compact' },
  { pattern: /\bsupreme\b/, display: 'Supreme' },
  { pattern: /\bselection\b/, display: 'Selection' },
  { pattern: /\bpremium\b/, display: 'Premium' },
  { pattern: /\breserva\b/, display: 'Reserva' },
  { pattern: /\blavagem perfeita\b/, display: 'Lavagem Perfeita' },
  { pattern: /\bmultiacao\b/, display: 'Multiação' },
  { pattern: /\bbrisa\b/, display: 'Brisa' },
  { pattern: /\bconforto\b/, display: 'Conforto' },
  { pattern: /\bextracremoso\b/, display: 'Extracremoso' },
  { pattern: /\bgrego\b/, display: 'Grego' },
  { pattern: /\bduplo malte\b/, display: 'Duplo Malte' },
  { pattern: /\bzero acucar\b|\bsem acucar\b/, display: 'Zero Açúcar' },
  { pattern: /\bclássico\b|\bclassico\b/, display: 'Clássico' },
];

const KNOWN_FORMATS: Array<{ pattern: RegExp; display: string }> = [
  { pattern: /\bpote\b/, display: 'Pote' },
  { pattern: /\bbisnaga\b/, display: 'Bisnaga' },
  { pattern: /\blata\b/, display: 'Lata' },
  { pattern: /\bgarrafa\b|(?:^|\s)pet(?:\s|$)(?!.*\bracao\b)/, display: 'Garrafa' },
  { pattern: /\blong neck\b/, display: 'Long Neck' },
  { pattern: /\btetra pak\b|\btp\b|\bcaixa\b|\bcx\b/, display: 'Caixa' },
  { pattern: /\bpacote\b|\bpct\b/, display: 'Pacote' },
  { pattern: /\bsache\b/, display: 'Sachê' },
  { pattern: /\brefil\b/, display: 'Refil' },
  { pattern: /\bvidro\b|\bvd\b/, display: 'Vidro' },
  { pattern: /\bcapsulas?\b/, display: 'Cápsula' },
  { pattern: /\bfatiado\b|\bfatiada\b|\bfat\b/, display: 'Fatiado' },
  { pattern: /\bralado\b|\bralada\b|\bral\b/, display: 'Ralado' },
  { pattern: /\bem po\b|\bpo\b/, display: 'Em pó' },
  { pattern: /\bliquido\b|\bliquida\b|\bliq\b|\blq\b/, display: 'Líquido' },
  { pattern: /\bbarra\b/, display: 'Barra' },
  { pattern: /\bspray\b|\baerossol\b/, display: 'Aerossol' },
  { pattern: /\broll[\s-]*on\b/, display: 'Roll-on' },
];

const KNOWN_FLAVORS: Array<{ pattern: RegExp; display: string }> = [
  { pattern: /\bbaunilha\b|\bbaun\b/, display: 'Baunilha' },
  { pattern: /\bmorango\b|\bmorang\b/, display: 'Morango' },
  { pattern: /\bchocolate\b|\bchoc\b/, display: 'Chocolate' },
  { pattern: /\bcoco\b/, display: 'Coco' },
  { pattern: /\bfrutas vermelhas\b|\bfrut verm\b/, display: 'Frutas Vermelhas' },
  { pattern: /\bpessego\b/, display: 'Pêssego' },
  { pattern: /\bameixa\b/, display: 'Ameixa' },
  { pattern: /\bmel\b/, display: 'Mel' },
  { pattern: /\blaranja\s*(?:e|\/)?\s*gengibre\b/, display: 'Laranja e Gengibre' },
  { pattern: /\bcranberry\b/, display: 'Cranberry' },
  { pattern: /\bhibisco\b/, display: 'Hibisco' },
  { pattern: /\bgengibre\b/, display: 'Gengibre' },
  { pattern: /\blimao\b/, display: 'Limão' },
  { pattern: /\blaranja\b/, display: 'Laranja' },
  { pattern: /\buva\b/, display: 'Uva' },
  { pattern: /\bmaracuja\b/, display: 'Maracujá' },
  { pattern: /\bmanga\b/, display: 'Manga' },
  { pattern: /\babacaxi\b/, display: 'Abacaxi' },
  { pattern: /\bmenta\b|\bhortela\b/, display: 'Menta' },
  { pattern: /\bervas\b|\balfazema\b|\blavanda\b/, display: 'Lavanda' },
  { pattern: /\bbacon\b/, display: 'Bacon' },
  { pattern: /\bcheddar\b/, display: 'Cheddar' },
  { pattern: /\bquatro queijos\b/, display: 'Quatro Queijos' },
  { pattern: /\bcalabresa\b/, display: 'Calabresa' },
  { pattern: /\bcarne\b/, display: 'Carne' },
  { pattern: /\bfrango\b/, display: 'Frango' },
  { pattern: /\bsalmao\b/, display: 'Salmão' },
  { pattern: /\bporco\b|\bsuino\b|\bsuina\b/, display: 'Suíno' },
  { pattern: /\blegumes\b/, display: 'Legumes' },
  { pattern: /\bguarana\b/, display: 'Guaraná' },
];

const KNOWN_VARIANTS: Array<{ pattern: RegExp; display: string }> = [
  { pattern: /\bzero lactose\b|\bsem lactose\b|\bs\/lactose\b/, display: 'Zero Lactose' },
  { pattern: /\bzero acucar\b|\bsem acucar\b|\bs\/acucar\b/, display: 'Zero Açúcar' },
  { pattern: /\bzero alcool\b|\bsem alcool\b/, display: 'Zero Álcool' },
  { pattern: /\blight\b/, display: 'Light' },
  { pattern: /\bdiet\b/, display: 'Diet' },
  { pattern: /\bdesnatado\b|\bdesnatada\b|\bdesnat\b|\bdesn\b/, display: 'Desnatado' },
  { pattern: /\bsemidesnatado\b|\bsemidesnatada\b|\bsemi desnatado\b/, display: 'Semidesnatado' },
  { pattern: /\bintegral\b|\binteg\b/, display: 'Integral' },
  { pattern: /\bnatural\b|\bnat\b/, display: 'Natural' },
  { pattern: /\btradicional\b|\btrad\b/, display: 'Tradicional' },
  { pattern: /\bextra virgem\b|\bext virg\b/, display: 'Extra Virgem' },
  { pattern: /\btipo 1\b|\btp 1\b(?!\s*(?:l\b|lt\b|ml\b|kg\b|g\b))/, display: 'Tipo 1' },
  { pattern: /\bparboilizado\b|\bparb\b/, display: 'Parboilizado' },
  { pattern: /\bcarioca\b/, display: 'Carioca' },
  { pattern: /\bpreto\b/, display: 'Preto' },
  { pattern: /\bbranco\b/, display: 'Branco' },
  { pattern: /\bprata\b/, display: 'Prata' },
  { pattern: /\bnanica\b/, display: 'Nanica' },
  { pattern: /\bpalmer\b/, display: 'Palmer' },
  { pattern: /\btahiti\b/, display: 'Tahiti' },
  { pattern: /\bitaliano\b/, display: 'Italiano' },
  { pattern: /\btorrado e moido\b/, display: 'Torrado e Moído' },
  { pattern: /\bsoluvel\b|\bsoluv\b/, display: 'Solúvel' },
  { pattern: /\bdescafeinado\b|\bdescaf\b/, display: 'Descafeinado' },
  { pattern: /\bextra forte\b|\bextraforte\b/, display: 'Extra Forte' },
  { pattern: /\bcom gas\b|\bc\/gas\b/, display: 'Com Gás' },
  { pattern: /\bsem gas\b|\bs\/gas\b/, display: 'Sem Gás' },
  { pattern: /\bsem sal\b|\bs\/sal\b/, display: 'Sem Sal' },
  { pattern: /\bcom sal\b|\bc\/sal\b/, display: 'Com Sal' },
  { pattern: /\borganico\b|\borganica\b/, display: 'Orgânico' },
  { pattern: /\bfolha dupla\b/, display: 'Folha Dupla' },
  { pattern: /\bfolha tripla\b/, display: 'Folha Tripla' },
  { pattern: /\bneutro\b|\bneutra\b/, display: 'Neutro' },
  { pattern: /\bconcentrado\b|\bconcentrada\b/, display: 'Concentrado' },
  { pattern: /\bespaguete\b|\bspaghetti\b/, display: 'Espaguete' },
  { pattern: /\bpenne\b/, display: 'Penne' },
  { pattern: /\bfusilli\b|\bparafuso\b/, display: 'Parafuso' },
  { pattern: /\bcha\s*verde\b/, display: 'Chá Verde' },
  { pattern: /\bcha\s*branco\b/, display: 'Chá Branco' },
  { pattern: /\bcha\s*preto\b/, display: 'Chá Preto' },
  { pattern: /\b100%\s*arabica\b/, display: '100% Arábica' },
  { pattern: /\bzero\b/, display: 'Zero' },
];

interface PackageExtraction {
  tamanho: string | null;
  unidade_medida: string | null;
  quantidade_embalagem: number | null;
}

function extractPackagingExplicitly(raw: string): PackageExtraction {
  const str = String(raw || '').trim();
  if (!str) {
    return { tamanho: null, unidade_medida: null, quantidade_embalagem: null };
  }

  const normalizeUnitStr = (unitRaw: string): string => {
    const u = unitRaw.toLowerCase();
    if (u === 'l' || u === 'lt' || u === 'lts') return 'L';
    if (u === 'gr' || u === 'grs') return 'g';
    if (u.startsWith('unid')) return 'un';
    if (u.startsWith('rolo')) return 'rolos';
    if (u.startsWith('caps')) return 'cápsulas';
    if (u.startsWith('folh')) return 'folhas';
    return u;
  };

  // 1. Explicit NxSize multipack: 12X350ML, 4X100G, 6X1L, 3X500ML
  const multiMatch = str.match(
    /\b(\d+)\s*[xX]\s*(\d+(?:[.,]\d+)?)\s*(kg|g|gr|ml|mg|l|lt|un|unid|rolos?|capsulas?)\b/i
  );
  if (multiMatch) {
    const count = parseInt(multiMatch[1], 10);
    const perUnit = parseFloat(multiMatch[2].replace(',', '.'));
    const normUnit = normalizeUnitStr(multiMatch[3]);
    if (Number.isFinite(count) && Number.isFinite(perUnit) && count > 0 && perUnit > 0) {
      return {
        tamanho: `${count}x${multiMatch[2]} ${normUnit}`,
        unidade_medida: normUnit,
        quantidade_embalagem: Math.round(count * perUnit * 1000) / 1000,
      };
    }
  }

  // 2. Regra Anti-Veja: KIT C/3, PACK C/ 6, CX C/ 12, FARDO C/ 6, LEVE 6 PAGUE 5 + volume/weight
  const asciiUpper = str
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase();
  const packMultMatch =
    asciiUpper.match(/\b(?:LEVE|LV)\s*(\d{1,2})\s*(?:PAGUE|PG|P)\s*(\d{1,2})\b/) ||
    asciiUpper.match(/\bKIT\s*(?:C\/|COM)?\s*(\d{1,2})\s*(?:UN|UNID|UNIDADES|FRASCOS?|LATAS?|GARRAFAS?|X)?\b/) ||
    asciiUpper.match(/\b(?:PACK|PCK|PK|FARDO|FD|CAIXA|CX)\s*(?:C\/|COM)?\s*(\d{1,3})\s*(?:X|UN|UNID|UNIDADES|LATAS?|GARRAFAS?|FRASCOS?|ROLOS?)?\b/) ||
    asciiUpper.match(/\bC\/\s*(\d{1,2})\s*(?:UN|UNID|UNIDADES|FRASCOS?|LATAS?|GARRAFAS?)?\b/);

  const cleanedMeasureStr = asciiUpper
    .replace(/\b(?:KIT|PACK|PCK|PK|FARDO|FD|CAIXA|CX)\s*(?:C\/|COM)?\s*\d+\s*(?:X|UN|UNID|UNIDADES)?\b/g, ' ')
    .replace(/\b(?:LEVE|LV)\s*\d+\s*(?:PAGUE|PG|P)\s*\d+\b/g, ' ')
    .replace(/\bC\/\s*\d+\s*(?:UN|UNID|UNIDADES)?\b/g, ' ');

  if (packMultMatch) {
    const mult = parseInt(packMultMatch[1], 10);
    const volMatch = cleanedMeasureStr.match(/\b(\d+(?:[.,]\d+)?)\s*(KG|GR|GRS|G|ML|MG|LT|LTS|L)\b/i);
    if (Number.isFinite(mult) && mult >= 2 && volMatch) {
      const perUnit = parseFloat(volMatch[1].replace(',', '.'));
      const normUnit = normalizeUnitStr(volMatch[2]);
      if (Number.isFinite(perUnit) && perUnit > 0) {
        return {
          tamanho: `${mult}x${volMatch[1]} ${normUnit}`,
          unidade_medida: normUnit,
          quantidade_embalagem: Math.round(mult * perUnit * 1000) / 1000,
        };
      }
    }
  }

  // 3. Standard single packaging size: 300G, 1.5L, 500ML, 5KG, 12ROLOS, 12UN, 10CAPSULAS
  const singleMatch = str.match(
    /\b(\d+(?:[.,]\d+)?)\s*(kg|g|gr|ml|mg|l|lt|un|unid|rolos?|capsulas?|folhas?)\b/i
  );
  if (singleMatch) {
    const numStr = singleMatch[1];
    const numVal = parseFloat(numStr.replace(',', '.'));
    const normUnit = normalizeUnitStr(singleMatch[2]);

    if (Number.isFinite(numVal) && numVal > 0) {
      return {
        tamanho: `${numStr} ${normUnit}`,
        unidade_medida: normUnit,
        quantidade_embalagem: numVal,
      };
    }
  }

  return { tamanho: null, unidade_medida: null, quantidade_embalagem: null };
}

interface ClassificationRule {
  pattern: RegExp;
  local: LocalArmazenamentoOficial;
  subcategoria: string;
  generico: string;
  confProd?: number;
  confSub?: number;
  confLocal?: number;
}

/**
 * Ordered high-precision rules preventing mix-ups:
 * - Cream cheese != Requeijão != Creme de ricota != Muçarela
 * - Guioza != Hambúrguer != Nuggets
 * - Tomate pelado != Molho de tomate != Extrato de tomate != Tomate in natura
 * - Sabão em pó != Sabão líquido != Amaciante != Detergente
 */
const CLASSIFICATION_RULES: ClassificationRule[] = [
  // 0. Compound frozen & multi-ingredient guards (MUST precede raw ingredient names like queijo, leite, tomate, fruta)
  {
    pattern: /\bmarmita\b|\bliv\s*up\b|\blivup\b/,
    local: 'Freezer',
    subcategoria: 'Salgados e pratos prontos',
    generico: 'Marmita pronta',
  },
  {
    pattern: /\bfruta[s]?\s*cong(?:elad[ao]s?)?\b|\b(?:morango|framboesa|mirtilo|amora|frutas\s*vermelhas)\s*cong(?:elad[ao]s?)?\b/,
    local: 'Freezer',
    subcategoria: 'Sobremesas e sorvetes',
    generico: 'Fruta congelada',
  },
  {
    pattern: /\bcarne\s*moida\b|\bpatinho\b/,
    local: 'Geladeira',
    subcategoria: 'Carnes bovinas',
    generico: 'Carne moída',
  },
  {
    pattern: /\bpao\s*(?:de\s*)?(?:queijo|qjo)\b/,
    local: 'Freezer',
    subcategoria: 'Salgados congelados',
    generico: 'Pão de queijo',
  },
  {
    pattern: /\bguioza\b|\bgyoza\b|\blong\s*way\b/,
    local: 'Freezer',
    subcategoria: 'Salgados congelados',
    generico: 'Guioza',
  },
  {
    pattern: /\bcookies?\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Biscoitos e snacks',
    generico: 'Cookie',
  },
  {
    pattern: /\bgranola\b|\bgrano\s*square\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Cereais e granola',
    generico: 'Granola',
  },
  {
    pattern: /\bhamburguer\b|\bhamb\.?\b/,
    local: 'Freezer',
    subcategoria: 'Empanados e hambúrgueres',
    generico: 'Hambúrguer',
  },
  {
    pattern: /\bnuggets\b|\bempanado\b/,
    local: 'Freezer',
    subcategoria: 'Empanados e hambúrgueres',
    generico: 'Nuggets',
  },
  {
    pattern: /\bpizza\b/,
    local: 'Freezer',
    subcategoria: 'Refeições prontas',
    generico: 'Pizza congelada',
  },
  {
    pattern: /\blasanha\b/,
    local: 'Freezer',
    subcategoria: 'Refeições prontas',
    generico: 'Lasanha congelada',
  },
  {
    pattern: /\bpolpa\s*(?:de\s*)?fruta\b|\bpolpa\b.*\b(?:morango|maracuja|manga|abacaxi|acerola|goiaba|caju|graviola|acai)\b/,
    local: 'Freezer',
    subcategoria: 'Frutas e vegetais congelados',
    generico: 'Polpa de fruta',
  },
  {
    pattern: /\b(?:batata\s*palito|batata\s*cong(?:elada)?)\b/,
    local: 'Freezer',
    subcategoria: 'Frutas e vegetais congelados',
    generico: 'Batata congelada',
  },
  {
    pattern: /\bpicole\b/,
    local: 'Freezer',
    subcategoria: 'Sorvetes e sobremesas',
    generico: 'Picolé',
  },
  {
    pattern: /\bacai\b/,
    local: 'Freezer',
    subcategoria: 'Sorvetes e sobremesas',
    generico: 'Açaí',
  },
  {
    pattern: /\bsorvete\b|\bmagnum\b|\bkibon\b|\bben\s*&\s*jerry/,
    local: 'Freezer',
    subcategoria: 'Sorvetes e sobremesas',
    generico: 'Sorvete',
  },
  {
    pattern: /\bpipoca\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Grãos e cereais',
    generico: 'Pipoca',
  },

  // 1. Geladeira — Iogurtes & Queijos cremosos (desambiguação estrita por palavra-chave obrigatória)
  {
    pattern: /\b(?:iogurte|iogurt|iog\.?|yogurt|activia|yorgus|danoninho|chandelle|danone|danio)\b/,
    local: 'Geladeira',
    subcategoria: 'Iogurtes',
    generico: 'Iogurte',
  },
  {
    pattern: /\b(?:leite\s*fermentado|yakult|chamyto)\b/,
    local: 'Geladeira',
    subcategoria: 'Iogurtes',
    generico: 'Leite fermentado',
  },
  {
    pattern: /\bbebida\s*lactea\b/,
    local: 'Geladeira',
    subcategoria: 'Iogurtes',
    generico: 'Bebida láctea',
  },
  {
    pattern: /\bcream\s*cheese\b|\bcr\.?\s*cheese\b/,
    local: 'Geladeira',
    subcategoria: 'Queijos cremosos',
    generico: 'Cream cheese',
  },
  {
    pattern: /\bcreme\s*(?:de\s*)?ricota\b|\bcr\.?\s*ricota\b/,
    local: 'Geladeira',
    subcategoria: 'Queijos cremosos',
    generico: 'Creme de ricota',
  },
  {
    pattern: /\brequeij(?:ao|ao\s*cremoso)?\b|\breq\.?\b/,
    local: 'Geladeira',
    subcategoria: 'Queijos cremosos',
    generico: 'Requeijão',
  },
  {
    pattern: /\bcottage\b/,
    local: 'Geladeira',
    subcategoria: 'Queijos',
    generico: 'Queijo cottage',
  },

  // 2. Despensa — Conservas vegetais vs Molhos (SEPARADOS)
  {
    pattern: /\btomate\s*pelado\b|\btom\.?\s*pel(?:ado)?\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Conservas vegetais',
    generico: 'Tomate pelado',
  },
  {
    pattern: /\bextrato\s*(?:de\s*)?tomate\b|\bextr\.?\s*tom(?:ate)?\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Molhos',
    generico: 'Extrato de tomate',
  },
  {
    pattern: /\bpassata\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Molhos',
    generico: 'Passata de tomate',
  },
  {
    pattern: /\bmolho\s*(?:de\s*)?tomate\b|\bmol\.?\s*tom(?:ate)?\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Molhos',
    generico: 'Molho de tomate',
  },

  // 3. Remaining Queijos
  {
    pattern: /\b(?:mussarela|mucarela|mozzarella|muss\.?|mozz\.?)\b/,
    local: 'Geladeira',
    subcategoria: 'Queijos',
    generico: 'Queijo muçarela',
  },
  {
    pattern: /\b(?:queijo|qjo)\s+prato\b/,
    local: 'Geladeira',
    subcategoria: 'Queijos',
    generico: 'Queijo prato',
  },
  {
    pattern: /\bparmesao\b/,
    local: 'Geladeira',
    subcategoria: 'Queijos',
    generico: 'Queijo parmesão',
  },
  {
    pattern: /\b(?:queijo|qjo)\s+minas\b|\bminas\s+(?:frescal|padrao)\b/,
    local: 'Geladeira',
    subcategoria: 'Queijos',
    generico: 'Queijo minas',
  },
  {
    pattern: /\b(?:gorgonzola|provolone|brie|gouda|gruyere|emmental|cheddar|coalho|ricota|queijo|qjo)\b/,
    local: 'Geladeira',
    subcategoria: 'Queijos',
    generico: 'Queijo',
    confProd: 0.88,
  },

  // 4. Chocolate & Achocolatado & Biscoito BEFORE generic Leite ("Chocolate ao leite", "Biscoito chocolate")
  {
    pattern: /\bachocolatado\b|\bnescau\b|\btoddy\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Café e matinais',
    generico: 'Achocolatado',
  },
  {
    pattern: /\b(?:biscoito|bolacha|cookie|wafer|cracker|maizena)\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Pães e biscoitos',
    generico: 'Biscoito',
  },
  {
    pattern: /\bchocolate\b|\bbombom\b|\blacta\b|\bgaroto\b|\blindt\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Doces e chocolates',
    generico: 'Chocolate',
  },

  // 5. Laticínios — Creme de leite, Leite condensado, Leite, Manteiga, Margarina
  {
    pattern: /\bcreme\s*de\s*leite\b|\bcr\.?\s*leite\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Laticínios culinários',
    generico: 'Creme de leite',
    confLocal: 0.92,
  },
  {
    pattern: /\bleite\s*condensado\b|\bleite\s*cond\.?\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Laticínios culinários',
    generico: 'Leite condensado',
  },
  {
    pattern: /\bleite\s*(?:de\s*)?coco\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Temperos e condimentos',
    generico: 'Leite de coco',
  },
  {
    pattern: /\bleite\s*(?:em\s*)?po\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Leites',
    generico: 'Leite em pó',
  },
  {
    pattern: /\bleite\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Leites',
    generico: 'Leite',
    confLocal: 0.92,
  },
  {
    pattern: /\bmanteiga\b/,
    local: 'Geladeira',
    subcategoria: 'Manteigas e margarinas',
    generico: 'Manteiga',
  },
  {
    pattern: /\bmargarina\b/,
    local: 'Geladeira',
    subcategoria: 'Manteigas e margarinas',
    generico: 'Margarina',
  },

  // 6. Área de serviço (Limpeza e lavanderia) & Banheiro BEFORE fruits/foods
  {
    pattern: /\b(?:sabao|lava[\s-]*roupas?)\s*(?:em\s*)?po\b|\b(?:omo|brilhante|tixan|ariel)\b.*\bpo\b/,
    local: 'Área de serviço',
    subcategoria: 'Cuidado com roupas',
    generico: 'Sabão em pó',
  },
  {
    pattern: /\b(?:sabao|lava[\s-]*roupas?)\s*(?:liq(?:uido)?|lq)\b|\b(?:omo|ariel|brilhante)\b.*\b(?:liq|lq|liquido)\b|\blava[\s-]*roupas?\b/,
    local: 'Área de serviço',
    subcategoria: 'Cuidado com roupas',
    generico: 'Sabão líquido',
  },
  {
    pattern: /\b(?:omo|ariel|brilhante|tixan)\b/,
    local: 'Área de serviço',
    subcategoria: 'Cuidado com roupas',
    generico: 'Sabão em pó',
    confProd: 0.85,
  },
  {
    pattern: /\bamaciante\b|\bamac\.?\b|\bdowny\b|\bcomfort\b|\bfofo\b/,
    local: 'Área de serviço',
    subcategoria: 'Cuidado com roupas',
    generico: 'Amaciante',
  },
  {
    pattern: /\btira[\s-]*manchas?\b|\bvanish\b|\balvejante\b/,
    local: 'Área de serviço',
    subcategoria: 'Cuidado com roupas',
    generico: 'Tira-manchas',
  },
  {
    pattern: /\bdetergente\b|\bdeterg\.?\b|\blimpol\b/,
    local: 'Área de serviço',
    subcategoria: 'Cozinha e louça',
    generico: 'Detergente',
  },
  {
    pattern: /\b(?:esponja|scotch[\s-]*brite|bombril|la\s*de\s*aco)\b/,
    local: 'Área de serviço',
    subcategoria: 'Cozinha e louça',
    generico: 'Esponja',
  },
  {
    pattern: /\bagua\s*sanitaria\b|\bag\.?\s*sanit(?:aria)?\b|\bqboa\b|\bcloro\b/,
    local: 'Área de serviço',
    subcategoria: 'Desinfecção e lavagem',
    generico: 'Água sanitária',
  },
  {
    pattern: /\bdesinfetante\b|\bdesinf\.?\b|\blysol\b|\bpinho\s*sol\b/,
    local: 'Área de serviço',
    subcategoria: 'Desinfecção e lavagem',
    generico: 'Desinfetante',
  },
  {
    pattern: /\b(?:multiuso|veja|limpador|desengordurante|limpa\s*vidros)\b/,
    local: 'Área de serviço',
    subcategoria: 'Limpeza geral',
    generico: 'Limpador multiuso',
  },
  {
    pattern: /\bsaco\s*(?:de\s*)?lixo\b/,
    local: 'Área de serviço',
    subcategoria: 'Descartáveis e utilidades',
    generico: 'Saco de lixo',
  },
  {
    pattern: /\bpapel\s*toalha\b|\bp\.?\s*toalha\b/,
    local: 'Área de serviço',
    subcategoria: 'Descartáveis e utilidades',
    generico: 'Papel toalha',
  },
  {
    pattern: /\bguardanapo\b/,
    local: 'Área de serviço',
    subcategoria: 'Descartáveis e utilidades',
    generico: 'Guardanapo',
  },
  {
    pattern: /\b(?:papel\s*aluminio|filme\s*pvc|papel\s*manteiga)\b/,
    local: 'Área de serviço',
    subcategoria: 'Descartáveis e utilidades',
    generico: 'Filme ou alumínio',
  },
  {
    pattern: /\balcool\b/,
    local: 'Área de serviço',
    subcategoria: 'Desinfecção e lavagem',
    generico: 'Álcool de limpeza',
  },
  {
    pattern: /\b(?:creme\s*dental|pasta\s*de\s*dente|cr\.?\s*dent(?:al)?|colgate|sensodyne|sorriso)\b/,
    local: 'Banheiro',
    subcategoria: 'Higiene bucal',
    generico: 'Creme dental',
  },
  {
    pattern: /\b(?:escova\s*(?:de\s*)?(?:dente|dental)|esc\.?\s*dent(?:al)?)\b/,
    local: 'Banheiro',
    subcategoria: 'Higiene bucal',
    generico: 'Escova de dentes',
  },
  {
    pattern: /\bfio\s*dental\b/,
    local: 'Banheiro',
    subcategoria: 'Higiene bucal',
    generico: 'Fio dental',
  },
  {
    pattern: /\b(?:enxaguante|antisseptico\s*bucal|listerine)\b/,
    local: 'Banheiro',
    subcategoria: 'Higiene bucal',
    generico: 'Enxaguante bucal',
  },
  {
    pattern: /\bpapel\s*higienico\b|\bpap\.?\s*hig(?:ienico)?\b/,
    local: 'Banheiro',
    subcategoria: 'Papéis sanitários',
    generico: 'Papel higiênico',
  },
  {
    pattern: /\bsabonete\b|\bprotex\b|\blux\b/,
    local: 'Banheiro',
    subcategoria: 'Higiene pessoal',
    generico: 'Sabonete',
  },
  {
    pattern: /\bshampoo\b|\bshamp\.?\b/,
    local: 'Banheiro',
    subcategoria: 'Higiene pessoal',
    generico: 'Shampoo',
  },
  {
    pattern: /\bcondicionador\b|\bcondic\.?\b/,
    local: 'Banheiro',
    subcategoria: 'Higiene pessoal',
    generico: 'Condicionador',
  },
  {
    pattern: /\bdesodorante\b|\bdesod\.?\b|\brexona\b/,
    local: 'Banheiro',
    subcategoria: 'Higiene pessoal',
    generico: 'Desodorante',
  },
  {
    pattern: /\babsorvente\b|\balways\b|\bintimus\b/,
    local: 'Banheiro',
    subcategoria: 'Higiene pessoal',
    generico: 'Absorvente',
  },
  {
    pattern: /\bfralda\b|\bpampers\b|\bhuggies\b/,
    local: 'Banheiro',
    subcategoria: 'Higiene pessoal',
    generico: 'Fralda',
  },
  {
    pattern: /\bhaste\s*flexivel\b|\bcotonete\b|\balgodao\b/,
    local: 'Banheiro',
    subcategoria: 'Higiene pessoal',
    generico: 'Algodão ou haste flexível',
  },

  // 6.5 Bebidas em pó & Chás em sachê permanecem em Despensa/Armário (ANTES de Bebidas prontas!)
  {
    pattern: /\b(?:refresco\s*(?:em\s*)?po|suco\s*(?:em\s*)?po|bebida\s*(?:em\s*)?po|tang|clight|mid\b|frisco|ki[\s-]*suco)\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Café e matinais',
    generico: 'Bebida em pó',
  },
  {
    pattern: /\b(?:cha|matte)\b.*\b(?:sache|saquinho|ervas|\d+\s*g\b|caixa)\b|\bcha\s*(?:de\s*)?(?:camomila|cidreira|erva[\s-]*doce|hortela|hibisco|boldo)\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Café e matinais',
    generico: 'Chá',
  },
  {
    pattern: /\bagua\s*(?:oxigenada|micelar)\b/,
    local: 'Banheiro',
    subcategoria: 'Higiene pessoal',
    generico: 'Cuidados pessoais',
  },

  // 7. Bebidas prontas (Local físico Despensa/Armário ou Geladeira; Categoria: Bebidas; Isotônicos != Energéticos!)
  {
    pattern: /\b(?:cerveja|cerv\.?|heineken|amstel|stella\s*artois|budweiser|brahma|skol|corona|eisenbahn|spaten|bohemia|chopp)\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Cervejas',
    generico: 'Cerveja',
  },
  {
    pattern: /\b(?:vinho|espumante|prosecco|champagne|chandon|salton)\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Vinhos',
    generico: 'Vinho',
  },
  {
    pattern: /\b(?:whisky|uisque|johnnie\s*walker|jack\s*daniels?)\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Destilados',
    generico: 'Whisky',
  },
  {
    pattern: /\b(?:vodka|absolut|smirnoff)\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Destilados',
    generico: 'Vodka',
  },
  {
    pattern: /\b(?:gin|tanqueray)\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Destilados',
    generico: 'Gin',
  },
  {
    pattern: /\b(?:cachaca|rum\b|tequila|licor|aperol|campari|destilado)\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Destilados',
    generico: 'Destilado',
  },
  {
    pattern: /\b(?:refrigerante|refrig\.?|coca[\s-]*cola|coca\b|pepsi|guarana\s*antarctica|guarana|fanta|sprite|h2oh|schweppes|agua\s*tonica|tonica)\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Refrigerantes',
    generico: 'Refrigerante',
  },
  {
    pattern: /\b(?:feel\s*good|ice\s*tea|nestea|matte\s*leao|cha\s*leao|kombucha|cha\s*(?:gelado|pronto|verde|branco|preto|mate))\b|\b(?:cha|matte)\b.*\b(?:\d+(?:[.,]\d+)?\s*(?:ml|l\b)|tp\b|tetra\s*pak|lata|pet|garrafa|pronto|gelado)\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Chás prontos',
    generico: 'Chá pronto',
  },
  {
    pattern: /\b(?:suco|nectar|del\s*valle|maguary|natural\s*one|sufresh)\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Sucos',
    generico: 'Suco',
  },
  {
    pattern: /\bagua\s*(?:de\s*coco|kero\s*coco)\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Água',
    generico: 'Água de coco',
  },
  {
    pattern: /\bagua\s*(?:mineral|com\s*gas|sem\s*gas|c\/gas|s\/gas|minalba|crystal|bonafont|perrier|evian|sao\s*lourenco)?\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Água',
    generico: 'Água mineral',
  },
  {
    pattern: /\b(?:isotonico|gatorade|powerade)\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Isotônicos',
    generico: 'Isotônico',
  },
  {
    pattern: /\b(?:energetico|red\s*bull|monster)\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Energéticos',
    generico: 'Energético',
  },

  // 8. Geladeira — Frios, Carnes, Frango, Peixes e Ovos
  {
    pattern: /\bpeito\s*(?:de\s*)?peru\b|\bblanquet\b/,
    local: 'Geladeira',
    subcategoria: 'Frios e embutidos',
    generico: 'Peito de peru',
  },
  {
    pattern: /\bpresunto\b|\bpres\.?\b/,
    local: 'Geladeira',
    subcategoria: 'Frios e embutidos',
    generico: 'Presunto',
  },
  {
    pattern: /\bmortadela\b/,
    local: 'Geladeira',
    subcategoria: 'Frios e embutidos',
    generico: 'Mortadela',
  },
  {
    pattern: /\bsalame\b/,
    local: 'Geladeira',
    subcategoria: 'Frios e embutidos',
    generico: 'Salame',
  },
  {
    pattern: /\bbacon\b/,
    local: 'Geladeira',
    subcategoria: 'Frios e embutidos',
    generico: 'Bacon',
  },
  {
    pattern: /\bsalsicha\b/,
    local: 'Geladeira',
    subcategoria: 'Frios e embutidos',
    generico: 'Salsicha',
  },
  {
    pattern: /\blinguica\b|\bcalabresa\b|\btoscana\b/,
    local: 'Geladeira',
    subcategoria: 'Carnes e ovos',
    generico: 'Linguiça',
  },
  {
    pattern: /\bovos?\b/,
    local: 'Geladeira',
    subcategoria: 'Ovos',
    generico: 'Ovos',
  },
  {
    pattern: /\bcamarao\b/,
    local: 'Freezer',
    subcategoria: 'Pescados e frutos do mar',
    generico: 'Camarão',
  },
  {
    pattern: /\btilapia\b/,
    local: 'Geladeira',
    subcategoria: 'Pescados e frutos do mar',
    generico: 'Tilápia',
  },
  {
    pattern: /\bsalmao\b/,
    local: 'Geladeira',
    subcategoria: 'Pescados e frutos do mar',
    generico: 'Salmão',
  },
  {
    pattern: /\b(?:merluza|bacalhau|peixe)\b/,
    local: 'Geladeira',
    subcategoria: 'Pescados e frutos do mar',
    generico: 'Peixe',
  },
  {
    pattern: /\b(?:peito\s*(?:de\s*)?frango|file\s*(?:de\s*)?(?:peito\s*(?:de\s*)?)?frango|sassami)\b/,
    local: 'Geladeira',
    subcategoria: 'Aves',
    generico: 'Peito de frango',
  },
  {
    pattern: /\b(?:frango|sobrecoxa|coxa\s*e\s*sobrecoxa)\b/,
    local: 'Geladeira',
    subcategoria: 'Aves',
    generico: 'Frango',
  },
  {
    pattern: /\bcarne\s*moida\b/,
    local: 'Geladeira',
    subcategoria: 'Carnes bovinas',
    generico: 'Carne moída',
  },
  {
    pattern: /\b(?:alcatra|picanha|contra[\s-]*file|contrafile|patinho|coxao|mignon|acem|fraldinha|carne\s*bovina|bovino|bovina|bife)\b/,
    local: 'Geladeira',
    subcategoria: 'Carnes bovinas',
    generico: 'Carne bovina',
  },
  {
    pattern: /\b(?:lombo|pernil|bisteca|costelinha|suino|suina)\b/,
    local: 'Geladeira',
    subcategoria: 'Carnes suínas',
    generico: 'Carne suína',
  },

  // 9. Despensa/Armário — Conservas, Grãos, Massas, Óleos, Café, Pães & Doces
  {
    pattern: /\bmaionese\b|\bhellmann/,
    local: 'Despensa/Armário',
    subcategoria: 'Molhos e conservas',
    generico: 'Maionese',
  },
  {
    pattern: /\bketchup\b|\bcatchup\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Molhos e conservas',
    generico: 'Ketchup',
  },
  {
    pattern: /\bmostarda\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Molhos e conservas',
    generico: 'Mostarda',
  },
  {
    pattern: /\bmilho\s*verde\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Molhos e conservas',
    generico: 'Milho em conserva',
  },
  {
    pattern: /\bervilha\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Molhos e conservas',
    generico: 'Ervilha em conserva',
  },
  {
    pattern: /\bpalmito\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Molhos e conservas',
    generico: 'Palmito',
  },
  {
    pattern: /\bazeitona\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Molhos e conservas',
    generico: 'Azeitona',
  },
  {
    pattern: /\bseleta\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Molhos e conservas',
    generico: 'Conserva vegetal',
  },
  {
    pattern: /\batum\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Molhos e conservas',
    generico: 'Atum em lata',
  },
  {
    pattern: /\bsardinha\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Molhos e conservas',
    generico: 'Sardinha em lata',
  },
  {
    pattern: /\barroz\b|\barr\.?\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Grãos',
    generico: 'Arroz',
  },
  {
    pattern: /\bfeijao\b|\bfeij\.?\b|\blentilha\b|\bgrao\s*de\s*bico\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Grãos',
    generico: 'Feijão',
  },
  {
    pattern: /\bacucar\b|\bacuc\.?\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Grãos',
    generico: 'Açúcar',
  },
  {
    pattern: /\bsal\s*(?:refinado|marinho|grosso|cisne|lebre)?\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Óleos e temperos',
    generico: 'Sal',
  },
  {
    pattern: /\bfermento\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Grãos',
    generico: 'Fermento',
  },
  {
    pattern: /\bfarinha\s*(?:de\s*)?trigo\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Grãos',
    generico: 'Farinha de trigo',
  },
  {
    pattern: /\bfarinha\b|\bfar\.?\b|\bpolvilho\b|\bamido\s*de\s*milho\b|\bmaizena\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Grãos',
    generico: 'Farinha',
  },
  {
    pattern: /\b(?:macarrao|espaguete|spaghetti|penne|fusilli|massa\s*(?:seca|de\s*semola)|massa\s*instantanea|miojo|lamen)\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Massas',
    generico: 'Macarrão',
  },
  {
    pattern: /\bazeite\b|\bazeit\.?\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Óleos e temperos',
    generico: 'Azeite',
  },
  {
    pattern: /\boleo\s*(?:de\s*)?(?:soja|milho|canola|girassol|cozinha)?\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Óleos e temperos',
    generico: 'Óleo de cozinha',
  },
  {
    pattern: /\bvinagre\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Óleos e temperos',
    generico: 'Vinagre',
  },
  {
    pattern: /\bshoyu\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Óleos e temperos',
    generico: 'Shoyu',
  },
  {
    pattern: /\bcafe\b.*\bcapsul|\bcapsul.*\bcafe\b|\bnespresso\b|\bdolce\s*gusto\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Cafés',
    generico: 'Café em cápsula',
  },
  {
    pattern: /\bcafe\b|\bpilao\b|\bmelitta\b|\b3\s*coracoes\b|\bnescafe\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Cafés',
    generico: 'Café',
  },
  {
    pattern: /\baveia\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Cereais e granola',
    generico: 'Aveia',
  },
  {
    pattern: /\bgranola\b|\bcereal\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Cereais e granola',
    generico: 'Granola',
  },
  {
    pattern: /\bcha\s*(?:mate|camomila|verde|preto|hibisco|hortela|erva)?\b|\bmatte\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Chás e achocolatados',
    generico: 'Chá',
  },
  {
    pattern: /\btorrada\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Pães',
    generico: 'Torrada',
  },
  {
    pattern: /\bpao\s*(?:de\s*)?forma\b|\b(?:wickbold|pullman|plus\s*vita)\b.*\bpao\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Pães',
    generico: 'Pão de forma',
  },
  {
    pattern: /\bpao\s*(?:integral|bisnaguinha|frances|sirio|australiano|brioche|pullman|wickbold|plus\s*vita)?\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Pães',
    generico: 'Pão',
  },
  {
    pattern: /\bgeleia\b|\bmel\s*(?:puro|de\s*abelha)?\b/,
    local: 'Despensa/Armário',
    subcategoria: 'Geleias e pastas',
    generico: 'Geleia',
  },

  // 10. Pet (armazenado na Área de serviço)
  {
    pattern: /\b(?:areia\s*(?:sanitaria|higienica|gato)|pipicat)\b/,
    local: 'Área de serviço',
    subcategoria: 'Pet',
    generico: 'Areia sanitária',
  },
  {
    pattern: /\b(?:racao|petisco\s*(?:cao|gato|pet)|whiskas|pedigree|friskies|golden|premier)\b/,
    local: 'Área de serviço',
    subcategoria: 'Pet',
    generico: 'Ração',
  },

  // 11. Bancada/Fruteira & Geladeira — Hortifruti (checked last so fruit flavors don't shadow drinks/cleaning/sweets!)
  {
    pattern: /\bbanana\b/,
    local: 'Bancada/Fruteira',
    subcategoria: 'Frutas',
    generico: 'Banana',
  },
  {
    pattern: /\bmaca\b/,
    local: 'Bancada/Fruteira',
    subcategoria: 'Frutas',
    generico: 'Maçã',
  },
  {
    pattern: /\blaranja\b/,
    local: 'Bancada/Fruteira',
    subcategoria: 'Frutas',
    generico: 'Laranja',
  },
  {
    pattern: /\blimao\b/,
    local: 'Bancada/Fruteira',
    subcategoria: 'Frutas',
    generico: 'Limão',
  },
  {
    pattern: /\babacate\b/,
    local: 'Bancada/Fruteira',
    subcategoria: 'Frutas',
    generico: 'Abacate',
  },
  {
    pattern: /\bmamao\b/,
    local: 'Bancada/Fruteira',
    subcategoria: 'Frutas',
    generico: 'Mamão',
  },
  {
    pattern: /\bmanga\b/,
    local: 'Bancada/Fruteira',
    subcategoria: 'Frutas',
    generico: 'Manga',
  },
  {
    pattern: /\btomate\b/,
    local: 'Bancada/Fruteira',
    subcategoria: 'Legumes e raízes',
    generico: 'Tomate',
  },
  {
    pattern: /\bbatata\b/,
    local: 'Bancada/Fruteira',
    subcategoria: 'Legumes e raízes',
    generico: 'Batata',
  },
  {
    pattern: /\bcebola\b/,
    local: 'Bancada/Fruteira',
    subcategoria: 'Legumes e raízes',
    generico: 'Cebola',
  },
  {
    pattern: /\balho\b/,
    local: 'Bancada/Fruteira',
    subcategoria: 'Legumes e raízes',
    generico: 'Alho',
  },
  {
    pattern: /\bmorango\b/,
    local: 'Geladeira',
    subcategoria: 'Frutas, verduras e legumes',
    generico: 'Morango',
  },
  {
    pattern: /\buva\b/,
    local: 'Geladeira',
    subcategoria: 'Frutas, verduras e legumes',
    generico: 'Uva',
  },
  {
    pattern: /\balface\b/,
    local: 'Geladeira',
    subcategoria: 'Frutas, verduras e legumes',
    generico: 'Alface',
  },
  {
    pattern: /\bcenoura\b/,
    local: 'Geladeira',
    subcategoria: 'Frutas, verduras e legumes',
    generico: 'Cenoura',
  },
  {
    pattern: /\bbrocolis\b/,
    local: 'Geladeira',
    subcategoria: 'Frutas, verduras e legumes',
    generico: 'Brócolis',
  },
  {
    pattern: /\bcouve\b/,
    local: 'Geladeira',
    subcategoria: 'Frutas, verduras e legumes',
    generico: 'Couve',
  },
  {
    pattern: /\brucula\b/,
    local: 'Geladeira',
    subcategoria: 'Frutas, verduras e legumes',
    generico: 'Rúcula',
  },
  {
    pattern: /\bespinafre\b/,
    local: 'Geladeira',
    subcategoria: 'Frutas, verduras e legumes',
    generico: 'Espinafre',
  },
  {
    pattern: /\babobrinha\b/,
    local: 'Geladeira',
    subcategoria: 'Frutas, verduras e legumes',
    generico: 'Abobrinha',
  },
  {
    pattern: /\bpepino\b/,
    local: 'Geladeira',
    subcategoria: 'Frutas, verduras e legumes',
    generico: 'Pepino',
  },
];

function extractMatch<T extends { pattern: RegExp; display: string }>(
  lowerNorm: string,
  rules: T[]
): string | null {
  for (const r of rules) {
    if (r.pattern.test(lowerNorm)) return r.display;
  }
  return null;
}

function extractVariantsList(lowerNorm: string, genericName: string): string | null {
  const genericNorm = normAscii(genericName);
  const found: Array<{ idx: number; label: string }> = [];

  for (const rule of KNOWN_VARIANTS) {
    const match = lowerNorm.match(rule.pattern);
    if (!match || typeof match.index !== 'number') continue;
    // Skip redundant 'Zero' if 'Zero Lactose' or 'Zero Açúcar' already matched
    if (rule.display === 'Zero' && found.some((f) => f.label.startsWith('Zero '))) continue;
    // Avoid duplicating generic word as variant (e.g. 'Natural' if part of generic, or 'Chocolate' vs generic Chocolate)
    if (normAscii(rule.display) === genericNorm) continue;
    if (!found.some((f) => f.label === rule.display)) {
      found.push({ idx: match.index, label: rule.display });
    }
  }

  if (found.length === 0) return null;
  found.sort((a, b) => a.idx - b.idx);
  return found.map((f) => f.label).join(', ');
}

/**
 * Checks whether a cryptic / truncated description should require human review.
 */
function detectCrypticOrAmbiguous(raw: string, normalized: string, matchedRule: ClassificationRule | null): {
  isCryptic: boolean;
  reason: string | null;
} {
  const clean = normAscii(raw);
  if (!clean || clean.length < 3) {
    return { isCryptic: true, reason: 'Descrição fiscal muito curta ou vazia.' };
  }
  if (/^[\d\s./-]+$/.test(clean)) {
    return { isCryptic: true, reason: 'Descrição contém apenas números ou códigos.' };
  }
  if (!matchedRule) {
    return {
      isCryptic: true,
      reason: `Descrição ambígua ou não reconhecida com segurança: "${normalized || raw}".`,
    };
  }
  // Check for ambiguous milk cream without UHT/fresh indicator? No, handled by confLocal 0.9
  return { isCryptic: false, reason: null };
}

export function normalizeFiscalProduct(
  input: NormalizedFiscalProductInput,
  options?: {
    existingGenericProducts?: string[];
    learnedRules?: LearnedClassificationRule[];
  }
): NormalizedFiscalProductOutput {
  const descricao_original = String(input.descricao_original ?? '');
  const descricao_normalizada = expandFiscalAbbreviations(descricao_original);

  const validEan = validateStrictEan(input.ean);
  const ean_confirmado = validEan !== null;
  const sku_confirmado = ean_confirmado;

  const lowerNorm = normAscii(descricao_normalizada || descricao_original);

  // Check learned rules first (user corrections)
  const learnedRules = options?.learnedRules || [];
  let learnedMatch: LearnedClassificationRule | null = null;
  const origNorm = normAscii(descricao_original);
  for (const r of learnedRules) {
    if (r.descricaoOriginal && normAscii(r.descricaoOriginal) === origNorm && r.produtoGenerico) {
      learnedMatch = r;
      break;
    }
  }

  // Deterministic head-noun semantic classification (prevents flavor/ingredient hijacks like
  // "HOMUS SAJ C/ CEBOLA DOURADA" -> Cebola or "MOLHO ALE KUHNE MOST MEL" -> Geleia)
  const deterministicTax = !learnedMatch
    ? resolveProductTaxonomy({
        descricaoOriginal: descricao_original,
        descricaoNormalizada: descricao_normalizada,
        unidade: input.unidade,
        ean: validEan,
      })
    : null;

  let matchedRule: ClassificationRule | null = null;
  for (const rule of CLASSIFICATION_RULES) {
    if (rule.pattern.test(lowerNorm)) {
      matchedRule = rule;
      break;
    }
  }

  let local_armazenamento: LocalArmazenamentoOficial = 'Não identificado';
  let subcategoria = 'Outros';
  let produto_generico = 'Não classificado';
  let confProd = 0.25;
  let confSub = 0.25;
  let confLocal = 0.25;

  if (learnedMatch?.produtoGenerico && learnedMatch.produtoGenerico !== 'Não classificado') {
    const learnedMigrated = migrateBeverageFieldsIfNeeded({
      ondeGuardamos: learnedMatch.ondeGuardamos || matchedRule?.local || 'Outro',
      subcategoria: learnedMatch.subcategoria || matchedRule?.subcategoria || 'Outros',
      produtoGenerico: learnedMatch.produtoGenerico,
      descricaoOriginal: descricao_original,
      manualOverride: true,
    });
    produto_generico = learnedMatch.produtoGenerico;
    subcategoria = learnedMigrated.subcategoria;
    const rawLocal = (learnedMigrated.ondeGuardamos || matchedRule?.local || 'Outro').trim();
    local_armazenamento = (LOCAL_ARMAZENAMENTO_OFICIAL_LIST.includes(rawLocal as LocalArmazenamentoOficial)
      ? rawLocal
      : rawLocal === 'Área de limpeza' || rawLocal === 'Limpeza da casa' || rawLocal === 'Lavanderia'
      ? 'Área de serviço'
      : 'Outro') as LocalArmazenamentoOficial;
    confProd = 0.96;
    confSub = 0.94;
    confLocal = 0.94;
  } else if (deterministicTax && deterministicTax.is_canonical_master && !deterministicTax.requer_revisao) {
    local_armazenamento = deterministicTax.onde_guardamos_efetivo;
    subcategoria = deterministicTax.subcategoria_efetiva;
    produto_generico = deterministicTax.produto_generico;
    confProd = 0.95;
    confSub = 0.95;
    confLocal = 0.94;

    if (produto_generico === 'Creme de leite' && /\bfresco\b/.test(lowerNorm)) {
      local_armazenamento = 'Geladeira';
      subcategoria = 'Laticínios culinários';
      confLocal = 0.95;
    }
    if (
      produto_generico === 'Leite' &&
      /\b(?:tipo\s*a|fresco|pasteurizado|saquinho|xando|fazenda|atilatte)\b/.test(lowerNorm)
    ) {
      local_armazenamento = 'Geladeira';
      confLocal = 0.95;
    }
    if (
      (local_armazenamento === 'Geladeira' || local_armazenamento === 'Bancada/Fruteira') &&
      /\b(?:congelado|congelada|cong)\b/.test(lowerNorm)
    ) {
      local_armazenamento = 'Freezer';
      confLocal = 0.95;
    }
  } else if (matchedRule) {
    local_armazenamento = matchedRule.local;
    subcategoria = matchedRule.subcategoria;
    produto_generico = matchedRule.generico;
    confProd = matchedRule.confProd ?? 0.94;
    confSub = matchedRule.confSub ?? 0.93;
    confLocal = matchedRule.confLocal ?? 0.93;

    // Special refinement: Creme de leite fresco -> Geladeira (stays in Laticínios culinários)
    if (produto_generico === 'Creme de leite' && /\bfresco\b/.test(lowerNorm)) {
      local_armazenamento = 'Geladeira';
      subcategoria = 'Laticínios culinários';
      confLocal = 0.95;
    }

    // Special refinement: Leite fresco / Tipo A -> Geladeira (UHT stays Despensa/Armário)
    if (
      produto_generico === 'Leite' &&
      /\b(?:tipo\s*a|fresco|pasteurizado|saquinho|xando|fazenda|atilatte)\b/.test(lowerNorm)
    ) {
      local_armazenamento = 'Geladeira';
      confLocal = 0.95;
    }

    // Special refinement: Explicitly frozen meat/fish/food -> Freezer WITHOUT altering meat's subgenérico/generic!
    if (
      (local_armazenamento === 'Geladeira' || local_armazenamento === 'Bancada/Fruteira') &&
      /\b(?:congelado|congelada|cong)\b/.test(lowerNorm)
    ) {
      local_armazenamento = 'Freezer';
      confLocal = 0.95;
    }
  }

  // Reuse canonical generic name spelling if an exact ASCII match already exists
  if (produto_generico !== 'Não classificado' && options?.existingGenericProducts?.length) {
    const matchedExisting = options.existingGenericProducts.find(
      (g) => g !== 'Não classificado' && normAscii(g) === normAscii(produto_generico)
    );
    if (matchedExisting) {
      produto_generico = matchedExisting;
    }
  }

  // Extract SKU attributes strictly from description (NEVER invent -> return null if absent)
  const marca = extractMatch(lowerNorm, KNOWN_BRANDS);
  const linha = extractMatch(lowerNorm, KNOWN_LINES);
  const formato = extractMatch(lowerNorm, KNOWN_FORMATS);
  let sabor = extractMatch(lowerNorm, KNOWN_FLAVORS);
  if (sabor && normAscii(sabor) === normAscii(produto_generico)) {
    sabor = null;
  }
  const variante = extractVariantsList(lowerNorm, produto_generico);
  const pkg = extractPackagingExplicitly(descricao_normalizada || descricao_original);

  // Build sku_descritivo ONLY from observed attributes (null if unidentified)
  let sku_descritivo: string | null = null;
  const skuAttributes = [marca, linha, variante, sabor, formato, pkg.tamanho].filter(Boolean);
  if (produto_generico !== 'Não classificado' && skuAttributes.length > 0) {
    sku_descritivo = [produto_generico, ...skuAttributes].join(' ');
  }

  // SKU confidence based on explicit signals (never exceeds 0.85 without confirmed EAN)
  let confSku = 0.25;
  if (ean_confirmado && skuAttributes.length >= 2) confSku = 0.97;
  else if (ean_confirmado) confSku = 0.9;
  else if (marca && pkg.tamanho) confSku = 0.82;
  else if (marca || pkg.tamanho || variante || sabor) confSku = 0.72;

  const ambiguity = detectCrypticOrAmbiguous(
    descricao_original,
    descricao_normalizada,
    deterministicTax?.is_canonical_master ? ({ generico: deterministicTax.produto_generico } as ClassificationRule) : matchedRule
  );
  if (ambiguity.isCryptic && !learnedMatch && !deterministicTax?.is_canonical_master) {
    local_armazenamento = 'Não identificado';
    subcategoria = 'Outros';
    produto_generico = 'Não classificado';
    confProd = 0.25;
    confSub = 0.25;
    confLocal = 0.25;
  }

  const constrained = constrainToOfficialTaxonomy({
    ondeGuardamos: local_armazenamento,
    subcategoria,
    produtoGenerico: produto_generico,
    descricaoOriginal: descricao_original,
    manualOverride: Boolean(learnedMatch),
  });
  const canonical = resolveCanonicalProductFamily({
    ondeGuardamos: constrained.ondeGuardamos,
    categoria: constrained.categoria,
    subcategoria: constrained.subcategoria,
    produtoGenerico: produto_generico,
    descricaoOriginal: descricao_original,
    manualOverride: Boolean(learnedMatch),
  });
  local_armazenamento = canonical.ondeGuardamos;
  const categoria = canonical.categoria;
  subcategoria = canonical.subcategoria;
  if (produto_generico !== 'Não classificado') {
    produto_generico = canonical.produtoGenerico;
  }

  confProd = clampConfidence(confProd);
  confSub = clampConfidence(confSub);
  confLocal = clampConfidence(confLocal);
  confSku = clampConfidence(confSku);

  const revisao_necessaria =
    confProd < 0.75 || confSub < 0.75 || confLocal < 0.75;

  let motivo_revisao: string | null = null;
  if (revisao_necessaria) {
    if (ambiguity.reason) {
      motivo_revisao = ambiguity.reason;
    } else {
      const lowParts: string[] = [];
      if (confProd < 0.75) lowParts.push('produto genérico');
      if (confSub < 0.75) lowParts.push('subgenérico');
      if (confLocal < 0.75) lowParts.push('local de armazenamento');
      motivo_revisao = `Baixa confiança em: ${lowParts.join(', ')}.`;
    }
  }

  return {
    descricao_original,
    descricao_normalizada,
    local_armazenamento,
    categoria,
    subcategoria,
    subgenerico: subcategoria,
    produto_generico,
    sku_descritivo,
    marca,
    linha,
    variante,
    sabor,
    formato,
    tamanho: pkg.tamanho,
    unidade_medida: pkg.unidade_medida,
    quantidade_embalagem: pkg.quantidade_embalagem,
    ean: validEan,
    codigo_interno_loja: !validEan && input.ean ? String(input.ean).trim() : input.codigo_interno_loja ?? null,
    ean_confirmado,
    sku_confirmado,
    confianca_produto_generico: confProd,
    confianca_subcategoria: confSub,
    confianca_local: confLocal,
    confianca_sku: confSku,
    fonte_classificacao: learnedMatch ? 'correcao_humana' : 'descricao_fiscal',
    revisao_necessaria,
    motivo_revisao,
  };
}

export function normalizeFiscalProductsBatch(
  inputs: NormalizedFiscalProductInput[],
  options?: {
    existingGenericProducts?: string[];
    learnedRules?: LearnedClassificationRule[];
  }
): NormalizedFiscalProductOutput[] {
  const accumulated = new Set<string>(options?.existingGenericProducts || []);
  return inputs.map((inp) => {
    const out = normalizeFiscalProduct(inp, {
      existingGenericProducts: Array.from(accumulated),
      learnedRules: options?.learnedRules,
    });
    if (out.produto_generico !== 'Não classificado') {
      accumulated.add(out.produto_generico);
    }
    return out;
  });
}

/**
 * Ensures the returned object has ONLY the exact official JSON keys in deterministic order.
 */
export function toStrictNormalizedJson(
  out: NormalizedFiscalProductOutput
): NormalizedFiscalProductOutput {
  return {
    descricao_original: out.descricao_original,
    descricao_normalizada: out.descricao_normalizada,
    local_armazenamento: out.local_armazenamento,
    categoria: out.categoria,
    subcategoria: out.subcategoria,
    produto_generico: out.produto_generico,
    sku_descritivo: out.sku_descritivo ?? null,
    marca: out.marca ?? null,
    linha: out.linha ?? null,
    variante: out.variante ?? null,
    sabor: out.sabor ?? null,
    formato: out.formato ?? null,
    tamanho: out.tamanho ?? null,
    unidade_medida: out.unidade_medida ?? null,
    quantidade_embalagem: out.quantidade_embalagem ?? null,
    ean: out.ean ?? null,
    ean_confirmado: Boolean(out.ean_confirmado),
    sku_confirmado: Boolean(out.sku_confirmado),
    confianca_produto_generico: clampConfidence(out.confianca_produto_generico),
    confianca_subcategoria: clampConfidence(out.confianca_subcategoria),
    confianca_local: clampConfidence(out.confianca_local),
    confianca_sku: clampConfidence(out.confianca_sku),
    revisao_necessaria: Boolean(out.revisao_necessaria),
    motivo_revisao: out.motivo_revisao ?? null,
  };
}

```

---

## Arquivo: `src/services/repurchaseEngine.ts`

```typescript
import {
  Compra,
  ItemPrediction,
  ItemPurchaseHistoryRecord,
  ItemPurchaseSkuBreakdown,
  RepurchaseFeedback,
  RepurchaseActionType,
  ConfidenceLevel,
  UrgencyStatus,
  ItemPreference,
  ClassificationConfidence,
  FrequencyClassification,
  RepurchaseTemporalWindow,
} from '../types';
import { normalizeItemName } from './nfceParser';
import { resolveHarmonizedProductName } from './productDisplayUtils';
import {
  formatNormalizedItemQuantity,
  guardAutoSuggestedQuantity,
} from './basketNormalizationUtils';
import {
  mapLegacyCategoryToHierarchy,
  normalizeStorageLocationForDisplay,
  migrateBeverageFieldsIfNeeded,
  normalizeEquivalentProductKey,
  normalizeMeasureUnit,
} from './taxonomy';
import {
  getAliasItemKeysForCanonicalFamily,
  resolveCanonicalProductFamily,
  roundMoney,
  roundQuantity,
} from './canonicalTaxonomy';
import {
  disambiguateDairyGenericName,
  isItemBlockedFromRepurchaseOrRadar,
} from './fiscalIngestionSanitizer';
import {
  normalizeUnifiedSubcategoryName,
  resolveProductTaxonomy,
} from './productTaxonomyEngine';
import { resolveCanonicalUnitForCategory } from '../types/governance';

/**
 * RECOMPRA 3.0 DETERMINISTIC REPURCHASE ENGINE
 *
 * Consolidates purchase history and user decision events strictly at the generic product level.
 * - Cláusula de Guarda: Apenas itens explicitamente marcados como recorrentes entram no motor de ciclo/urgência.
 * - Arquitetura de 3 Janelas Temporais em memória (0 alterações no Firestore):
 *   1. Janela Ativa (90 dias): Run-rate / Burn-rate por quantidade consumida.
 *   2. Janela Sazonal / Baixa Frequência (13 meses / 395 dias): Mediana de intervalos sem outliers extremos.
 *   3. Janela Passiva (> 13 meses): Memória histórica — nunca gera alertas ou ciclos absurdos (ancora em Priors).
 * - Ordenação dinâmica por urgencyScore (0..150), piso para itens recém-abastecidos (< 20% do ciclo).
 * - Debounce de 72 horas em feedbacks — zero penalidade por "Respostas contraditórias".
 */

export const ACTIVE_WINDOW_DAYS = 90;
export const SEASONAL_WINDOW_DAYS = 395; // ~13 meses (captura sazonalidade anual)
export const FEEDBACK_DEBOUNCE_WINDOW_MS = 72 * 60 * 60 * 1000; // 72 horas
export const RECENTLY_RESTOCKED_CYCLE_RATIO = 0.2; // < 20% do ciclo estimado
export const SUGGEST_RECURRING_MIN_90D_PURCHASES = 3;

export function getLocalDateString(date: Date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function getLocalTimeString(date: Date = new Date()): string {
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  return `${hours}:${minutes}`;
}

export function calculateMedian(numbers: number[]): number {
  if (numbers.length === 0) return 0;
  const sorted = [...numbers].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 !== 0) {
    return sorted[mid];
  }
  return Math.round(((sorted[mid - 1] + sorted[mid]) / 2) * 1000) / 1000;
}

export function calculateWeightedMedian(values: number[], weights: number[]): number {
  if (values.length === 0) return 0;
  if (values.length === 1) return values[0];

  const pairs = values
    .map((value, idx) => ({
      value,
      weight: Math.max(0.0001, Number.isFinite(weights[idx]) ? weights[idx] : 1),
    }))
    .sort((a, b) => a.value - b.value);

  const totalWeight = pairs.reduce((acc, p) => acc + p.weight, 0);
  if (totalWeight <= 0) return calculateMedian(values);

  const half = totalWeight / 2;
  let cumulative = 0;
  for (let i = 0; i < pairs.length; i++) {
    const prevCumulative = cumulative;
    cumulative += pairs[i].weight;
    if (cumulative >= half) {
      if (Math.abs(prevCumulative - half) < 1e-9 && i > 0) {
        return Math.round(((pairs[i - 1].value + pairs[i].value) / 2) * 1000) / 1000;
      }
      return pairs[i].value;
    }
  }
  return pairs[pairs.length - 1].value;
}

export function calculateHabitualQuantity(quantities: number[], unit: string = 'UN'): number {
  if (quantities.length === 0) return 1;
  const cleanUnit = normalizeMeasureUnit(unit);
  if (cleanUnit === 'KG') {
    const med = calculateMedian(quantities);
    return Math.round(med * 1000) / 1000;
  }

  const frequencyMap = new Map<number, number>();
  let maxCount = 0;
  let mode = quantities[0];

  for (const q of quantities) {
    const count = (frequencyMap.get(q) || 0) + 1;
    frequencyMap.set(q, count);
    if (count > maxCount) {
      maxCount = count;
      mode = q;
    }
  }

  if (maxCount === 1) {
    return Math.max(1, Math.round(calculateMedian(quantities)));
  }
  return mode;
}

export function parseISODate(dateStr: string): Date {
  const clean = (dateStr || '').trim().slice(0, 10);
  const parts = clean.split('-');
  if (parts.length === 3) {
    return new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
  }
  return new Date(dateStr);
}

export function formatDateBR(date: Date): string {
  const day = String(date.getDate()).padStart(2, '0');
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const year = date.getFullYear();
  return `${day}/${month}/${year}`;
}

export function addDays(date: Date, days: number): Date {
  const result = new Date(date.getTime());
  result.setDate(result.getDate() + days);
  return result;
}

export function getDaysDifference(dateA: Date, dateB: Date): number {
  const msPerDay = 1000 * 60 * 60 * 24;
  const utcA = Date.UTC(dateA.getFullYear(), dateA.getMonth(), dateA.getDate());
  const utcB = Date.UTC(dateB.getFullYear(), dateB.getMonth(), dateB.getDate());
  return Math.round((utcA - utcB) / msPerDay);
}

export function normalizeActionType(fb: Pick<RepurchaseFeedback, 'acao' | 'type'>): RepurchaseActionType {
  if (
    fb.acao === 'quero_comprar' ||
    fb.acao === 'ainda_tenho' ||
    fb.acao === 'nao_tenho_interesse' ||
    fb.acao === 'agora_nao'
  ) {
    return fb.acao;
  }
  if (fb.type === 'quero_comprar' || fb.type === 'finished_early') {
    return 'quero_comprar';
  }
  if (fb.type === 'nao_tenho_interesse') {
    return 'nao_tenho_interesse';
  }
  if (fb.type === 'agora_nao') {
    return 'agora_nao';
  }
  return 'ainda_tenho';
}

export function buildRepurchaseEventPayload(params: {
  prediction: ItemPrediction;
  acao: RepurchaseActionType;
  origemEvento: 'tela_compra' | 'tela_produtos' | string;
  eventDate?: Date;
}): RepurchaseFeedback {
  const { prediction, acao, origemEvento, eventDate = new Date() } = params;
  const isoTimestamp = eventDate.toISOString();
  const dataHoraLocal = `${getLocalDateString(eventDate)} ${getLocalTimeString(eventDate)}`;

  let intervaloDesdeUltimaCompraDias: number | null = null;
  if (prediction.lastPurchaseDate) {
    const lastPurchase = parseISODate(prediction.lastPurchaseDate);
    if (!Number.isNaN(lastPurchase.getTime())) {
      intervaloDesdeUltimaCompraDias = Math.max(0, getDaysDifference(eventDate, lastPurchase));
    }
  }

  return {
    id: `ev_${eventDate.getTime()}_${Math.random().toString(36).substring(2, 7)}`,
    itemKey: prediction.itemKey,
    produtoGenerico: prediction.displayName,
    acao,
    type: acao,
    timestamp: isoTimestamp,
    dataHoraLocal,
    previsaoAnterior: {
      predictedNextDate: prediction.predictedNextDate,
      intervaloEstimadoDias: prediction.intervaloReferencia ?? prediction.medianIntervalDays ?? null,
      daysUntilNextPurchase: prediction.daysUntilNextPurchase,
      confidence: prediction.confidence,
    },
    dataUltimaCompra: prediction.lastPurchaseDate || null,
    intervaloDesdeUltimaCompraDias,
    origemEvento,
  };
}

export function inferItemCategory(name: string): string {
  const n = (name || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

  if (/(queijo|requeijao|mussarela|prato|parmesao|provolone|gorgonzola|brie|gouda|iogurte|danone|activia|yorgus|chamyto|chandelle|manteiga|margarina|presunto|mortadela|salame|peito de peru|nata|ricota|cottage|creme de leite|leite condensado|leite)/.test(n)) {
    return 'Laticínios & Frios';
  }
  if (/(coca|refrigerante|pepsi|guarana|fanta|sprite|suco|nectar|agua|cerveja|heineken|brahma|skol|amstel|vinho|chopp|cha|matte|cafe|energetico|red bull|monster|vodka|gin|whisky|neskau|toddy|soda|tonica|h2oh|isotonic|gatorade)/.test(n)) {
    return 'Bebidas';
  }
  if (/(carne|alcatra|picanha|file|mignon|contrafile|patinho|coxao|frango|peito|sobrecoxa|asa|coxa|peixe|salmao|tilapia|bacalhau|bovino|suino|linguica|calabresa|salsicha|bacon|costela|hamburguer|ovos|ovo)/.test(n)) {
    return 'Carnes & Proteínas';
  }
  if (/(maca|banana|laranja|limao|tomate|cebola|alho|batata|cenoura|alface|couve|brocolis|rucula|espinafre|abobrinha|berinjela|pimentao|abacate|melancia|uva|manga|mamao|abacaxi|morango|pera|fruta|legume|verdura)/.test(n)) {
    return 'Hortifruti';
  }
  if (/(sabao|detergente|amaciante|desinfetante|cloro|agua sanitaria|esponja|bombril|scoth|papel toalha|saco de lixo|lustra|multiuso|limpador|vanish|omo|veja|ype|downy|comfort|tira manchas|desengordurante)/.test(n)) {
    return 'Limpeza';
  }
  if (/(shampoo|condicionador|sabonete|creme dental|pasta de dente|colgate|oral-b|escova|desodorante|rexona|dove|nivea|papel higienico|neve|fio dental|absorvente|fralda|pampers|huggies|lamina|gillette|hidratante|protetor solar)/.test(n)) {
    return 'Higiene & Cuidados';
  }
  if (/(arroz|feijao|acucar|sal|oleo|azeite|macarrao|massa|spaghetti|penne|molho|extrato|farinha|fermento|biscoito|bolacha|cookie|torrada|pao|croissant|cereal|aveia|granola|chocolate|barra|bala|maionese|ketchup|mostarda|atum|sardinha|milho|ervilha)/.test(n)) {
    return 'Mercearia & Básicos';
  }
  if (/(racao|petisco|whiskas|pedigree|gato|cachorro|sache|areia sanit)/.test(n)) {
    return 'Pet';
  }

  return 'Outros';
}

export interface ItemPurchaseInstance {
  compraId?: string;
  date: string;
  hora?: string;
  quantity: number;
  unidade: string;
  valorUnitario: number;
  valorTotal?: number;
  estabelecimento: string;
  timestamp: string;
  descricaoOriginal?: string;
  descricaoNormalizada?: string;
  skuDescritivo?: string;
  marca?: string;
  tamanho?: string;
  variante?: string;
  sabor?: string;
}

const FLAVOR_HINT_RULES: Array<{ pattern: RegExp; label: string }> = [
  { pattern: /laranja.*gengibre|gengibre.*laranja/, label: 'Laranja/Gengibre' },
  { pattern: /limao.*gengibre|gengibre.*limao/, label: 'Limão/Gengibre' },
  { pattern: /abacaxi.*hortela|hortela.*abacaxi/, label: 'Abacaxi/Hortelã' },
  { pattern: /frutas\s*vermelhas/, label: 'Frutas Vermelhas' },
  { pattern: /frutas\s*amarelas/, label: 'Frutas Amarelas' },
  { pattern: /cha\s*verde|chavde/, label: 'Chá Verde' },
  { pattern: /limao|siciliano/, label: 'Limão' },
  { pattern: /laranja/, label: 'Laranja' },
  { pattern: /pessego/, label: 'Pêssego' },
  { pattern: /hibisco/, label: 'Hibisco' },
  { pattern: /cranberry/, label: 'Cranberry' },
  { pattern: /maracuja/, label: 'Maracujá' },
  { pattern: /morango/, label: 'Morango' },
  { pattern: /tangerina/, label: 'Tangerina' },
  { pattern: /abacaxi/, label: 'Abacaxi' },
  { pattern: /gengibre/, label: 'Gengibre' },
  { pattern: /hortela/, label: 'Hortelã' },
  { pattern: /manga/, label: 'Manga' },
  { pattern: /maca/, label: 'Maçã' },
  { pattern: /uva/, label: 'Uva' },
  { pattern: /chocolate|cacau/, label: 'Chocolate' },
  { pattern: /baunilha/, label: 'Baunilha' },
  { pattern: /morango/, label: 'Morango' },
  { pattern: /natural/, label: 'Natural' },
  { pattern: /tradicional/, label: 'Tradicional' },
  { pattern: /zero|sem\s*acucar/, label: 'Zero' },
  { pattern: /light/, label: 'Light' },
  { pattern: /integral/, label: 'Integral' },
  { pattern: /desnatado/, label: 'Desnatado' },
  { pattern: /sem\s*lactose|zerolac/, label: 'Sem Lactose' },
];

function extractFlavorHintFromText(rawText?: string): string | undefined {
  if (!rawText) return undefined;
  const norm = rawText
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  const compact = norm.replace(/[^a-z0-9]/g, '');

  // Check compound flavors first, skip generic base-tea prefix if a concrete flavor is present
  for (const rule of FLAVOR_HINT_RULES) {
    if (rule.label === 'Chá Verde') continue;
    if (rule.pattern.test(norm) || rule.pattern.test(compact)) {
      return rule.label;
    }
  }
  return undefined;
}

function buildSkuDisplayLabel(inst: ItemPurchaseInstance, fallbackDisplayName: string): string {
  const cleanBrand =
    inst.marca && inst.marca !== 'Não identificada' ? inst.marca.trim() : undefined;
  const cleanSabor = inst.sabor?.trim() || undefined;
  const cleanVariante = inst.variante?.trim() || undefined;
  const cleanTamanho =
    inst.tamanho && inst.tamanho !== 'Padrão' ? inst.tamanho.trim() : undefined;

  const detectedFlavor =
    cleanSabor ||
    extractFlavorHintFromText(inst.descricaoNormalizada) ||
    extractFlavorHintFromText(inst.descricaoOriginal);

  const descriptorParts: string[] = [];
  if (cleanBrand) descriptorParts.push(cleanBrand);

  if (detectedFlavor) {
    const alreadyHasFlavor = descriptorParts.some((p) =>
      p.toLowerCase().includes(detectedFlavor.toLowerCase())
    );
    if (!alreadyHasFlavor) descriptorParts.push(detectedFlavor);
  } else if (cleanVariante) {
    const alreadyHasVar = descriptorParts.some((p) =>
      p.toLowerCase().includes(cleanVariante.toLowerCase())
    );
    if (!alreadyHasVar) descriptorParts.push(cleanVariante);
  } else if (cleanTamanho) {
    descriptorParts.push(cleanTamanho);
  }

  if (descriptorParts.length > 0) {
    return descriptorParts.join(' ');
  }

  if (inst.skuDescritivo?.trim()) return inst.skuDescritivo.trim();
  if (inst.descricaoNormalizada?.trim()) return inst.descricaoNormalizada.trim();
  if (inst.descricaoOriginal?.trim()) return inst.descricaoOriginal.trim();
  return fallbackDisplayName;
}

/**
 * Consolidates multiple SKU/flavor instances purchased on the same receipt or same calendar day
 * into a SINGLE pantry replenishment point with exact summed quantity, exact total spend,
 * weighted average unit price, and structured skuBreakdown for chart tooltips.
 */
function consolidateInstancesByDate(
  instances: ItemPurchaseInstance[],
  fallbackDisplayName: string
): ItemPurchaseHistoryRecord[] {
  interface DayBucket {
    date: string;
    hora?: string;
    compraId?: string;
    timestamp?: string;
    unidade: string;
    stores: string[];
    totalQty: number;
    totalCents: number;
    skuMap: Map<string, ItemPurchaseSkuBreakdown>;
  }

  const sortedRaw = [...instances].sort((a, b) => {
    const da = (a.date || '').trim().slice(0, 10);
    const db = (b.date || '').trim().slice(0, 10);
    if (da !== db) return da.localeCompare(db);
    return (a.timestamp || '').localeCompare(b.timestamp || '');
  });

  const buckets = new Map<string, DayBucket>();

  for (const inst of sortedRaw) {
    const dateKey = (inst.date || '').trim().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) continue;

    const cleanUnit = normalizeMeasureUnit(inst.unidade);
    const cleanQty = roundQuantity(inst.quantity, cleanUnit);
    const exactTotal =
      typeof inst.valorTotal === 'number' && Number.isFinite(inst.valorTotal)
        ? roundMoney(inst.valorTotal)
        : roundMoney(cleanQty * inst.valorUnitario);
    const itemCents = Math.round((exactTotal + Number.EPSILON) * 100);

    let bucket = buckets.get(dateKey);
    if (!bucket) {
      bucket = {
        date: dateKey,
        hora: inst.hora,
        compraId: inst.compraId,
        timestamp: inst.timestamp,
        unidade: cleanUnit,
        stores: [],
        totalQty: 0,
        totalCents: 0,
        skuMap: new Map<string, ItemPurchaseSkuBreakdown>(),
      };
      buckets.set(dateKey, bucket);
    }

    if (!bucket.hora && inst.hora) bucket.hora = inst.hora;
    if (!bucket.compraId && inst.compraId) bucket.compraId = inst.compraId;
    if (inst.timestamp && (!bucket.timestamp || inst.timestamp > bucket.timestamp)) {
      bucket.timestamp = inst.timestamp;
    }

    const storeClean = (inst.estabelecimento || '').trim();
    if (storeClean && !bucket.stores.includes(storeClean)) {
      bucket.stores.push(storeClean);
    }

    bucket.totalQty = roundQuantity(bucket.totalQty + cleanQty, bucket.unidade);
    bucket.totalCents += itemCents;

    const skuLabel = buildSkuDisplayLabel(inst, fallbackDisplayName);
    const skuKey = `${skuLabel.toLowerCase()}::${roundMoney(inst.valorUnitario).toFixed(2)}`;
    const existingSku = bucket.skuMap.get(skuKey);
    if (existingSku) {
      const mergedQty = roundQuantity(existingSku.quantity + cleanQty, existingSku.unidade);
      const mergedCents =
        Math.round((existingSku.valorTotal + Number.EPSILON) * 100) + itemCents;
      const mergedTotal = mergedCents / 100;
      existingSku.quantity = mergedQty;
      existingSku.valorTotal = mergedTotal;
      existingSku.valorUnitario =
        mergedQty > 0 ? roundMoney(mergedTotal / mergedQty) : existingSku.valorUnitario;
    } else {
      bucket.skuMap.set(skuKey, {
        label: skuLabel,
        marca: inst.marca && inst.marca !== 'Não identificada' ? inst.marca : undefined,
        tamanho: inst.tamanho && inst.tamanho !== 'Padrão' ? inst.tamanho : undefined,
        variante: inst.variante,
        sabor: inst.sabor || extractFlavorHintFromText(inst.descricaoNormalizada || inst.descricaoOriginal),
        descricaoOriginal: inst.descricaoOriginal || skuLabel,
        quantity: cleanQty,
        unidade: cleanUnit,
        valorUnitario: roundMoney(inst.valorUnitario),
        valorTotal: exactTotal,
      });
    }
  }

  return Array.from(buckets.values())
    .sort((a, b) => new Date(a.date + 'T12:00:00').getTime() - new Date(b.date + 'T12:00:00').getTime())
    .map((b) => {
      const totalMoney = b.totalCents / 100;
      const avgUnitPrice = b.totalQty > 0 ? roundMoney(totalMoney / b.totalQty) : 0;
      return {
        date: b.date,
        hora: b.hora,
        compraId: b.compraId,
        quantity: b.totalQty,
        unidade: b.unidade,
        valorUnitario: avgUnitPrice,
        valorTotal: totalMoney,
        estabelecimento: b.stores.join(' / ') || 'Supermercado',
        timestamp: b.timestamp,
        skuBreakdown: Array.from(b.skuMap.values()),
        daysSincePrevious: null,
        isAfterSamplingGap: false,
      };
    });
}

interface DatedInterval {
  fromIndex: number;
  toIndex: number;
  fromDate: string;
  toDate: string;
  days: number;
  isSamplingGap: boolean;
}

/**
 * Computes exponential recency weight for an interval ending at `endDate` relative to `referenceLastDate`.
 * Strongly favors the recent 90–180 day moving window while smoothly decaying older observations.
 */
function computeRecencyWeight(referenceLastDate: Date, endDateStr: string): number {
  const ageDays = Math.max(0, getDaysDifference(referenceLastDate, parseISODate(endDateStr)));
  const expDecay = Math.exp(-ageDays / 120);
  const windowBoost = ageDays <= 90 ? 1.35 : ageDays <= 180 ? 1.0 : 0.5;
  return Math.max(0.05, expDecay * windowBoost);
}

/**
 * Analyzes inter-purchase intervals to separate continuous household consumption regimes
 * from unsampled temporal gaps ("períodos sem amostragem": > 540 days OR > 3x habitual cycle).
 */
function analyzeTemporalRegimes(
  consolidatedHistory: ItemPurchaseHistoryRecord[],
  lastDate: Date
): {
  datedIntervals: DatedInterval[];
  validIntervalsList: number[];
  rawIntervalsList: number[];
  activeRegimeHistory: ItemPurchaseHistoryRecord[];
  activeRegimeIntervals: DatedInterval[];
  samplingGapsCount: number;
  basePurchaseCycle: number | null;
  usedWeightedWindow: boolean;
} {
  const datedIntervals: DatedInterval[] = [];
  for (let i = 1; i < consolidatedHistory.length; i++) {
    const prevDate = parseISODate(consolidatedHistory[i - 1].date);
    const currDate = parseISODate(consolidatedHistory[i].date);
    const diff = getDaysDifference(currDate, prevDate);
    if (diff >= 1) {
      datedIntervals.push({
        fromIndex: i - 1,
        toIndex: i,
        fromDate: consolidatedHistory[i - 1].date,
        toDate: consolidatedHistory[i].date,
        days: diff,
        isSamplingGap: diff > 540,
      });
    }
  }

  const rawIntervalsList = datedIntervals.map((d) => d.days);
  const sub540 = datedIntervals.filter((d) => !d.isSamplingGap);

  // Detect sampling gaps > 3x habitual core cycle among intervals <= 540 days
  if (sub540.length >= 3) {
    // Prefer coherent trailing recent intervals (last 2+ intervals within 180d) as core reference
    // when available; otherwise use robust lower-cluster median.
    const recentSub = sub540.filter(
      (d) => getDaysDifference(lastDate, parseISODate(d.toDate)) <= 180
    );
    let coreCycle = calculateMedian(sub540.map((d) => d.days));

    if (recentSub.length >= 2) {
      const recentDays = recentSub.map((d) => d.days);
      const rMin = Math.min(...recentDays);
      const rMax = Math.max(...recentDays);
      if (rMin > 0 && rMax / rMin <= 2.5) {
        coreCycle = calculateMedian(recentDays);
      }
    } else if (sub540.length >= 4) {
      const sortedDays = sub540.map((d) => d.days).sort((a, b) => a - b);
      const lowerCluster = sortedDays.slice(0, Math.ceil(sortedDays.length * 0.65));
      const lowerMed = calculateMedian(lowerCluster);
      if (lowerMed > 0 && sortedDays[sortedDays.length - 1] > Math.max(14, lowerMed * 3)) {
        coreCycle = lowerMed;
      }
    }

    const gapThreshold = Math.max(14, coreCycle * 3);
    const nonGapCountIfApplied = sub540.filter((d) => d.days <= gapThreshold).length;
    if (nonGapCountIfApplied >= 2) {
      for (const iv of sub540) {
        if (iv.days > gapThreshold) {
          iv.isSamplingGap = true;
        }
      }
    }
  }

  // Annotate consolidated history records with gap metadata for UI & chart rendering
  for (let i = 0; i < consolidatedHistory.length; i++) {
    consolidatedHistory[i].daysSincePrevious = null;
    consolidatedHistory[i].isAfterSamplingGap = false;
  }
  for (const iv of datedIntervals) {
    const target = consolidatedHistory[iv.toIndex];
    if (target) {
      target.daysSincePrevious = iv.days;
      target.isAfterSamplingGap = iv.isSamplingGap;
    }
  }

  const samplingGapsCount = datedIntervals.filter((d) => d.isSamplingGap).length;
  const nonGapIntervals = datedIntervals.filter((d) => !d.isSamplingGap);
  const validIntervalsList = nonGapIntervals.map((d) => d.days);

  // Determine active continuous recent regime (walking back from the latest purchase until a sampling gap)
  let regimeStartIdx = consolidatedHistory.length > 0 ? consolidatedHistory.length - 1 : 0;
  while (regimeStartIdx > 0 && !consolidatedHistory[regimeStartIdx].isAfterSamplingGap) {
    regimeStartIdx--;
  }
  const activeRegimeHistory = consolidatedHistory.slice(regimeStartIdx);
  const activeRegimeIntervals = datedIntervals.filter(
    (d) => !d.isSamplingGap && d.fromIndex >= regimeStartIdx
  );

  // Weighted Moving Window cycle over continuous non-gap intervals
  // Prioritize the active recent continuous regime whenever it has >= 2 intervals
  const cycleSource =
    activeRegimeIntervals.length >= 2 ? activeRegimeIntervals : nonGapIntervals;

  let basePurchaseCycle: number | null = null;
  let usedWeightedWindow = false;

  if (cycleSource.length >= 2) {
    const values = cycleSource.map((d) => d.days);
    const weights = cycleSource.map((d) => computeRecencyWeight(lastDate, d.toDate));
    const unweightedMed = calculateMedian(values);
    const weightedMed = calculateWeightedMedian(values, weights);
    basePurchaseCycle = Math.max(1, Math.round(weightedMed));
    usedWeightedWindow =
      Math.round(weightedMed) !== Math.round(unweightedMed) ||
      samplingGapsCount > 0 ||
      cycleSource.some((d) => getDaysDifference(lastDate, parseISODate(d.toDate)) <= 180);
  } else if (cycleSource.length === 1) {
    basePurchaseCycle = Math.max(1, Math.round(cycleSource[0].days));
  }

  return {
    datedIntervals,
    validIntervalsList,
    rawIntervalsList,
    activeRegimeHistory,
    activeRegimeIntervals,
    samplingGapsCount,
    basePurchaseCycle,
    usedWeightedWindow,
  };
}

export function calculateUserGeneralRhythm(compras: Compra[]): number {
  if (!compras || compras.length < 2) return 49;

  const datesSet = new Set<string>();
  for (const c of compras) {
    if (c.data && typeof c.data === 'string') {
      datesSet.add(c.data.trim());
    }
  }

  const sortedDates = Array.from(datesSet).sort(
    (a, b) => new Date(a + 'T12:00:00').getTime() - new Date(b + 'T12:00:00').getTime()
  );

  if (sortedDates.length < 2) return 49;

  const validIntervals: number[] = [];
  for (let i = 1; i < sortedDates.length; i++) {
    const prev = parseISODate(sortedDates[i - 1]);
    const curr = parseISODate(sortedDates[i]);
    const diff = Math.max(1, getDaysDifference(curr, prev));
    if (diff <= 540) {
      validIntervals.push(diff);
    }
  }

  if (validIntervals.length === 0) {
    return 49;
  }

  const med = calculateMedian(validIntervals);
  return Math.max(1, Math.round(med)) || 49;
}

export function formatSuggestedQuantity(
  quantity: number,
  rawUnit: string = 'UN',
  displayName: string
): { sugestaoQuantidade: number; sugestaoUnidade: string; sugestaoTexto: string } {
  const cleanName = displayName.trim();
  const cleanUnit = normalizeMeasureUnit(rawUnit);
  const isKg = cleanUnit === 'KG';

  if (isKg) {
    const normalized = formatNormalizedItemQuantity({
      productName: cleanName,
      quantidade: quantity,
      unidade: 'KG',
      offerIsWeighable: true,
    });
    return {
      sugestaoQuantidade: normalized.commercialQty,
      sugestaoUnidade: 'kg',
      sugestaoTexto: normalized.displayWithProduct,
    };
  }

  const qty = Math.max(1, Math.round(quantity));
  const unitLabel = qty === 1 ? 'unidade' : 'unidades';
  return {
    sugestaoQuantidade: qty,
    sugestaoUnidade: unitLabel,
    sugestaoTexto: `${cleanName}, ${qty} ${unitLabel}`,
  };
}

/**
 * Cláusula de Guarda (Recompra 3.0):
 * Retorna `true` SOMENTE quando o produto foi explicitamente marcado como recorrente
 * pela família (via `isRecurring === true` ou `frequencyClassification === 'recorrente'`
 * ou preferência manual ativa não-inativa).
 */
export function isItemExplicitlyRecurring(preference?: ItemPreference): boolean {
  if (!preference) return false;
  if (preference.isInactive === true) return false;
  if (preference.isRecurring === false) return false;
  if (preference.isRecurring === true) return true;
  if (preference.frequencyClassification === 'recorrente') return true;
  if (preference.frequencyClassification === 'ocasional') return false;
  if (preference.isManualFrequency === true && preference.isSpot === false) return true;
  return false;
}

/**
 * Normaliza texto para comparação de Priors de Categoria (sem acentos, minúsculas).
 */
function normalizePriorText(raw?: string | null): string {
  return String(raw || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

/**
 * Priors de Categoria (Cold Start / Histórico Insuficiente / Janela Passiva > 13m):
 * - Hortifrúti & Pães Frescos: 5–7 dias (6d)
 * - Laticínios & Frios: 10–14 dias (12d)
 * - Carnes & Congelados de Consumo: 14–20 dias (17d)
 * - Despensa Básica & Bebidas: 20–30 dias (25d)
 * - Limpeza & Área de Serviço: 30–45 dias (38d)
 */
export function getCategoryPriorCycleDays(
  subcategoria?: string,
  ondeGuardamos?: string,
  displayName?: string
): number {
  const sub = normalizePriorText(subcategoria);
  const onde = normalizePriorText(ondeGuardamos);
  const name = normalizePriorText(displayName);
  const combined = `${sub} ${name}`;

  // 1. Hortifrúti & Pães Frescos (5-7 dias -> 6d)
  if (
    /\b(hortifruti|fruta|frutas|legume|legumes|verdura|verduras|folha|folhas|salada|alface|rucula|espinafre|tomate|banana|maca|pera|laranja|limao|mamao|melao|melancia|morango|uva|abacate|manga|abacaxi|kiwi|cenoura|batata|cebola|alho|abobrinha|brocolis|couve|pepino|pimentao|cheiro verde|salsa|cebolinha|coentro|tempero fresco|padaria|pao|paes|bisnaguinha|croissant|brioche|baguete|bolo fresco|torta fresca)\b/.test(
      combined
    )
  ) {
    return 6;
  }

  // 2. Laticínios & Frios (10-14 dias -> 12d)
  if (
    /\b(laticinio|laticinios|frios|leite|iogurte|queijo|requeijao|manteiga|margarina|creme de leite|nata|ricota|cottage|coalhada|kefir|presunto|peito de peru|salame|mortadela|blanquet|lombo|copa|ovo|ovos|mussarela|mucarela|parmesao|prato|cheddar|gorgonzola|brie|camembert|provolone|yakult|bebida lactea|leite fermentado|cream cheese)\b/.test(
      combined
    )
  ) {
    return 12;
  }

  // 3. Carnes & Congelados de Consumo (14-20 dias -> 17d)
  if (
    /\b(carne|carnes|acougue|bovin|frango|aves|suin|porco|peixe|peixes|pescado|salmao|tilapia|atum fresco|camarao|frutos do mar|linguica|salsicha|bacon|hamburguer|almondega|nuggets|empanado|congelado|congelados|sorvete|acai|polpa|lasanha|pizza congelada|pao de queijo|file|peito de frango|patinho|alcatra|picanha|contrafile|carne moida)\b/.test(
      combined
    ) ||
    onde.includes('freezer')
  ) {
    return 17;
  }

  // 4. Limpeza & Área de Serviço (30-45 dias -> 38d)
  if (
    /\b(limpeza|lavanderia|area de servico|sabao|detergente|amaciante|desinfetante|agua sanitaria|alvejante|cloro|esponja|multiuso|limpa vidro|lustra moveis|saco de lixo|papel higienico|papel toalha|guardanapo|papel aluminio|filme pvc|higiene|banheiro|shampoo|xampu|condicionador|sabonete|creme dental|pasta de dente|escova dental|desodorante|fio dental|enxaguante|absorvente|fralda|lenco umedecido|inseticida|odorizador|pet|racao|areia higienica|tapete higienico)\b/.test(
      combined
    ) ||
    onde.includes('area de servico') ||
    onde.includes('banheiro')
  ) {
    return 38;
  }

  // Bancada / Fruteira genérica sem match anterior (ex: frutas avulsas)
  if (onde.includes('fruteira') || onde.includes('bancada')) {
    return 6;
  }

  // 5. Despensa Básica & Bebidas (20-30 dias -> 25d)
  if (
    /\b(despensa|mercearia|arroz|feijao|macarrao|massa|azeite|oleo|cafe|acucar|adocante|sal|farinha|aveia|granola|cereal|biscoito|bolacha|torrada|molho|extrato|conserva|atum|sardinha|milho|ervilha|grao de bico|lentilha|bebida|bebidas|agua|refrigerante|suco|cerveja|vinho|espumante|cha|isotonico|energetico|chocolate|doce|doces|snack|salgadinho|castanha|amendoim|geleia|mel|achocolatado|tempero|vinagre|shoyu)\b/.test(
      combined
    ) ||
    onde.includes('despensa') ||
    onde.includes('armario') ||
    onde.includes('bebida')
  ) {
    return 25;
  }

  // Fallback padrão (Despensa Básica)
  return 25;
}

/**
 * Expurga outliers extremos de intervalos dentro da Janela Sazonal (13 meses / 395 dias)
 * usando corte por múltiplo da mediana (> 3x) e cerca superior de Tukey (Q3 + 1.5 * IQR).
 */
function expungeExtremeIntervals13m(rawIntervals: number[]): number[] {
  const bounded = rawIntervals.filter(
    (d) => Number.isFinite(d) && d >= 1 && d <= SEASONAL_WINDOW_DAYS
  );
  if (bounded.length <= 2) return bounded;

  const sorted = [...bounded].sort((a, b) => a - b);
  const initialMedian = calculateMedian(sorted);
  const medianCap = Math.max(21, initialMedian * 3);

  let filtered = sorted.filter((d) => d <= medianCap);
  if (filtered.length === 0) {
    filtered = sorted;
  }

  if (filtered.length >= 4) {
    const q1 = filtered[Math.floor((filtered.length - 1) * 0.25)];
    const q3 = filtered[Math.floor((filtered.length - 1) * 0.75)];
    const iqr = Math.max(0, q3 - q1);
    const tukeyUpper = Math.max(21, q3 + 1.5 * iqr);
    const tukeyFiltered = filtered.filter((d) => d <= tukeyUpper);
    if (tukeyFiltered.length >= 2) {
      filtered = tukeyFiltered;
    }
  }

  return filtered;
}

/**
 * Janela de Debounce de 72 horas para feedbacks do usuário:
 * Múltiplos cliques no mesmo produto dentro de 72h (sem uma compra real no meio)
 * são consolidados em uma única validação de estado mantendo a intenção mais recente.
 * Elimina completamente penalidades por "Respostas contraditórias".
 */
export function consolidateFeedbacksWith72hDebounce(
  events: RepurchaseFeedback[],
  uniquePurchaseDatesAsc: string[]
): RepurchaseFeedback[] {
  if (!events || events.length === 0) return [];

  const sorted = [...events].sort(
    (a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime()
  );

  const debounced: RepurchaseFeedback[] = [];
  for (const ev of sorted) {
    const evMs = new Date(ev.timestamp).getTime();
    const evDateStr = getLocalDateString(new Date(evMs));
    const prev = debounced[debounced.length - 1];

    if (prev) {
      const prevMs = new Date(prev.timestamp).getTime();
      const prevDateStr = getLocalDateString(new Date(prevMs));
      const hadPurchaseBetween = uniquePurchaseDatesAsc.some(
        (pDate) => pDate > prevDateStr && pDate <= evDateStr
      );
      const diffMs = Math.abs(evMs - prevMs);

      if (!hadPurchaseBetween && diffMs <= FEEDBACK_DEBOUNCE_WINDOW_MS) {
        // Mesma janela de 72h sem compra real entre os cliques -> prevalece a intenção mais recente
        debounced[debounced.length - 1] = ev;
        continue;
      }
    }

    debounced.push(ev);
  }

  return debounced;
}

/**
 * Ordenação Dinâmica por Urgência (Anti-Poluição Visual — Recompra 3.0):
 * 1. Itens elegíveis à reposição antes de ocasionais/passivos;
 * 2. Itens ativos (não recém-abastecidos) antes de recém-abastecidos (< 20% do ciclo);
 * 3. urgencyScore decrescente (zona vermelha >= 100 e amarela >= 75 no topo);
 * 4. Desempate por totalPurchases decrescente e nome alfabético.
 */
export function sortPredictionsByReplenishmentUrgency(
  predictions: ItemPrediction[]
): ItemPrediction[] {
  return [...predictions].sort((a, b) => {
    const eligA = a.eligibleForReplenishment ? 1 : 0;
    const eligB = b.eligibleForReplenishment ? 1 : 0;
    if (eligB !== eligA) return eligB - eligA;

    const restockedA = a.isRecentlyRestocked ? 1 : 0;
    const restockedB = b.isRecentlyRestocked ? 1 : 0;
    if (restockedA !== restockedB) return restockedA - restockedB;

    const urgA = a.urgencyScore ?? 0;
    const urgB = b.urgencyScore ?? 0;
    if (urgB !== urgA) return urgB - urgA;

    if ((b.totalPurchases || 0) !== (a.totalPurchases || 0)) {
      return (b.totalPurchases || 0) - (a.totalPurchases || 0);
    }
    return a.displayName.localeCompare(b.displayName, 'pt-BR');
  });
}

/**
 * Resolves frequency classification strictly following the Recompra 3.0 gatekeeper:
 * Items are 'recorrente' ONLY when explicitly marked recurring by the family.
 */
export function resolveFrequencyClassification(
  _distinctPurchaseDatesCount: number,
  preference?: ItemPreference
): { frequencyClassification: FrequencyClassification; frequencySource: 'manual' | 'automatico' } {
  if (isItemExplicitlyRecurring(preference)) {
    return {
      frequencyClassification: 'recorrente',
      frequencySource: preference?.isManualFrequency === false ? 'automatico' : 'manual',
    };
  }

  return {
    frequencyClassification: 'ocasional',
    frequencySource:
      preference?.isManualFrequency || preference?.isSpot === true || preference?.isInactive === true
        ? 'manual'
        : 'automatico',
  };
}

/**
 * Analyzes repurchase intervals for a generic product across consolidated purchases
 * and user events (quero_comprar, ainda_tenho, agora_nao) using the Recompra 3.0
 * 3-Window Temporal Architecture and Strict Recurrence Gatekeeper.
 */
export function analyzeItemRepurchase(
  itemKey: string,
  displayName: string,
  instances: ItemPurchaseInstance[],
  feedbacks: RepurchaseFeedback[] = [],
  referenceDate: Date = new Date(),
  preference?: ItemPreference,
  ranking: number = 1,
  _userGeneralRhythm: number = 49,
  classifiedMeta?: {
    canonicalId?: string;
    productTypeKey?: string;
    productTypeLabel?: string;
    ondeGuardamos?: string;
    subcategoria?: string;
    category?: string;
    confiancaClassificacao?: ClassificationConfidence;
    preferredBrand?: string;
    preferredSize?: string;
    preferredVariant?: string;
    cosmosDescription?: string;
    nome_comercial?: string;
    skuDescritivo?: string | null;
    descricaoFiscalOriginal?: string;
    thumbnail?: string;
    foto_url?: string;
  }
): ItemPrediction {
  const uniqueCompraIds = new Set(instances.map((inst) => inst.compraId).filter(Boolean));
  const totalPurchases = uniqueCompraIds.size > 0 ? uniqueCompraIds.size : instances.length;
  const candidateSub =
    preference?.subcategoria ||
    classifiedMeta?.subcategoria ||
    preference?.category ||
    classifiedMeta?.category;
  const candidateOnde = preference?.ondeGuardamos || classifiedMeta?.ondeGuardamos;
  const needsFallbackHierarchy =
    !candidateSub ||
    candidateSub === 'Não classificado' ||
    !candidateOnde ||
    candidateOnde === 'Não classificado';
  const fallbackHierarchy = needsFallbackHierarchy
    ? mapLegacyCategoryToHierarchy(
        preference?.subcategoria || preference?.category || classifiedMeta?.category,
        displayName
      )
    : null;
  const rawSub =
    candidateSub && candidateSub !== 'Não classificado'
      ? candidateSub
      : fallbackHierarchy?.subcategoria || 'Outros';
  let subcategoria = rawSub === 'Não classificado' ? 'Outros' : rawSub;
  const rawOnde =
    candidateOnde && candidateOnde !== 'Não classificado'
      ? candidateOnde
      : fallbackHierarchy?.ondeGuardamos || 'Outros';
  let ondeGuardamos = normalizeStorageLocationForDisplay(rawOnde);

  const subNorm = normalizeEquivalentProductKey(subcategoria);
  const isLegacyBevSub =
    subNorm === 'bebidas geladas' ||
    subNorm === 'bebida gelada' ||
    subNorm === 'aguas e sucos' ||
    subNorm === 'cervejas e alcoolicos' ||
    subNorm === 'chas e energeticos';
  if (isLegacyBevSub) {
    const bevFixed = migrateBeverageFieldsIfNeeded({
      ondeGuardamos,
      subcategoria,
      produtoGenerico: displayName,
      manualOverride: false,
    });
    if (bevFixed.changed) {
      ondeGuardamos = normalizeStorageLocationForDisplay(bevFixed.ondeGuardamos);
      subcategoria = bevFixed.subcategoria;
    }
  }
  const storageLocationDisplay = ondeGuardamos;
  const category = subcategoria;
  const confiancaClassificacao = classifiedMeta?.confiancaClassificacao;

  // Consolidate multiple SKUs/flavors bought on the same receipt or same day into a SINGLE replenishment point
  const chronologicalHistory = consolidateInstancesByDate(instances, displayName);
  const uniqueDatesAsc = chronologicalHistory.map((h) => h.date);

  const isRecurring = isItemExplicitlyRecurring(preference);
  const { frequencyClassification, frequencySource } = resolveFrequencyClassification(
    uniqueDatesAsc.length,
    preference
  );
  const isSpot = !isRecurring;

  // Zero-purchase early return
  if (totalPurchases === 0 || uniqueDatesAsc.length === 0) {
    return {
      itemKey,
      canonicalId: classifiedMeta?.canonicalId,
      product_type_key: classifiedMeta?.productTypeKey,
      product_type_label: classifiedMeta?.productTypeLabel,
      displayName,
      ondeGuardamos,
      storageLocationDisplay,
      subcategoria,
      category,
      confiancaClassificacao,
      frequencyClassification,
      frequencySource,
      isSpot,
      isRecurring,
      eligibleForReplenishment: false,
      isRecentlyRestocked: false,
      suggestMakeRecurring: false,
      recent90dPurchasesCount: 0,
      temporalWindowUsed: isRecurring ? 'category_prior' : 'occasional_portfolio',
      ranking,
      lastPurchaseDate: '',
      lastPurchaseQuantity: 0,
      lastPurchaseUnit: 'UN',
      lastPurchaseUnitPrice: 0,
      lastEstablishment: '',
      totalPurchases: 0,
      totalUnitsPurchased: 0,
      valorTotalAcumulado: 0,
      habitualQuantity: 1,
      medianIntervalDays: null,
      averageCycleDays: null,
      dailyConsumptionRate: null,
      intervalsList: [],
      validIntervalsList: [],
      daysSinceLastPurchase: 0,
      daysUntilNextPurchase: null,
      predictedNextDate: null,
      predictedDate: null,
      urgencyStatus: 'insufficient_data',
      urgencyScore: 0,
      confidence: 'low',
      confidenceReason: isRecurring ? 'Poucos registros' : 'Item ocasional (memória de portfólio)',
      replacementProbabilityScore: 0,
      feedbackAdjustmentDays: 0,
      eventsCount: feedbacks.length,
      history: [],
      score: null,
      intervaloReferencia: null,
      estimatedCycleDays: null,
      isUsingRitmoGeral: false,
      samplingGapsCount: 0,
      recentContinuousPurchasesCount: 0,
      sugestaoQuantidade: 1,
      sugestaoUnidade: 'unidades',
      sugestaoTexto: `${displayName}, 1 unidade`,
      thumbnail: classifiedMeta?.foto_url || classifiedMeta?.thumbnail,
      foto_url: classifiedMeta?.foto_url || classifiedMeta?.thumbnail,
    };
  }

  // Latest consolidated replenishment point + Trava de Unidade Canônica por Categoria
  const latestRecord = chronologicalHistory[chronologicalHistory.length - 1];
  const lastPurchaseDateStr = latestRecord.date;
  const lastDate = parseISODate(lastPurchaseDateStr);
  const daysSinceLastPurchase = Math.max(0, getDaysDifference(referenceDate, lastDate));

  const rawLatestUnit = normalizeMeasureUnit(latestRecord.unidade);
  const unitGuard = resolveCanonicalUnitForCategory({
    ondeGuardamos,
    subcategoria,
    produtoGenerico: displayName,
    descricaoOriginal: classifiedMeta?.descricaoFiscalOriginal,
    unidade: rawLatestUnit,
  });
  const latestUnit = unitGuard.wasNormalized ? unitGuard.unidade : rawLatestUnit;
  const getRecordQty = (h: ItemPurchaseHistoryRecord): number =>
    unitGuard.wasNormalized
      ? Math.max(1, Math.round(h.quantity || 1))
      : Math.max(0.05, roundQuantity(h.quantity, latestUnit));

  const latestQty = unitGuard.wasNormalized
    ? Math.max(1, Math.round(latestRecord.quantity || 1))
    : roundQuantity(latestRecord.quantity, latestUnit);
  const totalUnitsPurchased = roundQuantity(
    chronologicalHistory.reduce(
      (acc, h) => acc + (unitGuard.wasNormalized ? Math.max(1, Math.round(h.quantity || 1)) : h.quantity),
      0
    ),
    latestUnit
  );
  const exactTotalCents = chronologicalHistory.reduce(
    (acc, h) => acc + Math.round(((h.valorTotal || 0) + Number.EPSILON) * 100),
    0
  );
  const valorTotalAcumulado = exactTotalCents / 100;

  // Annotate consolidated history records with interval & sampling gap metadata (used by UI charts & audit)
  const temporalAnalysis = analyzeTemporalRegimes(chronologicalHistory, lastDate);
  const {
    validIntervalsList,
    rawIntervalsList: intervalsList,
    activeRegimeHistory,
    samplingGapsCount,
  } = temporalAnalysis;

  // Partition consolidated purchases across the 3 Temporal Windows relative to `referenceDate`
  const history90d: ItemPurchaseHistoryRecord[] = [];
  const history13m: ItemPurchaseHistoryRecord[] = [];
  for (const rec of chronologicalHistory) {
    const ageDays = getDaysDifference(referenceDate, parseISODate(rec.date));
    if (ageDays >= -1 && ageDays <= SEASONAL_WINDOW_DAYS) {
      history13m.push(rec);
      if (ageDays <= ACTIVE_WINDOW_DAYS) {
        history90d.push(rec);
      }
    }
  }
  const recent90dPurchasesCount = history90d.length;

  // Compute habitual quantity from active recent history (preferring 90d -> 13m -> full)
  const qtyHistorySource =
    history90d.length >= 2
      ? history90d
      : history13m.length >= 2
      ? history13m
      : activeRegimeHistory;
  let habitualQtyRaw = latestQty;
  if (qtyHistorySource.length >= 2) {
    const qtyValues = qtyHistorySource.map((h) => getRecordQty(h));
    const qtyWeights = qtyHistorySource.map((h) => computeRecencyWeight(lastDate, h.date));
    const weightedQty = calculateWeightedMedian(qtyValues, qtyWeights);
    habitualQtyRaw =
      latestUnit === 'KG'
        ? roundQuantity(weightedQty, 'KG')
        : Math.max(1, Math.round(weightedQty));
  }

  const guardedQty = guardAutoSuggestedQuantity({
    rawQuantity: habitualQtyRaw,
    unidade: latestUnit,
    estimatedUnitPrice: latestRecord.valorUnitario,
    userConfirmed: false,
  });

  const suggested = formatSuggestedQuantity(
    guardedQty.safeQuantity,
    latestUnit,
    displayName
  );

  // =========================================================================
  // 1. CLÁUSULA DE GUARDA — APENAS ITENS RECORRENTES ENTRAM NO MOTOR
  // =========================================================================
  if (!isRecurring) {
    const suggestMakeRecurring = recent90dPurchasesCount >= SUGGEST_RECURRING_MIN_90D_PURCHASES;
    return {
      itemKey,
      canonicalId: classifiedMeta?.canonicalId,
      product_type_key: classifiedMeta?.productTypeKey,
      product_type_label: classifiedMeta?.productTypeLabel,
      displayName,
      ondeGuardamos,
      storageLocationDisplay,
      subcategoria,
      category,
      confiancaClassificacao,
      frequencyClassification: 'ocasional',
      frequencySource,
      isSpot: true,
      isRecurring: false,
      eligibleForReplenishment: false,
      isRecentlyRestocked: false,
      suggestMakeRecurring,
      recent90dPurchasesCount,
      temporalWindowUsed: 'occasional_portfolio',
      ranking,
      lastPurchaseDate: lastPurchaseDateStr,
      lastPurchaseTime: latestRecord.hora,
      lastPurchaseQuantity: latestQty,
      lastPurchaseUnit: latestUnit,
      lastPurchaseUnitPrice: latestRecord.valorUnitario,
      lastEstablishment: latestRecord.estabelecimento,
      totalPurchases,
      totalUnitsPurchased,
      valorTotalAcumulado,
      habitualQuantity: suggested.sugestaoQuantidade,
      medianIntervalDays: null,
      averageCycleDays: null,
      dailyConsumptionRate: null,
      intervalsList,
      validIntervalsList,
      daysSinceLastPurchase,
      daysUntilNextPurchase: null,
      predictedNextDate: null,
      predictedDate: null,
      urgencyStatus: 'insufficient_data',
      urgencyScore: 0,
      confidence: 'low',
      confidenceReason: suggestMakeRecurring
        ? 'Comprado 3+ vezes nos últimos 90 dias — deseja tornar recorrente?'
        : 'Item ocasional (memória de portfólio)',
      replacementProbabilityScore: 0,
      feedbackAdjustmentDays: 0,
      eventsCount: feedbacks.length,
      lastFeedback: feedbacks.length > 0 ? feedbacks[feedbacks.length - 1] : undefined,
      history: chronologicalHistory,
      score: null,
      intervaloReferencia: null,
      estimatedCycleDays: null,
      isUsingRitmoGeral: false,
      samplingGapsCount,
      recentContinuousPurchasesCount: recent90dPurchasesCount,
      sugestaoQuantidade: suggested.sugestaoQuantidade,
      sugestaoUnidade: suggested.sugestaoUnidade,
      sugestaoTexto: suggested.sugestaoTexto,
      preferredBrand: classifiedMeta?.preferredBrand,
      preferredSize: classifiedMeta?.preferredSize,
      preferredVariant: classifiedMeta?.preferredVariant,
      cosmosDescription: classifiedMeta?.cosmosDescription,
      nome_comercial: classifiedMeta?.nome_comercial,
      skuDescritivo: classifiedMeta?.skuDescritivo,
      descricaoFiscalOriginal: classifiedMeta?.descricaoFiscalOriginal,
      thumbnail: classifiedMeta?.foto_url || classifiedMeta?.thumbnail,
      foto_url: classifiedMeta?.foto_url || classifiedMeta?.thumbnail,
    };
  }

  // =========================================================================
  // 2. ARQUITETURA DE 3 JANELAS TEMPORAIS EM MEMÓRIA (PARA ITENS RECORRENTES)
  // =========================================================================
  const calibratedCycleDays =
    typeof preference?.customCycleDays === 'number' &&
    Number.isFinite(preference.customCycleDays) &&
    preference.customCycleDays >= 1
      ? Math.min(SEASONAL_WINDOW_DAYS, Math.max(1, Math.round(preference.customCycleDays)))
      : null;

  const categoryPriorCycleDays = getCategoryPriorCycleDays(
    subcategoria,
    ondeGuardamos,
    displayName
  );

  let baseEstimatedCycleDays: number = categoryPriorCycleDays;
  let medianIntervalDays: number | null = null;
  let averageCycleDays: number | null = null;
  let dailyConsumptionRate: number | null = null;
  let confidence: ConfidenceLevel = 'low';
  let confidenceReason: string | undefined;
  let temporalWindowUsed: RepurchaseTemporalWindow = 'category_prior';
  let cycleCalculationMode: ItemPrediction['cycleCalculationMode'] = 'category_prior';
  let isPassiveWindowOnly = false;
  let windowValidIntervals: number[] = [];

  if (history90d.length >= 2) {
    // JANELA 1 — Janela Ativa (90 Dias — Cadência Recente & Burn-Rate)
    const first90dDate = parseISODate(history90d[0].date);
    const last90dDate = parseISODate(history90d[history90d.length - 1].date);
    const spanDays90d = Math.max(1, getDaysDifference(last90dDate, first90dDate));

    // Quantidade efetivamente consumida entre a primeira e a última compra na janela de 90d
    // (excluindo o estoque recém-reposto na última compra, cuja duração será estimada pelo burn-rate)
    const consumedQty90d = history90d
      .slice(0, -1)
      .reduce((acc, h) => acc + getRecordQty(h), 0);
    const dailyRate90d = Math.max(0.0001, consumedQty90d / spanDays90d);

    const last90dQty = getRecordQty(history90d[history90d.length - 1]);
    baseEstimatedCycleDays = Math.max(1, Math.min(180, Math.round(last90dQty / dailyRate90d)));
    dailyConsumptionRate = Math.round(dailyRate90d * 1000) / 1000;

    // Intervalos consecutivos dentro da janela de 90 dias para métrica de consistência e auditoria
    const intervals90d: number[] = [];
    for (let i = 1; i < history90d.length; i++) {
      const diff = Math.max(
        1,
        getDaysDifference(parseISODate(history90d[i].date), parseISODate(history90d[i - 1].date))
      );
      intervals90d.push(diff);
    }
    windowValidIntervals = intervals90d;
    medianIntervalDays =
      intervals90d.length > 0 ? Math.max(1, Math.round(calculateMedian(intervals90d))) : baseEstimatedCycleDays;
    averageCycleDays =
      intervals90d.length > 0
        ? Math.round((intervals90d.reduce((a, b) => a + b, 0) / intervals90d.length) * 10) / 10
        : baseEstimatedCycleDays;

    if (history90d.length >= 3) {
      const mean90d = intervals90d.reduce((a, b) => a + b, 0) / intervals90d.length;
      const variance90d =
        intervals90d.reduce((acc, v) => acc + Math.pow(v - mean90d, 2), 0) / intervals90d.length;
      const cv90d = mean90d > 0 ? Math.sqrt(variance90d) / mean90d : 0;
      const minInt90d = Math.min(...intervals90d);
      const maxInt90d = Math.max(...intervals90d);
      const isConsistent90d = cv90d <= 0.55 && (minInt90d <= 0 || maxInt90d / minInt90d <= 3.0);

      if (isConsistent90d) {
        confidence = 'high';
        confidenceReason = undefined;
      } else {
        confidence = 'medium';
        confidenceReason = 'Consumo variável nos últimos 90 dias';
      }
    } else {
      // 2 compras nos últimos 90 dias -> run-rate ativo de confiança média
      confidence = 'medium';
      confidenceReason = undefined;
    }

    temporalWindowUsed = 'window_90d_burn_rate';
    cycleCalculationMode = 'burn_rate_90d';
  } else if (history13m.length >= 2) {
    // JANELA 2 — Janela Sazonal / 13 Meses (395 dias — Itens de Baixa Frequência)
    const rawIntervals13m: number[] = [];
    for (let i = 1; i < history13m.length; i++) {
      const diff = Math.max(
        1,
        getDaysDifference(parseISODate(history13m[i].date), parseISODate(history13m[i - 1].date))
      );
      rawIntervals13m.push(diff);
    }
    const cleanIntervals13m = expungeExtremeIntervals13m(rawIntervals13m);
    windowValidIntervals = cleanIntervals13m;

    baseEstimatedCycleDays = Math.max(
      1,
      Math.min(SEASONAL_WINDOW_DAYS, Math.round(calculateMedian(cleanIntervals13m)))
    );
    medianIntervalDays = baseEstimatedCycleDays;
    averageCycleDays =
      cleanIntervals13m.length > 0
        ? Math.round(
            (cleanIntervals13m.reduce((a, b) => a + b, 0) / cleanIntervals13m.length) * 10
          ) / 10
        : baseEstimatedCycleDays;
    dailyConsumptionRate = Math.round((latestQty / baseEstimatedCycleDays) * 1000) / 1000;
    confidence = 'medium';
    confidenceReason = undefined;
    temporalWindowUsed = 'window_13m_median';
    cycleCalculationMode = 'seasonal_13m';
  } else if (history13m.length === 1) {
    // Recorrente com apenas 1 compra nos últimos 13 meses -> ancora em ciclo calibrado ou Prior de Categoria
    baseEstimatedCycleDays = calibratedCycleDays ?? categoryPriorCycleDays;
    medianIntervalDays = null;
    averageCycleDays = baseEstimatedCycleDays;
    dailyConsumptionRate = Math.round((latestQty / baseEstimatedCycleDays) * 1000) / 1000;
    confidence = 'low';
    confidenceReason = calibratedCycleDays
      ? 'Ciclo calibrado pela casa'
      : 'Estimativa inicial por categoria';
    temporalWindowUsed = 'category_prior';
    cycleCalculationMode = calibratedCycleDays ? 'calibrated' : 'category_prior';
  } else {
    // JANELA 3 — Janela Passiva (> 13 Meses — Memória Histórica de Portfólio)
    // Nunca calcula intervalos absurdos (300–1200 dias) nem dispara alertas automáticos.
    baseEstimatedCycleDays = calibratedCycleDays ?? categoryPriorCycleDays;
    medianIntervalDays = null;
    averageCycleDays = null;
    dailyConsumptionRate = Math.round((latestQty / baseEstimatedCycleDays) * 1000) / 1000;
    confidence = 'low';
    confidenceReason = 'Sem compras nos últimos 13 meses (memória histórica)';
    temporalWindowUsed = 'window_passive_prior';
    cycleCalculationMode = 'category_prior';
    isPassiveWindowOnly = true;
  }

  // =========================================================================
  // 3. TRATAMENTO INTELIGENTE DE FEEDBACKS (DEBOUNCE 72h, ZERO CONTRADIÇÃO)
  // =========================================================================
  const sortedEvents = [...feedbacks].sort(
    (a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime()
  );
  const debouncedEvents = consolidateFeedbacksWith72hDebounce(sortedEvents, uniqueDatesAsc);

  const lastPurchaseTimeMs = new Date(
    latestRecord.timestamp || `${lastPurchaseDateStr}T00:00:00`
  ).getTime();
  const postPurchaseEvents = debouncedEvents.filter((ev) => {
    const evMs = new Date(ev.timestamp).getTime();
    const evDateStr = getLocalDateString(new Date(evMs));
    return (
      evDateStr > lastPurchaseDateStr ||
      (evDateStr === lastPurchaseDateStr && evMs >= lastPurchaseTimeMs)
    );
  });

  const latestPostEvent =
    postPurchaseEvents.length > 0 ? postPurchaseEvents[postPurchaseEvents.length - 1] : null;
  const latestPostAction = latestPostEvent ? normalizeActionType(latestPostEvent) : null;

  // Ciclo estimado histórico permanece limpo e imutável frente a adiamentos pontuais ou cliques precoces
  const estimatedCycleDays = baseEstimatedCycleDays;
  let feedbackAdjustmentDays = 0;
  let eligibleForReplenishment = !isPassiveWindowOnly;
  let isRecentlyRestocked = false;
  let urgencyScore = 0;
  let score: number | null = null;
  let urgencyStatus: UrgencyStatus = 'insufficient_data';
  let daysUntilNextPurchase: number | null = null;
  let predictedNextDate: string | null = null;

  if (latestPostAction === 'agora_nao' || latestPostAction === 'nao_tenho_interesse') {
    // "Agora Não / Inativar": silencia imediatamente das sugestões de reposição ativa
    eligibleForReplenishment = false;
    urgencyScore = 0;
    score = null;
    urgencyStatus = 'not_needed';
    daysUntilNextPurchase = null;
    predictedNextDate = null;
    isRecentlyRestocked = false;
  } else if (isPassiveWindowOnly && latestPostAction !== 'quero_comprar') {
    // Janela passiva (> 13 meses) sem desejo explícito de compra -> sem alerta ativo
    eligibleForReplenishment = false;
    urgencyScore = 0;
    score = null;
    urgencyStatus = 'insufficient_data';
    daysUntilNextPurchase = null;
    predictedNextDate = null;
    isRecentlyRestocked = false;
  } else {
    eligibleForReplenishment = true;
    const rawElapsedRatio = daysSinceLastPurchase / estimatedCycleDays;
    const rawUrgencyScore = Math.max(0, Math.min(150, Math.round(rawElapsedRatio * 100)));
    const rawDaysUntilNext = Math.round(estimatedCycleDays - daysSinceLastPurchase);
    const rawPredictedDateObj = addDays(lastDate, estimatedCycleDays);

    if (latestPostAction === 'quero_comprar' && latestPostEvent) {
      // "Quero Comprar": soberania imediata na lista ativa
      const evDate = parseISODate(getLocalDateString(new Date(latestPostEvent.timestamp)));
      const evElapsed = Math.max(0, getDaysDifference(evDate, lastDate));
      const evRatio = evElapsed / estimatedCycleDays;

      // Acionado na janela normal (>= 65% e <= 135%): confirma precisão do ciclo
      if (evRatio >= 0.65 && evRatio <= 1.35 && confidence === 'low' && history13m.length >= 2) {
        confidence = 'medium';
      }
      // Se acionado muito antes (< 65% — consumo atípico): adiciona à lista, mas NÃO encurta o ciclo histórico!

      urgencyScore = Math.max(100, rawUrgencyScore);
      urgencyStatus = 'buy_now';
      isRecentlyRestocked = false;
      daysUntilNextPurchase = rawDaysUntilNext;
      predictedNextDate = formatDateBR(rawPredictedDateObj);
      score = Math.round((urgencyScore / 100) * 100) / 100;
    } else if (latestPostAction === 'ainda_tenho' && latestPostEvent) {
      // "Ainda Tenho": sem adivinhar estoque físico e sem adulterar o ciclo histórico de notas
      const evDate = parseISODate(getLocalDateString(new Date(latestPostEvent.timestamp)));
      const evElapsed = Math.max(0, getDaysDifference(evDate, lastDate));
      const evUrgencyPct = Math.round((evElapsed / estimatedCycleDays) * 100);
      const isNearEndOrOverdue =
        evUrgencyPct >= 75 || rawUrgencyScore >= 75 || rawDaysUntilNext <= 0;

      if (isNearEndOrOverdue) {
        // Próximo do fim do ciclo ou vencido: posterga temporariamente para (data do clique + 30% do ciclo)
        // Quando clicado hoje (evDate == referenceDate), equivale exatamente a now + round(estimatedCycleDays * 0.3)
        const postponeDays = Math.max(1, Math.round(estimatedCycleDays * 0.3));
        const postponedDateObj = addDays(evDate, postponeDays);
        const daysUntilPostponed = getDaysDifference(postponedDateObj, referenceDate);

        predictedNextDate = formatDateBR(postponedDateObj);
        daysUntilNextPurchase = daysUntilPostponed;
        feedbackAdjustmentDays = postponeDays;
        cycleCalculationMode = 'feedback_adjusted';

        if (daysUntilPostponed > 0) {
          urgencyScore = Math.max(
            0,
            Math.min(
              65,
              Math.round(((estimatedCycleDays - daysUntilPostponed) / estimatedCycleDays) * 100)
            )
          );
          urgencyStatus = 'not_needed';
        } else {
          const overdueDays = Math.abs(daysUntilPostponed);
          urgencyScore = Math.max(
            100,
            Math.min(150, 100 + Math.round((overdueDays / estimatedCycleDays) * 100))
          );
          urgencyStatus = 'buy_now';
        }
        score = Math.round((urgencyScore / 100) * 100) / 100;
        isRecentlyRestocked = rawElapsedRatio < RECENTLY_RESTOCKED_CYCLE_RATIO;
      } else {
        // Produto no início do ciclo (abastecido): apenas confirma o estado e mantém predictedNextDate inalterado
        predictedNextDate = formatDateBR(rawPredictedDateObj);
        daysUntilNextPurchase = rawDaysUntilNext;
        feedbackAdjustmentDays = 0;
        isRecentlyRestocked = rawElapsedRatio < RECENTLY_RESTOCKED_CYCLE_RATIO;
        urgencyScore = isRecentlyRestocked
          ? Math.min(5, Math.round(rawElapsedRatio * 25))
          : rawUrgencyScore;
        urgencyStatus =
          urgencyScore >= 100 ? 'buy_now' : urgencyScore >= 75 ? 'buy_soon' : 'not_needed';
        score = Math.round(rawElapsedRatio * 100) / 100;
      }
    } else {
      // Sem evento pós-compra: cálculo puro pela fórmula dinâmica de urgência
      predictedNextDate = formatDateBR(rawPredictedDateObj);
      daysUntilNextPurchase = rawDaysUntilNext;
      isRecentlyRestocked = rawElapsedRatio < RECENTLY_RESTOCKED_CYCLE_RATIO;
      urgencyScore = isRecentlyRestocked
        ? Math.min(5, Math.round(rawElapsedRatio * 25))
        : rawUrgencyScore;
      urgencyStatus =
        urgencyScore >= 100 ? 'buy_now' : urgencyScore >= 75 ? 'buy_soon' : 'not_needed';
      score = Math.round(rawElapsedRatio * 100) / 100;
    }
  }

  // Ranking score monotonicamente alinhado ao urgencyScore (vermelho >= 100, amarelo >= 75, piso para recém-abastecidos)
  const replacementProbabilityScore = eligibleForReplenishment
    ? Math.round((urgencyScore + Math.min(totalPurchases, 15) * 0.01) * 100) / 100
    : 0;

  return {
    itemKey,
    canonicalId: classifiedMeta?.canonicalId,
    product_type_key: classifiedMeta?.productTypeKey,
    product_type_label: classifiedMeta?.productTypeLabel,
    displayName,
    ondeGuardamos,
    storageLocationDisplay,
    subcategoria,
    category,
    confiancaClassificacao,
    frequencyClassification: 'recorrente',
    frequencySource,
    isSpot: false,
    isRecurring: true,
    eligibleForReplenishment,
    isRecentlyRestocked,
    suggestMakeRecurring: false,
    recent90dPurchasesCount,
    temporalWindowUsed,
    ranking,
    lastPurchaseDate: lastPurchaseDateStr,
    lastPurchaseTime: latestRecord.hora,
    lastPurchaseQuantity: latestQty,
    lastPurchaseUnit: latestUnit,
    lastPurchaseUnitPrice: latestRecord.valorUnitario,
    lastEstablishment: latestRecord.estabelecimento,
    totalPurchases,
    totalUnitsPurchased,
    valorTotalAcumulado,
    habitualQuantity: suggested.sugestaoQuantidade,
    medianIntervalDays,
    averageCycleDays,
    dailyConsumptionRate,
    intervalsList,
    validIntervalsList: windowValidIntervals.length > 0 ? windowValidIntervals : validIntervalsList,
    daysSinceLastPurchase,
    daysUntilNextPurchase,
    predictedNextDate,
    predictedDate: predictedNextDate,
    urgencyStatus,
    urgencyScore,
    confidence,
    confidenceReason,
    replacementProbabilityScore,
    feedbackAdjustmentDays,
    eventsCount: sortedEvents.length,
    lastFeedback: sortedEvents[sortedEvents.length - 1],
    history: chronologicalHistory,
    score,
    intervaloReferencia: estimatedCycleDays,
    estimatedCycleDays,
    isUsingRitmoGeral: false,
    samplingGapsCount,
    recentContinuousPurchasesCount:
      history90d.length > 0 ? history90d.length : history13m.length,
    cycleCalculationMode,
    sugestaoQuantidade: suggested.sugestaoQuantidade,
    sugestaoUnidade: suggested.sugestaoUnidade,
    sugestaoTexto: suggested.sugestaoTexto,
    preferredBrand: classifiedMeta?.preferredBrand,
    preferredSize: classifiedMeta?.preferredSize,
    preferredVariant: classifiedMeta?.preferredVariant,
    cosmosDescription: classifiedMeta?.cosmosDescription,
    nome_comercial: classifiedMeta?.nome_comercial,
    skuDescritivo: classifiedMeta?.skuDescritivo,
    descricaoFiscalOriginal: classifiedMeta?.descricaoFiscalOriginal,
    thumbnail: classifiedMeta?.foto_url || classifiedMeta?.thumbnail,
    foto_url: classifiedMeta?.foto_url || classifiedMeta?.thumbnail,
  };
}

function stripAccentsKey(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function mergePreferencesForCanonicalKeys(
  canonicalKey: string,
  aliasKeys: string[],
  preferences: Record<string, ItemPreference>,
  asciiPrefLookup?: Map<string, ItemPreference>
): ItemPreference | undefined {
  const candidates: ItemPreference[] = [];
  const seenKeys = new Set<string>();
  const seenPrefs = new Set<ItemPreference>();
  for (const k of [canonicalKey, ...aliasKeys]) {
    if (!k || seenKeys.has(k)) continue;
    seenKeys.add(k);
    const direct = preferences[k];
    if (direct && !seenPrefs.has(direct)) {
      seenPrefs.add(direct);
      candidates.push(direct);
    }
    if (asciiPrefLookup) {
      const asciiMatch = asciiPrefLookup.get(stripAccentsKey(k));
      if (asciiMatch && !seenPrefs.has(asciiMatch)) {
        seenPrefs.add(asciiMatch);
        candidates.push(asciiMatch);
      }
    }
  }
  if (candidates.length === 0) return undefined;
  if (candidates.length === 1) {
    return {
      ...candidates[0],
      itemKey: canonicalKey,
      isRecurring: isItemExplicitlyRecurring(candidates[0]),
    };
  }

  // Prioritize explicit canonical key, manual frequency overrides, calibrated customCycleDays, and newest updatedAt
  const primary =
    preferences[canonicalKey] ||
    (asciiPrefLookup ? asciiPrefLookup.get(stripAccentsKey(canonicalKey)) : undefined);
  const sortedNewest = [...candidates].sort((a, b) =>
    (b.updatedAt || '').localeCompare(a.updatedAt || '')
  );
  const manualFreqCandidate =
    (primary?.isManualFrequency ? primary : undefined) ||
    sortedNewest.find((p) => p.isManualFrequency);
  const cycleCandidate =
    (primary?.customCycleDays && primary.customCycleDays >= 1 ? primary : undefined) ||
    sortedNewest.find((p) => p.customCycleDays && p.customCycleDays >= 1);
  const hierarchyCandidate =
    (primary?.ondeGuardamos || primary?.subcategoria ? primary : undefined) ||
    sortedNewest.find((p) => p.ondeGuardamos || p.subcategoria);

  const chosenFreqSource = manualFreqCandidate || primary || sortedNewest[0];
  const recurringResolved = isItemExplicitlyRecurring(chosenFreqSource);
  return {
    itemKey: canonicalKey,
    isSpot: !recurringResolved,
    isRecurring: recurringResolved,
    isInactive: chosenFreqSource.isInactive === true,
    frequencyClassification: chosenFreqSource.frequencyClassification,
    isManualFrequency: Boolean(manualFreqCandidate),
    ondeGuardamos: hierarchyCandidate?.ondeGuardamos,
    subcategoria: hierarchyCandidate?.subcategoria,
    category: hierarchyCandidate?.category || hierarchyCandidate?.subcategoria,
    customCycleDays: cycleCandidate?.customCycleDays,
    updatedAt: sortedNewest[0].updatedAt,
  };
}

/**
 * Blindagem do Motor de Previsão:
 * Garante que itens originados de sugestões/descobertas com status `nunca_comprado`
 * (ou sem histórico NFC-e confirmado / 0 ocorrências) NUNCA entrem nos cálculos estatísticos
 * de ciclo de reposição ou urgência na tela "Dia a Dia" até serem confirmados em uma compra real.
 */
export function isEligibleForRepurchasePrediction(record?: {
  status_compra?: string;
  historico_nfce_confirmado?: boolean;
  total_compras_ocorrencias?: number;
  origem_cadastro?: string;
  descricaoOriginal?: string;
  descricaoNormalizada?: string;
  produtoGenerico?: string;
  ncm?: string;
  valorUnitario?: number;
  ignorar_reposicao?: boolean;
} | null): boolean {
  if (!record) return true;
  if (record.status_compra === 'nunca_comprado' || record.status_compra === 'descartado_nao_consumivel') {
    return false;
  }
  if (record.historico_nfce_confirmado === false) return false;
  if (typeof record.total_compras_ocorrencias === 'number' && record.total_compras_ocorrencias <= 0) {
    return false;
  }
  if (record.origem_cadastro === 'sugestao_descoberta' && record.historico_nfce_confirmado !== true) {
    return false;
  }
  if (
    isItemBlockedFromRepurchaseOrRadar({
      descricaoOriginal: record.descricaoOriginal,
      descricaoNormalizada: record.descricaoNormalizada,
      produtoGenerico: record.produtoGenerico,
      ncm: record.ncm,
      valorUnitario: record.valorUnitario,
      ignorar_reposicao: record.ignorar_reposicao,
      status_compra: record.status_compra,
    })
  ) {
    return false;
  }
  return true;
}

interface ResolvedGroupingCacheEntry {
  eligible: boolean;
  groupKey: string;
  legacyItemKey: string;
  productTypeKey: string;
  productTypeLabel: string;
  rawAliasKey: string;
  displayName: string;
  canonicalId: string;
  isCanonicalFamily: boolean;
  itemOnde: string;
  itemSub: string;
  isUnclassified: boolean;
}

const GROUPING_RESOLUTION_CACHE = new Map<string, ResolvedGroupingCacheEntry>();
const MAX_GROUPING_CACHE_SIZE = 4096;

/**
 * Extracts all items across all NFC-e compras and generates repurchase predictions
 * consolidated at the 5th-layer `product_type_key` (Tipo / Corte / Formato Funcional) level.
 */
export function generateAllItemPredictions(
  compras: Compra[],
  feedbacks: RepurchaseFeedback[] = [],
  referenceDate: Date = new Date(),
  preferences: Record<string, ItemPreference> = {}
): ItemPrediction[] {
  interface GroupedItemAcc {
    groupKey: string;
    legacyItemKey: string;
    productTypeKey: string;
    productTypeLabel: string;
    canonicalId: string;
    isCanonicalFamily: boolean;
    aliasKeys: Set<string>;
    displayName: string;
    instances: ItemPurchaseInstance[];
    compraIds: Set<string>;
    ondeGuardamosCounts: Map<string, number>;
    subcategoriaCounts: Map<string, number>;
    confidenceCounts: Map<ClassificationConfidence, number>;
    comboCounts: Map<string, { marca?: string; tamanho?: string; variante?: string; count: number }>;
    bestPhotoUrl?: string;
    bestPhotoDate?: string;
    bestCosmosDescription?: string;
    bestNomeComercial?: string;
    bestSkuDescritivo?: string;
    bestFiscalOriginal?: string;
    bestCommercialDate?: string;
  }

  const itemsMap = new Map<string, GroupedItemAcc>();

  for (const c of compras) {
    if (c.origem === 'sugestao_descoberta') continue;
    for (const item of c.itens) {
      const itemIgnoreFlag = (item as { ignorar_reposicao?: boolean }).ignorar_reposicao ? '1' : '0';
      const cacheKey = `${item.status_compra || ''}|${item.historico_nfce_confirmado ?? ''}|${item.total_compras_ocorrencias ?? ''}|${item.origem_cadastro || ''}|${itemIgnoreFlag}|${item.valorUnitario <= 0 ? '0' : '1'}|${item.ncm || ''}|${item.produtoGenerico || ''}|${item.product_type_key || ''}|${item.product_type_label || ''}|${item.ondeGuardamos || ''}|${item.subcategoria || ''}|${item.categoria || ''}|${item.confiancaClassificacao || ''}|${item.descricaoNormalizada || ''}|${item.descricaoOriginal || ''}`;

      let resolved = GROUPING_RESOLUTION_CACHE.get(cacheKey);
      if (!resolved) {
        const eligible = isEligibleForRepurchasePrediction(item);
        if (!eligible) {
          resolved = {
            eligible: false,
            groupKey: '',
            legacyItemKey: '',
            productTypeKey: '',
            productTypeLabel: '',
            rawAliasKey: '',
            displayName: '',
            canonicalId: '',
            isCanonicalFamily: false,
            itemOnde: 'Outros',
            itemSub: 'Outros',
            isUnclassified: true,
          };
        } else {
          // Desambiguação automática de laticínios (ex.: Iogurte Atilatte 170g nunca pode ficar como "Creme de ricota")
          const dairyGuard = disambiguateDairyGenericName({
            descricaoOriginal: item.descricaoOriginal,
            produtoGenerico: item.produtoGenerico,
            subcategoria: item.subcategoria,
          });
          const rawGeneric = (dairyGuard.corrected ? dairyGuard.produtoGenerico : item.produtoGenerico)?.trim();
          const isUnclassified =
            !rawGeneric ||
            rawGeneric === 'Não classificado' ||
            item.confiancaClassificacao === 'nao_classificado';

          const rawItemOnde = (item.ondeGuardamos || '').trim();
          const rawItemSub = (item.subcategoria || (item.ondeGuardamos ? item.categoria : '') || '').trim();
          const unifiedRawSub = normalizeUnifiedSubcategoryName(rawItemSub);

          const isManualItem = item.fonteClassificacao === 'correcao_humana';
          const deterministicTax = resolveProductTaxonomy(
            {
              descricaoOriginal: item.descricaoOriginal,
              descricaoNormalizada: item.descricaoNormalizada,
              produtoGenerico: isUnclassified ? null : rawGeneric,
              productTypeKey: item.product_type_key,
              productTypeLabel: item.product_type_label,
              ondeGuardamos: rawItemOnde,
              categoria: item.categoria,
              subcategoria: unifiedRawSub?.subcategoria || rawItemSub,
              unidade: item.unidade,
              ean: item.ean,
              manualOverride: isManualItem,
            },
            item.cosmosDescription || item.gpc || item.ncm
              ? {
                  cosmosDescription: item.cosmosDescription,
                  gpc: item.gpc,
                  ncm: item.ncm,
                }
              : null
          );

          let itemOnde: string;
          let itemSub: string;
          if (!isUnclassified && deterministicTax.is_canonical_master && !isManualItem) {
            itemOnde = deterministicTax.onde_guardamos_efetivo;
            itemSub = deterministicTax.subcategoria_efetiva;
          } else if (
            !isUnclassified &&
            rawItemOnde &&
            rawItemOnde !== 'Não classificado' &&
            rawItemSub &&
            rawItemSub !== 'Não classificado'
          ) {
            itemOnde = normalizeStorageLocationForDisplay(rawItemOnde);
            itemSub = unifiedRawSub?.subcategoria || rawItemSub;
          } else {
            const fallback = isUnclassified
              ? { ondeGuardamos: 'Outros', subcategoria: 'Outros' }
              : mapLegacyCategoryToHierarchy(
                  item.subcategoria || item.categoria,
                  rawGeneric || item.descricaoOriginal
                );
            itemOnde = normalizeStorageLocationForDisplay(
              rawItemOnde && rawItemOnde !== 'Não classificado' ? rawItemOnde : fallback.ondeGuardamos
            );
            itemSub =
              unifiedRawSub?.subcategoria ||
              (rawItemSub && rawItemSub !== 'Não classificado' ? rawItemSub : fallback.subcategoria);
          }

          const itemSubNorm = normalizeEquivalentProductKey(itemSub);
          const isLegacyItemBev =
            itemSubNorm === 'bebidas geladas' ||
            itemSubNorm === 'bebida gelada' ||
            itemSubNorm === 'aguas e sucos' ||
            itemSubNorm === 'cervejas e alcoolicos' ||
            itemSubNorm === 'chas e energeticos';
          if (isLegacyItemBev || !rawItemOnde) {
            const bevFixed = migrateBeverageFieldsIfNeeded({
              ondeGuardamos: itemOnde,
              subcategoria: itemSub,
              categoria: item.categoria,
              produtoGenerico: rawGeneric || item.descricaoOriginal,
              descricaoOriginal: item.descricaoOriginal,
              manualOverride: isManualItem,
            });
            if (bevFixed.changed) {
              itemOnde = normalizeStorageLocationForDisplay(bevFixed.ondeGuardamos);
              itemSub = bevFixed.subcategoria;
            }
          }

          const canonical = isUnclassified
            ? {
                canonicalId: `nao_classificado::${normalizeItemName(item.descricaoNormalizada || item.descricaoOriginal)}`,
                produtoGenerico: 'Não classificado',
                ondeGuardamos: itemOnde,
                subcategoria: itemSub,
                isCanonicalFamily: false,
                wasUnified: false,
              }
            : resolveCanonicalProductFamily({
                produtoGenerico:
                  !isManualItem && deterministicTax.is_canonical_master
                    ? deterministicTax.produto_generico
                    : rawGeneric,
                ondeGuardamos: itemOnde,
                subcategoria: itemSub,
                categoria: item.categoria,
                descricaoOriginal: item.descricaoOriginal,
                manualOverride: isManualItem,
              });

          if (!isUnclassified) {
            itemOnde = canonical.ondeGuardamos;
            itemSub = normalizeUnifiedSubcategoryName(canonical.subcategoria)?.subcategoria || canonical.subcategoria;
          }

          const legacyItemKey = !isUnclassified
            ? normalizeItemName(canonical.produtoGenerico)
            : normalizeItemName(item.descricaoNormalizada || item.descricaoOriginal);

          let effectiveTax = deterministicTax;
          if (
            !isUnclassified &&
            canonical.isCanonicalFamily &&
            (!effectiveTax.is_canonical_master ||
              effectiveTax.product_type_key.startsWith('nao_classificado__'))
          ) {
            effectiveTax = resolveProductTaxonomy({
              descricaoOriginal: item.descricaoOriginal,
              descricaoNormalizada: item.descricaoNormalizada,
              produtoGenerico: canonical.produtoGenerico,
              productTypeKey: item.product_type_key,
              productTypeLabel: item.product_type_label,
              ondeGuardamos: itemOnde,
              subcategoria: itemSub,
              unidade: item.unidade,
              ean: item.ean,
              manualOverride: isManualItem,
            });
          }

          const productTypeKey = effectiveTax.product_type_key;
          const productTypeLabel = effectiveTax.product_type_label;
          const hasValidProductType = Boolean(
            !isUnclassified &&
              productTypeKey &&
              !productTypeKey.startsWith('nao_classificado__')
          );

          // Group strictly at the 5th-layer `product_type_key` level when classified!
          const groupKey = hasValidProductType ? productTypeKey : legacyItemKey;

          // Display the 5th-layer `product_type_label` whenever a specific cut/format/type applies,
          // preserving bare generic display names when description carries no extra format qualifiers.
          const isBareGenericOnly =
            Boolean(rawGeneric) &&
            normalizeItemName(item.descricaoOriginal || '') === normalizeItemName(rawGeneric || '') &&
            !item.product_type_key;

          const displayName = !isUnclassified
            ? hasValidProductType &&
              productTypeLabel &&
              productTypeLabel !== 'Não classificado' &&
              !isBareGenericOnly
              ? productTypeLabel
              : canonical.produtoGenerico
            : resolveHarmonizedProductName({
                cosmosDescription: item.cosmosDescription,
                nome_comercial: item.nome_comercial,
                skuDescritivo: item.skuDescritivo,
                marca: item.marca,
                tamanho: item.tamanho,
                variante: item.variante,
                descricaoOriginal: item.descricaoOriginal,
              });

          resolved = {
            eligible: true,
            groupKey,
            legacyItemKey,
            productTypeKey,
            productTypeLabel,
            rawAliasKey: rawGeneric ? normalizeItemName(rawGeneric) : '',
            displayName,
            canonicalId: canonical.canonicalId,
            isCanonicalFamily: canonical.isCanonicalFamily,
            itemOnde,
            itemSub,
            isUnclassified,
          };
        }

        if (GROUPING_RESOLUTION_CACHE.size >= MAX_GROUPING_CACHE_SIZE) {
          GROUPING_RESOLUTION_CACHE.clear();
        }
        GROUPING_RESOLUTION_CACHE.set(cacheKey, resolved);
      }

      if (!resolved.eligible || !resolved.groupKey) continue;

      const {
        groupKey,
        legacyItemKey,
        productTypeKey,
        productTypeLabel,
        rawAliasKey,
        displayName,
        canonicalId,
        isCanonicalFamily,
        itemOnde,
        itemSub,
        isUnclassified,
      } = resolved;

      let existing = itemsMap.get(groupKey);
      if (!existing) {
        existing = {
          groupKey,
          legacyItemKey,
          productTypeKey,
          productTypeLabel,
          canonicalId,
          isCanonicalFamily,
          aliasKeys: new Set<string>(
            [
              productTypeKey,
              normalizeItemName(productTypeLabel),
              legacyItemKey,
            ].filter(Boolean)
          ),
          displayName,
          instances: [],
          compraIds: new Set<string>(),
          ondeGuardamosCounts: new Map<string, number>(),
          subcategoriaCounts: new Map<string, number>(),
          confidenceCounts: new Map<ClassificationConfidence, number>(),
          comboCounts: new Map<string, { marca?: string; tamanho?: string; variante?: string; count: number }>(),
        };
        if (isCanonicalFamily) {
          for (const ak of getAliasItemKeysForCanonicalFamily(canonicalId)) {
            existing.aliasKeys.add(ak);
          }
        }
        itemsMap.set(groupKey, existing);
      }

      if (rawAliasKey) existing.aliasKeys.add(rawAliasKey);

      if (
        existing.displayName === existing.displayName.toLowerCase() &&
        displayName !== displayName.toLowerCase()
      ) {
        existing.displayName = displayName;
      }

      const itemConf: ClassificationConfidence =
        item.confiancaClassificacao ||
        (isUnclassified ? 'nao_classificado' : 'alta');

      existing.ondeGuardamosCounts.set(
        itemOnde,
        (existing.ondeGuardamosCounts.get(itemOnde) || 0) + 1
      );
      existing.subcategoriaCounts.set(
        itemSub,
        (existing.subcategoriaCounts.get(itemSub) || 0) + 1
      );
      existing.confidenceCounts.set(itemConf, (existing.confidenceCounts.get(itemConf) || 0) + 1);

      const brandClean =
        item.marca && item.marca !== 'Não identificada' ? item.marca.trim() : undefined;
      const sizeClean =
        item.tamanho && item.tamanho !== 'Padrão' ? item.tamanho.trim() : undefined;
      const varClean = item.variante && item.variante.trim() ? item.variante.trim() : undefined;

      if (brandClean || sizeClean || varClean) {
        const comboKey = `${(brandClean || '').toLowerCase()}__${(sizeClean || '').toLowerCase()}__${(varClean || '').toLowerCase()}`;
        const prevCombo = existing.comboCounts.get(comboKey);
        if (prevCombo) {
          prevCombo.count += 1;
        } else {
          existing.comboCounts.set(comboKey, {
            marca: brandClean,
            tamanho: sizeClean,
            variante: varClean,
            count: 1,
          });
        }
      }

      const itemPhoto = item.foto_url || item.thumbnail || undefined;
      if (itemPhoto && (!existing.bestPhotoUrl || (c.data || '') >= (existing.bestPhotoDate || ''))) {
        existing.bestPhotoUrl = itemPhoto;
        existing.bestPhotoDate = c.data || '';
      }

      const itemCosmos = (item.cosmosDescription || '').trim() || undefined;
      const itemNomeComercial = (item.nome_comercial || item.cosmosDescription || '').trim() || undefined;
      const itemSkuDesc = (item.skuDescritivo || '').trim() || undefined;
      const itemFiscalOrig = (item.descricaoOriginal || '').trim() || undefined;
      const isNewerCommercial = (c.data || '') >= (existing.bestCommercialDate || '');

      if (itemCosmos && (!existing.bestCosmosDescription || isNewerCommercial)) {
        existing.bestCosmosDescription = itemCosmos;
        existing.bestCommercialDate = c.data || '';
      }
      if (itemNomeComercial && (!existing.bestNomeComercial || isNewerCommercial)) {
        existing.bestNomeComercial = itemNomeComercial;
      }
      if (itemSkuDesc && (!existing.bestSkuDescritivo || isNewerCommercial)) {
        existing.bestSkuDescritivo = itemSkuDesc;
      }
      if (itemFiscalOrig && (!existing.bestFiscalOriginal || isNewerCommercial)) {
        existing.bestFiscalOriginal = itemFiscalOrig;
      }

      const cleanUnit = normalizeMeasureUnit(item.unidade);
      const cleanQty = roundQuantity(item.quantidade, cleanUnit);
      const cleanTotal =
        typeof item.valorTotal === 'number' && Number.isFinite(item.valorTotal)
          ? roundMoney(item.valorTotal)
          : roundMoney(cleanQty * item.valorUnitario);

      if (c.id) existing.compraIds.add(c.id);
      existing.instances.push({
        compraId: c.id,
        date: c.data,
        hora: c.hora,
        quantity: cleanQty,
        unidade: cleanUnit,
        valorUnitario: item.valorUnitario,
        valorTotal: cleanTotal,
        estabelecimento: c.estabelecimento,
        timestamp: c.createdAt,
        descricaoOriginal: item.descricaoOriginal,
        descricaoNormalizada: item.descricaoNormalizada,
        skuDescritivo: item.skuDescritivo || undefined,
        marca: brandClean,
        tamanho: sizeClean,
        variante: varClean,
        sabor: item.sabor || undefined,
      });
    }
  }

  // Count how many distinct product_type_key groups share the same legacy generic key
  const legacyKeyCounts = new Map<string, number>();
  for (const acc of itemsMap.values()) {
    if (!acc.legacyItemKey) continue;
    legacyKeyCounts.set(acc.legacyItemKey, (legacyKeyCounts.get(acc.legacyItemKey) || 0) + 1);
  }

  const sortedByFrequency = Array.from(itemsMap.entries()).sort(([, a], [, b]) => {
    const aCompras = a.compraIds.size || a.instances.length;
    const bCompras = b.compraIds.size || b.instances.length;
    if (bCompras !== aCompras) return bCompras - aCompras;
    return b.instances.length - a.instances.length;
  });

  const rankingMap = new Map<string, number>();
  sortedByFrequency.forEach(([groupKey], index) => {
    rankingMap.set(groupKey, index + 1);
  });

  // Build accent-insensitive lookup maps once for O(1) matching of preferences and feedbacks
  const asciiPrefLookup = new Map<string, ItemPreference>();
  for (const [prefKey, prefVal] of Object.entries(preferences || {})) {
    if (!prefKey || !prefVal) continue;
    const asciiK = stripAccentsKey(prefKey);
    if (asciiK && !asciiPrefLookup.has(asciiK)) {
      asciiPrefLookup.set(asciiK, prefVal);
    }
  }

  const feedbacksByItemKey = new Map<string, RepurchaseFeedback[]>();
  const addFbIndex = (indexKey: string, fb: RepurchaseFeedback) => {
    if (!indexKey) return;
    const list = feedbacksByItemKey.get(indexKey);
    if (list) {
      list.push(fb);
    } else {
      feedbacksByItemKey.set(indexKey, [fb]);
    }
  };
  for (const fb of feedbacks) {
    const normKey = normalizeItemName(fb.produtoGenerico || '') || fb.itemKey;
    addFbIndex(fb.itemKey, fb);
    const asciiItemKey = stripAccentsKey(fb.itemKey);
    if (asciiItemKey !== fb.itemKey) addFbIndex(asciiItemKey, fb);
    if (normKey && normKey !== fb.itemKey) {
      addFbIndex(normKey, fb);
      const asciiNorm = stripAccentsKey(normKey);
      if (asciiNorm !== normKey && asciiNorm !== asciiItemKey) addFbIndex(asciiNorm, fb);
    }
  }

  const pickDominant = (counts: Map<string, number>): string | undefined => {
    let best: string | undefined;
    let bestScore = -1;
    for (const [label, count] of counts.entries()) {
      const score = label === 'Outros' || label === 'Não classificado' ? count * 0.1 : count;
      if (score > bestScore) {
        bestScore = score;
        best = label;
      }
    }
    return best;
  };

  const userGeneralRhythm = 49;
  const predictions: ItemPrediction[] = [];

  for (const [groupKey, val] of itemsMap.entries()) {
    const hasMultipleTypesUnderSameGeneric = (legacyKeyCounts.get(val.legacyItemKey) || 0) > 1;
    // Preserve legacy itemKey when unambiguous (1:1), and use product_type_key when multiple cuts/formats coexist
    const emittedItemKey = hasMultipleTypesUnderSameGeneric
      ? val.productTypeKey || groupKey
      : val.legacyItemKey || groupKey;

    // When multiple product types coexist under the same generic, display the exact product_type_label
    const emittedDisplayName =
      hasMultipleTypesUnderSameGeneric &&
      val.productTypeLabel &&
      val.productTypeLabel !== 'Não classificado'
        ? val.productTypeLabel
        : val.displayName;

    const aliasList = Array.from(val.aliasKeys);
    // Merge feedbacks across product_type_key + canonical/legacy alias keys (deduplicated by id)
    let itemFeedbacks: RepurchaseFeedback[];
    if (feedbacks.length === 0) {
      itemFeedbacks = [];
    } else {
      const mergedFbMap = new Map<string, RepurchaseFeedback>();
      const fbLookupKeys = hasMultipleTypesUnderSameGeneric
        ? [val.productTypeKey, normalizeItemName(val.productTypeLabel)].filter(Boolean)
        : aliasList;
      for (const ak of fbLookupKeys) {
        for (const fb of feedbacksByItemKey.get(ak) || []) {
          mergedFbMap.set(fb.id, fb);
        }
        const asciiAk = stripAccentsKey(ak);
        if (asciiAk !== ak) {
          for (const fb of feedbacksByItemKey.get(asciiAk) || []) {
            mergedFbMap.set(fb.id, fb);
          }
        }
      }
      // Fallback to legacy generic feedbacks if no type-specific feedback exists yet
      if (mergedFbMap.size === 0 && hasMultipleTypesUnderSameGeneric) {
        for (const ak of aliasList) {
          for (const fb of feedbacksByItemKey.get(ak) || []) {
            mergedFbMap.set(fb.id, fb);
          }
        }
      }
      itemFeedbacks = Array.from(mergedFbMap.values());
    }

    const pref = mergePreferencesForCanonicalKeys(
      emittedItemKey,
      [val.productTypeKey, normalizeItemName(val.productTypeLabel), ...aliasList],
      preferences,
      asciiPrefLookup
    );
    const rankNum = rankingMap.get(groupKey) || 1;

    const dominantOnde = normalizeStorageLocationForDisplay(pickDominant(val.ondeGuardamosCounts));
    const dominantSub = pickDominant(val.subcategoriaCounts);
    let dominantConf: ClassificationConfidence = 'alta';
    if ((val.confidenceCounts.get('alta') || 0) > 0) {
      dominantConf = 'alta';
    } else if ((val.confidenceCounts.get('baixa') || 0) > 0) {
      dominantConf = 'baixa';
    } else if ((val.confidenceCounts.get('nao_classificado') || 0) > 0) {
      dominantConf = 'nao_classificado';
    }

    let topCombo: { marca?: string; tamanho?: string; variante?: string; count: number } | undefined;
    for (const combo of val.comboCounts.values()) {
      if (!topCombo || combo.count > topCombo.count) {
        topCombo = combo;
      }
    }

    const pred = analyzeItemRepurchase(
      emittedItemKey,
      emittedDisplayName,
      val.instances,
      itemFeedbacks,
      referenceDate,
      pref,
      rankNum,
      userGeneralRhythm,
      {
        canonicalId: val.canonicalId,
        productTypeKey: val.productTypeKey,
        productTypeLabel: val.productTypeLabel,
        ondeGuardamos: dominantOnde,
        subcategoria: dominantSub,
        category: dominantSub,
        confiancaClassificacao: dominantConf,
        preferredBrand: topCombo?.marca,
        preferredSize: topCombo?.tamanho,
        preferredVariant: topCombo?.variante,
        cosmosDescription: val.bestCosmosDescription,
        nome_comercial: val.bestNomeComercial,
        skuDescritivo: val.bestSkuDescritivo,
        descricaoFiscalOriginal: val.bestFiscalOriginal,
        thumbnail: val.bestPhotoUrl,
        foto_url: val.bestPhotoUrl,
      }
    );
    predictions.push(pred);
  }

  return predictions;
}

```

---

## Arquivo: `src/services/derivedHistoryRebuildService.ts`

```typescript
import type { Compra, EANMapping, ItemPrediction, PurchaseItem } from '../types';
import { normalizeFiscalProduct } from './fiscalProductNormalizer';
import { normalizeItemName, sanitizeNfceDescription } from './nfceParser';
import {
  areTaxonomiesEquivalentForComparison,
  normalizeProductTypeKey,
  resolveProductTaxonomy,
} from './productTaxonomyEngine';
import { generateAllItemPredictions } from './repurchaseEngine';
import {
  buildStoreScopedItemKey,
  inferCategoriaFromSubgenerico,
  isGlobalGtinCode,
  isWeighableOrInternalScaleItem,
  normalizeCompactKey,
  normalizeEquivalentProductKey,
  normalizeStorageLocationForDisplay,
} from './taxonomy';

export type DerivedRebuildPhase =
  | 'validating'
  | 'clearing_derived'
  | 'loading_catalog'
  | 'reclassifying'
  | 'persisting'
  | 'recalculating'
  | 'syncing_admin'
  | 'done';

export interface DerivedHistoryRebuildProgress {
  phase: DerivedRebuildPhase;
  message: string;
  processedCompras: number;
  totalCompras: number;
  processedItems: number;
  totalItems: number;
}

export interface DerivedHistoryRebuildReport {
  targetEmail: string;
  targetUid: string;
  comprasPreservadas: number;
  itensReprocessados: number;
  itensHigienizadosSefaz: number;
  itensResolvidosCincoNiveis: number;
  itensNaoClassificadosAntes: number;
  itensNaoClassificadosDepois: number;
  preferenciasRemovidas: number;
  feedbacksRemovidos: number;
  itensListaRemovidos: number;
  produtosCacheRemovidos: number;
  mapeamentosEanRemovidos: number;
  mapeamentosBalancaRemovidos: number;
  mapeamentosManuaisPreservados: number;
  mapeamentosNovosGerados: number;
  catalogoGlobalAproveitadoCount: number;
  vinculosCruzadosBloqueados: number;
  cachesOfertasLimpos: number;
  previsoesRecalculadas: number;
  tiposProdutoDistintos: number;
  adminItensRessincronizados: number;
  processedImportsIntactos: true;
  globalCatalogIntacto: true;
  completedAt: string;
}

export interface ChronologicalReclassificationInput {
  compras: Compra[];
  preservedManualMappings?: Record<string, EANMapping>;
  globalCatalogByGtin?: Record<string, EANMapping>;
  referenceDate?: Date;
  nowIso?: string;
  onProgress?: (progress: DerivedHistoryRebuildProgress) => void;
}

export interface ChronologicalReclassificationResult {
  reclassifiedCompras: Compra[];
  preservedManualMappings: Record<string, EANMapping>;
  newDerivedMappings: Record<string, EANMapping>;
  rebuiltEanMappings: Record<string, EANMapping>;
  recalculatedPredictions: ItemPrediction[];
  stats: {
    comprasReprocessadas: number;
    itensReprocessados: number;
    itensHigienizadosSefaz: number;
    itensResolvidosCincoNiveis: number;
    itensNaoClassificadosAntes: number;
    itensNaoClassificadosDepois: number;
    mapeamentosManuaisPreservados: number;
    mapeamentosNovosGerados: number;
    catalogoGlobalAproveitadoCount: number;
    vinculosCruzadosBloqueados: number;
    previsoesRecalculadas: number;
    tiposProdutoDistintos: number;
  };
}

function isUnclassifiedOrBlank(val?: string | null): boolean {
  const s = String(val || '').trim().toLowerCase();
  return (
    !s ||
    s === 'não classificado' ||
    s === 'nao classificado' ||
    s === 'não identificado' ||
    s === 'nao identificado' ||
    s === 'outro' ||
    s === 'outros'
  );
}

function cleanFiscalGtin(raw?: string | null): string | null {
  const digits = String(raw || '').replace(/\D/g, '');
  if (!digits || !isGlobalGtinCode(digits)) return null;
  return digits;
}

function extractPreservedManualMappingsOnly(
  input?: Record<string, EANMapping>
): Record<string, EANMapping> {
  const out: Record<string, EANMapping> = {};
  for (const [key, mapping] of Object.entries(input || {})) {
    if (!mapping) continue;
    const rawAny = mapping as EANMapping & { manual_override?: boolean };
    if (mapping.manualOverride === true || rawAny.manual_override === true) {
      const cleanKey = mapping.ean || key;
      out[cleanKey] = {
        ...mapping,
        ean: cleanKey,
        manualOverride: true,
      };
    }
  }
  return out;
}

function stripDerivedTagsKeepingRawFiscal(item: PurchaseItem, sanitizedDesc: string): PurchaseItem {
  const cleaned: PurchaseItem = {
    id: item.id,
    descricaoOriginal: sanitizedDesc,
    descricaoNormalizada: normalizeItemName(sanitizedDesc),
    quantidade: item.quantidade,
    unidade: item.unidade,
    valorUnitario: item.valorUnitario,
    valorTotal: item.valorTotal,
  };

  if (item.codigoProduto !== undefined && item.codigoProduto !== '') {
    cleaned.codigoProduto = item.codigoProduto;
  }
  if (item.ean !== undefined && item.ean !== '') {
    cleaned.ean = item.ean;
  }
  if (item.origem_cadastro !== undefined) {
    cleaned.origem_cadastro = item.origem_cadastro;
  }
  if (item.status_compra !== undefined) {
    cleaned.status_compra = item.status_compra;
  }
  if (item.total_compras_ocorrencias !== undefined) {
    cleaned.total_compras_ocorrencias = item.total_compras_ocorrencias;
  }
  if (item.historico_nfce_confirmado !== undefined) {
    cleaned.historico_nfce_confirmado = item.historico_nfce_confirmado;
  }

  return cleaned;
}

/**
 * Prevents historical cross-linked catalog records (e.g., Heineken linked to Chá pronto,
 * or Limão linked to Bebida proteica) from poisoning a cleanly sanitized receipt item.
 */
export function isGlobalCatalogEntryCoherentWithReceiptItem(
  sanitizedReceiptDescription: string,
  catalogEntry: EANMapping,
  unidade?: string
): boolean {
  const catalogDesc = sanitizeNfceDescription(
    catalogEntry.cosmos_description ||
      catalogEntry.cosmosDescription ||
      catalogEntry.description ||
      catalogEntry.descricaoOriginal ||
      catalogEntry.produtoGenerico ||
      ''
  );
  if (!catalogDesc) return true;

  const receiptTax = resolveProductTaxonomy({
    descricaoOriginal: sanitizedReceiptDescription,
    unidade,
  });

  // If receipt itself didn't hit a canonical master entry, catalog entry can safely enrich it
  if (!receiptTax.is_canonical_master) return true;

  const catalogTax = resolveProductTaxonomy({
    descricaoOriginal: catalogDesc,
    produtoGenerico: isUnclassifiedOrBlank(catalogEntry.produtoGenerico)
      ? undefined
      : catalogEntry.produtoGenerico,
    unidade,
  });

  if (!catalogTax.is_canonical_master) return true;

  // Same product_type_key or compatible taxonomy -> coherent
  const cmp = areTaxonomiesEquivalentForComparison(receiptTax, catalogTax);
  if (cmp.compatible) return true;

  // Same generic family (e.g., Carne bovina / Queijo / Café) -> coherent even if catalog adds cut/format detail
  const receiptPrefix = (receiptTax.product_type_key || '').split('__')[0];
  const catalogPrefix = (catalogTax.product_type_key || '').split('__')[0];
  if (receiptPrefix && catalogPrefix && receiptPrefix === catalogPrefix) {
    return true;
  }
  if (
    normalizeItemName(receiptTax.produto_generico) ===
    normalizeItemName(catalogTax.produto_generico)
  ) {
    return true;
  }

  // Conflicting canonical macro/type (e.g. Cerveja Heineken vs Chá pronto, Limão vs Bebida proteica)
  return false;
}

function findMatchingManualMapping(params: {
  sanitizedDesc: string;
  compactKey: string;
  storeScopedKey: string | null;
  eqKey: string;
  validGtin: string | null;
  isStoreLocked: boolean;
  manualByKey: Record<string, EANMapping>;
  manualByCompact: Map<string, EANMapping>;
}): EANMapping | null {
  const {
    compactKey,
    storeScopedKey,
    eqKey,
    validGtin,
    isStoreLocked,
    manualByKey,
    manualByCompact,
  } = params;

  if (!isStoreLocked && validGtin && manualByKey[validGtin]) {
    return manualByKey[validGtin];
  }
  if (storeScopedKey && manualByKey[storeScopedKey]) {
    return manualByKey[storeScopedKey];
  }
  if (!isStoreLocked && eqKey && manualByKey[`eq::${eqKey}`]) {
    return manualByKey[`eq::${eqKey}`];
  }
  if (compactKey && manualByCompact.has(compactKey)) {
    const matched = manualByCompact.get(compactKey)!;
    // Respect store isolation if manual mapping was explicitly store-scoped
    if (matched.ean.startsWith('store::')) {
      if (storeScopedKey && matched.ean === storeScopedKey) return matched;
      return null;
    }
    return matched;
  }
  return null;
}

/**
 * Pure, deterministic chronological batch reclassification pipeline:
 * 1. Sorts preserved purchases chronologically (oldest -> newest) without dropping any receipt.
 * 2. Sanitizes SEFAZ-SP institutional headers/footers BEFORE generating normalized/compact/store keys.
 * 3. Preserves `manualOverride === true` mappings with absolute precedence.
 * 4. Reuses coherent read-only `global_products_catalog` metadata while blocking cross-links.
 * 5. Resolves the complete 5-level taxonomy (`categoria_macro` -> `subcategoria` -> `produto_generico`
 *    -> `product_type_key` / `product_type_label` -> `SKU`) on every item and clean `ean_mappings`.
 * 6. Recalculates the repurchase prediction engine grouped by `product_type_key`.
 */
export function reclassifyPurchasesChronologically(
  input: ChronologicalReclassificationInput
): ChronologicalReclassificationResult {
  const nowIso = input.nowIso || new Date().toISOString();
  const referenceDate = input.referenceDate || new Date();

  const preservedManualMappings = extractPreservedManualMappingsOnly(input.preservedManualMappings);
  const globalCatalogByGtin = input.globalCatalogByGtin || {};

  // Index manual overrides by compact sanitized description for resilient lookup
  const manualByCompact = new Map<string, EANMapping>();
  for (const m of Object.values(preservedManualMappings)) {
    const cleanOrig = sanitizeNfceDescription(m.descricaoOriginal || '');
    const ck = normalizeCompactKey(cleanOrig || m.descricaoOriginal || '');
    if (ck && !manualByCompact.has(ck)) {
      manualByCompact.set(ck, m);
    }
  }

  // Chronological sort (date ASC -> createdAt ASC -> id ASC)
  const chronologicalCompras = [...(input.compras || [])].sort((a, b) => {
    const dateCmp = String(a.data || '').localeCompare(String(b.data || ''));
    if (dateCmp !== 0) return dateCmp;
    const createdCmp = String(a.createdAt || '').localeCompare(String(b.createdAt || ''));
    if (createdCmp !== 0) return createdCmp;
    return String(a.id || '').localeCompare(String(b.id || ''));
  });

  const totalCompras = chronologicalCompras.length;
  const totalItems = chronologicalCompras.reduce((sum, c) => sum + (c.itens?.length || 0), 0);

  let processedItems = 0;
  let itensHigienizadosSefaz = 0;
  let itensResolvidosCincoNiveis = 0;
  let itensNaoClassificadosAntes = 0;
  let itensNaoClassificadosDepois = 0;
  let catalogoGlobalAproveitadoCount = 0;
  let vinculosCruzadosBloqueados = 0;

  const newDerivedMappings: Record<string, EANMapping> = {};
  const distinctProductTypes = new Set<string>();

  const reclassifiedCompras: Compra[] = chronologicalCompras.map((compra, compraIdx) => {
    const nextItens: PurchaseItem[] = (compra.itens || []).map((rawItem) => {
      if (
        isUnclassifiedOrBlank(rawItem.produtoGenerico) ||
        rawItem.confiancaClassificacao === 'nao_classificado'
      ) {
        itensNaoClassificadosAntes++;
      }

      const originalDesc = String(rawItem.descricaoOriginal || '');
      const sanitizedDesc = sanitizeNfceDescription(originalDesc) || originalDesc.trim();
      if (sanitizedDesc !== originalDesc.trim()) {
        itensHigienizadosSefaz++;
      }

      // Generate normalized, compact, and store-scoped keys STRICTLY AFTER SEFAZ sanitization
      const descricaoNormalizada = normalizeItemName(sanitizedDesc);
      const compactKey = normalizeCompactKey(sanitizedDesc);
      const eqKey = normalizeEquivalentProductKey(sanitizedDesc);
      const storeScopedKey = buildStoreScopedItemKey(compra.cnpj, sanitizedDesc);

      const isStoreLocked = isWeighableOrInternalScaleItem({
        ean: rawItem.ean,
        codigoProduto: rawItem.codigoProduto,
        unidade: rawItem.unidade,
        descricaoOriginal: sanitizedDesc,
      });
      const validGtin = !isStoreLocked ? cleanFiscalGtin(rawItem.ean) : null;

      // Strip all stale classification & cross-linked tags while keeping raw fiscal fields
      const baseItem = stripDerivedTagsKeepingRawFiscal(rawItem, sanitizedDesc);
      baseItem.descricaoNormalizada = descricaoNormalizada;

      // 1. Absolute precedence: preserved `manualOverride === true` mapping
      const manualMatch = findMatchingManualMapping({
        sanitizedDesc,
        compactKey,
        storeScopedKey,
        eqKey,
        validGtin,
        isStoreLocked,
        manualByKey: preservedManualMappings,
        manualByCompact,
      });

      let finalItem: PurchaseItem;

      if (manualMatch) {
        const manualTax = resolveProductTaxonomy(
          {
            descricaoOriginal: sanitizedDesc,
            descricaoNormalizada,
            produtoGenerico: manualMatch.produtoGenerico,
            productTypeKey: manualMatch.product_type_key || null,
            productTypeLabel: manualMatch.product_type_label || null,
            ondeGuardamos: manualMatch.ondeGuardamos,
            subcategoria: manualMatch.subcategoria,
            categoria: manualMatch.categoria,
            unidade: rawItem.unidade,
            ean: validGtin,
            manualOverride: true,
          },
          manualMatch.cosmos_description || manualMatch.cosmosDescription
            ? {
                cosmosDescription: manualMatch.cosmos_description || manualMatch.cosmosDescription,
                ncmCode: manualMatch.ncm,
                gpcDescription: manualMatch.gpc,
                manualOverride: true,
              }
            : null
        );

        const ondeFinal = normalizeStorageLocationForDisplay(
          manualMatch.ondeGuardamos || manualTax.onde_guardamos_efetivo
        );
        const subFinal = manualMatch.subcategoria || manualTax.subcategoria_efetiva || 'Outros';
        const catFinal =
          manualMatch.categoria ||
          manualTax.categoria_macro ||
          inferCategoriaFromSubgenerico(subFinal, manualMatch.produtoGenerico);
        const genericFinal = manualMatch.produtoGenerico || manualTax.produto_generico;
        const typeKeyFinal =
          normalizeProductTypeKey(manualMatch.product_type_key) || manualTax.product_type_key;
        const typeLabelFinal =
          (manualMatch.product_type_label || '').trim() ||
          manualTax.product_type_label ||
          genericFinal;

        const parsedSku = normalizeFiscalProduct({
          descricao_original: sanitizedDesc,
          ean: validGtin,
          unidade: rawItem.unidade,
          quantidade: rawItem.quantidade,
        });

        finalItem = {
          ...baseItem,
          ondeGuardamos: ondeFinal,
          subcategoria: subFinal,
          subgenerico: subFinal,
          categoria: catFinal,
          produtoGenerico: genericFinal,
          product_type_key: typeKeyFinal,
          product_type_label: typeLabelFinal,
          marca:
            manualMatch.marca && manualMatch.marca !== 'Não identificada'
              ? manualMatch.marca
              : parsedSku.marca || 'Não identificada',
          tamanho:
            manualMatch.tamanho && manualMatch.tamanho !== 'Padrão'
              ? manualMatch.tamanho
              : parsedSku.tamanho || 'Padrão',
          variante:
            manualMatch.variante ||
            [parsedSku.variante, parsedSku.sabor].filter(Boolean).join(', ') ||
            '',
          ncm: manualMatch.ncm || undefined,
          gpc: manualMatch.gpc || undefined,
          thumbnail: manualMatch.thumbnail || manualMatch.foto_url || undefined,
          foto_url: manualMatch.foto_url || manualMatch.thumbnail || undefined,
          cosmosDescription:
            manualMatch.cosmos_description || manualMatch.cosmosDescription || undefined,
          confiancaClassificacao: 'alta',
          fonteClassificacao: 'correcao_humana',
          requerRevisao: false,
          motivoRevisao: undefined,
        };
      } else {
        // 2. Check coherent read-only `global_products_catalog` entry (for valid industrial GTINs only)
        const rawCatalogMatch = validGtin ? globalCatalogByGtin[validGtin] || null : null;
        let coherentCatalog: EANMapping | null = null;

        if (rawCatalogMatch) {
          if (isGlobalCatalogEntryCoherentWithReceiptItem(sanitizedDesc, rawCatalogMatch, rawItem.unidade)) {
            coherentCatalog = rawCatalogMatch;
            catalogoGlobalAproveitadoCount++;
          } else {
            vinculosCruzadosBloqueados++;
          }
        }

        const cleanCatalogDesc = coherentCatalog
          ? sanitizeNfceDescription(
              coherentCatalog.cosmos_description ||
                coherentCatalog.cosmosDescription ||
                coherentCatalog.description ||
                ''
            )
          : '';

        // Parse SKU attributes & deterministic fallback on the sanitized description
        const parsedSku = normalizeFiscalProduct({
          descricao_original: sanitizedDesc,
          ean: validGtin,
          unidade: rawItem.unidade,
          quantidade: rawItem.quantidade,
        });

        // Primary 5-level deterministic taxonomy resolution
        let resolvedTax = resolveProductTaxonomy(
          {
            descricaoOriginal: sanitizedDesc,
            descricaoNormalizada,
            unidade: rawItem.unidade,
            ean: validGtin,
          },
          coherentCatalog
            ? {
                gtin: validGtin || undefined,
                cosmosDescription: cleanCatalogDesc || undefined,
                ncmCode: coherentCatalog.ncm,
                gpcDescription: coherentCatalog.gpc,
              }
            : null
        );

        // If still unclassified, retry using normalized local rule hint (avoiding 'Não identificado')
        if (
          isUnclassifiedOrBlank(resolvedTax.produto_generico) &&
          !isUnclassifiedOrBlank(parsedSku.produto_generico)
        ) {
          resolvedTax = resolveProductTaxonomy(
            {
              descricaoOriginal: sanitizedDesc,
              descricaoNormalizada,
              produtoGenerico: parsedSku.produto_generico,
              ondeGuardamos: !isUnclassifiedOrBlank(parsedSku.local_armazenamento)
                ? parsedSku.local_armazenamento
                : undefined,
              subcategoria: !isUnclassifiedOrBlank(parsedSku.subcategoria)
                ? parsedSku.subcategoria
                : undefined,
              categoria: !isUnclassifiedOrBlank(parsedSku.categoria)
                ? parsedSku.categoria
                : undefined,
              unidade: rawItem.unidade,
              ean: validGtin,
            },
            coherentCatalog
              ? {
                  gtin: validGtin || undefined,
                  cosmosDescription: cleanCatalogDesc || undefined,
                  ncmCode: coherentCatalog.ncm,
                  gpcDescription: coherentCatalog.gpc,
                }
              : null
          );
        }

        const isStillUnclassified = isUnclassifiedOrBlank(resolvedTax.produto_generico);
        const ondeFinal = normalizeStorageLocationForDisplay(
          isUnclassifiedOrBlank(resolvedTax.onde_guardamos_efetivo)
            ? !isUnclassifiedOrBlank(parsedSku.local_armazenamento)
              ? parsedSku.local_armazenamento
              : 'Despensa/Armário'
            : resolvedTax.onde_guardamos_efetivo
        );
        const subFinal = !isUnclassifiedOrBlank(resolvedTax.subcategoria_efetiva)
          ? resolvedTax.subcategoria_efetiva
          : !isUnclassifiedOrBlank(parsedSku.subcategoria)
            ? parsedSku.subcategoria
            : 'Outros';
        const catFinal = !isUnclassifiedOrBlank(resolvedTax.categoria_macro)
          ? resolvedTax.categoria_macro
          : inferCategoriaFromSubgenerico(subFinal, resolvedTax.produto_generico, sanitizedDesc);
        const genericFinal = isStillUnclassified
          ? 'Não classificado'
          : resolvedTax.produto_generico;

        const marcaFinal =
          (coherentCatalog?.brand && coherentCatalog.brand !== 'Não identificada'
            ? coherentCatalog.brand
            : coherentCatalog?.marca && coherentCatalog.marca !== 'Não identificada'
              ? coherentCatalog.marca
              : parsedSku.marca) || 'Não identificada';
        const tamanhoFinal =
          (coherentCatalog?.tamanho && coherentCatalog.tamanho !== 'Padrão'
            ? coherentCatalog.tamanho
            : parsedSku.tamanho) || 'Padrão';
        const varianteFinal =
          coherentCatalog?.variante ||
          [parsedSku.variante, parsedSku.sabor].filter(Boolean).join(', ') ||
          '';

        finalItem = {
          ...baseItem,
          ondeGuardamos: ondeFinal,
          subcategoria: subFinal,
          subgenerico: subFinal,
          categoria: catFinal,
          produtoGenerico: genericFinal,
          product_type_key: resolvedTax.product_type_key,
          product_type_label: resolvedTax.product_type_label,
          marca: marcaFinal,
          tamanho: tamanhoFinal,
          variante: varianteFinal,
          ncm: coherentCatalog?.ncm || undefined,
          gpc: coherentCatalog?.gpc || undefined,
          thumbnail: coherentCatalog?.thumbnail || coherentCatalog?.foto_url || undefined,
          foto_url: coherentCatalog?.foto_url || coherentCatalog?.thumbnail || undefined,
          cosmosDescription: cleanCatalogDesc || undefined,
          confiancaClassificacao: isStillUnclassified ? 'nao_classificado' : resolvedTax.confianca,
          fonteClassificacao: coherentCatalog ? 'cosmos_compativel' : 'descricao_fiscal',
          requerRevisao: isStillUnclassified || resolvedTax.requer_revisao,
          motivoRevisao: resolvedTax.motivo_revisao || undefined,
        };

        // Build clean derived EANMapping (never overwriting preserved manualOverride === true entries)
        const mappingKey = validGtin
          ? validGtin
          : storeScopedKey
            ? storeScopedKey
            : eqKey
              ? `eq::${eqKey}`
              : null;

        if (mappingKey && !preservedManualMappings[mappingKey] && !isStillUnclassified) {
          const lookupType: EANMapping['lookupType'] = validGtin
            ? 'ean'
            : storeScopedKey
              ? 'store_item'
              : 'equivalent';

          newDerivedMappings[mappingKey] = {
            ean: mappingKey,
            lookupType,
            equivalentKey: eqKey || undefined,
            ondeGuardamos: ondeFinal,
            subcategoria: subFinal,
            categoria: catFinal,
            produtoGenerico: genericFinal,
            product_type_key: resolvedTax.product_type_key,
            product_type_label: resolvedTax.product_type_label,
            marca: marcaFinal,
            tamanho: tamanhoFinal,
            variante: varianteFinal || undefined,
            confiancaClassificacao: resolvedTax.confianca,
            descricaoOriginal: sanitizedDesc,
            gtin: validGtin || undefined,
            brand: marcaFinal !== 'Não identificada' ? marcaFinal : undefined,
            ncm: coherentCatalog?.ncm || undefined,
            gpc: coherentCatalog?.gpc || undefined,
            thumbnail: coherentCatalog?.thumbnail || coherentCatalog?.foto_url || undefined,
            foto_url: coherentCatalog?.foto_url || coherentCatalog?.thumbnail || undefined,
            description: cleanCatalogDesc || undefined,
            cosmos_description: cleanCatalogDesc || undefined,
            cosmosDescription: cleanCatalogDesc || undefined,
            cosmosSyncedAt: coherentCatalog?.cosmosSyncedAt || undefined,
            source: coherentCatalog?.source || 'local',
            manualOverride: false,
            updatedAt: nowIso,
          };
        }
      }

      if (
        isUnclassifiedOrBlank(finalItem.produtoGenerico) ||
        finalItem.confiancaClassificacao === 'nao_classificado'
      ) {
        itensNaoClassificadosDepois++;
      } else {
        itensResolvidosCincoNiveis++;
        if (finalItem.product_type_key) {
          distinctProductTypes.add(finalItem.product_type_key);
        }
      }

      processedItems++;
      if (processedItems === totalItems || processedItems % 10 === 0) {
        input.onProgress?.({
          phase: 'reclassifying',
          message: `Reprocessando ${compraIdx + 1} de ${totalCompras} compras e ${processedItems} de ${totalItems} itens...`,
          processedCompras: compraIdx + 1,
          totalCompras,
          processedItems,
          totalItems,
        });
      }

      return finalItem;
    });

    return {
      ...compra,
      itens: nextItens,
      updatedAt: nowIso,
    };
  });

  // Merge preserved manual overrides (always winning) with fresh derived mappings
  const rebuiltEanMappings: Record<string, EANMapping> = {
    ...newDerivedMappings,
    ...preservedManualMappings,
  };

  // Recalculate prediction engine grouped by product_type_key (with clean empty preferences/feedback)
  input.onProgress?.({
    phase: 'recalculating',
    message: `Recalculando previsões de consumo para ${distinctProductTypes.size} tipos de produto...`,
    processedCompras: totalCompras,
    totalCompras,
    processedItems: totalItems,
    totalItems,
  });

  const recalculatedPredictions = generateAllItemPredictions(
    reclassifiedCompras,
    [],
    referenceDate,
    {}
  );

  return {
    reclassifiedCompras,
    preservedManualMappings,
    newDerivedMappings,
    rebuiltEanMappings,
    recalculatedPredictions,
    stats: {
      comprasReprocessadas: totalCompras,
      itensReprocessados: totalItems,
      itensHigienizadosSefaz,
      itensResolvidosCincoNiveis,
      itensNaoClassificadosAntes,
      itensNaoClassificadosDepois,
      mapeamentosManuaisPreservados: Object.keys(preservedManualMappings).length,
      mapeamentosNovosGerados: Object.keys(newDerivedMappings).length,
      catalogoGlobalAproveitadoCount,
      vinculosCruzadosBloqueados,
      previsoesRecalculadas: recalculatedPredictions.length,
      tiposProdutoDistintos: distinctProductTypes.size,
    },
  };
}

```

