// The Threads accounts of one owner, and each account's brief: what the owner
// wants to achieve with it and how to go about it. The assistant reads the
// brief whenever it plans; every edit is kept as a new version.

import { sql } from "./db.ts";
import { createConnectLink } from "./threads-login.ts";
import {
  ACCOUNT_ARG,
  type Account,
  accountFor,
  accountsOf,
  ADDS,
  APPROVAL,
  type Args,
  batch,
  CHANGES,
  isTimeZone,
  optionalText,
  Problems,
  READS,
  type Tool,
  ToolError,
} from "./tool-kit.ts";

const MAX_BRIEF_TEXT = 8000;

export interface Brief {
  version: number;
  goal: string;
  instructions: string;
  thoughts: string;
}

export async function currentBrief(account: Account): Promise<Brief | null> {
  const rows = await sql`
    select version, goal, instructions, thoughts from treddy.account_briefs
    where threads_user_id = ${account.threads_user_id}
    order by version desc limit 1`;
  return rows.length > 0 ? rows[0] as unknown as Brief : null;
}

/// Why the numbers may be old, and what the owner can do about it.
export function connectionOf(account: Account): string {
  if (!account.access_token) return "disconnected: history only. connect_account brings it back";
  if (account.needs_reauth) return "Threads sign-in expired. Offer the user a connect_account link";
  return "connected";
}

async function listAccounts(userID: string, args: Args) {
  const accounts = await accountsOf(userID);
  return {
    accounts: await Promise.all(accounts.map(async (account) => ({
      username: account.username,
      connection: connectionOf(account),
      time_zone: account.time_zone ?? "not set: ask the user and save it with update_account_briefs",
      brief: await currentBrief(account),
      ...(args.include_brief_history === true
        ? {
          brief_history: await sql`
            select version, goal, instructions, thoughts, created_at from treddy.account_briefs
            where threads_user_id = ${account.threads_user_id} order by version desc limit 20`,
        }
        : {}),
    }))),
  };
}

async function connectAccount(userID: string) {
  const link = await createConnectLink(userID);
  return {
    link: link.url,
    note: `Give the user this link. It works once, for ${link.minutes} minutes, and they should not ` +
      "share it. Threads signs in whichever account the browser is using, so to add another " +
      "account they first switch to it on threads.com, then open the link.",
  };
}

async function disconnectAccount(userID: string, args: Args) {
  if (typeof args.account !== "string" || !args.account.trim()) {
    throw new ToolError("Say which account to disconnect.");
  }
  const account = await accountFor(userID, args.account);
  const others = (await accountsOf(userID)).filter((other) =>
    other.threads_user_id !== account.threads_user_id && other.access_token
  );
  // Signing in needs a connected account: dropping the last one could lock
  // the owner out of everything else.
  if (others.length === 0) {
    throw new ToolError("This is the only connected account, and signing in to Treddy needs one. Nothing was changed.");
  }
  await sql`
    update treddy.accounts
    set access_token = null, token_expires_at = null, needs_reauth = false
    where threads_user_id = ${account.threads_user_id} and user_id = ${userID}`;
  return {
    disconnected: account.username,
    note: "Treddy no longer reads this account. Its posts, plans and numbers are kept, and connecting " +
      "it again carries on from there.",
  };
}

async function updateBriefs(userID: string, args: Args) {
  const items = batch(args, "briefs", 20);
  const problems = new Problems();
  const accounts = await accountsOf(userID);
  const seen = new Set<string>();
  const changes: {
    account: Account;
    change: Partial<Omit<Brief, "version">>;
    editsBrief: boolean;
    timeZone: string | undefined;
  }[] = [];
  for (const [index, item] of items.entries()) {
    const where = `brief ${index + 1}`;
    let account: Account;
    try {
      account = await accountFor(userID, item.account ?? (accounts.length === 1 ? accounts[0].username : undefined));
    } catch (error) {
      problems.add(where, (error as Error).message);
      continue;
    }
    if (seen.has(account.threads_user_id)) problems.add(where, `@${account.username} is in the list twice`);
    seen.add(account.threads_user_id);
    const change = {
      goal: optionalText(item, "goal", MAX_BRIEF_TEXT, where, problems),
      instructions: optionalText(item, "instructions", MAX_BRIEF_TEXT, where, problems),
      thoughts: optionalText(item, "thoughts", MAX_BRIEF_TEXT, where, problems),
    };
    const timeZone = optionalText(item, "time_zone", 60, where, problems);
    if (timeZone !== undefined && !isTimeZone(timeZone)) {
      problems.add(where, "time_zone must be an IANA name like Europe/Warsaw");
    }
    const editsBrief = Object.values(change).some((value) => value !== undefined);
    if (!editsBrief && timeZone === undefined) problems.add(where, "nothing to change");
    changes.push({ account, change, editsBrief, timeZone });
  }
  problems.throwIfAny();

  const saved = await sql.begin(async (tx) => {
    const results = [];
    for (const { account, change, editsBrief, timeZone } of changes) {
      // The row lock makes two edits at once take turns at the next version.
      await tx`
        update treddy.accounts set time_zone = coalesce(${timeZone ?? null}, time_zone)
        where threads_user_id = ${account.threads_user_id}`;
      if (editsBrief) {
        await tx`
          insert into treddy.account_briefs (threads_user_id, version, goal, instructions, thoughts)
          select ${account.threads_user_id}, coalesce(max(b.version), 0) + 1,
            coalesce(${change.goal ?? null}, (array_agg(b.goal order by b.version desc))[1], ''),
            coalesce(${change.instructions ?? null}, (array_agg(b.instructions order by b.version desc))[1], ''),
            coalesce(${change.thoughts ?? null}, (array_agg(b.thoughts order by b.version desc))[1], '')
          from treddy.account_briefs b where b.threads_user_id = ${account.threads_user_id}`;
      }
      const rows = await tx`
        select version, goal, instructions, thoughts from treddy.account_briefs
        where threads_user_id = ${account.threads_user_id} order by version desc limit 1`;
      results.push({
        account: account.username,
        time_zone: timeZone ?? account.time_zone,
        brief: rows[0] ?? null,
      });
    }
    return results;
  });
  return { saved };
}

export const ACCOUNT_TOOLS: Tool[] = [
  {
    name: "list_accounts",
    title: "List accounts",
    description: "The user's Threads accounts: whether each is connected, its time zone, and its brief " +
      "(goal, instructions, thoughts).",
    inputSchema: {
      type: "object",
      properties: {
        include_brief_history: { type: "boolean", description: "Also earlier versions of each brief" },
      },
      additionalProperties: false,
    },
    annotations: READS,
    run: listAccounts,
  },
  {
    name: "connect_account",
    title: "Connect a Threads account",
    description: "Makes a one-time link where the user signs in to Threads. For adding another account, " +
      "bringing back a disconnected one, or renewing an expired sign-in.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: ADDS,
    run: connectAccount,
  },
  {
    name: "disconnect_account",
    title: "Disconnect a Threads account",
    description: APPROVAL + "Treddy forgets the account's Threads sign-in and stops reading it. History stays.",
    inputSchema: {
      type: "object",
      properties: { account: { ...ACCOUNT_ARG, description: "Threads username" } },
      required: ["account"],
      additionalProperties: false,
    },
    annotations: CHANGES,
    run: disconnectAccount,
  },
  {
    name: "update_account_briefs",
    title: "Update account briefs",
    description: APPROVAL + "Changes what the user wants to achieve with an account and how: goal, " +
      "instructions, thoughts, and its time zone. A field you send replaces the whole field, so to add " +
      "something send the old text with the addition; fields you leave out stay as they are. Earlier " +
      "versions are kept.",
    inputSchema: {
      type: "object",
      properties: {
        briefs: {
          type: "array",
          minItems: 1,
          maxItems: 20,
          items: {
            type: "object",
            properties: {
              account: ACCOUNT_ARG,
              goal: { type: "string", maxLength: MAX_BRIEF_TEXT },
              instructions: { type: "string", maxLength: MAX_BRIEF_TEXT },
              thoughts: { type: "string", maxLength: MAX_BRIEF_TEXT },
              time_zone: { type: "string", description: "IANA name, e.g. Europe/Warsaw" },
            },
            additionalProperties: false,
          },
        },
      },
      required: ["briefs"],
      additionalProperties: false,
    },
    annotations: CHANGES,
    run: updateBriefs,
  },
];
