// backfill-chunks
// One-time helper: cuts every LONG thought saved before Level 7 into chunks,
// each with its own embedding. Each call handles a small batch; you call it in
// a loop from your Terminal until "remaining" reaches 0.
//
// It reads the thoughts_needing_chunks view from Step 1: thoughts over 2,000
// characters that have no chunks yet, BIGGEST FIRST, since those matter most if
// the run gets interrupted. Once a thought has chunks, it drops out of that view
// by itself. "offset" only counts thoughts that FAILED this run, so the next
// round steps past them instead of retrying them forever (same idea as
// backfill-embeddings from Level 6).
//
// Only callable with your service role key, so nobody holding your public key
// can run it and spend your OpenRouter credit.
// Deploy WITHOUT --no-verify-jwt: Supabase's key check is part of the protection.

import { saveThoughtChunksSafe } from "../_shared/thought-chunks.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

const DB_HEADERS = {
  "Content-Type": "application/json",
  "apikey": SERVICE_KEY,
  "Authorization": `Bearer ${SERVICE_KEY}`,
};

// Is the caller using a service_role key for THIS project? (Same check as
// backfill-embeddings.) Supabase verifies a JWT's signature before this code
// runs, so a forged key never gets this far; here we only read its label.
function isServiceCaller(req: Request): boolean {
  const auth = req.headers.get("Authorization") ?? "";
  if (!auth.startsWith("Bearer ")) return false;
  const token = auth.slice(7).trim();
  if (SERVICE_KEY && token === SERVICE_KEY) return true;
  try {
    const part = token.split(".")[1];
    if (!part) return false;
    const b64 = part.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(part.length / 4) * 4, "=");
    const claims = JSON.parse(atob(b64));
    const projectRef = new URL(SUPABASE_URL).hostname.split(".")[0];
    return claims.role === "service_role" && claims.ref === projectRef;
  } catch (_err) {
    return false;
  }
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// How many long thoughts still have no chunks.
async function countNeeding(): Promise<number> {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/thoughts_needing_chunks?select=id`, {
    method: "HEAD",
    headers: { ...DB_HEADERS, "Prefer": "count=exact" },
  });
  const range = res.headers.get("content-range") ?? "*/0"; // looks like "0-4/37"
  return Number(range.split("/")[1]) || 0;
}

Deno.serve(async (req) => {
  if (!isServiceCaller(req)) {
    return json({ error: "Not allowed. Use your service_role key." }, 401);
  }

  try {
    const body = await req.json().catch(() => ({}));

    // Dry run: just report how many thoughts need chunks. Writes nothing.
    if (body.dry_run === true) {
      return json({ needs_chunks: await countNeeding() });
    }

    // Small batches: one 50,000-character transcript is ~45 chunks, and each
    // chunk is its own embedding call. 2 at a time stays well inside the time
    // limit Supabase puts on a single function call.
    const batchSize = Math.min(Math.max(Number(body.batch_size) || 2, 1), 5);
    const offset = Math.max(Number(body.offset) || 0, 0);

    const listRes = await fetch(
      `${SUPABASE_URL}/rest/v1/thoughts_needing_chunks?select=id,chars` +
        `&order=chars.desc&offset=${offset}&limit=${batchSize}`,
      { headers: DB_HEADERS },
    );
    if (!listRes.ok) throw new Error(`Reading the list failed: ${listRes.status} ${await listRes.text()}`);
    const items: { id: string; chars: number }[] = await listRes.json();

    let chunked = 0;
    let failed = 0;
    for (const item of items) {
      // Fetch the full text of this one thought.
      const tRes = await fetch(
        `${SUPABASE_URL}/rest/v1/thoughts?select=content&id=eq.${encodeURIComponent(item.id)}`,
        { headers: DB_HEADERS },
      );
      const [row] = tRes.ok ? await tRes.json() : [];
      const pieces = row?.content
        ? await saveThoughtChunksSafe(item.id, row.content, "backfill-chunks", "summary")
        : 0;
      if (pieces > 0) {
        chunked++;
        console.log("Chunked thought", item.id, `(${item.chars} chars) into`, pieces, "pieces");
      } else {
        failed++;
      }
    }

    const offsetNext = offset + failed;
    const remaining = Math.max((await countNeeding()) - offsetNext, 0);

    return json({ processed: items.length, chunked, failed, offset_next: offsetNext, remaining });
  } catch (err) {
    console.error("backfill-chunks failed:", err);
    return json({ error: err instanceof Error ? err.message : String(err) }, 500);
  }
});
