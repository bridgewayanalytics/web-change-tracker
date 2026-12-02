import { NextResponse } from "next/server";
import { listDraftKeys } from "@/lib/content-gate-drafts";

export const dynamic = "force-dynamic";

// GET /api/content-gate/drafts
// Returns composite keys `"${agent_call_id}::${slug}"` (slug is the 16-char
// sha256 prefix of `library_item_url`, or `__no_url__` for siblings with no URL).
// Used by AlertsTable to show the "Editing" badge per-sibling rather than
// per-call. Cached server-side for 30s.
export async function GET() {
  try {
    const keys = await listDraftKeys();
    return NextResponse.json({ draft_keys: Array.from(keys) });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[/api/content-gate/drafts GET]", msg);
    return NextResponse.json({ error: msg, draft_keys: [] }, { status: 500 });
  }
}
