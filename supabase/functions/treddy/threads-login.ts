// Signing in with Threads, for the two reasons anyone does:
//   authorize  an assistant is connecting (mcp-oauth.ts started it): the
//              Threads account proves who the owner is, and the browser goes
//              back to the assistant with an authorization code.
//   connect    the owner is adding, or signing in again to, a Threads account
//              from a one-time link the connect_account tool made.
//
// Who gets in through `authorize`: an account already connected to Treddy, or
// one named in TREDDY_ALLOWED_USERNAMES (how the very first sign-in works).
// Anyone else is turned away before anything about them is stored. A connect
// link needs no such check: only a signed-in owner's chat can make one.
//
// The trip is tied to the browser that began it with a cookie the Worker sets
// (browser_secret here), so a sign-in someone else started can't be finished
// by sending the owner a Threads link.
//
// Routes (the Worker renders their answers):
//   POST connect/start             ← GET /connect?t=<link token>
//   POST oauth/threads-callback    ← GET /threads/callback
//   GET  threads-oauth             where Threads itself sends the browser; it
//                                  only passes it on to /threads/callback

import { json, sql } from "./db.ts";
import { publicURL, randomToken, sha256Hex } from "./mcp-auth.ts";
import { authorizeURL, exchangeSignInCode, fetchProfile } from "./threads-api.ts";

const AUTH_CODE_SECONDS = 60;
const LINK_MINUTES = 10;

export function withParams(uri: string, params: Record<string, string | null | undefined>): string {
  const url = new URL(uri);
  for (const [key, value] of Object.entries(params)) {
    if (value !== null && value !== undefined) url.searchParams.set(key, value);
  }
  return url.toString();
}

/// The redirect URI registered in the Meta app, letter for letter. It is the
/// one from when Treddy was an app; the cookie that ties a sign-in to its
/// browser belongs to the Worker's address, so this only forwards there.
const REDIRECT_URI = "https://ttjzshiaatqvszckjlhw.supabase.co/functions/v1/treddy/threads-oauth";

/// Proves nothing and stores nothing: the state and the browser's cookie are
/// checked in handleThreadsCallback, once the browser is on the Worker.
export function handleThreadsRedirect(req: Request): Response {
  const base = publicURL();
  if (!base) return errorPage("Treddy is off.", 503);
  const given = new URL(req.url).searchParams;
  return new Response(null, {
    status: 302,
    headers: {
      Location: withParams(`${base}/threads/callback`, {
        code: given.get("code"),
        state: given.get("state"),
        error: given.get("error"),
      }),
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    },
  });
}

export async function beginThreadsLogin(): Promise<{
  threadsURL: string;
  browserSecret: string;
  stateHash: string;
  browserHash: string;
}> {
  const clientID = Deno.env.get("TREDDY_THREADS_APP_ID");
  if (!clientID) throw new Error("TREDDY_THREADS_APP_ID is not set");
  const state = randomToken("");
  const browserSecret = randomToken("");
  return {
    threadsURL: authorizeURL(clientID, REDIRECT_URI, state),
    browserSecret,
    stateHash: await sha256Hex(state),
    browserHash: await sha256Hex(browserSecret),
  };
}

/// A one-time address where the owner signs in to one more Threads account.
export async function createConnectLink(userID: string): Promise<{ url: string; minutes: number }> {
  const base = publicURL();
  if (!base) throw new Error("TREDDY_MCP_PUBLIC_URL is not set");
  const token = randomToken("");
  await sql`
    insert into treddy.login_flows (kind, link_hash, user_id, expires_at)
    values ('connect', ${await sha256Hex(token)}, ${userID},
            now() + make_interval(mins => ${LINK_MINUTES}))`;
  return { url: `${base}/connect?t=${token}`, minutes: LINK_MINUTES };
}

function errorPage(message: string, status = 400): Response {
  return json({ page: "error", error_description: message }, status);
}

const EXPIRED = "This link has expired or was already used. Ask for a new one in the chat.";

export async function handleConnectStart(req: Request): Promise<Response> {
  const base = publicURL();
  if (!base) return errorPage("Treddy is off.", 503);
  const body = await req.json().catch(() => null);
  if (typeof body?.token !== "string" || body.token.length > 100) return errorPage(EXPIRED);
  const login = await beginThreadsLogin();
  // Opening the page doesn't spend the link, so a reload or a chat app's
  // link preview is harmless; the latest opening is the one that counts.
  const rows = await sql`
    update treddy.login_flows
    set state_hash = ${login.stateHash}, browser_hash = ${login.browserHash}
    where link_hash = ${await sha256Hex(body.token)} and kind = 'connect'
      and status = 'pending' and expires_at > now()
    returning id`;
  if (rows.length === 0) return errorPage(EXPIRED, 404);
  return json({ page: "connect", threads_url: login.threadsURL, browser_secret: login.browserSecret });
}

function isAllowedUsername(username: string): boolean {
  const allowed = (Deno.env.get("TREDDY_ALLOWED_USERNAMES") ?? "")
    .split(",").map((name) => name.trim().replace(/^@/, "").toLowerCase()).filter(Boolean);
  return allowed.includes(username.toLowerCase());
}

/// Whose account this is, for someone signing in; null turns them away. An
/// allowed name that is new here becomes a new owner.
async function ownerFor(profile: { id: string; username: string }): Promise<string | null> {
  const known = await sql`
    select user_id, access_token is not null as connected
    from treddy.accounts where threads_user_id = ${profile.id}`;
  if (known.length > 0 && (known[0].connected || isAllowedUsername(profile.username))) {
    return known[0].user_id;
  }
  if (!isAllowedUsername(profile.username)) return null;
  const created = await sql`insert into treddy.users default values returning id`;
  return created[0].id;
}

/// False when the account already belongs to another owner.
async function saveAccount(
  userID: string,
  profile: { id: string; username: string },
  token: { accessToken: string; expiresInSeconds: number },
): Promise<boolean> {
  const rows = await sql`
    insert into treddy.accounts (threads_user_id, user_id, username, access_token, token_expires_at)
    values (${profile.id}, ${userID}, ${profile.username}, ${token.accessToken},
            now() + make_interval(secs => ${token.expiresInSeconds}))
    on conflict (threads_user_id) do update set
      username = excluded.username,
      access_token = excluded.access_token,
      token_expires_at = excluded.token_expires_at,
      needs_reauth = false
    where treddy.accounts.user_id = excluded.user_id
    returning threads_user_id`;
  return rows.length > 0;
}

export async function handleThreadsCallback(req: Request): Promise<Response> {
  const base = publicURL();
  if (!base) return errorPage("Treddy is off.", 503);
  const body = await req.json().catch(() => null);
  const { state, browser_secret: browserSecret, code } = body ?? {};
  const startAgain = "This sign-in has expired. Start again from the chat.";
  if (typeof state !== "string" || typeof browserSecret !== "string") return errorPage(startAgain);

  // Spending the state first: a trip ends once, however it ends.
  const flows = await sql`
    update treddy.login_flows set state_hash = null
    where state_hash = ${await sha256Hex(state)} and browser_hash = ${await sha256Hex(browserSecret)}
      and status = 'pending' and expires_at > now()
    returning id, kind, user_id, redirect_uri, client_state`;
  const flow = flows[0];
  if (!flow) return errorPage(startAgain);

  const clientID = Deno.env.get("TREDDY_THREADS_APP_ID");
  const clientSecret = Deno.env.get("TREDDY_THREADS_APP_SECRET");
  if (!clientID || !clientSecret) return errorPage("Treddy isn't set up for signing in.", 503);

  if (typeof code !== "string" || code.length === 0) {
    if (flow.kind === "authorize") {
      return json({
        page: "redirect",
        redirect: withParams(flow.redirect_uri, {
          error: "access_denied",
          error_description: "Declined in Threads",
          state: flow.client_state,
        }),
      });
    }
    return errorPage("Threads sign-in was cancelled. The link still works: open it again to retry.");
  }

  let token: { accessToken: string; expiresInSeconds: number };
  let profile: { id: string; username: string };
  try {
    token = await exchangeSignInCode(clientID, clientSecret, REDIRECT_URI, code);
    profile = await fetchProfile(token.accessToken);
  } catch (error) {
    console.error("Threads sign-in failed", error instanceof Error ? error.message : error);
    return errorPage("Threads didn't accept the sign-in. Start again from the chat.", 502);
  }

  const userID = flow.kind === "connect" ? flow.user_id as string : await ownerFor(profile);
  if (!userID) {
    return errorPage(
      `@${profile.username} can't sign in to Treddy. Sign in to Threads with an account that is ` +
        "already connected, then add this one from the chat.",
      403,
    );
  }
  if (!(await saveAccount(userID, profile, token))) {
    return errorPage(`@${profile.username} already belongs to someone else in Treddy.`, 409);
  }

  if (flow.kind === "connect") {
    await sql`update treddy.login_flows set status = 'used' where id = ${flow.id}`;
    return json({ page: "connected", username: profile.username });
  }

  const authCode = randomToken("code_");
  await sql`
    update treddy.login_flows
    set status = 'issued', user_id = ${userID}, auth_code_hash = ${await sha256Hex(authCode)},
        auth_code_expires_at = now() + make_interval(secs => ${AUTH_CODE_SECONDS})
    where id = ${flow.id}`;
  return json({
    page: "redirect",
    redirect: withParams(flow.redirect_uri, { code: authCode, state: flow.client_state }),
  });
}
