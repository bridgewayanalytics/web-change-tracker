"""Suppress carousel re-surfacing and cross-target same-run duplicates for
"New Article" alerts.

Rationale: NAIC's /resource-center page contains a `scroll-slider-item` widget
with ~16 slots rotating through a larger pool of news / CIPR articles. Each 6h
run sees exactly one slot swap, which the WTA correctly reports as a URL add
in the before→after diff — but it is just the slider rotating a known URL back
into view, not a new article. Second, newsroom articles get listed on both
/newsroom and /resource-center at the same run, so the same URL fires on two
targets.

This module keeps a tiny per-target history of article URLs ever reported as
new. When the WTA emits "(Preliminary) New Article" for a URL already in the
history — or already fired by another target in the same run — we reclassify
the alert to the existing "Alert not relevant - carousel/reordering" type and
stamp provenance for auditing. Historically-new URLs flow through unchanged
and get added to the history.

State: uses the existing state_store API with a distinct key
`article-history:<target_id>`. Stores URLs inside `extracted["urls"]` so it
roundtrips via existing state serialization — no schema change in either
state backend.
"""

from __future__ import annotations

import logging
import os
from typing import Callable, Iterable

from bubble.bubble_sync_classifier import _strip_preliminary

log = logging.getLogger(__name__)

# Keep in exact-string sync with the WTA output taxonomy (see 35+ alerts of
# this type already in production).
CAROUSEL_ALERT_TYPE = (
    "Alert not relevant - the change was limited to carrousel or reordering of content"
)

# Cap the history to avoid unbounded growth. 2000 URLs × ~80 chars ≈ 160 KB,
# well under the DynamoDB 400 KB item cap and still large enough to cover
# years of NAIC article posting at current rates.
_HISTORY_CAP = 2000


def _history_key(target_id: str) -> str:
    return f"article-history:{target_id}"


def _get_state_fns() -> tuple[Callable, Callable]:
    """Return (load_target_state, save_target_state) using the pipeline's
    configured backend. Mirrors spike.py's _get_state_backend selector."""
    if os.environ.get("STATE_BACKEND", "").lower() == "dynamodb":
        from storage.state_store_dynamodb import load_target_state, save_target_state
    else:
        from storage.state_store_local import load_target_state, save_target_state
    return load_target_state, save_target_state


def _load_known(target_id: str) -> set[str]:
    load_fn, _ = _get_state_fns()
    try:
        rec = load_fn(_history_key(target_id)) or {}
    except Exception as e:
        log.warning("article_dedup: history load failed for %s — treating as empty: %s",
                    target_id[:60], e)
        return set()
    urls = (rec.get("extracted") or {}).get("urls") or []
    return set(str(u) for u in urls if u)


def _save_known(target_id: str, urls: Iterable[str]) -> None:
    _, save_fn = _get_state_fns()
    # Keep only the N most recently added by truncating from the front after
    # sorting. Because we never see the order URLs were added, we instead
    # sort by URL for stable storage and hard-cap at _HISTORY_CAP.
    deduped = sorted(set(u for u in urls if u))
    if len(deduped) > _HISTORY_CAP:
        deduped = deduped[-_HISTORY_CAP:]
    try:
        save_fn(_history_key(target_id), {
            "page_hash": "",  # unused for this record type
            "extracted": {"urls": deduped},
        })
    except Exception as e:
        log.warning("article_dedup: history save failed for %s — skipping: %s",
                    target_id[:60], e)


def _alert_url(alert: dict) -> str:
    return str(
        alert.get("library_item_url")
        or alert.get("document_url_web_tracking_agent")
        or ""
    ).strip()


def _is_new_article(alert: dict) -> bool:
    atype = str(alert.get("alert_type") or "")
    if not atype:
        return False
    # _strip_preliminary normalizes "Preliminary.New Article",
    # "Preliminary - New Article", "Preliminary New Article" → "New Article"
    return _strip_preliminary(atype).strip().lower() == "new article"


def dedup_article_alerts(
    agent_alerts: list[dict],
    target_id: str,
    run_seen_urls: set[str],
) -> list[dict]:
    """Mutate agent_alerts in place: reclassify any "New Article" alert whose
    URL was previously fired for this target, or already fired in this run on
    another target, as the existing carousel/re-order type. Original alert
    type is preserved on `__dedup_original_alert_type` and the reason on
    `__dedup_source` for auditing.

    Updates per-target history for genuinely-new URLs so the next run catches
    their re-surfacing. `run_seen_urls` is a cross-target set mutated in place
    — the caller shares one set across every target's call within a single
    pipeline run.

    Returns the same list (mutated).
    """
    if not agent_alerts or not target_id:
        return agent_alerts

    known = _load_known(target_id)
    added_this_target: list[str] = []

    for a in agent_alerts:
        if not _is_new_article(a):
            continue
        url = _alert_url(a)
        if not url:
            continue
        if url in known:
            source = "per_target_history"
        elif url in run_seen_urls:
            source = "same_run_other_target"
        else:
            # Genuinely new — remember it and let the alert flow through.
            run_seen_urls.add(url)
            added_this_target.append(url)
            continue
        original = a.get("alert_type")
        a["__dedup_original_alert_type"] = original
        a["__dedup_source"] = source
        a["alert_type"] = CAROUSEL_ALERT_TYPE
        log.info(
            "article_dedup: reclassified target=%s url=%s original=%r source=%s",
            target_id[:60], url[:80], original, source,
        )

    if added_this_target:
        _save_known(target_id, known | set(added_this_target))

    return agent_alerts
