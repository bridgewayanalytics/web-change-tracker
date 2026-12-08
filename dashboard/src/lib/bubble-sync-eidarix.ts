/**
 * Eidarix Bubble sync executor — ports bubble/bubble_sync.py to TypeScript.
 * Replaces the Lambda intermediary: calls Eidarix workflow endpoints directly.
 *
 * Processing order: agenda items → library item → calendar item
 * Each step can run independently (action param) or as a full sequence (action="all").
 */

const EIDARIX_VERSION = process.env.EIDARIX_VERSION ?? "test";

// All Bubble records (organizations, chronicle topics, library items, agenda items,
// calendar items, library/calendar item types) live in the content space. Every data-
// API lookup must scope by this space, and every workflow payload must set `space_id`
// to this value so Eidarix workflows can resolve linked chronicle topics / orgs.
// EIDARIX_VERSION only controls which Bubble database version receives writes
// (`version-test` vs `version-live`), NOT which space records are tagged with.
const CONTENT_SPACE_ID = "1768998437948x865417918648382000";
const CONTENT_SPACE_CONSTRAINT = [{ key: "space", constraint_type: "equals", value: CONTENT_SPACE_ID }];

const OBJ_BASE = "https://eidarix.bridgewayanalytics.com/api/1.1/obj";
// calendaritemtype requires the versioned URL — returns 404 at the non-versioned base
const OBJ_VERSIONED = `https://eidarix.bridgewayanalytics.com/version-${EIDARIX_VERSION}/api/1.1/obj`;
const WF_BASE = `https://eidarix.bridgewayanalytics.com/version-${EIDARIX_VERSION}/api/1.1/wf`;

// Module-level cache so SSM is fetched at most once per process lifetime
let _cachedKey: string | null = null;

async function getBubbleKey(): Promise<string> {
  if (process.env.BUBBLE_API_KEY) return process.env.BUBBLE_API_KEY;
  if (_cachedKey) return _cachedKey;
  try {
    const { getBubbleApiKey } = await import("./ssm");
    _cachedKey = await getBubbleApiKey() ?? "";
  } catch {
    _cachedKey = "";
  }
  return _cachedKey ?? "";
}

// Matches: "New - ", "Existing — ", "Updated – ", "Revised: " etc. Accepts hyphen (-),
// en-dash (–), em-dash (—), and colon as the separator.
const STATUS_PREFIX_RE = /^(New|Existing|Updated|Revised)\s*[-–—:]\s*/i;
function stripStatusPrefix(s: string): string {
  return s.replace(STATUS_PREFIX_RE, "").trim();
}

// ---------------------------------------------------------------------------
// Low-level Bubble API helpers
// ---------------------------------------------------------------------------

async function bubbleGet(url: string): Promise<Response> {
  return fetch(url, {
    headers: { Authorization: `Bearer ${await getBubbleKey()}` },
    cache: "no-store",
  });
}

/** Fetch all pages of a Bubble Data API list. Paginates until `remaining` is 0. */
async function bubbleListAll(
  type: string,
  constraints: object[],
  versioned = false,
): Promise<Record<string, unknown>[]> {
  const base = versioned ? OBJ_VERSIONED : OBJ_BASE;
  const all: Record<string, unknown>[] = [];
  let cursor = 0;
  const limit = 100;
  for (;;) {
    const params = new URLSearchParams({
      constraints: JSON.stringify(constraints),
      limit: String(limit),
      cursor: String(cursor),
    });
    const res = await bubbleGet(`${base}/${type}?${params}`);
    if (!res.ok) throw new Error(`Bubble GET /${type} ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const data = await res.json() as { response?: { results?: Record<string, unknown>[]; remaining?: number } };
    const batch = data.response?.results ?? [];
    all.push(...batch);
    if (!batch.length || (data.response?.remaining ?? 0) <= 0) break;
    cursor += limit;
  }
  return all;
}

async function bubbleSearch(
  type: string,
  constraints: object[],
  limit = 10,
): Promise<Record<string, unknown>[]> {
  const params = new URLSearchParams({
    constraints: JSON.stringify(constraints),
    limit: String(limit),
  });
  const res = await bubbleGet(`${OBJ_BASE}/${type}?${params}`);
  if (!res.ok) throw new Error(`Bubble GET /${type} ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = await res.json() as { response?: { results?: Record<string, unknown>[] } };
  return data.response?.results ?? [];
}

// Snapshot the full current state of a Bubble record to CloudWatch, either
// BEFORE a PATCH (phase="pre") or AFTER a successful PATCH (phase="post"). The
// pre/post pair gives operators a verifiable before/after audit trail even
// though Bubble's Data API exposes no record-history endpoint. Non-fatal: a
// failed snapshot logs a warning and returns null so the caller can still proceed.
// Structured event marker — emits a single-line JSON blob with an opening
// `[METRIC]` tag for easy CloudWatch Logs metric filtering. Use at the
// regression-prone sites (match_search miss → CREATE fallback, topic fell
// through to the empty-topic record, workflow PATCH 4xx/5xx, …) so a rate
// drift surfaces in CloudWatch metrics before a user complains. The tag
// structure is `[METRIC] <event> {…}` so filter pattern matches like
// `[METRIC] patch_fallback_to_create` work cleanly.
function smetric(event: string, data: Record<string, unknown> = {}): void {
  try {
    console.info(`[METRIC] ${event} ${JSON.stringify(data)}`);
  } catch {
    console.info(`[METRIC] ${event} {}`);
  }
}

async function snapshotBubbleRecord(
  type: string,
  id: string,
  base: string = OBJ_BASE,
  phase: "pre" | "post" = "pre",
): Promise<Record<string, unknown> | null> {
  try {
    const res = await bubbleGet(`${base}/${type}/${id}`);
    if (!res.ok) {
      console.warn(`[bubble-sync][SNAPSHOT-${phase}] GET ${type}/${id} failed status=${res.status}`);
      return null;
    }
    const data = await res.json() as { response?: Record<string, unknown> };
    const body = data.response ?? {};
    // Full body on one line so grep can recover it with: `[SNAPSHOT-<phase>] <type>/<id>`
    const stateKey = phase === "pre" ? "pre-state" : "post-state";
    console.info(`[bubble-sync][SNAPSHOT-${phase}] ${type}/${id} ${stateKey}=${JSON.stringify(body)}`);
    return body;
  } catch (err) {
    console.warn(`[bubble-sync][SNAPSHOT-${phase}] GET ${type}/${id} threw: ${String(err)}`);
    return null;
  }
}

async function eidarixWfPost(
  workflow: string,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const url = `${WF_BASE}/${workflow}`;
  console.info(`[bubble-sync] POST ${workflow}`, JSON.stringify(payload));
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${await getBubbleKey()}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  console.info(`[bubble-sync] ${workflow} response status=${res.status} body=${text.slice(0, 500)}`);
  if (!res.ok) throw new Error(`Eidarix POST ${workflow} ${res.status}: ${text.slice(0, 300)}`);
  let data: unknown;
  try { data = JSON.parse(text); } catch { data = {}; }
  const d = (data ?? {}) as Record<string, unknown>;
  if (d.success === false) throw new Error(`Eidarix error: ${String(d.error ?? "unknown")}`);
  return d;
}

// ---------------------------------------------------------------------------
// Name → ID resolution
// ---------------------------------------------------------------------------

function matchOrgName(name: string, nameToId: Map<string, string>): string | null {
  const n = name.trim();
  // 1. Exact match
  let id = nameToId.get(n);
  if (id) return id;
  // 2. Strip " (NAIC XXX)" acronym suffix the agent appends and retry
  const stripped = n.replace(/\s*\(NAIC\s+[A-Z0-9\-]+\)\s*$/, "").trim();
  if (stripped !== n) { id = nameToId.get(stripped); if (id) return id; }
  // 3. Prefix match: Bubble org name is a prefix of the agent-provided name
  const entries = Array.from(nameToId.entries());
  for (const [bubbleName, bubbleId] of entries) {
    if (n.startsWith(bubbleName + " ") && n !== bubbleName) return bubbleId;
  }
  return null;
}

async function resolveOrgIds(orgNames: string[]): Promise<string[]> {
  if (!orgNames.length) return [];
  const orgs = await bubbleListAll("organization", CONTENT_SPACE_CONSTRAINT);
  const nameToId = new Map(orgs.map(o => [String(o.Name ?? "").trim(), String(o._id ?? "")]));
  const ids: string[] = [];
  const missing: string[] = [];
  for (const rawName of orgNames) {
    const id = matchOrgName(rawName, nameToId);
    if (id) ids.push(id);
    else missing.push(rawName.trim());
  }
  if (missing.length) {
    console.warn("[bubble-sync] org(s) not found in Bubble:", missing, `EIDARIX_VERSION=${EIDARIX_VERSION}`);
    smetric("org_not_found", { missing });
  }
  return ids;
}

async function resolveTopicIds(
  topicNames: string[],
): Promise<{ ids: string[]; nameToId: Map<string, string> }> {
  if (!topicNames.length) return { ids: [], nameToId: new Map() };
  const topics = await bubbleListAll("chronicletopic", CONTENT_SPACE_CONSTRAINT);
  // Keyed by normalized name so NBSPs / collapsed-whitespace variants match.
  const nameToId = new Map(topics.map(t => [normalizeTopicKey(t.Title), String(t._id ?? "")]));
  const ids: string[] = [];
  for (const name of topicNames) {
    const id = lookupTopicWithArticle(nameToId, name);
    if (id) ids.push(id);
    else {
      console.warn("[bubble-sync] chronicle topic not found:", name);
      smetric("topic_not_found", { name });
    }
  }
  return { ids, nameToId };
}

// Maps classifier-generated type names (in bubble_action.library_item_preview.type)
// to the exact Title values present in the Bubble libraryitemtype table.
// Necessary because the classifier uses human-readable internal names that predate
// the Bubble taxonomy.
const LIB_TYPE_ALIASES: Record<string, string> = {
  "agenda":                      "Agenda & Materials",
  "materials":                   "Agenda & Materials",
  "request for comment":         "Proposed Guidance & Support Materials",
  // The doc extraction agent systematically emits "Guidelines" (plural, with
  // an L) instead of the correct Bubble title "Guidance" (singular, with a
  // C). Two Bubble library item types are affected — alias both so a typo
  // in the agent output doesn't propagate into Bubble.
  "proposed guidelines & support materials": "Proposed Guidance & Support Materials",
  "existing requirements & guidelines":      "Existing Requirements & Guidance",
  "adopted guideline":           "Existing Requirements & Guidance",
  "report / resource":           "Publication",
  "document":                    "Publication",
  "meeting transcript":          "Other",
};

/**
 * Resolve a library item type name to a Bubble ID.
 *
 * Returns the match status so callers can distinguish:
 *   - `"exact"`  — typeName matched a Bubble title exactly
 *   - `"alias"`  — typeName routed through LIB_TYPE_ALIASES to a Bubble title
 *   - `"fuzzy"`  — typeName resembles a Bubble title closely (e.g. agent typo;
 *                  closest Levenshtein-ish match on lowercased string)
 *   - `null`     — nothing matched; id is null
 *
 * `canonical` is the Bubble `Title` the id belongs to (for display back to the
 * user in warnings); `null` when `id` is `null`.
 */
async function resolveLibraryItemType(typeName: string): Promise<{
  id: string | null;
  canonical: string | null;
  matchedAs: "exact" | "alias" | "fuzzy" | null;
}> {
  try {
    const types = await bubbleListAll("libraryitemtype", [], true);
    const needle = typeName.trim().toLowerCase();
    // 1. Exact match
    for (const t of types) {
      const title = String(t.display ?? t.Title ?? "").trim();
      if (title.toLowerCase() === needle) {
        return { id: String(t._id), canonical: title, matchedAs: "exact" };
      }
    }
    // 2. Alias match
    const aliased = LIB_TYPE_ALIASES[needle];
    if (aliased) {
      const aliasedLower = aliased.trim().toLowerCase();
      for (const t of types) {
        const title = String(t.display ?? t.Title ?? "").trim();
        if (title.toLowerCase() === aliasedLower) {
          return { id: String(t._id), canonical: title, matchedAs: "alias" };
        }
      }
    }
    // 3. Fuzzy match — compare token overlap after lowercasing. Catches unseen
    // typos the alias table doesn't cover. Threshold 0.6 (not 0.7) so that
    // a 1-word typo in a 3-word title still matches (e.g. "Existing
    // Requirements & Guidelines" vs Bubble "Existing Requirements &
    // Guidance" shares 2 of 3 tokens → 0.667 ≥ 0.6). Combined with Bubble's
    // small library item type set (≤10), the probability of a wrong-topic
    // false positive at this threshold is low; the uniqueness guarantee
    // comes from always picking the HIGHEST-scoring candidate.
    const needleTokens = needle.split(/\W+/).filter(Boolean);
    let best: { t: Record<string, unknown>; score: number; title: string } | null = null;
    for (const t of types) {
      const title = String(t.display ?? t.Title ?? "").trim();
      const titleTokens = title.toLowerCase().split(/\W+/).filter(Boolean);
      const bigger = Math.max(needleTokens.length, titleTokens.length);
      if (!bigger) continue;
      const titleSet = new Set(titleTokens);
      const shared = needleTokens.filter(tok => titleSet.has(tok)).length;
      const score = shared / bigger;
      if (score >= 0.6 && (!best || score > best.score)) {
        best = { t, score, title };
      }
    }
    if (best) {
      return { id: String(best.t._id), canonical: best.title, matchedAs: "fuzzy" };
    }
    console.warn("[bubble-sync] libraryitemtype not found:", typeName, "available:", types.map(t => t.display ?? t.Title));
  } catch (e) { console.warn("[bubble-sync] libraryitemtype lookup failed:", e); }
  return { id: null, canonical: null, matchedAs: null };
}

// Backward-compat wrapper — still returns just the id so existing call sites
// (the create path at line ~1014) don't change behavior.
async function resolveLibraryItemTypeId(typeName: string): Promise<string | null> {
  return (await resolveLibraryItemType(typeName)).id;
}

async function resolveCalendarItemTypeId(typeName: string): Promise<string | null> {
  try {
    // No space constraint — versioned URL already scopes to the correct space
    const params = new URLSearchParams({ limit: "50" });
    const res = await bubbleGet(`${OBJ_VERSIONED}/calendaritemtype?${params}`);
    if (!res.ok) { console.warn("[bubble-sync] calendaritemtype GET failed:", res.status); return null; }
    const data = await res.json() as { response?: { results?: Record<string, unknown>[] } };
    for (const t of data.response?.results ?? []) {
      if (String(t.display ?? t.Title ?? "").trim().toLowerCase() === typeName.trim().toLowerCase()) return String(t._id);
    }
    console.warn("[bubble-sync] calendaritemtype not found:", typeName);
  } catch (e) { console.warn("[bubble-sync] calendaritemtype lookup failed:", e); }
  return null;
}

async function getEmptyTopicId(): Promise<string | null> {
  try {
    const results = await bubbleSearch("chronicletopic", [
      ...CONTENT_SPACE_CONSTRAINT,
      { key: "empty topic", constraint_type: "equals", value: true },
    ], 5);
    return results[0]?._id ? String(results[0]._id) : null;
  } catch { return null; }
}

// ---------------------------------------------------------------------------
// Record finders
// ---------------------------------------------------------------------------

async function findAgendaItemByTitle(title: string): Promise<string | null> {
  // 1. Exact match on either title field. Covers the happy case.
  for (const key of ["title", "BA title", "NAIC Title"]) {
    try {
      const results = await bubbleSearch("agendaitem", [
        ...CONTENT_SPACE_CONSTRAINT,
        { key, constraint_type: "equals", value: title },
      ], 5);
      if (results.length) {
        console.info(`[bubble-sync] found agendaitem '${title}' via field '${key}' → ${results[0]._id}`);
        return String(results[0]._id);
      }
    } catch { /* try next field key */ }
  }
  // 2. Agent-superset-of-Bubble probe. The agent sometimes prepends boilerplate
  // like "Consider Adoption of the NAIC " to a canonical Bubble title (e.g.
  // Bubble has "Credit Rating Provider (CRP) Due Diligence Framework" but
  // agent emits "Consider Adoption of the NAIC Credit Rating Provider (CRP)
  // Due Diligence Framework"). Do a text-contains search on the LAST few
  // tokens of the agent title to narrow Bubble's result set, then accept a
  // match only when exactly one Bubble BA title or NAIC Title is a word-
  // boundary suffix of the agent title. Uniqueness-gated so an ambiguous
  // overlap (two Bubble titles both suffix-matching) falls through to the
  // normal "not found" error. Mirrors probe 4 in `lookupTopicWithArticle`.
  const tokens = title.trim().split(/\s+/).filter(Boolean);
  if (tokens.length >= 4) {
    // Use the last 4 tokens as the search anchor — long enough to be
    // selective, short enough to tolerate a word of noise at the end.
    const anchor = tokens.slice(-4).join(" ");
    for (const key of ["BA title", "NAIC Title"]) {
      try {
        const results = await bubbleSearch("agendaitem", [
          ...CONTENT_SPACE_CONSTRAINT,
          { key, constraint_type: "text contains", value: anchor },
        ], 10);
        const normAgent = (" " + title.toLowerCase());
        const matches = results.filter(r => {
          const bubbleTitle = String(r[key] ?? "").trim();
          if (!bubbleTitle) return false;
          // Agent title must END WITH `" " + bubbleTitle` for a word-boundary
          // suffix match. Case-insensitive to tolerate agent casing drift.
          return normAgent.endsWith(" " + bubbleTitle.toLowerCase());
        });
        if (matches.length === 1) {
          const m = matches[0];
          console.info(`[bubble-sync] found agendaitem via SUFFIX-of-agent probe '${title}' → '${String(m[key] ?? "")}' (${m._id})`);
          return String(m._id);
        }
        if (matches.length > 1) {
          console.warn(`[bubble-sync] SUFFIX probe ambiguous for '${title}' — ${matches.length} candidates, falling through`);
        }
      } catch { /* try next field */ }
    }
  }
  console.warn(`[bubble-sync] agendaitem not found by title: '${title}'`);
  return null;
}

async function findLibraryItem(matchSearch: Record<string, string>): Promise<string | null> {
  // Classifier may stamp status prefixes ("Updated — ", "Existing - ") on title; strip
  // before searching since the Bubble record never has them.
  const url   = matchSearch.url ? stripStatusPrefix(matchSearch.url) : "";
  const title = matchSearch.title ? stripStatusPrefix(matchSearch.title) : "";
  if (url) {
    const results = await bubbleSearch("libraryitem", [
      ...CONTENT_SPACE_CONSTRAINT,
      { key: "url_text", constraint_type: "equals", value: url },
    ], 5);
    if (results.length) return String(results[0]._id);
  }
  if (title) {
    const results = await bubbleSearch("libraryitem", [
      ...CONTENT_SPACE_CONSTRAINT,
      { key: "name_text", constraint_type: "equals", value: title },
    ], 5);
    if (results.length) return String(results[0]._id);
  }
  return null;
}

async function findCalendarItem(matchSearch: Record<string, string>): Promise<string | null> {
  const dateStr = matchSearch.date ?? "";

  if (dateStr) {
    const nextDay = new Date(dateStr + "T00:00:00.000Z");
    nextDay.setUTCDate(nextDay.getUTCDate() + 1);

    const constraints: object[] = [
      ...CONTENT_SPACE_CONSTRAINT,
      { key: "date", constraint_type: "greater than", value: `${dateStr}T00:00:00.000Z` },
      { key: "date", constraint_type: "less than", value: nextDay.toISOString().slice(0, 10) + "T00:00:00.000Z" },
    ];

    if (matchSearch.org) {
      try {
        const orgs = await bubbleListAll("organization", CONTENT_SPACE_CONSTRAINT);
        const org = orgs.find(o => String(o.Name ?? "").trim() === matchSearch.org);
        if (org?._id) constraints.push({ key: "orgs", constraint_type: "contains", value: org._id });
      } catch { /* skip org constraint on failure */ }
    }

    const results = await bubbleSearch("calendaritem", constraints, 10);
    if (results.length > 1) console.warn("[bubble-sync] multiple calendaritems found for", matchSearch);
    return results[0]?._id ? String(results[0]._id) : null;
  }

  // No date — fall back to org-only search
  if (!matchSearch.org) return null;
  console.warn("[bubble-sync] no date in match_search — falling back to org-only calendaritem search for:", matchSearch.org);
  try {
    const orgs = await bubbleListAll("organization", CONTENT_SPACE_CONSTRAINT);
    const org = orgs.find(o => String(o.Name ?? "").trim() === matchSearch.org);
    if (!org?._id) return null;
    const results = await bubbleSearch("calendaritem", [
      ...CONTENT_SPACE_CONSTRAINT,
      { key: "orgs", constraint_type: "contains", value: String(org._id) },
    ], 10);
    if (results.length === 1) {
      console.info("[bubble-sync] org-only fallback matched 1 calendaritem:", results[0]._id);
      return String(results[0]._id);
    }
    if (results.length > 1) {
      throw new Error(
        `No event date available and org-only search returned ${results.length} calendar items for ` +
        `"${matchSearch.org}" — cannot safely update. Add a date to the alert or update Bubble manually.`
      );
    }
  } catch (e) {
    if (e instanceof Error && e.message.startsWith("No event date")) throw e;
    console.warn("[bubble-sync] org-only calendaritem fallback failed:", e);
  }
  return null;
}

// ---------------------------------------------------------------------------
// Agenda item resolution
// ---------------------------------------------------------------------------

async function resolveAgendaItems(
  row: Record<string, unknown>,
  agentCallId: string,
  topicNameToId: Map<string, string>,
): Promise<string[]> {
  const plan = row.bubble_action as Record<string, unknown> | undefined;
  let previews = (plan?.agenda_item_previews as Array<Record<string, unknown>> | undefined) ?? [];

  if (!previews.length) {
    // Fallback: build previews from flat alert fields (old rows without previews).
    // Field name was renamed `agenda_item_title_chronicle_topics` → `agenda_item_title`
    // in the 2026-10 schema sync; keep both so historical rows still resolve.
    const agendaEntries = (
      (row.agenda_item_title as Array<Record<string, unknown>> | undefined) ??
      (row.agenda_item_title_chronicle_topics as Array<Record<string, unknown>> | undefined) ??
      []
    );
    const officialTitles = (row.agenda_item_title_official as Array<Record<string, unknown>> | undefined) ?? [];
    const standardizedIds = (row.agenda_item_standardized_id as Array<Record<string, unknown>> | undefined) ?? [];
    previews = agendaEntries.map((entry, i) => ({
      title: String(entry.agenda_item_title ?? "").trim(),
      status: String(entry.status ?? "New"),
      chronicle_topics: (entry.chronicle_topics as string[] | undefined) ?? [],
      official_title: String(officialTitles[i]?.official_title ?? "").trim(),
      reference_id: String(standardizedIds[i]?.standardized_id ?? "").trim(),
    }));
  }

  const resolvedIds: string[] = [];

  for (const item of previews) {
    const title = stripStatusPrefix(String(item.title ?? "").trim());
    if (!title || title.toUpperCase() === "N/A") continue;

    const status = String(item.status ?? "New").trim();
    const isNew = status.toLowerCase() === "new";
    const topicNames = (item.chronicle_topics as string[] | undefined) ?? [];
    // `topicNameToId` is keyed by `normalizeTopicKey(Bubble.Title)` (NBSP-safe lookup) —
    // must normalize the agent-emitted name on the lookup side too, otherwise every
    // agenda item falls back to the "Calendar Events with no Topic" record even when
    // the chronicle topic exists exactly in Bubble. `lookupTopicWithArticle` also
    // probes "The "-strip/-prepend variants so an agent-prepended "The " doesn't
    // silently drop us onto the fallback topic.
    const topicIds = topicNames
      .map(n => lookupTopicWithArticle(topicNameToId, n))
      .filter((id): id is string => !!id);

    if (!isNew) {
      const existingId = await findAgendaItemByTitle(title);
      if (existingId) {
        resolvedIds.push(existingId);
      } else {
        smetric("agenda_item_not_found", { title, status });
        throw new Error(
          `Agenda item not found in Bubble: '${title}' (status=${status}). ` +
          `The item must exist before the library item can link to it. ` +
          `Check EIDARIX_VERSION=${EIDARIX_VERSION}.`
        );
      }
      continue;
    }

    let officialTitle = stripStatusPrefix(String(item.official_title ?? "").trim());
    let referenceId   = stripStatusPrefix(String(item.reference_id ?? "").trim());
    let officialId    = stripStatusPrefix(String(item.official_id ?? "").trim());
    if (officialTitle.toUpperCase() === "N/A") officialTitle = "";
    if (referenceId.toUpperCase()   === "N/A") referenceId   = "";
    if (officialId.toUpperCase()    === "N/A") officialId    = "";

    // If no topics, use the empty-topic fallback chronicle topic
    let finalTopicIds = topicIds;
    if (!finalTopicIds.length) {
      smetric("topic_fallback_used", { entity: "agendaitem", title, topic_names: topicNames });
      const fallbackId = await getEmptyTopicId();
      if (fallbackId) finalTopicIds = [fallbackId];
    }

    // Bubble field mapping:
    //   reference_id   → BA Ref #    (Bridgeway's standardized identifier)
    //   official_title → NAIC Title
    // Note: the create-agenda-item/ workflow does NOT expose Ref # as an input parameter,
    // so we PATCH the record directly via the Data API after creation to set it.
    const result = await eidarixWfPost("create-agenda-item/", {
      title,
      official_title: officialTitle,
      reference_id: referenceId,
      chronicle_topics: finalTopicIds,
      alert_id: agentCallId,
      space_id: CONTENT_SPACE_ID,
    });

    const itemId = result.bubble_id ?? result.id ?? result._id;
    if (!itemId) throw new Error(`create-agenda-item returned no id for '${title}': ${JSON.stringify(result)}`);
    console.info(`[bubble-sync] created agenda item '${title}' → ${itemId}`);

    // PATCH Ref # (NAIC's official identifier) via Data API — the workflow writes BA Ref #
    // from reference_id but can't set Ref # separately. Field name uses the exact Bubble
    // display name "Ref #" per docs/bubble_api_reference.md §5. Non-fatal on failure.
    if (officialId) {
      try {
        const patchRes = await fetch(`${OBJ_VERSIONED}/agendaitem/${itemId}`, {
          method: "PATCH",
          headers: {
            Authorization: `Bearer ${await getBubbleKey()}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ "Ref #": officialId }),
          signal: AbortSignal.timeout(10_000),
        });
        if (!patchRes.ok) {
          const body = await patchRes.text();
          console.warn(`[bubble-sync] PATCH Ref # on agendaitem ${itemId} failed: ${patchRes.status} ${body.slice(0, 200)}`);
        } else {
          console.info(`[bubble-sync] set agendaitem ${itemId} 'Ref #' → ${officialId}`);
        }
      } catch (e) {
        console.warn(`[bubble-sync] PATCH Ref # on agendaitem ${itemId} threw:`, e);
      }
    }

    resolvedIds.push(String(itemId));
  }

  return resolvedIds;
}

// ---------------------------------------------------------------------------
// Field extraction helpers (backward compat: new display names + old underscore keys)
// ---------------------------------------------------------------------------

function getTopicNamesFromFieldIds(fieldIds: Record<string, unknown>): string[] {
  // New key (Bubble display name) or old underscore key
  const val = fieldIds["Topics - dt"] ?? fieldIds["topics___dt_list_custom_newsreel_update"];
  if (Array.isArray(val)) return val.filter((v): v is string => typeof v === "string");
  return [];
}

function getAgendaTopicNames(row: Record<string, unknown>): string[] {
  // Primary source: bubble_action.agenda_item_previews (patched by the modal; reflects
  // doc-extraction-synthesized agenda items). Fallback: the alert row's agent-output
  // agenda_item_title_chronicle_topics field (often "N/A" placeholders for alerts
  // where the page-change agent couldn't extract agenda items from HTML).
  const notNA = (t: unknown): t is string =>
    typeof t === "string" && t.toUpperCase() !== "N/A" && t !== "";

  const plan = row.bubble_action as Record<string, unknown> | undefined;
  const previews = (plan?.agenda_item_previews as Array<Record<string, unknown>> | undefined) ?? [];
  const fromPreviews = Array.from(new Set(
    previews.flatMap(p => (p.chronicle_topics as string[] | undefined) ?? []).filter(notNA),
  ));
  if (fromPreviews.length) return fromPreviews;

  // Fallback: read from the alert row's agent-output compound field. Renamed from
  // `agenda_item_title_chronicle_topics` → `agenda_item_title` in the 2026-10 schema
  // sync; also fold in the new top-level `chronicle_topic` scalar if present (the
  // post-sync Web Tracking Agent emits the overarching doc topic there).
  const entries = (
    (row.agenda_item_title as Array<Record<string, unknown>> | undefined) ??
    (row.agenda_item_title_chronicle_topics as Array<Record<string, unknown>> | undefined) ??
    []
  );
  const inline = Array.from(new Set(
    entries.flatMap(e => (e.chronicle_topics as string[] | undefined) ?? []).filter(notNA),
  ));
  // Top-level `chronicle_topic` is schema-typed as a scalar but the agent sometimes
  // emits multiple topics joined with `;`, `,`, or `|` — split and dedupe each piece.
  for (const t of splitTopicNames(row.chronicle_topic)) {
    if (!inline.includes(t)) inline.push(t);
  }
  return inline;
}

// Split a possibly-joined topic string into clean individual topic names.
// The post-2026-10 Web Agent schema defines `chronicle_topic` as a single string,
// but in practice the agent sometimes concatenates multiple topics with `;` or
// `|`. This helper normalises both cases so each resulting topic can be
// resolved against the Bubble chronicletopic table independently.
// NOTE: comma is intentionally NOT a delimiter — real Bubble topic titles
// routinely contain commas (e.g. "Markets, Risk-Based Capital, and Reserves").
export function splitTopicNames(raw: unknown): string[] {
  if (typeof raw !== "string") return [];
  return raw
    .split(/[;|]/)
    .map(s => s.trim())
    .filter(s => s && s.toUpperCase() !== "N/A");
}

// Normalise a chronicle topic name for comparison. Agents emit regular ASCII
// spaces, but some Bubble topic Titles contain non-breaking spaces (U+00A0) or
// other Unicode whitespace that broke `===` / `Map.has()` lookups and produced
// false "topic not found" warnings. `\s` in JS regex matches NBSP and the full
// Unicode whitespace range, so replacing runs of `\s` with a single ASCII space
// before lowercasing collapses the mismatch at compare time without mutating
// the source string.
export function normalizeTopicKey(raw: unknown): string {
  if (raw == null) return "";
  return String(raw)
    // Coalesce every dash variant the agent might emit (en-dash, em-dash, figure
    // dash, horizontal bar, non-breaking hyphen, minus sign) to the ASCII
    // hyphen Bubble actually stores. Agents producing "Principles–Based" (en-dash)
    // against Bubble's "Principle-Based" previously failed every probe.
    .replace(/[‐‑‒–—―−]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

// Leading-article-tolerant topic lookup. Agents occasionally prepend "The " to
// topic names (e.g. "The U.S. Department of the Treasury…") when the Bubble
// title doesn't carry it, or drop it when Bubble has it ("The NAIC Investment
// Oversight Framework"). Three narrow probes — exact normalized, "the "-stripped,
// "the "-prepended — covers both directions without fuzzy matching or risk of
// matching a semantically different topic.
export function lookupTopicWithArticle<T>(
  nameMap: Map<string, T>,
  rawName: string,
): T | undefined {
  const base = normalizeTopicKey(rawName);
  if (!base) return undefined;
  // 1. exact normalized
  const exact = nameMap.get(base);
  if (exact !== undefined) return exact;
  // 2. leading-article toggle
  if (base.startsWith("the ")) {
    const stripped = nameMap.get(base.slice(4));
    if (stripped !== undefined) return stripped;
  } else {
    const prepended = nameMap.get("the " + base);
    if (prepended !== undefined) return prepended;
  }
  // 3. unique-prefix-with-separator probe. Agents sometimes truncate before a
  // conjunction / punctuation (e.g. "Liquidity Stress Tests (LSTs)" when Bubble
  // has "Liquidity Stress Tests (LSTs) & Macroprudential Risks"). Accept only
  // when exactly one Bubble title starts with `base + separator` — multiple
  // matches is ambiguous and must fall through to the "not found" warning so
  // a human picks explicitly.
  const separators = [" &", " and ", " – ", " — ", " - ", ", ", ": "];
  for (const sep of separators) {
    const prefix = base + sep;
    const matches = Array.from(nameMap.entries()).filter(([k]) => k.startsWith(prefix));
    if (matches.length === 1) return matches[0][1];
  }
  // 5. Unique word-boundary suffix probe — agent sometimes drops a leading
  // qualifier word (e.g. "RBC Covariance & Asset Concentration Risk" vs
  // Bubble "Life RBC Covariance & Asset Concentration Risk"). Require the
  // agent name to be multi-word to avoid matching short suffixes like "Risk"
  // which could collide with many topics. Still uniqueness-gated.
  if (base.includes(" ")) {
    const suffix = " " + base;
    const matches = Array.from(nameMap.entries()).filter(([k]) => k.endsWith(suffix));
    if (matches.length === 1) return matches[0][1];
  }
  // 6. Agent-superset-of-Bubble probe — the reverse direction of probe 3.
  // Agent sometimes extends a real Bubble topic with a conjunction and extra
  // suffix (e.g. agent emits "ALM Derivatives & Derivative Wrapped
  // Investments" where Bubble only has "ALM Derivatives"). Accept when
  // exactly one Bubble key matches `k + <sep>` as a prefix of the agent
  // name. Uniqueness-gated: if two Bubble titles are both valid prefix
  // candidates, we can't tell which one the agent meant, so fall through.
  for (const sep of separators) {
    const candidates = Array.from(nameMap.entries()).filter(([k]) => base.startsWith(k + sep));
    if (candidates.length === 1) return candidates[0][1];
  }
  // 7. First-word plural-strip probe — agent sometimes pluralises the first
  // word of a topic (e.g. "Principles-Based Bond Definition…" vs Bubble's
  // "Principle-Based Bond Definition…"). Strip a trailing 's' from the first
  // word if it's at least 5 chars (so "us", "as", "is", "has" don't match).
  // Only tries once, and only on an exact-map hit — so it can't over-match.
  const firstWordEnd = base.search(/[^a-z]/);
  const firstWord = firstWordEnd > 0 ? base.slice(0, firstWordEnd) : base;
  if (firstWord.length >= 5 && firstWord.endsWith("s")) {
    const stripped = firstWord.slice(0, -1) + base.slice(firstWord.length);
    const found = nameMap.get(stripped);
    if (found !== undefined) return found;
  }
  return undefined;
}

// Bubble Data API expects ISO 8601 UTC (e.g. "2026-06-11T18:00:00.000Z").
function toUtcIso(raw: string): string {
  if (!raw || raw.toUpperCase() === "N/A") return "";
  try {
    const d = new Date(raw.trim());
    return isNaN(d.getTime()) ? "" : d.toISOString();
  } catch { return ""; }
}

function parseDate(raw: string): string {
  if (!raw) return "";
  // Strip trailing parenthetical annotations like "(HTML document link title)"
  raw = raw.trim().replace(/\s*\(.*$/, "").trim();
  if (raw.length >= 10 && raw[4] === "-") return raw.slice(0, 10);
  const months: Record<string, string> = {
    January: "01", February: "02", March: "03", April: "04",
    May: "05", June: "06", July: "07", August: "08",
    September: "09", October: "10", November: "11", December: "12",
  };
  // No $ anchor — allow trailing text after the date pattern
  const m = raw.match(/^([A-Z][a-z]+)\s+(\d{1,2}),\s+(\d{4})/);
  if (m) {
    const mon = months[m[1]];
    if (mon) return `${m[3]}-${mon}-${m[2].padStart(2, "0")}`;
  }
  return "";
}

// ---------------------------------------------------------------------------
// Computed calendaritem fields (not auto-populated when writing via Data API)
// ---------------------------------------------------------------------------

function computeEventTimeFields(
  startUtc: string,
  endUtc: string,
  isFullDay: boolean,
): Record<string, unknown> {
  const fields: Record<string, unknown> = { "full day": isFullDay, "datewasset": false };

  if (!startUtc) return fields;
  const start = new Date(startUtc);
  if (isNaN(start.getTime())) return fields;

  fields["datewasset"] = true;

  if (!isFullDay) {
    const h24 = start.getUTCHours();
    const h12 = h24 % 12 || 12;
    const min = start.getUTCMinutes();
    fields["AMPM from"]    = h24 < 12 ? "AM" : "PM";
    fields["Hour from"]    = String(h12).padStart(2, "0");
    fields["Minutes from"] = String(min).padStart(2, "0");

    if (endUtc) {
      const end = new Date(endUtc);
      if (!isNaN(end.getTime())) {
        const eh24 = end.getUTCHours();
        const eh12 = eh24 % 12 || 12;
        const emin = end.getUTCMinutes();
        fields["AMPM until"]    = eh24 < 12 ? "AM" : "PM";
        fields["Hours until"]   = String(eh12).padStart(2, "0");
        fields["Minutes until"] = String(emin).padStart(2, "0");

        const durationMins = Math.round((end.getTime() - start.getTime()) / 60_000);
        if (durationMins > 0) {
          const dh = Math.floor(durationMins / 60);
          const dm = durationMins % 60;
          fields["length"] = `${dh}:${String(dm).padStart(2, "0")}`;
        }
      }
    }
  }

  return fields;
}

// ---------------------------------------------------------------------------
// Public validation types + pre-flight check
// ---------------------------------------------------------------------------

export interface ValidationIssue {
  field: string;
  message: string;
  unresolved: string[];
  severity: "error" | "warning";
  // Optional canonical replacement when the publish target differs from the
  // agent-emitted value (currently set on Library Item Type issues when the
  // alias / fuzzy matcher found a Bubble fallback). Lets the modal swap the
  // displayed value for what will actually land in Bubble.
  canonical?: string;
}

export interface ValidationResult {
  valid: boolean; // true = no errors (warnings allowed)
  issues: ValidationIssue[];
  // The canonical event title that will land in Bubble when the event is
  // CREATE'd (either because the classifier said "create" or because an
  // "update" match_search would miss and fall back to CREATE). Null when the
  // alert has no event action, or when the title couldn't be resolved (e.g.
  // missing Short Name). UPDATE paths leave the title untouched in Bubble,
  // so the modal should keep showing the current record's title in that case.
  effectiveEventTitle?: string | null;
}

export async function validateSyncPlan(
  agentCallId: string,
  rows: Record<string, unknown>[],
): Promise<ValidationResult> {
  const row = rows.find(r => r.agent_call_id === agentCallId);
  if (!row) return { valid: false, issues: [{ field: "Row", message: `No row found for agent_call_id=${agentCallId}`, unresolved: [], severity: "error" }] };

  // When there's no stored bubble_action, the Content Gate may still have synthesized
  // agenda items from doc extraction and will patch the row before syncing. Nothing to
  // validate at open time — return success so the banner stays silent.
  const plan = row.bubble_action as Record<string, unknown> | undefined;
  if (!plan) return { valid: true, issues: [] };

  const ep = (plan.event_preview  ?? {}) as Record<string, unknown>;
  const lp = (plan.library_item_preview ?? {}) as Record<string, unknown>;
  const epFieldIds = (ep.field_ids ?? {}) as Record<string, unknown>;
  const lpFieldIds = (lp.field_ids ?? {}) as Record<string, unknown>;

  const orgNames = ((ep.group ?? lp.group ?? []) as unknown[]).map(String).filter(Boolean);
  const epTopicNames    = getTopicNamesFromFieldIds(epFieldIds);
  const lpTopicNames    = getTopicNamesFromFieldIds(lpFieldIds);
  const agendaTopicNames = getAgendaTopicNames(row);
  const allTopicNames   = Array.from(new Set([...epTopicNames, ...lpTopicNames, ...agendaTopicNames]));
  const libTypeName     = plan.library_item ? String((lp as Record<string, unknown>).type ?? "Agenda & Materials") : null;

  // Run all lookups in parallel
  const [unresolvedOrgs, unresolvedTopics, libTypeId, calTypeId] = await Promise.all([
    orgNames.length
      ? bubbleListAll("organization", CONTENT_SPACE_CONSTRAINT).then(orgs => {
          const nameToId = new Map(orgs.map(o => [String(o.Name ?? "").trim(), String(o._id ?? "")]));
          return orgNames.filter(n => !matchOrgName(n, nameToId));
        })
      : Promise.resolve([] as string[]),

    allTopicNames.length
      ? bubbleListAll("chronicletopic", CONTENT_SPACE_CONSTRAINT).then(topics => {
          const nameToId = new Map(topics.map(t => [normalizeTopicKey(t.Title), String(t._id ?? "")]));
          return allTopicNames.filter(n => lookupTopicWithArticle(nameToId, n) === undefined);
        })
      : Promise.resolve([] as string[]),

    libTypeName
      ? resolveLibraryItemType(libTypeName)
      : Promise.resolve({ id: "skip", canonical: null, matchedAs: null } as Awaited<ReturnType<typeof resolveLibraryItemType>>),
    plan.event  ? resolveCalendarItemTypeId("Meeting")  : Promise.resolve("skip" as string | null),
  ]);
  const libType = libTypeId as Awaited<ReturnType<typeof resolveLibraryItemType>>;

  const issues: ValidationIssue[] = [];

  if (unresolvedOrgs.length) {
    issues.push({
      field: "Organizations",
      message: `${unresolvedOrgs.length} org name${unresolvedOrgs.length > 1 ? "s" : ""} not found in Bubble — record will publish with empty Organizations field`,
      unresolved: unresolvedOrgs,
      severity: "error",
    });
  }

  if (unresolvedTopics.length) {
    issues.push({
      field: "Chronicle Topics",
      message: `${unresolvedTopics.length} topic name${unresolvedTopics.length > 1 ? "s" : ""} not found — "Calendar Events with no Topic" fallback will be used`,
      unresolved: unresolvedTopics,
      severity: "warning",
    });
  }

  if (libType.id !== "skip") {
    if (!libType.id) {
      // Nothing matched at all — hard error, publish with no type
      issues.push({
        field: "Library Item Type",
        message: `Type "${libTypeName}" not found in Bubble — library item will publish with no type`,
        unresolved: libTypeName ? [libTypeName] : [],
        severity: "error",
      });
    } else if (libType.matchedAs === "alias" || libType.matchedAs === "fuzzy") {
      // Alias / fuzzy match succeeded — publish will go through with the
      // canonical Bubble type, but surface the fallback so the user knows
      // what's actually going to land. `canonical` lets the modal render
      // the fallback name in the Type combobox instead of the typo'd value.
      issues.push({
        field: "Library Item Type",
        message: `Type "${libTypeName}" not an exact Bubble match — will fall back to "${libType.canonical}" (${libType.matchedAs === "alias" ? "alias" : "closest match"})`,
        unresolved: libTypeName ? [libTypeName] : [],
        severity: "warning",
        canonical: libType.canonical ?? undefined,
      });
    }
  }

  if (calTypeId !== "skip" && !calTypeId) {
    issues.push({
      field: "Calendar Item Type",
      message: `Type "Meeting" not found in Bubble — event will publish with no type`,
      unresolved: ["Meeting"],
      severity: "error",
    });
  }

  // Compute the canonical event title so the modal can display what will
  // actually land in Bubble (instead of the classifier's old-format title).
  // Only populated when the plan involves an event action — UPDATE paths
  // leave the Bubble title untouched, so this is still useful there because
  // the modal can show "current Bubble title vs what we'd write if we
  // CREATE'd a fresh event" when match_search misses.
  let effectiveEventTitle: string | null = null;
  if (plan.event) {
    try {
      const ep = (plan.event_preview ?? {}) as Record<string, unknown>;
      const agendaTopicNames = getAgendaTopicNames(row);
      effectiveEventTitle = await buildCanonicalEventTitle(ep, row, agendaTopicNames, new Map());
    } catch {
      effectiveEventTitle = null;
    }
  }

  return { valid: !issues.some(i => i.severity === "error"), issues, effectiveEventTitle };
}

// ---------------------------------------------------------------------------
// Public sync result type
// ---------------------------------------------------------------------------

export interface SyncResult {
  ok: boolean;
  error?: string;
  bubble_event_id?: string | null;
  bubble_library_item_id?: string | null;
  eidarix_agenda_item_ids?: string[];
  bubble_sync_status?: string;
}

// ---------------------------------------------------------------------------
// Main sync function
// ---------------------------------------------------------------------------

/**
 * Execute Bubble sync for an alert identified by agentCallId.
 * Mutates `rows` in-place (patches status/IDs onto the matching row).
 * Caller is responsible for saving the mutated rows back to S3.
 *
 * action: "all" | "agenda_items" | "library_item" | "event"
 *   - "all": run agenda items → library item → event in sequence
 *   - "agenda_items": create/link agenda items, patch IDs, return early
 *   - "library_item": sync library item only (picks up existing agenda IDs)
 *   - "event": sync event only (picks up existing library item and agenda IDs)
 */
// Alert types that should use "Last comment date" as the final segment of a
// freshly-created event title. Everything else uses "Meeting" (meeting /
// materials / agenda / transcript variants). After `_strip_preliminary`
// normalises the prefix, these are the exact canonical strings to match.
const _RFC_ALERT_TYPES = new Set([
  "New Request for Comment",
  "Updated Request for Comment",
  "New Effective Date",
  "Updated Effective Date",
]);

async function buildCanonicalEventTitle(
  ep: Record<string, unknown>,
  row: Record<string, unknown>,
  agendaTopicNames: string[],
  topicNameToId: Map<string, string>,
): Promise<string> {
  const fallback = String(ep.title ?? "").trim();

  // Resolve the org Short Name. match_search.org is the FULL Bubble org name.
  const matchSearch = (ep.match_search ?? {}) as Record<string, string>;
  const orgFullName = matchSearch.org ?? (Array.isArray(row.organization) ? (row.organization as string[])[0] : String(row.organization ?? "")).trim();
  let orgShortName = orgFullName;
  if (orgFullName) {
    try {
      const orgs = await bubbleListAll("organization", CONTENT_SPACE_CONSTRAINT);
      const match = orgs.find(o => String(o.Name ?? "").trim() === orgFullName);
      const short = String(match?.["Short Name"] ?? "").trim();
      if (short) orgShortName = short;
    } catch { /* fall through to full name */ }
  }

  // Topic DISPLAY names — the union of event_preview topics + agenda item
  // topics. We use the canonical Bubble Title for each (via topicNameToId's
  // normalized-key reverse lookup) so the title reflects what Bubble actually
  // stores rather than whatever typo the agent emitted.
  const epFieldIds = (ep.field_ids ?? {}) as Record<string, unknown>;
  const epTopicNames = getTopicNamesFromFieldIds(epFieldIds);
  const topicDisplayNames = Array.from(new Set([...epTopicNames, ...agendaTopicNames])).filter(t => t && t.toUpperCase() !== "N/A");

  // Decide final segment based on the alert type family (after Preliminary strip)
  const rawAlertType = String(row.alert_type ?? "").trim();
  const strippedType = rawAlertType.replace(/\s*[—–\-.:]?\s*Preliminary\s*[—–\-.:]?\s*/i, " ").replace(/\s{2,}/g, " ").trim();
  const finalSegment = _RFC_ALERT_TYPES.has(strippedType) ? "Last comment date" : "Meeting";

  // Only override the classifier's title when we have the minimum pieces
  // (org + at least one piece of data). Otherwise keep the classifier's title
  // so we don't publish a worse value than before.
  if (!orgShortName) return fallback;

  const topicsSegment = topicDisplayNames.length ? topicDisplayNames.join(";") : "Relevant Topics TBD";
  // Note the DOUBLE space before the final segment — matches existing Bubble
  // event titles exactly (observed consistently in the 30-record sample).
  const canonical = `${orgShortName} | ${topicsSegment} |  ${finalSegment}`;
  // `topicNameToId` is unused here but kept in the signature so future
  // enhancements can map agent-emitted topic names back to canonical
  // Bubble titles without a second API call.
  void topicNameToId;
  return canonical;
}

export async function syncAlert(
  agentCallId: string,
  action: string,
  rows: Record<string, unknown>[],
  // Optional per-sibling scope. When set, only the row matching both
  // agent_call_id AND library_item_url is published — necessary for the
  // multi-document Content Gate where several sibling rows share the same
  // agent_call_id but each has its own library_item_url. Backward compatible:
  // omitted → first row with matching agent_call_id (previous behavior).
  libraryItemUrlScope?: string,
): Promise<SyncResult> {
  const row = libraryItemUrlScope
    ? rows.find(r => r.agent_call_id === agentCallId && r.library_item_url === libraryItemUrlScope)
    : rows.find(r => r.agent_call_id === agentCallId);
  if (!row) return { ok: false, error: `no row for agent_call_id=${agentCallId}${libraryItemUrlScope ? ` library_item_url=${libraryItemUrlScope}` : ""}` };

  const plan = row.bubble_action as Record<string, unknown> | undefined;
  if (!plan) return { ok: false, error: "no bubble_action on row — run backfill_bubble_action.py" };

  const eventAction = plan.event as string | null;
  const libAction = plan.library_item as string | null;
  const hasAgendaItems = !!plan.agenda_items;
  const ep = (plan.event_preview ?? {}) as Record<string, unknown>;
  const lp = (plan.library_item_preview ?? {}) as Record<string, unknown>;
  // Scope stamp writes to this one sibling row. Prefer the library_item_preview.url
  // (what the executor is actually writing about) over the flat row field — they
  // match today, but if they ever drift the preview is authoritative.
  const libraryItemUrl = (
    (typeof lp.url === "string" && lp.url) ||
    (typeof row.library_item_url === "string" && row.library_item_url) ||
    undefined
  ) as string | undefined;
  const epFieldIds = (ep.field_ids ?? {}) as Record<string, unknown>;
  const lpFieldIds = (lp.field_ids ?? {}) as Record<string, unknown>;

  const runAgenda = action === "all" || action === "agenda_items";
  const runLib    = action === "all" || action === "library_item";
  const runEvent  = action === "all" || action === "event";

  let bubbleLibraryItemId: string | null = null;
  // Multi-doc: when a consolidated sibling group has N library items, the
  // event must link to ALL of them. `bubbleLibraryItemIds` is the full union
  // collected across every row sharing this agent_call_id. The
  // scalar `bubbleLibraryItemId` is kept for display + backward-compat on
  // non-event paths (library_item CREATE still stamps one id per sibling row).
  let bubbleLibraryItemIds: string[] = [];
  let bubbleEventId: string | null = null;
  let agendaItemIds: string[] = [];

  // When action=event, carry forward IDs already on the row
  if (action === "event") {
    // Walk every sibling with the same agent_call_id and union their stamped
    // bubble_library_item_id values. In the single-sibling case this collapses
    // to the one row's own id (identical to pre-multi-doc behavior). In the
    // multi-doc case, N stamped sibling rows yield N ids → the event's
    // "Agenda" field in Bubble becomes a proper multi-link list.
    const siblingRows = rows.filter(r => r.agent_call_id === agentCallId);
    bubbleLibraryItemIds = Array.from(new Set(
      siblingRows
        .map(r => String(r.bubble_library_item_id ?? "").trim())
        .filter(Boolean)
    ));
    bubbleLibraryItemId = bubbleLibraryItemIds[0] ?? null;

    const existingAgendaIds = (row.eidarix_agenda_item_ids as unknown[] | undefined) ?? [];
    if (existingAgendaIds.length) agendaItemIds = existingAgendaIds.map(String).filter(Boolean);
  }

  try {
    // Org resolution
    const orgNames = ((ep.group ?? lp.group ?? []) as unknown[]).map(String).filter(Boolean);
    const orgIds = orgNames.length ? await resolveOrgIds(orgNames) : [];

    // Chronicle topic resolution — collect topic names from both previews
    const epTopicNames = getTopicNamesFromFieldIds(epFieldIds);
    const lpTopicNames = getTopicNamesFromFieldIds(lpFieldIds);
    const allTopicNames = Array.from(new Set([...epTopicNames, ...lpTopicNames]));
    const { ids: topicIds, nameToId: topicNameToId } = allTopicNames.length
      ? await resolveTopicIds(allTopicNames)
      : { ids: [], nameToId: new Map<string, string>() };

    // ── Agenda items ────────────────────────────────────────────────────────
    if (hasAgendaItems && (runAgenda || runLib)) {
      const existingAgendaIds = ((row.eidarix_agenda_item_ids as unknown[] | undefined) ?? []).map(String).filter(Boolean);
      const previewsForAgenda = (plan.agenda_item_previews as Array<Record<string, unknown>> | undefined) ?? [];

      // Resolve topic name → id for whatever topics the current previews point at.
      // Needed for both CREATE (new items) and UPDATE (existing items whose topics drifted).
      const agendaTopicNames = Array.from(new Set(
        previewsForAgenda.flatMap(p => (p.chronicle_topics as string[] | undefined) ?? []).filter(Boolean),
      ));
      let agendaTopicNameToId = topicNameToId;
      // Same normalization requirement as the lookup site — otherwise this always
      // triggers a redundant refetch even when every topic is already in the map.
      if (agendaTopicNames.some(n => lookupTopicWithArticle(topicNameToId, n) === undefined)) {
        const { nameToId } = await resolveTopicIds(agendaTopicNames);
        agendaTopicNameToId = new Map([...Array.from(topicNameToId), ...Array.from(nameToId)]);
      }

      if (existingAgendaIds.length === previewsForAgenda.length && existingAgendaIds.length > 0) {
        // Agenda items were already created in a prior sync — reuse their IDs so we
        // don't create duplicates. When the caller is re-running the agenda step
        // (action="agenda_items"), PATCH each existing record's topics in case the
        // user edited the chronicle topic in the modal after the initial create.
        agendaItemIds = existingAgendaIds;
        if (runAgenda) {
          const emptyTopicId = await getEmptyTopicId();
          for (let i = 0; i < previewsForAgenda.length; i++) {
            const bubbleId = existingAgendaIds[i];
            const preview = previewsForAgenda[i];
            const topicNames = (preview.chronicle_topics as string[] | undefined) ?? [];
            let topicIds = topicNames.map(n => agendaTopicNameToId.get(n)).filter((id): id is string => !!id);
            if (!topicIds.length && emptyTopicId) topicIds = [emptyTopicId];
            if (!topicIds.length) continue;
            try {
              // Snapshot BEFORE PATCH so prior `topics - dt` is recoverable.
              await snapshotBubbleRecord("agendaitem", bubbleId);
              const patchRes = await fetch(`${OBJ_BASE}/agendaitem/${bubbleId}`, {
                method: "PATCH",
                headers: { Authorization: `Bearer ${await getBubbleKey()}`, "Content-Type": "application/json" },
                body: JSON.stringify({ "topics - dt": topicIds }),
              });
              if (!patchRes.ok) {
                console.warn("[bubble-sync] agendaitem topic PATCH failed id=%s status=%d", bubbleId, patchRes.status);
                smetric("patch_failed", { entity: "agendaitem", id: bubbleId, status: patchRes.status });
              } else {
                console.info("[bubble-sync] updated agendaitem %s topics=%j", bubbleId, topicIds);
                // Post-PATCH snapshot — closes the before/after audit pair.
                await snapshotBubbleRecord("agendaitem", bubbleId, OBJ_BASE, "post");
              }
            } catch (err) {
              console.warn("[bubble-sync] agendaitem topic PATCH threw id=%s err=%s", bubbleId, String(err));
            }
          }
          return { ok: true, eidarix_agenda_item_ids: agendaItemIds, bubble_event_id: null, bubble_library_item_id: null };
        }
      } else {
        // No existing agenda items (or preview count changed — ambiguous mapping; create fresh)
        agendaItemIds = await resolveAgendaItems(row, agentCallId, agendaTopicNameToId);
        console.info(`[bubble-sync] resolved ${agendaItemIds.length} agenda item(s)`);

        if (runAgenda) {
          // Patch IDs and return so the next step (library_item) can pick them up
          patchRow(rows, agentCallId, { eidarix_agenda_item_ids: agendaItemIds }, libraryItemUrl);
          return { ok: true, eidarix_agenda_item_ids: agendaItemIds, bubble_event_id: null, bubble_library_item_id: null };
        }
      }
    }

    // ── Library item ────────────────────────────────────────────────────────
    if (runLib) {
      // UPDATE → CREATE auto-fallback: if the classifier said "update" but the
      // record no longer matches in Bubble (common when the URL/title drifts
      // between classification and sync), downgrade to CREATE so the user is
      // not stuck in the "Cannot sync" loop in ContentGateModal.
      let effectiveLibAction: string | null = libAction;
      let existingLibIdForUpdate: string | null = null;
      if (libAction === "update") {
        const matchSearch = (lp.match_search ?? {}) as Record<string, string>;
        existingLibIdForUpdate = await findLibraryItem(matchSearch);
        if (!existingLibIdForUpdate) {
          console.warn(
            "[bubble-sync] libraryitem UPDATE match_search returned nothing — falling back to CREATE for %s",
            JSON.stringify(matchSearch),
          );
          smetric("patch_fallback_to_create", { entity: "libraryitem", agent_call_id: agentCallId, match_search: matchSearch });
          effectiveLibAction = "create";
        }
      }

      if (effectiveLibAction === "create") {
        // Topic IDs for library item: union of agenda item topics + doc extraction topics
        const agendaTopicNames = getAgendaTopicNames(row);
        const libTopicNamesSet = new Set([...agendaTopicNames, ...lpTopicNames]);
        const libTopicIds = libTopicNamesSet.size
          ? (await resolveTopicIds(Array.from(libTopicNamesSet))).ids
          : topicIds;

        // Extract fields — support both new Bubble display names and old underscore keys
        const title = String(lpFieldIds["Name"] ?? lpFieldIds["name_text"] ?? lp.title ?? "").trim();
        const url = String(lpFieldIds["URL"] ?? lpFieldIds["url_text"] ?? lp.url ?? "").trim();
        const summary = String(lpFieldIds["summary"] ?? lpFieldIds["description_text"] ?? "").trim() || undefined;

        // Date priority: top-level event_start_date_time → event_preview.start_datetime
        //   → field_ids.date_date (ISO, authoritative — this is what the modal renders in
        //   the Date row of the field table) → field_ids.date (human string fallback,
        //   often doc_extraction.date_published which is wrong for Agenda/RFC/Effective
        //   library items where the meeting date, not publication date, belongs).
        let date = parseDate(String(row.event_start_date_time ?? "").slice(0, 10));
        if (!date) date = parseDate(String(ep.start_datetime ?? "").slice(0, 10));
        if (!date) date = parseDate(String(lpFieldIds["date_date"] ?? lpFieldIds["date"] ?? ""));

        const typeName = String(lp.type ?? "Agenda & Materials");
        const typeId = await resolveLibraryItemTypeId(typeName);

        const payload: Record<string, unknown> = {
          title,
          alert_id: agentCallId,
          space_id: CONTENT_SPACE_ID,
          chronicle_topics: libTopicIds,
        };
        if (agendaItemIds.length) payload.agenda_items = agendaItemIds;
        if (date) { payload.date = date; payload.date_display = "Full date"; }
        if (summary) payload.summary = summary;
        if (url && url.toUpperCase() !== "N/A") payload.url = url;
        if (typeId) payload.type = typeId;
        if (orgIds.length) payload.organizations = orgIds;

        console.info("[bubble-sync] CREATE libraryitem via wf/create-library-item/");
        const result = await eidarixWfPost("create-library-item/", payload);
        bubbleLibraryItemId = String(result.bubble_id ?? result.id ?? result._id ?? "").trim() || null;
        if (bubbleLibraryItemId) console.info("[bubble-sync] created libraryitem", bubbleLibraryItemId);
        else console.warn("[bubble-sync] create-library-item returned no id:", result);

      } else if (effectiveLibAction === "update") {
        // existingLibIdForUpdate was already resolved above
        const existingLibId = existingLibIdForUpdate!;
        bubbleLibraryItemId = existingLibId;
        // Snapshot BEFORE PATCH so the pre-overwrite `Topics - dt` value is
        // recoverable from CloudWatch.
        await snapshotBubbleRecord("libraryitem", existingLibId);
        // PATCH chronicle topics onto existing record (trimmed payload — no overwriting core fields)
        const patchRes = await fetch(`${OBJ_BASE}/libraryitem/${existingLibId}`, {
          method: "PATCH",
          headers: {
            Authorization: `Bearer ${await getBubbleKey()}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ "Topics - dt": topicIds }),
        });
        if (!patchRes.ok) {
          const body = await patchRes.text();
          console.warn("[bubble-sync] libraryitem PATCH failed:", patchRes.status, body.slice(0, 300));
          smetric("patch_failed", { entity: "libraryitem", id: existingLibId, status: patchRes.status });
        } else {
          console.info("[bubble-sync] updated libraryitem", existingLibId);
          // Post-PATCH snapshot — closes the before/after audit pair.
          await snapshotBubbleRecord("libraryitem", existingLibId, OBJ_BASE, "post");
        }
      }
    }

    // ── Calendar item ────────────────────────────────────────────────────────
    if (runEvent) {
      const r = row as Record<string, unknown>;
      const startDt = toUtcIso(String(ep.start_datetime || r.event_start_date_time || r.event_start_date_time_et || ""));
      const endDt = toUtcIso(String(ep.end_datetime || r.event_end_date_time || r.event_end_date_time_et || ""));
      const locationUrl = String(ep.url ?? "").trim() || null;

      // Event topics: union of doc-extraction topics + all agenda item topics
      const agendaTopicNames = getAgendaTopicNames(row);
      let eventTopicIds = [...topicIds];
      if (agendaTopicNames.length) {
        const extra = await resolveTopicIds(agendaTopicNames);
        eventTopicIds = Array.from(new Set([...eventTopicIds, ...extra.ids]));
      }
      if (!eventTopicIds.length) {
        const fallbackId = await getEmptyTopicId();
        if (fallbackId) eventTopicIds = [fallbackId];
      }

      // UPDATE → CREATE auto-fallback (mirrors the library item fix above):
      // if the classifier said "update" but match_search no longer resolves a
      // record in Bubble, downgrade to CREATE so the modal does not block.
      let effectiveEventAction: string | null = eventAction;
      let existingEventIdForUpdate: string | null = null;
      if (eventAction === "update") {
        const matchSearchProbe = { ...(ep.match_search ?? {}) } as Record<string, string>;
        if (!matchSearchProbe.date) {
          const rawDate = String(r.event_start_date_time ?? r.event_start_date_time_et ?? "").trim();
          if (rawDate && rawDate.toUpperCase() !== "N/A") matchSearchProbe.date = rawDate.slice(0, 10);
        }
        existingEventIdForUpdate = await findCalendarItem(matchSearchProbe);
        if (!existingEventIdForUpdate) {
          console.warn(
            "[bubble-sync] calendaritem UPDATE match_search returned nothing — falling back to CREATE for %s",
            JSON.stringify(matchSearchProbe),
          );
          smetric("patch_fallback_to_create", { entity: "calendaritem", agent_call_id: agentCallId, match_search: matchSearchProbe });
          effectiveEventAction = "create";
        }
      }

      if (effectiveEventAction === "create") {
        const calTypeId = await resolveCalendarItemTypeId("Meeting");
        const isFullDay = String(row.event_is_full_day ?? ep.is_full_day ?? "").trim() === "Full Day";
        const timeFields = computeEventTimeFields(startDt, endDt, isFullDay);

        // Use Bubble Data API directly — field names are display names (see bubble_api_reference.md)
        const eventPayload: Record<string, unknown> = {
          "Space": CONTENT_SPACE_ID,
          "Topics - dt": eventTopicIds,
          "has topic": eventTopicIds.length > 0,
          "Timezone Code": "America/New_York",
          "Eiderix Ref": agentCallId,
          ...timeFields,
        };
        // Canonical event title: `<Org Short Name> | <topics joined by `;`> |  <Meeting|Last comment date>`
        // Matches the pattern we see on existing Bubble events (sample pulled
        // 2026-11-20): short name comes from the Bubble organization record's
        // `Short Name` field (already includes "NAIC " prefix where applicable),
        // topics are joined by a bare `;` (no space), and the final segment is
        // "Meeting" for meeting/materials/agenda alerts or "Last comment date"
        // for Request for Comment alerts. Falls back to the classifier's
        // `ep.title` when we can't resolve a short name.
        const evTitle = await buildCanonicalEventTitle(ep, row, agendaTopicNames, topicNameToId);
        if (evTitle && evTitle.toUpperCase() !== "N/A") {
          eventPayload["title"] = evTitle;
          eventPayload["name for search"] = evTitle.toLowerCase();
        }
        const evDescription = String(row.alert_description ?? "").trim();
        if (evDescription && evDescription.toUpperCase() !== "N/A") eventPayload["event description"] = evDescription;
        if (startDt) eventPayload["date"] = startDt;
        if (endDt) eventPayload["End time"] = endDt;
        if (calTypeId) eventPayload["type"] = calTypeId;
        if (orgIds.length) eventPayload["Orgs "] = orgIds;
        if (agendaItemIds.length) eventPayload["attached agenda items"] = agendaItemIds;
        // Multi-doc: event Agenda = union of every sibling's stamped lib id.
        // Falls back to the scalar when the group has only one lib id.
        if (bubbleLibraryItemIds.length) eventPayload["Agenda"] = bubbleLibraryItemIds;
        else if (bubbleLibraryItemId) eventPayload["Agenda"] = [bubbleLibraryItemId];
        if (locationUrl && locationUrl.toUpperCase() !== "N/A") eventPayload["location"] = locationUrl;

        console.info("[bubble-sync] CREATE calendaritem via Data API", JSON.stringify(eventPayload));
        const createRes = await fetch(`${OBJ_VERSIONED}/calendaritem`, {
          method: "POST",
          headers: { Authorization: `Bearer ${await getBubbleKey()}`, "Content-Type": "application/json" },
          body: JSON.stringify(eventPayload),
          signal: AbortSignal.timeout(30_000),
        });
        const createData = await createRes.json() as { status: string; id?: string };
        if (createData.status !== "success" || !createData.id) {
          throw new Error(`Bubble create calendaritem failed: ${JSON.stringify(createData)}`);
        }
        bubbleEventId = createData.id;
        console.info("[bubble-sync] created calendaritem", bubbleEventId);

      } else if (effectiveEventAction === "update") {
        // existingEventIdForUpdate was already resolved above
        const existingEventId = existingEventIdForUpdate!;
        // PATCH only the linking fields — datetime/type/orgs already on the record
        const updatePayload: Record<string, unknown> = {
          "Topics - dt": eventTopicIds,
          "Eiderix Ref": agentCallId,
        };
        if (agendaItemIds.length) updatePayload["attached agenda items"] = agendaItemIds;
        // Multi-doc: event Agenda = union of every sibling's stamped lib id.
        if (bubbleLibraryItemIds.length) updatePayload["Agenda"] = bubbleLibraryItemIds;
        else if (bubbleLibraryItemId) updatePayload["Agenda"] = [bubbleLibraryItemId];

        // Snapshot BEFORE the PATCH so the overwritten field values are
        // recoverable from CloudWatch. PATCH replaces each listed field
        // wholesale — without this, any prior user-curated data is lost.
        await snapshotBubbleRecord("calendaritem", existingEventId, OBJ_VERSIONED);
        console.info("[bubble-sync] UPDATE calendaritem via Data API PATCH", existingEventId, JSON.stringify(updatePayload));
        const patchRes = await fetch(`${OBJ_VERSIONED}/calendaritem/${existingEventId}`, {
          method: "PATCH",
          headers: { Authorization: `Bearer ${await getBubbleKey()}`, "Content-Type": "application/json" },
          body: JSON.stringify(updatePayload),
          signal: AbortSignal.timeout(30_000),
        });
        if (!patchRes.ok) {
          const errText = await patchRes.text();
          throw new Error(`Bubble PATCH calendaritem ${patchRes.status}: ${errText.slice(0, 300)}`);
        }
        bubbleEventId = existingEventId;
        console.info("[bubble-sync] updated calendaritem", bubbleEventId);
        // Post-PATCH snapshot — closes the before/after audit pair.
        await snapshotBubbleRecord("calendaritem", existingEventId, OBJ_VERSIONED, "post");
      }
    }

    // Patch the in-memory row with results; caller saves rows to S3
    const patchFields: Record<string, unknown> = {};
    if (action === "all") patchFields.bubble_sync_status = "synced";
    if (bubbleEventId) patchFields.bubble_event_id = bubbleEventId;
    if (bubbleLibraryItemId && runLib) patchFields.bubble_library_item_id = bubbleLibraryItemId;
    if (agendaItemIds.length) patchFields.eidarix_agenda_item_ids = agendaItemIds;
    if (Object.keys(patchFields).length) patchRow(rows, agentCallId, patchFields, libraryItemUrl);

    return {
      ok: true,
      bubble_event_id: bubbleEventId,
      bubble_library_item_id: bubbleLibraryItemId,
      eidarix_agenda_item_ids: agendaItemIds,
      bubble_sync_status: patchFields.bubble_sync_status as string | undefined,
    };

  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[bubble-sync] error for agent_call_id=${agentCallId} action=${action}:`, msg);
    patchRow(rows, agentCallId, { bubble_sync_status: "error", bubble_sync_error: msg }, libraryItemUrl);
    smetric("sync_error", { agent_call_id: agentCallId, action, error: msg });
    return { ok: false, error: msg };
  }
}

function patchRow(
  rows: Record<string, unknown>[],
  agentCallId: string,
  fields: Record<string, unknown>,
  libraryItemUrl?: string,
): void {
  // Sibling rows share `agent_call_id` but have distinct `library_item_url`.
  // Without the URL scope, publishing one sibling's library item would stamp
  // bubble_library_item_id (and sync_status → "synced") onto EVERY sibling,
  // making the modal's "✓ Complete" check fire on docs that haven't been
  // published yet. Pass libraryItemUrl to constrain the patch to the single
  // sibling being synced; omit it for cross-sibling fields (none today).
  for (const r of rows) {
    if (r.agent_call_id !== agentCallId) continue;
    if (libraryItemUrl !== undefined && r.library_item_url !== libraryItemUrl) continue;
    Object.assign(r, fields);
  }
}
