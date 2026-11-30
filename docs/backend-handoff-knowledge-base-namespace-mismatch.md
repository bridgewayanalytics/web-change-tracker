# Backend handoff — Knowledge-Base namespace mismatch

**Owner (us):** Isaiah / web-change-tracker
**Owner (you):** ChatKit backend
**Status:** Blocking the Content Gate "Add to Library Vector Store" dropdown
**Last verified:** 2026-11-24 13:26 ET (ingest endpoint 400 response, see §3)

---

## 1. TL;DR

The `/internal/documents/ingest` endpoint and the `art-newsreel-generation` chat's
query-time search tool use **two different, non-overlapping namespace vocabularies.**
The only namespaces that are usable end-to-end today are `newsreel-generation:ART`
and `naic-proceedings`.

Everything else the user might want to push to — guidelines, chronicles, newsreels,
rating-agency materials — accepts *one* name at ingest time and reads *a different*
name at query time. The result is either a 400 at ingest (if we send the search-time
name) or a silently-invisible document (if we send the ingest-time name).

We need you to pick one vocabulary and make both sides use it, or expose a canonical
mapping we can code against.

---

## 2. The two lists, verbatim

### 2a. Ingest endpoint's `allowed` list

From the actual 400 response body returned by
`POST https://chat-api.bridgewayanalytics.com/internal/documents/ingest`
on 2026-11-24 at 13:26:17 ET (CloudWatch log group `/ecs/naic-dashboard`,
filter pattern `"ingest API error"`):

```
namespace 'international-guidelines' is not an ingestable knowledge-base namespace
(allowed: ['art-state-system', 'ba:International Guidelines', 'ba:NAIC Guidelines',
           'ba:Rating Agencies', 'ba:chronicles', 'ba:newsreels',
           'bridgeway-sharepoint', 'naic-proceedings', 'newsreel-generation:ART'],
 or a new collection under ['eidarix:'])
```

Reformatted:

| Allowed ingest namespace |
|---|
| `newsreel-generation:ART` |
| `naic-proceedings` |
| `ba:NAIC Guidelines` |
| `ba:International Guidelines` |
| `ba:Rating Agencies` |
| `ba:chronicles` |
| `ba:newsreels` |
| `bridgeway-sharepoint` |
| `art-state-system` |
| any prefix `eidarix:…` |

### 2b. Chat's query-time static-namespace list

From the spec document you shipped us (`newsreel-document-upload.md` §4,
"Static Namespaces — What the Chat Can Search"):

> Alongside uploaded documents, the `art-newsreel-generation` chat has a set of
> **static namespaces** configured in its DynamoDB record
> (`chatkit_production_config`, key `chat:art-newsreel-generation`):

```
art-chronicles
art-newsreels
naic-guidelines
naic-proceedings
international-guidelines
rating-agency-methodologies
```

Plus the per-request `org_ns = newsreel-generation:ART` set by
`get_org_namespace()` (§3 of the spec).

### 2c. The overlap

| Concept | Ingest name (§2a) | Query name (§2b) | End-to-end? |
|---|---|---|---|
| Newsreel-generation uploads | `newsreel-generation:ART` | `newsreel-generation:ART` | ✅ |
| NAIC Proceedings | `naic-proceedings` | `naic-proceedings` | ✅ |
| NAIC Guidelines | `ba:NAIC Guidelines` | `naic-guidelines` | ❌ |
| International Guidelines | `ba:International Guidelines` | `international-guidelines` | ❌ |
| Rating Agency Methodologies | `ba:Rating Agencies` | `rating-agency-methodologies` | ❌ |
| ART Chronicles | `ba:chronicles` | `art-chronicles` | ❌ |
| ART Newsreels | `ba:newsreels` | `art-newsreels` | ❌ |
| Bridgeway SharePoint | `bridgeway-sharepoint` | (not in spec) | ❓ |
| ART State System | `art-state-system` | (not in spec) | ❓ |

Only two rows out of nine match. Seven are broken.

---

## 3. What we see on our side

Timeline on 2026-11-24:

1. User opens the Content Gate for a row (`agent_call_id` ending `637696a9`,
   library item "2025 Accident & Health", URL
   `https://content.naic.org/sites/default/files/publication-msr-hb-accident-health.pdf`).
2. User clicks **Add to Library Vector Store ▼ → NAIC Guidelines**.
3. Dashboard proxy (`/api/ingest/approve-document`) downloads the PDF from
   naic.org via S3 (works around naic.org's WAF — unrelated to this issue) and
   POSTs multipart/form-data to `/internal/documents/ingest` with:
   ```
   namespace: "naic-guidelines"       (spec §4 canonical name)
   filename:  "2025 Accident & Health"
   url:       <presigned S3 URL>
   ```
4. Backend returns **HTTP 400** with the body quoted in §2a.
5. Our route surfaces that as a 502 to the modal, modal shows "Failed".

Alternatively, if we send `namespace: "ba:NAIC Guidelines"` (the ingest-allowed
name):

1. Backend returns **HTTP 2xx** — document is ingested successfully.
2. We stamp `ingest_status: "approved"` on the doc-extraction row.
3. Later, the `art-newsreel-generation` chat searches its static namespaces
   (`naic-guidelines`), does **not** find the document, and the user asks
   "did it work?" — answer: ingest succeeded, retrieval can never find it.

We've seen this live on 2026-11-24 — the Accident & Health doc is marked
`ingest_status: "approved"` for `newsreel-generation:ART` in our JSONL, but a
knowledge-search for its title (`"2025 Accident & Health"`) against
`newsreel-generation:ART` returns zero hits. Doc is somewhere, nothing searches
for it.

---

## 4. Impact

- **User-facing:** every non-`Newsreel Generation` / non-`NAIC Proceedings` option in the Content Gate's vector-store dropdown either fails outright or silently drops the document into an un-searched namespace. The user-visible success message ("✓ Added") is misleading in the second case.
- **Product scope:** the point of the dropdown is to let a user decide "this NAIC Guideline PDF should be retrievable when the chat answers guideline-related questions." Today that is impossible to express — pushing to the ingest-allowed `ba:NAIC Guidelines` is inert from the chat's perspective, and pushing to the spec's `naic-guidelines` is rejected at the door.
- **Our workaround:** we have had to hard-limit the dropdown to the two working namespaces (`newsreel-generation:ART`, `naic-proceedings`) OR leave all nine in and tell users "only Newsreel Generation works today, the rest are broken until the backend team aligns the names." Neither is acceptable long-term.

---

## 5. What we need from you

Pick one of these three (any works for us — tell us which):

**Option A — Align on the spec names.** Rename the ingest endpoint's allowed list to match §2b:

- `ba:NAIC Guidelines` → `naic-guidelines`
- `ba:International Guidelines` → `international-guidelines`
- `ba:Rating Agencies` → `rating-agency-methodologies`
- `ba:chronicles` → `art-chronicles`
- `ba:newsreels` → `art-newsreels`

Decide whether `bridgeway-sharepoint` / `art-state-system` are kept (and if so, add them to the chat's static namespace list at query time).

We update our dropdown to §2b, everything works end-to-end. One deploy on your side, one on ours.

**Option B — Align on the ingest names.** Rewrite the chat's static namespace list (§2b) to use the ingest-endpoint spellings. Update `chatkit_production_config` `chat:art-newsreel-generation` so `pgvector_namespaces` reads:

```
["ba:chronicles", "ba:newsreels", "ba:NAIC Guidelines",
 "ba:International Guidelines", "ba:Rating Agencies", "naic-proceedings"]
```

We don't change our code at all. One DynamoDB edit on your side.

**Option C — Publish a canonical mapping endpoint.** Expose `GET /internal/knowledge/namespaces` that returns the single authoritative list of `{ingest_name, display_name, search_name}` triples. We render the dropdown from that response. Any future rename on either side is invisible to us.

Our preference is **A** (cleaner names, one source of truth) but **B** is a lower-risk patch if there's no appetite to touch pgvector data.

---

## 6. Concrete asks regardless of option

1. **Is `ba:NAIC Guidelines` (and the other `ba:*` names) a legacy namespace from an earlier migration, or current / growing content?** If legacy, option A is clearly right. If current, we need to know where that content lives.
2. **Does "a new collection under `eidarix:…`"** (from the 400 response body in §2a) mean we can push NAIC-tracker content to a namespace like `eidarix:web-change-tracker` and have it be queryable from the chat without a backend change? If so, which chats would see it?
3. **Are `bridgeway-sharepoint` and `art-state-system` still used by anything?** They're in the ingest-allowed list but absent from the spec document. We'd like to either support them properly or remove them from our UI.

---

## 7. Evidence / repro

- CloudWatch log group `/ecs/naic-dashboard` — filter pattern `"ingest API error"` — the 400 response body in §2a is reproducible by sending `namespace=naic-guidelines` (or any §2b name other than `newsreel-generation:ART` / `naic-proceedings`) to `/internal/documents/ingest`.
- Our ingest route source: `dashboard/src/app/api/ingest/approve-document/route.ts` — `ALLOWED_NAMESPACES` currently lists §2b names, which is why non-Newsreel clicks fail today. We can flip back to §2a names as soon as you tell us the direction we're heading.
- Spec document: the one you sent us, `newsreel-document-upload.md`, §4 ("Static Namespaces — What the Chat Can Search").

Reach out when you've picked an option and we'll turn the dropdown around in an hour.
