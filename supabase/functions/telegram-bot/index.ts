// Open Brain - Telegram bot
// Telegram sends every message here. This function saves it to your
// "thoughts" table, or searches it, then texts you back.

import { createClient } from "jsr:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

// Secrets come from Supabase (Edge Functions -> Secrets), never from this file.
const BOT_TOKEN = Deno.env.get("TELEGRAM_BOT_TOKEN") ?? "";
const OWNER_USER_ID = Deno.env.get("OWNER_USER_ID") ?? "";
const OWNER_CHAT_ID = Deno.env.get("TELEGRAM_OWNER_CHAT_ID"); // set in a later step
const WEBHOOK_SECRET = Deno.env.get("TELEGRAM_WEBHOOK_SECRET"); // set in a later step

// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided automatically.
// The service role key skips your security rules, so every query below
// filters by OWNER_USER_ID by hand.
const supabase = createClient(
  Deno.env.get("SUPABASE_URL") ?? "",
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
);

async function reply(chatId: number, text: string) {
  await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text: text.slice(0, 4000) }),
  });
}

function formatThoughts(rows: { content: string }[]) {
  return rows
    .map((row, i) => {
      const text = row.content ?? "";
      return `${i + 1}. ${text.length > 300 ? text.slice(0, 300) + "..." : text}`;
    })
    .join("\n\n");
}

const ok = () => new Response("ok", { status: 200, headers: corsHeaders });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return ok();
  if (req.method !== "POST") return ok();

  // Lock 1: only accept calls that carry our secret (once it's set).
  if (WEBHOOK_SECRET && req.headers.get("x-telegram-bot-api-secret-token") !== WEBHOOK_SECRET) {
    return ok();
  }

  let chatId: number | undefined;

  try {
    const update = await req.json();
    const message = update.message ?? update.edited_message;
    const text: string | undefined = message?.text;
    chatId = message?.chat?.id;
    if (!chatId || !text) return ok();

    // Lock 2: only answer YOUR chat.
    if (!OWNER_CHAT_ID) {
      await reply(chatId, `Your chat ID is ${chatId}. Save it in Supabase as the secret TELEGRAM_OWNER_CHAT_ID to unlock your bot.`);
      return ok();
    }
    if (String(chatId) !== OWNER_CHAT_ID) return ok();

    const msg = text.trim();

    if (msg === "/start" || msg === "/help") {
      await reply(chatId,
        "Send me any text and I'll save it to your brain.\n\n" +
        "/search word  (or ?word) - find thoughts\n" +
        "/recent - your last 5 thoughts");
      return ok();
    }

    if (msg.startsWith("/search") || msg.startsWith("?")) {
      const query = msg.startsWith("?") ? msg.slice(1).trim() : msg.slice(7).trim();
      if (!query) {
        await reply(chatId, "Add a word to search for, like: /search bench");
        return ok();
      }
      const { data, error } = await supabase
        .from("thoughts")
        .select("content")
        .eq("user_id", OWNER_USER_ID)
        .ilike("content", `%${query}%`)
        .order("created_at", { ascending: false })
        .limit(5);
      if (error) throw error;
      await reply(chatId, data?.length ? `Found:\n\n${formatThoughts(data)}` : `Nothing found for "${query}".`);
      return ok();
    }

    if (msg === "/recent") {
      const { data, error } = await supabase
        .from("thoughts")
        .select("content")
        .eq("user_id", OWNER_USER_ID)
        .order("created_at", { ascending: false })
        .limit(5);
      if (error) throw error;
      await reply(chatId, data?.length ? `Your latest thoughts:\n\n${formatThoughts(data)}` : "Your brain is empty so far.");
      return ok();
    }

    // Anything else: save it as a new thought.
    const { error } = await supabase.from("thoughts").upsert({
      user_id: OWNER_USER_ID,
      content: msg,
    }, { onConflict: "dedup_key,user_id" });
    if (error) throw error;
    await reply(chatId, "Saved to your brain");
  } catch (err) {
    console.error(err);
    if (chatId) {
      const detail = err instanceof Error ? err.message : JSON.stringify(err);
      await reply(chatId, `Something went wrong: ${detail}`).catch(() => {});
    }
  }

  // Always 200, so Telegram doesn't keep retrying.
  return ok();
});