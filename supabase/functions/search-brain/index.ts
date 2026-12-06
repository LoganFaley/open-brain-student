// SEARCH-BRAIN
// The server side of your app's Search tab. The browser cannot run the new
// hybrid search itself, because turning the search words into an embedding
// needs your OpenRouter key, which must never sit inside a web page.
//
// So the app sends { query, limit } here with its own login token. This function:
//   1. works out WHO is asking from that login token (never from the request body,
//      where a browser could put anything),
//   2. gets an embedding of the search words from generate-embedding,
//   3. runs the search_thoughts database function for that person only.
// If the embedding fails, it still searches by keyword instead of showing an error.

import { createClient } from "jsr:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

// Turns the search words into an embedding. Returns null if anything fails.
async function embed(text: string): Promise<number[] | null> {
  try {
    const res = await fetch(`${SUPABASE_URL}/functions/v1/generate-embedding`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${SERVICE_ROLE_KEY}`,
      },
      body: JSON.stringify({ text }),
    });
    const { embedding } = await res.json();
    return Array.isArray(embedding) ? embedding : null;
  } catch (err) {
    console.error("search-brain: embedding failed:", err);
    return null;
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  if (req.method !== "POST") return json({ ok: false, error: "Use POST" }, 405);

  try {
    // 1) Who is calling? Read it from their login token, never from the body.
    const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);
    const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
    const { data: { user }, error: authError } = await admin.auth.getUser(token);
    if (authError || !user) return json({ ok: false, error: "Not signed in" }, 401);

    const body = await req.json().catch(() => ({}));
    const query = String(body?.query ?? "").trim().slice(0, 500);
    if (!query) return json({ ok: false, error: "Type something to search for." }, 400);
    const requested = Number(body?.limit ?? 20);
    const limit = Math.min(Math.max(Math.floor(requested) || 20, 1), 50);

    // 2) Embedding of the search words (null = keyword-only search).
    const queryEmbedding = await embed(query);

    // 3) Hybrid search, for THIS user only. It runs with the service role key,
    //    which skips row-level security, so p_user_id is what keeps it to their
    //    own thoughts. The id comes from the verified login token above.
    const { data, error } = await admin.rpc("search_thoughts", {
      query_text: query,
      p_user_id: user.id,
      query_embedding: queryEmbedding,
      match_threshold: 0.3,
      match_count: limit,
    });
    if (error) {
      console.error("search-brain: search_thoughts failed:", error.message);
      return json({ ok: false, error: "Search failed. Please try again." }, 500);
    }

    return json({
      ok: true,
      mode: queryEmbedding ? "hybrid" : "keyword",
      results: data ?? [],
    });
  } catch (err) {
    console.error("search-brain failed:", err);
    return json({ ok: false, error: "Search failed. Please try again." }, 500);
  }
});
