# CLAUDE.md

This file provides guidance to Claude Code when working with code in this repository.

## What this repo is

**NAIC Alerts Dashboard** — a Next.js 14 app deployed at `https://tracker.bridgewayanalytics.com` with two main table pages:

1. **Alerts** (`/alerts`) — displays structured alerts from `alerts/alerts_table.jsonl` in S3
2. **Document Extractions** (`/document-extractions`) — displays document extraction results from `alerts/document_extractions_table.jsonl` in S3

Both tables support dynamic columns (from DynamoDB), filtering, re-evaluation via ECS rerun tasks, amber inline result rows with Accept/Discard, and an **ingest gate** for approving/rejecting rows for the newsreel knowledge base.

Writes to S3 JSONL files happen on: Accept/Discard (rerun), and Approve/Reject (ingest gate).

Auth0 protects all pages — unauthenticated users are redirected to login.

## Commands

```bash
npm run dev          # Start Next.js dev server (http://localhost:3000)
npm run build        # Production build
npm run lint         # ESLint
npm run test         # Vitest (single run)
npm run test:watch   # Vitest (watch mode)
```

Tests live alongside source files as `*.test.ts` in `src/`. Vitest uses the `@` path alias mapped to `src/`.

## Deploy

```bash
AWS_PROFILE=bridgeway ./scripts/deploy.sh
```

Builds a **linux/amd64** Docker image (the build script sets `--platform linux/amd64` — do not add it manually), pushes to ECR, runs `terraform apply`, and force-deploys the ECS service.

**Do NOT add `--no-cache` to the docker build command** — it makes builds ~10x slower by skipping the npm install cache layer.

AWS SSO profile: `bridgeway`. Run `aws sso login --profile bridgeway` if credentials expire.

Deploy script flags:
- `--tag <tag>` — Custom image tag (default: latest)
- `--skip-build` — Skip Docker build, just push existing image
- `--skip-terraform` — Skip terraform, just redeploy ECS

## Architecture

### Data flow

**Alerts:**
1. **S3** (`alerts/alerts_table.jsonl`) → read by `/api/alerts` (60s in-memory cache)
2. **S3** (`alerts/eval_results_table.jsonl`) → read by `/api/eval` (no cache); map of `eval_row_key → eval result` (key = `agent_call_id` for single-row runs; `agent_call_id|library_item_url` for sibling rows)
3. **DynamoDB** (`chatkit_production_config`, key `chat:web-tracking-agent`) → `output_json_schema` + `output_requested_values` drive dynamic column order + labels via `/api/schema`
4. **`AlertsTable` component** derives columns from the schema API response (falls back to deriving columns from data keys if unavailable)
5. **Re-evaluate flow** → ECS RunTask → poll → inline amber result row → Accept patches S3 / Discard deletes result
6. **QA eval flow** → `POST /api/eval` → ECS RunTask → poll `/api/eval/[taskId]` → on complete, refetch `/api/eval` → score badge appears in Actions cell; click to expand field-by-field scores

**Document Extractions:**
1. **S3** (`alerts/document_extractions_table.jsonl`) → read by `/api/document-extractions` (60s in-memory cache via `lib/doc-extractions-cache.ts`)
2. **S3** (`alerts/doc_eval_results_table.jsonl`) → read by `/api/eval/documents`; map keyed by `eval_row_key || agent_call_id`. `eval_row_key` format: `doc_extraction_id|url_filename|discriminator`. In `DocExtractionsTable`, `getEvalForRow(row, evalResults)` resolves the key using multiple fallbacks: direct `eval_row_key`, composite keys with std_id/title/official_title/number, prefix scan for `callId|*`, then bare `callId`.
3. **DynamoDB** (`chatkit_production_config`, key `chat:document-data-extraction`) → `output_json_schema` + `output_requested_values` drive dynamic column order + labels via `/api/doc-schema`
4. **`DocExtractionsTable` component** — mirrors AlertsTable; `DOC_IDENTITY_COLS` (`library_item_title`, `library_item_url`, `library_item_file_name`, `source_url`) always shown first; no sticky data columns
5. **Re-evaluate flow** → `POST /api/doc-rerun` → ECS RunTask → poll `/api/doc-rerun/[taskId]` → inline amber result row → Accept patches `document_extractions_table.jsonl` / Discard deletes result
6. **Doc QA eval flow** → `POST /api/eval/documents` → ECS RunTask → poll `/api/eval/documents/[taskId]` → on complete, refetch `/api/eval/documents` → violet QA score row appears below each data row

### API routes (`src/app/api/`)

| Route | Method | Purpose |
|-------|--------|---------|
| `/api/alerts` | GET | Reads `alerts_table.jsonl` from S3, applies filters (targetId, alertType, startDate, endDate, q), returns rows. 60s in-memory cache. |
| `/api/schema` | GET | Reads `output_json_schema` + `output_requested_values` from DynamoDB (`chat:web-tracking-agent`). Returns `{ columns, labels }`. Drills into `alerts.items` if schema has alerts array wrapper. Falls back to instructions fenced block. |
| `/api/config` | GET | Returns current agent config hash + model name from DynamoDB (used by rerun modal). |
| `/api/rerun` | POST | Starts ECS Fargate task with `RERUN_RUN_ID` + `RERUN_TARGET_ID` env overrides. Returns `{ taskArn }`. |
| `/api/rerun/[taskId]` | GET | Polls ECS task status. When stopped + exit 0, fetches result from S3 `alerts/reruns/<run_id>/<target_id>/result.json`. **ECS DescribeTasks has ~1h retention after task stops** — if the task isn't found, falls back to reading S3 and returning `{status: "complete", result}` so the dashboard's auto-accept flow still works when the browser tab was closed during polling. |
| `/api/rerun/accept` | POST | Patches `alerts_table.jsonl` in S3 (replaces rows for run_id+target_id with rerun rows). Always preserves `run_timestamp`, `agent_call_id`, `alert_date_time`, and `run_id` from the original row (`run_id` is in `alwaysPreserve` so `html_fetcher.py` can reconstruct the correct S3 path for QA eval). Conditionally preserves `target_id` and `source_url` when missing from the rerun row. Busts cache. |
| `/api/rerun/discard` | POST | Deletes rerun result from S3. |
| `/api/snapshot` | GET | Proxies before/after HTML snapshots from S3 for download. Safety check: path must start with `pages/` and end with `.html`. |
| `/api/pages` | GET | Returns list of tracked pages (id + name) for the filter dropdown. |
| `/api/document-extractions` | GET | Reads `document_extractions_table.jsonl` from S3, applies filters, returns rows. 60s in-memory cache. |
| `/api/doc-schema` | GET | Reads `output_json_schema` + `output_requested_values` from DynamoDB (`chat:document-data-extraction`). Unwraps single-property array wrapper if present. Filters out labels containing `, report`. |
| `/api/doc-rerun` | POST | Starts ECS rerun task for document extractions. Body: `{run_id, target_id, library_item_url?}`. When `library_item_url` is provided, forwards it as `RERUN_LIBRARY_ITEM_URL` so `spike.py` only re-extracts that one document and writes to a per-URL S3 key. Returns `{ taskArn }`. |
| `/api/doc-rerun/[taskId]` | GET | Polls ECS task. Query params include `library_item_url` for per-document result lookup. Reads from `alerts/reruns/<run_id>/<target_id>/doc_<sha256(url)[:16]>.json` when URL is provided, else `result.json`. **Tail-race retry:** when ECS reports STOPPED but the S3 PUT hasn't landed yet, returns `status: "running"` so the dashboard keeps polling instead of surfacing a terminal "no result found" error. Has the same ECS-retention S3 fallback as `/api/rerun/[taskId]`. |
| `/api/doc-rerun/accept` | POST | Patches `document_extractions_table.jsonl`. When `library_item_url` is provided, replaces only rows matching that URL instead of all rows for the (run_id, target_id). Reads from the same per-URL key the poll route uses. Busts doc cache. |
| `/api/doc-rerun/discard` | POST | Deletes doc rerun result from S3. Honors `library_item_url` to delete the per-URL key. |
| `/api/presigned-url` | GET | Generates presigned S3 GET URL for a recording or transcript file. Query param: `key`. Redirects (302) to the presigned URL (1-hour expiry). |
| `/api/ingest/approve-transcript` | POST | Generates presigned URL for `transcript_s3_key`, calls `POST /internal/documents/ingest`. Returns 502 with `{error, upstream_status, upstream_body}` on upstream non-2xx. Mirrors `approve-document` for the three-way response contract (`processing` / `ready` / `duplicate`) and audit logging. Only patches `ingest_status: "approved"` on `namespace === "newsreel-generation:ART"` AND non-duplicate. Allowed namespaces mirror `approve-document`. Body: `{ agent_call_id, namespace? }`. |
| `/api/ingest/approve-document` | POST | **Proxies remote documents through S3 before ingest** — naic.org's WAF returns 403 for the ChatKit backend's httpx client, so the route downloads the PDF itself with a `curl/8.5.0` UA, caches it at `s3://<bubble_artifact_bucket>/ingest-cache/<sha256(url)[:16]>/<clamped-filename>` (HEAD check before re-download, 120-char filename cap), then hands ChatKit a 30-min presigned S3 URL. Returns 502 on proxy fetch failure OR upstream non-2xx with full error detail. **Sibling-aware doc lookup** — the `library_item_title` read from `document_extractions_table.jsonl` matches on `(agent_call_id, library_item_url)`, not `agent_call_id` alone; previously the first-match loop grabbed sibling #1's title for every sibling click (caused 2026-12-01 bug where every PDF in call 637696a9 was submitted with title "2025 Accident & Health"). **Response status handling** — the upstream returns one of `processing` (new doc queued), `ready` (same content already indexed in the requested namespace), or `duplicate` (same content already indexed in a DIFFERENT namespace — backend leaves it there and returns `{namespace, document_id, title, detail}`). Row-level `ingest_status: "approved"` is only stamped when `namespace === "newsreel-generation:ART"` AND `status !== "duplicate"` (regression-stacked: namespace gate added 2026-11-30, duplicate gate added 2026-12-02 after a doc was stamped for Newsreel while the backend had routed it to `ba:International Guidelines`). Response includes `{status, document_id, existing_namespace?, existing_title?, detail?}` so the modal can render `⚠ Already in <other ns>` instead of `✓ Added`. Audit log line (`[/api/ingest/approve-document] OK <json>`) emits `agent_call_id`, `library_item_url`, `requested_namespace`, `ingest_status`, `document_id`, `existing_namespace` per submission — backend requested this on 2026-12-02 because their request logs are 7-day; ours are not. Allowed namespaces — live backend list confirmed 2026-11-30: `newsreel-generation:ART`, `naic-proceedings`, `ba:NAIC Guidelines`, `ba:International Guidelines`, `ba:Rating Agencies`, `ba:chronicles`, `ba:newsreels`. Body: `{ agent_call_id, library_item_url, namespace? }`. |
| `/api/ingest/reject` | POST | Patches row to `ingest_status: "rejected"`. Body: `{ table: "alerts"|"docs", agent_call_id, library_item_url? }`. |
| `/api/ingest/manual-document-url` | POST | Direct one-off URL ingest — no row created. Body: `{ url, filename }`. |
| `/api/ingest/upload-transcript-url` | POST | Returns presigned S3 PUT URL for manual transcript file upload. Body: `{ agent_call_id, filename }`. Returns `{ upload_url, s3_key }`. |
| `/api/ingest/trigger-manual-chunk` | POST | Legacy — starts ECS task in `MANUAL_CHUNK` mode. No longer called from the dashboard (chunking removed). Body: `{ agent_call_id, transcript_s3_key }`. |
| `/api/bubble/sync` | GET | Returns `bubble_action` preview for a given `agent_call_id` (query param). Used by modal before confirm. |
| `/api/bubble/sync` | POST | Runs `syncAlert()` in-process via `src/lib/bubble-sync-eidarix.ts` (no Lambda intermediary). Stamps `bubble_sync_status: "syncing"` optimistically for full-sequence calls, then `"synced"` or `"error"` on completion. `action` values: `"all"` (full sequence), `"agenda_items"`, `"library_item"`, `"event"`. Body: `{ agent_call_id, action?, skip_validation? }`. Returns `{ ok, bubble_library_item_id?, bubble_event_id?, eidarix_agenda_item_ids? }`. |
| `/api/bubble/validate` | GET | Pre-flight resolution check for the Content Gate: parallel lookups of org names, chronicle topic names, library item type, and calendar item type. Returns `{ valid, issues: [{ field, message, unresolved, severity }] }`. Rendered in `ValidationBanner` at the top of the modal, **except** Chronicle Topics issues — the modal suppresses those from the banner and renders them per-agenda-item instead. |
| `/api/bubble/record` | GET | Fetches current field values from Bubble for a given `agent_call_id` and `object_type` (`calendaritem` or `libraryitem`). Searches Bubble using `match_search` from `bubble_action`. Returns `{ found, id, fields }`. Used by `ContentGateModal` to populate the UPDATE view with current Bubble values alongside the proposed changes. **Optional `library_item_url` query param** (added 2026-12-08 for the multi-doc Content Gate) scopes the row lookup to a specific sibling — required when N library-item siblings share one `agent_call_id`, since without it `rows.find(r.agent_call_id === …)` returns whichever sibling is first in the JSONL and the wrong `library_item_preview.match_search` drives the Bubble lookup. |
| `/api/bubble/options` | GET | Returns `{ options: [{ id, name }] }` for `type=organization\|chronicletopic\|libraryitemtype\|calendaritemtype`. 10-min in-memory cache. Powers the `SearchableCombobox` dropdowns in the Content Gate. Orgs and chronicle topics are scoped to `CONTENT_SPACE_ID`; types use the versioned URL (no space constraint). |
| `/api/alerts/patch-row` | PATCH | Patches fields on alert rows. Body: `{ agent_call_id, library_item_url?, fields }`. Without `library_item_url` the match fans out to every sibling sharing the call — appropriate for genuinely shared fields (`bubble_event_id`, `bubble_sync_status`). Pass `library_item_url` to scope the write to one specific sibling — required for per-row state like `alert_type` (Mark irrelevant / Mark relevant) and sibling-specific Bubble IDs. Before 2026-11-30 the route silently fanned out, so Mark irrelevant on one row of a group flipped every sibling's `alert_type`. |
| `/api/content-gate/draft` | GET | Returns `{ draft }` (the stored autosave snapshot) or `{ draft: null }`. Query: `agent_call_id`, `library_item_url?`. Backed by per-sibling S3 objects at `s3://<bucket>/content_gate_drafts/<agent_call_id>/<sha256(url)[:16]>.json` (or `__no_url__.json` when the sibling has no URL). |
| `/api/content-gate/draft` | POST | Upserts the autosave payload. Body: `{ agent_call_id, library_item_url?, draft: { lib_edits, event_edits, agenda_item_edits, deleted_new_indices, deleted_existing_indices } }`. Modal debounces calls to one every 1 s after the last edit; a second unmount-triggered flush (`keepalive: true`) runs synchronously on close so sub-second edits still persist. |
| `/api/content-gate/draft` | DELETE | Idempotently removes the sibling's draft. Called automatically when the modal detects every applicable section (`agenda_items`, `library_item`, `event`) has reached `done`. Also called when the user reverts to an empty edit state. Body: `{ agent_call_id, library_item_url? }`. |
| `/api/content-gate/drafts` | GET | Returns `{ agent_call_ids: string[] }` — distinct `agent_call_id`s with at least one draft file. Drives the amber "✎ Editing" badge in the AlertsTable Actions cell. 30 s in-memory cache; busted on any POST/DELETE to `/api/content-gate/draft`. |
| `/api/eval` | GET | Returns `{ results: Record<eval_row_key, EvalResult> }` from `alerts/eval_results_table.jsonl`. Key is `agent_call_id` for single-row runs; `agent_call_id|library_item_url` for sibling rows. Each entry has `eval_scores`, `eval_timestamp`, `eval_run_id`. |
| `/api/eval` | POST | Fires ECS RunTask with CMD override `["python", "-m", "eval.run_eval", "--agent-call-ids", "<id>"]`. Body: `{ agent_call_id }`. Returns `{ taskId }`. |
| `/api/eval` | DELETE | Removes all eval results for a given `agent_call_id` (exact match + `agent_call_id|*` sibling entries) from `eval_results_table.jsonl`. Body: `{ agent_call_id }`. |
| `/api/eval/[taskId]` | GET | Polls ECS task status. Returns `{ status: "running" | "complete" | "failed" | "error" }`. No S3 result fetch — eval results are written directly to JSONL by the eval script. |
| `/api/eval/documents` | GET | Returns `{ results: Record<eval_row_key, DocEvalResult> }` from `alerts/doc_eval_results_table.jsonl`. Key is `eval_row_key` when present on the row, otherwise falls back to `agent_call_id`. |
| `/api/eval/documents` | POST | Fires ECS RunTask with CMD override `["python", "-m", "eval.run_doc_eval", "--agent-call-ids", "<id>"]`. Body: `{ agent_call_id }`. Returns `{ taskId }`. |
| `/api/eval/documents` | DELETE | Removes eval results for a given `agent_call_id` from `doc_eval_results_table.jsonl`. Body: `{ agent_call_id }`. |
| `/api/eval/documents/[taskId]` | GET | Polls ECS task status for document eval runs. Same response shape as `/api/eval/[taskId]`. |
| `/api/eval/documents/report` | GET | Returns `{ report: DocScoreReport | null }` from `alerts/doc_eval_score_report.json`. No cache. Written by `eval/doc_score_reporter.py` after each doc eval run. |

### Auth0 integration

- **Middleware** (`src/middleware.ts`): Checks `__session` / `__session.0` (chunked) cookies. Protects all routes except `/auth/*`, `/_next/*`, `/api/*`, static assets. Auth failure redirects to `/auth/login?returnTo=<pathname>`.
- **Auth0 client** (`src/lib/auth0.ts`): `Auth0Client` from `@auth0/nextjs-auth0/server`.
- **Auth routes**: `/auth/login`, `/auth/logout`, `/auth/callback` — handled by Auth0 SDK via `src/app/auth/[auth0]/route.ts`.
- **Env vars**: `AUTH0_SECRET`, `AUTH0_DOMAIN`, `AUTH0_CLIENT_ID`, `AUTH0_CLIENT_SECRET`, `APP_BASE_URL` (or `AUTH0_BASE_URL`). Auth0 is disabled if any var is missing.
- **Auth0 tenant**: `dev-dwy0013t.us.auth0.com`
- **Callback URL**: `https://tracker.bridgewayanalytics.com/auth/callback` must be in Auth0 allowed callback URLs.

### Key components

**`src/app/alerts/`:**
- **`AlertsTable.tsx`** — main table component. Dynamic columns + human-readable labels. Sticky "Call ID" column shows last 8 chars of `agent_call_id`. Re-evaluate button → confirmation modal → ECS task → group-based amber result rows (`RerunResultGroup`). Fixed columns at the right: **Recording** (presigned mp3 link), **Transcript** (presigned txt link + manual upload button), **Chunks** (chunked transcript view). Actions cell: **Re-evaluate** button + **Content Gate** button (opens `ContentGateModal` — shown on ALL rows except non-applicable types) + **✓ Complete** badge (when all Bubble IDs stamped and transcript approved) + **Mark irrelevant / Mark relevant** toggle + **QA spinner** (when QA auto-runs after re-evaluate). `recording_s3_key`, `transcript_s3_key`, `transcript_chunks_s3_key`, `manual_transcript_s3_key`, `ingest_status`, `bubble_action`, `bubble_sync_status` are in `METADATA_COLS` (not shown as data columns). Props: `rows`, `onAccepted`, `schemaVersion`, `hasQaScoreFilter`. **Scroll:** table container uses `overflow-auto hide-bottom-scrollbar` (trackpad horizontal swipe works); top scrollbar div (`topRef`) is synced via `onScroll` events — do NOT change the table container to `overflowX: hidden` or trackpad scrolling breaks. **Row numbers:** stable descending numbers based on full unfiltered `rows` array (`alertRowIndexMap = useMemo(() => new Map(rows.map((r,i) => [r,i])), [rows])`); do not reset when filters are applied. **URL columns:** all `_url` fields display the full hyperlink text (not "Link"); semicolon-separated URLs split into individual `<a>` tags.
- **`page.tsx`** — alerts page container. Filter bar with: target page dropdown, alert type dropdown (includes **"Has QA Score"** as a sentinel option `__qa__` — filters client-side via `hasQaScoreFilter` prop, not sent to server), date range, free-text search, **Apply Filters** button, **Clear Filters** button, **"Show not relevant" checkbox** (default off — hides rows where `alert_type` contains "not relevant"; Clear Filters resets it to off). Does NOT render its own row-count summary above the table — `AlertsTable`'s built-in pagination widget (`"X rows · Page N / M  ← Prev  Next →"`) is the single source of row count + pagination display.

**`src/app/document-extractions/`:**
- **`DocExtractionsTable.tsx`** — mirrors AlertsTable. Dynamic columns from `/api/doc-schema`. First sticky column is a **row number** (`#`, width 44px), then **Actions** (Re-evaluate + QA spinner), then **Extraction ID** (last 8 chars of `agent_call_id`). `DOC_IDENTITY_COLS = ["library_item_title", "library_item_url", "library_item_file_name", "source_url"]` always shown first. No sticky data columns. Group-based rerun UI — **accepting a re-evaluated row automatically triggers QA** (`startQa(callId)` called in `onAccept`, same as AlertsTable). New fixed **Knowledge Base** column at the right (`IngestGateCell` — approve/reject for document ingest). `ingest_status` is in `METADATA_COLS` (not shown as a data column). **QA infrastructure** (mirrors alerts QA): `evalResults` fetched from `GET /api/eval/documents` on mount; `qaRunning` Map tracks in-flight ECS tasks polled every 5s via `/api/eval/documents/[taskId]`; `localStorage` key `doc_qaRunning` persists in-flight tasks across reloads. No "Run QA" button on rows — QA is triggered automatically when a re-evaluate is accepted. **Auto-QA queue** (`pendingQaTriggers` array): rerun completions append to the queue; a `useEffect` drains it and fires one `startQa` per entry. Previously a single-value state was dropping triggers when multiple reruns completed in the same React batch. Auto-QA always fires on accept — the prior `hasExistingQa` gate was removed because it dropped QA on rows that had no prior eval OR when `evalResults` hadn't finished loading at click-time. **QA complete → refetch both** (`evalResults` via `evalVersion++` AND rows via `onAccepted?.()`) so the row's freshly-stamped `eval_row_key` (written by `eval/doc_result_store` at QA-write-time) arrives on the same tick as the new eval entry and `getEvalForRow` resolves on its primary direct-key path without a manual refresh. Actions cell shows a **QA Running…** spinner while QA is in flight. `DocQaScoreRow` (violet background) rendered below each data row when eval result exists, showing score (`correct/total`), `Evaluated: [timestamp]` label, and **"Re-run QA"** link (the only manual QA trigger). Props `hasQaScoreFilter` and `hasImperfectQaFilter` control client-side QA filtering applied before render (`displayedRows`). **Row numbers:** stable descending, based on full unfiltered `rows` array (`rowIndexMap`); do not reset on filter. **Pagination:** 50 rows/page; controls rendered **above** the table (not below — table uses internal scroll so below-table content is never visible). **URL columns:** all `_url` fields display full hyperlink text; semicolon-separated URLs split into individual `<a>` tags. **Actions cell:** shows `Re-eval: [time]` when `last_rerun_at` is present (stamped on accept), otherwise `run_timestamp`. **`data_extraction_datetime` is immutable:** treated as unchanged in the rerun preview (`IMMUTABLE_COLS` set) and always copied from the original row in `doc-rerun/accept/route.ts` — never reflects the re-evaluation time. `/api/doc-rerun/accept` also stamps `last_rerun_at` on accepted rows.
- **`page.tsx`** — document extractions page container. Filter bar includes: Page dropdown, **Organization** dropdown (client-side, derived from all API rows), **Document Type** dropdown (client-side), date range, search. QA toggle buttons: **"Has QA Score"** (violet) and **"Imperfect QA Only"** (amber) — mutually exclusive, passed as props to `DocExtractionsTable`. Clear button shows active filter count. Org and doc type filtering applied client-side after API fetch so dropdown options always reflect the full result set. **Score report banner** (`ScoreBanner`) appears between the filter bar and the table when `alerts/doc_eval_score_report.json` is present in S3 (fetched from `/api/eval/documents/report` on mount). Always shows: overall accuracy %, correct/total score counts, row count, field count, last-updated relative time. **By-field table** collapsed by default, expanded on click — shows all fields sorted ascending (weakest first) with a progress bar, accuracy %, and C/~P/I counts. Color thresholds: green ≥ 90%, amber ≥ 70%, red < 70%. Does NOT render its own row-count summary above the table — `DocExtractionsTable`'s built-in pagination widget is the single source.

**`src/lib/`:**
- **`alerts-cache.ts`** — in-memory cache for alerts (60s TTL)
- **`doc-extractions-cache.ts`** — shared in-memory cache module for document extractions (`getDocExtractionsCache`, `setDocExtractionsCache`, `bustDocExtractionsCache`, `CACHE_TTL = 60_000`). Used by both the GET route and accept route to bust the same in-process cache.
- **`chatkit-api-key.ts`** — SSM helper for `CHATKIT_INTERNAL_API_KEY`. Reads from env first, then SSM param `/web-change-tracker/prod/chatkit_internal_api_key`. Used by ingest approval routes.
- **`patch-jsonl.ts`** — `patchJsonlRows()`: downloads a JSONL file from S3, patches all matching rows in-place, re-uploads. Used by ingest approve/reject routes.
- **`format-datetime.ts`** — `formatLongDateTime(iso)` returns `"November 30th, 9:41 AM"` (Eastern, ordinal suffix; `", 2025"` year segment inserted only when year differs from current). `isLongDateTimeCol(col)` returns true for the explicit datetime column names (`alert_date_time`, `alert_date_time_et`, `alert_datetime_et`, `data_extraction_datetime`, `data_extraction_date_time`) plus a defensive suffix-based fallback (any `_date_time` / `_datetime` ending), excluding `event_*` and `meeting_*` which carry user-authored strings. Imported by both `AlertsTable.CellValue` and `DocExtractionsTable.CellValue`.
- **`auth0.ts`** — Auth0 client instance

**`src/components/`:**
- **`IngestGateCell.tsx`** — Shared ingest gate UI cell. Shows status badge (Pending/Approved/Rejected) with Approve | Reject action buttons and optimistic local state updates. Used by `DocExtractionsTable`.
- **`ContentGateModal.tsx`** — Unified publishing modal: writes to Bubble (Eidarix) and ingests to the Newsreel Knowledge Base from a single UI. Full technical reference: `src/components/docs/content-gate.md`.

  **Multi-doc library cards (Phase 2 — 2026-12-08):** consolidated sibling groups with N distinct library-item documents render as N stacked library cards. `AlertsTable.getLibrarySiblings(cgSiblings)` dedups (same-generation `<X> Agenda` + `<X> Agenda & Materials` collapses to A&M; mixed generations kept) and orders by `run_timestamp` desc, flowing as `librarySiblings: AlertRow[]` into the modal. The modal body is split into a shared shell (event, validation, transcript KB, aggregated state) and a nested module-level `<LibraryItemAndAgendaCard>` component rendered once per sibling: `libraryCards.map(sibRow => <LibraryItemAndAgendaCard key={urlKey(sibRow)} sibRow={…} />)`. React's `key` boundary gives each card its own hooks — independent `libEdits`, `libItemDeleted`, `deletedNew/ExistingIndices`, `agendaItemEdits`, `libRecord`, `docExtractionRows`, `kbIngestState`, `sections`, draft load/autosave/flush. The card scopes every API call by `library_item_url`: `/api/bubble/record?…&library_item_url=Y`, `/api/bubble/sync` body `{…, library_item_url}`, `/api/alerts/patch-row` body `{…, library_item_url}`, `/api/content-gate/draft?…&library_item_url=Y` (slug: `content_gate_drafts/<call_id>/<sha256(url)[:16]>.json`). Child → parent via memoised callbacks: `onLibIdStamped(url, libId)` / `onTopicsStamped(url, topics)` / `onLibSectionChanged(url, which, state)` / `onFieldPatchedSibling(url, fields)` / `openValidationPopup(popup)`. Modal keeps `libIdsByUrl`, `topicsByUrl`, `libSectionsByUrl`. `handlePublishEvent` reads `libSectionsByUrl` via `anyLibNotDone()` to gate the event publish until every sibling's `library_item === done`, and payloads `unionedTopics` (union of per-sibling `topicsByUrl`) as the event's Chronicle Topics. **Render:** first card expanded (`defaultExpanded={idx === 0}`); rest collapse into `<details>` with `[status dot] [title] [NEW/UPDATE badge]` summaries. **Single-sibling case (`libraryCards.length === 1`) renders inline — no `<details>` wrapper — so pre-refactor rows stay pixel-identical.** Full architecture: `src/components/docs/content-gate.md` → §11a "Multi-doc library cards" + §12 state split.

  **Sections (in creation-dependency order):**
  1. **Create Agenda Items** — one card per new agenda item: editable title input + searchable multi-select chronicle-topic dropdown (`SearchableCombobox`) + × remove button. Must complete before Library Item step.
  2. **Library Item (Bubble)** — 3-column field table (Agent Field | Bubble Field | Value). Reference fields are backed by comboboxes: `Type` (single, from `libraryitemtype`), `Organizations` (multi, from `organization`), `Chronicle Topics` (multi, from `chronicletopic`). Footer has two buttons: **Create/Update in Bubble** (primary) and **Add to Library Vector Store ▼** (dropdown — currently just "Newsreel Knowledge Base", future-extensible).
  3. **Calendar Event (Bubble)** — same 3-column table + comboboxes; blocked until Library Item done when lib action is present.
  4. **Standalone vector-store section** — renders only when a row has `transcript_s3_key` or a valid `library_item_url` AND no library item action to attach to.

  **Reference-data loading:** on open, hits `/api/bubble/options?type=X` four times in parallel (orgs, topics, libtype, caltype). Options come back from a 10-min in-process cache in the API route.

  **Field label resolution:** `/api/schema` labels (human-readable from `output_requested_values`) are used for the Agent Field column; `AGENT_FIELD_LABEL_FALLBACKS` covers internal/derived fields not in the agent schema.

  **Date derivation (library item):** `deriveLibraryItemDate()` computes the Date value from the library item type: Agenda & Materials / RFC / Effective → `event_start_date_time`; Publication → doc extraction `date_published`. Shown as default; user can override. Injected into `libEdits["Date"]` before sync if not touched.

  **Library item date priority (executor):** `bubble-sync-eidarix.ts` picks the date to send to `wf/create-library-item/` in this order: `row.event_start_date_time` (slice 0-10) → `event_preview.start_datetime` (slice 0-10) → `field_ids["date_date"]` (ISO, authoritative — this is what the modal renders in the Date row of the field table) → `field_ids["date"]` (human-string fallback, often `date_published` which is wrong for Agenda/RFC/Effective). The `date` → `date_date` swap on 2026-11-20 fixed a case where the POST sent the publication date (`2026-11-19`) instead of the meeting date (`2026-12-14`) because the human-string `date` field had priority. Do not flip these back — the modal's authoritative display value is `field_ids["date_date"]`, and the sync must match.

  **Sync execution:** `/api/bubble/sync` runs `syncAlert()` from `src/lib/bubble-sync-eidarix.ts` **in-process** inside the dashboard ECS task — no Lambda, no polling, no ECS RunTask. Each step (`agenda_items`, `library_item`, `event`) stamps its resulting Bubble ID on the row via `/api/alerts/patch-row` after success.

  **Pre- and post-write snapshots:** every PATCH against an existing Bubble record is bracketed by `snapshotBubbleRecord(type, id, base?, phase)` calls — one with `phase="pre"` before the PATCH, one with `phase="post"` after a successful PATCH. Both GET the live body and log it to `/ecs/naic-dashboard` under `[bubble-sync][SNAPSHOT-pre]` / `[bubble-sync][SNAPSHOT-post]`. Hooked at the three UPDATE sites (`calendaritem`, `libraryitem`, `agendaitem`). The pre/post pair gives a full audit trail — a reverter can PATCH the pre-state back if a sync needs to be undone. Recovery recipe: filter the log group for `SNAPSHOT-(pre|post).*<type>/<id>`; retention ~30d. **Out-of-band CLI writes must use `scripts/bubble_safe_write.py`** (Python wrapper that snapshots pre/post to `s3://<CHANGELOG_BUCKET>/snapshots/bubble/<type>/<id>/<utc-iso>_<phase>.json` before any PATCH/DELETE) — the Nov 10 incident happened because `curl -X PATCH` ran outside this safeguard. The Python `bubble/bubble_sync.py` executor does **not** currently snapshot; add the same safeguard there if it's ever rewired to a live flow.

  **Topic name matching:** `lookupTopicWithArticle(nameMap, rawName)` applies six uniqueness-gated probes to handle agent/Bubble topic-name drift — exact normalized (NBSP-safe), leading-article toggle (`"The Foo"` ↔ `"Foo"`), unique prefix with separator (catches agent truncation like `"LSTs"` → Bubble `"LSTs & Macroprudential Risks"`), unique word-boundary suffix (catches dropped leading qualifier like `"RBC Covariance…"` → `"Life RBC Covariance…"`), and unique agent-superset-of-Bubble (catches agent extension like `"ALM Derivatives & Derivative Wrapped Investments"` → Bubble `"ALM Derivatives"`). Duplicated across the server executor and client modal. Ambiguous drift falls through to the "not found" warning rather than silently matching the wrong topic. Full mechanics in `src/components/docs/content-gate.md` → "Topic name matching".

  **Structured event metrics:** `bubble-sync-eidarix.ts::smetric(event, data)` emits `[METRIC] <event> {…json…}` lines at regression-prone paths (`sync_error`, `patch_failed`, `agenda_item_not_found`, `patch_fallback_to_create`, `topic_fallback_used`, `topic_not_found`, `org_not_found`). `dashboard/infra/terraform/cloudwatch.tf` provisions one `aws_cloudwatch_log_metric_filter` per event in namespace `NaicDashboard/BubbleSync`. A rate drift shows up as a CloudWatch time series before a user complains. Alarm wiring is pending — attach via console once baselines settle, using the pipeline-side pattern in `infra/terraform/cloudwatch.tf` as a template.

  **Title overlay from doc extraction:** the classifier's `enrich_with_doc_extraction()` overlays `library_item_preview.title`, `fields["Name"]`, and `field_ids[LI.NAME]` from the doc-extraction row's `library_item_title` whenever a matching extraction exists. Applies to CREATE and UPDATE paths. Does NOT touch `match_search.title` (that's keyed on what Bubble already has). Modal badges the field as `doc_extraction` when the overlay applies, `web_tracking` otherwise, so the UI reflects which agent actually produced the displayed title.

  **Type overlay from doc extraction:** same pattern — `enrich_with_doc_extraction()` overlays `library_item_preview.type` + `fields["Type"]` + `fields["Doc Type"]` from `document_type`. The classifier's `_LIBRARY_ITEM_TYPE[alert_type]` lookup falls over on new alert_type variants and would send the wrong type to Bubble; doc agent actually read the PDF so it wins. Modal Type field badges as `doc_extraction` when the overlay applies. Executor's `LIB_TYPE_ALIASES` maps the common agent typo `"Proposed Guidelines & Support Materials"` → `"Proposed Guidance & Support Materials"` so the misspelling never reaches Bubble.

  **Library item type resolution + inline warning:** `resolveLibraryItemType(typeName)` returns `{id, canonical, matchedAs}` with four outcomes: `"exact"`, `"alias"` (lowercased typeName hit `LIB_TYPE_ALIASES`), `"fuzzy"` (≥70% word-token overlap with a Bubble title — safety net for typos the alias table doesn't cover), or `null`. `validateSyncPlan()` returns the alias/fuzzy cases as **warnings** with `canonical` set to the Bubble title that will actually publish. Modal filters Library Item Type out of the top `ValidationBanner` and surfaces an inline warning strip on the Library Item card showing agent value → fallback, plus swaps the Type combobox to the canonical name so display matches what will land in Bubble. Full mechanics in `src/components/docs/content-gate.md` → "Library item type resolution + inline warning".

  **Sibling-row stamp scoping:** `patchRow(rows, agentCallId, fields, libraryItemUrl?)` in the executor scopes sync stamps by `library_item_url`. Sibling rows share `agent_call_id` but have distinct URLs (per the `5fb4b4e` fan-out fix) — without the URL scope, publishing one sibling's library item would mark every sibling "✓ Complete". All three call sites (agenda_items action, main completion, error path) pass the executor's resolved `libraryItemUrl`.

  **Agenda item lookup for Existing/Updated status:** `findAgendaItemByTitle()` checks exact match on `title` / `BA title` / `NAIC Title`, then falls back to an agent-superset-of-Bubble suffix probe. When the agent title has ≥4 tokens, the last 4 are used as a `text contains` anchor, and results are filtered to those whose BA title or NAIC Title is a case-insensitive word-boundary suffix of the agent string. Accept only when exactly one Bubble candidate qualifies. Catches agent-prepended boilerplate like `"Consider Adoption of the NAIC <canonical title>"`. Mirrors probe 4 in `lookupTopicWithArticle` but inverted (agent = superset, Bubble = suffix).

  **Calendar event canonical title:** `buildCanonicalEventTitle()` constructs event titles for freshly-created calendaritems in the format `<Org Short Name> | <topics joined by `;`> |  <Meeting|Last comment date>` to match the convention observed on existing Bubble events (sample pulled 2026-11-20). Short name comes from the Bubble `organization` record's `Short Name` field (already includes the `"NAIC "` prefix), topics are joined by bare `;`, final segment is "Last comment date" for Request-for-Comment / Effective-Date alert types and "Meeting" for everything else. Falls back to the classifier's `ep.title` when Short Name resolution fails so publishing never breaks on title alone. Full mechanics in `src/components/docs/content-gate.md` → "Calendar event canonical title".

  **`/api/bubble/record` org filter:** calendar record lookup now mirrors the executor's `findCalendarItem` constraints exactly — `space` + `date` range + `orgs contains org_id`. Without the org filter, any event on the target date returned a false positive, which suppressed the `eventFallbackToCreate` → `fallbackNotice` chain. Users saw "Update event" when CREATE was what would actually happen at sync time.

  **Pre-flight validation:** `/api/bubble/validate` returns `{ issues }` surfaced in `ValidationBanner` **except** Chronicle Topics issues — those are rendered inline on the specific agenda-item mini-card they belong to (amber strip under the card header) using `bubbleOptions.chronicletopic` for the resolution check. A second check runs on button click; unresolved orgs → modal popup asking to confirm with `skip_validation: true`. The top-level `chronicle_topic` scalar may hold `;`/`|`-joined values; `splitChronicleTopic()` (modal) + `splitTopicNames()` (executor) split them so each piece resolves independently (comma is NOT a delimiter — real Bubble topics contain commas).

  **Doc extraction enrichment:** `enrichFromDocExtraction()` overlays chronicle topics / official titles / reference IDs onto agenda item previews for display; also synthesizes agenda items when `bubble_action.agenda_item_previews` is empty (sets `agenda_items: true` so the sync executor picks them up).

### Column system

Columns are **fully dynamic** — derived from DynamoDB:

1. **`/api/schema`** reads `output_json_schema` (a full JSON Schema object written by the Bubble admin sync) and `output_requested_values` (an ordered list of human-readable label strings, also written by Bubble)
2. **Alerts array unwrapping:** if `output_json_schema.properties` has an `alerts` key with `type: "array"` and `items`, the schema route drills into `items` to get the inner schema. This is necessary because the multi-alert wrapper changes `required` from 21 field names to just `["alerts"]`.
3. `output_json_schema.required` (inner schema after unwrapping) provides the ordered list of field names (column identifiers)
4. `output_requested_values` provides the display labels (zipped 1:1 with `required`)
5. `AlertsTable` fetches `{columns, labels}` on mount
6. Column headers display the Bubble label (e.g. "Is the Alert Relevant for an ART Newsreel article?") not the raw field name
7. Any data fields not listed in the schema are appended alphabetically as extra columns
8. Pipeline metadata (`run_id`, `run_timestamp`, `target_id`, `source_url`, `config_hash`, `events`, `agenda_items`, `agent_call_id`) is always excluded via `METADATA_COLS`

**To add/rename/reorder columns:** edit in the Bubble admin Values tab → sync to DynamoDB. The next page load picks up the new schema automatically. No code deploy needed.

### Field aliases and legacy column suppression

`alerts_table.jsonl` contains rows from two schema generations. Several field names changed between generations. Rather than migrating data, `AlertsTable.tsx` handles this transparently:

- **`FIELD_ALIASES`** — maps current field name → old field name it replaced:
  ```typescript
  {
    event_start_date_time: "event_start_datetime",
    event_end_date_time: "event_end_datetime",
    event_call_in_number_access_code: "event_call_in_access_code",
    is_alert_relevant_for_art_newsreel: "is_relevant_for_art_newsreel",
    library_items_file_name: "library_item_file_name",
    agenda_item_title_official: "agenda_item_official_title",
    agenda_item_title_and_chronicle_topics: "agenda_item_title",
  }
  ```
- **`resolveCell(row, col)`** — first checks `row[col]`; if absent, falls back to `row[FIELD_ALIASES[col]]`. Old rows display correctly under new column headers with no data migration.
- **`SUPERSEDED_COLS`** — set of old field names covered by an alias or merged into another field. These are excluded from `deriveColumns()` so they never appear as duplicate columns. Also includes legacy-only fields (`candidate_agenda_items`, `candidate_chronicles`, `event_timezone`).

**When a field is renamed in Bubble admin:** add `{ newName: oldName }` to `FIELD_ALIASES` and add `oldName` to `SUPERSEDED_COLS`. This is a one-line code change + deploy; no data migration required.

### Cell rendering

`CellValue` in `AlertsTable.tsx` handles the new flat schema's complex types:
- **Datetime columns** (`alert_date_time`, `alert_date_time_et`, `alert_datetime_et`, `data_extraction_datetime`, `data_extraction_date_time`, or any column ending in `_date_time` / `_datetime` / `_date_time_et` / `_datetime_et` — except `event_*` and `meeting_*` columns which carry user-authored strings) → long-form ET like `"November 30th, 9:41 AM"` via `formatLongDateTime()` from `src/lib/format-datetime.ts`. Year segment inserted only when year differs from current (`"July 3rd, 2025, 5:05 AM"`). Unparseable strings pass through unchanged.
- **Strings** → plain text; long strings (>150 chars) get expand/collapse
- **URLs** (columns ending in `_url` where value starts with `http`) → clickable link; `"N/A"` is NOT rendered as a link
- **Arrays of strings** → comma-separated; topic/chronicle columns render as tag badges (purple pills)
- **Arrays of objects** (e.g. `agenda_item_title_and_chronicle_topics`) → collapsible JSON
- **Objects with `{status, ...}`** (e.g. `library_item_preliminary_title`, `is_alert_relevant_for_art_newsreel`) → renders the main value + status in parentheses; N/A/No statuses are greyed out
- **Alert types** → color-coded badges (blue for meetings, green for reports, orange for agendas)
- **Booleans** → "Yes" / ""
- **Empty / null / undefined** → dash (`---`)

The same `formatLongDateTime()` + `isLongDateTimeCol()` helpers are used by `DocExtractionsTable.CellValue` for the equivalent columns on the document extractions page.

### Ingest gate

The pipeline sets `ingest_status: "pending"` on rows that are ready for the newsreel knowledge base (transcript available, or document flagged `newsreel_relevance.status == "Yes"`) instead of auto-ingesting. The dashboard user reviews and approves or rejects each row.

`ingest_status` lifecycle: `null` (not eligible) → `"pending"` (ready for review) → `"approved"` (sent to knowledge base) or `"rejected"` (dismissed, can be re-approved).

**Approve transcript:** generates a presigned S3 GET URL for `transcript_s3_key` (or `manual_transcript_s3_key`) → calls `POST https://chat-api.bridgewayanalytics.com/internal/documents/ingest` with `{namespace, filename, url: presignedUrl}` → patches row to `"approved"`.

**Approve document:** reads `library_item_url` + `library_item_title` from row → calls `POST https://chat-api.bridgewayanalytics.com/internal/documents/ingest` (multipart, URL-based) → patches row to `"approved"`.

**Manual transcript upload (alerts table):** for rows without `transcript_s3_key` (manually recorded meetings): get presigned PUT URL → browser uploads .txt file to `transcripts/manual/<agent_call_id>/<filename>` → row immediately marked ready with `ingest_status: "pending"` (no chunking step).

Auth for ingest API calls: `CHATKIT_INTERNAL_API_KEY` from env or SSM (`/web-change-tracker/prod/chatkit_internal_api_key`), fetched lazily via `lib/chatkit-api-key.ts`.

### QA Evaluation feature

Each alert row can be QA-evaluated by the `chat:eval-agent` (rubric-based field-by-field scoring). Evaluation is triggered per-row via ECS, results are stored in `alerts/eval_results_table.jsonl` (upsert keyed by `eval_row_key`: `agent_call_id` for single-row runs, composite for sibling rows from the same run). `lookupEvalResult(row, evalResults)` in `AlertsTable.tsx` resolves the correct key: when both a plain `callId` key and a composite key exist in `evalResults`, the function returns whichever has the newer `eval_timestamp` (so a fresh solo re-evaluation overwrites a stale sibling-group result rather than being shadowed by it). If only one key exists, it returns that one directly. **The composite key must mirror `eval/run_eval.py` `_eval_row_key`**: `{callId}|{library_item_url}` when the URL is set, otherwise `{callId}|{alert_title}` (for rows with no library item, e.g. "New Meeting" alerts). The dashboard tries both forms depending on `library_item_url`.

**Actions cell — QA section:**
- No "Run QA" button — QA is triggered automatically when a re-evaluate result is accepted. There is no manual "Run QA" trigger on the row itself.
- **QA running…** spinner — shown while ECS task is in-flight (polled every 5s via `/api/eval/[taskId]`)
- **Score badge** (e.g. `18/21 ▼`, color green/amber/red) — shown when eval result exists; click to toggle expanded score panel below the row
- **Re-run QA** link — shown on the QA score row (violet row below the data row); the only manual QA trigger

**QA score row:** a `<tr>` always shown below the data row when an eval result exists (not collapsible). The Actions cell shows: "QA N/total", pattern observation excerpt, and evaluation date. Each data column cell shows a score badge (✓ Correct / ~ Partially Correct / ✗ Incorrect) with the reasoning text inline below it.

**Has QA Score filter:** "Has QA Score" option inside the Alert Type dropdown (sentinel value `__qa__`). When selected, `AlertsTable` filters rendered rows client-side to only those with an entry in `evalResults`. The `__qa__` value is not sent to the server `/api/alerts` endpoint.

**State in `AlertsTable`:** `evalResults: Record<string, EvalResult>` fetched from `GET /api/eval` on mount and after each QA task completes; `qaRunning: Map<string, taskId>` for in-flight tasks.

**Score color thresholds:** green ≥ 90% correct, amber ≥ 70%, red < 70%.

### Mark irrelevant / Mark relevant

Each alert row has a **Mark irrelevant** button (gray, turns red on hover) in the Actions cell. Clicking it:
- Patches `alert_type: "Alert not relevant"` on the row via `PATCH /api/alerts/patch-row`, scoped by `{ agent_call_id, library_item_url }` so it only affects THIS sibling (per-row behaviour — see `/api/alerts/patch-row` row above).
- Saves the original `alert_type` as `_pre_mark_alert_type` on the same row (for reversibility)
- Updates `rowOverrides` optimistically — Content Gate button disappears immediately

For rows already in a non-applicable state (`Alert not relevant`, `No Meaningful Change`, etc.) that were previously user-marked (i.e. `_pre_mark_alert_type` is set), a **Mark relevant** button (gray, turns green on hover) appears instead. Clicking it restores the original `alert_type` and clears `_pre_mark_alert_type`. Agent-flagged irrelevant rows (no stored original) show no toggle.

`_pre_mark_alert_type` is a pipeline-internal field stored on the JSONL row; it does not appear as a dashboard column.

**`rowOverrides` is per-sibling (keyed by `rowOverrideKey(row) = "${call_id}::${library_item_url}"`)**, not per-call. Before 2026-11-30 it was call-keyed and sibling rows shared the override map, so publishing one sibling's library item would optimistically flash "✓ Complete" on every sibling until the next refetch, and the Mark irrelevant optimistic update would visually flip every sibling's `alert_type`. Both bugs went away with the compound key — read sites merge by `rowOverrideKey(row)`, write sites (Mark buttons, Content Gate `onFieldPatched`, manual transcript upload) use the same.

### Content Gate

`ContentGateModal` opens for **all** alert rows except those whose `alert_type` is in the non-applicable set (`No Meaningful Change`, `Alert not relevant`, etc.). Previously it was gated on `bubble_action` / `transcript_s3_key` / `bubble_sync_status` being present — that restriction is removed. Rows with no sync history show the modal with empty sections so the user can initiate a sync from scratch.

**"✓ Complete"** state requires `hasAnyAction` (at least one of `bubble_action`, `transcript_s3_key`, `bubble_sync_status`) in addition to all IDs being stamped — so rows with nothing yet show "Content Gate" rather than "✓ Complete".

### Re-evaluate feature

1. User clicks **Re-evaluate** on any row → `RerunModal` opens (shows config hash comparison)
2. User confirms → `POST /api/rerun` starts ECS task → button shows "Running..."
3. Dashboard polls every 5s → when complete, an **amber result group** appears after the last original row in the group
4. Changed cells are highlighted in deeper amber; hovering shows original value as tooltip
5. **Accept** → patches `alerts_table.jsonl` (always preserving `run_timestamp`, `agent_call_id`, `alert_date_time`, and `run_id` from the original so HTML links and QA eval S3 path lookups remain valid) + refreshes table; **Discard** → deletes rerun result
6. Multiple reruns can be pending simultaneously — each gets its own result group

State: `completedReruns: Map<string, RerunResult>` (keyed by `run_id::target_id`).

**Group-based rerun display:** `RerunResultGroup` (replaces the old `RerunResultRow`) renders all rerun rows for a `(run_id, target_id)` group together. For single-row reruns (most common), it looks identical to the old behavior. For multi-row reruns:
- Shows all rerun rows with amber background after the last original row in the group
- First rerun row shows Accept/Discard buttons + row count summary (e.g. "2 → 3 rows")
- Each rerun row is diff-highlighted against the **best-matching** original row (greedy match minimizing field differences via `bestMatchOriginal()`) — handles reordering and count changes gracefully
- Accept/Discard applies to the entire group (matches backend behavior)
- Re-evaluate button only shown on the first row of a multi-row group

### Agent Call ID column

Both tables have a sticky "Call ID" column (after the Actions column) that shows the last 8 characters of `agent_call_id` — a UUID generated per `extract_page_change()` invocation. This is more granular than `run_id` (which is shared across all targets in a 6-hour pipeline run). All rows produced by the same agent call share the same `agent_call_id`. Old rows without `agent_call_id` display as "---".

### Data transparency principle

The dashboard shows **exactly what the agent output** — no coercion, no N/A substitution. A dash cell means the agent output null or the field was absent. This is intentional: dashes indicate agent deviation from instructions, not a dashboard bug.

### Schema compatibility (old vs new rows)

`alerts_table.jsonl` contains rows from two schema generations:
- **Old schema (pre-May 2026):** nested `events[]`, `library_items[]`, `agenda_items[]` arrays; `is_relevant_for_art_newsreel` boolean; `organization` string; different field names (e.g. `event_start_datetime`, `event_call_in_access_code`); no `agent_call_id`
- **New schema (May 2026+):** flat top-level fields; `organization` string array; complex object fields (`library_item_preliminary_title: {status, title}`, `is_alert_relevant_for_art_newsreel: {status, reference}`, etc.); uses OpenAI Structured Outputs so all 21 fields are always present; includes `agent_call_id` (UUID per agent invocation); supports multi-alert output (one page change can produce multiple rows via `alerts` array wrapper in schema)

`deriveColumns()` shows all schema columns plus any extra data fields from rows. `FIELD_ALIASES` + `resolveCell()` ensure old rows display under new column headers. Both generations display correctly side-by-side with blank cells where fields differ.

**Known extra column from old rows:** `event_timezone` (present in ~180 pre-May 2026 rows, no equivalent in new schema) — appears as an unstyled extra column after the schema columns.

## Environment

Requires `.env.local` (or ECS task env vars) with:

| Var | Description |
|-----|-------------|
| `BUBBLE_ARTIFACT_BUCKET` | S3 bucket containing `alerts/alerts_table.jsonl` (e.g. `web-change-tracker-prod-artifacts-815039343351`) |
| `AWS_REGION` | AWS region (default `us-east-1`) |
| `CHATKIT_CONFIG_TABLE` | DynamoDB table for agent configs (default `chatkit_production_config`) |
| `AUTH0_SECRET` | Random 32+ char string for session cookie encryption |
| `AUTH0_BASE_URL` / `APP_BASE_URL` | Public URL (e.g. `https://tracker.bridgewayanalytics.com`) |
| `AUTH0_DOMAIN` | Auth0 tenant domain (e.g. `dev-dwy0013t.us.auth0.com`) |
| `AUTH0_CLIENT_ID` | Auth0 Application Client ID |
| `AUTH0_CLIENT_SECRET` | Auth0 Application Client Secret |
| `CHATKIT_INTERNAL_API_KEY` | API key for newsreel ingest API. If not set, loaded from SSM param `/web-change-tracker/prod/chatkit_internal_api_key`. |
| `CHATKIT_INTERNAL_API_KEY_SSM_PARAM` | Override SSM param name for `CHATKIT_INTERNAL_API_KEY`. |
| `INGEST_API_URL` | Base URL for transcript chunk ingest (default: `https://api.bridgewayanalytics.com`). |
| `CHATKIT_API_URL` | Base URL for document ingest (default: `https://chat-api.bridgewayanalytics.com`). |

ECS cluster: `naic-dashboard-cluster` · Service: `naic-dashboard-service` · ALB: `naic-dashboard-alb`

## Infrastructure

Terraform in `infra/terraform/`.

| Resource | Details |
|----------|---------|
| **ECS Fargate** | ARM64, 0.5 vCPU, 1024 MB, port 3000 |
| **ALB** | HTTPS (443) with ACM cert + HTTP (80) → HTTPS redirect |
| **ACM** | SSL cert for `tracker.bridgewayanalytics.com` |
| **Security Groups** | ALB: ports 80 + 443 from anywhere; ECS: port 3000 from ALB only |
| **CloudWatch** | Log group `/ecs/naic-dashboard` |
| **ECR** | Docker image repository |
| **IAM** | Execution role (DynamoDB + S3 read, ECS Describe); Task role (DynamoDB GetItem, S3 Get/Put, ECS RunTask) |

Domain: `tracker.bridgewayanalytics.com` (DNS managed by Microsoft, CNAME to ALB).

Health check: `/api/pages` (200 matcher).

## Critical warnings

- **Never change `output_json_schema` in DynamoDB without verifying the dashboard handles the new structure.** If the schema has a top-level `alerts` array wrapper, `required` is `["alerts"]` — the dashboard must drill into `alerts.items` for column derivation. Both `/api/schema` and `/api/doc-schema` already handle this.
- **Never add `--no-cache` to Docker builds** — skips the npm install cache layer and makes builds ~10x slower.
- **Never add `--platform` to Docker builds** — the deploy script already sets `--platform linux/amd64`.
- **`library_item_preliminary_title` is a dict in new flat schema** (`{status, title}`), not a string. Cell rendering handles this via the `{status, ...}` object renderer.
- **Ingest gate — never call ingest APIs directly from the pipeline.** `ingest_for_newsreel()` and `ingest_transcript_chunks()` in `web-change-tracker` are only called via the dashboard approve routes. The pipeline sets `ingest_status: "pending"` and stops. Calling these functions directly would bypass the gate.
- **`patch-jsonl.ts` is not atomic** — download/patch/reupload can lose concurrent writes. Fine for single-user dashboard use; do not use in batch or parallel contexts.
- **`ingest_status` is a pipeline field, not an agent output field.** It will not appear in the dynamic schema columns because it is in `METADATA_COLS`. Do not remove it from `METADATA_COLS` — it would appear as a spurious data column.
- **`HealthDot` was restored to the nav on 2026-12-01.** Was briefly removed (Nov 30) because `latest.json` was producing false-positive flags ("pgvector unavailable", "Alert email failed: unknown error") that made the dot permanently grey/red regardless of real pipeline state. The Piece 1 health cleanup (`b4c4b2e`) fixed the flag generation, so the dot now shows accurate green/yellow/red. Component reads `s3://<BUBBLE_ARTIFACT_BUCKET>/health/latest.json` server-side; forces red when last run is >9h stale. Tooltip shows the flag list on yellow/red, summary stats on green.
