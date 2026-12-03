// CAPTURE-YOUTUBE
// Paste a YouTube link, and this saves the video's transcript to your brain.
//
// Why this looks complicated: YouTube hides subtitles from requests that come
// from data centres, which is exactly what a Supabase function is. So we try
// several routes and keep the first that works:
//   1. Supadata (needs SUPADATA_API_KEY) - fetches from home internet connections
//   2. Innertube - YouTube's own phone-app API, which still shares captions
//   3. Description - if no captions exist anywhere, save the description, labelled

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
const SUPADATA_KEY = Deno.env.get("SUPADATA_API_KEY") ?? ""; // optional

interface VideoContent {
  content: string;
  hasTranscript: boolean;
  via: string;
}

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)));
}

// Pull the 11-character video id out of any YouTube link shape.
function extractVideoId(url: string): string | null {
  const patterns = [
    /(?:youtube\.com\/watch\?(?:.*&)?v=|youtu\.be\/|youtube\.com\/embed\/|youtube\.com\/shorts\/|youtube\.com\/live\/)([a-zA-Z0-9_-]{11})/,
    /^([a-zA-Z0-9_-]{11})$/,
  ];
  for (const p of patterns) {
    const m = url.match(p);
    if (m) return m[1];
  }
  return null;
}

// The video's title, via YouTube's public oEmbed endpoint (no key needed).
async function fetchTitle(videoUrl: string, videoId: string): Promise<string> {
  try {
    const res = await fetch(
      `https://www.youtube.com/oembed?url=${encodeURIComponent(videoUrl)}&format=json`,
      { signal: AbortSignal.timeout(8000) },
    );
    if (res.ok) {
      const data = await res.json();
      if (data?.title) return data.title as string;
    }
  } catch { /* use the placeholder below */ }
  return `Video ${videoId}`;
}

// ROUTE 1 - Supadata
async function fromSupadata(videoUrl: string): Promise<VideoContent | null> {
  if (!SUPADATA_KEY) return null;
  try {
    const res = await fetch(
      `https://api.supadata.ai/v1/youtube/transcript?url=${encodeURIComponent(videoUrl)}&lang=en`,
      { headers: { "x-api-key": SUPADATA_KEY }, signal: AbortSignal.timeout(20_000) },
    );
    if (!res.ok) {
      // 402 usually means the free monthly allowance is used up
      console.log(`[youtube] Supadata HTTP ${res.status}, trying next route`);
      return null;
    }
    const data = await res.json();
    const segments: Array<{ text?: string }> = Array.isArray(data?.content) ? data.content : [];
    const transcript = (segments.length
      ? segments.map((s) => s.text ?? "").join(" ")
      : typeof data?.content === "string" ? data.content : "")
      .replace(/\s+/g, " ")
      .trim();
    if (!transcript) return null;
    return { content: transcript, hasTranscript: true, via: "supadata" };
  } catch (err) {
    console.error("[youtube] Supadata error:", String(err));
    return null;
  }
}

// ROUTES 2 and 3 - Innertube (pose as the iPhone, then Android app)
async function fromInnertube(videoId: string): Promise<VideoContent | null> {
  const clients = [
    {
      name: "IOS",
      userAgent: "com.google.ios.youtube/19.29.1 (iPhone; CPU iPhone OS 18_0 like Mac OS X)",
      context: {
        clientName: "IOS", clientVersion: "19.29.1",
        deviceMake: "Apple", deviceModel: "iPhone17,2",
        osName: "iPhone", osVersion: "18.1.0.22B83", hl: "en", gl: "US",
      },
    },
    {
      name: "ANDROID",
      userAgent: "com.google.android.youtube/20.10.38 (Linux; U; Android 14)",
      context: { clientName: "ANDROID", clientVersion: "20.10.38", hl: "en", gl: "US" },
    },
  ];

  // deno-lint-ignore no-explicit-any
  let best: any = null;
  for (const client of clients) {
    try {
      const res = await fetch("https://www.youtube.com/youtubei/v1/player?prettyPrint=false", {
        method: "POST",
        headers: { "Content-Type": "application/json", "User-Agent": client.userAgent },
        body: JSON.stringify({ context: { client: client.context }, videoId }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) continue;
      const result = await res.json();
      const tracks = result?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
      if (Array.isArray(tracks) && tracks.length > 0) {
        best = result;
        break;
      }
      if (!best) best = result; // keep it for the description fallback
    } catch (err) {
      console.error(`[youtube] Innertube ${client.name} error:`, String(err));
    }
  }
  if (!best) return null;

  try {
    const tracks = best?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
    if (Array.isArray(tracks) && tracks.length > 0) {
      // Prefer human-written English, then auto-generated English, then anything.
      // deno-lint-ignore no-explicit-any
      const t = tracks as any[];
      const track =
        t.find((x) => x.languageCode === "en" && x.kind !== "asr") ??
        t.find((x) => x.languageCode === "en") ??
        t.find((x) => String(x.languageCode ?? "").startsWith("en")) ??
        t[0];
      const capRes = await fetch(track.baseUrl, {
        headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" },
        signal: AbortSignal.timeout(12_000),
      });
      if (capRes.ok) {
        const xml = await capRes.text();
        const transcript = [...xml.matchAll(/<text[^>]*>([^<]*)<\/text>/g)]
          .map((m) => decodeEntities(m[1]))
          .join(" ")
          .replace(/\s+/g, " ")
          .trim();
        if (transcript) return { content: transcript, hasTranscript: true, via: "innertube" };
      }
    }

    // ROUTE 3 - no captions anywhere, so use the description.
    const details = best?.videoDetails;
    const description: string = details?.shortDescription ?? "";
    const keywords: string = (details?.keywords as string[] | undefined)?.join(", ") ?? "";
    if (description || keywords) {
      const content = [description, keywords ? `Keywords: ${keywords}` : ""].filter(Boolean).join("\n\n");
      return { content, hasTranscript: false, via: "description" };
    }
    return null;
  } catch (err) {
    console.error("[youtube] Innertube parse error:", String(err));
    return null;
  }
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
    const videoId = extractVideoId(String(url ?? "").trim());
    if (!videoId) {
      return json({ ok: false, error: "That doesn't look like a YouTube link. Expected something like https://www.youtube.com/watch?v=..." }, 400);
    }

    const videoUrl = `https://www.youtube.com/watch?v=${videoId}`;
    const title = await fetchTitle(videoUrl, videoId);

    // Try each route in order. First success wins.
    const result = (await fromSupadata(videoUrl)) ?? (await fromInnertube(videoId));
    if (!result) {
      return json({ ok: false, error: "Couldn't read anything from that video. It may be private, age-restricted, or region-locked." }, 422);
    }

    const label = result.hasTranscript ? "" : "(From the video description. No transcript was available.)\n\n";

    // 1) The thought itself: title plus the opening of the transcript.
    const { data: thought, error: insertError } = await admin
      .from("thoughts")
      .upsert({
        user_id: user.id,
        content: `📹 ${title}\n\n${label}${result.content.slice(0, 4000)}`,
        metadata: {
          source: "youtube",
          title,
          video_id: videoId,
          video_url: videoUrl,
          has_transcript: result.hasTranscript,
          fetched_via: result.via,
        },
      }, { onConflict: "dedup_key,user_id" })
      .select("id")
      .single();
    if (insertError) throw insertError;

    // 2) The full transcript (or description). If this fails the thought is still saved.
    const { error: sourceError } = await admin.from("thought_sources").insert({
      thought_id: thought.id,
      user_id: user.id,
      source_text: result.content,
      source_kind: result.hasTranscript ? "youtube_transcript" : "youtube_description",
      char_count: result.content.length,
      truncated: false,
    });
    if (sourceError) console.error("[youtube] full text not saved:", sourceError);

    return json({
      ok: true,
      title,
      has_transcript: result.hasTranscript,
      fetched_via: result.via,
      preview: result.content.slice(0, 240) + "…",
    });
  } catch (err) {
    console.error("[youtube] failed:", err);
    const message = err instanceof Error ? err.message : JSON.stringify(err);
    return json({ ok: false, error: message }, 500);
  }
});