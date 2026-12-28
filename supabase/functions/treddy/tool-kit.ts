// What the connector's tools share: how a tool is declared, how arguments are
// checked, and which account a call means.
//
// Tools that change something take a list and are all or nothing: every
// problem in the list is reported at once and nothing is saved until there
// are none, so one approval in the chat covers the whole batch.

import { sql } from "./db.ts";
import { isUUID } from "./mcp-auth.ts";

export type Args = Record<string, unknown>;

export interface Tool {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: Record<string, boolean>;
  /// A string goes to the assistant as is, anything else as JSON.
  run: (userID: string, args: Args) => Promise<unknown>;
}

export const READS = { readOnlyHint: true, openWorldHint: false };
/// Adds without touching what is there.
export const ADDS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};
/// Replaces or removes something, which chat apps should ask about.
export const CHANGES = { ...ADDS, destructiveHint: true };

export const APPROVAL =
  "Needs the user's approval: first show them in the chat exactly what will change, and call this " +
  "only after they agree in a later message. ";

/// Something the assistant can fix or explain; its message goes to the chat.
export class ToolError extends Error {}

// MARK: - Checking arguments

/// Collects every problem of a batch, so the assistant fixes them in one go.
export class Problems {
  private readonly list: string[] = [];

  add(where: string, what: string): void {
    this.list.push(`${where}: ${what}`);
  }

  throwIfAny(): void {
    if (this.list.length > 0) {
      throw new ToolError(`Nothing was changed. Fix and resend:\n${this.list.join("\n")}`);
    }
  }
}

export function batch(args: Args, key: string, max: number): Args[] {
  const items = args[key];
  if (!Array.isArray(items) || items.length === 0) throw new ToolError(`${key} must be a non-empty list.`);
  if (items.length > max) throw new ToolError(`At most ${max} ${key} in one call.`);
  if (!items.every((item) => item && typeof item === "object" && !Array.isArray(item))) {
    throw new ToolError(`Every entry of ${key} must be an object.`);
  }
  return items as Args[];
}

export function idList(args: Args, key: string, max: number): string[] {
  const ids = args[key];
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > max || !ids.every(isUUID)) {
    throw new ToolError(`${key} must be a list of 1–${max} ids.`);
  }
  return [...new Set(ids.map((id) => id.toLowerCase()))];
}

/// Undefined when the field is absent, so "leave it as it is" and "make it
/// empty" stay different things.
export function optionalText(
  item: Args,
  key: string,
  max: number,
  where: string,
  problems: Problems,
): string | undefined {
  const value = item[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || value.length > max) {
    problems.add(where, `${key} must be text of at most ${max} characters`);
    return undefined;
  }
  return value.trim();
}

export function optionalTexts(
  item: Args,
  key: string,
  max: number,
  maxLength: number,
  where: string,
  problems: Problems,
): string[] | undefined {
  const value = item[key];
  if (value === undefined || value === null) return undefined;
  if (
    !Array.isArray(value) || value.length > max ||
    !value.every((entry) => typeof entry === "string" && entry.trim() && entry.length <= maxLength)
  ) {
    problems.add(where, `${key} must be at most ${max} texts of 1–${maxLength} characters`);
    return undefined;
  }
  return value.map((entry) => entry.trim());
}

export function isTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/// An ISO 8601 time that says which offset it means.
export function parseInstant(value: unknown): Date | null {
  if (typeof value !== "string" || !/T.*(Z|[+-]\d{2}:?\d{2})$/i.test(value)) return null;
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : new Date(time);
}

// MARK: - Accounts

export interface Account {
  threads_user_id: string;
  username: string;
  access_token: string | null;
  needs_reauth: boolean;
  time_zone: string | null;
  synced_at: Date | null;
  synced_from: Date | null;
  created_at: Date;
}

export async function accountsOf(userID: string): Promise<Account[]> {
  return await sql`
    select threads_user_id, username, access_token, needs_reauth, time_zone, synced_at,
           synced_from, created_at
    from treddy.accounts where user_id = ${userID}
    order by created_at, username` as unknown as Account[];
}

function pick(accounts: Account[], name: unknown): Account {
  const names = accounts.map((account) => `@${account.username}`).join(", ");
  if (typeof name !== "string" || !name.trim()) {
    if (accounts.length === 1) return accounts[0];
    throw new ToolError(`Which account? Pass account as one of: ${names}.`);
  }
  const wanted = name.trim().replace(/^@/, "").toLowerCase();
  const found = accounts.find((account) => account.username.toLowerCase() === wanted);
  if (!found) throw new ToolError(`No account ${name}. Connected: ${names}.`);
  return found;
}

/// The account a call names; the only one there is when it names none.
export async function accountFor(userID: string, name: unknown): Promise<Account> {
  return pick(await accountsOf(userID), name);
}

/// The one named, or all of them.
export async function accountsFor(userID: string, name: unknown): Promise<Account[]> {
  const accounts = await accountsOf(userID);
  const all = name === undefined || name === null ||
    (typeof name === "string" && ["", "all"].includes(name.trim().toLowerCase()));
  return all ? accounts : [pick(accounts, name)];
}

export const ACCOUNT_ARG = {
  type: "string",
  description: "Threads username. May be left out when only one account is connected.",
};
export const ACCOUNT_OR_ALL_ARG = {
  type: "string",
  description: "Threads username; leave out for all accounts.",
};
