"""
LLM agent that extracts structured document data for a detected document,
using the DynamoDB `chat:document-data-extraction` config.

Enabled via PAGE_CHANGE_AGENT_ENABLED=true (shares the same feature flag as page_change_agent).

When PGVECTOR_ENABLED=true and DB credentials are present, the agent runs via
the OpenAI Agents SDK with pgvector search tools, giving it access to the full
knowledge base.

Output is fully dynamic — whatever fields the DynamoDB config instructs the model
to return are stored verbatim. No hardcoded output schema.
Results are stored in a separate S3 table: alerts/document_extractions_table.jsonl
"""

import asyncio
import json
import logging
import os
import re
from datetime import datetime, timezone

from storage.doc_schema import DOC_PIPELINE_FIELDS

log = logging.getLogger(__name__)

_CHAT_ID = "document-data-extraction"

# Alert types historically used to gate document extraction. Retained as a
# reference list only — the gate is now URL-based (see should_run_for_alert
# below). Downstream consumers (dashboard, QA rubric) still reference these
# strings for display/scoring, so the list is useful documentation even though
# the pipeline no longer branches on it.
DOCUMENT_ALERT_TYPES = frozenset({
    "New Agenda",
    "New Materials",
    "New Agenda & Materials",
    "Updated Agenda",
    "Updated Materials",
    "Updated Agenda & Materials",
    "New Request for Comment",
    "Updated Request for Comment",
    "New Effective Date",
    "Updated Effective Date",
    "New or Updated Report or Other Resource",
    "New Article",
})

_FALLBACK_SYSTEM_PROMPT = """\
You are a document data extraction assistant. Given a document name and URL,
extract structured data from the document and return it as a single JSON object.
Return ONLY valid JSON — no markdown fences, no commentary outside the JSON.
"""

# Appended only for the pgvector (Agents SDK) path where the model outputs free text.
# For the direct Responses API path, structured outputs enforce the format.
_JSON_OUTPUT_SUFFIX = """

## Output Format
For documents with multiple agenda items, cover each in sequential order (number = 1, 2, 3...).
All document-level fields (organization, dates, document type, URLs) repeat for every agenda item.
If the document contains no distinct agenda items, report a single entry with agenda_item_title = "N/A".
Return your analysis as structured JSON.
"""

# Lazily loaded from DynamoDB; None means not yet fetched
_dynamo_config: dict | None = None


def _load_dynamo_config() -> dict:
    global _dynamo_config
    if _dynamo_config is None:
        from config.chatkit_config import get_chat_config
        _dynamo_config = get_chat_config(_CHAT_ID)
    return _dynamo_config


def _get_base_system_prompt() -> str:
    """System prompt without JSON output suffix — for structured outputs path."""
    cfg = _load_dynamo_config()
    return cfg.get("instructions") or _FALLBACK_SYSTEM_PROMPT


def _get_system_prompt() -> str:
    """System prompt with JSON output suffix appended — for pgvector/text path."""
    return _get_base_system_prompt() + _JSON_OUTPUT_SUFFIX


def _get_model() -> str:
    cfg = _load_dynamo_config()
    return cfg.get("model") or "gpt-5.4"


def _get_reasoning_effort() -> str:
    cfg = _load_dynamo_config()
    return cfg.get("reasoning_effort") or "low"


def _get_pgvector_namespaces() -> list[str]:
    cfg = _load_dynamo_config()
    ns = cfg.get("pgvector_namespaces")
    if isinstance(ns, list):
        return ns
    return [
        "bubble-data", "art-chronicles", "art-newsreels",
        "naic-guidelines", "naic-proceedings",
        "international-guidelines", "ratings-agencies",
    ]


# ---------------------------------------------------------------------------
# Structured Outputs schema helpers (mirrors page_change_agent pattern)
# ---------------------------------------------------------------------------

# Reuse the sanitizer from page_change_agent to keep logic in one place
def _get_output_json_schema() -> dict | None:
    """Return the structured output schema from DynamoDB, sanitized for OpenAI, or None if not set."""
    cfg = _load_dynamo_config()
    schema = cfg.get("output_json_schema")
    if not isinstance(schema, dict):
        return None
    from bubble.page_change_agent import _sanitize_schema_for_openai
    return _sanitize_schema_for_openai(schema)


def _get_output_json_schema_name() -> str:
    cfg = _load_dynamo_config()
    return cfg.get("output_json_schema_name") or "document_extraction"


def _get_output_json_schema_strict() -> bool:
    cfg = _load_dynamo_config()
    v = cfg.get("output_json_schema_strict")
    return bool(v) if v is not None else True


def get_config_hash() -> str:
    """MD5 of the current system prompt + model — used to detect config changes."""
    import hashlib
    cfg = _load_dynamo_config()
    key = (cfg.get("instructions") or _FALLBACK_SYSTEM_PROMPT) + "|" + (cfg.get("model") or "")
    return hashlib.md5(key.encode("utf-8")).hexdigest()


def _pgvector_enabled() -> bool:
    """Returns True when the ChatKit backend API is reachable.

    Historical name kept because many call sites reference it. What this
    actually gates is whether the hosted knowledge-base search endpoint is
    usable (needs CHATKIT_INTERNAL_API_KEY). The direct-DB pgvector path and
    its DB creds were removed 2026-11-09 — the backend now owns retrieval.
    """
    return bool(os.environ.get("CHATKIT_INTERNAL_API_KEY", "").strip())


# ---------------------------------------------------------------------------
# Agents SDK path (backend knowledge-base API)
# ---------------------------------------------------------------------------

async def _run_with_pgvector(
    system_prompt: str,
    user_content: str,
    model: str,
    reasoning_effort: str,
    reference_namespaces: list[str],
    json_schema: dict | None = None,
    json_schema_name: str = "document_extraction",
    json_schema_strict: bool = True,
    trace_id: str | None = None,
    oversized_source_document_id: int | None = None,
) -> dict:
    """
    Two-step extraction:
      1. Run the Agents SDK with the backend's /knowledge/search endpoint as
         the agent's search tool. The source document is already inlined into
         user_content by the caller (via GET /knowledge/document-extraction/
         {doc_uuid}/text). search_knowledge_base reaches the reference
         collections (Chronicles, Newsreels, Guidelines, Proceedings, etc.)
         PLUS the before/after page-snapshot namespaces — the agent uses it
         to retrieve link metadata (`Updated:` labels etc.) from the HTML.
      2. Make one Structured Outputs call to reformat the gathered information
         into the exact DynamoDB schema.

    reference_namespaces must NOT include any document-extraction:* namespaces
    for the source document — it's inlined. It MAY include page-snapshot:*
    namespaces for the before/after HTML.

    oversized_source_document_id: when the caller detected the source was too
    large to fully inline (>~60k tokens per Biraj's spec line 103), they
    truncated the inlined copy and pass the backend's document_id here. We
    wire up a second tool, search_source_document(query), that scopes a
    backend search to just that one document — so the agent can retrieve
    the tail that didn't fit in the prompt.
    """
    from agents import Agent, Runner, ModelSettings, function_tool
    from agents.model_settings import Reasoning
    from bubble.doc_extraction_ingest import search as backend_search

    @function_tool
    async def search_knowledge_base(query: str) -> str:
        """Search the knowledge base for context relevant to this extraction.

        Scope:
        - Reference collections: Chronicles, Newsreels, NAIC Guidelines,
          proceedings, organizations — use to look up related prior Newsreels,
          existing Chronicle Topics, calendar items, library items, org names.
        - Before/after HTML snapshots of the page that triggered this extraction —
          use to find link metadata like `Updated: MM/DD/YYYY` labels,
          link filenames, which tab a document appears under, etc.

        The source document you are extracting from is already inlined in your
        prompt under `=== SOURCE DOCUMENT ===` — do NOT search for its contents.

        Returns ranked hits with title, date, section, content."""
        try:
            resp = backend_search(
                query,
                reference_namespaces,
                # NOTE: document_id was previously passed here (=source_document_id)
                # but it scopes the backend search to a single document — the
                # inlined source PDF. That made page-snapshot:* and every other
                # namespace unreachable (search returned 0 hits on all queries
                # except those that happened to match source chunks). Confirmed
                # by log analysis on 2026-11-19 bulk rerun: 48/58 extractions
                # reported date_published=N/A because every search was silently
                # restricted to the source PDF.
                limit=10,
                trace_id=trace_id,
            )
        except Exception as e:
            log.warning("search_knowledge_base backend error: %s", e)
            return f"(search failed: {e})"
        results = resp.get("results") or []
        # INFO-level query trace so we can see exactly what the agent searched
        # for and how many hits it received per call. One line per tool
        # invocation; keep the query short so we don't blow up CloudWatch.
        _q_short = (query or "").replace("\n", " ")[:200]
        log.info(
            "search_knowledge_base[document_agent] trace=%s query=%r hits=%d",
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

    # Wire a second tool ONLY when the caller truncated an oversized source
    # document. Per Biraj's spec (line 103): "Above ~60k tokens, inline the
    # first pages and use `search(…, document_id=source['document_id'])` for
    # the rest." The additional tool is scoped to just this one document, so
    # it never competes with the reference-collection searches.
    agent_tools = [search_knowledge_base]
    if oversized_source_document_id is not None:
        @function_tool
        async def search_source_document(query: str) -> str:
            """Search inside the TRUNCATED source document.

            The source document inlined in your prompt was too large to fit
            whole; only the first pages are above. Use this tool to retrieve
            specific sections from the rest of the document — call it with
            the exact phrase or heading you need. Scoped to this one source
            document only; no reference collections, no HTML snapshots.
            Returns ranked hits with page numbers and the chunk content."""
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
                "search_source_document[document_agent] trace=%s doc_id=%s query=%r hits=%d",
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
    from bubble.usage_telemetry import extract_agents_sdk_usage, post_usage
    u = extract_agents_sdk_usage(result)
    if u["requests"]:
        post_usage(
            "document_data_extraction", model,
            u["input_tokens"], u["output_tokens"],
            cached_input_tokens=u["cached_input_tokens"],
            reasoning_tokens=u["reasoning_tokens"],
            requests_count=u["requests"],
        )

    if not gathered:
        return {}

    # Chunked logging so CloudWatch truncation doesn't hide the full Step 1 output
    # (CloudWatch has no per-event char cap, but string arguments to log.info still
    # go through python logging with no truncation — the old [:2000] was ours).
    _s1_len = len(gathered)
    log.info("document_agent [STEP1_OUTPUT] chars=%d (full output follows in chunks):", _s1_len)
    _CHUNK = 4000
    for _i in range(0, _s1_len, _CHUNK):
        log.info("document_agent [STEP1_CHUNK %d-%d]: %s", _i, _i + _CHUNK, gathered[_i:_i + _CHUNK])

    # Step 2: enforce schema via Structured Outputs so output always matches DynamoDB schema
    if json_schema:
        from bubble.openai_client import chat_json
        messages = [
            {
                "role": "system",
                "content": (
                    "You are a JSON formatter. Format the document extraction analysis below "
                    "into the required schema. The schema expects an 'agenda_items' array with "
                    "exactly one element per agenda item covered in the analysis — do NOT collapse "
                    "multiple agenda items into a single element. Repeat all document-level fields "
                    "(organization, document title, type, dates, URLs) on every element. "
                    "Use only data from the analysis — do not invent values. "
                    "For required string fields with no explicit value, output 'N/A'."
                ),
            },
            {"role": "user", "content": gathered},
        ]
        _step2_result = chat_json(
            messages,
            model=model,
            reasoning_effort=reasoning_effort,
            json_schema=json_schema,
            json_schema_name=json_schema_name,
            json_schema_strict=json_schema_strict,
            surface="document_data_extraction",
        )
        # Log the Step 2 output (chunked) and a summary of the item count so the
        # Step 1 vs Step 2 drop (if any) is immediately visible in CloudWatch.
        try:
            _s2_json = json.dumps(_step2_result)
            _ai = _step2_result.get("agenda_items") if isinstance(_step2_result, dict) else None
            _ai_count = len(_ai) if isinstance(_ai, list) else -1
            log.info("document_agent [STEP2_OUTPUT] agenda_items_count=%d chars=%d:", _ai_count, len(_s2_json))
            for _i in range(0, len(_s2_json), _CHUNK):
                log.info("document_agent [STEP2_CHUNK %d-%d]: %s", _i, _i + _CHUNK, _s2_json[_i:_i + _CHUNK])
        except Exception as _e:
            log.warning("document_agent [STEP2_LOG] serialization failed: %s", _e)
        return _step2_result

    # Fallback if no schema: parse free text
    return _parse_output(gathered)


# ---------------------------------------------------------------------------
# Output parsing
# ---------------------------------------------------------------------------

def _parse_output(raw: str) -> dict:
    if not raw:
        return {}

    fenced = re.search(r"```(?:json)?\s*([\s\S]*?)```", raw)
    candidate = fenced.group(1).strip() if fenced else raw.strip()

    try:
        data = json.loads(candidate)
        if isinstance(data, dict):
            return data
    except (json.JSONDecodeError, ValueError):
        pass

    match = re.search(r"\{[\s\S]*\}", candidate)
    if match:
        try:
            data = json.loads(match.group(0))
            if isinstance(data, dict):
                return data
        except (json.JSONDecodeError, ValueError):
            pass

    log.debug("document_agent: could not parse JSON from output")
    return {}


# ---------------------------------------------------------------------------
# PDF fetch helper
# ---------------------------------------------------------------------------

_BROWSERY_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
    ),
    "Accept": (
        "text/html,application/xhtml+xml,application/xml;q=0.9,"
        "image/avif,image/webp,image/apng,*/*;q=0.8"
    ),
    "Accept-Language": "en-US,en;q=0.9",
    "Accept-Encoding": "gzip, deflate, br",
    "Connection": "keep-alive",
    "Upgrade-Insecure-Requests": "1",
    "Sec-Fetch-Dest": "document",
    "Sec-Fetch-Mode": "navigate",
    "Sec-Fetch-Site": "none",
    "Sec-Fetch-User": "?1",
    "Cache-Control": "max-age=0",
}

# CSS selectors in priority order — real body containers used on NAIC + other
# content sites. `_wait_for_article_text()` tries each one briefly before
# falling back to `body` so we do not read an unpopulated shell.
_ARTICLE_SELECTORS = (
    "article",
    "main",
    "[role='main']",
    "#block-system-main .node__content",  # Drupal content region (NAIC)
    ".node__content",
    "#main-content",
    ".field--name-body",
    ".content",
    "#content",
)


def _render_html_to_pdf_text(url: str) -> str | None:
    """Render an HTML page to text for the document-extraction agent.

    Three failure modes we've hit on NAIC pages drove the current shape:
    (a) Playwright reading `page.inner_text("body")` immediately after
        `domcontentloaded` returns an empty shell because the article body
        is injected by client-side JS *after* DOM parse. Fix: wait for a
        real article selector to appear, then optionally for networkidle,
        before reading text.
    (b) Requests fallback getting HTTP 403 with a bare Mozilla User-Agent —
        NAIC's WAF wants a full browser-like header set (Accept,
        Accept-Language, Sec-Fetch-*). Fix: send `_BROWSERY_HEADERS`.
    (c) Playwright's page.pdf() producing blank text on headless ECS fonts.
        Only used as a last resort after inner_text() failed, but kept
        because some pages don't have `article`/`main` and PDF beats empty.
    """
    from scrape.pdf_meeting_meta import _extract_plain_text

    # --- Playwright path ---
    inner_text: str = ""
    pdf_bytes: bytes | None = None
    try:
        from playwright.sync_api import sync_playwright
        with sync_playwright() as pw:
            browser = pw.chromium.launch(
                headless=True,
                args=["--no-sandbox", "--disable-blink-features=AutomationControlled"],
            )
            ctx = browser.new_context(
                user_agent=_BROWSERY_HEADERS["User-Agent"],
                extra_http_headers={
                    k: v for k, v in _BROWSERY_HEADERS.items() if k != "User-Agent"
                },
                viewport={"width": 1280, "height": 900},
            )
            page = ctx.new_page()
            try:
                # `domcontentloaded` fires as soon as the DOM is parsed — fast,
                # but may precede JS-rendered content. Follow with a short
                # selector wait so the actual article body is populated before
                # we read it. Avoids the "0 text extracted" outcome on NAIC
                # newsroom articles.
                page.goto(url, wait_until="domcontentloaded", timeout=30_000)
                matched_selector = None
                for sel in _ARTICLE_SELECTORS:
                    try:
                        page.wait_for_selector(sel, timeout=5_000, state="attached")
                        matched_selector = sel
                        break
                    except Exception:
                        continue
                # Give JS one more beat — networkidle has a short timeout so we
                # don't hang on long-polling analytics scripts. Non-fatal on
                # timeout; we still try to read text.
                try:
                    page.wait_for_load_state("networkidle", timeout=4_000)
                except Exception:
                    pass
                # Prefer the article wrapper's text if we found one — avoids
                # picking up nav/footer boilerplate. Fall back to body.
                target_selector = matched_selector or "body"
                try:
                    inner_text = page.inner_text(target_selector) or ""
                except Exception:
                    inner_text = page.inner_text("body") or ""
                if inner_text and len(inner_text.strip()) > 200:
                    log.info(
                        "document_agent: extracted HTML inner_text (%d chars, selector=%s) from %s",
                        len(inner_text), target_selector, url[:80],
                    )
                    return inner_text.strip()
                # inner_text still too short — try PDF render as last resort.
                pdf_bytes = page.pdf(format="A4")
            finally:
                browser.close()
        if pdf_bytes:
            text = _extract_plain_text(pdf_bytes)
            if text and text.strip():
                log.info("document_agent: rendered HTML→PDF (%d chars) from %s", len(text), url[:80])
                return text.strip()
            log.warning("document_agent: HTML→PDF rendered but extracted no text from %s", url[:80])
    except Exception as e:
        log.warning("document_agent: HTML render failed for %s (%s) — trying requests fallback", url[:80], e)

    # --- requests + BeautifulSoup fallback ---
    try:
        import requests as _requests
        from bs4 import BeautifulSoup
        resp = _requests.get(url, timeout=20, headers=_BROWSERY_HEADERS)
        if resp.status_code == 200:
            soup = BeautifulSoup(resp.text, "html.parser")
            for tag in soup(["script", "style", "nav", "header", "footer"]):
                tag.decompose()
            # Prefer article/main container text when present, same priority
            # as the Playwright path, so requests doesn't dilute output with
            # site chrome.
            container = None
            for sel in _ARTICLE_SELECTORS:
                try:
                    container = soup.select_one(sel)
                except Exception:
                    container = None
                if container: break
            text = (container or soup).get_text(separator="\n", strip=True)
            if text and text.strip():
                log.info("document_agent: extracted HTML text via requests (%d chars) from %s", len(text), url[:80])
                return text.strip()
        log.warning("document_agent: requests fallback got status %s for %s", resp.status_code, url[:80])
    except Exception as e:
        log.warning("document_agent: requests fallback failed for %s: %s", url[:80], e)

    return None


def _docx_bytes_to_text(data: bytes) -> str:
    """Extract plain text from a .docx binary via python-docx.

    Walks paragraphs and table cells in document order and joins non-empty
    strings with newlines. Mirrors the shape of _extract_plain_text() for PDFs
    so the downstream ingest pipeline is format-agnostic.
    """
    import io
    from docx import Document
    doc = Document(io.BytesIO(data))
    lines: list[str] = []
    for para in doc.paragraphs:
        txt = (para.text or "").strip()
        if txt:
            lines.append(txt)
    for table in doc.tables:
        for row in table.rows:
            row_cells = []
            for cell in row.cells:
                txt = (cell.text or "").strip()
                if txt:
                    row_cells.append(txt)
            if row_cells:
                lines.append(" | ".join(row_cells))
    return "\n".join(lines)


def _fetch_docx_text(url: str) -> str | None:
    """Fetch a .docx file and extract text via python-docx. Returns None on failure.

    Same strategy as _fetch_single_pdf's PDF path: requests first (fast),
    Playwright expect_download() fallback for Cloudflare-protected URLs.
    """
    # --- requests path ---
    try:
        import requests as _requests
        resp = _requests.get(url, timeout=30, headers={
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
            "Referer": "https://content.naic.org/",
            "Accept": "application/vnd.openxmlformats-officedocument.wordprocessingml.document,*/*",
        })
        if resp.status_code == 200:
            try:
                text = _docx_bytes_to_text(resp.content)
            except Exception as e:
                log.warning("document_agent: docx parse failed for %s: %s", url[:80], e)
                text = ""
            if text and text.strip():
                log.info("document_agent: fetched DOCX text (%d chars) from %s", len(text), url[:80])
                return text.strip()
            log.warning("document_agent: DOCX fetched but extracted no text from %s", url[:80])
            return None
        log.info("document_agent: requests got %s for DOCX %s — trying Playwright", resp.status_code, url[:80])
    except Exception as e:
        log.info("document_agent: requests failed for DOCX %s (%s) — trying Playwright", url[:80], e)

    # --- Playwright fallback ---
    try:
        import os
        import tempfile
        from playwright.sync_api import sync_playwright
        docx_bytes: bytes | None = None

        with sync_playwright() as pw:
            browser = pw.chromium.launch(
                headless=True,
                args=["--no-sandbox", "--disable-blink-features=AutomationControlled"],
            )
            ctx = browser.new_context(
                user_agent="Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
                extra_http_headers={
                    "Accept": "application/vnd.openxmlformats-officedocument.wordprocessingml.document,*/*",
                    "Referer": "https://content.naic.org/",
                },
                accept_downloads=True,
            )
            page = ctx.new_page()
            tmp_path = None
            try:
                with page.expect_download(timeout=60000) as dl_info:
                    try:
                        page.goto(url, timeout=30000)
                    except Exception:
                        pass  # download trigger raises — expected
                download = dl_info.value
                tmp_path = tempfile.mktemp(suffix=".docx")
                download.save_as(tmp_path)
                with open(tmp_path, "rb") as fh:
                    docx_bytes = fh.read()
            finally:
                if tmp_path and os.path.exists(tmp_path):
                    os.unlink(tmp_path)
                browser.close()

        if docx_bytes:
            try:
                text = _docx_bytes_to_text(docx_bytes)
            except Exception as e:
                log.warning("document_agent: docx parse failed for %s: %s", url[:80], e)
                return None
            if text and text.strip():
                log.info("document_agent: fetched DOCX via Playwright (%d chars) from %s", len(text), url[:80])
                return text.strip()
            log.warning("document_agent: Playwright DOCX extracted no text from %s", url[:80])
    except Exception as e:
        log.warning("document_agent: Playwright DOCX fetch failed for %s: %s", url[:80], e)

    return None


def _fetch_single_pdf(url: str) -> str | None:
    """Fetch and extract text from a URL. Returns None on any failure.

    Routing:
      .pdf   → requests, then Playwright expect_download() fallback
      .docx  → _fetch_docx_text (requests + Playwright + python-docx)
      other  → _render_html_to_pdf_text (treated as an HTML page)
    """
    url = url.strip()
    if not url:
        return None

    url_lower = url.lower().split("?")[0]
    is_pdf = url_lower.endswith(".pdf")
    is_docx = url_lower.endswith(".docx")

    if is_docx:
        return _fetch_docx_text(url)

    if not is_pdf:
        return _render_html_to_pdf_text(url)

    from scrape.pdf_meeting_meta import _extract_plain_text

    # --- requests path (fast, works for unprotected PDFs) ---
    try:
        import requests as _requests
        resp = _requests.get(url, timeout=30, headers={
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
            "Referer": "https://content.naic.org/",
            "Accept": "application/pdf,*/*",
        })
        if resp.status_code == 200:
            text = _extract_plain_text(resp.content)
            if text and text.strip():
                log.info("document_agent: fetched PDF text (%d chars) from %s", len(text), url[:80])
                return text.strip()
            log.warning("document_agent: PDF fetched but extracted no text from %s", url[:80])
            return None
        log.info("document_agent: requests got %s for %s — trying Playwright", resp.status_code, url[:80])
    except Exception as e:
        log.info("document_agent: requests failed for %s (%s) — trying Playwright", url[:80], e)

    # --- Playwright fallback (handles Cloudflare-protected PDFs) ---
    # Uses expect_download() so the PDF bytes are captured after the full download
    # completes, rather than trying to read response.body() which fails once the
    # page navigates away on "Download is starting".
    try:
        import os
        import tempfile
        from playwright.sync_api import sync_playwright
        pdf_bytes: bytes | None = None

        with sync_playwright() as pw:
            browser = pw.chromium.launch(
                headless=True,
                args=["--no-sandbox", "--disable-blink-features=AutomationControlled"],
            )
            ctx = browser.new_context(
                user_agent="Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
                extra_http_headers={
                    "Accept": "application/pdf,*/*",
                    "Referer": "https://content.naic.org/",
                    "sec-ch-ua": '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
                    "sec-ch-ua-mobile": "?0",
                    "sec-ch-ua-platform": '"Windows"',
                },
                accept_downloads=True,
            )
            page = ctx.new_page()
            tmp_path = None
            try:
                with page.expect_download(timeout=60000) as dl_info:
                    try:
                        page.goto(url, timeout=30000)
                    except Exception:
                        pass  # "Download is starting" exception is expected for PDFs
                download = dl_info.value
                tmp_path = tempfile.mktemp(suffix=".pdf")
                download.save_as(tmp_path)
                with open(tmp_path, "rb") as fh:
                    pdf_bytes = fh.read()
            finally:
                if tmp_path and os.path.exists(tmp_path):
                    os.unlink(tmp_path)
                browser.close()

        if pdf_bytes:
            text = _extract_plain_text(pdf_bytes)
            if text and text.strip():
                log.info("document_agent: fetched PDF via Playwright (%d chars) from %s", len(text), url[:80])
                return text.strip()
            log.warning("document_agent: Playwright PDF extracted no text from %s", url[:80])
    except Exception as e:
        log.warning("document_agent: Playwright PDF fetch failed for %s: %s", url[:80], e)

    return None


def _fetch_pdf_text(url: str) -> str | None:
    """
    Fetch a PDF or HTML page from `url` and extract plain text.
    If `url` is semicolon-separated, tries each candidate in order and returns
    the first successful result. Does NOT concatenate — each extraction call
    must cover exactly one document.
    Returns None if no content could be extracted.
    """
    if not url:
        return None
    candidates = [u.strip() for u in url.split(";") if u.strip()]
    for candidate in candidates:
        text = _fetch_single_pdf(candidate)
        if text:
            return text
    return None


# ---------------------------------------------------------------------------
# Public interface
# ---------------------------------------------------------------------------

_NA_VALUES = frozenset({"N/A", "N/A.", "-", ""})

_ET_OFFSET = -4  # Eastern Daylight Time (UTC-4); close enough for a timestamp field


def _unwrap_agenda_items(result: dict) -> list[dict]:
    """Extract per-row list from agenda_items wrapper, or wrap flat result in a list."""
    items = result.get("agenda_items")
    if isinstance(items, list) and items:
        return [item for item in items if isinstance(item, dict)]
    return [result]


def _stamp_extraction_datetime(out: dict, original_datetime: str | None = None) -> None:
    """Stamp data_extraction_date_time on the output dict (always overwrites agent output).
    Uses original_datetime if provided (rerun path — preserves the first-run value).
    Falls back to current wall-clock time (first run — LLM cannot reliably know the time).
    """
    if not out:
        return
    if original_datetime and original_datetime.strip().upper() not in _NA_VALUES:
        out["data_extraction_date_time"] = original_datetime
        return
    from datetime import timedelta
    et_now = datetime.now(timezone.utc).astimezone(
        timezone(timedelta(hours=_ET_OFFSET))
    )
    out["data_extraction_date_time"] = et_now.strftime("%Y-%m-%dT%H:%M:%S%z")


def _stamp_web_page_url(out: dict, alert_context: dict | None) -> None:
    """Stamp web_page_url from pipeline-known data (always overrides agent output).
    The web_page_url must be the exact monitored page URL. The agent sometimes
    outputs N/A because its instructions require an explicit URL in context and
    the context builder only shows one when source_url is present. alert_url
    (always emitted by the WTA agent) is the reliable fallback — it carries the
    same monitored-page URL at every call site.
    """
    if not out or not alert_context:
        return
    if "web_page_url" not in out:
        return
    url = (
        str(alert_context.get("source_url") or "").strip()
        or str(alert_context.get("alert_url") or "").strip()
    )
    if url:
        out["web_page_url"] = url


_NA_URL_VALUES = {"", "N/A", "N/A.", "-", "NONE", "UNKNOWN"}


def _stamp_document_url(out: dict, document_url: str | None) -> None:
    """Stamp document_url_web_tracking_agent from the known document_url when agent outputs N/A.
    The document URL is passed explicitly to extract_document_data(); the agent should always
    reproduce it verbatim but occasionally outputs N/A.
    """
    if not out or not document_url or not document_url.strip():
        return
    if "document_url_web_tracking_agent" not in out:
        return
    current = str(out["document_url_web_tracking_agent"] or "").strip().upper()
    if current in _NA_URL_VALUES:
        out["document_url_web_tracking_agent"] = document_url.strip()


def _item_has_real_name(item: dict) -> bool:
    name = (
        item.get("preliminary_title")
        or item.get("title")
        or item.get("file_name")
        or ""
    ).strip().upper()
    return name not in _NA_VALUES


def should_run_for_alert(agent_output: dict) -> bool:
    """Return True if the agent output points at a real document URL.

    URL-based gate: if the WTA emitted a populated library_item_url, extract.
    The alert_type is advisory for downstream classification; extraction
    eligibility is determined by whether a document URL exists.

    One exception: alerts carrying a `__dedup_source` stamp from
    `bubble.article_dedup` are known carousel re-surfacing or same-run
    target overlaps — they were already extracted upstream for the same URL,
    so re-extracting is pure cost. Skip them here (the stamped alert row
    still lands in alerts_table.jsonl for auditing).

    Previously (pre 2026-11-17) this gated on DOCUMENT_ALERT_TYPES membership
    plus a regex-based "Preliminary — <type>" prefix strip. That approach
    silently dropped documents whenever the agent used a new alert_type
    variant the frozenset didn't know about — most recently all the
    Preliminary-suffix and em-dash variations introduced on 2026-11-13.
    """
    if agent_output.get("__dedup_source"):
        return False
    url = str(agent_output.get("library_item_url") or "").strip().upper()
    if url and url not in _NA_URL_VALUES:
        return True
    # Old-schema fallback: pre-flat-schema rows carried library_items[]
    library_items = agent_output.get("library_items") or []
    return any(_item_has_real_name(item) for item in library_items)


# before/after HTML snapshots are ingested into the backend knowledge base via
# bubble.page_snapshot_ingest and reached through search_knowledge_base — not
# inlined into the agent prompt. See docs/knowledge-base-integration.md.


def extract_document_data(
    document_name: str,
    document_url: str,
    pdf_text: str | None = None,
    text_limit: int | None = None,  # retained for call-site compatibility; unused
    alert_context: dict | None = None,
    before_html: str | None = None,
    after_html: str | None = None,
    original_datetime: str | None = None,
) -> list[dict]:
    """
    Extract structured data from a document using the document-data-extraction agent.

    Output is fully dynamic — fields are whatever the DynamoDB config instructs
    the model to return. Returns one dict per agenda item (may be multiple for
    documents with multiple agenda items). Returns [] on any failure (never raises).
    """
    from bubble.page_change_agent import PAGE_CHANGE_AGENT_ENABLED, _store_agent_context
    if not PAGE_CHANGE_AGENT_ENABLED:
        return []

    import uuid
    doc_call_id = str(uuid.uuid4())

    try:
        model = os.environ.get("DOCUMENT_AGENT_MODEL", "").strip() or _get_model()
        reasoning_effort = _get_reasoning_effort()
        system_prompt = _get_system_prompt()
        pgvector_namespaces = _get_pgvector_namespaces()

        # Auto-fetch PDF text if not provided by caller
        if not pdf_text and document_url:
            pdf_text = _fetch_pdf_text(document_url)

        # ORG_TREE_INJECTION_ENABLED gates whether the full org hierarchy is dumped
        # into the prompt. Default: true. Set to "false"/"0" to force the agent to
        # use search_knowledge_base against ba:organizations instead (A/B window
        # after pgvector org sync landed 2026-11-02).
        if os.environ.get("ORG_TREE_INJECTION_ENABLED", "false").strip().lower() in ("true", "1", "yes"):
            from bubble.org_tree import get_org_tree
            org_tree = get_org_tree()
        else:
            org_tree = ""

        lines = [
            f"Document link label: {document_name}",
            f"URL: {document_url}",
        ]
        if _pgvector_enabled():
            lines.append("(The complete source document is inlined below under === SOURCE DOCUMENT ===. Use search_knowledge_base only for reference collections — do NOT search for the source document's own contents.)")
        if org_tree:
            lines.append(f"\n=== ORGANIZATION REFERENCE ===\n{org_tree}")
        if alert_context:
            ctx_parts = []
            org = alert_context.get("organization")
            if org:
                org_str = ", ".join(org) if isinstance(org, list) else str(org)
                ctx_parts.append(f"Authoring Organization: {org_str}")
            alert_type = str(alert_context.get("alert_type") or "").strip()
            if alert_type and alert_type.upper() not in ("N/A", ""):
                ctx_parts.append(f"Alert type: {alert_type}")
            event_title = str(alert_context.get("event_title") or "").strip()
            if event_title and event_title.upper() not in ("N/A", ""):
                ctx_parts.append(f"Event: {event_title}")
            event_dt = str(alert_context.get("event_start_date_time") or "").strip()
            if event_dt and event_dt.upper() not in ("N/A", ""):
                ctx_parts.append(f"Event start date/time: {event_dt}")
            # Pipeline stamps source_url onto the stored alert row post-hoc; the WTA
            # agent emits the same URL as alert_url. When alert_context is agent_output
            # directly (the common pipeline path), source_url is absent — fall through
            # to alert_url so the agent always sees the monitored page URL.
            source_url = (
                str(alert_context.get("source_url") or "").strip()
                or str(alert_context.get("alert_url") or "").strip()
            )
            if source_url:
                ctx_parts.append(f"Source page URL: {source_url}")
            if ctx_parts:
                lines.append("\n=== ALERT CONTEXT (page change alert that triggered this extraction) ===\n" + "\n".join(ctx_parts))
        # Before/after HTML is NOT inlined. When pgvector is enabled it's
        # ingested to page-snapshot:* namespaces below and reached via
        # search_knowledge_base — see Nov 3 2026 commit e248d88 for the
        # rationale (keeps 16+ KB of raw HTML out of every prompt and lets
        # the agent target specific sections like `Updated:` labels). The
        # direct-API fallback path (pgvector disabled) still inlines HTML
        # because that path has no search tool to reach it.
        user_content = "\n".join(lines)

        _store_agent_context(doc_call_id, "document", user_content, system_prompt)

        json_schema = _get_output_json_schema()
        json_schema_name = _get_output_json_schema_name()
        json_schema_strict = _get_output_json_schema_strict()

        if not _pgvector_enabled():
            # Direct Responses API path with Structured Outputs.
            # Agent has no search tools in this degraded path — so inline the
            # full HTML snapshots (no truncation) as the only way for it to see
            # page-level posting metadata (Updated: labels, link titles, etc.).
            log.info("document_agent: pgvector not available, running via direct API (model=%s) for: %s", model, document_name[:80])
            fallback_lines = list(lines)
            if before_html or after_html:
                fallback_lines.append("\n=== PAGE CHANGE CONTEXT (HTML snapshots of the monitored page) ===")
                if before_html:
                    fallback_lines.append(f"Before HTML (prior state):\n{before_html}")
                if after_html:
                    fallback_lines.append(f"After HTML (new state with the document now present):\n{after_html}")
            user_content = "\n".join(fallback_lines)
            from bubble.openai_client import chat_json
            messages = [
                {"role": "system", "content": _get_base_system_prompt()},
                {"role": "user", "content": user_content},
            ]
            result = chat_json(
                messages,
                model=model,
                reasoning_effort=reasoning_effort,
                json_schema=json_schema,
                json_schema_name=json_schema_name,
                json_schema_strict=json_schema_strict,
                surface="document_data_extraction",
            )
            out = result if isinstance(result, dict) else {}
            if not out:
                log.info("document_agent: no output for: %s", document_name[:60])
                return []
            for _f in DOC_PIPELINE_FIELDS:
                out.pop(_f, None)
            out["doc_agent_context_key"] = f"alerts/contexts/document/{doc_call_id}.txt"
            rows = _unwrap_agenda_items(out)
            for row in rows:
                row["doc_extraction_id"] = doc_call_id
                _stamp_extraction_datetime(row, original_datetime=original_datetime)
                _stamp_web_page_url(row, alert_context)
                _stamp_document_url(row, document_url)
            log.info("document_agent: extracted %d row(s) for: %s", len(rows), document_name[:60])
            return rows

        # Inline the source document into the user prompt. Ingest ensures the
        # QA agent's later run (reusing the same deterministic doc_uuid) hits
        # a cached document; fetch the stitched text (sliding-window overlap
        # removed for text/plain, page markers for PDFs) and inline it so the
        # agent extracts fields directly without retrieval ranking in the way.
        # Source-inline strategy with size threshold per Biraj's spec line 103:
        #   "Above ~60k tokens, inline the first pages and use search(…,
        #   document_id=source['document_id']) for the rest."
        # 60k tokens @ ~4 chars/token ≈ 240k chars. Keep a safety margin below
        # OpenAI's 10 MB input hard cap (~2.5M tokens). When the source is
        # oversized we inline the first _INLINE_CHAR_LIMIT chars + enable the
        # search_source_document tool wired in _run_with_pgvector, so the
        # agent can retrieve the tail on demand.
        _INLINE_CHAR_LIMIT = 240_000
        source_text_added = False
        oversized_source_document_id: int | None = None
        if document_url and document_url.strip() and pdf_text:
            try:
                from bubble.doc_extraction_ingest import (
                    doc_uuid_for, ingest_document, wait_until_ready, document_text,
                )
                doc_uuid = doc_uuid_for(document_url)
                ingest_resp = ingest_document(
                    doc_uuid, f"{doc_uuid}.txt", pdf_text.encode("utf-8"), "text/plain",
                    ttl_hours=24 * 30,  # 30-day TTL — QA agent re-derives the same doc_uuid
                )
                status = ingest_resp.get("status")
                log.info(
                    "document_agent: ingest status=%s doc_uuid=%s document=%s",
                    status, doc_uuid, document_name[:60],
                )
                if status != "cached":
                    wait_until_ready(doc_uuid)
                src = document_text(doc_uuid)
                src_body = (src.get("text") or "").strip()
                src_total_chars = len(src_body)
                if src_body:
                    if src_total_chars > _INLINE_CHAR_LIMIT:
                        # Truncate + enable the document-scoped search tool.
                        inlined = src_body[:_INLINE_CHAR_LIMIT]
                        oversized_source_document_id = src.get("document_id")
                        user_content += (
                            f"\n\n=== SOURCE DOCUMENT — {src.get('title') or document_name} ===\n"
                            f"(This document is {src_total_chars:,} chars total. The first "
                            f"{_INLINE_CHAR_LIMIT:,} chars are inlined below as authoritative, "
                            f"complete context for THIS portion. For sections beyond this "
                            f"truncation point, use the search_source_document(query) tool — "
                            f"it searches ONLY this document.)\n"
                            f"{inlined}\n\n"
                            f"[SOURCE TRUNCATED AT {_INLINE_CHAR_LIMIT:,} CHARS — "
                            f"{src_total_chars - _INLINE_CHAR_LIMIT:,} chars remain. "
                            f"Use search_source_document to retrieve them.]"
                        )
                        source_text_added = True
                        log.info(
                            "document_agent: inlined source document chars=%d/%d chunks=%s (TRUNCATED, "
                            "doc_id=%s wired for search_source_document)",
                            _INLINE_CHAR_LIMIT, src_total_chars, src.get("chunk_count"),
                            oversized_source_document_id,
                        )
                    else:
                        user_content += (
                            f"\n\n=== SOURCE DOCUMENT — {src.get('title') or document_name} ===\n"
                            f"(This is the complete, authoritative source text. "
                            f"Do NOT search for its contents — extract fields directly from this text.)\n"
                            f"{src_body}"
                        )
                        source_text_added = True
                        log.info(
                            "document_agent: inlined source document chars=%s chunks=%s",
                            src.get("char_count"), src.get("chunk_count"),
                        )
            except Exception as e:
                log.warning(
                    "document_agent: failed to inline source document for %s — proceeding without: %s",
                    document_name[:80], e,
                )
        elif document_url and document_url.strip() and not pdf_text:
            log.warning(
                "document_agent: skipping extraction for %s — PDF text unavailable (not fetched / 403 / render failed)",
                document_name[:80],
            )
            return []

        # Ingest before/after HTML snapshots to the backend knowledge base.
        # Reusing the parent alert's agent_call_id means the deterministic
        # (acid, side) uuid is shared with any sibling document extractions
        # from the same page change — backend returns status=cached on the
        # 2nd..Nth call, zero re-indexing cost. This is the Nov 3 (e248d88)
        # pattern: keep raw HTML out of the prompt, let the agent query the
        # specific metadata it needs (e.g. `Updated: MM/DD/YYYY` labels in
        # <a title=...> attributes).
        acid_for_snapshots = str((alert_context or {}).get("agent_call_id") or "").strip()
        page_snapshot_namespaces: list[str] = []
        if acid_for_snapshots and (before_html or after_html):
            try:
                from bubble.page_snapshot_ingest import ingest_page_snapshots
                page_snapshot_namespaces = ingest_page_snapshots(
                    acid_for_snapshots, before_html or "", after_html or "",
                )
            except Exception as e:
                log.warning(
                    "document_agent: page snapshot ingest failed for acid=%s: %s — proceeding without",
                    acid_for_snapshots[:12], e,
                )

        # Reference search scope: strip any document-extraction:* /
        # page-snapshot:* from the config-declared list (they're populated
        # per-invocation, not via DynamoDB), then add the page-snapshot
        # namespaces we just ingested. The source document stays filtered
        # — it's already inlined above.
        reference_namespaces = [
            ns for ns in pgvector_namespaces
            if not str(ns).startswith("document-extraction:")
            and not str(ns).startswith("page-snapshot:")
        ]
        reference_namespaces.extend(page_snapshot_namespaces)

        trace_id = str((alert_context or {}).get("agent_call_id") or doc_call_id).strip()

        log.info(
            "document_agent: running (model=%s, source_inlined=%s, ref_namespaces=%d, page_snapshots=%d) for: %s",
            model, source_text_added, len(reference_namespaces),
            len(page_snapshot_namespaces), document_name[:80],
        )
        try:
            from bubble.async_runner import run_sync as _run_sync
            result = _run_sync(_run_with_pgvector(
                system_prompt, user_content, model, reasoning_effort, reference_namespaces,
                json_schema=json_schema,
                json_schema_name=json_schema_name,
                json_schema_strict=json_schema_strict,
                trace_id=trace_id,
                oversized_source_document_id=oversized_source_document_id,
            ))
        except Exception as api_err:
            log.warning(
                "document_agent: backend search unavailable (%s: %s) — falling back to direct API for: %s",
                type(api_err).__name__, api_err or "<no msg>", document_name[:80],
            )
            from bubble.openai_client import chat_json
            messages = [
                {"role": "system", "content": _get_base_system_prompt()},
                {"role": "user", "content": user_content},
            ]
            result = chat_json(
                messages,
                model=model,
                reasoning_effort=reasoning_effort,
                json_schema=json_schema,
                json_schema_name=json_schema_name,
                json_schema_strict=json_schema_strict,
                surface="document_data_extraction",
            )

        out = result if isinstance(result, dict) else {}
        if not out:
            log.info("document_agent: no output for: %s", document_name[:60])
            return []
        for _f in DOC_PIPELINE_FIELDS:
            out.pop(_f, None)
        out["doc_agent_context_key"] = f"alerts/contexts/document/{doc_call_id}.txt"
        rows = _unwrap_agenda_items(out)
        for row in rows:
            row["doc_extraction_id"] = doc_call_id
            _stamp_extraction_datetime(row)
            _stamp_web_page_url(row, alert_context)
            _stamp_document_url(row, document_url)
        log.info("document_agent: extracted %d row(s) for: %s", len(rows), document_name[:60])
        return rows

    except Exception as e:
        log.warning("document_agent failed (non-fatal): %r", e, exc_info=True)
        return []
