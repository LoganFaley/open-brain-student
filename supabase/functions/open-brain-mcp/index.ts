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

// ---------- Tool list ----------
// This is the menu the AI sees: what each tool is called and what it needs.
const TOOLS = [
  {
    name: "search_thoughts",
    description:
      "Search the user's Open Brain for thoughts containing a word or phrase. Returns the top 10 matches.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Word or phrase to search for" },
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

// ---------- The tools themselves ----------
// Each one talks to the thoughts table and returns what it found.
async function callTool(name: string, args: Record<string, unknown>) {
  if (name === "search_thoughts") {
    const query = String(args.query ?? "").trim();
    if (!query) return toolResult("Please provide a search query.", true);

    const { data, error } = await supabase
      .from("thoughts")
      .select("id, content, created_at")
      .ilike("content", `%${query}%`)
      .order("created_at", { ascending: false })
      .limit(10);

    if (error) return toolResult(`Database error: ${error.message}`, true);
    return toolResult(data);
  }

  if (name === "list_recent") {
    // Keep the limit between 1 and 50, defaulting to 10.
    const requested = Number(args.limit ?? 10);
    const limit = Math.min(Math.max(Math.floor(requested) || 10, 1), 50);

    const { data, error } = await supabase
      .from("thoughts")
      .select("id, content, created_at")
      .order("created_at", { ascending: false })
      .limit(limit);

    if (error) return toolResult(`Database error: ${error.message}`, true);
    return toolResult(data);
  }

  if (name === "add_thought") {
    const content = String(args.content ?? "").trim();
    if (!content) return toolResult("Please provide content to save.", true);

    const { data, error } = await supabase
      .from("thoughts")
      .insert({ content })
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