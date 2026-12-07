"""
Classify a page-change alert into Bubble sync actions.

Pure function — no I/O, no API calls. Called by spike.py to stamp bubble_action
on each alert dict before storage, and by the dashboard preview endpoint.

bubble_action field structure (stored on alert dict when applicable=True):
{
  "event": "create" | "update" | null,
  "library_item": "create" | "update" | null,
  "agenda_items": true | false,
  "event_preview": {
    title, start_datetime, end_datetime, group, url, call_in, match_key,
    what_changes,           # kept for backward compat with old stored rows
    fields,                 # display names → values  (for modal FieldTable)
    field_ids,              # Bubble field IDs → values (for executor; org names, not IDs)
    match_search,           # for UPDATE: {"org": ..., "date": "YYYY-MM-DD"}
  },
  "library_item_preview": {
    title, url, filename, type, group,
    what_changes,           # kept for backward compat
    fields,                 # display names → values
    field_ids,              # Bubble field IDs → values
    match_search,           # for UPDATE: {"url": ..., "title": ...}
  },
  "agenda_item_previews": [{ title, chronicle_topics }],
  "notes": <alert_type string>
}

When applicable=False (No Meaningful Change, carousel reordering) the field is not set.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Literal

from bubble.bubble_field_map import CalendarItemField as CI
from bubble.bubble_field_map import LibraryItemField as LI
from bubble.bubble_field_map import AgendaItemField as AI  # noqa: F401 (imported for callers)

_NOT_APPLICABLE = frozenset({
    "No Meaningful Change",
    "Alert not relevant - the change was limited to carrousel or reordering of content",
    "Alert not relevant - the change was limited to removal of content",
    "Alert not relevant",
    "Other",
})


def _is_not_applicable(alert_type: str) -> bool:
    """
    Robust non-applicable check that tolerates agent punctuation / spelling drift.

    The agent has emitted all of these variants historically (collectively ~1700
    rows): "carousel" vs "carrousel", missing "the", embedded newlines, extra
    whitespace, "No Alert", "Monitoring Issue". Strict set membership on the
    exact string missed all of these and let them fall through to the dispatch
    default — creating bogus Bubble sync actions on alerts the agent explicitly
    labeled irrelevant.

    Any alert_type that starts with "Alert not relevant" is treated as
    non-applicable regardless of what follows.
    """
    if not alert_type:
        return True
    # Collapse internal whitespace (newlines, double spaces) before compare.
    normalized = " ".join(alert_type.split())
    if normalized in _NOT_APPLICABLE:
        return True
    low = normalized.lower()
    if low.startswith("alert not relevant"):
        return True
    if low in ("no alert", "monitoring issue"):
        return True
    return False

# Maps alert_type → (event_action, library_item_action, create_agenda_items)
# "Preliminary" alerts fire when the web-tracking agent sees a draft or still-
# settling change. They carry the same payload shape as the underlying type
# so we classify against the underlying map by stripping the "Preliminary"
# marker. Observed variants in production:
#   Preliminary — <X>, Preliminary - <X>  (prefix, em-dash or hyphen)
#   <X> — Preliminary, <X> - Preliminary  (suffix)
#   Preliminary (bare — defaults to Materials)
# The regex matches "Preliminary" anywhere with optional em-dash/hyphen
# separators on either side. Bare "Preliminary" after strip → "New Materials".
import re as _re
# Separator class covers em-dash, en-dash, hyphen, PERIOD, colon — every real
# punctuation we've seen the agent insert between "Preliminary" and the
# underlying type (e.g. "Preliminary — X", "Preliminary - X",
# "Preliminary. X", "Preliminary: X"). The surrounding `\s*` lets the matcher
# also eat leading/trailing whitespace around the marker.
_PRELIMINARY_RE = _re.compile(
    r"\s*[—–\-.:]?\s*Preliminary\s*[—–\-.:]?\s*",
    flags=_re.IGNORECASE,
)
def _strip_preliminary(alert_type: str) -> str:
    if not alert_type:
        return alert_type
    stripped = _PRELIMINARY_RE.sub(" ", alert_type).strip()
    # Collapse any double spaces introduced by a mid-string strip, though for
    # prefix/suffix placements this is already clean.
    stripped = _re.sub(r"\s{2,}", " ", stripped)
    if stripped.lower() == "preliminary" or not stripped:
        return "New Materials"
    return stripped


_TYPE_MAP: dict[str, tuple[str | None, str | None, bool]] = {
    "New Meeting":                              ("create", None,     False),
    "Updated Meeting":                          ("update", None,     False),
    "New Agenda":                               ("update", "create", True),
    "New Materials":                            ("update", "create", False),
    "New Agenda & Materials":                   ("update", "create", True),
    "Updated Agenda":                           ("update", "update", True),
    "Updated Materials":                        ("update", "update", False),
    "Updated Agenda & Materials":               ("update", "update", True),
    "New Request for Comment":                  ("create", "create", False),
    "Updated Request for Comment":              ("update", "update", False),
    "New Effective Date":                       ("create", "create", False),
    "Updated Effective Date":                   ("update", "update", False),
    "New or Updated Report or Other Resource":  ("update", "create", False),
    "New Meeting Transcript Available":         ("update", "create", False),
    "New Article":                              (None,     "create", False),
    "New Report":                               (None,     "create", False),
    "New Memorandum":                           (None,     "create", False),
    "New or Updated Minutes":                   (None,     "create", False),
    "Other":                                    ("update", "create", False),
}

# Maps alert_type → Bubble libraryitemtype Title (must match exact Title in Bubble's
# libraryitemtype table so the sync executor can resolve the type ID without aliases).
_LIBRARY_ITEM_TYPE: dict[str, str] = {
    "New Agenda":                               "Agenda & Materials",
    "New Materials":                            "Agenda & Materials",
    "New Agenda & Materials":                   "Agenda & Materials",
    "Updated Agenda":                           "Agenda & Materials",
    "Updated Materials":                        "Agenda & Materials",
    "Updated Agenda & Materials":               "Agenda & Materials",
    "New Request for Comment":                  "Proposed Guidance & Support Materials",
    "Updated Request for Comment":              "Proposed Guidance & Support Materials",
    "New Effective Date":                       "Existing Requirements & Guidance",
    "Updated Effective Date":                   "Existing Requirements & Guidance",
    "New or Updated Report or Other Resource":  "Publication",
    "New Meeting Transcript Available":         "Other",
    "New Article":                              "Publication",
    "New Report":                               "Publication",
    "New Memorandum":                           "Publication",
    "New or Updated Minutes":                   "Publication",
    "Other":                                    "Publication",
}

# For UPDATE calendaritem, the Agenda field label to show in the modal
_EVENT_AGENDA_LINK_LABEL: dict[str, str] = {
    "New Agenda":                               "→ Link new agenda document",
    "New Materials":                            "→ Link new materials document",
    "New Agenda & Materials":                   "→ Link new agenda/materials documents",
    "Updated Agenda":                           "→ Update agenda document reference",
    "Updated Materials":                        "→ Update materials document reference",
    "Updated Agenda & Materials":               "→ Update agenda/materials document references",
    "New Request for Comment":                  "→ Link new RFC document",
    "Updated Request for Comment":              "→ Update RFC document reference",
    "New Effective Date":                       "→ Link adopted guideline document",
    "Updated Effective Date":                   "→ Update guideline document reference",
    "New or Updated Report or Other Resource":  "→ Link document or resource",
    "New Meeting Transcript Available":         "→ Link meeting transcript",
    "Other":                                    "→ Update document reference",
}

_NA_VALUES = frozenset({"n/a", "n/a.", "-", "", "none"})


def _is_na(val: object) -> bool:
    if val is None:
        return True
    return str(val).strip().lower() in _NA_VALUES


def _str(val: object) -> str:
    if val is None:
        return ""
    return str(val).strip()


def _org_list(alert: dict) -> list[str]:
    org = alert.get("organization")
    if isinstance(org, list):
        return [str(o) for o in org if o]
    if org and not _is_na(org):
        return [str(org)]
    return []


def _lib_title(alert: dict) -> str:
    raw = alert.get("library_item_preliminary_title")
    if isinstance(raw, dict):
        return _str(raw.get("title") or raw.get("library_item_title") or "")
    return _str(raw)


# what_changes kept for backward compat with old stored rows that lack the fields/field_ids keys
_EVENT_UPDATE_CHANGES: dict[str, list[str]] = {
    "Updated Meeting":              ["Update date/time, location, or call-in details"],
    "New Agenda":                   ["Link new agenda document", "Append agenda items"],
    "New Materials":                ["Link new materials document"],
    "New Agenda & Materials":       ["Link new agenda/materials documents", "Append agenda items"],
    "Updated Agenda":               ["Update existing agenda document reference", "Update agenda items"],
    "Updated Materials":            ["Update existing materials document reference"],
    "Updated Agenda & Materials":   ["Update existing documents", "Update agenda items"],
    "New Request for Comment":      ["Link RFC document to event"],
    "Updated Request for Comment":  ["Update RFC document reference"],
    "New Effective Date":           ["Link adopted guideline document"],
    "Updated Effective Date":       ["Update guideline document reference"],
    "New or Updated Report or Other Resource": ["Link document or resource"],
    "New Meeting Transcript Available":        ["Link meeting transcript to event"],
    "Other":                                   ["Update event record"],
}

_LIB_UPDATE_CHANGES: dict[str, list[str]] = {
    "Updated Materials":            ["Replace file/URL with new version"],
    "Updated Agenda":               ["Replace file/URL with new version"],
    "Updated Agenda & Materials":   ["Replace file/URL with new version"],
    "Updated Request for Comment":  ["Replace document with new version"],
    "Updated Effective Date":       ["Replace document with new version"],
}


def _build_event_preview(alert: dict, alert_type: str, event_action: str | None) -> dict:
    title = _str(alert.get("event_title"))
    start = _str(alert.get("event_start_date_time") or alert.get("event_start_date_time_et"))
    end = _str(alert.get("event_end_date_time") or alert.get("event_end_date_time_et"))
    org = _org_list(alert)
    url = _str(alert.get("event_url"))
    call_in = _str(alert.get("event_call_in_number_access_code"))
    is_full_day = _str(alert.get("event_is_full_day")).lower() == "full day"

    date_part = start[:10] if len(start) >= 10 else start
    primary_org = org[0] if org else ""
    match_key = f"{primary_org} | {date_part}" if (primary_org or date_part) else ""

    # backward-compat
    what_changes = _EVENT_UPDATE_CHANGES.get(alert_type, []) if event_action == "update" else []

    # -- Compute fields, field_ids, match_search per action type --
    if event_action == "create":
        fields: dict[str, str] = {}
        if not _is_na(title):
            fields["Title"] = title
        if not _is_na(start):
            fields["Start"] = start
        if not _is_na(end):
            fields["End"] = end
        if org:
            fields["Groups"] = ", ".join(org)
        if not _is_na(url):
            fields["Location"] = url
        if not _is_na(call_in):
            fields["Call-in"] = call_in
        fields["Timezone"] = "America/New_York"

        field_ids: dict = {}
        if not _is_na(title):
            field_ids[CI.TITLE] = title
        if not _is_na(start):
            field_ids[CI.DATE] = start          # ET string; executor converts to UTC
        if not _is_na(end):
            field_ids[CI.END_TIME] = end        # ET string; executor converts to UTC
        if is_full_day:
            field_ids[CI.FULL_DAY] = True
        if org:
            field_ids[CI.ORGS] = org            # names; executor resolves to org _id list
        if not _is_na(call_in):
            field_ids[CI.PHONE] = call_in
        field_ids[CI.TIMEZONE] = "America/New_York"

        match_search: dict = {}

    elif event_action == "update":
        match_search = {}
        if primary_org or date_part:
            match_search = {"org": primary_org, "date": date_part}

        if alert_type == "Updated Meeting":
            # Update date/time, call-in, and potentially title/orgs
            fields = {}
            if not _is_na(title):
                fields["Title"] = title
            if not _is_na(start):
                fields["Start"] = start
            if not _is_na(end):
                fields["End"] = end
            if org:
                fields["Groups"] = ", ".join(org)
            if not _is_na(call_in):
                fields["Call-in"] = call_in

            field_ids = {}
            if not _is_na(title):
                field_ids[CI.TITLE] = title
            if not _is_na(start):
                field_ids[CI.DATE] = start      # ET string; executor converts to UTC
            if not _is_na(end):
                field_ids[CI.END_TIME] = end    # ET string; executor converts to UTC
            if org:
                field_ids[CI.ORGS] = org        # names; executor resolves to org _id list
            if not _is_na(call_in):
                field_ids[CI.PHONE] = call_in
            field_ids[CI.TIMEZONE] = "America/New_York"
        else:
            # Only change is linking/updating a library item — executor handles this dynamically
            link_label = _EVENT_AGENDA_LINK_LABEL.get(_strip_preliminary(alert_type), "→ Update document reference")
            fields = {"Agenda": link_label}
            field_ids = {}  # relevant_resources_list_custom_resource filled by executor after lib item is created/found

    else:
        fields = {}
        field_ids = {}
        match_search = {}

    return {
        # Existing keys — kept for backward compat with old stored JSONL rows
        "title": title if not _is_na(title) else "",
        "start_datetime": start if not _is_na(start) else "",
        "end_datetime": end if not _is_na(end) else "",
        "group": org,
        "url": url if not _is_na(url) else "",
        "call_in": call_in if not _is_na(call_in) else "",
        "match_key": match_key,
        "what_changes": what_changes,
        # New keys
        "fields": fields,
        "field_ids": field_ids,
        "match_search": match_search,
    }


def _build_library_item_preview(alert: dict, alert_type: str, lib_action: str | None) -> dict:
    title = _lib_title(alert)
    url = _str(alert.get("library_item_url"))
    filename = _str(alert.get("library_items_file_name"))
    org = _org_list(alert)
    # Strip "Preliminary — " prefix so the type maps resolve to the underlying variant.
    normalized_type = _strip_preliminary(alert_type)
    item_type = _LIBRARY_ITEM_TYPE.get(normalized_type, "Document")

    # backward-compat
    what_changes = _LIB_UPDATE_CHANGES.get(normalized_type, ["Update metadata and references"]) if lib_action == "update" else []

    if lib_action == "create":
        fields: dict[str, str] = {}
        if not _is_na(title):
            fields["Name"] = title
        if not _is_na(url):
            fields["URL"] = url
        if not _is_na(filename):
            fields["File"] = filename
        fields["Type"] = item_type
        if org:
            fields["Organizations"] = ", ".join(org)
        fields["Status"] = "Active"

        field_ids: dict = {}
        if not _is_na(title):
            field_ids[LI.NAME] = title
        if not _is_na(url):
            field_ids[LI.URL] = url
        if not _is_na(filename):
            field_ids[LI.FILE_NAME] = filename
        if org:
            field_ids[LI.ORGS] = org            # names; executor resolves to org _id list
        field_ids[LI.STATUS] = "Active"

        match_search: dict = {}

    elif lib_action == "update":
        fields = {}
        if not _is_na(url):
            fields["URL"] = url
        if not _is_na(filename):
            fields["File"] = filename

        field_ids = {}
        if not _is_na(url):
            field_ids[LI.URL] = url
        if not _is_na(filename):
            field_ids[LI.FILE_NAME] = filename

        match_search = {}
        if not _is_na(url):
            match_search["url"] = url
        if not _is_na(title):
            match_search["title"] = title

    else:
        fields = {}
        field_ids = {}
        match_search = {}

    # Chronicle topics from the alert's agenda items (page change agent output).
    # Same current-first fallback chain as the other sites that read this field.
    _topics: list[str] = []
    _seen: set[str] = set()
    _agenda_items_src = (
        alert.get("agenda_item_title")
        or alert.get("agenda_item_title_chronicle_topics")
        or []
    )
    for _item in _agenda_items_src:
        if not isinstance(_item, dict):
            continue
        for _t in (_item.get("chronicle_topics") or []):
            _t_str = str(_t).strip()
            if _t_str and _t_str.lower() not in _NA_VALUES and _t_str not in _seen:
                _topics.append(_t_str)
                _seen.add(_t_str)
    if _topics and LI.TOPICS not in field_ids:
        fields["Topics"] = ", ".join(_topics)
        field_ids[LI.TOPICS] = _topics

    return {
        # Existing keys — backward compat
        "title": title if not _is_na(title) else "",
        "url": url if not _is_na(url) else "",
        "filename": filename if not _is_na(filename) else "",
        "type": item_type,
        "group": org,
        "what_changes": what_changes,
        # New keys
        "fields": fields,
        "field_ids": field_ids,
        "match_search": match_search,
    }


def _build_agenda_previews(alert: dict) -> list[dict]:
    # Current flat schema (post-2026-10 chronicle_topic split) stores agenda
    # titles in `agenda_item_title`. Historical rows used
    # `agenda_item_title_chronicle_topics` or `agenda_item_title_and_chronicle_topics`
    # — fall through so both generations classify correctly.
    items = (
        alert.get("agenda_item_title")
        or alert.get("agenda_item_title_chronicle_topics")
        or alert.get("agenda_item_title_and_chronicle_topics")
    )
    official_titles = alert.get("agenda_item_title_official") or []
    standardized_ids = alert.get("agenda_item_standardized_id") or []
    if not isinstance(items, list):
        return []
    result = []
    for i, item in enumerate(items):
        if not isinstance(item, dict):
            continue
        title = _str(item.get("agenda_item_title") or item.get("title") or "")
        if _is_na(title):
            continue
        topics = item.get("chronicle_topics") or []
        if not isinstance(topics, list):
            topics = []
        off_entry = official_titles[i] if i < len(official_titles) and isinstance(official_titles[i], dict) else {}
        std_entry = standardized_ids[i] if i < len(standardized_ids) and isinstance(standardized_ids[i], dict) else {}
        official_title = _str(off_entry.get("official_title") or "")
        reference_id = _str(std_entry.get("standardized_id") or "")
        status = _str(item.get("status") or "New")
        result.append({
            "title": title,
            "status": status,  # "New" → create in Bubble; "Existing"/"Updated" → look up and link
            "chronicle_topics": [str(t) for t in topics if t],
            "official_title": official_title if not _is_na(official_title) else "",
            "reference_id": reference_id if not _is_na(reference_id) else "",
        })
    return result


@dataclass
class BubbleSyncPlan:
    applicable: bool
    event_action: Literal["create", "update"] | None = None
    library_item_action: Literal["create", "update"] | None = None
    create_agenda_items: bool = False
    event_preview: dict = field(default_factory=dict)
    library_item_preview: dict = field(default_factory=dict)
    agenda_item_previews: list = field(default_factory=list)
    notes: str = ""

    def to_dict(self) -> dict:
        """Serialize to dict for storage on alert row."""
        return {
            "event": self.event_action,
            "library_item": self.library_item_action,
            "agenda_items": self.create_agenda_items,
            "event_preview": self.event_preview,
            "library_item_preview": self.library_item_preview,
            "agenda_item_previews": self.agenda_item_previews,
            "notes": self.notes,
        }


_DOC_NA = frozenset({"", "n/a", "n/a.", "-", "none", "null"})

# Matches one agenda item entry in the doc-extraction `agenda_items` string:
#   optional "N. " prefix, then Status, " - ", Title, " - Chronicle Topics: ", topics
_AGENDA_ENTRY_RE = re.compile(
    r'^(?:\d+\.\s+)?(New|Existing|Updated)\s*[-–]\s*(.+?)\s*[-–]\s*Chronicle\s+Topics:\s*(.*)$',
    re.IGNORECASE,
)


def _parse_doc_extraction_agenda_items(extraction: dict) -> list[dict]:
    """
    Parse the doc extraction's agenda items into structured dicts.

    Current schema (99%+ of rows): list-of-dicts in `agenda_item_bridgeway_title_chronicle_topic`:
      [{"agenda_item_title": "...", "chronicle_topics": [...], "status": "New|Existing|Updated"}]
    Legacy string schema (older rows) in `agenda_items`:
      "1. New - Title - Chronicle Topics: T1, T2; 2. Existing - ..."

    Returns list of {title, status, chronicle_topics}.
    """
    structured = extraction.get("agenda_item_bridgeway_title_chronicle_topic")
    if isinstance(structured, list) and structured:
        results = []
        for item in structured:
            if not isinstance(item, dict):
                continue
            title = str(item.get("agenda_item_title") or item.get("title") or "").strip()
            if not title or title.lower() in _DOC_NA:
                continue
            status = str(item.get("status") or "New").capitalize()
            raw_topics = item.get("chronicle_topics") or []
            if not isinstance(raw_topics, list):
                raw_topics = [raw_topics]
            topics = [
                str(t).strip() for t in raw_topics
                if str(t).strip() and str(t).strip().lower() not in _DOC_NA
                and str(t).strip().lower() != "chronicle n/a"
            ]
            results.append({"title": title, "status": status, "chronicle_topics": topics})
        return results

    raw = extraction.get("agenda_items") or ""
    if isinstance(raw, list):
        return [r for r in raw if isinstance(r, dict)]
    raw = str(raw).strip()
    if not raw:
        return []

    results = []
    for segment in re.split(r';\s+|\s*\|\s*', raw):
        segment = segment.strip()
        if not segment:
            continue
        m = _AGENDA_ENTRY_RE.match(segment)
        if not m:
            continue
        status = m.group(1).capitalize()
        title = m.group(2).strip()
        topics_raw = m.group(3).strip()
        topics: list[str] = []
        if topics_raw.lower() not in _DOC_NA and topics_raw.lower() != "chronicle n/a":
            topics = [
                t.strip() for t in re.split(r',\s*', topics_raw)
                if t.strip() and t.strip().lower() not in _DOC_NA
                and t.strip().lower() != "chronicle n/a"
            ]
        results.append({"title": title, "status": status, "chronicle_topics": topics})
    return results


def enrich_with_doc_extraction(bubble_action: dict, extraction: dict) -> None:
    """
    Merge document-agent fields into bubble_action previews. Mutates in place.

    - agenda_item_previews: replaced with items parsed from extraction["agenda_items"]
      when bubble_action["agenda_items"] is True. Keeps: all Existing/Updated items,
      plus New items that have real chronicle topics (filters out procedural N/A items).
    - Event preview: topics___dt_list_custom_newsreel_update set from parsed agenda items.
    - Library item CREATE preview: description_text, date_date, type___text_text,
      topics___dt_list_custom_newsreel_update set from extraction fields.
    """
    # Parse real agenda items from the doc extraction
    extracted = _parse_doc_extraction_agenda_items(extraction)

    # Collect unique chronicle topic names across all parsed items
    topics: list[str] = []
    seen: set[str] = set()
    for item in extracted:
        for t in item.get("chronicle_topics") or []:
            t_str = str(t).strip()
            if t_str and t_str.lower() not in _DOC_NA and t_str not in seen:
                topics.append(t_str)
                seen.add(t_str)

    # -- Event preview: add topics regardless of create/update --
    ep = bubble_action.get("event_preview")
    if isinstance(ep, dict) and topics:
        ep_field_ids = dict(ep.get("field_ids") or {})
        ep_fields = dict(ep.get("fields") or {})
        if CI.TOPICS not in ep_field_ids:
            ep_field_ids[CI.TOPICS] = topics
            ep_fields["Topics"] = ", ".join(topics)
        ep["field_ids"] = ep_field_ids
        ep["fields"] = ep_fields

    # -- Agenda item previews: replace with doc-extraction items --
    # Existing/Updated items are always kept (need to be linked to the event).
    # New items are kept only when they have real chronicle topics — procedural
    # items like "Consider adoption of minutes" have Chronicle N/A and are skipped.
    #
    # For single-document siblings (library-item-only, no agenda detail), fall
    # back to synthesising a SINGLE preview from the doc extraction's own
    # library_item_title + per-sibling agenda_item_title_official /
    # agenda_item_standardized_id arrays. Each doc_extraction row is already
    # scoped to one library_item_url, so these arrays carry the correct
    # per-sibling data. Without this fallback, every sibling's previews got
    # repopulated from the page-change agent's shared alert-wide array →
    # first-sibling-wins leak.
    if bubble_action.get("agenda_items"):
        _prev_from_extracted = []
        if extracted:
            filtered = [
                item for item in extracted
                if item.get("status", "") in ("Existing", "Updated") or item.get("chronicle_topics")
            ]
            _prev_from_extracted = [
                {
                    "title": item.get("title", ""),
                    "status": item.get("status", "New"),
                    "chronicle_topics": item.get("chronicle_topics") or [],
                    "official_title": item.get("official_title", ""),
                    "reference_id": item.get("reference_id", ""),
                }
                for item in filtered
            ]
        if _prev_from_extracted:
            bubble_action["agenda_item_previews"] = _prev_from_extracted
        else:
            # Library-item-only fallback — synthesise ONE preview from the
            # per-sibling doc_extraction's library_item_title + agenda_item_*
            # arrays. Each doc_extraction row is scoped to a single
            # library_item_url, so these fields are inherently per-sibling.
            # Only triggers when `_build_agenda_previews(alert)` produced no
            # previews from the alert dict (which would be the alert-shared
            # array that leaks across siblings when the agent emitted it at
            # the page level). If `_build_agenda_previews` already produced
            # per-item previews from the alert (meeting-with-multi-agenda
            # case), leave them — they come from the agent's own output.
            existing_previews = bubble_action.get("agenda_item_previews") or []
            if not existing_previews:
                syn_title = str(
                    extraction.get("library_item_title")
                    or extraction.get("document_title")
                    or ""
                ).strip()
                if syn_title and syn_title.lower() not in _DOC_NA:
                    off_arr = extraction.get("agenda_item_title_official") or []
                    std_arr = extraction.get("agenda_item_standardized_id") or []
                    off_first = off_arr[0] if isinstance(off_arr, list) and off_arr and isinstance(off_arr[0], dict) else {}
                    std_first = std_arr[0] if isinstance(std_arr, list) and std_arr and isinstance(std_arr[0], dict) else {}
                    syn_official = str(off_first.get("official_title") or "").strip()
                    syn_ref = str(std_first.get("standardized_id") or "").strip()
                    syn_status = str(off_first.get("status") or std_first.get("status") or "New").strip() or "New"
                    raw_topic = extraction.get("chronicle_topic")
                    syn_topics: list[str] = []
                    if isinstance(raw_topic, list):
                        for t in raw_topic:
                            t_str = str(t).strip()
                            if t_str and t_str.lower() not in _DOC_NA:
                                syn_topics.append(t_str)
                    elif isinstance(raw_topic, str) and raw_topic.strip().lower() not in _DOC_NA:
                        for t in re.split(r'\s*[;|]\s*', raw_topic.strip()):
                            t = t.strip()
                            if t and t.lower() not in _DOC_NA:
                                syn_topics.append(t)
                    bubble_action["agenda_item_previews"] = [{
                        "title": syn_title,
                        "status": syn_status,
                        "chronicle_topics": syn_topics,
                        "official_title": "" if syn_official.lower() in _DOC_NA else syn_official,
                        "reference_id": "" if syn_ref.lower() in _DOC_NA else syn_ref,
                    }]

    lp = bubble_action.get("library_item_preview")
    if not isinstance(lp, dict):
        return

    def _val(key: str) -> str:
        v = str(extraction.get(key) or "").strip()
        return "" if v.lower() in _DOC_NA else v

    # -- Title overlay (applies to BOTH CREATE and UPDATE) --
    # Prefer the document-extraction agent's title (it actually read the PDF)
    # over the page-change agent's preliminary title (inferred from the HTML
    # listing). We update the display preview + Name field but deliberately
    # DO NOT touch match_search.title — that's keyed on what Bubble already
    # has, so changing it would break the UPDATE lookup of the existing record.
    doc_title = _val("library_item_title") or _val("document_title")
    if doc_title:
        fields_pre = dict(lp.get("fields") or {})
        field_ids_pre = dict(lp.get("field_ids") or {})
        lp["title"] = doc_title
        if "Name" in fields_pre:
            fields_pre["Name"] = doc_title
        if LI.NAME in field_ids_pre:
            field_ids_pre[LI.NAME] = doc_title
        lp["fields"] = fields_pre
        lp["field_ids"] = field_ids_pre

    # -- Type overlay (applies to BOTH CREATE and UPDATE) --
    # Prefer the document-extraction agent's `document_type` over the
    # classifier's alert-type-to-type map. The classifier lookup is driven by
    # regex matching on the alert_type string, which falls over for new
    # variants (e.g. "Preliminary." isn't in the map → falls to "Document" →
    # executor alias maps that to "Publication" instead of the correct
    # "Proposed Guidance & Support Materials"). The doc agent actually reads
    # the PDF and knows the real document type. Executor's LIB_TYPE_ALIASES
    # also normalises the common agent misspelling "Proposed Guidelines" →
    # "Proposed Guidance" so a typo in the agent output doesn't propagate
    # into Bubble.
    doc_type_overlay = _val("document_type")
    if doc_type_overlay:
        fields_pre = dict(lp.get("fields") or {})
        lp["type"] = doc_type_overlay
        if "Type" in fields_pre:
            fields_pre["Type"] = doc_type_overlay
        if "Doc Type" in fields_pre:
            fields_pre["Doc Type"] = doc_type_overlay
        lp["fields"] = fields_pre

    # -- Library item CREATE preview --
    if bubble_action.get("library_item") != "create":
        return

    fields = dict(lp.get("fields") or {})
    field_ids = dict(lp.get("field_ids") or {})

    description = _val("document_description")
    date_pub = _val("date_published")
    doc_type = _val("document_type")

    if description and LI.SUMMARY not in field_ids:
        fields["Description"] = description[:500] + ("…" if len(description) > 500 else "")
        field_ids[LI.SUMMARY] = description[:2000]
    if date_pub and LI.DATE not in field_ids:
        fields["Date"] = date_pub
        field_ids[LI.DATE] = date_pub
    if doc_type:
        fields["Doc Type"] = doc_type          # display only; type ID resolved from alert_type at sync time
    if topics and LI.TOPICS not in field_ids:
        fields["Topics"] = ", ".join(topics)
        field_ids[LI.TOPICS] = topics

    lp["fields"] = fields
    lp["field_ids"] = field_ids


def classify_alert(alert: dict) -> BubbleSyncPlan:
    """
    Classify an alert dict into a BubbleSyncPlan.

    Returns BubbleSyncPlan(applicable=False) for irrelevant alerts
    (No Meaningful Change, carousel reordering).
    """
    alert_type = _str(alert.get("alert_type"))

    if _is_not_applicable(alert_type):
        return BubbleSyncPlan(applicable=False)

    # Normalise "Preliminary — <X>" variants to their underlying type for
    # classification + Bubble-mapping purposes. Row still stores the full
    # original alert_type; only the dictionary lookups use the stripped form.
    normalized_type = _strip_preliminary(alert_type)

    # Fallback for unknown types: library item only, NO event action.
    # The old default ("update", "create", False) caused silent regressions —
    # any unrecognised alert_type (e.g. "New Article" before 157e244, agent-
    # invented types like "New Report" / "New Memorandum") spawned a bogus
    # "NAIC | Relevant Topics TBD | Meeting" calendar event in the Content Gate
    # because the executor's UPDATE→CREATE fallback kicked in when no Bubble
    # event matched. Document-flavoured defaults are much safer for unknowns.
    ev_action, lib_action, agenda = _TYPE_MAP.get(normalized_type, (None, "create", False))

    # Suppress event action if the agent reported no associated event
    if ev_action is not None:
        if _is_na(alert.get("event_title")) and _is_na(alert.get("event_start_date_time") or alert.get("event_start_date_time_et")):
            ev_action = None

    # Override agenda=True if the alert has real agenda items the type map doesn't expect.
    # Must check the current flat-schema key (`agenda_item_title`) first; falling back to the
    # historical names keeps old rows classifying correctly through re-runs/backfill.
    if not agenda:
        agenda_items_field = (
            alert.get("agenda_item_title")
            or alert.get("agenda_item_title_chronicle_topics")
            or []
        )
        for _item in agenda_items_field:
            if isinstance(_item, dict) and not _is_na(_item.get("agenda_item_title") or ""):
                agenda = True
                break

    return BubbleSyncPlan(
        applicable=True,
        event_action=ev_action,  # type: ignore[arg-type]
        library_item_action=lib_action,  # type: ignore[arg-type]
        create_agenda_items=agenda,
        event_preview=_build_event_preview(alert, alert_type, ev_action),
        library_item_preview=_build_library_item_preview(alert, alert_type, lib_action) if lib_action else {},
        agenda_item_previews=_build_agenda_previews(alert) if agenda else [],
        notes=alert_type,
    )
