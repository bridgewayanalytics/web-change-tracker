import { NextRequest, NextResponse } from "next/server";
import { S3Client, GetObjectCommand, PutObjectCommand, HeadObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { createHash } from "crypto";
import { bustDocExtractionsCache } from "@/lib/doc-extractions-cache";
import { patchJsonlRows } from "@/lib/patch-jsonl";
import { getChatkitApiKey } from "@/lib/chatkit-api-key";

export const dynamic = "force-dynamic";

const BUCKET = process.env.BUBBLE_ARTIFACT_BUCKET ?? "";
const DOC_KEY = "alerts/document_extractions_table.jsonl";
const CHATKIT_API_URL =
  process.env.CHATKIT_API_URL ?? "https://chat-api.bridgewayanalytics.com";

let s3: S3Client | null = null;
function getS3() {
  if (!s3) s3 = new S3Client({ region: process.env.AWS_REGION ?? "us-east-1" });
  return s3;
}

// NAIC's CDN WAF returns 403 for python-requests / httpx / most browser UAs.
// Plain curl UA is one of the few that passes through — the ChatKit backend's
// Python httpx client gets blocked, which is why we proxy via S3.
const FETCH_UA = "curl/8.5.0";

// Download a remote document, cache it in S3, and return a presigned GET URL.
// Cache key: ingest-cache/<sha256(url)>/<filename>. Head-check first so re-approvals
// don't re-download. Throws with a descriptive error on any non-2xx so the route
// can surface it to the client as a 502.
async function proxyRemoteUrlToS3(url: string, filename: string): Promise<string> {
  const urlHash = createHash("sha256").update(url).digest("hex").slice(0, 16);
  // Agent titles can be long descriptive paragraphs; keep S3 key under the 1024-byte
  // limit and readable. Prefer the URL's own basename when the title is suspiciously long.
  const rawName = (filename || "").trim();
  const urlBase = url.split("?")[0].split("/").pop() || "document.pdf";
  const chosen = rawName && rawName.length <= 120 ? rawName : urlBase;
  const safeName = chosen.replace(/[^\w.-]+/g, "_").slice(0, 120) || "document.pdf";
  const key = `ingest-cache/${urlHash}/${safeName}`;

  // Skip re-download if we already have it
  let needUpload = true;
  try {
    await getS3().send(new HeadObjectCommand({ Bucket: BUCKET, Key: key }));
    needUpload = false;
  } catch { /* 404 — need to fetch */ }

  if (needUpload) {
    const resp = await fetch(url, { headers: { "User-Agent": FETCH_UA } });
    if (!resp.ok) {
      throw new Error(`Failed to fetch document URL (HTTP ${resp.status}): ${url}`);
    }
    const buf = Buffer.from(await resp.arrayBuffer());
    const contentType = resp.headers.get("content-type") || "application/octet-stream";
    await getS3().send(new PutObjectCommand({
      Bucket: BUCKET,
      Key: key,
      Body: buf,
      ContentType: contentType,
    }));
  }

  return await getSignedUrl(getS3(), new GetObjectCommand({ Bucket: BUCKET, Key: key }), { expiresIn: 1800 });
}

// POST /api/ingest/approve-document
// Allowed destination namespaces — these are the names the ChatKit ingest
// endpoint actually accepts AND the names the art-newsreel-generation chat
// searches at query time. Backend confirmed 2026-11-30: the earlier
// newsreel-document-upload.md §4 (naic-guidelines / art-chronicles etc.)
// was stale (from June, corrected Nov 20). Only the names below exist as
// real collections.
// Dropped from the pre-11-24 list: `bridgeway-sharepoint` and `art-state-system`
// (not searched by this chat, per backend reply on 2026-11-30).
const ALLOWED_NAMESPACES = new Set([
  "newsreel-generation:ART",
  "naic-proceedings",
  "ba:NAIC Guidelines",
  "ba:International Guidelines",
  "ba:Rating Agencies",
  "ba:chronicles",
  "ba:newsreels",
]);
const DEFAULT_NAMESPACE = "newsreel-generation:ART";

// Body: { agent_call_id: string, library_item_url: string, namespace?: string }
// Calls ingest-document API, then patches the doc extraction row to "approved".
export async function POST(request: NextRequest) {
  try {
    const body = await request.json() as { agent_call_id?: string; library_item_url?: string; namespace?: string };
    const { agent_call_id, library_item_url } = body;
    const namespace = (body.namespace && body.namespace.trim()) || DEFAULT_NAMESPACE;
    if (!agent_call_id || !library_item_url) {
      return NextResponse.json({ error: "agent_call_id and library_item_url required" }, { status: 400 });
    }
    if (!ALLOWED_NAMESPACES.has(namespace)) {
      return NextResponse.json({ error: `unknown namespace: ${namespace}` }, { status: 400 });
    }

    // Find the sibling row to get library_item_title, manual_doc_s3_key, and the
    // existing `namespace_ingests` dict (so we can merge, not clobber, when the
    // same row has been pushed to multiple destinations). MUST match on both
    // agent_call_id AND library_item_url — matching only on call_id grabs the
    // first sibling (which may be a completely different document than the one
    // the user clicked). Caused 2026-12-01 bug where every doc in call 637696a9
    // got sent to the backend with the title of the first sibling.
    const resp = await getS3().send(new GetObjectCommand({ Bucket: BUCKET, Key: DOC_KEY }));
    const text = (await resp.Body?.transformToString()) ?? "";
    let library_item_title = "";
    let manual_doc_s3_key = "";
    let current_namespace_ingests: Record<string, unknown> = {};
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const row = JSON.parse(trimmed) as Record<string, unknown>;
        if (row.agent_call_id === agent_call_id && row.library_item_url === library_item_url) {
          library_item_title = String(row.library_item_title ?? "");
          manual_doc_s3_key = String(row.manual_doc_s3_key ?? "");
          const ni = row.namespace_ingests;
          if (ni && typeof ni === "object" && !Array.isArray(ni)) {
            current_namespace_ingests = ni as Record<string, unknown>;
          }
          break;
        }
      } catch { continue; }
    }

    const apiKey = await getChatkitApiKey();
    if (!apiKey) {
      return NextResponse.json({ error: "CHATKIT_INTERNAL_API_KEY not configured" }, { status: 500 });
    }

    // Resolve the URL to send the ingest API. ChatKit's httpx client gets 403 from
    // naic.org's WAF, so we download the file ourselves (with a UA naic.org accepts)
    // and stash it in S3, then hand ChatKit a presigned GET URL — ingest-cache keyed
    // by url hash so re-approvals skip the re-download.
    let ingestUrl: string;
    try {
      if (manual_doc_s3_key) {
        ingestUrl = await getSignedUrl(
          getS3(),
          new GetObjectCommand({ Bucket: BUCKET, Key: manual_doc_s3_key }),
          { expiresIn: 1800 },
        );
      } else {
        ingestUrl = await proxyRemoteUrlToS3(library_item_url, library_item_title);
      }
    } catch (fetchErr) {
      const msg = fetchErr instanceof Error ? fetchErr.message : String(fetchErr);
      console.error("[/api/ingest/approve-document] proxy fetch failed:", msg);
      return NextResponse.json({ error: msg }, { status: 502 });
    }

    const formData = new FormData();
    formData.append("namespace", namespace);
    formData.append("filename", library_item_title || library_item_url || manual_doc_s3_key);
    formData.append("url", ingestUrl);

    const ingestResp = await fetch(
      `${CHATKIT_API_URL}/internal/documents/ingest`,
      {
        method: "POST",
        headers: { "x-api-key": apiKey },
        body: formData,
      }
    );
    const ingestBody = await ingestResp.json().catch(() => ({})) as Record<string, unknown>;

    if (!ingestResp.ok) {
      console.error("[/api/ingest/approve-document] ingest API error", ingestResp.status, ingestBody);
      return NextResponse.json(
        {
          error: String(ingestBody.error ?? ingestBody.message ?? `Upstream ingest API returned ${ingestResp.status}`),
          upstream_status: ingestResp.status,
          upstream_body: ingestBody,
        },
        { status: 502 },
      );
    }

    // Response contract (per backend, 2026-12-02):
    //   status: "processing" — new document queued for indexing
    //   status: "ready"      — same content already indexed in this namespace
    //   status: "duplicate"  — same content already indexed in a DIFFERENT namespace;
    //                          backend leaves it where it was and returns
    //                          { namespace, document_id, title, detail }
    // We must treat "duplicate" as "not added here" — the user asked for ns A but
    // the doc sits in ns B. The row flag below gates on it, and the client surfaces
    // it in the dropdown as "Already in <other ns>" instead of ✓ Added.
    const ingestStatus = String(ingestBody.status ?? "processing");
    const isDuplicate = ingestStatus === "duplicate";

    // Audit log per submission so the next backend trace is fast (they asked for
    // this in the 2026-12-02 reply — their request logs are 7-day, ours aren't).
    console.info(
      "[/api/ingest/approve-document] OK",
      JSON.stringify({
        agent_call_id,
        library_item_url,
        requested_namespace: namespace,
        ingest_status: ingestStatus,
        document_id: ingestBody.document_id ?? null,
        existing_namespace: isDuplicate ? ingestBody.namespace : null,
      }),
    );

    // Stamp per-namespace ingest history on the row so the modal can re-seed
    // the dropdown's ✓ Added indicator on close/reopen for non-primary
    // destinations (NAIC Guidelines etc.). `ingest_status: "approved"` still
    // only tracks the primary newsreel-generation:ART destination so the
    // AlertsTable "✓ Complete" badge keeps its original meaning. Both skipped
    // on duplicate (backend left the content in another namespace).
    if (!isDuplicate) {
      const next_namespace_ingests: Record<string, unknown> = { ...current_namespace_ingests };
      next_namespace_ingests[namespace] = {
        document_id: ingestBody.document_id ?? null,
        ingested_at: new Date().toISOString(),
        status: ingestStatus, // "processing" or "ready"
      };
      const patchFields: Record<string, unknown> = { namespace_ingests: next_namespace_ingests };
      if (namespace === "newsreel-generation:ART") patchFields.ingest_status = "approved";
      await patchJsonlRows(
        getS3(), BUCKET, DOC_KEY,
        { agent_call_id, library_item_url },
        patchFields,
      );
      bustDocExtractionsCache();
    }

    return NextResponse.json({
      ok: true,
      status: ingestStatus,
      document_id: ingestBody.document_id,
      // Only present when status === "duplicate" — the namespace + title + id
      // of the pre-existing copy the backend decided not to touch.
      existing_namespace: isDuplicate ? ingestBody.namespace : undefined,
      existing_title: isDuplicate ? ingestBody.title : undefined,
      detail: isDuplicate ? ingestBody.detail : undefined,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[/api/ingest/approve-document]", msg);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
