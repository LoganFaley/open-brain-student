// call-llm — the LLM gateway.
// To switch providers, change LLM_PROVIDER in Supabase secrets. Add the new
// provider's API key. No other code changes needed.
//
// Every agent calls this function instead of calling an AI company directly.
// Supported providers: "anthropic" (default) and "openai".

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

// Published prices in US dollars per million tokens, used to estimate cost.
// A model that is not listed here is logged with a cost of 0.
const PRICES: Record<string, { in: number; out: number; longIn?: number; longOut?: number; longOver?: number }> = {
  "claude-haiku-5-5": { in: 0.10, out: 0.50, longIn: 0.50, longOut: 2.50, longOver: 100_000 },
};

type LlmResult = { text: string; promptTokens: number; completionTokens: number };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function callAnthropic(model: string, prompt: string, systemPrompt: string | undefined, maxTokens: number): Promise<LlmResult> {
  const apiKey = Deno.env.get("ANTHROPIC_API_KEY");
  if (!apiKey) throw new Error("ANTHROPIC_API_KEY is not set in Supabase secrets");

  const body: Record<string, unknown> = {
    model,
    max_tokens: maxTokens,
    messages: [{ role: "user", content: prompt }],
  };
  if (systemPrompt) body.system = systemPrompt;

  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`Anthropic error ${res.status}: ${data?.error?.message ?? "unknown"}`);

  // The reply can contain several blocks; keep only the text ones.
  const text = (data.content ?? [])
    .filter((b: { type: string }) => b.type === "text")
    .map((b: { text: string }) => b.text)
    .join("");

  return {
    text,
    promptTokens: data.usage?.input_tokens ?? 0,
    completionTokens: data.usage?.output_tokens ?? 0,
  };
}

async function callOpenAI(model: string, prompt: string, systemPrompt: string | undefined, maxTokens: number): Promise<LlmResult> {
  const apiKey = Deno.env.get("OPENAI_API_KEY");
  if (!apiKey) throw new Error("OPENAI_API_KEY is not set in Supabase secrets");

  const messages = [];
  if (systemPrompt) messages.push({ role: "system", content: systemPrompt });
  messages.push({ role: "user", content: prompt });

  const res = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${apiKey}`,
    },
    body: JSON.stringify({ model, messages, max_completion_tokens: maxTokens }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`OpenAI error ${res.status}: ${data?.error?.message ?? "unknown"}`);

  return {
    text: data.choices?.[0]?.message?.content ?? "",
    promptTokens: data.usage?.prompt_tokens ?? 0,
    completionTokens: data.usage?.completion_tokens ?? 0,
  };
}

function estimateCost(model: string, promptTokens: number, completionTokens: number): number {
  const p = PRICES[model];
  if (!p) return 0;
  const long = p.longOver !== undefined && promptTokens > p.longOver;
  const inPrice = long ? (p.longIn ?? p.in) : p.in;
  const outPrice = long ? (p.longOut ?? p.out) : p.out;
  return (promptTokens * inPrice + completionTokens * outPrice) / 1_000_000;
}

// Writes one receipt row. It must never throw: the AI has already answered,
// so a failed log is a shrug, not an error.
async function logUsage(userId: string, source: string | undefined, model: string, r: LlmResult): Promise<void> {
  try {
    await fetch(`${SUPABASE_URL}/rest/v1/llm_usage`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "apikey": SERVICE_KEY,
        "Authorization": `Bearer ${SERVICE_KEY}`,
        "Prefer": "return=minimal",
      },
      body: JSON.stringify({
        user_id: userId,
        kind: "chat",
        model,
        source: source ?? null,
        prompt_tokens: r.promptTokens,
        completion_tokens: r.completionTokens,
        cost_usd: estimateCost(model, r.promptTokens, r.completionTokens),
      }),
    });
  } catch (_err) {
    // Swallowed on purpose.
  }
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "Use POST" }, 405);

  // Only our own server functions may spend AI credit. They prove it by sending
  // the service role key, which never leaves Supabase. The public anon key from
  // the web app is turned away here, so a stranger can't run AI calls on your bill.
  const auth = req.headers.get("Authorization") ?? "";
  if (!SERVICE_KEY || auth !== `Bearer ${SERVICE_KEY}`) {
    return json({ error: "Not allowed" }, 401);
  }

  try {
    const { prompt, systemPrompt, model: modelOverride, maxTokens, userId, source } = await req.json();

    if (!prompt || typeof prompt !== "string") {
      return json({ error: "Missing 'prompt' (text) in the request body" }, 400);
    }

    const provider = (Deno.env.get("LLM_PROVIDER") ?? "anthropic").toLowerCase();
    const model = modelOverride ?? Deno.env.get("LLM_MODEL");
    if (!model) return json({ error: "LLM_MODEL is not set in Supabase secrets" }, 500);

    const limit = typeof maxTokens === "number" ? maxTokens : 2000;

    let result: LlmResult;
    if (provider === "anthropic") {
      result = await callAnthropic(model, prompt, systemPrompt, limit);
    } else if (provider === "openai") {
      result = await callOpenAI(model, prompt, systemPrompt, limit);
    } else {
      return json({ error: `Unknown LLM_PROVIDER: ${provider}` }, 500);
    }

    // Record the receipt in the background. Not awaited, so it can never
    // slow down or break the answer.
    if (userId) {
      const pending = logUsage(userId, source, model, result);
      try {
        // deno-lint-ignore no-explicit-any
        (globalThis as any).EdgeRuntime?.waitUntil?.(pending);
      } catch (_err) {
        // Swallowed on purpose.
      }
    }

    return json({ text: result.text });
  } catch (err) {
    console.error("call-llm failed:", err);
    return json({ error: err instanceof Error ? err.message : "Unknown error" }, 500);
  }
});