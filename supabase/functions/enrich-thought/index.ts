// enrich-thought — the enrichment agent.
// A Supabase Database Webhook calls this every time a new row is inserted
// into the thoughts table. It asks the LLM gateway (call-llm) for tags, a
// category, and a one-sentence summary, then writes them onto that row.
// It also asks generate-embedding for the thought's embedding (its meaning
// as 1,536 numbers) and saves that on the row too, then links the thought
// to its closest neighbors in meaning (the thought graph). Long thoughts
// (over 2,000 characters) are also cut into chunks, each with its own embedding.

import { saveThoughtChunksSafe } from "../_shared/thought-chunks.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

const CATEGORIES = ["idea", "learning", "question", "reference", "plan", "reflection"];
const MAX_CHARS = 60_000; // very long captures are trimmed before being sent

const SYSTEM_PROMPT =
  "You label notes in a personal knowledge base. Reply with ONLY a JSON object. " +
  "No explanation, no markdown, no code fences.";

function ok(note: string): Response {
  return new Response(JSON.stringify({ ok: true, note }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function buildPrompt(content: string): string {
  return `Read the note below and return a JSON object with exactly these keys:

"tags": an array of 3 to 5 short lowercase tags (one or two words each)
"category": exactly one of: ${CATEGORIES.join(", ")}
"summary": one sentence, at most 30 words, saying what the note is about

Note:
"""
${content}
"""`;
}

// Pulls the JSON object out of the AI's reply, even if it added extra text.
function parseJson(text: string): Record<string, unknown> | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch (_err) {
    return null;
  }
}

async function enrich(record: Record<string, unknown>): Promise<void> {
  try {
    const id = record.id as string;
    const content = String(record.content ?? "").slice(0, MAX_CHARS);

    // Ask the gateway. Functions calling functions need the Authorization
    // header, or the call is turned away with a 401.
    const llmRes = await fetch(`${SUPABASE_URL}/functions/v1/call-llm`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${SERVICE_KEY}`,
      },
      body: JSON.stringify({
        prompt: buildPrompt(content),
        systemPrompt: SYSTEM_PROMPT,
        userId: record.user_id ?? undefined,
        source: "enrich-thought",
      }),
    });

    if (!llmRes.ok) {
      console.error("call-llm returned", llmRes.status, await llmRes.text());
      return;
    }

    const { text } = await llmRes.json();
    const parsed = parseJson(text ?? "");
    if (!parsed) {
      console.error("Could not read JSON from the AI reply:", text);
      return;
    }

    const tags = Array.isArray(parsed.tags)
      ? parsed.tags.map((t) => String(t).toLowerCase().trim()).filter(Boolean).slice(0, 5)
      : [];
    const category = CATEGORIES.includes(String(parsed.category)) ? String(parsed.category) : "reference";
    const summary = typeof parsed.summary === "string" ? parsed.summary.trim() : null;

    // Write the results onto the thought's row.
    const updateRes = await fetch(`${SUPABASE_URL}/rest/v1/thoughts?id=eq.${id}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "apikey": SERVICE_KEY,
        "Authorization": `Bearer ${SERVICE_KEY}`,
        "Prefer": "return=minimal",
      },
      body: JSON.stringify({ tags, category, summary, enriched_at: new Date().toISOString() }),
    });

    if (!updateRes.ok) {
      console.error("Updating the thought failed:", updateRes.status, await updateRes.text());
      return;
    }
    console.log("Enriched thought", id, "as", category, tags);
  } catch (err) {
    console.error("enrich-thought failed:", err);
  }
}

// Gets the thought's embedding and saves it on the row. Runs for every new
// thought, even short ones and digests, so search can find all of them.
// If anything fails, the thought simply has no embedding yet; the backfill
// function can fill it in later. It never crashes.
async function embedThought(record: Record<string, unknown>): Promise<void> {
  try {
    const id = record.id as string;
    const content = String(record.content ?? "").trim();
    if (!content) return;

    // The Authorization header is not optional: one function calling another
    // must prove who it is, or the call is turned away with a 401.
    const embRes = await fetch(`${SUPABASE_URL}/functions/v1/generate-embedding`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${SERVICE_KEY}`,
      },
      body: JSON.stringify({ text: content }),
    });
    const { embedding, error } = await embRes.json();
    if (!embedding) {
      console.error("No embedding for thought", id, "-", error ?? embRes.status);
      return;
    }

    const updateRes = await fetch(`${SUPABASE_URL}/rest/v1/thoughts?id=eq.${id}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "apikey": SERVICE_KEY,
        "Authorization": `Bearer ${SERVICE_KEY}`,
        "Prefer": "return=minimal",
      },
      body: JSON.stringify({ embedding }),
    });
    if (!updateRes.ok) {
      console.error("Saving the embedding failed:", updateRes.status, await updateRes.text());
      return;
    }
    console.log("Embedded thought", id);

    // Only link once the embedding is safely saved.
    await linkThought(record, embedding);
  } catch (err) {
    console.error("embedThought failed:", err);
  }
}

// Auto-link: finds this thought's nearest neighbors (above 50% similarity,
// at most 5) among the SAME user's thoughts, and saves a link to each one.
// Each link is saved on its own, so one link that already exists (in either
// direction) can never stop the others from saving. It never crashes.
async function linkThought(record: Record<string, unknown>, embedding: number[]): Promise<void> {
  try {
    const id = record.id as string;
    const userId = record.user_id as string | null;
    if (!userId) {
      console.log("Thought", id, "has no user_id, so it is not linked");
      return;
    }

    const dbHeaders = {
      "Content-Type": "application/json",
      "apikey": SERVICE_KEY,
      "Authorization": `Bearer ${SERVICE_KEY}`,
    };

    const nRes = await fetch(`${SUPABASE_URL}/rest/v1/rpc/find_links_for_thought`, {
      method: "POST",
      headers: dbHeaders,
      body: JSON.stringify({
        source_id: id,
        source_embedding: embedding,
        p_user_id: userId,
        match_threshold: 0.5,
        match_count: 5,
      }),
    });
    if (!nRes.ok) {
      console.error("find_links_for_thought failed:", nRes.status, await nRes.text());
      return;
    }
    const neighbors: { target_id: string; similarity: number }[] = await nRes.json();

    let saved = 0;
    for (const n of neighbors) {
      const linkRes = await fetch(`${SUPABASE_URL}/rest/v1/thought_links`, {
        method: "POST",
        headers: { ...dbHeaders, "Prefer": "return=minimal" },
        body: JSON.stringify({
          source_thought_id: id,
          target_thought_id: n.target_id,
          user_id: userId,
          similarity_score: n.similarity,
          link_type: "semantic",
        }),
      });
      if (linkRes.ok) saved++;
      else if (linkRes.status !== 409) {
        // 409 just means this link already exists, which is fine.
        console.error("Saving a link failed:", linkRes.status, await linkRes.text());
      }
    }
    console.log("Linked thought", id, "to", saved, "neighbors");
  } catch (err) {
    console.error("linkThought failed:", err);
  }
}

Deno.serve(async (req) => {
  // Only the database webhook (enrich-on-insert) may call this. It proves it by
  // sending the service role key in its Authorization header (the newer
  // sb_secret_ style, set in the webhook's settings in Dec 2026). Without this
  // check, anyone with the public anon key could send fake "new thoughts" and
  // make each one cost AI credit and embeddings.
  const auth = req.headers.get("Authorization") ?? "";
  if (!SERVICE_KEY || auth !== `Bearer ${SERVICE_KEY}`) {
    console.error("enrich-thought: refused a request without the service role key");
    return new Response(JSON.stringify({ ok: false, error: "Not allowed" }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
  }

  // A webhook function always answers 200, whatever happens inside.
  try {
    const payload = await req.json();
    const record = payload?.record;

    if (!record?.id) return ok("no record in payload");
    if (payload.type && payload.type !== "INSERT") return ok("not an insert");

    // Tags/category/summary only for thoughts that need them; every thought gets an embedding.
    const needsEnrichment =
      !record.category && String(record.content ?? "").trim().length >= 20;

    // Answer the webhook right away and finish the work in the background,
    // so a slow AI reply can never make the webhook time out.
    const work = Promise.all([
      needsEnrichment ? enrich(record) : Promise.resolve(),
      embedThought(record),
      // Chunk it, if it's long enough to be worth it. Never throws, and does
      // nothing at all for thoughts under 2,000 characters.
      saveThoughtChunksSafe(
        record.id as string,
        String(record.content ?? ""),
        "enrich-thought",
        "summary",
      ),
    ]);
    // deno-lint-ignore no-explicit-any
    const runtime = (globalThis as any).EdgeRuntime;
    if (runtime?.waitUntil) {
      runtime.waitUntil(work);
    } else {
      await work;
    }
    return ok(needsEnrichment ? "enriching and embedding" : "embedding");
  } catch (err) {
    console.error("enrich-thought could not read the request:", err);
    return ok("error logged");
  }
});