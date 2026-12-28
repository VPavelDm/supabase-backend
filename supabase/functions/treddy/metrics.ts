// The arithmetic behind the statistics, free of the database and Threads.
//
// Threads only gives lifetime totals, so an older post always looks better
// than a newer one. Posts are therefore compared at the same age, read off
// the daily snapshots, and against what is typical for their account, so a
// voice used on a big account doesn't win by that alone.

const DAY = 86_400_000;
/// Two snapshots further apart than this say too little about the moment
/// between them (a daily run that failed once leaves two days).
const MAX_GAP = 2.5 * DAY;

/// Fewer measured posts than this and a voice's numbers are mostly luck.
export const ENOUGH_POSTS = 8;

export interface Snapshot {
  captured_at: Date;
  views: number;
}

/// Views when the post was `days` old, or null when nothing was recorded
/// around then. `snapshots` are oldest first.
export function viewsAtAge(publishedAt: Date, snapshots: Snapshot[], days: number): number | null {
  const mark = publishedAt.getTime() + days * DAY;
  let before = { at: publishedAt.getTime(), views: 0 };
  for (const snapshot of snapshots) {
    const at = snapshot.captured_at.getTime();
    if (at < mark) {
      before = { at, views: snapshot.views };
      continue;
    }
    if (at - before.at > MAX_GAP) return null;
    if (at === before.at) return snapshot.views;
    const share = (mark - before.at) / (at - before.at);
    return Math.round(before.views + share * (snapshot.views - before.views));
  }
  return null;
}

export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

export function round(value: number | null, digits: number): number | null {
  return value === null ? null : Number(value.toFixed(digits));
}

export interface Totals {
  views: number;
  likes: number;
  replies: number;
  reposts: number;
  quotes: number;
  shares: number;
}

/// Interactions per view.
export function engagementRate(numbers: Totals): number | null {
  if (numbers.views <= 0) return null;
  const { likes, replies, reposts, quotes, shares } = numbers;
  return round((likes + replies + reposts + quotes + shares) / numbers.views, 4);
}

export function sum(list: Totals[]): Totals {
  const total = { views: 0, likes: 0, replies: 0, reposts: 0, quotes: 0, shares: 0 };
  for (const numbers of list) {
    for (const key of Object.keys(total) as (keyof Totals)[]) total[key] += numbers[key];
  }
  return total;
}

export interface MeasuredPost {
  account: string;
  lifetime: Totals;
  /// Views at 7 days old; null when it is younger or wasn't recorded.
  views7: number | null;
}

/// What a post at 7 days typically gets, per account.
export function baselines(posts: MeasuredPost[]): Map<string, number> {
  const byAccount = new Map<string, number[]>();
  for (const post of posts) {
    if (post.views7 !== null) byAccount.set(post.account, [...(byAccount.get(post.account) ?? []), post.views7]);
  }
  return new Map([...byAccount].map(([account, views]) => [account, median(views)!]));
}

/// One line of the voice comparison.
export function performance(posts: MeasuredPost[], typical: Map<string, number>) {
  const measured = posts.filter((post) => post.views7 !== null);
  const relative = measured.flatMap((post) => {
    const base = typical.get(post.account) ?? 0;
    return base > 0 ? [post.views7! / base] : [];
  });
  return {
    posts: posts.length,
    measured_at_7_days: measured.length,
    enough_data: measured.length >= ENOUGH_POSTS
      ? true
      : `not enough data: ${measured.length} of the ${ENOUGH_POSTS} measured posts a fair judgement needs`,
    /// 1 = typical for the account, 2 = twice that.
    compared_with_typical_post: round(median(relative), 2),
    median_views_at_7_days: round(median(measured.map((post) => post.views7!)), 0),
    median_views_so_far: round(median(posts.map((post) => post.lifetime.views)), 0),
    engagement_rate: engagementRate(sum(posts.map((post) => post.lifetime))),
  };
}
