# Inventário do Firestore — Recompra

- **Projeto GCP:** `zinc-shard-226315`
- **Database ID:** `ai-studio-recompra-4aaba43e-b19b-4348-bdf6-4a5fe79a0318`
- **Data da coleta:** `2026-12-30` (horário de Brasília / UTC `2026-12-31`)
- **Total de coleções raiz:** `17`
- **Total de documentos (raiz):** `66.630`

---

## 1. Coleções Raiz

| Coleção | Documentos | Participação | Frescor (mais recente / amostra UTC) |
| :--- | ---: | ---: | :--- |
| `store_sku_index` | 63.396 | 95.15% | `2026-12-30T16:19:55.013Z` |
| `usage_batches` | 1.594 | 2.39% | `sample:no_ts` |
| `global_products_catalog` | 914 | 1.37% | `2026-12-30T16:20:58.294Z` |
| `product_taxonomy` | 308 | 0.46% | `2026-12-30T13:47:33.700Z` |
| `api_telemetry_daily` | 159 | 0.24% | `2026-12-31T02:13:04.956Z` |
| `pipeline_runs` | 146 | 0.22% | `sample:no_ts` |
| `bluesoft_cosmos_sandbox` | 46 | 0.07% | `sample:no_ts` |
| `discovery_catalog` | 12 | 0.02% | `2026-12-29T20:11:11.919Z` |
| `pipeline_jobs` | 11 | 0.02% | `2026-12-30T14:36:06.148Z` |
| `config` | 10 | 0.02% | `2026-12-31T02:15:04.620Z` |
| `amazon_recomenda_categories` | 8 | 0.01% | `2026-12-30T05:25:55.051Z` |
| `users` | 8 | 0.01% | `2026-12-31T01:26:45.523Z` |
| `inbound_email_receipts` | 7 | 0.01% | `2026-12-29T17:39:04.838Z` |
| `store_category_trees` | 5 | 0.01% | `2026-12-30T16:20:53.373Z` |
| `admin_users` | 3 | 0.00% | `2026-12-23T17:14:02.535Z` |
| `ai_prompt_registry` | 2 | 0.00% | `2026-12-22T16:57:54.713Z` |
| `marketing_campaigns` | 1 | 0.00% | `2026-12-29T20:08:42.382Z` |

---

## 2. Observações Principais

- **Concentração de volume:** `store_sku_index` representa **95.1%** de todos os documentos raiz do banco (`63.396` de `66.630`), seguido por `usage_batches` (`1.594`) e `global_products_catalog` (`914`).
- **Coleções sem timestamp padrão (`sample:no_ts`):** `usage_batches`, `pipeline_runs` e `bluesoft_cosmos_sandbox` não possuem os campos verificados pelo script (`updated_at`, `last_seen_at`, `updatedAt`, `created_at`, `createdAt`, `timestamp`).
- **Atividade mais recente:** `config`, `api_telemetry_daily` e `users` registraram escrita recente em `2026-12-31` (UTC).
- **Escopo:** o levantamento cobre apenas coleções raiz; subcoleções (por exemplo, dentro de `users`) não entram nessa contagem.
