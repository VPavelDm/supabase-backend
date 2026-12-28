// Treddy's slug in the shared project: every route lives under
//   https://<project>.supabase.co/functions/v1/treddy/<route>
// so this Supabase project can host several apps side by side. Deploys with
// JWT verification off (config.toml): each route carries its own auth.
//
// Treddy has no app. It is an MCP server that Claude or ChatGPT connects to:
// statistics of the owner's Threads accounts, voices, account briefs and
// planned posts. It never publishes. People and assistants reach it through
// the workers/treddy-mcp Cloudflare Worker at TREDDY_MCP_PUBLIC_URL, which
// also renders the sign-in pages.
//
// Secrets:
//   TREDDY_MCP_PUBLIC_URL (the Worker's public origin; unset = off),
//   TREDDY_RELAY_SECRET (proves a caller's IP came through the Worker),
//   TREDDY_THREADS_APP_ID, TREDDY_THREADS_APP_SECRET (the Meta app; its
//   redirect URI is the threads-oauth route, see threads-login.ts),
//   TREDDY_ALLOWED_USERNAMES (Threads usernames, comma separated, that may
//   sign in without being connected already: how the first sign-in works)

import { handler } from "./routes.ts";

Deno.serve(handler);
