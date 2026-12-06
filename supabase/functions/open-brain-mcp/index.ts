// Open Brain MCP server
// A small program that sits between an AI (like Claude) and your thoughts table.
// The AI sends requests in a format called JSON-RPC 2.0, and this function answers them.

import { createClient } from "npm:@supabase/supabase-js@2";

// ---------- CORS headers ----------
// These let other programs call this function without being blocked.
const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, content-type, mcp-session-id, mcp-protocol-version",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

// ---------- Database connection ----------
// Supabase gives these two values to every edge function automatically.
const supabase = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
);

// ---------- Whose brain is this? ----------
// This server uses the service role key, which skips row-level security. So it
// must say for itself whose thoughts to read and write. OWNER_USER_ID is the same
// secret your Telegram bot uses (Level 3): your own user id.
const OWNER_USER_ID = Deno.env.get("OWNER_USER_ID") ?? "";

// ---------- Tool list ----------
// This is the menu the AI sees: what each tool is called and what it needs.
const TOOLS = [
  {
    name: "search_thoughts",
    description:
      "Search the user's Open Brain by meaning AND exact keywords together (hybrid search). Long captures are searched paragraph by paragraph: when a result has 'matched_chunk', that passage is the part of a longer capture that actually matched. Returns up to 10 results, each with a similarity score from 0 to 1, plus the thoughts each result is linked to in the user's thought graph (under 'linked').",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "What to look for, in any words" },
      },
      required: ["query"],
    },
  },
  {
    name: "list_recent",
    description: "List the most recent thoughts saved in the user's Open Brain.",
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "number",
          description: "How many thoughts to return (default 10, max 50)",
        },
      },
    },
  },
  {
    name: "add_thought",
    description: "Save a new thought to the user's Open Brain.",
    inputSchema: {
      type: "object",
      properties: {
        content: { type: "string", description: "The text of the thought" },
      },
      required: ["content"],
    },
  },
];

// ---------- Small helpers ----------
// Builds a JSON reply with the CORS headers attached.
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

// Wraps a tool's output in the shape MCP expects.
function toolResult(data: unknown, isError = false) {
  const text = typeof data === "string" ? data : JSON.stringify(data, null, 2);
  return { content: [{ type: "text", text }], isError };
}

// ---------- Embeddings ----------
// Turns the search text into an embedding (its meaning as 1,536 numbers)
// by calling your generate-embedding function. Returns null if that fails.
async function embed(text: string): Promise<number[] | null> {
  try {
    const res = await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/generate-embedding`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}`,
      },
      body: JSON.stringify({ text }),
    });
    const { embedding } = await res.json();
    return Array.isArray(embedding) ? embedding : null;
  } catch (err) {
    console.error("embed failed:", err);
    return null;
  }
}

// ---------- Thought graph ----------
// For a list of thought ids, finds every thought linked to each one (in
// either direction) and returns them grouped by id, strongest link first.
// If anything fails, it returns no links, so search itself still works.
async function linkedThoughts(ids: string[]) {
  // deno-lint-ignore no-explicit-any
  const byId: Record<string, any[]> = {};
  if (ids.length === 0) return byId;
  try {
    const list = ids.join(",");
    const { data: links, error } = await supabase
      .from("thought_links")
      .select("source_thought_id, target_thought_id, similarity_score")
      .or(`source_thought_id.in.(${list}),target_thought_id.in.(${list})`);
    if (error || !links) return byId;

    const otherIds = new Set<string>();
    for (const l of links) {
      otherIds.add(l.source_thought_id);
      otherIds.add(l.target_thought_id);
    }
    const { data: others } = await supabase
      .from("thoughts")
      .select("id, content, created_at")
      .in("id", [...otherIds]);
    const thoughtById = new Map((others ?? []).map((t) => [t.id, t]));

    for (const l of links) {
      for (const [from, to] of [
        [l.source_thought_id, l.target_thought_id],
        [l.target_thought_id, l.source_thought_id],
      ]) {
        if (!ids.includes(from)) continue;
        const t = thoughtById.get(to);
        if (!t) continue;
        const preview = t.content.length > 300 ? t.content.slice(0, 300) + "…" : t.content;
        (byId[from] ??= []).push({
          id: t.id,
          content: preview,
          created_at: t.created_at,
          link_strength: Math.round(l.similarity_score * 100) / 100,
        });
      }
    }
    for (const k of Object.keys(byId)) {
      byId[k].sort((a, b) => b.link_strength - a.link_strength);
    }
  } catch (err) {
    console.error("linkedThoughts failed:", err);
  }
  return byId;
}

// Long captures (whole transcripts) are trimmed to a preview in results, so one
// video cannot flood the AI with 50,000 characters. The matched chunk shows the
// part that actually answered the search.
const PREVIEW_CHARS = 500;
function preview(text: string): string {
  return text.length > PREVIEW_CHARS ? text.slice(0, PREVIEW_CHARS) + "…" : text;
}

// ---------- The tools themselves ----------
// Each one talks to the thoughts table and returns what it found.
async function callTool(name: string, args: Record<string, unknown>) {
  // Refuse to run at all without knowing whose brain this is.
  if (!OWNER_USER_ID) {
    return toolResult("Server setup problem: the OWNER_USER_ID secret is not set.", true);
  }

  if (name === "search_thoughts") {
    const query = String(args.query ?? "").trim();
    if (!query) return toolResult("Please provide a search query.", true);

    // 1) Hybrid search: meaning + exact keywords, over whole thoughts AND their chunks.
    //    If the embedding fails, query_embedding is null and the database function
    //    still runs its keyword half, so search never goes fully dark.
    const queryEmbedding = await embed(query);
    const { data, error } = await supabase.rpc("search_thoughts", {
      query_text: query,
      p_user_id: OWNER_USER_ID,
      query_embedding: queryEmbedding,
      match_threshold: 0.3,
      match_count: 10,
    });
    if (!error) {
      // deno-lint-ignore no-explicit-any
      const found = (data ?? []) as any[];
      const links = await linkedThoughts(found.map((r) => r.id));
      const rows = found.map((r) => ({
        id: r.id,
        created_at: r.created_at,
        similarity: Math.round(r.similarity * 100) / 100,
        // When the answer came from inside a long capture, show that passage.
        ...(r.matched_chunk
          ? {
            matched_chunk: r.matched_chunk,
            note: "(from partway through a longer capture)",
          }
          : {}),
        content: preview(String(r.content ?? "")),
        linked: links[r.id] ?? [],
      }));
      return toolResult({
        search: queryEmbedding ? "hybrid (meaning + keywords)" : "keywords only (embedding was unavailable)",
        results: rows,
      });
    }
    console.error("search_thoughts RPC failed, falling back to plain keyword search:", error.message);

    // 2) Fallback: plain keyword search, so search still works if embeddings are down.
    const { data: kwData, error: kwError } = await supabase
      .from("thoughts")
      .select("id, content, created_at")
      .eq("user_id", OWNER_USER_ID)
      .ilike("content", `%${query}%`)
      .order("created_at", { ascending: false })
      .limit(10);

    if (kwError) return toolResult(`Database error: ${kwError.message}`, true);
    return toolResult({
      search: "keyword (hybrid search was unavailable)",
      results: (kwData ?? []).map((r) => ({ ...r, content: preview(r.content) })),
    });
  }

  if (name === "list_recent") {
    // Keep the limit between 1 and 50, defaulting to 10.
    const requested = Number(args.limit ?? 10);
    const limit = Math.min(Math.max(Math.floor(requested) || 10, 1), 50);

    const { data, error } = await supabase
      .from("thoughts")
      .select("id, content, created_at")
      .eq("user_id", OWNER_USER_ID)
      .order("created_at", { ascending: false })
      .limit(limit);

    if (error) return toolResult(`Database error: ${error.message}`, true);
    return toolResult((data ?? []).map((r) => ({ ...r, content: preview(r.content) })));
  }

  if (name === "add_thought") {
    const content = String(args.content ?? "").trim();
    if (!content) return toolResult("Please provide content to save.", true);

    const { data, error } = await supabase
      .from("thoughts")
      .upsert({ content, user_id: OWNER_USER_ID }, { onConflict: "dedup_key,user_id" })
      .select("id, content, created_at")
      .single();

    if (error) return toolResult(`Database error: ${error.message}`, true);
    return toolResult(data);
  }

  return toolResult(`Unknown tool: ${name}`, true);
}

// ---------- JSON-RPC handling ----------
// Looks at which "method" the AI asked for and builds the matching answer.
// Returns null for notifications (messages that do not expect a reply).
// deno-lint-ignore no-explicit-any
async function handleMessage(msg: any) {
  const id = msg?.id;
  const isNotification = id === undefined || id === null;

  switch (msg?.method) {
    // The handshake an AI app sends when it first connects.
    case "initialize":
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: msg.params?.protocolVersion ?? "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: "open-brain", version: "1.0.0" },
        },
      };

    // A simple "are you there?" check.
    case "ping":
      return { jsonrpc: "2.0", id, result: {} };

    // The AI asking what tools exist.
    case "tools/list":
      return { jsonrpc: "2.0", id, result: { tools: TOOLS } };

    // The AI asking to actually use a tool.
    case "tools/call": {
      const result = await callTool(
        msg.params?.name ?? "",
        msg.params?.arguments ?? {},
      );
      return { jsonrpc: "2.0", id, result };
    }

    default:
      // Notifications (like "notifications/initialized") get no reply.
      if (isNotification) return null;
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${msg?.method}` },
      };
  }
}

// ---------- The front door ----------
// Every request to the function comes through here.
Deno.serve(async (req) => {
  // Browsers send an OPTIONS request first to check permissions.
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  // Check the password before doing anything else.
  const expectedKey = Deno.env.get("MCP_ACCESS_KEY");
  const authHeader = req.headers.get("Authorization") ?? "";
  if (!expectedKey || authHeader !== `Bearer ${expectedKey}`) {
    return jsonResponse(
      {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32001, message: "Unauthorized: invalid MCP access key" },
      },
      401,
    );
  }

  // This server only answers POST requests.
  if (req.method !== "POST") {
    return jsonResponse(
      {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32000, message: "Method not allowed. Use POST." },
      },
      405,
    );
  }

  // Read the request body.
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return jsonResponse(
      { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
      400,
    );
  }

  try {
    // A request can be a single message or a list of messages.
    if (Array.isArray(body)) {
      const replies = (await Promise.all(body.map(handleMessage))).filter(
        (r) => r !== null,
      );
      if (replies.length === 0) {
        return new Response(null, { status: 202, headers: corsHeaders });
      }
      return jsonResponse(replies);
    }

    const reply = await handleMessage(body);
    if (reply === null) {
      return new Response(null, { status: 202, headers: corsHeaders });
    }
    return jsonResponse(reply);
  } catch (err) {
    return jsonResponse(
      {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32603, message: `Internal error: ${(err as Error).message}` },
      },
      500,
    );
  }
});