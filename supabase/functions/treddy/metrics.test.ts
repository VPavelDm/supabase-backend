import { assertEquals } from "jsr:@std/assert@1";
import { baselines, median, performance, viewsAtAge } from "./metrics.ts";

const DAY = 86_400_000;
const born = new Date("2027-01-01T12:00:00Z");
const at = (days: number, views: number) => ({ captured_at: new Date(born.getTime() + days * DAY), views });

Deno.test("views at an age are read between the snapshots around it", () => {
  assertEquals(viewsAtAge(born, [at(6.5, 100), at(7.5, 200)], 7), 150);
  assertEquals(viewsAtAge(born, [at(7, 120)].concat(at(8, 130)), 7), null); // nothing before day 7 for a week
  assertEquals(viewsAtAge(born, [at(6, 100), at(7, 120)], 7), 120);
  assertEquals(viewsAtAge(born, [at(0.5, 50)], 1), null); // too young
  assertEquals(viewsAtAge(born, [at(5, 100), at(30, 900)], 7), null); // unknown, not guessed
  assertEquals(viewsAtAge(born, [], 7), null);
});

Deno.test("median", () => {
  assertEquals(median([]), null);
  assertEquals(median([3, 1, 2]), 2);
  assertEquals(median([1, 2, 3, 10]), 2.5);
});

Deno.test("a big account doesn't make a voice look good", () => {
  const post = (account: string, views7: number) => ({
    account,
    views7,
    lifetime: { views: views7, likes: 1, replies: 0, reposts: 0, quotes: 0, shares: 0 },
  });
  const big = [post("big", 1000), post("big", 1000), post("big", 1000)];
  const small = [post("small", 10), post("small", 20), post("small", 10)];
  const typical = baselines([...big, ...small]);
  assertEquals(performance([big[0]], typical).compared_with_typical_post, 1);
  assertEquals(performance([small[1]], typical).compared_with_typical_post, 2);
  assertEquals(typeof performance(small, typical).enough_data, "string");
});
