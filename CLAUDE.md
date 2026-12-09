# Open Brain (open-brain-student)

Logan's personal "second brain": captures thoughts (typed, voice, YouTube transcripts,
web articles, PDFs), enriches them with AI, and searches them by meaning and keyword.
Built by hand through an 8-level course; Logan is still learning, so **explain changes
in plain language** and avoid unexplained jargon.

**Long-term plan (DRAFT):** Jarvis, specialist bots and build order are in
[docs/JARVIS-PLAN.md](docs/JARVIS-PLAN.md). "Ask my brain" is built (Dec 2026). Next up:
Layer A, a Jarvis chat screen that uses the brain **and the web**. Read the plan's
"Decisions" before building anything for it.

## Stack

- **Supabase** project "AI Brain" — ref `dnuyaymlxgydcbfohzrg`. Postgres + pgvector,
  Edge Functions (Deno/TypeScript), Auth, row-level security (RLS).
- **Vercel** hosts the web app (PWA, installed on Logan's phone). It deploys automatically
  on `git push` to `master`.
- **AI, two providers:**
  - **OpenRouter** for embeddings only (`openai/text-embedding-3-small`, 1536 dims), via
    `generate-embedding`.
  - **Anthropic** directly for text answers (tags, summaries, digest, Ask), via `call-llm`.
    Chosen by the `LLM_PROVIDER` / `LLM_MODEL` secrets; current model `claude-haiku-5-5`.
  Keep the project provider-agnostic: AI calls go through `generate-embedding` and
  `call-llm`, never straight from other code.
- **Windows** machine, PowerShell in VS Code. Files use CRLF line endings — keep them.

## Layout

- `index.html` — the whole web app (single file). Talks to Supabase with the **anon key**
  from `config.js`, signed in as the user, so RLS protects it. Anything needing a secret
  goes through an Edge Function via `sb.functions.invoke(...)`.
- `sw.js` — network-first service worker (new deploys show up after reopening the app).
- `supabase/functions/` — Edge Functions:
  - `generate-embedding` — text → 1536-number embedding. Only accepts the service role key.
  - `call-llm` — LLM gateway used by other functions. **Only accepts the service role key**
    (locked Dec 2026; before that the public anon key could spend AI credit). Pass `userId`
    and `source` so each call is logged in `llm_usage`.
  - `enrich-thought` — called by a Database Webhook on every insert into `thoughts`:
    tags/category/summary (only for content ≥ 20 chars with no category), embedding,
    auto-links (`thought_links`), and chunks (long thoughts). **Only accepts the service role
    key** (locked Dec 2026), which the webhook sends — see "Scheduled jobs, webhook & keys".
  - `open-brain-mcp` — MCP server for Claude Desktop (search_thoughts, list_recent,
    add_thought). Deployed with `--no-verify-jwt`; protected by the `MCP_ACCESS_KEY` secret.
    Uses the service role key and scopes everything to `OWNER_USER_ID`.
  - `search-brain` — the app's Search tab. Verifies the caller from their login token,
    then runs `search_thoughts` for that user only.
  - `ask-brain` — the app's **Ask** button ("Ask my brain"). Verifies the caller from their
    login token, checks the daily limit (30 asks per 24 h, counted from `llm_usage` rows with
    `source = 'ask-brain'`), runs `search_thoughts` (top 8), sends numbered excerpts (max
    1,500 chars each) to `call-llm`, and returns `{ answer, sources, asks_left }`. No AI call
    when nothing matches or the limit is reached. Looks up YouTube channel names live (free
    oEmbed) because older videos don't store them. Cost ≈ $0.001 per ask.
  - `capture-youtube`, `capture-url` — capture long content; save `metadata.video_id` / `metadata.url`.
  - `telegram-bot` — capture from Telegram; stamps `OWNER_USER_ID` on saved thoughts.
  - `weekly-digest` — scheduled weekly summary saved as a thought (skips the AI with fewer
    than 5 thoughts that week). **Only accepts the service role key** (locked Dec 2026).
  - `backfill-embeddings`, `backfill-links`, `backfill-chunks` — one-time catch-up jobs,
    run in a PowerShell loop; only callable with the service role key.
  - `_shared/chunking.ts`, `_shared/thought-chunks.ts` — splitting long text into ~1,200-char
    overlapping chunks (only content over 2,000 chars) and saving them with embeddings.

## Database (main pieces)

- `thoughts` — `id, user_id, content, metadata (jsonb), embedding vector(1536), content_tsv,
  tags, category, summary, enriched_at, dedup_key, created_at`. Unique on `(dedup_key, user_id)`.
- `thought_sources` — full original text of captures (kept for future summarizing).
- `thought_links` — auto-links between similar thoughts.
- `thought_chunks` — pieces of long thoughts with their own embeddings. RLS on with **no
  policies** on purpose: only server functions (service role) touch it.
- View `thoughts_needing_chunks` — `security_invoker = true`, not granted to anon/authenticated.
- RPC `search_thoughts(query_text, p_user_id, query_embedding, match_threshold, match_count,
  max_per_document)` — hybrid search (vector + full-text, fused with RRF k=60, chunks
  included, max 2 results per source document). Execute revoked from anon/authenticated.
- RPC `find_links_for_thought(...)` — nearest neighbors for auto-linking.
- `llm_usage` — cost log: one row per `call-llm` call (`user_id, kind, model, source,
  prompt_tokens, completion_tokens, cost_usd, created_at`). RLS: users can read only their own.
  `ask-brain`'s daily limit depends on it.

## Scheduled jobs, webhook & keys

- **Two kinds of service role key exist:** older `ey...` and newer `sb_secret_...`. Edge Functions
  get the **newer** one as `SUPABASE_SERVICE_ROLE_KEY` and compare it exactly, so **every caller
  must send the newer key** or the locks refuse it. (Found the hard way, Dec 2026.)
- **Database Webhook `enrich-on-insert`** (Integrations → Database Webhooks): INSERT on `thoughts`
  → `enrich-thought`, header `Authorization: Bearer <newer service role key>`.
- **Vault secret `service_role_key`** (Integrations → Vault): the newer key, no "Bearer". Used by
  cron jobs so the key is never written into SQL.
- **Cron jobs** (`cron.job`):
  - `weekly-brain-digest` — `0 15 * * 0` (Sundays 15:00 UTC) → `weekly-digest`, key from Vault.
  - `keep-brain-awake` — `0 9 * * 0,3` → reads `rest/v1/thoughts?limit=...` with the public key so
    the free plan doesn't pause the project. Returns nothing (RLS), costs nothing. Leave it.
- **Checking a key without seeing it:** compare styles with SQL, e.g.
  `case when decrypted_secret like 'sb_secret_%' then 'newer' ... end`. Webhook replies are
  readable for a few hours in `net._http_response` (the dashboard's function logs were empty).
- **New sign-ups are switched off** in Supabase Auth; the app's "Create one" link is hidden.
- **Spending caps (Dec 2026):** Anthropic auto-reload off + $20/month limit; OpenRouter key limit $1;
  Supadata free plan; Supabase and Vercel free plans. Worst case ≈ $21/month.

## Secrets (names only — never write values into code or this file)

Edge Function secrets in Supabase: `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` (automatic),
`OPENROUTER_API_KEY`, `ANTHROPIC_API_KEY`, `LLM_PROVIDER`, `LLM_MODEL`, `OWNER_USER_ID`,
`MCP_ACCESS_KEY`, `SUPADATA_API_KEY` (YouTube transcripts), and the Telegram ones
(`TELEGRAM_BOT_TOKEN`, `TELEGRAM_OWNER_CHAT_ID`, `TELEGRAM_WEBHOOK_SECRET`).
Optional, for emailing the digest: `RESEND_API_KEY`, `DIGEST_EMAIL_TO`, `DIGEST_EMAIL_FROM`.

## Rules (learned the hard way — follow them)

1. **No secrets in the browser.** Nothing in `index.html`/`config.js` beyond the anon key.
2. **Service role code must filter by user itself.** The service role key skips RLS, so every
   query from such a function needs an explicit `user_id` filter (or `p_user_id` for RPCs).
   Server code that saves thoughts must set `user_id`.
3. **Never trust a user id from a request body.** Get it from the verified login token.
4. **Functions that spend money (AI calls) must check who is calling** — service role only,
   or a verified user. `verify_jwt` alone is not enough: the public anon key passes it.
5. **Changing a SQL function's inputs:** `create or replace` makes a second overload
   ("function is not unique"). Drop the old one by its exact signature first, then create.
6. **New views in `public`** default to the owner's rights and are readable with the anon
   key: set `security_invoker = true` and revoke from anon/authenticated unless the app needs them.
7. **New tables:** enable RLS. Add policies only for what the app needs.
8. **Long content:** don't return whole transcripts to an AI or the UI — preview + matched chunk.
9. **Test before calling it done:** after editing an Edge Function, check it actually boots
   (a duplicate variable name once broke the MCP server). Deploy, then try it.
10. **Never put the service role key in a command line.** In PowerShell use
    `$key = Read-Host "Paste your service role key"` and reference `$key`.

## Commands

```powershell
# Deploy one function (add --no-verify-jwt ONLY for open-brain-mcp)
npx supabase functions deploy FUNCTION_NAME --project-ref dnuyaymlxgydcbfohzrg

# Save and publish (Vercel redeploys the app from master)
git add .
git commit -m "Describe the change"
git push
```

SQL changes are run by Logan in the Supabase dashboard SQL Editor — give him the exact SQL,
explain what it does, and make it safe to run twice where possible.

## Known to-dos (spotted, not done yet)

- **Supadata secret not confirmed:** `SUPADATA_API_KEY` is listed above from the code; Logan
  has a free Supadata plan but hasn't confirmed the secret is set. Check before relying on it.
- **YouTube channel name isn't saved** on capture (`capture-youtube` and the app's YouTube tab
  both get `author_name` from oEmbed but drop it). `ask-brain` looks it up live instead. If
  saving it later, put it in `metadata.author` only, not in `content`: `dedup_key` is
  `md5(content)`, so changing the content format would make re-saved videos duplicate.
- **Transcript timestamp clutter** like "12:3612 minutes, 36 seconds" is mixed into saved
  YouTube transcripts. Makes notes harder to read and slightly worse for search.
- **Ask reads only slices of long videos** (max 2 passages × 1,500 chars per video), so answers
  about long videos can be partial. Could raise it, at a bit more cost per ask.
- **Ask from Telegram** (Jarvis plan step 1, "later also in Telegram").

## How to work with me

1. **I'm still learning to code.** Explain what you're doing and why in plain words, and
   explain any technical term the first time you use it.
2. **Plan first.** Always make a plan and wait for my go-ahead before changing anything.
3. **One small step at a time.** After each step, tell me exactly how to test it, and wait
   for me to confirm it works before moving on.
4. **Ask before risky actions.** Ask me before every deploy, git commit, git push, or anything
   that deletes files or data. Tell me what the command does before I approve it.
5. **Never run SQL on my database yourself.** Give me the exact SQL to run in the Supabase
   SQL Editor, explain what it does, and make it safe to run twice when possible.
6. **Don't guess.** If you're unsure how something in my project works or what's in my
   database, check the code or ask me to run a query and show you the result.
7. **No secrets.** Never put secret keys in code, in `index.html`, or in chat. Follow the
   Rules section above.
8. **Watch AI costs.** Tell me if a feature will make a lot of AI calls, and suggest a limit.
9. **If something breaks, stop.** Explain what went wrong in simple terms before trying to fix it.
10. **Keep this file up to date.** When a feature is done and working, update CLAUDE.md with
    what we built.
11. **End each reply with a short "What to do next"** so I always know my next step.
