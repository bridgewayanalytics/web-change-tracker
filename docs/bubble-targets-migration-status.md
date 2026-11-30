# Bubble Targets Migration — Status Snapshot

**As of:** 2026-11-23
**Snapshot data:** `docs/bubble-target-state-snapshot.json` (deterministic current state, 29 targets × resolved Bubble _id + URL)

## Goal

Move the 29 tracked-URL list out of `targets.json` (checked into this repo) and
onto the Bubble `organization` records (where each committee's URL lives in the
`URL` field of its org). End state: the pipeline reads tracked URLs from Bubble
via `bubble/client.py:list_all()` instead of the bundled JSON file. The
`targets.json` file either gets deleted or becomes a fallback cache.

## What's done

- ✅ **All 29 targets populated in Bubble.** Every target in `targets.json` now
  resolves to a Bubble org whose `URL` field matches the target URL exactly.
  Snapshot summary: `{"match": 29}`.
- ✅ **Bubble schema:** `organization.URL` field already exists (text).
- ✅ **9 additional xlsx safe-adds populated.** Orgs that existed in Bubble but
  had empty `URL` fields now have their URLs from Amnon's `job-settings.xlsx`
  export. Expands Bubble coverage beyond our 29 pipeline targets.
- ✅ **6 new Bubble orgs created** on 2026-11-23 for targets that previously
  had no home: Reinsurance Financial Analysis (E) WG, Valuation Analysis (E) WG,
  Risk-Focused Surveillance (E) WG, Financial Analysis (E) WG, NAIC Resource
  Center, NAIC Newsroom. All URL fields now populated.
- ✅ **Migration script**: `scripts/populate_bubble_tracked_urls.py`
  (dry-run by default; `--apply` to write; idempotent — skips already-correct rows).
- ✅ **Manual override file**: `bubble_target_overrides.json` (13 entries now,
  each documents the mapping reason).

## Current state by category

### All 29 pipeline targets

Deterministically populated — see `docs/bubble-target-state-snapshot.json` for
per-target `(target_id, bubble_id, bubble_name, current_url, status)`.

### Bubble orgs added on 2026-11-23

Parent in italics; override written to `bubble_target_overrides.json`:

| New org | Parent org |
|---|---|
| Reinsurance Financial Analysis (E) WG | *Reinsurance (E) Task Force* |
| Valuation Analysis (E) WG | *Valuation of Securities (E) Task Force* |
| Risk-Focused Surveillance (E) WG | *Financial Condition (E) Committee* |
| Financial Analysis (E) WG | *Financial Condition (E) Committee* (distinct from "Financial Analysis Solvency Tools (E) WG" — confirmed via NAIC page fetch) |
| NAIC Resource Center | *NAIC* |
| NAIC Newsroom | *NAIC* |

### job-settings.xlsx cross-reference (as of 2026-11-23)

42 NAIC URLs from Amnon's export vs. current Bubble state (152 orgs):

| Category | Count | Meaning |
|---|---|---|
| URL already correct in Bubble | 19 | 10 pre-existing + 9 we just wrote |
| Bubble has a *different* URL (old `cmte_*.htm` vs new `committees/*`) | 9 | Same NAIC page, two URL formats; NAIC redirects. Bubble modern URLs win. |
| Unmatched to any Bubble org | 14 | H Committee + its 2 WGs, F Committee, miscellaneous ref pages (STATUTORY DEPOSIT chart, etc.). Out of scope — not in our pipeline tracking either. |

## What's left

### 1. Pipeline code switchover (~4-6 hours work + 1-2 pipeline runs to validate)

`spike.py` still reads from `targets.json`. Converting to Bubble-sourced loading
is the last step before Bubble becomes the single source of truth.

**Why it's not trivial despite being ~100 LOC:** the `targets.json` format
carries more information than the Bubble `organization` records do today. Each
JSON entry has `id`, `label`, `org_path`, `group`, `tags`, `url`, and an
`extract` config block. Bubble has `Name`, `URL`, `Parent`, `Level`, `Order`,
`Space` only. The gap needs to be resolved before the switch.

**Decisions required before starting:**

| Issue | Today (`targets.json`) | Options after switch |
|---|---|---|
| **Stable target IDs** | `naic.e.statutory_accounting_principles_wg` — used as S3 path prefix, DynamoDB state key, `agent_call_id` trace key, dashboard filter key. Changing it breaks data continuity. | (a) Keep targets.json just as the mapping `Bubble _id → stable target_id`. (b) Add a `tracked_id` text field on the Bubble org. (c) Derive deterministically from `Name` slug. **Recommendation: (a)** — minimal disruption, reuses existing IDs. |
| **Extract rules per target** | Each entry declares which extractors run (link_collector_v1, keyword_links_v1, naic_meetings_v1) and their params. | (a) Standardize — all orgs get the same defaults; eliminate per-target config. (b) Add a `tracked_extract_group` enum field on Bubble; look up presets in code. **Recommendation: (b)** — explicit, lets admin edit in Bubble, three presets cover current fleet. |
| **Fallback when Bubble is down** | Pipeline reads a local file; never fails. | Add S3 cache of the last-known-good target list; fall back if Bubble HTTPS call fails or returns zero orgs. ~20 LOC. **Required.** |
| **Group / `org_path` / `tags`** | Rich metadata used by the WTA context block. | Derive from Bubble hierarchy (`Parent` chain + `Level`) — already resolvable without new fields. |

**Proposed sketch:**

```python
# config/target_loader.py (new)
def load_targets() -> list[Target]:
    try:
        orgs = bubble_client.list_all("organization", constraints=SPACE_CONSTRAINT)
        tracked = [o for o in orgs if (o.get("URL") or "").strip()]
        targets = [_bubble_org_to_target(o) for o in tracked]
        _cache_to_s3(targets)                              # fallback snapshot
        return targets
    except BubbleUnreachable:
        return _load_from_s3_cache()                       # last known good

def _bubble_org_to_target(o):
    stable_id = _lookup_target_id(o["_id"])                # from targets.json mapping
    extract_rules = GROUP_PRESETS[o.get("tracked_extract_group", "working_group")]
    return Target(
        id=stable_id,
        label=o["Name"],
        url=o["URL"],
        org_path=_derive_org_path(o),                      # walk Parent chain
        group=_derive_group_from_level(o),                 # e.g. Level 4 WG → "working_group"
        extract=extract_rules,
    )

GROUP_PRESETS = {
    "working_group":    DEFAULT_PDF_AND_KEYWORDS,
    "committee_index":  DEFAULT_PDF_AND_KEYWORDS_AND_MEETINGS,
    "news":             NEWSROOM_PRESET,
}
```

**Validation plan:**
1. Deploy with `TARGET_SOURCE=bubble` env flag (defaults to `targets.json`);
   keep both code paths side-by-side for one week.
2. Compare outputs: each scheduled 6h run reads from both sources, logs a diff
   to CloudWatch if the target lists disagree.
3. After one clean week, flip the default, delete `targets.json` support.

**Bubble schema addition needed before starting:** one new field on
`organization` — `tracked_extract_group` (option set / enum): values
`working_group`, `committee_index`, `news`, `task_force`, `subgroup`, `bureau`,
`resource_center`. Mori / backend team owns this change.

### 2. Open xlsx-unmatched orgs (deferred)

Primarily H Committee (3 entries), F Committee (1), and reference pages
(STATUTORY DEPOSIT chart, etc.). Amnon's stated principle is that Bubble should
be source of truth — so if we want to track these pages, they'd need
corresponding Bubble orgs created. Otherwise skip. **Not blocking the switchover**
since none of these are in our `targets.json` today.

### 3. URL-format conflicts (deferred — decision already made)

9 entries where xlsx has legacy `cmte_*.htm` URLs and Bubble has modern
`committees/*` URLs. Same NAIC page, two valid URLs (NAIC redirects). Default
decision: leave Bubble's modern URLs. **No action needed** unless Mori / Amnon
want to switch to legacy format.

## Onboarding a new URL — comparison

### Today's workflow (requires an engineer)

| Step | Time | Owner |
|---|---|---|
| Edit `targets.json`: add `{id, label, org_path, group, tags, url, extract}` | 5 min | engineer |
| Commit + PR + merge | 5 min | engineer |
| `./scripts/deploy.sh` (build Docker, push ECR, terraform apply) | 5-8 min | engineer |
| Wait for next scheduled 6h run or trigger ECS task manually | 0-6 hrs | automated |
| Verify in CloudWatch: `[FETCH OK]` + successful extract on first diff | 5 min | engineer |

### After the switchover (non-engineer can do it)

| Step | Time | Owner |
|---|---|---|
| Add Bubble org (if new committee) via admin UI + populate `URL` field + pick `tracked_extract_group` | 1-2 min | **content team / Mori / Amnon** |
| Wait for next scheduled 6h run | 0-6 hrs | automated |
| Verify alerts land in dashboard | 5 min | QA |

**The win is the ownership shift — not the speed.** Content team becomes
self-sufficient on onboarding new NAIC committees. Engineering only involved
when the new page has unusual structure.

## Set-up / testing considerations when onboarding (either approach)

Regardless of source, when a new URL comes in there are checks worth running:

1. **URL reachability** — try fetching once from the pipeline's browser context
   (Cloudflare can block fresh URLs; `requests` fallback may 403).
   **Needs manual check.**
2. **Extractor compatibility** — does the page have predictable structure
   (NAIC committee pages do; one-off reference charts may not).
   **5-min visual inspection.**
3. **First-run validation** — monitor CloudWatch for `[FETCH OK]` + at least
   one successful extraction. Suggested future improvement: a "first-run smoke
   test" alert — any new target that fetches but produces zero diff/alerts
   within 48h gets flagged.
4. **Alert sanity check** — verify the WTA's org classification + chronicle
   topic mapping on the first real page change. **Dashboard review.**

## Files in play

| File | Purpose |
|---|---|
| `targets.json` | Current authoritative source for pipeline. 29 entries. Will be deprecated post-Bubble-switchover. |
| `scripts/populate_bubble_tracked_urls.py` | Migration script. `--apply` to write. Idempotent. |
| `bubble_target_overrides.json` | Hand-mappings for targets that don't normalize cleanly to Bubble org names. 13 entries. |
| `docs/bubble-target-state-snapshot.json` | Deterministic current state per-target. Regenerated by the migration script. |
| `docs/bubble-targets-migration-status.md` | This file. |
| `docs/bubble-org-url-status-2026-11-20.xlsx` | Human-readable xlsx status used in Nov 20 Mori/Amnon exchange. Superseded by current snapshot. |

## Known constraints

- Bubble Data API `limit` hard-capped at 100 per page — pagination mandatory.
  `bubble/client.py:list_all()` already handles this via `remaining <= 0`.
- Bubble `/obj/organization` **strictly rejects writes to undefined fields** —
  confirmed when `tracked_url` returned `HTTP 400 Unrecognized field`. Writes
  must target fields defined in the Data Type editor. The existing `URL` field
  is the one we use.
- The `space_id` for content lives at
  `1768998437948x865417918648382000`. All org records use this space.
- Two separate "Other" nodes exist in the tree:
  - `Other` at Level 2 (top-level sibling of `NAIC`)
  - `NAIC - Other` at Level 3 (child of `NAIC`)
  Neither currently holds any of our tracked targets — Newsroom and Resource
  Center are direct children of `NAIC` (parallel to Capital Markets Bureau).
