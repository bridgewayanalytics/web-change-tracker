"use client";

import React, { useEffect, useState, useMemo, useRef } from "react";
import type { AlertRow } from "@/app/alerts/AlertsTable";
import { SearchableCombobox, type BubbleOption } from "@/components/SearchableCombobox";

type BubbleOptionsType = "organization" | "chronicletopic" | "libraryitemtype" | "calendaritemtype";
type BubbleOptionsMap = Record<BubbleOptionsType, BubbleOption[] | undefined>;

interface ContentGateModalProps {
  row: AlertRow;
  // All rows sharing (agent_call_id, event_preview.match_key) with `row`, including
  // `row` itself at some index. Each sibling contributes one library-item card when
  // it has a distinct `library_item_url`. Optional for backward compat — defaults
  // to [row] so single-row groups work unchanged.
  siblingRows?: AlertRow[];
  // Deduped + ordered subset of siblingRows that propose a library-item action.
  // Phase 1 of the multi-doc content gate — the modal renders one collapsible
  // library-item card per entry. Ordered newest-first; the first entry is
  // expanded by default, the rest are collapsed. Falls back to [row] when
  // not provided.
  librarySiblings?: AlertRow[];
  onClose: () => void;
  onFieldPatched: (fields: Partial<AlertRow>) => void;
}

type SectionStatus = "idle" | "loading" | "done" | "error" | "duplicate";

interface ValidationIssue {
  field: string;
  message: string;
  unresolved: string[];
  severity: "error" | "warning";
  // Optional canonical replacement — set when the server resolved the agent's
  // value via an alias or fuzzy match (currently only on Library Item Type).
  // The modal swaps the displayed value for this so the UI matches what will
  // actually land in Bubble.
  canonical?: string;
}

interface ValidationResult {
  valid: boolean;
  issues: ValidationIssue[];
  // Canonical event title the executor will write when the event is
  // CREATE'd. Overlays the classifier's old-format `ep.title` in the modal
  // so the user sees exactly what will land in Bubble. `undefined` while
  // validation loads; `null` when no event action or title couldn't be
  // resolved. For UPDATE paths the trimmed PATCH leaves the title untouched,
  // so the modal keeps showing the current Bubble record's title instead.
  effectiveEventTitle?: string | null;
}

function ValidationBanner({ result }: { result: ValidationResult | null | "loading" }) {
  if (!result || result === "loading" || result.issues.length === 0) return null;
  // Chronicle Topic issues are surfaced inline on the agenda item mini-cards they
  // belong to; suppress the duplicate top-level banner entries so the user isn't
  // told about the same topic twice.
  // Chronicle Topics and Library Item Type issues are surfaced inline on the
  // card they belong to (agenda item mini-card / library item card) instead
  // of the top-level banner, so the user sees the warning next to the
  // field it's about.
  const issues  = result.issues.filter(i => i.field !== "Chronicle Topics" && i.field !== "Library Item Type");
  if (issues.length === 0) return null;
  const errors   = issues.filter(i => i.severity === "error");
  const warnings = issues.filter(i => i.severity === "warning");
  return (
    <div className="rounded-lg border border-gray-200 overflow-hidden text-[11px]">
      <div className="px-3 py-2 bg-gray-50 border-b border-gray-200 flex items-center gap-1.5">
        <span className="font-semibold text-gray-600 uppercase tracking-wider text-[10px]">Pre-flight validation</span>
        {errors.length > 0 && (
          <span className="ml-auto bg-red-100 text-red-700 rounded px-1.5 py-0.5 font-medium">
            {errors.length} error{errors.length > 1 ? "s" : ""}
          </span>
        )}
        {warnings.length > 0 && (
          <span className={`${errors.length ? "" : "ml-auto"} bg-amber-100 text-amber-700 rounded px-1.5 py-0.5 font-medium`}>
            {warnings.length} warning{warnings.length > 1 ? "s" : ""}
          </span>
        )}
      </div>
      <div className="divide-y divide-gray-100">
        {issues.map((issue, i) => (
          <div key={i} className={`px-3 py-2 ${issue.severity === "error" ? "bg-red-50" : "bg-amber-50"}`}>
            <div className="flex items-start gap-1.5">
              <span className={`mt-0.5 flex-shrink-0 ${issue.severity === "error" ? "text-red-500" : "text-amber-500"}`}>
                {issue.severity === "error" ? "✕" : "⚠"}
              </span>
              <div className="min-w-0">
                <span className={`font-semibold ${issue.severity === "error" ? "text-red-700" : "text-amber-700"}`}>
                  {issue.field}:{" "}
                </span>
                <span className={issue.severity === "error" ? "text-red-600" : "text-amber-600"}>
                  {issue.message}
                </span>
                {issue.unresolved.length > 0 && (
                  <div className="mt-1 space-y-0.5">
                    {issue.unresolved.map(name => (
                      <div key={name} className={`font-mono text-[10px] truncate ${issue.severity === "error" ? "text-red-500" : "text-amber-500"}`}>
                        → {name}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

type ValidationPopup = {
  section: string;
  message: string;
  onConfirm: () => void;
};
type BubbleAction = "create" | "update" | null;

interface BubbleRecord {
  found: boolean;
  id?: string;
  fields?: Record<string, string | string[]>;
  error?: string;
}

interface SectionState {
  status: SectionStatus;
  error?: string;
  // Only populated when status === "duplicate" — the ingest backend already has
  // this content in `existing_namespace` under `existing_title` and did not move
  // or re-ingest it. Surfaced in the KB dropdown row instead of "✓ Added".
  existing_namespace?: string;
  existing_title?: string;
  detail?: string;
}

interface AgendaItemPreview {
  title: string;
  status?: string;  // "New" → create in Bubble; "Existing"/"Updated" → look up and link
  chronicle_topics?: string[];
  official_title?: string;  // from agenda_item_title_official.official_title     → Bubble "NAIC Title"
  reference_id?: string;    // from agenda_item_standardized_id.standardized_id   → Bubble "BA Ref #"
  official_id?: string;     // from agenda_item_official_id.official_id            → Bubble "Ref #"
}

// Where a field's value comes from — surfaced as a small badge in the FieldTable
// so the user can tell at a glance whether a value originated from the Web
// Extraction agent (page_change_agent), the Document Extraction agent, a
// derived computation, or a transcript. The classifier is a post-processing
// step over Web Extraction output, so classifier-derived fields are labelled
// as Web Extraction too.
type FieldSource = "web_tracking" | "doc_extraction" | "derived" | "transcript" | "bubble";

// A structured display field
interface FieldEntry {
  label: string;        // Bubble field name (what the sync writes to)
  agentField?: string;  // Agent output field key — resolved to its human-readable label at render time
  source?: FieldSource; // Which agent / origin produced the value in `value` / `topics` / `list`
  value?: string;       // plain text value
  topics?: string[];    // rendered as chips (or combobox selections when combobox is set)
  list?: string[];      // rendered as a numbered list
  changed?: boolean;    // highlight row amber for UPDATE
  readOnly?: boolean;   // no input shown
  // When set, renders a searchable dropdown of pre-existing Bubble values instead of free-text.
  combobox?: {
    type: BubbleOptionsType;
    mode: "single" | "multi";  // multi: edit `topics`; single: edit `value`
  };
}

const SOURCE_BADGE: Record<FieldSource, { label: string; title: string; className: string }> = {
  web_tracking:   { label: "Web Extraction",      title: "Web Extraction agent (page_change_agent)", className: "bg-sky-100 text-sky-700 border-sky-200" },
  doc_extraction: { label: "Document Extraction", title: "Document Extraction agent",                className: "bg-emerald-100 text-emerald-700 border-emerald-200" },
  derived:        { label: "Derived",        title: "Derived / computed, not direct agent output", className: "bg-gray-100 text-gray-500 border-gray-200" },
  transcript:     { label: "Transcript",     title: "Transcript / recording",                   className: "bg-amber-100 text-amber-700 border-amber-200" },
  bubble:         { label: "Bubble",         title: "Bubble metadata (not an agent)",           className: "bg-purple-100 text-purple-700 border-purple-200" },
};

// Fallback labels for internal/derived fields that aren't in the agent's output schema
// (e.g. doc extraction fields merged in, derived values).
const AGENT_FIELD_LABEL_FALLBACKS: Record<string, string> = {
  "alert_type (derived)":              "Alert Type (derived)",
  "alert_type (classifier)":           "Alert Type (classifier)",
  "doc_extraction.date_published":     "Document Publication Date",
  "doc_extraction.description":        "Document Description",
  "doc_extraction.document_type":      "Document Type",
  "transcript_s3_key":                 "Transcript File",
  "library_item_preliminary_title.title": "Library Item Preliminary Title",
  // New doc extraction schema (post-2026-10): agenda_item_bridgeway_title holds the title +
  // status, chronicle_topic (singular, top-level) holds the overarching topic.
  "agenda_item_bridgeway_title[].agenda_item_title":       "Agenda Item Bridgeway Title",
  "chronicle_topic":                                        "Chronicle Topic",
  "should_agenda_item_be_created":                          "Should Agenda Item Be Created",
  // New Web-Agent schema (2026-10): the compound field was renamed
  // `agenda_item_title_chronicle_topics` → `agenda_item_title` (still a list of
  // {agenda_item_title, chronicle_topics, status}), and chronicle_topic became a
  // separate top-level scalar.
  "agenda_item_title[].agenda_item_title":                 "Agenda Item Title",
  "agenda_item_title[].chronicle_topics":                  "Agenda Item Chronicle Topics (inline)",
  // Legacy agent field identifiers kept so stored rows with older schemas still resolve.
  "agenda_item_title_chronicle_topics[].chronicle_topics": "Agenda Item Chronicle Topics",
  "agenda_item_title_chronicle_topics[].agenda_item_title": "Agenda Item Bridgeway Title",
  "agenda_item_title_official[].official_title":           "Agenda Item Official Title",
  "agenda_item_standardized_id[].standardized_id":         "Agenda Item Standardized ID",
  "agenda_item_official_id[].official_id":                 "Agenda Item Official ID",
};

function resolveAgentFieldLabel(
  agentField: string | undefined,
  schemaLabels: Record<string, string> | null,
): string {
  if (!agentField || agentField === "—") return "—";
  // Try schema labels first (strip array/dot suffix for lookup)
  if (schemaLabels) {
    const base = agentField.replace(/\[.*?\]|\..*$/g, "");
    if (schemaLabels[base]) return schemaLabels[base];
    if (schemaLabels[agentField]) return schemaLabels[agentField];
  }
  // Fall back to known internal/derived labels
  if (AGENT_FIELD_LABEL_FALLBACKS[agentField]) return AGENT_FIELD_LABEL_FALLBACKS[agentField];
  // Final fallback: title-case the field name
  return agentField
    .replace(/\[.*?\]/g, "")
    .replace(/[._]/g, " ")
    .replace(/\b\w/g, c => c.toUpperCase());
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function safeStr(v: unknown): string {
  if (v == null) return "";
  if (Array.isArray(v)) return (v as unknown[]).filter(Boolean).join(", ");
  return String(v).trim();
}

// Top-level `chronicle_topic` is schema-typed as a scalar but the agent sometimes
// emits multiple topics joined with `;` or `|`. Split so each piece can be
// resolved against the Bubble chronicletopic table independently. Comma is NOT
// a delimiter — real Bubble topic titles contain commas (e.g.
// "Markets, Risk-Based Capital, and Reserves").
function splitChronicleTopic(raw: unknown): string[] {
  if (typeof raw !== "string") return [];
  return raw.split(/[;|]/).map(s => s.trim()).filter(Boolean);
}

// Normalize for compare-time: lowercase, collapse any Unicode whitespace
// (incl. NBSP U+00A0, which several Bubble Titles contain) to a single ASCII
// space, trim. Mirrors `normalizeTopicKey` in `lib/bubble-sync-eidarix.ts` —
// kept duplicated because that module is server-only (reads `process.env`).
function normalizeTopicKey(raw: unknown): string {
  if (raw == null) return "";
  return String(raw)
    // Coalesce every dash variant (en-dash, em-dash, figure dash, horizontal bar,
    // non-breaking hyphen, minus sign) to ASCII hyphen. Agents emit en-dash
    // ("Principles–Based") where Bubble stores ASCII hyphen ("Principle-Based")
    // — previously every probe failed on the character mismatch alone.
    .replace(/[‐‑‒–—―−]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

// Mirrors `lookupTopicWithArticle` in `lib/bubble-sync-eidarix.ts`. Agents
// occasionally prepend "The " to topic names when the Bubble title doesn't
// carry it (or drop it when Bubble has it). Three narrow probes — exact
// normalized, "the "-stripped, "the "-prepended — covers both directions.
function lookupTopicWithArticle<T>(nameMap: Map<string, T>, rawName: string): T | undefined {
  const base = normalizeTopicKey(rawName);
  if (!base) return undefined;
  const exact = nameMap.get(base);
  if (exact !== undefined) return exact;
  if (base.startsWith("the ")) {
    const stripped = nameMap.get(base.slice(4));
    if (stripped !== undefined) return stripped;
  } else {
    const prepended = nameMap.get("the " + base);
    if (prepended !== undefined) return prepended;
  }
  // Unique-prefix-with-separator probe — handles agent truncation before a
  // conjunction ("Liquidity Stress Tests (LSTs)" vs Bubble "… (LSTs) & Macroprudential Risks").
  const separators = [" &", " and ", " – ", " — ", " - ", ", ", ": "];
  for (const sep of separators) {
    const prefix = base + sep;
    const matches = Array.from(nameMap.entries()).filter(([k]) => k.startsWith(prefix));
    if (matches.length === 1) return matches[0][1];
  }
  // Unique word-boundary suffix probe — agent sometimes drops a leading
  // qualifier word (e.g. "RBC Covariance & Asset Concentration Risk" vs
  // Bubble "Life RBC Covariance & Asset Concentration Risk").
  if (base.includes(" ")) {
    const suffix = " " + base;
    const matches = Array.from(nameMap.entries()).filter(([k]) => k.endsWith(suffix));
    if (matches.length === 1) return matches[0][1];
  }
  // Agent-superset-of-Bubble probe — agent extends a real Bubble topic with
  // a conjunction and extra suffix (e.g. agent emits "ALM Derivatives &
  // Derivative Wrapped Investments" where Bubble only has "ALM Derivatives").
  for (const sep of separators) {
    const candidates = Array.from(nameMap.entries()).filter(([k]) => base.startsWith(k + sep));
    if (candidates.length === 1) return candidates[0][1];
  }
  // First-word plural-strip probe — agent sometimes pluralises the first word
  // (e.g. "Principles-Based Bond Definition…" vs Bubble's "Principle-Based
  // Bond Definition…"). Strip one trailing 's' from the first word if length ≥ 5.
  const firstWordEnd = base.search(/[^a-z]/);
  const firstWord = firstWordEnd > 0 ? base.slice(0, firstWordEnd) : base;
  if (firstWord.length >= 5 && firstWord.endsWith("s")) {
    const stripped = firstWord.slice(0, -1) + base.slice(firstWord.length);
    const found = nameMap.get(stripped);
    if (found !== undefined) return found;
  }
  return undefined;
}

const NA_SET = new Set(["n/a", "n/a.", "-", "none", ""]);
function notNA(s: string): boolean {
  return !NA_SET.has(s.toLowerCase().trim());
}

// Accepts hyphen (-), en-dash (–), em-dash (—), and colon as the separator.
const STATUS_PREFIXES = /^(New|Existing|Updated|Revised)\s*[-–—:]\s*/i;
function stripStatusPrefix(s: string): string {
  return s.replace(STATUS_PREFIXES, "").trim();
}

// Multi-select combobox values are stored in editState as "|"-joined strings so the
// edit-state map can stay Record<string, string>. These helpers convert both ways.
const MULTI_SEP = ""; // non-visible delimiter — won't collide with option names
function multiToEditValue(names: string[]): string { return names.join(MULTI_SEP); }
function multiFromEditValue(v: string | undefined): string[] | null {
  if (v == null) return null;
  return v === "" ? [] : v.split(MULTI_SEP);
}

function topicsFromFieldIds(fieldIds: unknown): string[] {
  if (!fieldIds || typeof fieldIds !== "object") return [];
  const fids = fieldIds as Record<string, unknown>;
  // Check new display-name key first, fall back to old underscore key
  const raw = fids["Topics - dt"] ?? fids["topics___dt_list_custom_newsreel_update"];
  if (!Array.isArray(raw)) return [];
  return (raw as unknown[]).map(t => String(t).trim()).filter(t => t && notNA(t));
}

function allLibraryItemTopics(
  lp: Record<string, unknown>,
  agendaItems: AgendaItemPreview[],
): string[] {
  const docTopics = topicsFromFieldIds(lp.field_ids);
  const agendaTopics: string[] = [];
  for (const item of agendaItems) {
    for (const t of item.chronicle_topics ?? []) {
      if (t && notNA(t) && !agendaTopics.includes(t)) agendaTopics.push(t);
    }
  }
  const seen = new Set(docTopics);
  const extra = agendaTopics.filter(t => !seen.has(t));
  return [...docTopics, ...extra];
}

// Enrich agenda item previews with live doc extraction data.
// Used for display only — the sync/patch paths use the un-enriched bubble_action data.
//
// Matching strategy:
//   1. Title match: doc extraction agenda_item_title (stripped) vs preview title (stripped).
//      Fails when the two agents use different phrasings for the same item.
//   2. Positional fallback: if title matching produces 0 hits, match by index order.
//      Doc rows sorted by agenda_number; row[i] → preview[i].
//
// Doc extraction rows use this structure (field name: agenda_item_bridgeway_title; older rows:
//   agenda_item_bridgeway_title_chronicle_topic):
//   [{ agenda_item_title: "...", chronicle_topics: ["..."], status: "New|Existing" }, ...]
// Official titles:  agenda_item_title_official:   [{ official_title: "...", status: "..." }, ...]
// Reference IDs:    agenda_item_standardized_id:  [{ standardized_id: "...", status: "..." }, ...]
// Official IDs:     agenda_item_official_id:      [{ official_id: "...", status: "..." }, ...]
// Document topic:   chronicle_topic (string, singular, authoritative overarching topic for the doc)
// Filter flag:      should_agenda_item_be_created ("Yes" / "No") — rows with "No" are skipped.
function enrichFromDocExtraction(
  items: AgendaItemPreview[],
  docRows: Array<Record<string, unknown>>,
): AgendaItemPreview[] {
  if (!docRows.length) return items;

  type DocEntry = { chronicle_topics: string[]; official_title: string; reference_id: string; official_id: string };

  // Sort rows by agenda_number so positional matching is deterministic
  const sorted = [...docRows].sort(
    (a, b) => Number(a.agenda_number ?? 999) - Number(b.agenda_number ?? 999),
  );

  function extractEntries(rows: Array<Record<string, unknown>>): DocEntry[] {
    const entries: DocEntry[] = [];
    for (const dr of rows) {
      // should_agenda_item_be_created="No" → skip this entire row
      if (String(dr.should_agenda_item_be_created ?? "").trim().toLowerCase() === "no") continue;
      const bridgewayItems = (
        dr.agenda_item_bridgeway_title ??                          // new (post-schema-update)
        dr.agenda_item_bridgeway_title_chronicle_topic ??          // older schema (backward compat)
        dr.agenda_item_title_chronicle_topic                       // oldest schema (backward compat)
      ) as Array<Record<string, unknown>> | undefined;
      const officialArr     = (dr.agenda_item_title_official    as Array<Record<string, unknown>> | undefined) ?? [];
      const standardizedArr = (dr.agenda_item_standardized_id  as Array<Record<string, unknown>> | undefined) ?? [];
      const officialIdArr   = (dr.agenda_item_official_id       as Array<Record<string, unknown>> | undefined) ?? [];
      // New: top-level chronicle_topic may be one topic OR a `;`/`|`-joined list;
      // split and keep only non-N/A pieces so each resolves independently in Bubble.
      const topLevelTopics  = splitChronicleTopic(dr.chronicle_topic).filter(notNA);
      if (!Array.isArray(bridgewayItems)) continue;
      bridgewayItems.forEach((entry, i) => {
        const inlineTopics = Array.isArray(entry.chronicle_topics)
          ? (entry.chronicle_topics as unknown[]).map(String).filter(t => t && notNA(t))
          : [];
        // Prefer the explicit top-level chronicle_topic (new schema) when present;
        // fall back to the per-item chronicle_topics array for backward compat.
        const docTopics = topLevelTopics.length > 0 ? topLevelTopics : inlineTopics;
        const offTitle = String(officialArr[i]?.official_title ?? "").trim();
        const refId    = String(standardizedArr[i]?.standardized_id ?? "").trim();
        const offId    = String(officialIdArr[i]?.official_id ?? "").trim();
        entries.push({ chronicle_topics: docTopics, official_title: offTitle, reference_id: refId, official_id: offId });
      });
    }
    return entries;
  }

  function applyEntry(item: AgendaItemPreview, data: DocEntry): AgendaItemPreview {
    return {
      ...item,
      ...(data.chronicle_topics.length > 0                 ? { chronicle_topics: data.chronicle_topics } : {}),
      ...(data.official_title && notNA(data.official_title) ? { official_title: data.official_title }   : {}),
      ...(data.reference_id   && notNA(data.reference_id)   ? { reference_id: data.reference_id }       : {}),
      ...(data.official_id    && notNA(data.official_id)    ? { official_id: data.official_id }         : {}),
    };
  }

  // Build title → entry map for title-based matching
  const byTitle = new Map<string, DocEntry>();
  const positional = extractEntries(sorted);
  for (const dr of sorted) {
    if (String(dr.should_agenda_item_be_created ?? "").trim().toLowerCase() === "no") continue;
    const bridgewayItems = (
      dr.agenda_item_bridgeway_title ??
      dr.agenda_item_bridgeway_title_chronicle_topic ??
      dr.agenda_item_title_chronicle_topic
    ) as Array<Record<string, unknown>> | undefined;
    const officialArr     = (dr.agenda_item_title_official    as Array<Record<string, unknown>> | undefined) ?? [];
    const standardizedArr = (dr.agenda_item_standardized_id  as Array<Record<string, unknown>> | undefined) ?? [];
    const officialIdArr   = (dr.agenda_item_official_id       as Array<Record<string, unknown>> | undefined) ?? [];
    const topLevelTopics  = splitChronicleTopic(dr.chronicle_topic).filter(notNA);
    if (!Array.isArray(bridgewayItems)) continue;
    bridgewayItems.forEach((entry, i) => {
      const titleRaw = String(entry.agenda_item_title ?? "").trim();
      if (!titleRaw || NA_SET.has(titleRaw.toLowerCase())) return;
      const inlineTopics = Array.isArray(entry.chronicle_topics)
        ? (entry.chronicle_topics as unknown[]).map(String).filter(t => t && notNA(t))
        : [];
      const docTopics = topLevelTopics.length > 0 ? topLevelTopics : inlineTopics;
      const offTitle = String(officialArr[i]?.official_title ?? "").trim();
      const refId    = String(standardizedArr[i]?.standardized_id ?? "").trim();
      const offId    = String(officialIdArr[i]?.official_id ?? "").trim();
      byTitle.set(titleRaw.toLowerCase(), { chronicle_topics: docTopics, official_title: offTitle, reference_id: refId, official_id: offId });
    });
  }

  // Attempt title matching
  let titleMatchCount = 0;
  const titleMatched = items.map(item => {
    const key  = stripStatusPrefix(item.title).toLowerCase();
    const data = byTitle.get(key);
    if (!data) return null;
    titleMatchCount++;
    return applyEntry(item, data);
  });

  if (titleMatchCount > 0) {
    // At least one title matched — use title results (unmatched items keep original data)
    return titleMatched.map((enriched, i) => enriched ?? items[i]);
  }

  // Positional fallback — match ith preview to ith doc extraction entry
  if (!positional.length) return items;
  return items.map((item, idx) => {
    const data = positional[idx];
    return data ? applyEntry(item, data) : item;
  });
}

function cleanDate(raw: string): string {
  if (!raw) return "";
  // Strip trailing parenthetical annotations (e.g. "(HTML document link title)")
  const stripped = raw.replace(/\s*\(.*$/, "").trim();
  return stripped || raw;
}

// Normalize a datetime/date string to YYYY-MM-DD for display.
// Accepts ISO datetimes ("2026-06-11T14:00:00-04:00"), ISO dates, and
// "Month DD, YYYY" format. Returns "" on failure.
function toIsoDate(raw: string): string {
  if (!raw) return "";
  const s = cleanDate(raw);
  if (!s || /^n\/a\.?$/i.test(s)) return "";
  // Already YYYY-MM-DD-ish
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  // Month DD, YYYY
  const months: Record<string, string> = {
    january:"01", february:"02", march:"03", april:"04", may:"05", june:"06",
    july:"07", august:"08", september:"09", october:"10", november:"11", december:"12",
  };
  const m = s.match(/^([A-Z][a-z]+)\s+(\d{1,2}),?\s+(\d{4})/i);
  if (m) {
    const mon = months[m[1].toLowerCase()];
    if (mon) return `${m[3]}-${mon}-${m[2].padStart(2, "0")}`;
  }
  return "";
}

// Business rule: library item Date field is derived from the item's type:
//   Agenda & Materials                       → event_start_date_time (meeting date)
//   Proposed Guidance & Support Materials    → event_start_date_time (last comment date)
//   Existing Requirements & Guidance         → event_start_date_time (effective date)
//   Publication                              → doc_extraction.date_published
//   Meeting Transcript / Other               → event_start_date_time (meeting date) if present
// Fallback: whatever date was in the preview, else "".
function deriveLibraryItemDate(
  libPreview: Record<string, unknown>,
  row: Record<string, unknown>,
  docExtractionRow: Record<string, unknown> | undefined,
): string {
  const typeName = String(libPreview.type ?? "").toLowerCase();
  const eventDate = toIsoDate(
    String(row.event_start_date_time ?? row.event_start_date_time_et ?? ""),
  );
  const docDate = toIsoDate(String(docExtractionRow?.date_published ?? ""));
  const previewDate = toIsoDate(String((libPreview.fields as Record<string, unknown> | undefined)?.["Date"] ?? ""));

  const isAgenda       = typeName.includes("agenda");
  const isRfc          = typeName.includes("proposed guidance");
  const isEffective    = typeName.includes("existing requirements");
  const isPublication  = typeName.includes("publication");
  const isTranscriptLi = typeName === "meeting transcript" || /transcript/i.test(String(row.alert_type ?? ""));

  if (isAgenda || isRfc || isEffective || isTranscriptLi) return eventDate || docDate || previewDate;
  if (isPublication) return docDate || previewDate || eventDate;
  return previewDate || docDate || eventDate;
}

function deriveEventType(alertType: string): string {
  const lc = alertType.toLowerCase();
  if (lc.includes("request for comment")) return "RFC";
  if (lc.includes("effective date")) return "Effective Date";
  if (lc.includes("report") || lc.includes("resource")) return "Report";
  return "Meeting";
}

const CLASSIFIER_KEY_TO_LABEL: Record<string, string> = {
  "Title": "Title",
  "Start": "Start Date/Time",
  "End": "End Date/Time",
  "Groups": "Organizations",
  "Location": "Location",
  "Timezone": "Timezone",
  "Agenda": "Agenda",
  "Name": "Name",
  "URL": "URL",
  "Type": "Type",
  "Organizations": "Organizations",
  "Status": "Status",
  "Description": "Summary",
  "Date": "Date",
  "Topics": "Chronicle Topics",
};

function changedLabelsFromPreview(fieldsDict: Record<string, unknown>): Set<string> {
  return new Set(
    Object.keys(fieldsDict).map(k => CLASSIFIER_KEY_TO_LABEL[k] ?? k)
  );
}

/**
 * Build the full calendar item field list from preview data.
 * For UPDATE sections this is used as the "new values" layer;
 * non-changed fields will be overridden by the current Bubble record values.
 */
function buildEventFields(
  ep: Record<string, unknown>,
  lp: Record<string, unknown>,
  libAction: BubbleAction,
  alertType: string,
  changedLabels: Set<string>,
  agendaItems: AgendaItemPreview[],
): FieldEntry[] {
  const title     = safeStr(ep.title);
  const start     = safeStr(ep.start_datetime);
  const end       = safeStr(ep.end_datetime);
  const isFullDay = String(ep.is_full_day ?? "").toLowerCase() === "full day";
  const group     = Array.isArray(ep.group)
    ? (ep.group as string[]).filter(Boolean).join(", ")
    : safeStr(ep.group);
  const url       = safeStr(ep.url);
  const topics    = allLibraryItemTopics(ep, agendaItems);
  const eventType = deriveEventType(alertType);

  const mk = (label: string, agentField: string, value: string, opts?: Partial<FieldEntry>): FieldEntry => ({
    label, agentField, value,
    changed: changedLabels.size > 0 ? changedLabels.has(label) : undefined,
    ...opts,
  });

  const orgList = Array.isArray(ep.group) ? (ep.group as string[]).filter(Boolean) : (notNA(group) ? [group] : []);

  const entries: FieldEntry[] = [
    mk("Title",           "event_title",                       notNA(title) ? title : "—",       { source: "web_tracking" }),
    mk("Type",            "alert_type (derived)",              eventType,                      { source: "derived",      combobox: { type: "calendaritemtype", mode: "single" } }),
    mk("Start Date/Time", "event_start_date_time",             notNA(start) ? start : "—",     { source: "web_tracking" }),
    mk("End Date/Time",   "event_end_date_time",               notNA(end)   ? end   : "—",     { source: "web_tracking" }),
    {
      label: "Organizations",
      agentField: "organization",
      source: "web_tracking",
      topics: orgList,
      combobox: { type: "organization", mode: "multi" },
      changed: changedLabels.size > 0 ? changedLabels.has("Organizations") : undefined,
    },
    mk("Location",        "event_url",                         notNA(url)    ? url    : "—",   { source: "web_tracking" }),
  ];
  if (isFullDay) entries.splice(3, 0, mk("Full Day", "event_is_full_day", "Yes", { source: "web_tracking", readOnly: true }));

  // Chronicle Topics — searchable multi-select dropdown
  entries.push({
    label: "Chronicle Topics",
    agentField: "chronicle_topic",
    source: "doc_extraction",
    topics,
    combobox: { type: "chronicletopic", mode: "multi" },
    changed: changedLabels.size > 0 ? changedLabels.has("Chronicle Topics") : undefined,
  });

  // Linked Agenda Items — always shown (agenda items linked to this event)
  entries.push({
    label: "Linked Agenda Items",
    agentField: "agenda_item_bridgeway_title[].agenda_item_title",
    source: "doc_extraction",
    ...(agendaItems.length > 0
      ? { list: agendaItems.map(item => stripStatusPrefix(item.title)) }
      : { value: "—" }),
    readOnly: true,
    changed: changedLabels.size > 0 ? changedLabels.has("Linked Agenda Items") : undefined,
  });

  // Agenda — always shown when there's a library item being linked (Bubble field name)
  if (libAction) {
    const libTitle = safeStr(lp.title);
    entries.push(mk("Agenda", "library_item_preliminary_title.title", notNA(libTitle) ? libTitle : "—", { source: "web_tracking", readOnly: true }));
  }

  return entries;
}

/**
 * Build the full library item field list from preview data.
 * Only includes fields that are actually written to Bubble.
 */
function buildLibFields(
  lp: Record<string, unknown>,
  agendaItems: AgendaItemPreview[],
  changedLabels: Set<string>,
  derivedDate: string,
  docExtractionRows: Array<Record<string, unknown>> = [],
): FieldEntry[] {
  const title    = safeStr(lp.title);
  const url      = safeStr(lp.url);
  const type     = safeStr(lp.type);
  const group    = Array.isArray(lp.group)
    ? (lp.group as string[]).filter(Boolean).join(", ")
    : safeStr(lp.group);

  // Title source: the classifier's enrich step overlays `lp.title` from the
  // doc-extraction agent whenever a `library_item_title` / `document_title`
  // is present on any matching extraction row. Reflect that in the badge so
  // users know which agent's output they're looking at.
  const docTitle = docExtractionRows.find(d => {
    const t = safeStr((d as Record<string, unknown>).library_item_title)
            || safeStr((d as Record<string, unknown>).document_title);
    return t && notNA(t);
  });
  const titleSource: FieldSource = docTitle ? "doc_extraction" : "web_tracking";
  const titleAgentField = docTitle ? "library_item_title" : "library_item_preliminary_title.title";

  // Same dynamic-badge logic for the Type field — enrich_with_doc_extraction
  // overlays `lp.type` from the doc extraction's `document_type` when that's
  // present and non-N/A. Reflect that in the badge so the user knows which
  // agent produced the type value they're looking at.
  const docType = docExtractionRows.find(d => {
    const t = safeStr((d as Record<string, unknown>).document_type);
    return t && notNA(t);
  });
  const typeSource: FieldSource = docType ? "doc_extraction" : "web_tracking";
  const typeAgentField = docType ? "document_type" : "alert_type (classifier)";

  const topics = allLibraryItemTopics(lp, agendaItems);

  const fd = (lp.fields ?? {}) as Record<string, string>;
  const description = fd["Description"] ?? "";
  const date        = derivedDate || cleanDate(fd["Date"] ?? "");

  const mk = (label: string, agentField: string, value: string, opts?: Partial<FieldEntry>): FieldEntry => ({
    label, agentField, value,
    changed: changedLabels.size > 0 ? changedLabels.has(label) : undefined,
    ...opts,
  });

  const orgList = Array.isArray(lp.group) ? (lp.group as string[]).filter(Boolean) : (notNA(group) ? [group] : []);

  const entries: FieldEntry[] = [
    mk("Name",          titleAgentField, notNA(title) ? title : "—", { source: titleSource }),
    mk("URL",           "library_item_url",                     notNA(url)      ? url      : "—",   { source: "web_tracking" }),
    mk("Type",          typeAgentField, notNA(type) ? type : "—", { source: typeSource, combobox: { type: "libraryitemtype", mode: "single" } }),
    {
      label: "Organizations",
      agentField: "organization",
      source: "web_tracking",
      topics: orgList,
      combobox: { type: "organization", mode: "multi" },
      changed: changedLabels.size > 0 ? changedLabels.has("Organizations") : undefined,
    },
    mk("Date",          "doc_extraction.date_published",        notNA(date)     ? date     : "—",   { source: "doc_extraction" }),
  ];

  // Chronicle Topics — searchable multi-select dropdown
  entries.push({
    label: "Chronicle Topics",
    agentField: "chronicle_topic",
    source: "doc_extraction",
    topics,
    combobox: { type: "chronicletopic", mode: "multi" },
    changed: changedLabels.size > 0 ? changedLabels.has("Chronicle Topics") : undefined,
  });

  if (notNA(description)) entries.push(mk("Description", "doc_extraction.description", description, { source: "doc_extraction" }));

  // Linked Agenda Items — shown when items exist
  entries.push({
    label: "Linked Agenda Items",
    agentField: "agenda_item_bridgeway_title[].agenda_item_title",
    source: "doc_extraction",
    ...(agendaItems.length > 0
      ? { list: agendaItems.map(item => stripStatusPrefix(item.title)) }
      : { value: "—" }),
    readOnly: true,
    changed: changedLabels.size > 0 ? changedLabels.has("Linked Agenda Items") : undefined,
  });

  return entries;
}

/**
 * For UPDATE sections: merge preview fields with current Bubble record.
 * Fields being changed (changedLabels) keep the new preview value, highlighted amber.
 * All other fields show the current Bubble value as the authoritative baseline.
 */
function mergeWithCurrentRecord(
  previewFields: FieldEntry[],
  currentRecord: BubbleRecord | null,
  isLoadingRecord: boolean,
): FieldEntry[] {
  if (isLoadingRecord || !currentRecord?.found || !currentRecord.fields) {
    return previewFields;
  }
  const current = currentRecord.fields;

  // List-type fields where the sync executor REPLACES Bubble's existing list with the
  // preview-computed value on UPDATE. Showing Bubble's current value here would be
  // misleading — user needs to see what will actually be sent.
  //   Chronicle Topics   → PATCHed on both lib UPDATE and event UPDATE
  //   Linked Agenda Items → PATCHed on event UPDATE (attached agenda items)
  // Organizations is NOT in this set — the current executor doesn't update it on
  // UPDATE for either lib or event, so Bubble's current value is correct to show.
  const SYNC_REPLACES_LIST = new Set(["Chronicle Topics", "Linked Agenda Items"]);

  return previewFields.map(field => {
    // Changed fields keep the new value (from preview), highlighted amber
    if (field.changed) return field;

    // For list-replacing fields with a non-empty computed preview, trust the preview —
    // that's what the sync will send.
    if (SYNC_REPLACES_LIST.has(field.label)) {
      const hasPreview =
        (field.topics && field.topics.length > 0) ||
        (field.list && field.list.length > 0) ||
        (field.value && field.value !== "—");
      if (hasPreview) return field;
    }

    // For non-changed fields, use the authoritative Bubble value
    const bubbleVal = current[field.label];
    if (bubbleVal === undefined) return field; // not in Bubble record, keep preview

    if (Array.isArray(bubbleVal)) {
      return {
        ...field,
        topics: field.topics !== undefined ? bubbleVal : undefined,
        list:   field.list   !== undefined ? bubbleVal : undefined,
        value:  field.topics === undefined && field.list === undefined
          ? (bubbleVal.length > 0 ? bubbleVal.join(", ") : "—")
          : undefined,
      };
    }
    return { ...field, value: bubbleVal || "—" };
  });
}

// ─── Field mapping for persisting edits back to bubble_action ─────────────────

type EditSpec = { previewKey?: string; fieldIdsKey?: string; isList?: boolean; isMulti?: boolean };

const EVENT_EDIT_MAP: Record<string, EditSpec> = {
  "Title":            { previewKey: "title",          fieldIdsKey: "title_text" },
  "Start Date/Time":  { previewKey: "start_datetime", fieldIdsKey: "date_date" },
  "End Date/Time":    { previewKey: "end_datetime",   fieldIdsKey: "length_end_time_date" },
  "Organizations":    { previewKey: "group",          fieldIdsKey: "orgs__list_custom_organization", isList: true, isMulti: true },
  "Location":         { previewKey: "url" },
  "Type":             { previewKey: "type" },
  "Chronicle Topics": { fieldIdsKey: "topics___dt_list_custom_newsreel_update", isList: true, isMulti: true },
};

const LIB_EDIT_MAP: Record<string, EditSpec> = {
  "Name":             { previewKey: "title",    fieldIdsKey: "name_text" },
  "URL":              { previewKey: "url",      fieldIdsKey: "url_text" },
  "Organizations":    { previewKey: "group",    fieldIdsKey: "organizations_list_custom_organization", isList: true, isMulti: true },
  "Date":             { fieldIdsKey: "date_date" },
  "Description":      { fieldIdsKey: "description_text" },
  "Type":             { previewKey: "type" },
  "Chronicle Topics": { fieldIdsKey: "topics___dt_list_custom_newsreel_update", isList: true, isMulti: true },
};

function applyEditsToPreview(
  preview: Record<string, unknown>,
  edits: Record<string, string>,
  editMap: Record<string, EditSpec>,
): Record<string, unknown> {
  const out = { ...preview };
  const outFieldIds = { ...((preview.field_ids as Record<string, unknown>) ?? {}) };
  const outFields   = { ...((preview.fields as Record<string, unknown>) ?? {}) };

  for (const [label, value] of Object.entries(edits)) {
    if (value == null) continue;
    const map = editMap[label];
    if (!map) continue;
    let coerced: unknown;
    let display: string;
    if (map.isMulti) {
      // Multi-select combobox: value is MULTI_SEP-joined
      const names = multiFromEditValue(value) ?? [];
      coerced = names;
      display = names.join(", ");
    } else if (map.isList) {
      coerced = value.split(",").map(s => s.trim()).filter(Boolean);
      display = value;
    } else {
      if (!value) continue;
      coerced = value;
      display = value;
    }
    if (map.previewKey)  out[map.previewKey] = coerced;
    if (map.fieldIdsKey) outFieldIds[map.fieldIdsKey] = coerced;
    outFields[label] = display;
  }
  out.field_ids = outFieldIds;
  out.fields    = outFields;
  return out;
}

// ─── Section card component ───────────────────────────────────────────────────

interface VectorStoreOption {
  value: string;         // internal identifier
  label: string;         // display name (e.g. "Newsreel Knowledge Base")
  onSelect: () => void;  // fires the ingest
  state: SectionState;   // per-type section state
  disabled?: boolean;
  disabledReason?: string;
}

interface SectionProps {
  title: string;         // button label
  subtitle?: string;     // actual content title shown prominently under the header bar
  subtitleHref?: string; // optional URL — renders subtitle as a clickable link opening in new tab
  objectType?: string;   // "Library Item" | "Calendar Event" | "Meeting Transcript" | "Library Document"
  system: "Bubble" | "Newsreel";
  action: BubbleAction;
  fields: FieldEntry[];
  editState: Record<string, string>;
  onEdit: (label: string, value: string) => void;
  sectionState: SectionState;
  onPublish?: () => void;              // optional — when omitted no primary Bubble button is shown
  currentRecord?: BubbleRecord | null;
  isLoadingRecord?: boolean;
  agendaItems?: AgendaItemPreview[];
  schemaLabels: Record<string, string> | null;
  bubbleOptions: BubbleOptionsMap;
  vectorStoreOptions?: VectorStoreOption[];  // when set, renders "Add to Library Vector Store ▼"
  fallbackNotice?: string;             // shown as amber banner above the field table
}

function FieldTable({
  fields,
  editState,
  onEdit,
  schemaLabels,
  bubbleOptions,
}: {
  fields: FieldEntry[];
  editState: Record<string, string>;
  onEdit: (label: string, value: string) => void;
  schemaLabels: Record<string, string> | null;
  bubbleOptions: BubbleOptionsMap;
}) {
  return (
    <table className="w-full table-fixed border-collapse">
      <colgroup>
        <col style={{ width: "30%" }} />
        <col style={{ width: "22%" }} />
        <col style={{ width: "48%" }} />
      </colgroup>
      <thead>
        <tr className="border-b-2 border-gray-200 bg-gray-50/60">
          <th className="py-2 px-2.5 text-left text-[9px] font-semibold text-gray-500 uppercase tracking-wider border-r border-gray-200">Agent Field</th>
          <th className="py-2 px-2.5 text-left text-[9px] font-semibold text-gray-500 uppercase tracking-wider border-r border-gray-200">Bubble Field</th>
          <th className="py-2 px-2.5 text-left text-[9px] font-semibold text-gray-500 uppercase tracking-wider">Value</th>
        </tr>
      </thead>
      <tbody>
        {fields.map((f, i) => {
          const isChanged = !!f.changed;
          const rowClass = `${isChanged ? "bg-amber-50" : ""} border-b border-gray-100 last:border-0`;

          return (
            <tr key={i} className={rowClass}>
              <td className="py-2 px-2.5 text-[11px] text-gray-700 align-top break-words leading-snug border-r border-gray-100">
                {f.source && (() => {
                  const b = SOURCE_BADGE[f.source];
                  return (
                    <span
                      title={b.title}
                      className={`inline-flex items-center self-start text-[8.5px] font-bold rounded px-1 py-0.5 border leading-none mb-1 w-fit whitespace-nowrap ${b.className}`}
                    >
                      {b.label}
                    </span>
                  );
                })()}
                <div className="block">{resolveAgentFieldLabel(f.agentField, schemaLabels)}</div>
              </td>
              <td
                className={`py-2 px-2.5 text-[11px] font-medium align-top break-words leading-snug border-r border-gray-100 ${isChanged ? "text-amber-700" : "text-gray-800"}`}
              >
                {f.label}
              </td>
              <td className="py-2 px-2.5 align-top">
                {f.combobox ? (() => {
                  const opts = bubbleOptions[f.combobox.type] ?? [];
                  const loading = bubbleOptions[f.combobox.type] === undefined;
                  if (f.combobox.mode === "multi") {
                    const edited = multiFromEditValue(editState[f.label]);
                    const values = edited !== null ? edited : (f.topics ?? []);
                    return (
                      <SearchableCombobox
                        mode="multi"
                        options={opts}
                        loading={loading}
                        values={values}
                        onChange={names => onEdit(f.label, multiToEditValue(names))}
                        placeholder="Select…"
                      />
                    );
                  }
                  // single
                  const value = editState[f.label] ?? f.value ?? "";
                  return (
                    <SearchableCombobox
                      mode="single"
                      options={opts}
                      loading={loading}
                      value={value}
                      onChange={name => onEdit(f.label, name)}
                      placeholder="Select…"
                    />
                  );
                })() : f.topics !== undefined ? (
                  f.topics.length > 0 ? (
                    <div className="flex flex-wrap gap-1 py-0.5">
                      {f.topics.map(t => (
                        <span key={t} className="text-[10px] bg-violet-100 text-violet-700 rounded px-1.5 py-0.5 border border-violet-200 leading-tight">{t}</span>
                      ))}
                    </div>
                  ) : (
                    <span className="text-[12px] text-gray-400">—</span>
                  )
                ) : f.list !== undefined ? (
                  f.list.length > 0 ? (
                    <div className="space-y-0.5">
                      {f.list.map((item, j) => (
                        <p key={j} className="text-[11px] text-gray-700">
                          <span className="text-gray-400 mr-1.5">{j + 1}.</span>{item}
                        </p>
                      ))}
                    </div>
                  ) : (
                    <span className="text-[12px] text-gray-400">—</span>
                  )
                ) : f.readOnly ? (
                  <span className="text-[12px] text-gray-800 break-all">{f.value || "—"}</span>
                ) : (
                  <input
                    type="text"
                    value={editState[f.label] ?? f.value ?? ""}
                    onChange={e => onEdit(f.label, e.target.value)}
                    className="w-full text-[12px] text-gray-800 bg-transparent border-b border-gray-200 hover:border-gray-400 focus:border-indigo-400 focus:outline-none px-0 py-0.5 transition-colors"
                  />
                )}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function AddToVectorStoreButton({ options }: { options: VectorStoreOption[] }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onClick = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onClick);
    return () => document.removeEventListener("mousedown", onClick);
  }, [open]);

  const anyLoading = options.some(o => o.state.status === "loading");

  return (
    <div ref={rootRef} className="relative">
      <button
        onClick={() => !anyLoading && setOpen(v => !v)}
        disabled={anyLoading}
        className="text-[11px] font-medium text-white bg-purple-600 hover:bg-purple-700 disabled:opacity-50 rounded-md pl-3 pr-2.5 py-1.5 transition-colors whitespace-nowrap inline-flex items-center gap-1.5"
      >
        {anyLoading ? "Working…" : "Add to Library Vector Store"}
        <svg className={`w-3 h-3 transition-transform ${open ? "rotate-180" : ""}`} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
        </svg>
      </button>
      {open && (
        <div className="absolute right-0 bottom-full mb-1 w-64 bg-white border border-gray-200 rounded-md shadow-lg z-30 overflow-hidden">
          {options.map(opt => {
            const isDone      = opt.state.status === "done";
            const isLoading   = opt.state.status === "loading";
            const isError     = opt.state.status === "error";
            const isDuplicate = opt.state.status === "duplicate";
            // Duplicate = content lives in a different namespace already; leave
            // the row clickable so the user can retarget if they want. Done +
            // loading remain disabled to avoid double-firing.
            const isDisabled  = opt.disabled || isDone || isLoading;
            const duplicateTooltip = isDuplicate
              ? `Already indexed in ${opt.state.existing_namespace ?? "another namespace"}${opt.state.existing_title ? ` as "${opt.state.existing_title}"` : ""}. Backend left it there — click another destination to retarget.`
              : undefined;
            return (
              <button
                key={opt.value}
                type="button"
                disabled={isDisabled}
                title={duplicateTooltip ?? opt.disabledReason}
                onClick={() => { setOpen(false); opt.onSelect(); }}
                className={`w-full text-left px-3 py-2 flex items-center justify-between gap-2 border-b border-gray-100 last:border-0 ${isDisabled ? "opacity-60 cursor-not-allowed" : "hover:bg-gray-50"}`}
              >
                <span className="text-[12px] text-gray-800 flex-1">{opt.label}</span>
                {isDone      && <span className="text-[10px] text-green-600 font-semibold">✓ Added</span>}
                {isLoading   && <span className="text-[10px] text-gray-400 italic">Working…</span>}
                {isError     && <span className="text-[10px] text-red-500 font-medium" title={opt.state.error}>Failed</span>}
                {isDuplicate && (
                  <span className="text-[10px] text-amber-600 font-medium" title={duplicateTooltip}>
                    ⚠ Already in {opt.state.existing_namespace ? opt.state.existing_namespace.replace(/^ba:/, "") : "another KB"}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

function Section({
  title, subtitle, subtitleHref, objectType, system, action, fields, editState, onEdit,
  sectionState, onPublish, currentRecord, isLoadingRecord, agendaItems, schemaLabels, bubbleOptions,
  vectorStoreOptions, fallbackNotice,
}: SectionProps) {
  const isDone    = sectionState.status === "done";
  const isLoading = sectionState.status === "loading";

  const borderColor = action === "create" ? "border-green-200"
    : action === "update" ? "border-blue-200"
    : "border-purple-200";
  const headerBg = action === "create" ? "bg-green-50"
    : action === "update" ? "bg-blue-50"
    : "bg-purple-50";

  // Collapse the previous SYSTEM · OBJECT TYPE · [NEW] triple into a single
  // "{Action Noun} {Object Type}" title line (e.g., "New Library Item" /
  // "Update Event" / "Publish Transcript"). The action verb for the button
  // ("Create in Bubble" / "Update in Bubble") still lives on the footer.
  const actionNoun = system === "Newsreel"
    ? "Publish"
    : action === "update" ? "Update"
    : "New";
  const headerTitle = objectType ? `${actionNoun} ${objectType}` : actionNoun;

  const publishLabel = system === "Newsreel"
    ? "Publish to Newsreel"
    : action === "create" ? "Create in Bubble"
    : "Update in Bubble";

  const SectionHeader = ({ showSubtitle }: { showSubtitle?: boolean }) => (
    <div className={`${headerBg} px-4 pt-3 pb-2.5 rounded-t-lg`}>
      <div className="flex items-center justify-between gap-2">
        <span className="text-[13px] font-semibold text-gray-800 leading-snug min-w-0 truncate">
          {headerTitle}
        </span>
        <div className="flex items-center gap-2 shrink-0">
          {action === "update" && isLoadingRecord && (
            <span className="text-[10px] text-gray-400 italic">Loading…</span>
          )}
          {isDone ? (
            <span className="text-[11px] text-green-600 font-semibold">✓ Done</span>
          ) : sectionState.status === "error" ? (
            <span className="text-[11px] text-red-500 font-medium" title={sectionState.error}>✕ Failed</span>
          ) : null}
        </div>
      </div>
      {showSubtitle && subtitle && (
        subtitleHref && subtitleHref !== "N/A" && subtitleHref.startsWith("http") ? (
          <a
            href={subtitleHref}
            target="_blank"
            rel="noopener noreferrer"
            className="block text-[12px] text-indigo-600 hover:text-indigo-800 hover:underline mt-1 leading-snug line-clamp-2 break-words"
          >
            {subtitle}
            <span className="inline-block ml-1 align-text-top opacity-70">↗</span>
          </a>
        ) : (
          <p className="text-[12px] text-gray-700 mt-1 leading-snug line-clamp-2 break-words">{subtitle}</p>
        )
      )}
    </div>
  );

  // For UPDATE: if loading finished and record not found → minimal card.
  // When fallbackNotice is set, the parent has already downgraded to CREATE —
  // show the full card instead of the minimal missing-record screen.
  const recordNotFound = action === "update" && !isLoadingRecord && currentRecord != null && !currentRecord.found && !fallbackNotice;

  if (recordNotFound) {
    return (
      <div className={`rounded-lg border ${borderColor}`}>
        <SectionHeader showSubtitle />
        <div className="px-4 py-2.5 flex items-center justify-between gap-2">
          <p className="text-[12px] text-amber-700 font-medium">
            Record not found in Bubble — does not exist yet
          </p>
          <div className="flex items-center gap-2 shrink-0">
            {vectorStoreOptions && vectorStoreOptions.length > 0 && (
              <AddToVectorStoreButton options={vectorStoreOptions} />
            )}
            {!isDone && onPublish && (
              <button
                onClick={onPublish}
                disabled={isLoading}
                className="text-[11px] font-medium text-white bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 rounded-md px-3 py-1.5 transition-colors whitespace-nowrap"
              >
                {isLoading ? "Working…" : publishLabel}
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  // For UPDATE: merge current Bubble record into the field list
  const displayFields = action === "update"
    ? mergeWithCurrentRecord(fields, currentRecord ?? null, isLoadingRecord ?? false)
    : fields;

  return (
    <div className={`rounded-lg border ${borderColor} overflow-hidden`}>
      {/* Header */}
      <SectionHeader showSubtitle />

      {/* Fallback notice — shown when original UPDATE action was downgraded to CREATE */}
      {fallbackNotice && (
        <div className="px-4 py-2 bg-amber-50 border-b border-amber-200 flex items-start gap-1.5">
          <span className="text-amber-500 mt-0.5">⚠</span>
          <p className="text-[11px] text-amber-700 leading-snug">{fallbackNotice}</p>
        </div>
      )}

      {/* Fields */}
      {displayFields.length > 0 && (
        <div className="px-4 py-3">
          <FieldTable
            fields={displayFields}
            editState={editState}
            onEdit={onEdit}
            schemaLabels={schemaLabels}
            bubbleOptions={bubbleOptions}
          />
        </div>
      )}

      {/* Agenda items created or linked alongside this library item */}
      {agendaItems && agendaItems.length > 0 && (() => {
        const newItems      = agendaItems.filter(a => !a.status || a.status.toLowerCase() === "new");
        const existingItems = agendaItems.filter(a => a.status && a.status.toLowerCase() !== "new");
        return (
          <div className="px-4 pb-3 border-t border-gray-100 pt-3 space-y-3">
            {newItems.length > 0 && (
              <div>
                <p className="text-[10px] font-semibold text-gray-500 uppercase tracking-wider mb-2">
                  Also creates {newItems.length} Agenda Item{newItems.length !== 1 ? "s" : ""}
                </p>
                <div className="space-y-3">
                  {newItems.map((item, i) => (
                    <div key={i} className={i > 0 ? "pt-3 border-t border-gray-100" : ""}>
                      <p className="text-[12px] font-semibold text-gray-800 mb-1.5">
                        <span className="text-gray-400 mr-1.5">{i + 1}.</span>{stripStatusPrefix(item.title)}
                      </p>
                      <div className="flex gap-2 text-[11px] py-0.5">
                        <span className="text-gray-400 w-28 flex-shrink-0">Official Title</span>
                        <span className="text-gray-600">{item.official_title ? stripStatusPrefix(item.official_title) : "—"}</span>
                      </div>
                      <div className="flex gap-2 text-[11px] py-0.5">
                        <span className="text-gray-400 w-28 flex-shrink-0">Ref ID</span>
                        <span className="text-gray-600 font-mono">{item.reference_id || "—"}</span>
                      </div>
                      <div className="flex gap-2 text-[11px] py-1">
                        <span className="text-gray-400 w-28 flex-shrink-0">Chronicle Topics</span>
                        <div className="flex flex-wrap gap-1">
                          {item.chronicle_topics && item.chronicle_topics.length > 0 ? (
                            item.chronicle_topics.map(t => (
                              <span key={t} className="text-[10px] bg-violet-100 text-violet-700 rounded px-1.5 py-0.5 border border-violet-200 leading-tight">{t}</span>
                            ))
                          ) : <span className="text-gray-400">—</span>}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
            {existingItems.length > 0 && (
              <div>
                <p className="text-[10px] font-semibold text-gray-500 uppercase tracking-wider mb-1.5">
                  Also links {existingItems.length} existing Agenda Item{existingItems.length !== 1 ? "s" : ""}
                </p>
                <div className="space-y-0.5">
                  {existingItems.map((item, i) => (
                    <p key={i} className="text-[11px] text-gray-600">
                      <span className="text-gray-400 mr-1.5">{i + 1}.</span>{stripStatusPrefix(item.title)}
                    </p>
                  ))}
                </div>
              </div>
            )}
          </div>
        );
      })()}

      {/* Footer — primary Bubble publish button + optional vector store dropdown */}
      {((!isDone && onPublish) || (vectorStoreOptions && vectorStoreOptions.length > 0)) && (
        <div className="flex justify-end gap-2 px-4 py-2.5 border-t border-gray-100 bg-gray-50/50 rounded-b-lg">
          {vectorStoreOptions && vectorStoreOptions.length > 0 && (
            <AddToVectorStoreButton options={vectorStoreOptions} />
          )}
          {!isDone && onPublish && (
            <button
              onClick={onPublish}
              disabled={isLoading}
              className="text-[11px] font-medium text-white bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 disabled:cursor-not-allowed rounded-md px-3 py-1.5 transition-colors whitespace-nowrap"
            >
              {isLoading ? "Working…" : publishLabel}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

// ─── Main modal ───────────────────────────────────────────────────────────────

export function ContentGateModal({ row, siblingRows, librarySiblings, onClose, onFieldPatched }: ContentGateModalProps) {
  const bubbleAction  = row.bubble_action as Record<string, unknown> | null | undefined;
  const eventAction   = (bubbleAction?.event ?? null) as BubbleAction;
  const libAction     = (bubbleAction?.library_item ?? null) as BubbleAction;
  const eventPreview  = (bubbleAction?.event_preview ?? {}) as Record<string, unknown>;
  const libPreview    = (bubbleAction?.library_item_preview ?? {}) as Record<string, unknown>;
  const alertType     = String(bubbleAction?.notes ?? row.alert_type ?? "");

  const agentCallId   = String(row.agent_call_id ?? "");
  const storedAgendaItems = ((bubbleAction?.agenda_item_previews ?? []) as AgendaItemPreview[]);

  // Multi-doc Content Gate (Phase 1): secondary library-item cards for the
  // consolidated group's other siblings. The primary `row` is already rendered
  // as the fully-editable Library Item card below. These secondaries carry
  // documents that share the same event but aren't the elected primary — they
  // show as collapsed cards that the user can expand to inspect, then publish
  // individually. See AlertsTable.getLibrarySiblings() for the dedup rule.
  const primaryLibUrl = String(row.library_item_url ?? "").trim();
  const secondaryLibrarySiblings: AlertRow[] = (librarySiblings ?? [])
    .filter(r => String(r.library_item_url ?? "").trim() && String(r.library_item_url ?? "").trim() !== primaryLibUrl);

  // Live doc extraction rows for this alert's library item — fetched async on open.
  // When bubble_action.agenda_item_previews is empty (page_change_agent returned N/A from HTML),
  // doc extraction rows are used as the authoritative source of agenda items instead.
  const [docExtractionRows, setDocExtractionRows] = useState<Array<Record<string, unknown>>>([]);

  // Human-readable agent output field labels (from DynamoDB output_requested_values)
  const [schemaLabels, setSchemaLabels] = useState<Record<string, string> | null>(null);
  useEffect(() => {
    fetch("/api/schema", { cache: "no-store" })
      .then(r => r.json())
      .then((d: { labels?: Record<string, string> | null }) => setSchemaLabels(d.labels ?? null))
      .catch(() => {});
  }, []);

  // Live Bubble reference data for the searchable dropdowns
  const [bubbleOptions, setBubbleOptions] = useState<BubbleOptionsMap>({
    organization: undefined, chronicletopic: undefined,
    libraryitemtype: undefined, calendaritemtype: undefined,
  });
  useEffect(() => {
    const types: BubbleOptionsType[] = ["organization", "chronicletopic", "libraryitemtype", "calendaritemtype"];
    for (const t of types) {
      fetch(`/api/bubble/options?type=${t}`)
        .then(r => r.json())
        .then((d: { options?: BubbleOption[] }) => {
          setBubbleOptions(prev => ({ ...prev, [t]: d.options ?? [] }));
        })
        .catch(() => setBubbleOptions(prev => ({ ...prev, [t]: [] })));
    }
  }, []);

  // Synthesize AgendaItemPreview[] from doc extraction rows when stored previews are all empty/N/A.
  // This covers the common case where the page_change_agent couldn't read agenda items from HTML
  // but the document_agent extracted them from the PDF.
  // Synthesize agenda items from doc extraction rows.
  // Doc extraction (PDF-based) is always more accurate than page_change_agent HTML extraction,
  // which often captures the document title or file name rather than actual agenda items.
  const synthesizedAgendaItems = useMemo((): AgendaItemPreview[] => {
    if (!docExtractionRows.length) return [];
    const sorted = [...docExtractionRows].sort(
      (a, b) => Number(a.agenda_number ?? 999) - Number(b.agenda_number ?? 999),
    );
    const result: AgendaItemPreview[] = [];
    for (const dr of sorted) {
      // Doc extraction schema (as of 2026-10): rows with should_agenda_item_be_created="No"
      // are explicit skips from the agent — don't synthesize them.
      if (String(dr.should_agenda_item_be_created ?? "").trim().toLowerCase() === "no") continue;
      const bridgewayItems = (
        dr.agenda_item_bridgeway_title ??                          // new (post-schema-update)
        dr.agenda_item_bridgeway_title_chronicle_topic ??          // older schema (backward compat)
        dr.agenda_item_title_chronicle_topic                       // oldest schema (backward compat)
      ) as Array<Record<string, unknown>> | undefined;
      const officialArr     = (dr.agenda_item_title_official    as Array<Record<string, unknown>> | undefined) ?? [];
      const standardizedArr = (dr.agenda_item_standardized_id  as Array<Record<string, unknown>> | undefined) ?? [];
      const officialIdArr   = (dr.agenda_item_official_id       as Array<Record<string, unknown>> | undefined) ?? [];
      // Top-level `chronicle_topic` is schema-typed as a scalar but the agent sometimes
      // emits `;`/`|`-joined values — split so each piece resolves against Bubble independently.
      // Falls back to the per-item `chronicle_topics` array for backward compat.
      const topLevelTopics  = splitChronicleTopic(dr.chronicle_topic).filter(notNA);
      if (!Array.isArray(bridgewayItems)) continue;
      bridgewayItems.forEach((entry, i) => {
        const title = String(entry.agenda_item_title ?? "").trim();
        if (!title || NA_SET.has(title.toLowerCase())) return;
        const inlineTopics = Array.isArray(entry.chronicle_topics)
          ? (entry.chronicle_topics as unknown[]).map(String).filter(t => t && notNA(t))
          : [];
        const topics = topLevelTopics.length > 0 ? topLevelTopics : inlineTopics;
        const offTitle = String(officialArr[i]?.official_title ?? "").trim();
        const refId    = String(standardizedArr[i]?.standardized_id ?? "").trim();
        const offId    = String(officialIdArr[i]?.official_id ?? "").trim();
        result.push({
          title,
          // Default "N/A" / missing / blank status to "New" so the item participates
          // in the Create Agenda Items flow (and the Lib-create dependency guard fires).
          status: ((): string => {
            const raw = String(entry.status ?? "").trim();
            return (!raw || raw.toUpperCase() === "N/A") ? "New" : raw;
          })(),
          chronicle_topics: topics,
          ...(offTitle && notNA(offTitle) ? { official_title: offTitle } : {}),
          ...(refId    && notNA(refId)    ? { reference_id:  refId }     : {}),
          ...(offId    && notNA(offId)    ? { official_id:   offId }     : {}),
        });
      });
    }
    return result;
  }, [docExtractionRows]);

  // Prefer stored previews when present — they already reflect the classifier's enriched plan
  // AND any user deletions/edits persisted via `handleCreateAgendaItems` -> patch-row.
  // Synthesize from doc extraction only when stored previews are empty (page_change_agent
  // returned N/A from HTML and classifier produced no plan). Prevents user's trimmed list
  // from being resurrected to the full PDF-derived set on modal re-open.
  const agendaItems     = storedAgendaItems.length > 0 ? storedAgendaItems : synthesizedAgendaItems;
  const isAgendaSynthesized = storedAgendaItems.length === 0 && synthesizedAgendaItems.length > 0;

  // Use agendaItems.length directly — bubble_action.agenda_items may be false when the
  // page_change_agent returned N/A for all agenda items, but doc extraction synthesized real ones.
  const hasAgenda      = agendaItems.length > 0;
  const newAgendaItems = agendaItems.filter(a => !a.status || a.status.toLowerCase() === "new");
  const existingAgendaItems = agendaItems.filter(a => a.status && a.status.toLowerCase() !== "new");
  // These must be declared before the derived activeNewAgendaItems that use them
  const [deletedNewIndices, setDeletedNewIndices] = useState<Set<number>>(new Set());
  const [deletedExistingIndices, setDeletedExistingIndices] = useState<Set<number>>(new Set());
  const [libItemDeleted, setLibItemDeleted] = useState<boolean>(false);
  const [eventDeleted, setEventDeleted] = useState<boolean>(false);
  // Phase 1 multi-doc Content Gate: per-secondary-library-item publish status
  // and the Bubble IDs we've collected from them. Keyed by library_item_url.
  // `status`: idle | syncing | done | error. `error` carries the error text when
  // status === "error". `bubbleLibraryItemId` is stamped when Bubble returns OK.
  type SecondaryLibStatus = { status: "idle" | "syncing" | "done" | "error"; error?: string; bubbleLibraryItemId?: string };
  const [secondaryLibStatuses, setSecondaryLibStatuses] = useState<Record<string, SecondaryLibStatus>>({});
  const setSecondaryStatus = (url: string, next: SecondaryLibStatus) =>
    setSecondaryLibStatuses(prev => ({ ...prev, [url]: next }));
  // Per-item edit state: index → { Bubble field label → value }
  const [agendaItemEdits, setAgendaItemEdits] = useState<Record<number, Record<string, string>>>({});
  // Backwards compat: title shortcut (reads from the structured map)
  const agendaItemTitleEdits: Record<number, string> = useMemo(() => {
    const out: Record<number, string> = {};
    for (const [idx, m] of Object.entries(agendaItemEdits)) {
      if (m["Title"] !== undefined) out[Number(idx)] = m["Title"];
    }
    return out;
  }, [agendaItemEdits]);
  function updateAgendaItemField(idx: number, label: string, value: string) {
    setAgendaItemEdits(prev => ({ ...prev, [idx]: { ...(prev[idx] ?? {}), [label]: value } }));
  }
  // Apply per-field edits and deletions — these drive the UI and what gets patched to the API.
  // Only New items are editable; existing items are link-only, so this is called with an empty
  // edits map for them (keeps the pipeline uniform without allowing overrides).
  function applyAgendaEdits(item: AgendaItemPreview, i: number, edits: Record<string, string>): AgendaItemPreview {
    const out: AgendaItemPreview = { ...item };
    if (edits["BA title"]       !== undefined) out.title          = edits["BA title"];
    if (edits["NAIC Title"]     !== undefined) out.official_title = edits["NAIC Title"];
    if (edits["BA Ref #"]       !== undefined) out.reference_id   = edits["BA Ref #"];
    if (edits["Ref #"]          !== undefined) out.official_id    = edits["Ref #"];
    if (edits["Chronicle Topics"] !== undefined) {
      out.chronicle_topics = multiFromEditValue(edits["Chronicle Topics"]) ?? [];
    }
    return out;
  }
  const activeNewAgendaItems: AgendaItemPreview[] = newAgendaItems
    .map((item, i) => applyAgendaEdits(item, i, agendaItemEdits[i] ?? {}))
    .filter((_, i) => !deletedNewIndices.has(i));
  const activeExistingAgendaItems: AgendaItemPreview[] = existingAgendaItems
    .filter((_, i) => !deletedExistingIndices.has(i));
  const activeAgendaItems: AgendaItemPreview[] = [...activeNewAgendaItems, ...activeExistingAgendaItems];
  const hasNewAgenda  = hasAgenda && activeNewAgendaItems.length > 0;
  const hasAnyAgenda  = hasAgenda && activeAgendaItems.length > 0;

  // Enriched agenda items — chronicle_topics, official_title, reference_id overlaid
  // from live doc extraction rows. Used for rendering only; sync/patch still uses activeAgendaItems.
  // When items were synthesized from doc extraction, they're already enriched — skip double-enrichment.
  const enrichedNewAgendaItems = useMemo(
    () => isAgendaSynthesized ? newAgendaItems : enrichFromDocExtraction(newAgendaItems, docExtractionRows),
    [isAgendaSynthesized, newAgendaItems, docExtractionRows],
  );
  const enrichedExistingAgendaItems = useMemo(
    () => isAgendaSynthesized ? existingAgendaItems : enrichFromDocExtraction(existingAgendaItems, docExtractionRows),
    [isAgendaSynthesized, existingAgendaItems, docExtractionRows],
  );
  const displayedActiveNewAgenda: AgendaItemPreview[] = enrichedNewAgendaItems
    .map((item, i) => applyAgendaEdits(item, i, agendaItemEdits[i] ?? {}))
    .filter((_, i) => !deletedNewIndices.has(i));
  const displayedActiveExistingAgenda: AgendaItemPreview[] = enrichedExistingAgendaItems
    .filter((_, i) => !deletedExistingIndices.has(i));
  const displayedAgendaItems: AgendaItemPreview[] = [
    ...displayedActiveNewAgenda,
    ...displayedActiveExistingAgenda,
  ];

  const transcriptKey = String((row.transcript_s3_key ?? row.manual_transcript_s3_key) ?? "");
  const hasTranscript = !!transcriptKey && row.alert_type === "New Meeting Transcript Available";
  const libItemUrl    = String(row.library_item_url ?? "");
  // Also trigger doc extraction fetch when library_item_preview has a URL (covers Meeting rows
  // where the alert's library_item_url is N/A but a sibling PDF was extracted in the same call).
  const lpUrl         = String((libPreview as Record<string, unknown>).url ?? "");
  const docFetchUrl   = [libItemUrl, lpUrl].find(u => u && u !== "N/A" && u.startsWith("http")) ?? "";
  const hasDocument   = !!docFetchUrl;

  // Fields that the sync executor ALWAYS writes on UPDATE regardless of what the
  // classifier flagged as changed. Must be forced into the changed-label set so the
  // modal amber-highlights them and shows the preview-computed value (not Bubble's
  // current record value, which would be misleading since the sync is about to
  // overwrite it).
  //   Event UPDATE   → PATCH Topics - dt, attached agenda items, Agenda (lib link)
  //   Library UPDATE → PATCH Topics - dt only
  const EVENT_ALWAYS_UPDATED = ["Chronicle Topics", "Linked Agenda Items", "Agenda"];
  const LIB_ALWAYS_UPDATED   = ["Chronicle Topics"];

  const eventChangedLabels = useMemo(() => {
    if (eventAction !== "update") return new Set<string>();
    const set = changedLabelsFromPreview((eventPreview.fields ?? {}) as Record<string, unknown>);
    for (const label of EVENT_ALWAYS_UPDATED) set.add(label);
    return set;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [eventAction, eventPreview]);
  const libChangedLabels = useMemo(() => {
    if (libAction !== "update") return new Set<string>();
    const set = changedLabelsFromPreview((libPreview.fields ?? {}) as Record<string, unknown>);
    for (const label of LIB_ALWAYS_UPDATED) set.add(label);
    return set;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [libAction, libPreview]);

  // Pre-flight validation — loaded here (above effectiveEventPreview) so
  // effectiveEventTitle is available when computing the event section fields.
  const [validation, setValidation] = useState<ValidationResult | null | "loading">(null);

  // Overlay the event preview's title with the canonical event title returned
  // by the validator — the string the executor will actually write when the
  // event is CREATE'd. Falls through to the classifier's title when
  // validation hasn't arrived or didn't return one.
  const effectiveEventPreview = useMemo(() => {
    const raw = eventPreview;
    const t = (validation && validation !== "loading") ? validation.effectiveEventTitle : null;
    if (!t) return raw;
    return { ...raw, title: t };
  }, [eventPreview, validation]);

  const eventFields = useMemo(() => {
    // Supplement stale/empty preview datetimes from live row fields (try both with and without _et suffix)
    const ep = { ...effectiveEventPreview } as Record<string, unknown>;
    const r = row as Record<string, unknown>;
    if (!notNA(safeStr(ep.start_datetime))) ep.start_datetime = safeStr(r.event_start_date_time ?? r.event_start_date_time_et);
    if (!notNA(safeStr(ep.end_datetime)))   ep.end_datetime   = safeStr(r.event_end_date_time   ?? r.event_end_date_time_et);
    return buildEventFields(ep, libPreview, libAction, alertType, eventChangedLabels, displayedAgendaItems);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effectiveEventPreview, libPreview, libAction, alertType, eventChangedLabels, displayedAgendaItems]);
  // Date for the library item is derived from its Bubble type per project convention.
  // Meeting materials / RFC / Effective Date / Transcript → event start date.
  // Publication (reports) → doc extraction's publication date.
  const derivedDate = useMemo(
    () => libAction ? deriveLibraryItemDate(libPreview, row as unknown as Record<string, unknown>, docExtractionRows[0]) : "",
    [libAction, libPreview, row, docExtractionRows],
  );

  const [eventEdits, setEventEdits]               = useState<Record<string, string>>({});
  const [libEdits, setLibEdits]                   = useState<Record<string, string>>({});

  // When the server reports that the library item type routes through an
  // alias / fuzzy match, show the canonical Bubble name in the Type field
  // (what will actually land in Bubble) rather than the typo'd agent output.
  const libTypeWarning = useMemo(() => {
    if (validation === null || validation === "loading") return null;
    return validation.issues.find(i => i.field === "Library Item Type") ?? null;
  }, [validation]);

  const effectiveLibPreview = useMemo(() => {
    if (!libTypeWarning?.canonical) return libPreview;
    return { ...libPreview, type: libTypeWarning.canonical };
  }, [libPreview, libTypeWarning]);

  const libFields = useMemo(
    () => buildLibFields(effectiveLibPreview, displayedAgendaItems, libChangedLabels, derivedDate, docExtractionRows),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [effectiveLibPreview, displayedAgendaItems, libChangedLabels, derivedDate, docExtractionRows],
  );
  const hasBubbleSections = !!(eventAction || libAction || hasAgenda);
  useEffect(() => {
    if (!hasBubbleSections || !agentCallId) return;
    setValidation("loading");
    fetch(`/api/bubble/validate?agent_call_id=${encodeURIComponent(agentCallId)}`)
      .then(r => r.json() as Promise<ValidationResult>)
      .then(d => setValidation(d))
      .catch(() => setValidation(null));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentCallId]);

  // Live Bubble record state for UPDATE sections
  const [eventRecord, setEventRecord]               = useState<BubbleRecord | null>(null);
  const [libRecord, setLibRecord]                   = useState<BubbleRecord | null>(null);
  const [loadingEventRecord, setLoadingEventRecord] = useState(false);
  const [loadingLibRecord, setLoadingLibRecord]     = useState(false);

  useEffect(() => {
    if (eventAction !== "update" || !agentCallId) return;
    setLoadingEventRecord(true);
    fetch(`/api/bubble/record?agent_call_id=${encodeURIComponent(agentCallId)}&object_type=calendaritem`)
      .then(r => r.json() as Promise<BubbleRecord>)
      .then(d => setEventRecord(d))
      .catch(e => setEventRecord({ found: false, error: String(e) }))
      .finally(() => setLoadingEventRecord(false));
  }, [agentCallId, eventAction]);

  useEffect(() => {
    if (libAction !== "update" || !agentCallId) return;
    setLoadingLibRecord(true);
    fetch(`/api/bubble/record?agent_call_id=${encodeURIComponent(agentCallId)}&object_type=libraryitem`)
      .then(r => r.json() as Promise<BubbleRecord>)
      .then(d => setLibRecord(d))
      .catch(e => setLibRecord({ found: false, error: String(e) }))
      .finally(() => setLoadingLibRecord(false));
  }, [agentCallId, libAction]);

  const eventDone      = !!(row.bubble_event_id);
  const libDone        = !!(row.bubble_library_item_id);
  const agendaDone = !!(row.eidarix_agenda_item_ids as unknown[] | undefined)?.length;

  // UPDATE → CREATE fallback: when the classifier said "update" but no matching record
  // exists in Bubble, downgrade the action to "create" so the modal lets the user
  // publish instead of showing a dead-end "Record not found" screen.
  const libFallbackToCreate   = libAction   === "update" && !loadingLibRecord   && libRecord   != null && !libRecord.found;
  const eventFallbackToCreate = eventAction === "update" && !loadingEventRecord && eventRecord != null && !eventRecord.found;
  const effectiveLibAction    = libFallbackToCreate   ? "create" : libAction;
  const effectiveEventAction  = eventFallbackToCreate ? "create" : eventAction;

  const [sections, setSections] = useState<Record<string, SectionState>>({
    event:        { status: eventDone  ? "done" : "idle" },
    library_item: { status: libDone   ? "done" : "idle" },
    agenda_items: { status: agendaDone ? "done" : "idle" },
    // transcript / document status is now tracked per-namespace via `kbIngestState`
    // (see further down). The row-level `ingest_status: "approved"` flag seeds the
    // primary newsreel-generation:ART entry in that map.
  });

  useEffect(() => {
    if (!hasDocument || !agentCallId) return;
    fetch(`/api/document-extractions?agent_call_id=${encodeURIComponent(agentCallId)}`)
      .then(r => r.json())
      .then((d: { rows?: Array<Record<string, unknown>> }) => {
        const allRows = d.rows ?? [];
        // Filter doc-extraction rows to the one belonging to this alert's library item.
        // When a single agent_call_id spans multiple PDFs we need the URL discriminator;
        // when it covers just one PDF the discriminator is unnecessary.
        //
        // Matching strategy (fall through on each miss):
        //   1. Exact string match on library_item_url
        //   2. Normalized match (lowercase, strip trailing slash, strip URL fragment)
        //   3. If all doc rows share the same URL anyway, use all rows (one-PDF case
        //      where the stored URL differs cosmetically from the alert's URL)
        const normalize = (u: string): string =>
          u.toLowerCase().replace(/#.*$/, "").replace(/\/+$/, "").trim();
        let filtered: Array<Record<string, unknown>> = [];
        if (docFetchUrl) {
          filtered = allRows.filter(r => String(r.library_item_url ?? "") === docFetchUrl);
          if (!filtered.length) {
            const targetNorm = normalize(docFetchUrl);
            filtered = allRows.filter(r => normalize(String(r.library_item_url ?? "")) === targetNorm);
          }
          if (!filtered.length) {
            const uniqueUrls = new Set(allRows.map(r => normalize(String(r.library_item_url ?? ""))));
            if (uniqueUrls.size === 1 && allRows.length > 0) {
              console.info("[content-gate] doc extraction URL mismatch — falling back to all rows (single-PDF case)",
                           { alert_url: docFetchUrl, doc_url: Array.from(uniqueUrls)[0] });
              filtered = allRows;
            } else {
              console.warn("[content-gate] no doc extraction rows match library_item_url",
                           { alert_url: docFetchUrl, doc_urls: Array.from(uniqueUrls) });
            }
          }
        } else {
          filtered = allRows;
        }
        setDocExtractionRows(filtered);
        // Seed per-namespace kb state from the doc-extraction row(s). approve-document
        // stamps `namespace_ingests: {<ns>: {document_id, ingested_at, status}}` on
        // every non-duplicate success, so the dropdown's ✓ Added markers survive
        // close/reopen. Fall back to the legacy `ingest_status === "approved"` flag
        // for rows written before namespace_ingests existed.
        const seeded: Record<string, SectionState> = {};
        for (const dr of filtered) {
          const ni = dr.namespace_ingests;
          if (ni && typeof ni === "object" && !Array.isArray(ni)) {
            for (const ns of Object.keys(ni as Record<string, unknown>)) {
              seeded[ns] = { status: "done" };
            }
          }
          if (dr.ingest_status === "approved" && !seeded["newsreel-generation:ART"]) {
            seeded["newsreel-generation:ART"] = { status: "done" };
          }
        }
        if (Object.keys(seeded).length > 0) {
          setKbIngestState(prev => ({ ...seeded, ...prev }));
        }
      })
      .catch(() => {});
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentCallId, hasDocument]);

  const [validationPopup, setValidationPopup] = useState<ValidationPopup | null>(null);

  // ─── Content Gate draft: load → autosave (debounced 3s) → delete on full publish
  // Persists every editable piece (agenda deletions, agenda field edits, library-item
  // edits, event edits) to s3://.../content_gate_drafts/<call_id>/<slug>.json so user
  // work survives reload, logout, and navigation. Draft is wiped when every applicable
  // section is "done".
  const draftLibraryUrl = String(libPreview.url ?? "") || null;
  const [draftLoaded, setDraftLoaded] = useState(false);
  useEffect(() => {
    console.log("[content-gate-draft] mount — loading draft for", { agentCallId, draftLibraryUrl });
    if (!agentCallId) { setDraftLoaded(true); return; }
    const u = new URLSearchParams({ agent_call_id: agentCallId });
    if (draftLibraryUrl) u.set("library_item_url", draftLibraryUrl);
    fetch(`/api/content-gate/draft?${u.toString()}`, { cache: "no-store" })
      .then(r => {
        console.log("[content-gate-draft] GET /draft →", r.status);
        return r.json();
      })
      .then((d: { draft?: {
        lib_edits?: Record<string, string>;
        event_edits?: Record<string, string>;
        agenda_item_edits?: Record<string, Record<string, string>>;
        deleted_new_indices?: number[];
        deleted_existing_indices?: number[];
        lib_item_deleted?: boolean;
        event_deleted?: boolean;
      } | null }) => {
        const draft = d.draft;
        if (draft) {
          if (draft.lib_edits)   setLibEdits(draft.lib_edits);
          if (draft.event_edits) setEventEdits(draft.event_edits);
          if (draft.agenda_item_edits) {
            // Keys come back as strings from JSON; convert to numeric index.
            const edits: Record<number, Record<string, string>> = {};
            for (const [k, v] of Object.entries(draft.agenda_item_edits)) edits[Number(k)] = v;
            setAgendaItemEdits(edits);
          }
          if (draft.deleted_new_indices)      setDeletedNewIndices(new Set(draft.deleted_new_indices));
          if (draft.deleted_existing_indices) setDeletedExistingIndices(new Set(draft.deleted_existing_indices));
          if (typeof draft.lib_item_deleted === "boolean") setLibItemDeleted(draft.lib_item_deleted);
          if (typeof draft.event_deleted === "boolean") setEventDeleted(draft.event_deleted);
        }
      })
      .catch(() => {})
      .finally(() => setDraftLoaded(true));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentCallId, draftLibraryUrl]);

  // Debounced autosave. Only fires once the initial draft load resolves so we
  // don't persist the empty-state immediately on mount.
  //
  // Debounce = 1s (balances user rapid-typing coalescing with "don't lose work
  // if the user closes the modal fast"). Even with 1s there's a window where a
  // close-before-fire cancels the save — the unmount flush below covers that.
  const draftStateRef = useRef({
    libEdits, eventEdits, agendaItemEdits, deletedNewIndices, deletedExistingIndices, libItemDeleted, eventDeleted,
  });
  useEffect(() => {
    draftStateRef.current = { libEdits, eventEdits, agendaItemEdits, deletedNewIndices, deletedExistingIndices, libItemDeleted, eventDeleted };
  });
  useEffect(() => {
    if (!draftLoaded || !agentCallId) return;
    const hasAnyEdit =
      Object.keys(libEdits).length > 0 ||
      Object.keys(eventEdits).length > 0 ||
      Object.keys(agendaItemEdits).length > 0 ||
      deletedNewIndices.size > 0 ||
      deletedExistingIndices.size > 0 ||
      libItemDeleted || eventDeleted;
    console.log("[content-gate-draft] edit observed — will save in 1s", {
      libEdits, eventEdits, agendaItemEdits,
      deletedNewCount: deletedNewIndices.size,
      deletedExistingCount: deletedExistingIndices.size,
      libItemDeleted, eventDeleted,
      hasAnyEdit,
    });
    const body = {
      agent_call_id: agentCallId,
      library_item_url: draftLibraryUrl,
      draft: {
        lib_edits: libEdits,
        event_edits: eventEdits,
        agenda_item_edits: Object.fromEntries(
          Object.entries(agendaItemEdits).map(([k, v]) => [String(k), v]),
        ),
        deleted_new_indices: Array.from(deletedNewIndices),
        deleted_existing_indices: Array.from(deletedExistingIndices),
        lib_item_deleted: libItemDeleted,
        event_deleted: eventDeleted,
      },
    };
    const timer = setTimeout(() => {
      if (!hasAnyEdit) {
        fetch("/api/content-gate/draft", {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ agent_call_id: agentCallId, library_item_url: draftLibraryUrl }),
          keepalive: true,
        }).catch(() => {});
        return;
      }
      console.log("[content-gate-draft] POST /draft (debounced)", { agentCallId, draftLibraryUrl });
      fetch("/api/content-gate/draft", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        keepalive: true,
      })
        .then(r => console.log("[content-gate-draft] POST /draft →", r.status))
        .catch(e => console.error("[content-gate-draft] POST /draft failed", e));
    }, 1000);
    return () => clearTimeout(timer);
  }, [draftLoaded, agentCallId, draftLibraryUrl, libEdits, eventEdits, agendaItemEdits, deletedNewIndices, deletedExistingIndices, libItemDeleted, eventDeleted]);

  // Unmount flush. If the user closes the modal before the 1s debounce fires,
  // push whatever state is currently in the ref synchronously so nothing is
  // lost. `keepalive: true` lets the browser complete the request after unload.
  useEffect(() => {
    return () => {
      if (!agentCallId) return;
      const s = draftStateRef.current;
      const hasAnyEdit =
        Object.keys(s.libEdits).length > 0 ||
        Object.keys(s.eventEdits).length > 0 ||
        Object.keys(s.agendaItemEdits).length > 0 ||
        s.deletedNewIndices.size > 0 ||
        s.deletedExistingIndices.size > 0 ||
        s.libItemDeleted || s.eventDeleted;
      if (!hasAnyEdit) return;
      const body = {
        agent_call_id: agentCallId,
        library_item_url: draftLibraryUrl,
        draft: {
          lib_edits: s.libEdits,
          event_edits: s.eventEdits,
          agenda_item_edits: Object.fromEntries(
            Object.entries(s.agendaItemEdits).map(([k, v]) => [String(k), v]),
          ),
          deleted_new_indices: Array.from(s.deletedNewIndices),
          deleted_existing_indices: Array.from(s.deletedExistingIndices),
          lib_item_deleted: s.libItemDeleted,
          event_deleted: s.eventDeleted,
        },
      };
      console.log("[content-gate-draft] unmount flush → POST /draft");
      fetch("/api/content-gate/draft", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        keepalive: true,
      }).catch(() => {});
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentCallId, draftLibraryUrl]);

  async function maybeDeleteDraftOnFullCompletion(nextSections: Record<string, SectionState>) {
    // Call after any section flips to "done". If every applicable section is
    // now done, nuke the draft so the row loses its Editing badge.
    const applicable: string[] = [];
    if (hasAgenda)   applicable.push("agenda_items");
    if (libAction)   applicable.push("library_item");
    if (eventAction) applicable.push("event");
    if (applicable.length === 0) return;
    const allDone = applicable.every(k => nextSections[k]?.status === "done");
    if (!allDone) return;
    await fetch("/api/content-gate/draft", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agent_call_id: agentCallId, library_item_url: draftLibraryUrl }),
    }).catch(() => {});
  }

  function setSectionState(id: string, status: SectionStatus, error?: string) {
    setSections(prev => {
      const next = { ...prev, [id]: { status, error } };
      if (status === "done") {
        // fire-and-forget; no state dependencies downstream
        void maybeDeleteDraftOnFullCompletion(next);
      }
      return next;
    });
  }

  function dismissValidation() {
    if (!validationPopup) return;
    setSectionState(validationPopup.section, "idle");
    setValidationPopup(null);
  }

  async function patchBubbleAction(previewKey: string, updatedPreview: Record<string, unknown>) {
    const updated = { ...(bubbleAction ?? {}), [previewKey]: updatedPreview };
    await fetch("/api/alerts/patch-row", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agent_call_id: agentCallId, fields: { bubble_action: updated } }),
    });
    onFieldPatched({ bubble_action: updated });
  }

  // Call /api/bubble/sync synchronously — Lambda invocation blocks until done, no polling needed.
  async function callSync(action: string, skipValidation: boolean): Promise<Record<string, unknown>> {
    const resp = await fetch("/api/bubble/sync", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agent_call_id: agentCallId, action, ...(skipValidation && { skip_validation: true }) }),
    });
    const data = await resp.json() as Record<string, unknown>;
    if (!resp.ok) throw Object.assign(new Error(String(data.error ?? "Sync failed")), { isValidation: resp.status === 400 && !data.ok, data });
    if (!data.ok) throw new Error(String(data.error ?? "Sync failed"));
    return data;
  }

  // Phase 1 multi-doc Content Gate — publish a secondary library-item sibling
  // using its own agent-generated preview (no user edits for Phase 1).
  // Scopes the sync to the sibling's library_item_url so the executor picks
  // the right row even though every sibling shares the primary's agent_call_id.
  async function publishSecondaryLibItem(sib: AlertRow) {
    const url = String(sib.library_item_url ?? "").trim();
    if (!url) return;
    setSecondaryStatus(url, { status: "syncing" });
    try {
      const resp = await fetch("/api/bubble/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          agent_call_id: agentCallId,
          action: "library_item",
          library_item_url: url,
          // Skip the top-level org validation popup — each sibling publishes the
          // same event/orgs via the per-URL-scoped library item, so the popup would
          // repeat for every sibling. The primary publish already surfaces org issues.
          skip_validation: true,
        }),
      });
      const data = await resp.json() as Record<string, unknown>;
      if (!resp.ok || !data.ok) {
        const err = String(data.error ?? `Sync failed (HTTP ${resp.status})`);
        setSecondaryStatus(url, { status: "error", error: err });
        return;
      }
      const libId = data.bubble_library_item_id ? String(data.bubble_library_item_id) : undefined;
      if (!libId) {
        setSecondaryStatus(url, { status: "error", error: "No bubble_library_item_id returned from Eidarix" });
        return;
      }
      setSecondaryStatus(url, { status: "done", bubbleLibraryItemId: libId });
    } catch (err) {
      setSecondaryStatus(url, { status: "error", error: err instanceof Error ? err.message : String(err) });
    }
  }

  async function handlePublishEvent(skipValidation = false) {
    if (libAction && sections.library_item.status !== "done") {
      setSectionState("event", "error",
        effectiveLibAction === "create"
          ? "Create Library Item first — the event must link to it."
          : "Update Library Item first — the event must link to it."
      );
      return;
    }
    setSectionState("event", "loading");
    try {
      // UPDATE → CREATE fallback for event: patch bubble_action.event to "create".
      if (eventFallbackToCreate) {
        const updatedAction = { ...(bubbleAction ?? {}), event: "create" as const };
        await fetch("/api/alerts/patch-row", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ agent_call_id: agentCallId, fields: { bubble_action: updatedAction } }),
        });
        onFieldPatched({ bubble_action: updatedAction } as Partial<AlertRow>);
      }
      // Inject the modal-computed chronicle topics if the user never touched the combobox,
      // so the event sync picks them up from event_preview.field_ids regardless of whether
      // agenda_item_previews was patched. Matches the handlePublishLibItem safety net.
      const effectiveEventEdits = { ...eventEdits };
      if (effectiveEventEdits["Chronicle Topics"] === undefined) {
        const computedTopics = allLibraryItemTopics(eventPreview, displayedAgendaItems);
        if (computedTopics.length > 0) {
          effectiveEventEdits["Chronicle Topics"] = multiToEditValue(computedTopics);
        }
      }
      if (Object.keys(effectiveEventEdits).length > 0) {
        const updated = applyEditsToPreview(eventPreview, effectiveEventEdits, EVENT_EDIT_MAP);
        await patchBubbleAction("event_preview", updated);
      }
      let result: Record<string, unknown>;
      try {
        result = await callSync("event", skipValidation);
      } catch (err) {
        const e = err as Error & { isValidation?: boolean; data?: Record<string, unknown> };
        if (e.isValidation) {
          setSectionState("event", "idle");
          setValidationPopup({ section: "event", message: e.message, onConfirm: () => { setValidationPopup(null); void handlePublishEvent(true); } });
          return;
        }
        throw err;
      }
      if (!result.bubble_event_id) {
        throw new Error(String(result.error ?? "Event was not created/updated — no ID returned from Eidarix"));
      }
      setSectionState("event", "done");
      onFieldPatched({ bubble_sync_status: "syncing", bubble_event_id: result.bubble_event_id as string });
    } catch (err) {
      setSectionState("event", "error", err instanceof Error ? err.message : String(err));
    }
  }

  async function handleCreateAgendaItems(skipValidation = false) {
    setSectionState("agenda_items", "loading");
    try {
      // Patch stored bubble_action with the active item list.
      // Always patch when items were synthesized from doc extraction (previews were empty on the row).
      const needsPatch = isAgendaSynthesized
        || deletedNewIndices.size > 0
        || deletedExistingIndices.size > 0
        || Object.keys(agendaItemEdits).length > 0;
      if (needsPatch) {
        const patchedPreviews = [...activeNewAgendaItems, ...activeExistingAgendaItems];
        const updated = {
          ...(bubbleAction ?? {}),
          agenda_item_previews: patchedPreviews as unknown[],
          // agenda_items may be false when page_change_agent returned N/A — set true so the
          // sync executor (which checks plan.agenda_items) processes the synthesized previews.
          ...(isAgendaSynthesized ? { agenda_items: true } : {}),
        };
        await fetch("/api/alerts/patch-row", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ agent_call_id: agentCallId, fields: { bubble_action: updated } }),
        });
        onFieldPatched({ bubble_action: updated } as Partial<AlertRow>);
      }
      let result: Record<string, unknown>;
      try {
        result = await callSync("agenda_items", skipValidation);
      } catch (err) {
        const e = err as Error & { isValidation?: boolean };
        if (e.isValidation) {
          setSectionState("agenda_items", "idle");
          setValidationPopup({ section: "agenda_items", message: e.message, onConfirm: () => { setValidationPopup(null); void handleCreateAgendaItems(true); } });
          return;
        }
        throw err;
      }
      setSectionState("agenda_items", "done");
      const eidarixIds = (result.eidarix_agenda_item_ids as unknown[]) ?? [];
      onFieldPatched({ eidarix_agenda_item_ids: eidarixIds } as Partial<AlertRow>);
    } catch (err) {
      setSectionState("agenda_items", "error", err instanceof Error ? err.message : String(err));
    }
  }

  async function handlePublishLibItem(skipValidation = false) {
    if (hasNewAgenda && sections.agenda_items.status !== "done") {
      setSectionState("library_item", "error", "Create Agenda Items first — they must exist before the library item can link to them.");
      return;
    }
    setSectionState("library_item", "loading");
    try {
      // Inject the type-derived Date (meeting date / comment date / publication date) if the
      // user didn't type anything in the Date field. This ensures the correct date reaches
      // Bubble even when the agent-provided date was wrong for the given type.
      const effectiveEdits = { ...libEdits };
      if (effectiveEdits["Date"] === undefined && derivedDate) {
        effectiveEdits["Date"] = derivedDate;
      }
      // Inject the modal-computed chronicle topics (union of lib preview topics +
      // agenda-item topics from doc-extraction synthesis) if the user never touched
      // the combobox. Guarantees the lib item gets the topics the UI showed, even
      // when bubble_action.agenda_item_previews is still empty on the stored row.
      if (effectiveEdits["Chronicle Topics"] === undefined) {
        const computedTopics = allLibraryItemTopics(libPreview, displayedAgendaItems);
        if (computedTopics.length > 0) {
          effectiveEdits["Chronicle Topics"] = multiToEditValue(computedTopics);
        }
      }
      // UPDATE → CREATE fallback: patch bubble_action.library_item so the sync executor
      // runs the create path instead of searching for a non-existent record.
      if (libFallbackToCreate) {
        const updatedAction = { ...(bubbleAction ?? {}), library_item: "create" as const };
        await fetch("/api/alerts/patch-row", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ agent_call_id: agentCallId, fields: { bubble_action: updatedAction } }),
        });
        onFieldPatched({ bubble_action: updatedAction } as Partial<AlertRow>);
      }
      if (Object.keys(effectiveEdits).length > 0) {
        const updated = applyEditsToPreview(libPreview, effectiveEdits, LIB_EDIT_MAP);
        await patchBubbleAction("library_item_preview", updated);
      }
      let result: Record<string, unknown>;
      try {
        result = await callSync("library_item", skipValidation);
      } catch (err) {
        const e = err as Error & { isValidation?: boolean };
        if (e.isValidation) {
          setSectionState("library_item", "idle");
          setValidationPopup({ section: "library_item", message: e.message, onConfirm: () => { setValidationPopup(null); void handlePublishLibItem(true); } });
          return;
        }
        throw err;
      }
      if (!result.bubble_library_item_id) {
        throw new Error(String(result.error ?? "Library item was not created/updated — no ID returned from Eidarix"));
      }
      setSectionState("library_item", "done");
      onFieldPatched({ bubble_sync_status: "syncing", bubble_library_item_id: result.bubble_library_item_id as string });
    } catch (err) {
      setSectionState("library_item", "error", err instanceof Error ? err.message : String(err));
    }
  }

  // KB ingest state keyed by namespace — one ingest can go to multiple destinations
  // independently (e.g., same document into "newsreel-generation:ART" and
  // "naic-proceedings"), each with its own done/working/failed indicator. Seed on
  // mount from (1) the row's `ingest_status` flag (legacy primary-newsreel marker)
  // and (2) the row's `namespace_ingests` dict (per-destination history stamped by
  // approve-document/approve-transcript on every non-duplicate success). That's
  // what lets "✓ Added" persist on, say, "NAIC Guidelines" across modal close /
  // reopen — before this landed, only the Newsreel marker survived.
  const seedKbState = React.useCallback((): Record<string, SectionState> => {
    const seeded: Record<string, SectionState> = {};
    const ni = (row as Record<string, unknown>).namespace_ingests;
    if (ni && typeof ni === "object" && !Array.isArray(ni)) {
      for (const ns of Object.keys(ni as Record<string, unknown>)) {
        seeded[ns] = { status: "done" };
      }
    }
    if (row.ingest_status === "approved" && !seeded["newsreel-generation:ART"]) {
      seeded["newsreel-generation:ART"] = { status: "done" };
    }
    return seeded;
  }, [row]);
  const [kbIngestState, setKbIngestState] = useState<Record<string, SectionState>>(seedKbState);
  function setKbState(namespace: string, next: Partial<SectionState> & { status: SectionStatus }) {
    setKbIngestState(prev => ({ ...prev, [namespace]: next }));
  }

  // Shared handler: read the ingest response's status (processing/ready/duplicate)
  // and push the right SectionState shape. `duplicate` means the content already
  // lives in another namespace and the backend left it there — surface the other
  // namespace in the UI instead of claiming success.
  function applyIngestResult(namespace: string, data: Record<string, unknown>) {
    const status = String(data.status ?? "");
    if (status === "duplicate") {
      setKbState(namespace, {
        status: "duplicate",
        existing_namespace: String(data.existing_namespace ?? ""),
        existing_title: data.existing_title ? String(data.existing_title) : undefined,
        detail: data.detail ? String(data.detail) : undefined,
      });
      return { isNewIndex: false };
    }
    // "ready" (same ns dedup) and "processing" (new upload) both count as success
    // for the target namespace — the content is in that namespace at the end.
    setKbState(namespace, { status: "done" });
    return { isNewIndex: true };
  }

  async function handlePublishTranscript(namespace: string = "newsreel-generation:ART") {
    setKbState(namespace, { status: "loading" });
    try {
      const resp = await fetch("/api/ingest/approve-transcript", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ agent_call_id: agentCallId, namespace }),
      });
      const data = await resp.json() as Record<string, unknown>;
      if (!resp.ok) throw new Error(String(data.error ?? "Ingest failed"));
      const { isNewIndex } = applyIngestResult(namespace, data);
      // Row-level `ingest_status: "approved"` tracks only the primary Newsreel
      // destination AND only when the content actually lands there (not when
      // the backend returns duplicate from another namespace).
      if (namespace === "newsreel-generation:ART" && isNewIndex) {
        onFieldPatched({ ingest_status: "approved" });
      }
    } catch (err) {
      setKbState(namespace, { status: "error", error: err instanceof Error ? err.message : String(err) });
    }
  }

  async function handlePublishDocument(namespace: string = "newsreel-generation:ART") {
    setKbState(namespace, { status: "loading" });
    try {
      const resp = await fetch("/api/ingest/approve-document", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ agent_call_id: agentCallId, library_item_url: libItemUrl, namespace }),
      });
      const data = await resp.json() as Record<string, unknown>;
      if (!resp.ok) throw new Error(String(data.error ?? "Ingest failed"));
      applyIngestResult(namespace, data);
    } catch (err) {
      setKbState(namespace, { status: "error", error: err instanceof Error ? err.message : String(err) });
    }
  }

  const libItemTitle = (() => {
    const raw = row.library_item_preliminary_title;
    if (!raw) return "";
    if (typeof raw === "object" && raw !== null) return String((raw as Record<string, unknown>).title ?? "");
    return String(raw);
  })();

  // All allowed KB destinations per docs/integration/newsreel-ingest-api.md.
  // When a row has both a transcript AND a document URL, the transcript is the
  // authoritative payload (it's the richer text). Each destination has independent
  // per-namespace state so a user can send the same content to several KBs.
  // Live pgvector namespace values — confirmed by backend 2026-11-30.
  // These are the actual collection names the ingest endpoint accepts and the
  // art-newsreel-generation chat queries. The earlier `naic-guidelines`
  // / `art-chronicles` naming was a stale spec doc; the real collections keep
  // the Bubble `ba:*` prefix because they're the Bubble-synced reference
  // collections shared across our chats (incl. web-tracking-agent).
  const VECTOR_STORE_DESTINATIONS: Array<{ value: string; label: string; disabledReason?: string }> = [
    { value: "newsreel-generation:ART",   label: "Newsreel Generation" },
    { value: "naic-proceedings",          label: "NAIC Proceedings" },
    { value: "ba:NAIC Guidelines",        label: "NAIC Guidelines" },
    { value: "ba:International Guidelines", label: "International Guidelines" },
    { value: "ba:Rating Agencies",        label: "Rating Agencies" },
    { value: "ba:chronicles",             label: "ART Chronicles" },
    { value: "ba:newsreels",              label: "ART Newsreels" },
  ];

  const libraryVectorStoreOptions = useMemo((): VectorStoreOption[] => {
    if (!hasTranscript && !hasDocument) return [];
    const dispatch = hasTranscript ? handlePublishTranscript : handlePublishDocument;
    return VECTOR_STORE_DESTINATIONS.map(dest => ({
      value: dest.value,
      label: dest.label,
      onSelect: () => void dispatch(dest.value),
      state: kbIngestState[dest.value] ?? { status: "idle" as SectionStatus },
      disabledReason: dest.disabledReason,
    }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasTranscript, hasDocument, kbIngestState]);

  const documentFields: FieldEntry[] = [
    { label: "Destination", agentField: "—", source: "derived", value: "Newsreel Knowledge Base", readOnly: true },
  ];
  if (libItemTitle && libItemTitle !== "N/A") {
    const vsDocTitle = docExtractionRows.find(d => {
      const t = safeStr((d as Record<string, unknown>).library_item_title)
              || safeStr((d as Record<string, unknown>).document_title);
      return t && notNA(t);
    });
    const vsTitleSource: FieldSource = vsDocTitle ? "doc_extraction" : "web_tracking";
    const vsTitleField = vsDocTitle ? "library_item_title" : "library_item_preliminary_title.title";
    documentFields.push({ label: "Title", agentField: vsTitleField, source: vsTitleSource, value: libItemTitle, readOnly: true });
  }
  if (libItemUrl) documentFields.push({ label: "URL", agentField: "library_item_url", source: "web_tracking", value: libItemUrl, readOnly: true });

  const transcriptFields: FieldEntry[] = [
    { label: "Destination", agentField: "—", source: "derived", value: "Newsreel Knowledge Base", readOnly: true },
  ];
  if (transcriptKey) transcriptFields.push({ label: "File", agentField: "transcript_s3_key", source: "transcript", value: transcriptKey.split("/").pop() ?? transcriptKey, readOnly: true });

  const hasAnySection = !!(eventAction || libAction || hasAgenda || hasTranscript || hasDocument);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      onClick={e => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div className="relative bg-white rounded-xl shadow-2xl w-full max-w-2xl max-h-[90vh] flex flex-col">
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-gray-200 shrink-0">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-gray-900">Content Gate</h2>
            {!!row.alert_title && (
              <p className="text-[11px] text-gray-500 mt-0.5 truncate">{String(row.alert_title)}</p>
            )}
          </div>
          <button onClick={onClose} className="ml-4 shrink-0 text-gray-400 hover:text-gray-600 transition-colors" aria-label="Close">
            <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        {/* Sections */}
        <div className="overflow-y-auto flex-1 px-5 py-4 space-y-3">
          {!hasAnySection && (
            <p className="text-sm text-gray-400 text-center py-10">No publishable actions for this row.</p>
          )}

          {/* Pre-flight validation banner */}
          {hasBubbleSections && validation === "loading" && (
            <div className="text-[11px] text-gray-400 italic px-1">Checking field resolution…</div>
          )}
          {hasBubbleSections && validation !== "loading" && validation !== null && (
            <ValidationBanner result={validation} />
          )}


          {(hasAnyAgenda || (hasAgenda && (deletedNewIndices.size + deletedExistingIndices.size > 0))) && (() => {
            const isDone = sections.agenda_items.status === "done";
            const newCount      = activeNewAgendaItems.length;
            const existingCount = activeExistingAgendaItems.length;
            const totalCount    = newCount + existingCount;
            // Build a case-insensitive Set of exact Bubble topic names so each mini-card
            // can flag its own unresolved topics inline (instead of a single aggregated
            // warning on the parent card). Only once the list has actually loaded —
            // otherwise every topic looks "unresolved" until the fetch finishes.
            const topicList = bubbleOptions.chronicletopic;
            const topicsLoaded = Array.isArray(topicList);
            // Normalize both sides so NBSP / collapsed-whitespace variants match
            // (e.g. Bubble Title "ALM Derivatives & Derivative Investments"
            // vs agent output "ALM Derivatives & Derivative Investments").
            // (bubbleTopicNameSet removed — all lookups now go through
            // `lookupTopicWithArticle(canonicalByKey, name)` so we don't need
            // the separate Set.)
            // normalized-key → canonical Bubble Title (preserving the real NBSPs
            // etc.) so we can upgrade an agent-emitted topic to its exact
            // Bubble spelling. Without this the SearchableCombobox fails to
            // pre-check the row even when the topic actually matches.
            const canonicalByKey = new Map(
              (topicList ?? []).map(o => [normalizeTopicKey(o.name), o.name])
            );
            // Agent-emitted topics that have no fuzzy/canonical match against the
            // live Bubble chronicletopic list are dropped silently. Rationale:
            // the user asked (2026-12-07) to leave the field blank when there's
            // no semantic match rather than pre-populating the input with a
            // non-existent topic the user would have to manually delete. Only
            // the matched, canonicalised names survive — so the SearchableCombobox
            // pre-selects nothing when the agent's topic string is unknown, and
            // the user can pick a real Bubble topic from the dropdown.
            //
            // While the list is still loading we pass topics through unchanged
            // so the UI doesn't flash an empty state mid-load.
            const canonicalizeTopics = (topics: string[] | undefined): string[] => {
              if (!topicsLoaded) return topics ?? [];
              if (!topics) return [];
              const out: string[] = [];
              const seen = new Set<string>();
              for (const t of topics) {
                const canonical = lookupTopicWithArticle(canonicalByKey, t);
                if (canonical === undefined) continue;   // no semantic match → drop
                if (seen.has(canonical)) continue;
                seen.add(canonical);
                out.push(canonical);
              }
              return out;
            };
            // Neutral card title — each mini-card carries its own NEW/EXISTING badge.
            const headerLabel = `${totalCount} Agenda Item${totalCount !== 1 ? "s" : ""}`;
            const buttonLabel =
              sections.agenda_items.status === "loading" ? "Working…" :
              newCount > 0 && existingCount > 0 ? `Create ${newCount}, link ${existingCount}` :
              newCount > 0                       ? `Create ${newCount} Agenda Item${newCount !== 1 ? "s" : ""}` :
                                                   `Link ${existingCount} existing`;
            return (
            <div className="rounded-lg border border-green-200">
              <div className="flex items-center justify-between px-4 py-2.5 bg-green-50 rounded-t-lg">
                <div className="flex items-center gap-2">
                  <span className="text-[10px] font-bold uppercase tracking-wider text-indigo-600">Bubble</span>
                  <span className="text-[11px] text-gray-400">›</span>
                  <span className="text-[12px] font-semibold text-gray-700">{headerLabel}</span>
                </div>
                {sections.agenda_items.status === "done" ? (
                  <span className="text-[11px] text-green-600 font-semibold">✓ Done</span>
                ) : sections.agenda_items.status === "error" ? (
                  <span className="text-[11px] text-red-500 font-medium">✕ Failed</span>
                ) : null}
              </div>

              {/* Item list — new items (editable) first, then existing items (read-only, deletable) */}
              <div className="px-4 py-3 space-y-3">
                {/* ── Deleted agenda items tray — restore UI, pinned at top so it's never hidden below the fold */}
                {!isDone && (deletedNewIndices.size + deletedExistingIndices.size > 0) && (() => {
                  const deletedNew = Array.from(deletedNewIndices)
                    .map(i => ({ kind: "new" as const, i, item: newAgendaItems[i] }))
                    .filter(e => e.item);
                  const deletedExisting = Array.from(deletedExistingIndices)
                    .map(i => ({ kind: "existing" as const, i, item: existingAgendaItems[i] }))
                    .filter(e => e.item);
                  const deleted = [...deletedNew, ...deletedExisting];
                  const n = deleted.length;
                  const restoreNew = (i: number) =>
                    setDeletedNewIndices(prev => { const s = new Set(Array.from(prev)); s.delete(i); return s; });
                  const restoreExisting = (i: number) =>
                    setDeletedExistingIndices(prev => { const s = new Set(Array.from(prev)); s.delete(i); return s; });
                  return (
                    <details className="rounded-md border border-amber-200 bg-amber-50">
                      <summary className="cursor-pointer select-none px-3 py-2 text-[12px] font-medium text-amber-900 hover:bg-amber-100 rounded-md flex items-center gap-1.5">
                        <svg className="w-3.5 h-3.5 flex-shrink-0 text-amber-600" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="2">
                          <path strokeLinecap="round" strokeLinejoin="round" d="M9 14l-4-4 4-4M5 10h11a4 4 0 014 4v2" />
                        </svg>
                        Deleted {n === 1 ? "1 agenda item" : `${n} agenda items`}
                        <span className="text-amber-700 font-normal text-[11px]">(click to expand and restore)</span>
                      </summary>
                      <ul className="px-3 pb-2 space-y-1 border-t border-amber-200">
                        {deleted.map(entry => {
                          const title = stripStatusPrefix(entry.item.title) || "(untitled)";
                          const badge = entry.kind === "new"
                            ? <span className="text-[9px] font-medium bg-green-100 text-green-700 rounded px-1.5 py-0.5 uppercase tracking-wider">New</span>
                            : <span className="text-[9px] font-medium bg-blue-100 text-blue-700 rounded px-1.5 py-0.5 uppercase tracking-wider">{(entry.item.status || "Existing").toLowerCase() === "updated" ? "Updated" : "Existing"}</span>;
                          return (
                            <li key={`del-${entry.kind}-${entry.i}`} className="flex items-center gap-2 text-[11px] text-gray-700 py-1">
                              <span className="flex-1 truncate flex items-center gap-1.5" title={title}>
                                {badge}
                                <span>{title}</span>
                              </span>
                              <button
                                onClick={() => entry.kind === "new" ? restoreNew(entry.i) : restoreExisting(entry.i)}
                                className="text-[11px] font-medium text-indigo-600 hover:text-indigo-800 whitespace-nowrap px-2 py-0.5 rounded hover:bg-indigo-50"
                                title="Restore this agenda item"
                              >
                                ↩ Restore
                              </button>
                            </li>
                          );
                        })}
                      </ul>
                    </details>
                  );
                })()}

                {/* NEW items — editable fields + delete */}
                {newAgendaItems.map((item, i) => {
                  if (deletedNewIndices.has(i)) return null;
                  const positionIdx = (() => {
                    const newBefore = newAgendaItems.slice(0, i + 1).filter((_, j) => !deletedNewIndices.has(j)).length;
                    return newBefore;
                  })();
                  const itemEdits = agendaItemEdits[i] ?? {};
                  const enriched = enrichedNewAgendaItems[i] ?? item;
                  const baTitle    = stripStatusPrefix(item.title);
                  const naicTitle  = enriched.official_title ? stripStatusPrefix(enriched.official_title) : "";
                  const baRef      = enriched.reference_id ? stripStatusPrefix(enriched.reference_id) : "";
                  const officialId = enriched.official_id ?? "";
                  const editedTopics = multiFromEditValue(itemEdits["Chronicle Topics"]);
                  // Upgrade to canonical Bubble spelling (handles NBSP) so the
                  // combobox pre-selects correctly and the warning doesn't fire.
                  const topics = canonicalizeTopics(editedTopics ?? (enriched.chronicle_topics ?? []));

                  const itemFields: FieldEntry[] = [
                    { label: "BA title",   agentField: "agenda_item_bridgeway_title[].agenda_item_title", source: "doc_extraction", value: baTitle,    readOnly: isDone },
                    { label: "NAIC Title", agentField: "agenda_item_title_official[].official_title",     source: "doc_extraction", value: naicTitle,  readOnly: isDone },
                    { label: "BA Ref #",   agentField: "agenda_item_standardized_id[].standardized_id",   source: "doc_extraction", value: baRef,      readOnly: isDone },
                    { label: "Ref #",      agentField: "agenda_item_official_id[].official_id",           source: "doc_extraction", value: officialId, readOnly: isDone },
                    {
                      label: "Topics - dt",
                      agentField: "chronicle_topic",
                      source: "doc_extraction",
                      topics,
                      ...(isDone ? { readOnly: true as const } : { combobox: { type: "chronicletopic" as const, mode: "multi" as const } }),
                    },
                  ];

                  return (
                    <div key={`new-${i}`} className="rounded-md border border-gray-200">
                      <div className="flex items-center justify-between px-3 py-1.5 bg-gray-50 border-b border-gray-200 rounded-t-md">
                        <span className="text-[11px] font-semibold text-gray-600">
                          Agenda Item {positionIdx}
                          <span className="ml-1.5 text-[9px] font-medium bg-green-100 text-green-700 rounded px-1.5 py-0.5 uppercase tracking-wider">New</span>
                        </span>
                        {!isDone && (
                          <button
                            onClick={() => setDeletedNewIndices(prev => { const s = new Set(Array.from(prev)); s.add(i); return s; })}
                            className="text-gray-300 hover:text-red-500 transition-colors text-[16px] leading-none"
                            title="Remove this agenda item"
                          >×</button>
                        )}
                      </div>
                      <div className="px-3 py-2">
                        <FieldTable
                          fields={itemFields}
                          editState={itemEdits}
                          onEdit={(label, value) => updateAgendaItemField(i, label, value)}
                          schemaLabels={schemaLabels}
                          bubbleOptions={bubbleOptions}
                        />
                      </div>
                    </div>
                  );
                })}

                {/* EXISTING items — read-only fields (editing wouldn't affect the Bubble record),
                    but × delete still works to exclude from the link set */}
                {existingAgendaItems.map((item, i) => {
                  if (deletedExistingIndices.has(i)) return null;
                  const activeNewCount    = newAgendaItems.filter((_, j) => !deletedNewIndices.has(j)).length;
                  const existingPos       = existingAgendaItems.slice(0, i + 1).filter((_, j) => !deletedExistingIndices.has(j)).length;
                  const positionIdx       = activeNewCount + existingPos;
                  const enriched = enrichedExistingAgendaItems[i] ?? item;
                  const baTitle    = stripStatusPrefix(item.title);
                  const naicTitle  = enriched.official_title ? stripStatusPrefix(enriched.official_title) : "";
                  const baRef      = enriched.reference_id ? stripStatusPrefix(enriched.reference_id) : "";
                  const officialId = enriched.official_id ?? "";
                  const topics     = canonicalizeTopics(enriched.chronicle_topics ?? []);

                  const itemFields: FieldEntry[] = [
                    { label: "BA title",   agentField: "agenda_item_bridgeway_title[].agenda_item_title", source: "doc_extraction", value: baTitle,    readOnly: true },
                    { label: "NAIC Title", agentField: "agenda_item_title_official[].official_title",     source: "doc_extraction", value: naicTitle,  readOnly: true },
                    { label: "BA Ref #",   agentField: "agenda_item_standardized_id[].standardized_id",   source: "doc_extraction", value: baRef,      readOnly: true },
                    { label: "Ref #",      agentField: "agenda_item_official_id[].official_id",           source: "doc_extraction", value: officialId, readOnly: true },
                    {
                      label: "Topics - dt",
                      agentField: "chronicle_topic",
                      source: "doc_extraction",
                      topics,
                      readOnly: true,
                    },
                  ];
                  const statusLabel = (item.status || "Existing").toLowerCase() === "updated" ? "Updated" : "Existing";

                  return (
                    <div key={`existing-${i}`} className="rounded-md border border-gray-200">
                      <div className="flex items-center justify-between px-3 py-1.5 bg-gray-50 border-b border-gray-200 rounded-t-md">
                        <span className="text-[11px] font-semibold text-gray-600">
                          Agenda Item {positionIdx}
                          <span className="ml-1.5 text-[9px] font-medium bg-blue-100 text-blue-700 rounded px-1.5 py-0.5 uppercase tracking-wider">{statusLabel}</span>
                          <span className="ml-1 text-[9px] font-medium text-gray-400 italic">(link only)</span>
                        </span>
                        {!isDone && (
                          <button
                            onClick={() => setDeletedExistingIndices(prev => { const s = new Set(Array.from(prev)); s.add(i); return s; })}
                            className="text-gray-300 hover:text-red-500 transition-colors text-[16px] leading-none"
                            title="Don't link this existing agenda item"
                          >×</button>
                        )}
                      </div>
                      <div className="px-3 py-2">
                        <FieldTable
                          fields={itemFields}
                          editState={{}}
                          onEdit={() => {}}
                          schemaLabels={schemaLabels}
                          bubbleOptions={bubbleOptions}
                        />
                      </div>
                    </div>
                  );
                })}

              </div>
              {/* Error */}
              {sections.agenda_items.status === "error" && sections.agenda_items.error && (
                <div className="text-[11px] text-red-700 bg-red-50 border-t border-red-200 px-4 py-2 leading-relaxed">
                  {sections.agenda_items.error}
                </div>
              )}
              {/* Button */}
              {sections.agenda_items.status !== "done" && (
                <div className="flex justify-end px-4 pb-3">
                  <button
                    onClick={() => handleCreateAgendaItems()}
                    disabled={sections.agenda_items.status === "loading"}
                    className="text-[11px] font-medium text-white bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 rounded-md px-3 py-1.5 transition-colors"
                  >
                    {buttonLabel}
                  </button>
                </div>
              )}
            </div>
            );
          })()}

          {/* Phase 1 multi-doc Content Gate — secondary library-item siblings.
              Rendered as collapsed cards above the primary library-item card.
              Each has its own "Create in Bubble" button scoped to its own
              library_item_url, using the agent-generated preview as-is
              (no inline editing in Phase 1). */}
          {secondaryLibrarySiblings.length > 0 && (
            <div className="space-y-1.5">
              <div className="text-[10px] font-semibold text-gray-500 uppercase tracking-wider px-1">
                Additional Library Items ({secondaryLibrarySiblings.length})
              </div>
              {secondaryLibrarySiblings.map((sib) => {
                const sibUrl = String(sib.library_item_url ?? "").trim();
                const sibBa = sib.bubble_action as Record<string, unknown> | null | undefined;
                const sibLp = (sibBa?.library_item_preview ?? {}) as Record<string, unknown>;
                const sibTitle = String(sibLp.title ?? sib.library_item_title ?? "(untitled)");
                const sibType = String(sibLp.type ?? "");
                const sibFileName = String(sibLp.filename ?? sib.library_item_file_name ?? "");
                const sibAction = String(sibBa?.library_item ?? "create");
                const stat = secondaryLibStatuses[sibUrl] ?? { status: "idle" as const };
                const alreadySynced = !!sib.bubble_library_item_id || stat.status === "done";
                const sibAlertType = String(sib.alert_type ?? "");
                return (
                  <details key={sibUrl} className="group rounded-md border border-blue-100 bg-white">
                    <summary className="flex items-center gap-2 px-3 py-2 cursor-pointer select-none hover:bg-blue-50 rounded-md text-[11px]">
                      <span className="text-gray-400 group-open:rotate-90 transition-transform text-[10px]">▶</span>
                      <span className="text-[9px] font-medium bg-purple-100 text-purple-700 rounded px-1.5 py-0.5 uppercase tracking-wider">Library Item</span>
                      <span className="text-[9px] font-medium bg-gray-100 text-gray-600 rounded px-1.5 py-0.5 uppercase">{sibAction}</span>
                      {sibAlertType && (
                        <span className="text-[9px] text-gray-500 italic truncate">{sibAlertType}</span>
                      )}
                      <span className="flex-1 truncate text-gray-800 font-medium" title={sibTitle}>{sibTitle}</span>
                      {alreadySynced && (
                        <span className="text-[10px] font-medium text-green-600 whitespace-nowrap">✓ Published</span>
                      )}
                      {stat.status === "syncing" && (
                        <span className="text-[10px] font-medium text-blue-600 whitespace-nowrap">⟳ Syncing…</span>
                      )}
                      {stat.status === "error" && (
                        <span className="text-[10px] font-medium text-red-600 whitespace-nowrap">✕ Error</span>
                      )}
                    </summary>
                    <div className="px-3 py-2 border-t border-blue-100 bg-gray-50/50 space-y-1 text-[11px]">
                      {sibUrl && (
                        <div className="flex gap-2">
                          <span className="text-gray-500 w-20 flex-shrink-0">URL</span>
                          <a href={sibUrl} target="_blank" rel="noopener noreferrer" className="text-blue-600 hover:underline break-all">{sibUrl}</a>
                        </div>
                      )}
                      {sibType && (
                        <div className="flex gap-2">
                          <span className="text-gray-500 w-20 flex-shrink-0">Type</span>
                          <span className="text-gray-800">{sibType}</span>
                        </div>
                      )}
                      {sibFileName && (
                        <div className="flex gap-2">
                          <span className="text-gray-500 w-20 flex-shrink-0">File</span>
                          <span className="text-gray-800 break-all">{sibFileName}</span>
                        </div>
                      )}
                      {stat.status === "error" && stat.error && (
                        <div className="mt-2 text-red-700 bg-red-50 border border-red-200 rounded px-2 py-1.5 leading-relaxed">
                          {stat.error}
                        </div>
                      )}
                      {!alreadySynced && (
                        <div className="flex justify-end pt-2">
                          <button
                            onClick={() => publishSecondaryLibItem(sib)}
                            disabled={stat.status === "syncing"}
                            className="text-[11px] font-medium text-white bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 rounded-md px-3 py-1.5 transition-colors"
                          >
                            {stat.status === "syncing" ? "Publishing…" : sibAction === "update" ? "Update in Bubble" : "Create in Bubble"}
                          </button>
                        </div>
                      )}
                    </div>
                  </details>
                );
              })}
            </div>
          )}

          {libAction && (libItemDeleted
            ? (
              <details className="rounded-md border border-amber-200 bg-amber-50">
                <summary className="cursor-pointer select-none px-3 py-2 text-[12px] font-medium text-amber-900 hover:bg-amber-100 rounded-md flex items-center gap-1.5">
                  <svg className="w-3.5 h-3.5 flex-shrink-0 text-amber-600" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="2">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M9 14l-4-4 4-4M5 10h11a4 4 0 014 4v2" />
                  </svg>
                  Deleted library item
                  <span className="text-amber-700 font-normal text-[11px]">(click to expand and restore)</span>
                </summary>
                <ul className="px-3 pb-2 border-t border-amber-200">
                  <li className="flex items-center gap-2 text-[11px] text-gray-700 py-1.5">
                    <span className="flex-1 truncate" title={safeStr(libPreview.title) || libItemTitle || ""}>
                      <span className="text-[9px] font-medium bg-purple-100 text-purple-700 rounded px-1.5 py-0.5 uppercase tracking-wider mr-1.5">Library Item</span>
                      {safeStr(libPreview.title) || libItemTitle || "(untitled)"}
                    </span>
                    <button
                      onClick={() => setLibItemDeleted(false)}
                      className="text-[11px] font-medium text-indigo-600 hover:text-indigo-800 whitespace-nowrap px-2 py-0.5 rounded hover:bg-indigo-50"
                      title="Restore the library item"
                    >
                      ↩ Restore
                    </button>
                  </li>
                </ul>
              </details>
            )
            : (
              <div className="space-y-1.5 relative">
                {sections.library_item.status !== "done" && (
                  <button
                    onClick={() => setLibItemDeleted(true)}
                    className="absolute top-2 right-2 z-10 text-gray-300 hover:text-red-500 transition-colors text-[16px] leading-none bg-white rounded-full w-5 h-5 flex items-center justify-center shadow-sm border border-gray-200"
                    title="Remove the library item from this publish"
                  >×</button>
                )}
                {sections.library_item.status === "error" && sections.library_item.error && (
                  <div className="text-[11px] text-red-700 bg-red-50 border border-red-200 rounded-md px-3 py-2 leading-relaxed">
                    {sections.library_item.error}
                  </div>
                )}
                {libTypeWarning && (
                  <div className={`text-[11px] rounded-md px-3 py-2 leading-relaxed border ${libTypeWarning.severity === "error" ? "text-red-700 bg-red-50 border-red-200" : "text-amber-700 bg-amber-50 border-amber-200"}`}>
                    <div className="font-semibold">
                      {libTypeWarning.severity === "error" ? "✕" : "⚠"} Type: {libTypeWarning.message}
                    </div>
                    {libTypeWarning.unresolved.length > 0 && (
                      <div className="mt-1 font-mono text-[10px] opacity-75">
                        → {libTypeWarning.unresolved.join(", ")}
                      </div>
                    )}
                  </div>
                )}
                <Section
                  title={effectiveLibAction === "create" ? "Create Library Item" : "Update Library Item"}
                  subtitle={safeStr(libPreview.title) || libItemTitle || undefined}
                  subtitleHref={libItemUrl || safeStr(libPreview.url) || undefined}
                  objectType="Library Item"
                  system="Bubble"
                  action={effectiveLibAction}
                  fields={libFields}
                  editState={libEdits}
                  onEdit={(label, value) => setLibEdits(prev => ({ ...prev, [label]: value }))}
                  sectionState={sections.library_item}
                  onPublish={() => handlePublishLibItem()}
                  currentRecord={libRecord}
                  isLoadingRecord={loadingLibRecord}
                  schemaLabels={schemaLabels}
                  bubbleOptions={bubbleOptions}
                  vectorStoreOptions={libraryVectorStoreOptions}
                  fallbackNotice={libFallbackToCreate
                    ? "No matching record found in Bubble — a new library item will be created."
                    : undefined}
                />
              </div>
            )
          )}

          {eventAction && (eventDeleted
            ? (
              <details className="rounded-md border border-amber-200 bg-amber-50">
                <summary className="cursor-pointer select-none px-3 py-2 text-[12px] font-medium text-amber-900 hover:bg-amber-100 rounded-md flex items-center gap-1.5">
                  <svg className="w-3.5 h-3.5 flex-shrink-0 text-amber-600" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="2">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M9 14l-4-4 4-4M5 10h11a4 4 0 014 4v2" />
                  </svg>
                  Deleted calendar event
                  <span className="text-amber-700 font-normal text-[11px]">(click to expand and restore)</span>
                </summary>
                <ul className="px-3 pb-2 border-t border-amber-200">
                  <li className="flex items-center gap-2 text-[11px] text-gray-700 py-1.5">
                    <span className="flex-1 truncate" title={safeStr(effectiveEventPreview.title) || ""}>
                      <span className="text-[9px] font-medium bg-orange-100 text-orange-700 rounded px-1.5 py-0.5 uppercase tracking-wider mr-1.5">Event</span>
                      {safeStr(effectiveEventPreview.title) || safeStr((row as Record<string, unknown>).event_title) || "(untitled)"}
                    </span>
                    <button
                      onClick={() => setEventDeleted(false)}
                      className="text-[11px] font-medium text-indigo-600 hover:text-indigo-800 whitespace-nowrap px-2 py-0.5 rounded hover:bg-indigo-50"
                      title="Restore the calendar event"
                    >
                      ↩ Restore
                    </button>
                  </li>
                </ul>
              </details>
            )
            : (
              <div className="space-y-1.5 relative">
                {sections.event.status !== "done" && (
                  <button
                    onClick={() => setEventDeleted(true)}
                    className="absolute top-2 right-2 z-10 text-gray-300 hover:text-red-500 transition-colors text-[16px] leading-none bg-white rounded-full w-5 h-5 flex items-center justify-center shadow-sm border border-gray-200"
                    title="Remove the calendar event from this publish"
                  >×</button>
                )}
                {sections.event.status === "error" && sections.event.error && (
                  <div className="text-[11px] text-red-700 bg-red-50 border border-red-200 rounded-md px-3 py-2 leading-relaxed">
                    {sections.event.error}
                  </div>
                )}
                <Section
                  title={effectiveEventAction === "create" ? "Create Event" : "Update Event"}
                  subtitle={safeStr(effectiveEventPreview.title) || safeStr((row as Record<string, unknown>).event_title) || undefined}
                  subtitleHref={safeStr(effectiveEventPreview.url) || safeStr((row as Record<string, unknown>).event_url) || undefined}
                  objectType="Calendar Event"
                  system="Bubble"
                  action={effectiveEventAction}
                  fields={eventFields}
                  editState={eventEdits}
                  onEdit={(label, value) => setEventEdits(prev => ({ ...prev, [label]: value }))}
                  sectionState={sections.event}
                  onPublish={() => handlePublishEvent()}
                  currentRecord={eventRecord}
                  isLoadingRecord={loadingEventRecord}
                  schemaLabels={schemaLabels}
                  bubbleOptions={bubbleOptions}
                  fallbackNotice={eventFallbackToCreate
                    ? "No matching event found in Bubble — a new calendar event will be created."
                    : undefined}
                />
              </div>
            )
          )}

          {/* Standalone vector-store section — only renders when there's no Library Item card to attach to */}
          {!libAction && hasTranscript && (
            <Section
              title="Publish Transcript"
              subtitle={transcriptKey.split("/").pop() || undefined}
              objectType="Meeting Transcript"
              system="Newsreel"
              action={null}
              fields={transcriptFields}
              editState={{}}
              onEdit={() => {}}
              sectionState={kbIngestState["newsreel-generation:ART"] ?? { status: "idle" }}
              schemaLabels={schemaLabels}
              bubbleOptions={bubbleOptions}
              vectorStoreOptions={libraryVectorStoreOptions}
            />
          )}

          {!libAction && !hasTranscript && hasDocument && (
            <Section
              title="Publish Document"
              subtitle={libItemTitle || undefined}
              subtitleHref={libItemUrl || undefined}
              objectType="Library Document"
              system="Newsreel"
              action={null}
              fields={documentFields}
              editState={{}}
              onEdit={() => {}}
              sectionState={kbIngestState["newsreel-generation:ART"] ?? { status: "idle" }}
              schemaLabels={schemaLabels}
              bubbleOptions={bubbleOptions}
              vectorStoreOptions={libraryVectorStoreOptions}
            />
          )}
        </div>

        {/* Footer */}
        <div className="flex justify-end px-5 py-3 border-t border-gray-100 shrink-0">
          <button
            onClick={onClose}
            className="text-sm text-gray-500 hover:text-gray-700 px-4 py-1.5 rounded-md border border-gray-200 hover:border-gray-300 transition-colors"
          >
            Close
          </button>
        </div>

        {/* Validation warning popup — shown when pre-ECS check fails */}
        {validationPopup && (
          <div className="absolute inset-0 bg-black/30 flex items-center justify-center z-10 rounded-xl">
            <div className="bg-white rounded-lg shadow-xl border border-gray-200 p-5 mx-6 max-w-sm w-full">
              <p className="text-[13px] font-semibold text-gray-800 mb-2">Cannot sync — data issue</p>
              <p className="text-[11px] text-red-700 bg-red-50 border border-red-200 rounded px-3 py-2 mb-4 leading-relaxed">
                {validationPopup.message}
              </p>
              <div className="flex gap-2 justify-end">
                <button
                  onClick={dismissValidation}
                  className="text-[12px] text-gray-600 hover:text-gray-800 px-3 py-1.5 rounded-md border border-gray-200 hover:border-gray-300 transition-colors"
                >
                  Close
                </button>
                <button
                  onClick={() => validationPopup.onConfirm()}
                  className="text-[12px] font-medium text-white bg-indigo-600 hover:bg-indigo-700 px-3 py-1.5 rounded-md transition-colors"
                >
                  Create Anyway
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
