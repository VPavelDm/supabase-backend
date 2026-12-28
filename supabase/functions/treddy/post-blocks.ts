// Posts the way the user wants to see them in a chat: a line saying when,
// where and which voice, then the bare text in a code block, because that is
// what Claude and ChatGPT put a copy button on. Every follow-up is a block of
// its own: on Threads it is pasted as a separate reply.

export interface ShownPost {
  text: string;
  follow_ups: string[];
  scheduled_at: Date;
  username: string;
  voice: string | null;
  time_zone: string | null;
  status?: string;
}

/// A fence longer than any run of backticks in the text, so the text can't
/// close it.
function block(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}text\n${text}\n${fence}`;
}

/// "Tue 5 Jan, 09:00", in the account's zone; UTC and saying so without one.
export function localTime(instant: Date, timeZone: string | null): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: timeZone ?? "UTC",
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(instant);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return `${get("weekday")} ${get("day")} ${get("month")}, ${get("hour")}:${get("minute")}` +
    (timeZone ? "" : " UTC");
}

export function postBlocks(posts: ShownPost[]): string {
  return posts.map((post, index) => {
    const title = [
      `${index + 1}. ${localTime(post.scheduled_at, post.time_zone)}`,
      `@${post.username}`,
      post.voice ? `Voice: ${post.voice}` : "No voice",
      ...(post.status && post.status !== "planned" ? [post.status] : []),
    ].join(" · ");
    return [
      `**${title}**`,
      block(post.text),
      ...post.follow_ups.flatMap((text, part) => [`**Follow-up ${part + 1}**`, block(text)]),
    ].join("\n\n");
  }).join("\n\n");
}

export const BLOCK_RULE =
  "Whenever you show the text of a post (a draft, a saved plan, what to post today), put the bare " +
  "text alone in its own fenced code block, so the user gets a copy button. Date, account and voice " +
  "go on a line above the block, never inside it. Every follow-up gets a separate block. Keep line " +
  "breaks and emoji exactly as they are. ";
