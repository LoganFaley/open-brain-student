// backfill-links
// One-time helper: builds graph links for thoughts that were saved before
// auto-linking existed. Each call handles a small batch (default 3, because
// bigger batches can hit Supabase's worker limits and fail with a 546 error).
// You call it in a loop from your Terminal until "remaining" reaches 0.
//
// It walks through every thought that has an embedding, oldest first.
// A thought that already has a link (in either direction) is skipped.
//
// Only callable with your service role key, so nobody else can run it.
// Deploy WITHOUT --no-verify-jwt: Supabase's key check is part of the protection.

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

const DB_HEADERS = {
  "Content-Type": "application/json",
  "apikey": SERVICE_KEY,
  "Authorization": `Bearer ${SERVICE_KEY}`,
};

// Is the caller using a service_role key for THIS project?
// Two forms are accepted:
//  1) exactly the key Supabase gives this function, or
//  2) the service_role key from your dashboard (a "JWT"). Supabase checks a
//     JWT's signature before this code ever runs (this function is deployed
//     WITHOUT --no-verify-jwt), so a forged key never gets this far. Here we
//     only read its label: it must say role "service_role" and this project.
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

async function countWithEmbedding(): Promise<number> {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/thoughts?select=id&embedding=not.is.null`, {
    method: "HEAD",
    headers: { ...DB_HEADERS, "Prefer": "count=exact" },
  });
  const range = res.headers.get("content-range") ?? "*/0";
  return Number(range.split("/")[1]) || 0;
}

async function hasLinks(id: string): Promise<boolean> {
  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/thought_links?select=id&or=(source_thought_id.eq.${id},target_thought_id.eq.${id})&limit=1`,
    { headers: DB_HEADERS },
  );
  if (!res.ok) throw new Error(`Checking links failed: ${res.status} ${await res.text()}`);
  const rows = await res.json();
  return rows.length > 0;
}

// Returns how many links were saved for this thought.
async function linkOne(row: { id: string; user_id: string; embedding: unknown }): Promise<number> {
  const nRes = await fetch(`${SUPABASE_URL}/rest/v1/rpc/find_links_for_thought`, {
    method: "POST",
    headers: DB_HEADERS,
    body: JSON.stringify({
      source_id: row.id,
      source_embedding: row.embedding,
      p_user_id: row.user_id,
      match_threshold: 0.5,
      match_count: 5,
    }),
  });
  if (!nRes.ok) throw new Error(`find_links_for_thought failed: ${nRes.status} ${await nRes.text()}`);
  const neighbors: { target_id: string; similarity: number }[] = await nRes.json();

  let saved = 0;
  for (const n of neighbors) {
    // Each link saved on its own; 409 means it already exists (either direction), which is fine.
    const linkRes = await fetch(`${SUPABASE_URL}/rest/v1/thought_links`, {
      method: "POST",
      headers: { ...DB_HEADERS, "Prefer": "return=minimal" },
      body: JSON.stringify({
        source_thought_id: row.id,
        target_thought_id: n.target_id,
        user_id: row.user_id,
        similarity_score: n.similarity,
        link_type: "semantic",
      }),
    });
    if (linkRes.ok) saved++;
    else if (linkRes.status !== 409) {
      console.error("Saving a link failed:", linkRes.status, await linkRes.text());
    }
  }
  return saved;
}

Deno.serve(async (req) => {
  if (!isServiceCaller(req)) {
    return json({ error: "Not allowed. Use your service_role key." }, 401);
  }

  try {
    const body = await req.json().catch(() => ({}));
    const batchSize = Math.min(Math.max(Number(body.batch_size) || 3, 1), 10);
    const offset = Math.max(Number(body.offset) || 0, 0);

    const listRes = await fetch(
      `${SUPABASE_URL}/rest/v1/thoughts?select=id,user_id,embedding&embedding=not.is.null` +
        `&order=created_at.asc,id.asc&offset=${offset}&limit=${batchSize}`,
      { headers: DB_HEADERS },
    );
    if (!listRes.ok) throw new Error(`Reading thoughts failed: ${listRes.status} ${await listRes.text()}`);
    const rows: { id: string; user_id: string | null; embedding: unknown }[] = await listRes.json();

    let linked = 0;
    let alreadyDone = 0;
    let failed = 0;
    for (const row of rows) {
      try {
        if (!row.user_id) { failed++; continue; }
        if (await hasLinks(row.id)) { alreadyDone++; continue; }
        linked += await linkOne(row as { id: string; user_id: string; embedding: unknown });
      } catch (err) {
        console.error("Thought", row.id, "failed:", err);
        failed++;
      }
    }

    const offsetNext = offset + rows.length;
    const remaining = rows.length === 0 ? 0 : Math.max((await countWithEmbedding()) - offsetNext, 0);

    return json({
      processed: rows.length,
      linked,
      already_done: alreadyDone,
      failed,
      offset_next: offsetNext,
      remaining,
    });
  } catch (err) {
    console.error("backfill-links failed:", err);
    return json({ error: err instanceof Error ? err.message : String(err) }, 500);
  }
});
