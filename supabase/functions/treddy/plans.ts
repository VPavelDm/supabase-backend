// Plans: posts written in a chat, saved with the voice each was written in.
// Nothing here is published. The user copies a post out of the chat, changes
// it if they like and puts it on Threads; links.ts then ties the live post
// back to its plan.

import { sql } from "./db.ts";
import { isUUID } from "./mcp-auth.ts";
import { connectionOf, currentBrief } from "./accounts.ts";
import { postBlocks } from "./post-blocks.ts";
import { voicesOf } from "./voices.ts";
import {
  ACCOUNT_ARG,
  ACCOUNT_OR_ALL_ARG,
  accountFor,
  accountsFor,
  ADDS,
  APPROVAL,
  type Args,
  batch,
  CHANGES,
  idList,
  parseInstant,
  Problems,
  READS,
  type Tool,
  ToolError,
} from "./tool-kit.ts";

const MAX_TEXT_LENGTH = 500; // Threads' own limit, per post of a chain.
const MAX_FOLLOW_UPS = 10;
const MAX_POSTS = 100;
const MAX_DAYS_AHEAD = 180;
const DAY = 86_400_000;
/// How long after its time a post may still be on its way to Threads.
const GRACE_MS = DAY;

/// Threads counts characters the way people do, not UTF-16 units: an emoji
/// outside the basic plane is one, not two.
export function characters(text: string): number {
  return [...text].length;
}

export function statusOf(row: { deleted_at: Date | null; media_id: string | null; scheduled_at: Date }): string {
  if (row.deleted_at) return "deleted";
  if (row.media_id) return "published";
  return row.scheduled_at.getTime() + GRACE_MS < Date.now() ? "not found on Threads" : "planned";
}

function readText(item: Args, where: string, problems: Problems): string {
  const text = typeof item.text === "string" ? item.text.trim() : "";
  const length = characters(text);
  if (length < 1 || length > MAX_TEXT_LENGTH) {
    problems.add(where, `text must be 1–${MAX_TEXT_LENGTH} characters, it has ${length}`);
  }
  return text;
}

function readFollowUps(item: Args, where: string, problems: Problems): string[] {
  const raw = item.follow_ups;
  if (!Array.isArray(raw) || raw.length > MAX_FOLLOW_UPS) {
    problems.add(where, `follow_ups must be a list of at most ${MAX_FOLLOW_UPS} texts`);
    return [];
  }
  return raw.map((part, index) => {
    const text = typeof part === "string" ? part.trim() : "";
    const length = characters(text);
    if (length < 1 || length > MAX_TEXT_LENGTH) {
      problems.add(where, `follow-up ${index + 1} must be 1–${MAX_TEXT_LENGTH} characters, it has ${length}`);
    }
    return text;
  });
}

function readTime(item: Args, where: string, problems: Problems): Date {
  const time = parseInstant(item.scheduled_at);
  if (!time) {
    problems.add(where, "scheduled_at needs an ISO 8601 time with an offset, e.g. 2027-01-05T09:00:00+01:00");
    return new Date(0);
  }
  if (time.getTime() < Date.now() - DAY || time.getTime() > Date.now() + MAX_DAYS_AHEAD * DAY) {
    problems.add(where, `scheduled_at must be from today to ${MAX_DAYS_AHEAD} days ahead`);
  }
  return time;
}

/// The voice a post names, with the version it has now; null for no voice.
function voicePicker(voices: Awaited<ReturnType<typeof voicesOf>>) {
  return (item: Args, where: string, problems: Problems): { id: string; version: number } | null => {
    if (item.voice_id === null) return null;
    const voice = voices.find((voice) => voice.id === String(item.voice_id).toLowerCase());
    if (!voice) {
      problems.add(where, "voice_id must be a current voice's id, or null for no voice");
      return null;
    }
    return { id: voice.id, version: voice.version };
  };
}

async function planningContext(userID: string, args: Args) {
  const account = await accountFor(userID, args.account);
  const upcoming = await sql`
    select p.id, p.scheduled_at, v.name as voice, left(p.text, 120) as starts_with
    from treddy.planned_posts p
    left join treddy.voices v on v.id = p.voice_id
    left join treddy.published_posts live on live.planned_post_id = p.id
    where p.threads_user_id = ${account.threads_user_id} and p.deleted_at is null
      and live.media_id is null and p.scheduled_at > now()
    order by p.scheduled_at limit 100`;
  return {
    now: new Date().toISOString(),
    account: account.username,
    connection: connectionOf(account),
    time_zone: account.time_zone ??
      "not set: ask the user, then save it with update_account_briefs",
    brief: await currentBrief(account) ??
      "none yet: ask what the user wants to achieve with this account and offer to save it",
    voices: (await voicesOf(userID)).map(({ archived_at: _, ...voice }) => voice),
    already_planned: upcoming,
    limits: {
      characters_per_post: MAX_TEXT_LENGTH,
      follow_ups_per_post: MAX_FOLLOW_UPS,
      posts_per_save: MAX_POSTS,
      days_ahead: MAX_DAYS_AHEAD,
    },
  };
}

async function savePlan(userID: string, args: Args) {
  const account = await accountFor(userID, args.account);
  const items = batch(args, "posts", MAX_POSTS);
  const problems = new Problems();
  const voiceOf = voicePicker(await voicesOf(userID));
  const posts = items.map((item, index) => {
    const where = `post ${index + 1}`;
    return {
      text: readText(item, where, problems),
      followUps: item.follow_ups === undefined ? [] : readFollowUps(item, where, problems),
      time: readTime(item, where, problems),
      voice: voiceOf(item, where, problems),
    };
  });
  const count = (key: string, max: number): number | null => {
    const value = args[key];
    if (value === undefined || value === null) return null;
    if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > max) {
      problems.add(key, `must be a whole number from 1 to ${max}`);
      return null;
    }
    return value as number;
  };
  const days = count("days", MAX_DAYS_AHEAD);
  const perDay = count("posts_per_day", 50);
  if (days && perDay && days * perDay !== posts.length) {
    problems.add("posts", `${days} days × ${perDay} a day is ${days * perDay} posts, but there are ${posts.length}`);
  }
  problems.throwIfAny();

  const name = typeof args.name === "string" ? args.name.trim().slice(0, 120) : "";
  const saved = await sql.begin(async (tx) => {
    const plan = await tx`
      insert into treddy.plans (threads_user_id, name, days, posts_per_day)
      values (${account.threads_user_id}, ${name}, ${days}, ${perDay}) returning id`;
    const ids = [];
    for (const post of posts) {
      const rows = await tx`
        insert into treddy.planned_posts
          (plan_id, threads_user_id, voice_id, voice_version, text, follow_ups, scheduled_at)
        values (${plan[0].id}, ${account.threads_user_id}, ${post.voice?.id ?? null},
                ${post.voice?.version ?? null}, ${post.text}, ${sql.json(post.followUps)}, ${post.time})
        returning id`;
      ids.push(rows[0].id);
    }
    return { plan_id: plan[0].id, ids };
  });
  return {
    account: account.username,
    plan_id: saved.plan_id,
    saved: saved.ids.length,
    post_ids: saved.ids,
    note: "Saved in Treddy, not on Threads: the user posts these themselves.",
  };
}

async function listPlannedPosts(userID: string, args: Args) {
  const accounts = await accountsFor(userID, args.account);
  const time = (key: string, fallback: number) => {
    if (args[key] === undefined || args[key] === null) return new Date(Date.now() + fallback);
    const value = parseInstant(args[key]);
    if (!value) throw new ToolError(`${key} needs an ISO 8601 time with an offset.`);
    return value;
  };
  const from = time("from", -DAY);
  const to = time("to", 30 * DAY);
  const planID = args.plan_id;
  if (planID !== undefined && planID !== null && !isUUID(planID)) throw new ToolError("plan_id must be an id.");
  const deleted = args.include_deleted === true;
  const rows = await sql`
    select p.id, p.plan_id, p.threads_user_id, p.text, p.follow_ups, p.scheduled_at, p.deleted_at,
           p.voice_id, p.voice_version, p.history, v.name as voice, live.media_id, live.permalink
    from treddy.planned_posts p
    left join treddy.voices v on v.id = p.voice_id
    left join treddy.published_posts live on live.planned_post_id = p.id
    where p.threads_user_id = any(${accounts.map((account) => account.threads_user_id)})
      and (${deleted} or p.deleted_at is null)
      and ${planID ? sql`p.plan_id = ${planID as string}` : sql`p.scheduled_at >= ${from} and p.scheduled_at < ${to}`}
    order by p.scheduled_at, p.created_at
    limit ${MAX_POSTS + 1}`;
  const more = rows.length > MAX_POSTS;
  const posts = rows.slice(0, MAX_POSTS);
  if (posts.length === 0) return "No planned posts in this period.";

  const account = new Map(accounts.map((account) => [account.threads_user_id, account]));
  const facts = posts.map((post, index) => ({
    n: index + 1,
    id: post.id,
    plan_id: post.plan_id,
    status: statusOf(post as never),
    scheduled_at: post.scheduled_at,
    voice_id: post.voice_id,
    voice_version: post.voice_version,
    ...(post.permalink ? { permalink: post.permalink } : {}),
    ...(args.include_history === true && post.history.length > 0 ? { history: post.history } : {}),
  }));
  const shown = postBlocks(posts.map((post) => ({
    text: post.text,
    follow_ups: post.follow_ups,
    scheduled_at: post.scheduled_at,
    username: account.get(post.threads_user_id)!.username,
    voice: post.voice,
    time_zone: account.get(post.threads_user_id)!.time_zone,
    status: statusOf(post as never),
  })));
  return `For you, not for the user (ids for later calls):\n${JSON.stringify(facts)}\n\n` +
    (more ? `Only the first ${MAX_POSTS} are here; ask for a shorter period.\n\n` : "") +
    `Show the user these posts exactly as below, code blocks included:\n\n${shown}`;
}

/// The owner's planned posts among `ids`, locked; an error when any is
/// missing or already live, since rewriting what a live post was planned as
/// would falsify the comparison between the two.
async function lockPosts(tx: typeof sql, userID: string, ids: string[]) {
  const rows = await tx`
    select p.id, p.text, p.follow_ups, p.scheduled_at, p.voice_id, p.voice_version, p.deleted_at,
           exists (select 1 from treddy.published_posts live where live.planned_post_id = p.id) as live
    from treddy.planned_posts p
    join treddy.accounts a on a.threads_user_id = p.threads_user_id
    where a.user_id = ${userID} and p.id = any(${ids}::uuid[])
    for update of p`;
  const missing = ids.filter((id) => !rows.some((row) => row.id === id));
  if (missing.length > 0) throw new ToolError(`Nothing was changed: no planned post with id ${missing.join(", ")}.`);
  const live = rows.filter((row) => row.live).map((row) => row.id);
  if (live.length > 0) {
    throw new ToolError(`Nothing was changed: already published, so the plan can't change: ${live.join(", ")}.`);
  }
  return rows;
}

async function updatePlannedPosts(userID: string, args: Args) {
  const items = batch(args, "posts", MAX_POSTS);
  const problems = new Problems();
  const voiceOf = voicePicker(await voicesOf(userID));
  const changes = items.map((item, index) => {
    const where = `post ${index + 1}`;
    if (!isUUID(item.id)) problems.add(where, "id is required");
    const fields = ["text", "follow_ups", "scheduled_at", "voice_id"].filter((key) => item[key] !== undefined);
    if (fields.length === 0) problems.add(where, "nothing to change");
    return {
      id: String(item.id).toLowerCase(),
      text: item.text === undefined ? undefined : readText(item, where, problems),
      followUps: item.follow_ups === undefined ? undefined : readFollowUps(item, where, problems),
      time: item.scheduled_at === undefined ? undefined : readTime(item, where, problems),
      voice: item.voice_id === undefined ? undefined : voiceOf(item, where, problems),
    };
  });
  const ids = changes.map((change) => change.id);
  if (new Set(ids).size !== ids.length) problems.add("posts", "the same post is in the list twice");
  problems.throwIfAny();

  await sql.begin(async (tx) => {
    const rows = await lockPosts(tx as unknown as typeof sql, userID, ids);
    if (rows.some((row) => row.deleted_at)) {
      throw new ToolError("Nothing was changed: some of these posts are deleted. Restore them first.");
    }
    for (const change of changes) {
      const row = rows.find((row) => row.id === change.id)!;
      const before = {
        text: row.text,
        follow_ups: row.follow_ups,
        scheduled_at: row.scheduled_at.toISOString(),
        voice_id: row.voice_id,
        voice_version: row.voice_version,
        replaced_at: new Date().toISOString(),
      };
      const voice = change.voice === undefined
        ? { id: row.voice_id, version: row.voice_version }
        : change.voice ?? { id: null, version: null };
      await tx`
        update treddy.planned_posts
        set text = ${change.text ?? row.text},
            follow_ups = ${sql.json(change.followUps ?? row.follow_ups)},
            scheduled_at = ${change.time ?? row.scheduled_at},
            voice_id = ${voice.id}, voice_version = ${voice.version},
            history = history || ${sql.json([before])}
        where id = ${change.id}`;
    }
  });
  return { updated: ids.length };
}

async function deletePlannedPosts(userID: string, args: Args) {
  const ids = idList(args, "post_ids", MAX_POSTS);
  await sql.begin(async (tx) => {
    await lockPosts(tx as unknown as typeof sql, userID, ids);
    await tx`
      update treddy.planned_posts set deleted_at = coalesce(deleted_at, now())
      where id = any(${ids}::uuid[])`;
  });
  return { deleted: ids.length, note: "restore_planned_posts brings them back." };
}

async function restorePlannedPosts(userID: string, args: Args) {
  const ids = idList(args, "post_ids", MAX_POSTS);
  await sql.begin(async (tx) => {
    await lockPosts(tx as unknown as typeof sql, userID, ids);
    await tx`update treddy.planned_posts set deleted_at = null where id = any(${ids}::uuid[])`;
  });
  return { restored: ids.length };
}

const POST_FIELDS = {
  text: { type: "string", description: `At most ${MAX_TEXT_LENGTH} characters` },
  follow_ups: {
    type: "array",
    maxItems: MAX_FOLLOW_UPS,
    items: { type: "string" },
    description: `Replies posted under the first post, each at most ${MAX_TEXT_LENGTH} characters`,
  },
  scheduled_at: {
    type: "string",
    format: "date-time",
    description: "When the user means to post it, with an offset, e.g. 2027-01-05T09:00:00+01:00",
  },
  voice_id: { type: ["string", "null"], description: "The voice it is written in; null for none" },
};

const POST_IDS = {
  type: "object",
  properties: {
    post_ids: { type: "array", minItems: 1, maxItems: MAX_POSTS, items: { type: "string", format: "uuid" } },
  },
  required: ["post_ids"],
  additionalProperties: false,
};

export const PLAN_TOOLS: Tool[] = [
  {
    name: "get_planning_context",
    title: "Get planning context",
    description: "Everything needed to plan posts for one account: its brief (goal, instructions, " +
      "thoughts), time zone, the user's voices in full, and what is already planned. Call it before " +
      "writing posts.",
    inputSchema: { type: "object", properties: { account: ACCOUNT_ARG }, additionalProperties: false },
    annotations: READS,
    run: planningContext,
  },
  {
    name: "list_planned_posts",
    title: "List planned posts",
    description: "Saved posts in full, ready to show with copy buttons. For \"what do I post today\", pass " +
      "today's start and end. Default: from yesterday to 30 days ahead, all accounts.",
    inputSchema: {
      type: "object",
      properties: {
        account: ACCOUNT_OR_ALL_ARG,
        from: { type: "string", format: "date-time", description: "ISO 8601 with offset, inclusive" },
        to: { type: "string", format: "date-time", description: "ISO 8601 with offset, exclusive" },
        plan_id: { type: "string", format: "uuid", description: "One plan, whatever its dates" },
        include_deleted: { type: "boolean" },
        include_history: { type: "boolean", description: "Also what each post was before its edits" },
      },
      additionalProperties: false,
    },
    annotations: READS,
    run: listPlannedPosts,
  },
  {
    name: "save_plan",
    title: "Save a plan",
    description: APPROVAL + "Saves posts to Treddy, each with the voice it was written in. This doesn't " +
      "post or schedule anything on Threads: the user does that. Send the whole plan in one call.",
    inputSchema: {
      type: "object",
      properties: {
        account: ACCOUNT_ARG,
        name: { type: "string", maxLength: 120, description: "e.g. \"First week of January\"" },
        days: { type: "integer", minimum: 1, maximum: MAX_DAYS_AHEAD },
        posts_per_day: {
          type: "integer",
          minimum: 1,
          maximum: 50,
          description: "Leave out when the number differs from day to day",
        },
        posts: {
          type: "array",
          minItems: 1,
          maxItems: MAX_POSTS,
          items: {
            type: "object",
            properties: POST_FIELDS,
            required: ["text", "scheduled_at", "voice_id"],
            additionalProperties: false,
          },
        },
      },
      required: ["posts"],
      additionalProperties: false,
    },
    annotations: ADDS,
    run: savePlan,
  },
  {
    name: "update_planned_posts",
    title: "Edit planned posts",
    description: APPROVAL + "Changes saved posts that aren't published yet. Fields you leave out stay as " +
      "they are; what a post was before is kept.",
    inputSchema: {
      type: "object",
      properties: {
        posts: {
          type: "array",
          minItems: 1,
          maxItems: MAX_POSTS,
          items: {
            type: "object",
            properties: { id: { type: "string", format: "uuid" }, ...POST_FIELDS },
            required: ["id"],
            additionalProperties: false,
          },
        },
      },
      required: ["posts"],
      additionalProperties: false,
    },
    annotations: CHANGES,
    run: updatePlannedPosts,
  },
  {
    name: "delete_planned_posts",
    title: "Delete planned posts",
    description: APPROVAL + "Takes saved posts out of the plan. They can be restored. Threads isn't touched.",
    inputSchema: POST_IDS,
    annotations: CHANGES,
    run: deletePlannedPosts,
  },
  {
    name: "restore_planned_posts",
    title: "Restore planned posts",
    description: APPROVAL + "Brings deleted planned posts back.",
    inputSchema: POST_IDS,
    annotations: CHANGES,
    run: restorePlannedPosts,
  },
];
