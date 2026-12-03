// CAPTURE-URL
// Paste a link, and this fetches the page on Supabase's server (where the
// browser's CORS rule doesn't apply), strips it to readable text, and saves it.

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
const MAX_CHARS = 200_000; // keep huge pages from filling the database

function decodeEntities(s: string): string {
  return s
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)));
}

// Turn a web page's HTML into plain readable text.
function htmlToText(html: string): { title: string; text: string } {
  const og = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i);
  const tag = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = decodeEntities((og?.[1] ?? tag?.[1] ?? "").trim());

  // Prefer the main article area if the page marks one.
  let body = html;
  const main = html.match(/<article[\s\S]*?<\/article>/i) ?? html.match(/<main[\s\S]*?<\/main>/i);
  if (main && main[0].length > 500) body = main[0];

  body = body
    .replace(/<(script|style|noscript|svg|nav|header|footer|aside|form|iframe)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(br|\/p|\/div|\/h[1-6]|\/li|\/tr|\/blockquote)[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ");

  const text = decodeEntities(body)
    .replace(/[ \t\f\v\r]+/g, " ")
    .replace(/\n\s*\n\s*/g, "\n\n")
    .trim();

  return { title, text };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  try {
    // Who is calling? Read it from their login token, never from the request body.
    const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);
    const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
    const { data: { user }, error: authError } = await admin.auth.getUser(token);
    if (authError || !user) return json({ ok: false, error: "Not signed in" }, 401);

    const { url } = await req.json();
    let target: URL;
    try {
      target = new URL(String(url ?? "").trim());
      if (target.protocol !== "http:" && target.protocol !== "https:") throw new Error();
    } catch {
      return json({ ok: false, error: "That doesn't look like a web link. It should start with https://" }, 400);
    }

    const res = await fetch(target.toString(), {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
        "Accept": "text/html,text/plain;q=0.9,*/*;q=0.5",
      },
      redirect: "follow",
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) {
      return json({ ok: false, error: `That site answered with error ${res.status}. It may block servers or need a login.` }, 422);
    }

    const type = res.headers.get("content-type") ?? "";
    const raw = await res.text();
    let title = target.hostname;
    let text: string;

    if (type.includes("text/plain")) {
      text = raw.trim();
    } else if (type.includes("html")) {
      const parsed = htmlToText(raw);
      text = parsed.text;
      if (parsed.title) title = parsed.title;
    } else {
      return json({ ok: false, error: `That link is a ${type || "non-web-page"} file, not a page I can read.` }, 422);
    }

    if (text.length < 200) {
      return json({
        ok: false,
        error: "I couldn't find readable text on that page. It may need JavaScript or a login. You can still paste the text by hand.",
      }, 422);
    }

    const truncated = text.length > MAX_CHARS;
    if (truncated) text = text.slice(0, MAX_CHARS);

    // 1) The thought itself: title plus the opening of the article.
    const { data: thought, error: insertError } = await admin
      .from("thoughts")
      .upsert({
        user_id: user.id,
        content: `🔗 ${title}\n\n${text.slice(0, 4000)}`,
        metadata: { source: "url", title, url: target.toString() },
      }, { onConflict: "dedup_key,user_id" })
      .select("id")
      .single();
    if (insertError) throw insertError;

    // 2) The full text, so nothing is lost. If this fails the thought is still saved.
    const { error: sourceError } = await admin.from("thought_sources").insert({
      thought_id: thought.id,
      user_id: user.id,
      source_text: text,
      source_kind: "web",
      char_count: text.length,
      truncated,
    });
    if (sourceError) console.error("[capture-url] full text not saved:", sourceError);

    return json({ ok: true, title, chars: text.length, preview: text.slice(0, 240) + "…" });
  } catch (err) {
    console.error("[capture-url] failed:", err);
    const message = err instanceof Error ? err.message : JSON.stringify(err);
    return json({ ok: false, error: message }, 500);
  }
});