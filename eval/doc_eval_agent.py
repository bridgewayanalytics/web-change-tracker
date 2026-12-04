"""
Document extraction QA evaluation agent — one call per doc extraction row.

The QA agent sees the source document and the before/after HTML through the
EXACT same channels the extraction agent used (bubble/document_agent.py):

  - Source document: `document_text(doc_uuid_for(url))` reads the backend's
    stitched, Docling-processed text — the same bytes the extraction agent
    inlined in its own prompt. No re-fetch from NAIC (NAIC's Cloudflare WAF
    403s most browser UAs, which broke the old path for every PDF in the
    corpus — see docs/knowledge-base-integration.md "QA/extraction symmetry").
  - Before/after HTML: `ingest_page_snapshots(agent_call_id, …)` is idempotent
    against the deterministic `(acid, side)` uuid the extraction already
    uploaded under; it returns `status=cached` and the same two
    `document-extraction:<snapshot_uuid>` namespaces. Those namespaces get
    appended to the QA agent's `search_knowledge_base` scope (same as
    extraction) so the grader reaches `Updated:` labels, link titles, tab
    context the same way the extraction did — no raw HTML in the prompt.
  - Size handling: source text ≤ 240 k chars is inlined whole; above that,
    the first 240 k is inlined with a truncation marker and the agent is
    given a `search_source_document(query)` tool scoped to the source's
    backend document_id (mirror of document_agent `_INLINE_CHAR_LIMIT`).

Only transcripts are pulled from our own S3 bucket (not WAF-protected).
"""

import asyncio
import json
import logging
import os

from storage.doc_schema import DOC_PIPELINE_FIELDS

log = logging.getLogger(__name__)

_CHAT_ID = "document-extraction-qa-agent"

_FALLBACK_SYSTEM_PROMPT = """\
You are a QA evaluation agent for document extraction output. Evaluate the accuracy
of each field in the provided document extraction row against the source document content
and reference context. For each field return: score (Correct / Partially Correct / Incorrect)
and a one-sentence reasoning. Return a JSON object with a key per field.
"""

_FALLBACK_PGVECTOR_NAMESPACES = [
    "bubble-data", "art-chronicles", "art-newsreels",
    "naic-guidelines", "naic-proceedings",
    "international-guidelines", "ratings-agencies",
]

_dynamo_config: dict | None = None

# Pipeline-owned fields are excluded from QA scoring — see storage/doc_schema.py
_EXCLUDE_KEYS = DOC_PIPELINE_FIELDS


def _load_config() -> dict:
    global _dynamo_config
    if _dynamo_config is None:
        from config.chatkit_config import get_chat_config
        _dynamo_config = get_chat_config(_CHAT_ID)
    return _dynamo_config


def _get_system_prompt() -> str:
    cfg = _load_config()
    return cfg.get("instructions") or _FALLBACK_SYSTEM_PROMPT


def _get_model() -> str:
    cfg = _load_config()
    return cfg.get("model") or "gpt-5.4"


def _get_reasoning_effort() -> str:
    cfg = _load_config()
    return cfg.get("reasoning_effort") or "low"


def _get_pgvector_namespaces() -> list[str]:
    cfg = _load_config()
    ns = cfg.get("pgvector_namespaces")
    if isinstance(ns, list):
        return ns
    return _FALLBACK_PGVECTOR_NAMESPACES


def _pgvector_enabled() -> bool:
    """Gates on backend /knowledge API reachability (see bubble.document_agent)."""
    return bool(os.environ.get("CHATKIT_INTERNAL_API_KEY", "").strip())


def _fetch_transcript_from_s3(transcript_s3_key: str) -> str | None:
    """Download transcript text from the artifacts S3 bucket."""
    if not transcript_s3_key:
        return None
    try:
        import boto3
        bucket = (
            os.environ.get("CHANGELOG_BUCKET", "").strip()
            or os.environ.get("BUBBLE_ARTIFACT_BUCKET", "").strip()
            or "web-change-tracker-prod-artifacts-815039343351"
        )
        s3 = boto3.client("s3", region_name=os.environ.get("AWS_REGION", "us-east-1"))
        resp = s3.get_object(Bucket=bucket, Key=transcript_s3_key)
        text = resp["Body"].read().decode("utf-8")
        log.info("doc_eval_agent: fetched transcript (%d chars) from %s", len(text), transcript_s3_key)
        return text.strip() or None
    except Exception as e:
        log.warning("doc_eval_agent: could not fetch transcript from S3 %s: %s", transcript_s3_key, e)
    return None


def _read_source_from_backend(url: str) -> tuple[str | None, int | None]:
    """Read the extraction's cached source text from the backend.

    The extraction agent (`bubble/document_agent.py`) ingested the source
    under the deterministic `doc_uuid_for(url)` with a 30-day TTL. We derive
    the same uuid and read back the stitched text via `document_text(uuid)` —
    exact same bytes the extraction agent saw. No NAIC round-trip, no WAF.

    Compound (semicolon-separated) URLs are handled per-component; first
    successful read wins. Returns (text, backend_document_id). If the backend
    returns nothing for every component (TTL expired, never ingested), both
    are None and the caller flags source_unavailable.
    """
    if not url:
        return None, None
    from bubble.doc_extraction_ingest import doc_uuid_for, document_text
    candidates = [u.strip() for u in url.split(";") if u.strip()]
    for candidate in candidates:
        try:
            uuid = doc_uuid_for(candidate)
            src = document_text(uuid)
        except Exception as e:
            log.warning(
                "doc_eval_agent: backend document_text(%s) failed for %s: %s",
                uuid[:12], candidate[:80], e,
            )
            continue
        text = (src.get("text") or "").strip()
        if text:
            log.info(
                "doc_eval_agent: read source from backend uuid=%s chars=%d doc_id=%s for %s",
                uuid[:12], len(text), src.get("document_id"), candidate[:80],
            )
            return text, src.get("document_id")
        log.info(
            "doc_eval_agent: backend has no text for uuid=%s (TTL expired / never ingested) for %s",
            uuid[:12], candidate[:80],
        )
    return None, None


_ALERT_INCLUDE_KEYS = {"organization", "alert_type", "event_title", "event_start_date_time", "source_url"}
# before/after HTML snapshots are ingested into the backend knowledge base via
# bubble.page_snapshot_ingest and reached through search_knowledge_base — not
# inlined into the QA prompt. See docs/knowledge-base-integration.md.

_NA_VALUES = frozenset({"N/A", "N/A.", "-", ""})


def _extract_std_id(val: object) -> str:
    """Extract plain standardized_id string from list-of-dicts or plain string."""
    if isinstance(val, list) and val:
        first = val[0]
        return str(first.get("standardized_id", "") if isinstance(first, dict) else first).strip()
    return str(val or "").strip()


def _extract_agenda_title(val: object) -> str:
    """Extract plain agenda_item_title string from list-of-dicts or plain string."""
    if isinstance(val, list) and val:
        first = val[0]
        return str(first.get("agenda_item_title", "") if isinstance(first, dict) else first).strip()
    return str(val or "").strip()


def _extract_official_title(val: object) -> str:
    """Extract official_title string from list-of-dicts or plain string."""
    if isinstance(val, list) and val:
        first = val[0]
        return str(first.get("official_title", "") if isinstance(first, dict) else first).strip()
    return str(val or "").strip()


def make_doc_eval_row_key(row: dict) -> str:
    """Stable per-row eval key: call_id | url_filename | discriminator.

    Uses doc_extraction_id (unique per extract_document_data call) when available,
    falling back to agent_call_id for old rows that predate that field.
    Discriminator priority: std_id → agenda title → official title → number → bare.
    Handles both list-of-dicts (post-normalization) and plain string (old rows)."""
    call_id = row.get("doc_extraction_id") or row.get("agent_call_id", "unknown")

    lib_url = (row.get("library_item_url") or "").strip()
    # When library_item_url is compound, use the per-row specific URL for a stable slug
    # so rows about different documents within the same extraction call get distinct keys.
    specific_url = (row.get("document_url_web_tracking_agent") or "").strip()
    url_for_slug = (
        specific_url
        if (";" in lib_url and specific_url and specific_url.upper() not in _NA_VALUES)
        else lib_url
    )
    url_slug = url_for_slug.rstrip("/").split("/")[-1].split("?")[0] if url_for_slug and url_for_slug.upper() not in _NA_VALUES else ""

    def _k(*parts: str) -> str:
        segments = [call_id] + [p for p in parts if p]
        return "|".join(segments)

    std_id = _extract_std_id(
        row.get("agenda_item_standardized_id") or row.get("agenda_items_standardized_id")
    )
    if std_id and std_id.upper() not in _NA_VALUES:
        return _k(url_slug, std_id)
    title = _extract_agenda_title(
        row.get("agenda_item_title_chronicle_topic")
        or row.get("agenda_item_bridgeway_title_chronicle_topic")
        or row.get("agenda_item_title")
        or row.get("agenda_items")
    )
    if title and title.upper() not in _NA_VALUES:
        return _k(url_slug, title)
    official = _extract_official_title(row.get("agenda_item_title_official"))
    if official and official.upper() not in _NA_VALUES:
        return _k(url_slug, official)
    number = str(row.get("number") or "").strip()
    if number and number.upper() not in _NA_VALUES and number != "0":
        return _k(url_slug, f"item_{number}")
    return _k(url_slug)


_INLINE_CHAR_LIMIT = 240_000  # mirror of bubble/document_agent.py — spec §103


def _build_user_message(
    rows: list[dict],
    eval_row_keys: list[str],
    alert_row: dict | None = None,
    doc_text: str | None = None,
) -> str:
    """
    Build the QA agent prompt for one or more agenda item rows from the same extraction call.

    Source + HTML are reached the SAME way the extraction agent reached them
    (bubble/document_agent.py):

    - Source: inlined under `=== SOURCE DOCUMENT ===`; when ≥ _INLINE_CHAR_LIMIT
      chars the first 240 k are inlined with a truncation marker and the agent
      gets a `search_source_document(query)` tool (wired by the caller).
    - Before/after HTML: NOT inlined — ingested to the backend page-snapshot
      namespaces (idempotent against the extraction's own upload) and added
      to the agent's `search_knowledge_base` scope by the caller.
    - If backend has no cached source text (TTL expired / never ingested),
      the SOURCE DOCUMENT section is explicitly marked UNAVAILABLE instead
      of being silently dropped.
    """
    first = rows[0]
    document_name = str(first.get("library_item_title") or first.get("document_title") or "N/A")
    is_transcript = first.get("extraction_source") == "transcript"
    if is_transcript:
        document_url = f"transcript:{first.get('transcript_s3_key', 'N/A')}"
    else:
        document_url = str(first.get("library_item_url") or "N/A")

    parts = [
        "## Source Document",
        f"Document title: {document_name}",
        f"URL: {document_url}",
        "(The complete source document is inlined below under === SOURCE DOCUMENT ===. "
        "Use search_knowledge_base for reference collections AND for the before/after "
        "HTML snapshots of the page that triggered this extraction — do NOT search for "
        "the source document's own contents.)",
    ]

    if alert_row:
        alert_context = {k: v for k, v in alert_row.items() if k in _ALERT_INCLUDE_KEYS}
        parts += [
            "\n## Alert Context (the pipeline alert that triggered this extraction)",
            json.dumps(alert_context, indent=2, default=str),
        ]

    # Inline the source document text with the same size-tiered handling as
    # bubble/document_agent.py. When oversized, _run_agent_async wires a
    # second tool `search_source_document(query)` scoped to this doc.
    if doc_text and doc_text.strip():
        src_body = doc_text.strip()
        src_total = len(src_body)
        if src_total > _INLINE_CHAR_LIMIT:
            inlined = src_body[:_INLINE_CHAR_LIMIT]
            parts += [
                f"\n## === SOURCE DOCUMENT — {document_name} ===",
                f"(This document is {src_total:,} chars total. The first {_INLINE_CHAR_LIMIT:,} "
                "chars are inlined below as authoritative, complete context for THIS portion. "
                "For sections beyond this truncation point, use the search_source_document(query) "
                "tool — it searches ONLY this document.)",
                inlined,
                f"\n[SOURCE TRUNCATED AT {_INLINE_CHAR_LIMIT:,} CHARS — "
                f"{src_total - _INLINE_CHAR_LIMIT:,} chars remain. "
                "Use search_source_document to retrieve them.]",
            ]
        else:
            parts += [
                f"\n## === SOURCE DOCUMENT — {document_name} ===",
                "(This is the complete, authoritative source text. "
                "Do NOT search for its contents — grade fields directly from this text.)",
                src_body,
            ]
    else:
        # Honest unavailable marker — the previous behavior silently dropped
        # the section while still claiming it was "inlined below", which let
        # the agent grade against nothing (or against unrelated HTML).
        parts += [
            f"\n## === SOURCE DOCUMENT — UNAVAILABLE ===",
            "The authoritative source text could not be loaded from the backend "
            "knowledge base (TTL expired, never ingested, or backend unreachable). "
            "DO NOT fabricate content from the alert context, the before/after HTML "
            "search results, or reference-collection hits. Score any field that "
            "depends on the source document body as `Partially Correct` with "
            "reasoning `source_unavailable: cannot verify from backend-cached text`. "
            "Fields derivable from the extraction row itself (schema shape, URL "
            "format, obvious type tags) may still be scored normally.",
        ]

    # ORG_TREE_INJECTION_ENABLED gates whether the full org hierarchy is dumped
    # into the QA grader's context. Default: true. When false, the grader relies on
    # search_knowledge_base against ba:organizations to validate the organization
    # field. See A/B window started 2026-11-02.
    import os
    if os.environ.get("ORG_TREE_INJECTION_ENABLED", "false").strip().lower() in ("true", "1", "yes"):
        from bubble.org_tree import get_org_tree
        org_tree = get_org_tree()
        if org_tree:
            parts += ["\n## Organization Reference (valid org names)", org_tree]

    parts.append(f"\n## Document Extraction Output ({len(rows)} agenda item row(s) to evaluate)")
    for key, row in zip(eval_row_keys, rows):
        extraction_json = json.dumps(
            {k: v for k, v in row.items() if k not in _EXCLUDE_KEYS},
            indent=2,
            default=str,
        )
        parts += [f"\n### Row: {key}\n```json", extraction_json, "```"]

    parts += [
        "\nEvaluate every field in each row above against the source document. "
        "Return a JSON object with one key per eval_row_key. Each value is itself a JSON object "
        "where each field name maps to:\n"
        '{"score": "Correct" | "Partially Correct" | "Incorrect", "reasoning": "<evidence-based explanation>"}\n\n'
        "Reasoning MUST be auditable — cite specific evidence from the document content:\n"
        "- Quote or reference the source document text that supports your score\n"
        "- If the agent output is wrong, state what the correct answer should be\n\n"
        'Each per-row object must also include an "overall_summary" key: '
        '{"correct": N, "partially_correct": N, "incorrect": N, "total": N, "pattern": "<any systematic patterns>"}\n\n'
        "Top-level output structure:\n"
        '{"<eval_row_key>": {"<field>": {"score": ..., "reasoning": ...}, ..., "overall_summary": {...}}, ...}'
    ]

    return "\n".join(parts)


async def _run_agent_async(
    system_prompt: str,
    user_content: str,
    model: str,
    reasoning_effort: str,
    namespaces: list[str],
    eval_row_keys: list[str],
    field_names: list[str] | None = None,
    trace_id: str | None = None,
    oversized_source_document_id: int | None = None,
) -> dict:
    """Run the agents SDK inside an ALREADY-running event loop.

    Tool wiring mirrors bubble/document_agent.py:
    - `search_knowledge_base(query)` POSTs to /knowledge/search with the
      caller-supplied namespaces (reference collections + the page-snapshot
      namespaces the extraction wrote). The source document is in-prompt;
      the source namespace is NOT in scope.
    - When `oversized_source_document_id` is set (source body exceeded
      _INLINE_CHAR_LIMIT and was truncated), a second tool
      `search_source_document(query)` is wired that POSTs to /knowledge/search
      scoped to the source's backend document_id — same pattern as
      document_agent._run_with_pgvector.
    """
    from agents import Agent, Runner, ModelSettings, function_tool
    from agents.model_settings import Reasoning
    from bubble.doc_extraction_ingest import search as backend_search

    @function_tool
    async def search_knowledge_base(query: str) -> str:
        """Search the reference knowledge base and the page-change HTML
        snapshots. The source document is already inlined in your prompt — do
        NOT search for its contents. Use this for reference collections
        (Chronicles, Newsreels, NAIC Guidelines, proceedings, organizations)
        and for link metadata on the before/after HTML of the page that
        triggered this extraction (Updated: labels, link titles, tab
        context). Returns ranked hits with title, date, section, content."""
        try:
            resp = backend_search(
                query,
                namespaces,
                # document_id intentionally NOT passed here — see
                # bubble/document_agent.py for the full rationale. Passing
                # source_document_id scoped every search to the source PDF
                # only, making page-snapshot and reference namespaces
                # unreachable.
                limit=10,
                trace_id=trace_id,
            )
        except Exception as e:
            log.warning("search_knowledge_base backend error: %s", e)
            return f"(search failed: {e})"
        results = resp.get("results") or []
        _q_short = (query or "").replace("\n", " ")[:200]
        log.info(
            "search_knowledge_base[doc_eval_agent] trace=%s query=%r hits=%d",
            str(trace_id)[:20] if trace_id else "-",
            _q_short,
            len(results),
        )
        if not results:
            return "No matching content found in the reference knowledge base."
        lines = []
        for i, r in enumerate(results, start=1):
            title = str(r.get("title") or "").strip() or "(untitled)"
            date = str(r.get("date") or "").strip()
            ct = str(r.get("content_type") or "").strip()
            score = r.get("score")
            page_lo = r.get("page_no")
            page_hi = r.get("page_end")
            pages = f" pp.{page_lo}-{page_hi}" if page_lo and page_hi else (f" p.{page_lo}" if page_lo else "")
            section = ""
            sp = r.get("section_path")
            if isinstance(sp, list) and sp:
                section = f" § {' > '.join(str(s) for s in sp)}"
            doc_id = r.get("document_id")
            header = f"[{i}] {title}"
            if date: header += f" ({date})"
            if ct: header += f" [{ct}]"
            if pages: header += pages
            if section: header += section
            if doc_id is not None: header += f" — document {doc_id}"
            if score is not None:
                try: header += f" — score {float(score):.2f}"
                except Exception: pass
            content = str(r.get("content") or "").strip()
            lines.append(header)
            lines.append(content)
            lines.append("")
        return "\n".join(lines).rstrip()

    agent_tools = [search_knowledge_base]
    if oversized_source_document_id is not None:
        @function_tool
        async def search_source_document(query: str) -> str:
            """Search inside the TRUNCATED source document.

            The source document inlined in your prompt was too large to fit
            whole; only the first portion is above. Use this tool to retrieve
            specific sections from the rest of the document — call it with
            the exact phrase or heading you need. Scoped to this one source
            document only; no reference collections, no HTML snapshots.
            Returns ranked hits with page numbers and chunk content."""
            try:
                resp = backend_search(
                    query,
                    [],  # empty namespaces — document_id scoping is exact-leg
                    document_id=oversized_source_document_id,
                    limit=10,
                    trace_id=trace_id,
                )
            except Exception as e:
                log.warning("search_source_document backend error: %s", e)
                return f"(search failed: {e})"
            results = resp.get("results") or []
            _q_short = (query or "").replace("\n", " ")[:200]
            log.info(
                "search_source_document[doc_eval_agent] trace=%s doc_id=%s query=%r hits=%d",
                str(trace_id)[:20] if trace_id else "-",
                oversized_source_document_id,
                _q_short,
                len(results),
            )
            if not results:
                return "No matching content found in the source document."
            lines = []
            for i, r in enumerate(results, start=1):
                page_lo = r.get("page_no"); page_hi = r.get("page_end")
                pages = f" pp.{page_lo}-{page_hi}" if page_lo and page_hi else (f" p.{page_lo}" if page_lo else "")
                header = f"[{i}]{pages}"
                content = str(r.get("content") or "").strip()
                lines.append(header); lines.append(content); lines.append("")
            return "\n".join(lines).rstrip()
        agent_tools.append(search_source_document)

    agent = Agent(
        name=_CHAT_ID,
        instructions=system_prompt,
        tools=agent_tools,
        model=model,
        model_settings=ModelSettings(
            reasoning=Reasoning(effort=reasoning_effort),
            verbosity=reasoning_effort,
        ),
    )
    result = await Runner.run(agent, input=user_content, max_turns=25)
    gathered = result.final_output or ""

    # Telemetry — Step 1 (Agents SDK with pgvector tools)
    try:
        from bubble.usage_telemetry import extract_agents_sdk_usage, post_usage
        u = extract_agents_sdk_usage(result)
        if u["requests"]:
            post_usage(
                "document_qa_eval", model,
                u["input_tokens"], u["output_tokens"],
                cached_input_tokens=u["cached_input_tokens"],
                reasoning_tokens=u["reasoning_tokens"],
                requests_count=u["requests"],
            )
    except Exception:
        pass  # telemetry must never break the eval

    if not gathered:
        return {"error": "Agent returned empty output"}

    keys_str = ", ".join(f'"{k}"' for k in eval_row_keys)
    field_names_str = ", ".join(f'"{k}"' for k in (field_names or []))
    from bubble.openai_client import chat_json
    messages = [
        {
            "role": "system",
            "content": (
                "You are a JSON formatter. Given the QA evaluation analysis below, produce a JSON object "
                f"with exactly these top-level keys (one per evaluated row): {keys_str}. "
                "Each value is a JSON object where each field maps to: "
                '{"score": "Correct" | "Partially Correct" | "Incorrect", "reasoning": "<evidence-based explanation>"}. '
                + (
                    f"Use EXACTLY these field names as the inner score keys (same as the extraction JSON field names): {field_names_str}. "
                    "Do NOT use display labels or human-readable names — use only the exact field names listed above. "
                    if field_names_str else ""
                ) +
                'Each per-row object must also include an "overall_summary" key: '
                '{"correct": N, "partially_correct": N, "incorrect": N, "total": N, "pattern": "<systematic patterns>"}.'
            ),
        },
        {"role": "user", "content": gathered},
    ]
    return chat_json(messages, model=model, reasoning_effort=reasoning_effort, surface="document_qa_eval")


def _prepare_eval_args(rows: list[dict], alert_row: dict | None = None) -> dict:
    """Synchronous prep for one evaluation group. Returns all args needed by the agent call.

    Mirrors bubble/document_agent.py:
    - Source text: `_read_source_from_backend(url)` reads the extraction's
      already-ingested, Docling-processed text via document_text(doc_uuid).
    - Before/after HTML: `ingest_page_snapshots(acid, …)` idempotently
      re-asserts the two page-snapshot namespaces the extraction wrote under.
      Those namespaces are appended to the agent's search scope so the grader
      reaches link metadata (Updated: labels, titles) the same way the
      extraction did — no raw HTML in the prompt.
    """
    system_prompt = _get_system_prompt()
    model = _get_model()
    reasoning_effort = _get_reasoning_effort()

    first = rows[0]
    agent_call_id = str(first.get("agent_call_id") or "unknown").strip()
    is_transcript = first.get("extraction_source") == "transcript"
    oversized_source_document_id: int | None = None
    backend_document_id: int | None = None

    if is_transcript:
        # Transcripts live in our own S3 bucket, not NAIC — no WAF risk,
        # extraction and QA both read from S3 directly.
        document_url = str(first.get("transcript_s3_key") or "")
        doc_text = _fetch_transcript_from_s3(document_url) if document_url else None
        source_log_target = f"s3://{document_url}" if document_url else "(no transcript key)"
    else:
        document_url = str(first.get("library_item_url") or "")
        # When library_item_url is compound, the per-row specific URL points
        # at THIS row's document so we grade it against the right source.
        _specific = str(first.get("document_url_web_tracking_agent") or "").strip()
        vectorization_url = (
            _specific
            if (";" in document_url and _specific and _specific.upper() not in {"N/A", ""})
            else document_url
        )
        if vectorization_url and vectorization_url.upper() not in {"N/A", ""}:
            doc_text, backend_document_id = _read_source_from_backend(vectorization_url)
        else:
            doc_text = None
        source_log_target = vectorization_url[:80] if vectorization_url else "(no URL)"

    # Mirror extraction: only wire the search_source_document tool when the
    # source was actually truncated (same `_INLINE_CHAR_LIMIT` threshold as
    # `bubble/document_agent.py`). When the full source fits inline, the
    # agent has everything in its prompt and the extra tool is noise.
    if doc_text and len(doc_text) > _INLINE_CHAR_LIMIT:
        oversized_source_document_id = backend_document_id

    log.info(
        "doc_eval_agent: source for QA agent_call_id=%s target=%s — %s",
        agent_call_id, source_log_target,
        f"{len(doc_text):,} chars inlined from backend-cached text"
            if doc_text else "UNAVAILABLE — backend has no cached text for this URL",
    )

    # Before/after HTML: idempotently re-ingest to the SAME page-snapshot
    # namespaces the extraction wrote. Same deterministic (acid, side) uuids
    # → backend returns status=cached → zero re-indexing cost. Then the two
    # returned namespace strings are appended to search_knowledge_base scope.
    page_snapshot_namespaces: list[str] = []
    run_id = str(first.get("run_id") or "")
    target_id = str(first.get("target_id") or "")
    run_timestamp = first.get("run_timestamp")
    if agent_call_id != "unknown" and run_id and target_id and run_timestamp and not is_transcript:
        try:
            from storage.page_change_s3 import fetch_page_html
            if isinstance(run_timestamp, str):
                from datetime import datetime, timezone
                run_timestamp = datetime.fromisoformat(run_timestamp).timestamp()
            before_html, after_html = fetch_page_html(run_id, target_id, run_timestamp)
            if before_html or after_html:
                from bubble.page_snapshot_ingest import ingest_page_snapshots
                page_snapshot_namespaces = ingest_page_snapshots(
                    agent_call_id, before_html or "", after_html or "",
                )
                log.info(
                    "doc_eval_agent: page-snapshot namespaces armed for QA acid=%s count=%d",
                    agent_call_id[:12], len(page_snapshot_namespaces),
                )
        except Exception as e:
            log.warning(
                "doc_eval_agent: page snapshot setup failed for acid=%s: %s — proceeding without",
                agent_call_id[:12], e,
            )

    eval_row_keys = [make_doc_eval_row_key(row) for row in rows]
    user_message = _build_user_message(
        rows, eval_row_keys,
        alert_row=alert_row,
        doc_text=doc_text,
    )

    seen_fields: set[str] = set()
    field_names: list[str] = []
    for row in rows:
        for k in row.keys():
            if k not in _EXCLUDE_KEYS and k not in seen_fields:
                field_names.append(k)
                seen_fields.add(k)

    namespaces: list[str] | None = None
    if _pgvector_enabled():
        # Reference namespaces + the page-snapshot namespaces we just re-armed.
        # Strip any document-extraction:* / page-snapshot:* left in the
        # DynamoDB config (they're populated per-invocation, not via config).
        # The source document namespace is NOT in scope — source is inlined.
        namespaces = [
            ns for ns in _get_pgvector_namespaces()
            if not str(ns).startswith("document-extraction:")
            and not str(ns).startswith("page-snapshot:")
        ]
        namespaces.extend(page_snapshot_namespaces)

    return {
        "system_prompt": system_prompt,
        "model": model,
        "reasoning_effort": reasoning_effort,
        "user_message": user_message,
        "agent_call_id": agent_call_id,
        "eval_row_keys": eval_row_keys,
        "field_names": field_names,
        "namespaces": namespaces,
        "doc_text": doc_text,
        "oversized_source_document_id": oversized_source_document_id,
        "trace_id": agent_call_id if agent_call_id != "unknown" else None,
    }


async def _run_group_async(rows: list[dict], prepared: dict) -> list[dict]:
    """Run one evaluation group inside an already-running event loop (no pool management)."""
    system_prompt = prepared["system_prompt"]
    model = prepared["model"]
    reasoning_effort = prepared["reasoning_effort"]
    user_message = prepared["user_message"]
    agent_call_id = prepared["agent_call_id"]
    eval_row_keys = prepared["eval_row_keys"]
    field_names = prepared["field_names"]
    namespaces = prepared["namespaces"]

    if namespaces is not None:
        log.info(
            "doc_eval_agent: running (model=%s, ref+page_snapshot_namespaces=%d, oversized_source=%s) "
            "agent_call_id=%s rows=%d",
            model, len(namespaces),
            prepared.get("oversized_source_document_id"),
            agent_call_id, len(rows),
        )
        try:
            raw = await _run_agent_async(
                system_prompt, user_message, model, reasoning_effort, namespaces,
                eval_row_keys, field_names,
                trace_id=prepared.get("trace_id"),
                oversized_source_document_id=prepared.get("oversized_source_document_id"),
            )
            if not isinstance(raw, dict):
                return [{"error": "Agent returned non-dict response"}]
            return _flatten_scores(raw, rows, eval_row_keys)
        except Exception as e:
            import traceback
            log.error(
                "Doc eval agent failed agent_call_id=%s type=%s msg=%r\n%s",
                agent_call_id, type(e).__name__, str(e), traceback.format_exc(),
            )
            return [{"error": f"{type(e).__name__}: {e}"}]

    from bubble.openai_client import chat_json
    doc_text = prepared.get("doc_text")
    log.info(
        "doc_eval_agent: running via direct API (model=%s, pdf=%s) agent_call_id=%s rows=%d",
        model, "yes" if doc_text else "no", agent_call_id, len(rows),
    )
    keys_str = ", ".join(f'"{k}"' for k in eval_row_keys)
    field_names_str = ", ".join(f'"{k}"' for k in field_names)
    direct_system_prompt = (
        system_prompt
        + f"\n\nReturn a JSON object with exactly these top-level keys: {keys_str}. "
        f"Each value is an object whose score keys are EXACTLY these field names (same as the extraction JSON, not display labels): {field_names_str}. "
        "Each field maps to: {\"score\": \"Correct\" | \"Partially Correct\" | \"Incorrect\", \"reasoning\": \"...\"}. "
        "Also include an overall_summary key per row."
    )
    messages = [
        {"role": "system", "content": direct_system_prompt},
        {"role": "user", "content": user_message},
    ]
    try:
        raw = chat_json(messages, model=model, reasoning_effort=reasoning_effort, surface="document_qa_eval")
        if not isinstance(raw, dict):
            return [{"error": "Agent returned non-dict response"}]
        return _flatten_scores(raw, rows, eval_row_keys)
    except Exception as e:
        import traceback
        log.error(
            "Doc eval agent failed agent_call_id=%s type=%s msg=%r\n%s",
            agent_call_id, type(e).__name__, str(e), traceback.format_exc(),
        )
        return [{"error": f"{type(e).__name__}: {e}"}]


def evaluate_doc_extraction_call(rows: list[dict], alert_row: dict | None = None) -> list[dict]:
    """
    Run the doc extraction QA agent on one extraction call group.

    Single-call entry point (used by dashboard reruns). After the 2026-11-09
    migration off the direct-DB pgvector fork there is no asyncpg pool to open
    or close here — all retrieval goes through the backend /knowledge HTTP API.
    """
    if not rows:
        return []
    prepared = _prepare_eval_args(rows, alert_row)

    async def _single():
        return await _run_group_async(rows, prepared)

    try:
        from bubble.async_runner import run_sync as _run_sync
        return _run_sync(_single())
    except Exception as e:
        import traceback
        agent_call_id = rows[0].get("agent_call_id", "unknown")
        log.error(
            "Doc eval agent failed agent_call_id=%s type=%s msg=%r\n%s",
            agent_call_id, type(e).__name__, str(e), traceback.format_exc(),
        )
        return [{"error": f"{type(e).__name__}: {e}"}]


async def evaluate_doc_extraction_call_async(rows: list[dict], alert_row: dict | None = None) -> list[dict]:
    """Async variant — caller must manage pgvector pool lifetime (for batch eval)."""
    if not rows:
        return []
    prepared = _prepare_eval_args(rows, alert_row)
    return await _run_group_async(rows, prepared)


_PLACEHOLDER_REASONING = "No QA evaluation was provided for this row."


def _is_placeholder_scores(scores: dict) -> bool:
    """True when the formatter filled in placeholder Incorrect scores for a row the agent never evaluated.
    Detected by all scored fields having the sentinel reasoning string."""
    if not scores:
        return False
    scored = [v for v in scores.values() if isinstance(v, dict) and "score" in v]
    return bool(scored) and all(v.get("reasoning") == _PLACEHOLDER_REASONING for v in scored)


def _flatten_scores(raw: dict, rows: list[dict], eval_row_keys: list[str]) -> list[dict]:
    """Convert the agent's {eval_row_key: {field_scores}} response into per-row result dicts.

    Rows where the formatter produced placeholder "No QA evaluation" scores (because the
    first-pass agent truncated before reaching them) are returned with empty eval_scores so
    they are not stored as false 0/16 results.
    """
    results = []
    for key, row in zip(eval_row_keys, rows):
        scores = raw.get(key, {})
        if isinstance(scores, dict):
            overall_summary = scores.pop("overall_summary", None)
        else:
            scores = {}
            overall_summary = None
        if _is_placeholder_scores(scores):
            log.warning(
                "doc_eval_agent: row %s not evaluated by agent (formatter placeholder) — skipping storage",
                key,
            )
            scores = {}
            overall_summary = None
        results.append({
            "eval_row_key": key,
            "eval_scores": scores,
            "overall_summary": overall_summary,
        })
    return results
