import { NextRequest, NextResponse } from "next/server";
import { S3Client } from "@aws-sdk/client-s3";
import { bustAlertsCache } from "@/lib/alerts-cache";
import { patchJsonlRows } from "@/lib/patch-jsonl";

export const dynamic = "force-dynamic";

const BUCKET = process.env.BUBBLE_ARTIFACT_BUCKET ?? "web-change-tracker-prod-artifacts-815039343351";
const ALERTS_KEY = "alerts/alerts_table.jsonl";

let s3: S3Client | null = null;
function getS3() {
  if (!s3) s3 = new S3Client({ region: process.env.AWS_REGION ?? "us-east-1" });
  return s3;
}

// PATCH /api/alerts/patch-row
// Body: { agent_call_id: string, library_item_url?: string, fields: Record<string, unknown> }
// - agent_call_id alone: patches every sibling sharing the call. Appropriate for
//   fields that are genuinely shared across siblings (bubble_event_id, bubble_sync_status).
// - agent_call_id + library_item_url: patches exactly the one sibling row. Required
//   for per-row state like alert_type (Mark irrelevant / Mark relevant) and the
//   library_item_url-scoped parts of a Content Gate publish.
export async function PATCH(request: NextRequest) {
  try {
    const body = await request.json() as {
      agent_call_id?: string;
      library_item_url?: string | null;
      fields?: Record<string, unknown>;
    };
    const { agent_call_id, library_item_url, fields } = body;

    if (!agent_call_id) {
      return NextResponse.json({ error: "agent_call_id required" }, { status: 400 });
    }
    if (!fields || typeof fields !== "object" || Array.isArray(fields)) {
      return NextResponse.json({ error: "fields object required" }, { status: 400 });
    }

    const matchFields: Record<string, unknown> = { agent_call_id };
    if (library_item_url !== undefined && library_item_url !== null) {
      matchFields.library_item_url = library_item_url;
    }

    const patched = await patchJsonlRows(
      getS3(), BUCKET, ALERTS_KEY,
      matchFields,
      fields,
    );

    bustAlertsCache();

    return NextResponse.json({ ok: true, patched });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[/api/alerts/patch-row PATCH]", msg);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
