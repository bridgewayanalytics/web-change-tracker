# Backend cleanup request — call 637696a9

**Owner:** Isaiah
**For:** ChatKit backend
**Date:** 2026-12-01
**Context:** Content Gate "Add to Library Vector Store" clicks on rows under `agent_call_id` ending `637696a9`. Five of the six documents in that call were proxied and submitted to the ingest endpoint; a filename bug on our side (fixed in-flight — see §3) caused every submission to carry the title `"2025 Accident & Health"` regardless of which sibling the user actually clicked. Please purge the affected docs from the KB.

---

## Resolution (closed 2026-12-02 by backend)

Backend traced all five submissions and cleaned up. Corrections vs. the initial writeup below:

- **`doc_id 12547` was the Life blank**, not the Accident & Health content I assumed from the stored title. Deleted.
- **`doc_id 12688` was the Property/Casualty blank.** Deleted.
- The actual Accident & Health handbook (4.42 MB, Nov 24 13:02:30 ET) had been indexed in `ba:International Guidelines` as a misfile and was already deleted on Nov 30.
- The Private Credit submission never created a new document — the PDF was already in the index from a September newsreel-chat upload and the ingest endpoint matched our submission to it. **The backend put that one back after the earlier delete** (it's in `newsreel-generation:ART` again).

**None of these were ever sent to `newsreel-generation:ART`** — the Nov 24 requests carried `ba:NAIC Guidelines` (Life) and `ba:International Guidelines` (Accident & Health, Private Credit). The historical `ingest_status: "approved"` stamps for Newsreel Generation were the stamp-fires-regardless-of-namespace bug (fixed in our server route on 2026-11-30).

**New backend response contract** (see `newsreel-ingest-api.md § Response`): every 200 response includes a `status` field —
- `processing` — new document queued for indexing
- `ready` — same content already indexed in the namespace you sent
- `duplicate` — same content already indexed in a DIFFERENT namespace; backend leaves it there and returns `{ namespace, document_id, title, detail }`

Our side now treats `duplicate` as "not added here" instead of `✓ Added` (Dashboard commit landing with this doc update). Server-side audit log added — every submission writes `namespace` + returned `document_id` to CloudWatch so the next trace does not depend on the backend's 7-day request retention.

---

## 1. Docs to delete

### a. `ba:NAIC Guidelines` — `document_id = 12547`

- Stored title: `"2025 Accident & Health"`
- Backend URL: `org_upload://853b721e-22bf-4186-8405-95443ef514b1`
- Actual content: Accident & Health Annual Statement Blank (title happens to match)
- Source URL: `https://content.naic.org/sites/default/files/publication-msr-hb-accident-health.pdf`
- Why delete: superseded — once our fix lands we'll re-submit this with the correct title lineage. If you'd rather keep it, it is at least the only one in this list whose stored title matches its content.

### b. `ba:International Guidelines` — `document_id = 12688`

- Stored title: `"2025 Accident & Health"`
- Backend URL: `org_upload://1ae13538-240f-4608-a42e-cbef1de9087d`
- **Actual content: Property/Casualty Annual Statement Blank** (sample chunk from doc: *"DIRECTOR AND OFFICER INSURANCE COVERAGE SUPPLEMENT Direct Premiums | Direct Losses | Direct Defense and Cost Containment …"*).
- Source URL: `https://content.naic.org/sites/default/files/publication-asb-prop.pdf`
- Why delete: **wrong title entirely** + wrong namespace (was a Nov 24 misfile per your earlier reply, re-created today 12:34 ET after our dropdown reset).

### c. Any other orphaned ingests under filename `"2025 Accident & Health"` ingested from `x-api-key` since 2026-11-24

Our ingest-cache shows four proxied submissions, so you may have two more docs under that filename besides the two we found via search:

| S3 object | Size | Pushed at | Source URL |
|---|---|---|---|
| `ingest-cache/d6cddc76038f5887/2025_Accident_Health` | 12.6 MB | 2026-11-24 12:53:54 ET | `publication-asb-life.pdf` (Life) |
| `ingest-cache/3afcf1d97c31c93f/2025_Accident_Health` | 4.4 MB | 2026-11-24 13:02:30 ET | `publication-msr-hb-accident-health.pdf` (Accident — the only one whose content matches the title) |
| `ingest-cache/48f2ba3083bb63af/2025_Accident_Health` | 920 KB | 2026-11-24 13:04:00 ET | `capital-markets-special-reports-private-credit-analysis.pdf` (Private Credit) |
| `ingest-cache/a7912aba0e2b63a2/2025_Accident_Health` | 20.5 MB | 2026-11-30 12:34:53 ET | `publication-asb-prop.pdf` (P/C) |

On our side only two show up when we search for the title (§1a and §1b above). The Life and Private Credit ingests got stamped `ingest_status: "approved"` locally (meaning your endpoint returned 2xx) but we can't find them in any namespace today. Either you dropped them silently or they're indexed under a search key we aren't hitting. Please check what happened to:

- Submission from `publication-asb-life.pdf` (expected title that we sent: `"2025 Accident & Health"`, actual content: Life Annual Statement Blank)
- Submission from `capital-markets-special-reports-private-credit-analysis.pdf` (expected title that we sent: `"2025 Accident & Health"`, actual content: Private Credit Analysis report)

If either is indexed, same delete request applies — the filename was lying about the content.

---

## 2. Rows reset on our side

Dashboard JSONL stamps that falsely claimed Newsreel Generation success have been reset on `document_extractions_table.jsonl`:

- `agent_call_id` ending `637696a9`, URL `publication-asb-life.pdf` → `ingest_status: null`
- `agent_call_id` ending `637696a9`, URL `private-credit-analysis.pdf` → `ingest_status: null`

Once you've confirmed what landed where and purged the offenders, I can re-publish these two with the correct filename.

---

## 3. Dashboard fix (deployed in-flight)

Root cause: `/api/ingest/approve-document` found the doc-extraction row to pull `library_item_title` from by matching on `agent_call_id` only. Call 637696a9 has six sibling rows (one per PDF on the same source page), each with a distinct `library_item_url` and distinct title. The first-match loop always returned sibling #1's title (`"2025 Accident & Health"`) regardless of which sibling the user clicked.

Fixed by adding `row.library_item_url === library_item_url` to the match predicate. Shipping next deploy — the next user click will carry the correct title.

---

## 4. Why `art-newsreel-generation` hits are claimed but not findable

Secondary open question: both the Life and Credit submissions got 2xx from your endpoint on Nov 24 (that's the only path to the `ingest_status: "approved"` stamp we see on the row). We cannot find either in `newsreel-generation:ART` today under any query I've tried. If your logs show those as successful ingests, do you have a per-document audit showing where they went? If they were silently dropped, that's its own bug worth flagging — we treat 2xx as "indexed" and display a ✓ Added badge to the user.

Happy to pair on logs if helpful.
