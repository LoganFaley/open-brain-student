// enrich-thought — the enrichment agent.
// A Supabase Database Webhook calls this every time a new row is inserted
// into the thoughts table. It asks the LLM gateway (call-llm) for tags, a
// category, and a one-sentence summary, then writes them onto that row.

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

Deno.serve(async (req) => {
  // A webhook function always answers 200, whatever happens inside.
  try {
    const payload = await req.json();
    const record = payload?.record;

    if (!record?.id) return ok("no record in payload");
    if (payload.type && payload.type !== "INSERT") return ok("not an insert");
    if (record.category) return ok("already has a category (for example, a digest)");
    if (String(record.content ?? "").trim().length < 20) return ok("too short to enrich");

    // Answer the webhook right away and finish the work in the background,
    // so a slow AI reply can never make the webhook time out.
    const work = enrich(record);
    // deno-lint-ignore no-explicit-any
    const runtime = (globalThis as any).EdgeRuntime;
    if (runtime?.waitUntil) {
      runtime.waitUntil(work);
    } else {
      await work;
    }
    return ok("enriching");
  } catch (err) {
    console.error("enrich-thought could not read the request:", err);
    return ok("error logged");
  }
});