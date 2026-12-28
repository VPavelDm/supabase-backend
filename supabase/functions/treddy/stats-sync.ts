// Copies an account's posts and their numbers from Threads into the treddy
// schema: every night for every account (job `treddy-collect-stats`), and
// whenever someone asks for statistics. A post Threads lists is published;
// there is no other source for that.

import { isCronCall, json, sql } from "./db.ts";
import { recordJobRun } from "./jobs.ts";
import {
  fetchFollowerCount,
  fetchOwnPosts,
  fetchPostInsights,
  orNull,
  ThreadsAPIError,
} from "./threads-api.ts";
import type { Account } from "./tool-kit.ts";

const DAY = 86_400_000;
const MAX_POSTS = 300;
const INSIGHTS_AT_ONCE = 8;
/// Asking twice in one conversation doesn't read Threads twice.
const FRESH_MS = 10 * 60_000;
/// How long a post's numbers are recorded daily; most of its life is over by
/// then, and the comparisons look at the first week.
export const DAILY_WINDOW_DAYS = 31;
const FIRST_SYNC_DAYS = 90;

export async function mapLimited<T, R>(
  items: T[],
  limit: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index]);
    }
  }));
  return results;
}

/// Ties a live post to the plan it is identical to (spacing aside), so an
/// unedited post never depends on the assistant remembering to. Only plans
/// written before the post went out count, the one planned nearest to it
/// first, and never a post the owner already decided about.
export async function linkIdenticalPosts(threadsUserID: string): Promise<number> {
  const pairs = await sql`
    select live.media_id, p.id
    from treddy.published_posts live
    join treddy.planned_posts p
      on p.threads_user_id = live.threads_user_id
      and p.deleted_at is null
      and p.created_at <= live.published_at
      and btrim(regexp_replace(p.text, '\\s+', ' ', 'g')) =
          btrim(regexp_replace(live.text, '\\s+', ' ', 'g'))
    where live.threads_user_id = ${threadsUserID}
      and live.link_source is null and live.removed_at is null and live.text <> ''
      and not exists (select 1 from treddy.published_posts other where other.planned_post_id = p.id)
    order by abs(extract(epoch from p.scheduled_at - live.published_at))`;
  const usedPosts = new Set<string>();
  const usedPlans = new Set<string>();
  for (const { media_id, id } of pairs) {
    if (usedPosts.has(media_id) || usedPlans.has(id)) continue;
    usedPosts.add(media_id);
    usedPlans.add(id);
    await sql`
      update treddy.published_posts set planned_post_id = ${id}, link_source = 'exact'
      where media_id = ${media_id} and link_source is null
        and not exists (select 1 from treddy.published_posts where planned_post_id = ${id})`;
  }
  return usedPosts.size;
}

/// Reads everything posted between two times. Throws ThreadsAPIError when
/// Threads refuses; an expired sign-in is also remembered on the account.
export async function syncAccount(
  account: Pick<Account, "threads_user_id" | "access_token">,
  since: Date,
  until: Date = new Date(),
): Promise<{ posts: number; truncated: boolean }> {
  const token = account.access_token;
  const id = account.threads_user_id;
  if (!token) return { posts: 0, truncated: false };
  const upToNow = Date.now() - until.getTime() < 60_000;
  try {
    const fetched = await fetchOwnPosts(token, since, upToNow ? null : until, MAX_POSTS + 1);
    const truncated = fetched.length > MAX_POSTS;
    // A repost of someone else's post is listed too, but it isn't theirs.
    const posts = fetched.slice(0, MAX_POSTS).filter((post) => post.media_type !== "REPOST_FACADE");

    const numbers = await mapLimited(posts, INSIGHTS_AT_ONCE, async (post) => {
      try {
        return await fetchPostInsights(token, post.id);
      } catch (error) {
        if (error instanceof ThreadsAPIError && error.isAuthError) throw error;
        // One post's numbers missing is no reason to lose the rest.
        console.error("post insights unavailable", error instanceof Error ? error.message : error);
        return null;
      }
    });
    const followers = await orNull("follower count", fetchFollowerCount(token));
    const now = new Date();
    const day = now.toISOString().slice(0, 10);

    await sql.begin(async (tx) => {
      if (posts.length > 0) {
        const rows = posts.map((post) => ({
          media_id: post.id,
          threads_user_id: id,
          text: post.text,
          permalink: post.permalink,
          media_type: post.media_type,
          is_quote_post: post.is_quote_post,
          published_at: new Date(post.timestamp),
        }));
        await tx`
          insert into treddy.published_posts ${tx(rows)}
          on conflict (media_id) do update set
            text = excluded.text, permalink = excluded.permalink, removed_at = null`;
        const stats = posts.flatMap((post, index) => {
          const found = numbers[index];
          return found
            ? [{
              media_id: post.id,
              day,
              captured_at: now,
              views: found.views ?? 0,
              likes: found.likes ?? 0,
              replies: found.replies ?? 0,
              reposts: found.reposts ?? 0,
              quotes: found.quotes ?? 0,
              shares: found.shares ?? 0,
            }]
            : [];
        });
        if (stats.length > 0) {
          await tx`
            insert into treddy.post_stats_daily ${tx(stats)}
            on conflict (media_id, day) do update set
              captured_at = excluded.captured_at, views = excluded.views, likes = excluded.likes,
              replies = excluded.replies, reposts = excluded.reposts, quotes = excluded.quotes,
              shares = excluded.shares`;
        }
      }
      // Gone from a complete list means gone from Threads. The minute at
      // either end keeps rounding from accusing a post that is still there.
      if (!truncated) {
        await tx`
          update treddy.published_posts set removed_at = now()
          where threads_user_id = ${id} and removed_at is null
            and published_at > ${new Date(since.getTime() + 60_000)}
            and published_at < ${new Date(until.getTime() - 60_000)}
            and media_id <> all(${posts.map((post) => post.id)})`;
      }
      if (followers !== null) {
        await tx`
          insert into treddy.account_stats_daily (threads_user_id, day, followers, captured_at)
          values (${id}, ${day}, ${followers}, ${now})
          on conflict (threads_user_id, day) do update set
            followers = excluded.followers, captured_at = excluded.captured_at`;
      }
      // Only a reading that reaches the present says anything about freshness.
      if (upToNow) {
        await tx`
          update treddy.accounts set synced_at = ${now}, synced_from = ${since}
          where threads_user_id = ${id}`;
      }
    });
    await linkIdenticalPosts(id);
    return { posts: posts.length, truncated };
  } catch (error) {
    if (error instanceof ThreadsAPIError && error.isAuthError) {
      await sql`update treddy.accounts set needs_reauth = true where threads_user_id = ${id}`;
    }
    throw error;
  }
}

/// Brings an account up to date for a question about `since`–`until`. Never
/// throws: old numbers with a warning beat none.
export async function refreshAccount(account: Account, since: Date, until: Date): Promise<string | null> {
  if (!account.access_token) return "This account is disconnected, so these are the numbers Treddy last saw.";
  const expired = "Threads no longer accepts the sign-in, so these are the numbers Treddy last saw. " +
    "Offer the user a connect_account link to sign in again.";
  if (account.needs_reauth) return expired;
  if (
    account.synced_at && Date.now() - account.synced_at.getTime() < FRESH_MS &&
    account.synced_from && account.synced_from <= since
  ) return null;
  try {
    const { truncated } = await syncAccount(account, since, until);
    return truncated
      ? `Only the newest ${MAX_POSTS} posts of this period were read; ask for a shorter period to see the others.`
      : null;
  } catch (error) {
    if (error instanceof ThreadsAPIError && error.isAuthError) return expired;
    console.error("stats refresh failed", error instanceof Error ? error.message : error);
    const limited = error instanceof ThreadsAPIError && [4, 17, 32, 613].includes(error.code ?? -1);
    const reason = limited
      ? "Threads' rate limit for this account is reached"
      : error instanceof ThreadsAPIError
      ? `Threads refused the request ("${error.message}")`
      : "Threads couldn't be reached";
    return `${reason}, so these are the numbers Treddy last saw.`;
  }
}

export async function handleCollectStats(req: Request): Promise<Response> {
  if (!await isCronCall(req)) return json({ error: "Unauthorized" }, 401);
  const startedAt = new Date();
  let collected = 0;
  let failed = 0;
  const problems: string[] = [];
  const accounts = await sql`
    select threads_user_id, access_token, synced_at from treddy.accounts
    where access_token is not null and not needs_reauth`;
  for (const account of accounts) {
    try {
      const days = account.synced_at ? DAILY_WINDOW_DAYS : FIRST_SYNC_DAYS;
      await syncAccount(account as unknown as Account, new Date(Date.now() - days * DAY));
      collected += 1;
    } catch (error) {
      failed += 1;
      const message = error instanceof Error ? error.message : String(error);
      problems.push(`${account.threads_user_id}: ${message}`);
      console.error("collecting stats failed", account.threads_user_id, message);
    }
  }
  await recordJobRun("collect-stats", startedAt, collected, failed, problems.join("; ") || undefined);
  return json({ collected, failed });
}
