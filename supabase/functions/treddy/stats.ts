// The statistics tools: how the posts did, how the voices did, and tying
// posts that were edited before publishing to the plan they came from.

import { sql } from "./db.ts";
import { isUUID } from "./mcp-auth.ts";
import { connectionOf, currentBrief } from "./accounts.ts";
import { localTime } from "./post-blocks.ts";
import { DAILY_WINDOW_DAYS, mapLimited, refreshAccount } from "./stats-sync.ts";
import { fetchAccountInsights, orNull } from "./threads-api.ts";
import {
  baselines,
  engagementRate,
  median,
  performance,
  type Snapshot,
  sum,
  type Totals,
  viewsAtAge,
} from "./metrics.ts";
import {
  type Account,
  ACCOUNT_OR_ALL_ARG,
  accountsFor,
  APPROVAL,
  type Args,
  batch,
  CHANGES,
  parseInstant,
  Problems,
  READS,
  type Tool,
  ToolError,
} from "./tool-kit.ts";

const DAY = 86_400_000;
const MAX_PERIOD_DAYS = 365;
const MAX_LISTED = 100;
const MAX_TO_LINK = 30;
/// A plan more than this from when a post went out is not where it came from.
const LINK_WINDOW_DAYS = 14;
const MAX_EDITS_PER_VOICE = 5;

function daysArg(args: Args, fallback: number): number {
  const days = args.days ?? fallback;
  if (!Number.isInteger(days) || (days as number) < 1 || (days as number) > MAX_PERIOD_DAYS) {
    throw new ToolError(`days must be a whole number from 1 to ${MAX_PERIOD_DAYS}.`);
  }
  return days as number;
}

interface PostRow {
  media_id: string;
  threads_user_id: string;
  text: string;
  permalink: string | null;
  media_type: string;
  published_at: Date;
  planned_text: string | null;
  voice_id: string | null;
  voice_version: number | null;
  voice: string | null;
  lifetime: Totals | null;
  snapshots: Snapshot[];
}

/// Live posts of a period, newest first, with the voice their plan had.
async function postsBetween(ids: string[], from: Date, to: Date): Promise<PostRow[]> {
  const posts = await sql`
    select live.media_id, live.threads_user_id, live.text, live.permalink, live.media_type,
           live.published_at, p.text as planned_text, p.voice_id, p.voice_version, v.name as voice
    from treddy.published_posts live
    left join treddy.planned_posts p on p.id = live.planned_post_id
    left join treddy.voices v on v.id = p.voice_id
    where live.threads_user_id = any(${ids}) and live.removed_at is null
      and live.published_at >= ${from} and live.published_at < ${to}
    order by live.published_at desc`;
  const stats = await sql`
    select s.media_id, s.captured_at, s.views, s.likes, s.replies, s.reposts, s.quotes, s.shares
    from treddy.post_stats_daily s
    where s.media_id = any(${posts.map((post) => post.media_id)})
    order by s.media_id, s.captured_at`;
  const byPost = new Map<string, (Snapshot & Totals)[]>();
  for (const row of stats) {
    const list = byPost.get(row.media_id) ?? [];
    list.push(row as unknown as Snapshot & Totals);
    byPost.set(row.media_id, list);
  }
  return posts.map((post) => {
    const snapshots = byPost.get(post.media_id) ?? [];
    const last = snapshots.at(-1);
    return {
      ...post,
      lifetime: last
        ? {
          views: last.views,
          likes: last.likes,
          replies: last.replies,
          reposts: last.reposts,
          quotes: last.quotes,
          shares: last.shares,
        }
        : null,
      snapshots,
    } as unknown as PostRow;
  });
}

// MARK: - Posts still to be tied to a plan

const LINK_NOTE =
  "Before anything else, compare these published posts with the planned ones: the user often edits a " +
  "post before publishing it. Show the user the pairs you recognise as one list and, after they agree, " +
  "save them with link_posts. Ask about a pair only when you really can't tell. Posts that clearly come " +
  "from no plan are the user's own: leave them, without asking.";

async function postsToLink(accounts: Account[]) {
  const ids = accounts.map((account) => account.threads_user_id);
  const published = await sql`
    select live.media_id, live.threads_user_id, live.published_at, live.text
    from treddy.published_posts live
    where live.threads_user_id = any(${ids}) and live.link_source is null
      and live.removed_at is null and live.text <> ''
      and live.published_at > now() - interval '60 days'
      and exists (
        select 1 from treddy.planned_posts p
        where p.threads_user_id = live.threads_user_id and p.deleted_at is null
          and p.created_at <= live.published_at
          and p.scheduled_at between live.published_at - make_interval(days => ${LINK_WINDOW_DAYS})
                                 and live.published_at + make_interval(days => ${LINK_WINDOW_DAYS})
          and not exists (select 1 from treddy.published_posts other where other.planned_post_id = p.id))
    order by live.published_at desc limit ${MAX_TO_LINK}`;
  if (published.length === 0) return {};
  const times = published.map((post) => post.published_at.getTime());
  const planned = await sql`
    select p.id, p.threads_user_id, p.scheduled_at, p.text, v.name as voice
    from treddy.planned_posts p
    left join treddy.voices v on v.id = p.voice_id
    where p.threads_user_id = any(${[...new Set(published.map((post) => post.threads_user_id))]})
      and p.deleted_at is null
      and p.created_at <= ${new Date(Math.max(...times))}
      and p.scheduled_at between ${new Date(Math.min(...times) - LINK_WINDOW_DAYS * DAY)}
                             and ${new Date(Math.max(...times) + LINK_WINDOW_DAYS * DAY)}
      and not exists (select 1 from treddy.published_posts live where live.planned_post_id = p.id)
    order by p.scheduled_at limit 100`;
  const username = (id: string) => accounts.find((account) => account.threads_user_id === id)!.username;
  return {
    posts_to_link: {
      what_to_do: LINK_NOTE,
      published: published.map((post) => ({
        post_id: post.media_id,
        account: username(post.threads_user_id),
        published_at: post.published_at,
        text: post.text,
      })),
      planned: planned.map((post) => ({
        planned_post_id: post.id,
        account: username(post.threads_user_id),
        scheduled_at: post.scheduled_at,
        voice: post.voice,
        text: post.text,
      })),
    },
  };
}

// MARK: - get_post_stats

function shorten(text: string): string {
  const characters = [...text];
  return characters.length > 280 ? `${characters.slice(0, 280).join("")}…` : text;
}

async function accountStats(account: Account, from: Date, to: Date) {
  const warning = await refreshAccount(account, from, to);
  const posts = await postsBetween([account.threads_user_id], from, to);
  const measured = posts.flatMap((post) => post.lifetime ? [post.lifetime] : []);
  const total = sum(measured);

  // The window's activity on every post, old ones included, and the same for
  // the window before it, which is what "am I growing" compares.
  const token = account.access_token;
  const length = to.getTime() - from.getTime();
  const [activity, before] = token && !account.needs_reauth
    ? await Promise.all([
      orNull("account insights", fetchAccountInsights(token, from, to)),
      orNull("earlier account insights", fetchAccountInsights(token, new Date(from.getTime() - length), from)),
    ])
    : [null, null];
  const followers = await sql`
    select day::text, followers from treddy.account_stats_daily
    where threads_user_id = ${account.threads_user_id}
      and day >= ${from.toISOString().slice(0, 10)} and day <= ${to.toISOString().slice(0, 10)}
    order by day`;
  const first = followers.at(0);
  const last = followers.at(-1);

  return {
    account: account.username,
    connection: connectionOf(account),
    ...(warning ? { warning } : {}),
    goal: (await currentBrief(account))?.goal || null,
    posts_count: posts.length,
    totals: { ...total, engagement_rate: engagementRate(total) },
    median_views_per_post: median(measured.map((numbers) => numbers.views)),
    whole_account_in_period: activity,
    whole_account_in_period_before: before,
    followers: last
      ? { now: last.followers, change: last.followers - first!.followers, counted_since: first!.day }
      : null,
    ...(posts.length > MAX_LISTED
      ? { note: `Only the newest ${MAX_LISTED} posts are listed; the totals cover all ${posts.length}.` }
      : {}),
    posts: posts.slice(0, MAX_LISTED).map((post) => ({
      id: post.media_id,
      published: localTime(post.published_at, account.time_zone),
      published_at: post.published_at,
      permalink: post.permalink,
      voice: post.voice,
      text: shorten(post.text),
      ...(post.lifetime
        ? {
          ...post.lifetime,
          engagement_rate: engagementRate(post.lifetime),
          views_after_1_day: viewsAtAge(post.published_at, post.snapshots, 1),
          views_after_7_days: viewsAtAge(post.published_at, post.snapshots, 7),
        }
        : { numbers: "unavailable" }),
    })),
  };
}

async function getPostStats(userID: string, args: Args) {
  let from: Date;
  let to = new Date();
  if (args.from !== undefined && args.from !== null) {
    const start = parseInstant(args.from);
    const end = args.to === undefined || args.to === null ? to : parseInstant(args.to);
    if (!start || !end || end <= start) {
      throw new ToolError("from and to need ISO 8601 times with an offset, from before to.");
    }
    from = start;
    to = end < to ? end : to;
    if (from >= to) throw new ToolError("This period hasn't started yet.");
    if (Date.now() - from.getTime() > MAX_PERIOD_DAYS * DAY) {
      throw new ToolError(`At most ${MAX_PERIOD_DAYS} days back.`);
    }
  } else {
    from = new Date(to.getTime() - daysArg(args, 7) * DAY);
  }
  const accounts = await accountsFor(userID, args.account);
  const results = await mapLimited(accounts, 2, (account) => accountStats(account, from, to));
  return {
    period: { from, to },
    how_to_read: "Post numbers are lifetime totals of the posts published in the period, so newer posts " +
      "have had less time. views_after_1_day and views_after_7_days compare fairly; null means the post is " +
      "younger or wasn't recorded then. whole_account_in_period counts what happened in the period on all " +
      "posts, old ones included; its views are profile views.",
    ...(await postsToLink(accounts)),
    accounts: results,
  };
}

// MARK: - get_voice_stats

async function getVoiceStats(userID: string, args: Args) {
  const to = new Date();
  const from = new Date(to.getTime() - daysArg(args, 90) * DAY);
  const accounts = await accountsFor(userID, args.account);
  const recent = new Date(Math.max(from.getTime(), to.getTime() - DAILY_WINDOW_DAYS * DAY));
  const warnings = (await mapLimited(accounts, 2, async (account) => {
    const warning = await refreshAccount(account, recent, to);
    return warning ? [`@${account.username}: ${warning}`] : [];
  })).flat();

  const rows = await postsBetween(accounts.map((account) => account.threads_user_id), from, to);
  const username = new Map(accounts.map((account) => [account.threads_user_id, account.username]));
  const posts = rows.flatMap((post) =>
    post.lifetime
      ? [{
        ...post,
        lifetime: post.lifetime,
        account: username.get(post.threads_user_id)!,
        views7: viewsAtAge(post.published_at, post.snapshots, 7),
      }]
      : []
  );
  const typical = baselines(posts);
  const voices = await sql`
    select id, name, current_version, archived_at from treddy.voices
    where user_id = ${userID} order by created_at`;
  const same = (text: string) => text.replace(/\s+/g, " ").trim();
  const group = <K>(list: typeof posts, key: (post: typeof posts[number]) => K) => {
    const groups = new Map<K, typeof posts>();
    for (const post of list) groups.set(key(post), [...(groups.get(key(post)) ?? []), post]);
    return [...groups];
  };

  return {
    period: { from, to },
    how_to_read: "compared_with_typical_post is the fair number: views at 7 days old against the median " +
      "post of the same account (1 = typical, 1.5 = half as much again). Don't recommend removing or " +
      "favouring a voice whose enough_data isn't true. \"No voice\" is what the user writes without Treddy. " +
      "your_edits shows what the user changed before publishing: use it to suggest better instructions.",
    ...(warnings.length > 0 ? { warnings } : {}),
    ...(await postsToLink(accounts)),
    typical_views_at_7_days: Object.fromEntries(typical),
    voices: voices.map((voice) => {
      const mine = posts.filter((post) => post.voice_id === voice.id);
      const versions = group(mine, (post) => post.voice_version);
      const perAccount = group(mine, (post) => post.account);
      const edits = mine
        .filter((post) => post.planned_text !== null && same(post.planned_text) !== same(post.text))
        .slice(0, MAX_EDITS_PER_VOICE)
        .map((post) => ({ planned: post.planned_text, published: post.text }));
      return {
        id: voice.id,
        name: voice.name,
        ...(voice.archived_at ? { removed: true } : {}),
        current_version: voice.current_version,
        ...performance(mine, typical),
        ...(versions.length > 1
          ? {
            by_version: versions
              .sort(([a], [b]) => Number(a) - Number(b))
              .map(([version, list]) => ({ version, ...performance(list, typical) })),
          }
          : {}),
        ...(perAccount.length > 1
          ? { by_account: perAccount.map(([account, list]) => ({ account, ...performance(list, typical) })) }
          : {}),
        ...(edits.length > 0 ? { your_edits: edits } : {}),
      };
    }),
    no_voice: performance(posts.filter((post) => post.voice_id === null), typical),
  };
}

// MARK: - link_posts

async function linkPosts(userID: string, args: Args) {
  const items = batch(args, "links", 100);
  const problems = new Problems();
  const links = items.map((item, index) => {
    const where = `link ${index + 1}`;
    const post = typeof item.post_id === "string" ? item.post_id : "";
    if (!post) problems.add(where, "post_id is required");
    const planned = item.planned_post_id === null ? null : String(item.planned_post_id).toLowerCase();
    if (planned !== null && !isUUID(planned)) {
      problems.add(where, "planned_post_id must be an id, or null when the post comes from no plan");
    }
    return { where, post, planned };
  });
  const plans = links.flatMap((link) => link.planned ? [link.planned] : []);
  if (new Set(links.map((link) => link.post)).size !== links.length) problems.add("links", "a post is in the list twice");
  if (new Set(plans).size !== plans.length) problems.add("links", "a planned post is in the list twice");
  problems.throwIfAny();

  await sql.begin(async (tx) => {
    const posts = await tx`
      select live.media_id, live.threads_user_id from treddy.published_posts live
      join treddy.accounts a on a.threads_user_id = live.threads_user_id
      where a.user_id = ${userID} and live.media_id = any(${links.map((link) => link.post)})
      for update of live`;
    const planned = await tx`
      select p.id, p.threads_user_id, p.deleted_at, live.media_id
      from treddy.planned_posts p
      join treddy.accounts a on a.threads_user_id = p.threads_user_id
      left join treddy.published_posts live on live.planned_post_id = p.id
      where a.user_id = ${userID} and p.id = any(${plans}::uuid[])`;
    for (const { where, post, planned: planID } of links) {
      const live = posts.find((row) => row.media_id === post);
      if (!live) problems.add(where, `no published post ${post}`);
      if (planID === null) continue;
      const plan = planned.find((row) => row.id === planID);
      if (!plan || plan.deleted_at) problems.add(where, `no planned post ${planID}`);
      else if (live && live.threads_user_id !== plan.threads_user_id) {
        problems.add(where, "the two belong to different accounts");
      } else if (plan.media_id && !links.some((link) => link.post === plan.media_id)) {
        problems.add(where, `planned post ${planID} is already linked to post ${plan.media_id}`);
      }
    }
    problems.throwIfAny();
    // All loose first, so two posts can swap plans.
    await tx`
      update treddy.published_posts set planned_post_id = null, link_source = 'none'
      where media_id = any(${links.map((link) => link.post)})`;
    for (const { post, planned: planID } of links) {
      if (planID === null) continue;
      await tx`
        update treddy.published_posts set planned_post_id = ${planID}, link_source = 'chat'
        where media_id = ${post}`;
    }
  });
  return { linked: plans.length, marked_as_no_plan: links.length - plans.length };
}

const DAYS_ARG = { type: "integer", minimum: 1, maximum: MAX_PERIOD_DAYS };

export const STATS_TOOLS: Tool[] = [
  {
    name: "get_post_stats",
    title: "Get post stats",
    description: "How the posts did: views, likes, replies, reposts, quotes, shares, engagement rate, the " +
      "whole account's activity against the period before, and followers. Reads Threads now, so a post from " +
      "an hour ago is included, wherever it was written. Pass days (1 = last day, 7 = week, 30 = month; " +
      "default 7), or from and to.",
    inputSchema: {
      type: "object",
      properties: {
        account: ACCOUNT_OR_ALL_ARG,
        days: DAYS_ARG,
        from: { type: "string", format: "date-time", description: "ISO 8601 with offset; instead of days" },
        to: { type: "string", format: "date-time", description: "ISO 8601 with offset; default now" },
      },
      additionalProperties: false,
    },
    annotations: READS,
    run: getPostStats,
  },
  {
    name: "get_voice_stats",
    title: "Get voice stats",
    description: "How each voice performs, compared fairly across post age and account size, next to what " +
      "the user writes without a voice. Use it to decide which voices to use more, improve or remove. " +
      "Default: posts of the last 90 days, all accounts.",
    inputSchema: {
      type: "object",
      properties: { account: ACCOUNT_OR_ALL_ARG, days: DAYS_ARG },
      additionalProperties: false,
    },
    annotations: READS,
    run: getVoiceStats,
  },
  {
    name: "link_posts",
    title: "Link posts to their plan",
    description: APPROVAL + "Says which planned post a published one came from, which also gives it that " +
      "plan's voice. planned_post_id null means it comes from no plan, which also undoes a wrong link. " +
      "Send all pairs in one call. Identical texts are linked without this.",
    inputSchema: {
      type: "object",
      properties: {
        links: {
          type: "array",
          minItems: 1,
          maxItems: 100,
          items: {
            type: "object",
            properties: {
              post_id: { type: "string", description: "The published post's id" },
              planned_post_id: { type: ["string", "null"] },
            },
            required: ["post_id", "planned_post_id"],
            additionalProperties: false,
          },
        },
      },
      required: ["links"],
      additionalProperties: false,
    },
    annotations: CHANGES,
    run: linkPosts,
  },
];
