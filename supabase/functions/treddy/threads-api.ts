// Threads Graph API calls: signing in, keeping the token alive, and reading
// the account's own posts and numbers. There is deliberately nothing here
// that writes to Threads, and SCOPES never asks for the right to.

const GRAPH = "https://graph.threads.net/v1.0";

/// Reading posts and their numbers. Never `threads_content_publish`.
const SCOPES = ["threads_basic", "threads_manage_insights"];

/// Where the browser goes to sign in.
export function authorizeURL(clientID: string, redirectURI: string, state: string): string {
  const url = new URL("https://threads.net/oauth/authorize");
  url.searchParams.set("client_id", clientID);
  url.searchParams.set("redirect_uri", redirectURI);
  url.searchParams.set("scope", SCOPES.join(","));
  url.searchParams.set("response_type", "code");
  url.searchParams.set("state", state);
  return url.toString();
}

/// Turns the code Threads sent back into a long-lived (60-day) token.
export async function exchangeSignInCode(
  clientID: string,
  clientSecret: string,
  redirectURI: string,
  code: string,
): Promise<{ accessToken: string; expiresInSeconds: number }> {
  const short = await parseOrThrow(
    await fetch("https://graph.threads.net/oauth/access_token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: clientID,
        client_secret: clientSecret,
        grant_type: "authorization_code",
        redirect_uri: redirectURI,
        code,
      }),
    }),
  );
  // A GET, as Meta documents it: a POST to this path is a different request,
  // which refuses every account with "must be in the list of Threads
  // testers". The secret stays out of our logs: this URL is never logged.
  const url = new URL("https://graph.threads.net/access_token");
  url.searchParams.set("grant_type", "th_exchange_token");
  url.searchParams.set("client_secret", clientSecret);
  url.searchParams.set("access_token", String(short.access_token));
  const long = await parseOrThrow(await fetch(url));
  return {
    accessToken: String(long.access_token),
    expiresInSeconds: Number(long.expires_in ?? 60 * 60 * 24 * 60),
  };
}

/// The token goes in a header, never the URL: URLs end up in logs.
function authorized(token: string, method = "GET"): RequestInit {
  return { method, headers: { Authorization: `Bearer ${token}` } };
}

/// Threads wraps failures as {error: {message, code}}; code 190 means the
/// token is dead and the account needs a fresh sign-in.
export class ThreadsAPIError extends Error {
  constructor(message: string, readonly code: number | null) {
    super(message);
  }
  get isAuthError(): boolean {
    return this.code === 190;
  }
}

async function parseOrThrow(res: Response): Promise<Record<string, unknown>> {
  const body = await res.json().catch(() => ({}));
  if (res.ok) return body;
  const error = body?.error ?? {};
  throw new ThreadsAPIError(
    String(error.message ?? `Threads returned ${res.status}`),
    typeof error.code === "number" ? error.code : null,
  );
}

export async function fetchProfile(
  token: string,
): Promise<{ id: string; username: string }> {
  const url = new URL(`${GRAPH}/me`);
  url.searchParams.set("fields", "id,username");
  const body = await parseOrThrow(await fetch(url, authorized(token)));
  return { id: String(body.id), username: String(body.username ?? "") };
}

export async function refreshToken(
  token: string,
): Promise<{ accessToken: string; expiresInSeconds: number }> {
  const url = new URL(`${GRAPH}/refresh_access_token`);
  url.searchParams.set("grant_type", "th_refresh_token");
  const body = await parseOrThrow(await fetch(url, authorized(token)));
  return {
    accessToken: String(body.access_token),
    expiresInSeconds: Number(body.expires_in ?? 60 * 60 * 24 * 60),
  };
}

// MARK: - Reading the account's own posts and their numbers

export interface OwnPost {
  id: string;
  text: string;
  timestamp: string;
  permalink: string | null;
  media_type: string;
  is_quote_post: boolean;
}

/// The user's own top-level posts since a time, newest first, at most `limit`
/// of them. `until` is for periods that ended: Threads refuses an end later
/// than its own clock says, so "up to now" is asked for with null. Replies (and so the follow-ups of a chain) aren't here:
/// Threads lists those under /me/replies.
export async function fetchOwnPosts(
  token: string,
  since: Date,
  until: Date | null,
  limit: number,
): Promise<OwnPost[]> {
  const posts: OwnPost[] = [];
  let after: string | null = null;
  while (posts.length < limit) {
    const url = new URL(`${GRAPH}/me/threads`);
    url.searchParams.set("fields", "id,text,timestamp,permalink,media_type,is_quote_post");
    url.searchParams.set("since", String(Math.floor(since.getTime() / 1000)));
    if (until) url.searchParams.set("until", String(Math.floor(until.getTime() / 1000)));
    url.searchParams.set("limit", "100");
    if (after) url.searchParams.set("after", after);
    const body = await parseOrThrow(await fetch(url, authorized(token)));
    const page = Array.isArray(body.data) ? body.data as Record<string, unknown>[] : [];
    for (const item of page) {
      posts.push({
        id: String(item.id),
        text: typeof item.text === "string" ? item.text : "",
        timestamp: String(item.timestamp ?? ""),
        permalink: typeof item.permalink === "string" ? item.permalink : null,
        media_type: String(item.media_type ?? ""),
        is_quote_post: item.is_quote_post === true,
      });
    }
    const paging = body.paging as { next?: string; cursors?: { after?: string } } | undefined;
    after = paging?.next ? paging.cursors?.after ?? null : null;
    if (!after || page.length === 0) break;
  }
  return posts.slice(0, limit);
}

/// Reads `{data: [{name, values: [{value}]} | {name, total_value: {value}}]}`
/// into name → number; a series (one value per day) is summed.
function insightNumbers(body: Record<string, unknown>): Record<string, number> {
  const numbers: Record<string, number> = {};
  for (const item of Array.isArray(body.data) ? body.data as Record<string, unknown>[] : []) {
    const name = String(item.name);
    const total = (item.total_value as { value?: unknown } | undefined)?.value;
    if (typeof total === "number") {
      numbers[name] = total;
    } else if (Array.isArray(item.values)) {
      numbers[name] = (item.values as { value?: unknown }[])
        .reduce((sum, entry) => sum + (typeof entry.value === "number" ? entry.value : 0), 0);
    }
  }
  return numbers;
}

const POST_METRICS = ["views", "likes", "replies", "reposts", "quotes", "shares"] as const;

/// Lifetime numbers of one of the user's posts (needs threads_manage_insights).
export async function fetchPostInsights(token: string, mediaID: string): Promise<Record<string, number>> {
  const url = new URL(`${GRAPH}/${encodeURIComponent(mediaID)}/insights`);
  url.searchParams.set("metric", POST_METRICS.join(","));
  return insightNumbers(await parseOrThrow(await fetch(url, authorized(token))));
}

/// Account-wide numbers between two times: `views` here is profile views,
/// and the others count interactions on any of the user's posts during the
/// window, old ones included.
export async function fetchAccountInsights(
  token: string,
  since: Date,
  until: Date,
): Promise<Record<string, number>> {
  const url = new URL(`${GRAPH}/me/threads_insights`);
  url.searchParams.set("metric", "views,likes,replies,reposts,quotes");
  url.searchParams.set("since", String(Math.floor(since.getTime() / 1000)));
  url.searchParams.set("until", String(Math.floor(until.getTime() / 1000)));
  return insightNumbers(await parseOrThrow(await fetch(url, authorized(token))));
}

/// Today's follower count; this metric takes no time range.
export async function fetchFollowerCount(token: string): Promise<number | null> {
  const url = new URL(`${GRAPH}/me/threads_insights`);
  url.searchParams.set("metric", "followers_count");
  const numbers = insightNumbers(await parseOrThrow(await fetch(url, authorized(token))));
  return numbers.followers_count ?? null;
}

/// For numbers a report can do without: null when Threads refuses, with the
/// reason in the logs.
export async function orNull<T>(what: string, request: Promise<T>): Promise<T | null> {
  try {
    return await request;
  } catch (error) {
    console.error(`${what} unavailable`, error instanceof Error ? error.message : error);
    return null;
  }
}
