// weekly-digest — the weekly digest agent.
// Called on a schedule by pg_cron. It reads the last 7 days of thoughts,
// asks the LLM gateway (call-llm) for a summary, and saves that summary as
// a new thought with the category "digest".

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

const DB_HEADERS = {
  "Content-Type": "application/json",
  "apikey": SERVICE_KEY,
  "Authorization": `Bearer ${SERVICE_KEY}`,
};

const SYSTEM_PROMPT =
  "You write a short weekly review of one person's personal notes. Write in plain text, " +
  "speak to them as 'you', and only use what is in the notes. Do not invent anything.";

type Thought = {
  id: string;
  content: string | null;
  summary: string | null;
  category: string | null;
  tags: string[] | null;
  created_at: string;
  user_id: string | null;
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function shortDate(d: Date): string {
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

// One line per thought: its summary if the enrichment agent made one,
// otherwise the start of the thought itself.
function describe(t: Thought): string {
  const text = (t.summary && t.summary.trim()) || String(t.content ?? "").slice(0, 600);
  const tags = t.tags && t.tags.length ? ` [tags: ${t.tags.join(", ")}]` : "";
  return `- (${shortDate(new Date(t.created_at))}) ${text.replace(/\s+/g, " ").trim()}${tags}`;
}

function buildPrompt(groups: Record<string, Thought[]>, count: number): string {
  const sections = Object.entries(groups)
    .map(([category, items]) => `## ${category} (${items.length})\n${items.map(describe).join("\n")}`)
    .join("\n\n");

  return `Here are the ${count} notes this person saved in the last 7 days, grouped by category.

${sections}

Write their weekly digest with these three parts, each under its own heading:

WHAT YOU WERE LEARNING: a short summary organized by topic.
KEY THEMES: two to four themes that run through the week, one line each.
A QUESTION YOU SEEM TO BE EXPLORING: one question, with a sentence on why you think so.

Keep the whole thing under 350 words.`;
}

// Optional: emails the digest if RESEND_API_KEY and DIGEST_EMAIL_TO are set
// in Supabase secrets. Without them this does nothing.
async function maybeEmail(subject: string, body: string): Promise<void> {
  const apiKey = Deno.env.get("RESEND_API_KEY");
  const to = Deno.env.get("DIGEST_EMAIL_TO");
  if (!apiKey || !to) return;
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": `Bearer ${apiKey}` },
      body: JSON.stringify({
        from: Deno.env.get("DIGEST_EMAIL_FROM") ?? "Open Brain <onboarding@resend.dev>",
        to: [to],
        subject,
        text: body,
      }),
    });
    if (!res.ok) console.error("Email failed:", res.status, await res.text());
  } catch (err) {
    console.error("Email failed:", err);
  }
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "Use POST" }, 405);

  // Only the scheduler (the weekly-brain-digest cron job) may run this. It
  // proves it by sending the service role key, which it reads from Supabase's
  // Vault (secret name: service_role_key, newer sb_secret_ style since Dec 2026).
  // Without this check, anyone with the public anon key could trigger AI calls.
  const auth = req.headers.get("Authorization") ?? "";
  if (!SERVICE_KEY || auth !== `Bearer ${SERVICE_KEY}`) {
    return json({ ok: false, error: "Not allowed" }, 401);
  }

  try {
    const now = new Date();
    const weekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);

    // 1. Read the last 7 days of thoughts, leaving out earlier digests.
    const query =
      `select=id,content,summary,category,tags,created_at,user_id` +
      `&created_at=gte.${encodeURIComponent(weekAgo.toISOString())}` +
      `&or=(category.is.null,category.neq.digest)` +
      `&order=created_at.asc`;
    const readRes = await fetch(`${SUPABASE_URL}/rest/v1/thoughts?${query}`, { headers: DB_HEADERS });
    if (!readRes.ok) throw new Error(`Reading thoughts failed: ${readRes.status} ${await readRes.text()}`);
    const thoughts: Thought[] = await readRes.json();

    // 2. Not enough to say anything useful? Stop here.
    if (thoughts.length < 5) {
      console.log(`Only ${thoughts.length} thoughts in the last 7 days. Skipping the digest.`);
      return json({ ok: true, skipped: true, reason: "fewer than 5 thoughts this week", count: thoughts.length });
    }

    // 3. Group them by category.
    const groups: Record<string, Thought[]> = {};
    for (const t of thoughts) {
      const key = t.category ?? "uncategorized";
      (groups[key] ??= []).push(t);
    }

    // The thoughts all belong to the one signed-up user.
    const userId = thoughts.find((t) => t.user_id)?.user_id ?? undefined;

    // 4. Ask the gateway to write the digest.
    const llmRes = await fetch(`${SUPABASE_URL}/functions/v1/call-llm`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${SERVICE_KEY}`,
      },
      body: JSON.stringify({
        prompt: buildPrompt(groups, thoughts.length),
        systemPrompt: SYSTEM_PROMPT,
        maxTokens: 3000,
        userId,
        source: "weekly-digest",
      }),
    });
    if (!llmRes.ok) throw new Error(`call-llm returned ${llmRes.status}: ${await llmRes.text()}`);
    const { text } = await llmRes.json();
    if (!text || !String(text).trim()) throw new Error("The AI returned an empty digest");

    // 5. Format it and save it as a new thought.
    const title = `🧠 Weekly digest: ${shortDate(weekAgo)} to ${shortDate(now)} (${thoughts.length} thoughts)`;
    const content = `${title}\n\n${String(text).trim()}`;

    const saveRes = await fetch(`${SUPABASE_URL}/rest/v1/thoughts?on_conflict=dedup_key,user_id`, {
      method: "POST",
      headers: { ...DB_HEADERS, "Prefer": "return=minimal,resolution=merge-duplicates" },
      body: JSON.stringify({
        content,
        category: "digest",
        tags: ["digest"],
        summary: `Weekly digest of ${thoughts.length} thoughts.`,
        enriched_at: now.toISOString(),
        ...(userId ? { user_id: userId } : {}),
      }),
    });
    if (!saveRes.ok) throw new Error(`Saving the digest failed: ${saveRes.status} ${await saveRes.text()}`);

    // 6. Optional email.
    await maybeEmail(title, content);

    console.log("Digest saved:", title);
    return json({ ok: true, count: thoughts.length, title });
  } catch (err) {
    console.error("weekly-digest failed:", err);
    return json({ ok: false, error: err instanceof Error ? err.message : "Unknown error" }, 500);
  }
});