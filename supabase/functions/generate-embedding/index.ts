// generate-embedding
// Turns a piece of text into an embedding: a list of 1,536 numbers that
// describes what the text MEANS. Thoughts with similar meanings get similar numbers.
//
// Only your own server code may call this (enrich-thought and the backfill
// functions). It checks for your secret service role key, so nobody holding
// your public key can call it and spend your OpenRouter credit.
//
// To switch embedding providers, change the model string. The vector dimension
// must stay 1536 or you need a new migration.

const MODEL = "openai/text-embedding-3-small";
const DIMENSIONS = 1536;

// The model accepts about 8,000 tokens (word pieces) per request. Very long text
// is trimmed so it never gets rejected; the start of a thought carries most of its meaning.
const MAX_CHARS = 20000;
const TIMEOUT_MS = 15000;

const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ embedding: null, error: "Use POST" }, 405);

  // Only callers holding the service role key get in.
  const auth = req.headers.get("Authorization") ?? "";
  if (!SERVICE_KEY || auth !== `Bearer ${SERVICE_KEY}`) {
    return json({ embedding: null, error: "Not allowed" }, 401);
  }

  try {
    const { text } = await req.json();
    const input = String(text ?? "").trim().slice(0, MAX_CHARS);
    if (!input) return json({ embedding: null, error: "No text given" });

    const apiKey = Deno.env.get("OPENROUTER_API_KEY");
    if (!apiKey) {
      console.error("generate-embedding: OPENROUTER_API_KEY is not set in Edge Function Secrets");
      return json({ embedding: null, error: "Missing OPENROUTER_API_KEY" });
    }

    const res = await fetch("https://openrouter.ai/api/v1/embeddings", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ model: MODEL, input, dimensions: DIMENSIONS }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });

    if (!res.ok) {
      console.error("generate-embedding: OpenRouter error", res.status, await res.text());
      return json({ embedding: null, error: `OpenRouter returned ${res.status}` });
    }

    const data = await res.json();
    const embedding = data?.data?.[0]?.embedding;
    if (!Array.isArray(embedding) || embedding.length !== DIMENSIONS) {
      console.error("generate-embedding: unexpected response", JSON.stringify(data).slice(0, 500));
      return json({ embedding: null, error: "Unexpected response from OpenRouter" });
    }

    return json({ embedding });
  } catch (err) {
    // Never crash: callers keep going and the thought can be backfilled later.
    console.error("generate-embedding failed:", err);
    return json({ embedding: null, error: err instanceof Error ? err.message : String(err) });
  }
});
