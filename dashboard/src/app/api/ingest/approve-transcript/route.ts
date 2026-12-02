import { NextRequest, NextResponse } from "next/server";
import { S3Client, GetObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { bustAlertsCache } from "@/lib/alerts-cache";
import { patchJsonlRows } from "@/lib/patch-jsonl";
import { getChatkitApiKey } from "@/lib/chatkit-api-key";

export const dynamic = "force-dynamic";

const BUCKET = process.env.BUBBLE_ARTIFACT_BUCKET ?? "";
const ALERTS_KEY = "alerts/alerts_table.jsonl";
const CHATKIT_API_URL =
  process.env.CHATKIT_API_URL ?? "https://chat-api.bridgewayanalytics.com";

let s3: S3Client | null = null;
function getS3() {
  if (!s3) s3 = new S3Client({ region: process.env.AWS_REGION ?? "us-east-1" });
  return s3;
}

// Allowed destination namespaces — must stay in lockstep with
// approve-document/route.ts::ALLOWED_NAMESPACES. Backend confirmed the live
// chat config on 2026-11-30.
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

// POST /api/ingest/approve-transcript
// Body: { agent_call_id: string, namespace?: string }
// Generates a presigned URL for the transcript txt file and submits it to the
// requested knowledge-base namespace, then patches the alert row to "approved".
export async function POST(request: NextRequest) {
  try {
    const body = await request.json() as { agent_call_id?: string; namespace?: string };
    const { agent_call_id } = body;
    const namespace = (body.namespace && body.namespace.trim()) || DEFAULT_NAMESPACE;
    if (!agent_call_id) {
      return NextResponse.json({ error: "agent_call_id required" }, { status: 400 });
    }
    if (!ALLOWED_NAMESPACES.has(namespace)) {
      return NextResponse.json({ error: `unknown namespace: ${namespace}` }, { status: 400 });
    }

    // Find the row to get transcript_s3_key AND the existing namespace_ingests
    // dict so a multi-destination push doesn't clobber prior stamps.
    const resp = await getS3().send(new GetObjectCommand({ Bucket: BUCKET, Key: ALERTS_KEY }));
    const text = (await resp.Body?.transformToString()) ?? "";
    let transcript_s3_key: string | null = null;
    let current_namespace_ingests: Record<string, unknown> = {};
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const row = JSON.parse(trimmed) as Record<string, unknown>;
        if (row.agent_call_id === agent_call_id) {
          transcript_s3_key =
            (row.transcript_s3_key as string) ||
            (row.manual_transcript_s3_key as string) ||
            null;
          const ni = row.namespace_ingests;
          if (ni && typeof ni === "object" && !Array.isArray(ni)) {
            current_namespace_ingests = ni as Record<string, unknown>;
          }
          break;
        }
      } catch { continue; }
    }
    if (!transcript_s3_key) {
      return NextResponse.json({ error: "No transcript_s3_key found for this agent_call_id" }, { status: 404 });
    }

    // Generate presigned URL for the transcript txt file (1 hour expiry)
    const presignedUrl = await getSignedUrl(
      getS3(),
      new GetObjectCommand({ Bucket: BUCKET, Key: transcript_s3_key }),
      { expiresIn: 3600 }
    );

    const filename = transcript_s3_key.split("/").pop() || "transcript.txt";

    const apiKey = await getChatkitApiKey();
    if (!apiKey) {
      return NextResponse.json({ error: "CHATKIT_INTERNAL_API_KEY not configured" }, { status: 500 });
    }

    const ingestResp = await fetch(
      `${CHATKIT_API_URL}/internal/documents/ingest`,
      {
        method: "POST",
        headers: { "x-api-key": apiKey },
        body: new URLSearchParams({
          namespace,
          filename,
          url: presignedUrl,
        }),
      }
    );
    const ingestBody = await ingestResp.json().catch(() => ({})) as Record<string, unknown>;

    if (!ingestResp.ok) {
      console.error("[/api/ingest/approve-transcript] ingest API error", ingestResp.status, ingestBody);
      return NextResponse.json(
        {
          error: String(ingestBody.error ?? ingestBody.message ?? `Upstream ingest API returned ${ingestResp.status}`),
          upstream_status: ingestResp.status,
          upstream_body: ingestBody,
        },
        { status: 502 },
      );
    }

    // See approve-document for the processing / ready / duplicate contract.
    const ingestStatus = String(ingestBody.status ?? "processing");
    const isDuplicate = ingestStatus === "duplicate";

    console.info(
      "[/api/ingest/approve-transcript] OK",
      JSON.stringify({
        agent_call_id,
        requested_namespace: namespace,
        ingest_status: ingestStatus,
        document_id: ingestBody.document_id ?? null,
        existing_namespace: isDuplicate ? ingestBody.namespace : null,
      }),
    );

    if (!isDuplicate) {
      const next_namespace_ingests: Record<string, unknown> = { ...current_namespace_ingests };
      next_namespace_ingests[namespace] = {
        document_id: ingestBody.document_id ?? null,
        ingested_at: new Date().toISOString(),
        status: ingestStatus,
      };
      const patchFields: Record<string, unknown> = { namespace_ingests: next_namespace_ingests };
      if (namespace === "newsreel-generation:ART") patchFields.ingest_status = "approved";
      await patchJsonlRows(getS3(), BUCKET, ALERTS_KEY, { agent_call_id }, patchFields);
      bustAlertsCache();
    }

    return NextResponse.json({
      ok: true,
      status: ingestStatus,
      document_id: ingestBody.document_id,
      existing_namespace: isDuplicate ? ingestBody.namespace : undefined,
      existing_title: isDuplicate ? ingestBody.title : undefined,
      detail: isDuplicate ? ingestBody.detail : undefined,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[/api/ingest/approve-transcript]", msg);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
