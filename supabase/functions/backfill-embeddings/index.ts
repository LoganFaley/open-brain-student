// backfill-embeddings
// One-time helper: gives an embedding to every thought that was saved before
// embeddings existed. Each call handles a small batch; you call it in a loop
// from your Terminal until "remaining" reaches 0.
//
// How it pages through thoughts without skipping any: it always takes the
// OLDEST thoughts that still have no embedding. Once a thought gets one, it
// drops out of that list by itself. "offset" only counts thoughts that FAILED
// this run, so the next round steps past them instead of retrying them forever.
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

// How many thoughts still have no embedding.
async function countMissing(): Promise<number> {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/thoughts?select=id&embedding=is.null`, {
    method: "HEAD",
    headers: { ...DB_HEADERS, "Prefer": "count=exact" },
  });
  const range = res.headers.get("content-range") ?? "*/0"; // looks like "0-4/37"
  return Number(range.split("/")[1]) || 0;
}

async function embedOne(id: string, content: string): Promise<boolean> {
  const embRes = await fetch(`${SUPABASE_URL}/functions/v1/generate-embedding`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Authorization": `Bearer ${SERVICE_KEY}` },
    body: JSON.stringify({ text: content }),
  });
  const { embedding, error } = await embRes.json();
  if (!embedding) {
    console.error("No embedding for", id, "-", error ?? embRes.status);
    return false;
  }
  const upd = await fetch(`${SUPABASE_URL}/rest/v1/thoughts?id=eq.${id}`, {
    method: "PATCH",
    headers: { ...DB_HEADERS, "Prefer": "return=minimal" },
    body: JSON.stringify({ embedding }),
  });
  if (!upd.ok) {
    console.error("Saving embedding failed for", id, upd.status, await upd.text());
    return false;
  }
  return true;
}

Deno.serve(async (req) => {
  if (!isServiceCaller(req)) {
    return json({ error: "Not allowed. Use your service_role key." }, 401);
  }

  try {
    const body = await req.json().catch(() => ({}));
    const batchSize = Math.min(Math.max(Number(body.batch_size) || 5, 1), 20);
    const offset = Math.max(Number(body.offset) || 0, 0);

    const listRes = await fetch(
      `${SUPABASE_URL}/rest/v1/thoughts?select=id,content&embedding=is.null` +
        `&order=created_at.asc&offset=${offset}&limit=${batchSize}`,
      { headers: DB_HEADERS },
    );
    if (!listRes.ok) throw new Error(`Reading thoughts failed: ${listRes.status} ${await listRes.text()}`);
    const rows: { id: string; content: string }[] = await listRes.json();

    let embedded = 0;
    let failed = 0;
    for (const row of rows) {
      try {
        if (String(row.content ?? "").trim() && (await embedOne(row.id, row.content))) embedded++;
        else failed++;
      } catch (err) {
        console.error("Thought", row.id, "failed:", err);
        failed++;
      }
    }

    const offsetNext = offset + failed;
    const remaining = Math.max((await countMissing()) - offsetNext, 0);

    return json({ processed: rows.length, embedded, failed, offset_next: offsetNext, remaining });
  } catch (err) {
    console.error("backfill-embeddings failed:", err);
    return json({ error: err instanceof Error ? err.message : String(err) }, 500);
  }
});
