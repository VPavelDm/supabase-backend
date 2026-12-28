// The connector end to end: the real Worker, the real routes and a real
// Postgres; only Threads is faked. Needs a throwaway database with the
// treddy migrations applied (it empties the treddy schema):
//
//   SUPABASE_DB_URL=postgres://postgres:postgres@127.0.0.1:55432/postgres \
//     deno test --allow-net --allow-env supabase/functions/treddy/

import { assert, assertEquals, assertMatch, assertStringIncludes } from "jsr:@std/assert@1";

const BASE = "https://treddy.test";
const FUNCTION = "https://function.test/treddy";
const REGISTERED = "https://ttjzshiaatqvszckjlhw.supabase.co/functions/v1/treddy/threads-oauth";
const DAY = 86_400_000;

const database = new URL(Deno.env.get("SUPABASE_DB_URL") ?? "postgres://missing");
if (database.hostname !== "127.0.0.1") throw new Error("These tests empty the treddy schema: 127.0.0.1 only.");
Deno.env.set("TREDDY_MCP_PUBLIC_URL", BASE);
Deno.env.set("TREDDY_THREADS_APP_ID", "app");
Deno.env.set("TREDDY_THREADS_APP_SECRET", "secret");
Deno.env.set("TREDDY_ALLOWED_USERNAMES", "@Owner");

const { handler } = await import("./routes.ts");
const { sql } = await import("./db.ts");
const worker = (await import("../../../workers/treddy-mcp/src/index.js")).default;

// MARK: - A Threads that remembers posts

interface FakePost {
  id: string;
  text: string;
  timestamp: string;
  views: number;
}
const threads = {
  users: { "1": "owner", "2": "second", "9": "stranger" } as Record<string, string>,
  posts: { "1": [], "2": [], "9": [] } as Record<string, FakePost[]>,
  expired: new Set<string>(),
  calls: [] as { method: string; path: string }[],
};

function fakeThreads(url: URL, init?: RequestInit): Response {
  const method = init?.method ?? "GET";
  threads.calls.push({ method, path: url.pathname });
  if (url.pathname === "/oauth/access_token") {
    const sent = new URLSearchParams(String(init?.body));
    // Threads refuses the code unless this is the address it was sent to.
    assertEquals(sent.get("redirect_uri"), REGISTERED);
    const code = sent.get("code")!;
    return Response.json({ access_token: `short-${code}` });
  }
  if (url.pathname === "/access_token") {
    const token = url.searchParams.get("access_token")!.replace("short-", "long-");
    return Response.json({ access_token: token, expires_in: 5_184_000 });
  }
  const user = new Headers(init?.headers).get("Authorization")!.replace("Bearer long-", "");
  if (threads.expired.has(user)) {
    return Response.json({ error: { message: "expired", code: 190 } }, { status: 400 });
  }
  if (url.pathname === "/v1.0/me") return Response.json({ id: user, username: threads.users[user] });
  if (url.pathname === "/v1.0/me/threads") {
    const since = Number(url.searchParams.get("since")) * 1000;
    // Threads refuses an end in the future, by its own clock: here a little
    // behind ours.
    const threadsNow = Math.floor(Date.now() / 1000) - 2;
    const given = url.searchParams.get("until");
    if (given !== null && Number(given) > threadsNow) {
      return Response.json({
        error: { message: `Parameter until: Timestamp must be less than or equal to ${threadsNow}`, code: 100 },
      }, { status: 400 });
    }
    const until = given === null ? Infinity : Number(given) * 1000;
    const data = threads.posts[user]
      .filter((post) => Date.parse(post.timestamp) >= since && Date.parse(post.timestamp) <= until)
      .map(({ views: _, ...post }) => ({ ...post, media_type: "TEXT_POST", permalink: `https://t/${post.id}` }));
    return Response.json({ data });
  }
  if (url.pathname === "/v1.0/me/threads_insights") {
    return Response.json({ data: [{ name: url.searchParams.get("metric")!.split(",")[0], total_value: { value: 42 } }] });
  }
  const media = url.pathname.match(/^\/v1\.0\/(.+)\/insights$/)?.[1];
  const post = threads.posts[user].find((post) => post.id === media)!;
  return Response.json({
    data: [{ name: "views", values: [{ value: post.views }] }, { name: "likes", values: [{ value: 2 }] }],
  });
}

const realFetch = globalThis.fetch;
globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.href.startsWith(FUNCTION)) {
    return Promise.resolve(handler(new Request(`https://x${url.pathname}${url.search}`, init)));
  }
  if (url.hostname === "graph.threads.net") return Promise.resolve(fakeThreads(url, init));
  return realFetch(input, init);
};

// MARK: - A browser and an assistant

const visit = (path: string, init?: RequestInit): Promise<Response> =>
  Promise.resolve(worker.fetch(new Request(`${BASE}${path}`, init), { FUNCTION_URL: FUNCTION, PUBLIC_ORIGIN: BASE }));
const cookieOf = (response: Response) => response.headers.get("set-cookie")!.split(";")[0];
const threadsLink = (html: string) =>
  new URL(html.match(/href="(https:\/\/threads\.net[^"]+)"/)![1].replaceAll("&amp;", "&"));

async function challenge(verifier: string) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  return btoa(String.fromCharCode(...digest)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const VERIFIER = "v".repeat(50);
const REDIRECT = "https://claude.example/callback";

async function openAuthorize() {
  const client = await (await visit("/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "<Claude>", redirect_uris: [REDIRECT] }),
  })).json();
  const query = new URLSearchParams({
    client_id: client.client_id,
    redirect_uri: REDIRECT,
    response_type: "code",
    code_challenge: await challenge(VERIFIER),
    code_challenge_method: "S256",
    state: "their-state",
  });
  const page = await visit(`/authorize?${query}`);
  return { client, page, html: await page.text() };
}

async function signIn(user: string) {
  const { client, page, html } = await openAuthorize();
  const link = threadsLink(html);
  // Threads sends the browser to the registered address, which passes it on.
  const hop = await fetch(`${FUNCTION}/threads-oauth?code=${user}&state=${link.searchParams.get("state")}`);
  assertEquals(hop.status, 302);
  const next = new URL(hop.headers.get("location")!);
  assertEquals(next.origin, BASE);
  const back = await visit(next.pathname + next.search, {
    headers: { cookie: cookieOf(page) },
  });
  return { client, back };
}

async function tokenFor(user: string): Promise<string> {
  const { client, back } = await signIn(user);
  const code = new URL(back.headers.get("location")!).searchParams.get("code")!;
  const response = await visit("/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: client.client_id,
      redirect_uri: REDIRECT,
      code_verifier: VERIFIER,
      code,
    }),
  });
  return (await response.json()).access_token;
}

let token = "";
async function rpc(method: string, params?: unknown) {
  const response = await visit("/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return await response.json();
}
async function raw(name: string, args: unknown = {}): Promise<{ text: string; isError: boolean }> {
  const { result } = await rpc("tools/call", { name, arguments: args });
  return { text: result.content[0].text, isError: result.isError };
}
// deno-lint-ignore no-explicit-any
async function call(name: string, args: unknown = {}): Promise<any> {
  const { text, isError } = await raw(name, args);
  assert(!isError, `${name}: ${text}`);
  return JSON.parse(text);
}
async function refuses(name: string, args: unknown, reason: string) {
  const { text, isError } = await raw(name, args);
  assert(isError, `${name} should have refused`);
  assertStringIncludes(text, reason);
}
const soon = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
const stale = () => sql`update treddy.accounts set synced_at = null`;

Deno.test({
  name: "the connector, end to end",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn(t) {
    await sql`truncate treddy.users, treddy.mcp_clients, treddy.daily_counts, treddy.job_runs cascade`;

    await t.step("the sign-in page says who asks, asks for no right to publish, and escapes names", async () => {
      const { page, html } = await openAuthorize();
      assertEquals(page.status, 200);
      assertStringIncludes(html, "&lt;Claude&gt;");
      assertEquals(threadsLink(html).searchParams.get("scope"), "threads_basic,threads_manage_insights");
      assertEquals(threadsLink(html).searchParams.get("redirect_uri"), REGISTERED);
      assertMatch(page.headers.get("set-cookie")!, /^__Host-treddy_login=.+; Path=\/;.*Secure; HttpOnly; SameSite=Lax$/);
    });

    await t.step("a stranger is turned away and nothing about them is kept", async () => {
      const { back } = await signIn("9");
      assertEquals(back.status, 400);
      assertStringIncludes(await back.text(), "@stranger can&#39;t sign in");
      assertEquals((await sql`select count(*)::int as n from treddy.accounts`)[0].n, 0);
      assertEquals((await sql`select count(*)::int as n from treddy.users`)[0].n, 0);
    });

    await t.step("a sign-in can't be finished in another browser, or twice", async () => {
      const { page, html } = await openAuthorize();
      const path = `/threads/callback?code=1&state=${threadsLink(html).searchParams.get("state")}`;
      assertEquals((await visit(path)).status, 400);
      assertEquals((await visit(path, { headers: { cookie: "__Host-treddy_login=other" } })).status, 400);
      const headers = { cookie: cookieOf(page) };
      assertEquals((await visit(path, { headers })).status, 302);
      assertEquals((await visit(path, { headers })).status, 400);
    });

    await t.step("the owner signs in and gets a token; the state comes back", async () => {
      const { back } = await signIn("1");
      assertEquals(new URL(back.headers.get("location")!).searchParams.get("state"), "their-state");
      token = await tokenFor("1");
      assertMatch(token, /^tmcp_/);
      assertEquals((await sql`select count(*)::int as n from treddy.users`)[0].n, 1);
    });

    await t.step("every tool is listed, and the ones that change something say so", async () => {
      const { result } = await rpc("tools/list");
      const writes = result.tools.filter((tool: { annotations: { readOnlyHint: boolean } }) =>
        !tool.annotations.readOnlyHint
      ).map((tool: { name: string }) => tool.name).sort();
      assertEquals(writes, [
        "archive_voices", "connect_account", "delete_planned_posts", "disconnect_account", "link_posts",
        "restore_planned_posts", "restore_voices", "save_plan", "save_voices", "update_account_briefs",
        "update_planned_posts",
      ]);
      assertEquals(result.tools.length, 17);
      assert(!JSON.stringify(result.tools).includes('"run"'));
    });

    await t.step("no token, no answer", async () => {
      const response = await visit("/mcp", { method: "POST", body: "{}" });
      assertEquals(response.status, 401);
      assertStringIncludes(response.headers.get("www-authenticate")!, 'scope="treddy"');
      await response.body?.cancel();
    });

    await t.step("a second account joins through a one-time link", async () => {
      const { link } = await call("connect_account");
      const path = link.slice(BASE.length);
      const page = await visit(path);
      const html = await page.text();
      const callback = `/threads/callback?code=2&state=${threadsLink(html).searchParams.get("state")}`;
      const done = await visit(callback, { headers: { cookie: cookieOf(page) } });
      assertStringIncludes(await done.text(), "@second is connected");
      assertEquals((await visit(path)).status, 400);
      const { accounts } = await call("list_accounts");
      assertEquals(accounts.map((account: { username: string }) => account.username), ["owner", "second"]);
      assertEquals((await sql`select count(*)::int as n from treddy.users`)[0].n, 1);
    });

    await t.step("briefs: fields left out stay, versions are kept, a bad batch changes nothing", async () => {
      await call("update_account_briefs", {
        briefs: [
          { account: "@owner", goal: "5000 followers", instructions: "No politics", time_zone: "Europe/Warsaw" },
          { account: "second", goal: "Test ideas" },
        ],
      });
      await call("update_account_briefs", { briefs: [{ account: "owner", thoughts: "Less like a teacher" }] });
      const { accounts } = await call("list_accounts", { include_brief_history: true });
      assertEquals(accounts[0].brief, {
        version: 2, goal: "5000 followers", instructions: "No politics", thoughts: "Less like a teacher",
      });
      assertEquals(accounts[0].brief_history.length, 2);
      await refuses("update_account_briefs", {
        briefs: [{ account: "owner", goal: "X" }, { account: "second", time_zone: "Mars/Base" }],
      }, "IANA");
      assertEquals((await call("list_accounts")).accounts[0].brief.goal, "5000 followers");
    });

    let eggs = "";
    let myths = "";
    await t.step("voices: bulk create, version on change, no version on rename, names stay unique", async () => {
      const { saved } = await call("save_voices", {
        voices: [
          { name: "Eat X", instructions: "What if you eat X every day", templates: ["What if {x}?"] },
          { name: "Myths", instructions: "Bust one myth" },
        ],
      });
      [eggs, myths] = saved.map((voice: { id: string }) => voice.id);
      await call("save_voices", { voices: [{ id: eggs, name: "Eat X every day" }] });
      assertEquals((await call("list_voices")).voices[0].version, 1);
      await call("save_voices", { voices: [{ id: eggs, notes: "Short" }] });
      const { versions } = await call("list_voices", { voice_id: eggs });
      assertEquals(versions.map((version: { version: number; notes: string }) => [version.version, version.notes]), [
        [2, "Short"], [1, ""],
      ]);
      assertEquals(versions[0].templates, ["What if {x}?"]);
      await refuses("save_voices", { voices: [{ name: "New", instructions: "x" }, { name: "MYTHS", instructions: "x" }] },
        "already a voice");
      assertEquals((await call("list_voices")).voices.length, 2);
      // Two voices trading names in one call.
      await call("save_voices", { voices: [{ id: eggs, name: "Myths" }, { id: myths, name: "Eat X every day" }] });
      await call("save_voices", { voices: [{ id: eggs, name: "Eat X every day" }, { id: myths, name: "Myths" }] });
    });

    let ids: string[] = [];
    await t.step("a plan is all or nothing, and counts must add up", async () => {
      await refuses("save_plan", { posts: [{ text: "a", scheduled_at: soon(1), voice_id: null }] }, "Which account?");
      await refuses("save_plan", {
        account: "owner",
        posts: [
          { text: "fine", scheduled_at: soon(1), voice_id: eggs },
          { text: "x".repeat(501), scheduled_at: "2027-01-05T09:00:00", voice_id: crypto.randomUUID() },
        ],
      }, "post 2: text must be 1–500 characters, it has 501");
      assertEquals((await sql`select count(*)::int as n from treddy.plans`)[0].n, 0);
      const post = (text: string, hours: number, voice: string | null) => ({
        text, scheduled_at: soon(hours), voice_id: voice,
      });
      await refuses("save_plan", { account: "owner", days: 2, posts_per_day: 2, posts: [post("a", 1, null)] }, "is 4 posts");
      const saved = await call("save_plan", {
        account: "owner", name: "Week 1", days: 2, posts_per_day: 2,
        posts: [
          { ...post("2 eggs a day.\n\nHere is what changed 🍳", 1, eggs), follow_ups: ["Week 1: ```no snacks```"] },
          post("Carrots fix your eyes? No.", 2, myths),
          post("Eating oats every day", 25, eggs),
          post("Something loose", 26, null),
        ],
      });
      ids = saved.post_ids;
      assertEquals(ids.length, 4);
      const emoji = await call("save_plan", { account: "second", posts: [post("🍳".repeat(500), 1, null)] });
      await call("delete_planned_posts", { post_ids: emoji.post_ids });
    });

    await t.step("posts come back in copy blocks holding nothing but the text", async () => {
      const { text } = await raw("list_planned_posts", { account: "owner" });
      assertStringIncludes(text, "```text\n2 eggs a day.\n\nHere is what changed 🍳\n```");
      assertStringIncludes(text, "**Follow-up 1**\n\n````text\nWeek 1: ```no snacks```\n````");
      assertMatch(text, /\*\*1\. \w{3} \d+ \w+, \d\d:\d\d · @owner · Voice: Eat X every day\*\*/);
      assertStringIncludes(text, "· No voice**");
    });

    await t.step("edits keep what was there; deletes can be undone; other people's ids don't exist", async () => {
      await call("update_planned_posts", { posts: [{ id: ids[3], text: "Something better" }] });
      const { text } = await raw("list_planned_posts", { include_history: true });
      assertStringIncludes(text, '"text":"Something loose"');
      await call("delete_planned_posts", { post_ids: [ids[3]] });
      assert(!(await raw("list_planned_posts")).text.includes("Something better"));
      await refuses("update_planned_posts", { posts: [{ id: ids[3], text: "x" }] }, "Restore them first");
      await call("restore_planned_posts", { post_ids: [ids[3]] });
      assertStringIncludes((await raw("list_planned_posts")).text, "Something better");
      await refuses("delete_planned_posts", { post_ids: [ids[0], crypto.randomUUID()] }, "no planned post");
      assertStringIncludes((await raw("list_planned_posts")).text, "2 eggs a day.");
    });

    await t.step("planning context has the brief, the voices and what is planned", async () => {
      const context = await call("get_planning_context", { account: "owner" });
      assertEquals(context.brief.goal, "5000 followers");
      assertEquals(context.voices.length, 2);
      assertEquals(context.already_planned.length, 4);
    });

    await t.step("identical posts link themselves; edited ones are offered; old ones are left alone", async () => {
      await sql`update treddy.planned_posts set created_at = now() - interval '1 day'`;
      threads.posts["1"] = [
        { id: "m1", text: "2 eggs a day. \nHere is what changed 🍳", timestamp: soon(-1), views: 100 },
        { id: "m2", text: "Carrots fix your eyes? Not really.", timestamp: soon(-2), views: 50 },
        { id: "m0", text: "Eating oats every day", timestamp: soon(-24 * 20), views: 900 },
      ];
      const stats = await call("get_post_stats", { days: 30 });
      const owner = stats.accounts[0];
      assertEquals(owner.posts.map((post: { id: string; voice: string }) => [post.id, post.voice]), [
        ["m1", "Eat X every day"], ["m2", null], ["m0", null],
      ]);
      assertEquals(owner.totals.views, 1050);
      assertEquals(owner.warning, undefined);
      assertEquals(owner.followers.now, 42);
      assertEquals(stats.posts_to_link.published.map((post: { post_id: string }) => post.post_id), ["m2"]);
      assertEquals(stats.posts_to_link.planned.length, 3);
    });

    await t.step("a period in the past ends where it should", async () => {
      const { accounts } = await call("get_post_stats", { account: "owner", from: soon(-24 * 30), to: soon(-24 * 10) });
      assertEquals(accounts[0].warning, undefined);
      assertEquals(accounts[0].posts.map((post: { id: string }) => post.id), ["m0"]);
    });

    await t.step("linking gives a post its plan's voice, and can be undone", async () => {
      await refuses("link_posts", { links: [{ post_id: "m2", planned_post_id: ids[0] }] }, "already linked");
      await call("link_posts", { links: [{ post_id: "m2", planned_post_id: ids[1] }] });
      const voices = await call("get_voice_stats");
      const voice = voices.voices.find((voice: { id: string }) => voice.id === myths);
      assertEquals(voice.posts, 1);
      assertEquals(voice.your_edits, [
        { planned: "Carrots fix your eyes? No.", published: "Carrots fix your eyes? Not really." },
      ]);
      assertEquals(voices.no_voice.posts, 1);
      assertEquals(voices.posts_to_link, undefined);
      await refuses("update_planned_posts", { posts: [{ id: ids[1], text: "x" }] }, "already published");
      await call("link_posts", { links: [{ post_id: "m1", planned_post_id: null }] });
      await stale();
      const again = await call("get_post_stats");
      assertEquals(again.accounts[0].posts[0].voice, null); // the owner's word beats identical text
      await call("link_posts", { links: [{ post_id: "m1", planned_post_id: ids[0] }] });
      assertStringIncludes((await raw("list_planned_posts")).text, "· published**");
    });

    await t.step("an edited voice is told apart from what it was", async () => {
      await sql`update treddy.planned_posts set voice_version = 1 where id = ${ids[2]}`;
      await call("link_posts", { links: [{ post_id: "m0", planned_post_id: ids[2] }] });
      const { voices } = await call("get_voice_stats");
      const voice = voices.find((voice: { id: string }) => voice.id === eggs);
      assertEquals(voice.by_version.map((line: { version: number }) => line.version), [1, 2]);
      assertStringIncludes(voice.enough_data, "0 of the 8");
    });

    await t.step("a removed voice leaves the plans but not the statistics", async () => {
      await call("archive_voices", { voice_ids: [myths] });
      assertEquals((await call("get_planning_context", { account: "owner" })).voices.length, 1);
      await refuses("save_plan", {
        account: "owner", posts: [{ text: "a", scheduled_at: soon(1), voice_id: myths }],
      }, "current voice");
      const { voices } = await call("get_voice_stats");
      const voice = voices.find((voice: { id: string }) => voice.id === myths);
      assertEquals([voice.removed, voice.posts], [true, 1]);
      await call("restore_voices", { voice_ids: [myths] });
      assertEquals((await call("list_voices")).voices.length, 2);
    });

    await t.step("a post deleted on Threads leaves the statistics", async () => {
      threads.posts["1"] = threads.posts["1"].filter((post) => post.id !== "m2");
      await stale();
      const { accounts } = await call("get_post_stats", { account: "owner", days: 30 });
      assertEquals(accounts[0].posts.map((post: { id: string }) => post.id), ["m1", "m0"]);
    });

    await t.step("an expired sign-in is said, and the last numbers still come", async () => {
      threads.expired.add("1");
      await stale();
      const { accounts } = await call("get_post_stats", { account: "owner", days: 30 });
      assertStringIncludes(accounts[0].warning, "no longer accepts the sign-in");
      assertEquals(accounts[0].posts.length, 2);
      threads.expired.clear();
      token = await tokenFor("1"); // signing in again repairs it
      assertEquals((await call("list_accounts")).accounts[0].connection, "connected");
    });

    await t.step("the nightly job needs its secret and records one snapshot a day", async () => {
      const refused = await fetch(`${FUNCTION}/collect-stats`, { method: "POST", body: "{}" });
      assertEquals(refused.status, 401);
      const [{ decrypted_secret: secret }] = await sql`
        select decrypted_secret from vault.decrypted_secrets where name = 'treddy_cron_secret'`;
      const run = async (route: string) =>
        await (await fetch(`${FUNCTION}/${route}`, { method: "POST", headers: { "x-treddy-cron-secret": secret } })).json();
      assertEquals(await run("collect-stats"), { collected: 2, failed: 0 });
      assertEquals(await run("collect-stats"), { collected: 2, failed: 0 });
      assertEquals((await sql`select count(*)::int as n from treddy.post_stats_daily where media_id = 'm1'`)[0].n, 1);
      assertEquals(await run("refresh-tokens"), { refreshed: 0, expired: 0 });
    });

    await t.step("voices are compared at 7 days old", async () => {
      const posts = Array.from({ length: 10 }, (_, index) => ({
        media_id: `w${index}`, threads_user_id: "2", text: `w${index}`,
        published_at: new Date(Date.now() - 40 * DAY),
      }));
      await sql`insert into treddy.published_posts ${sql(posts)}`;
      for (const [index, post] of posts.entries()) {
        for (const age of [6.5, 7.5]) {
          const at = new Date(post.published_at.getTime() + age * DAY);
          await sql`insert into treddy.post_stats_daily (media_id, day, captured_at, views)
                    values (${post.media_id}, ${at.toISOString().slice(0, 10)}, ${at}, ${(index + 1) * 100})`;
        }
      }
      const { no_voice, typical_views_at_7_days } = await call("get_voice_stats", { account: "second" });
      assertEquals(typical_views_at_7_days, { second: 550 });
      assertEquals([no_voice.enough_data, no_voice.compared_with_typical_post], [true, 1]);
    });

    await t.step("another owner sees none of it", async () => {
      Deno.env.set("TREDDY_ALLOWED_USERNAMES", "owner,stranger");
      const mine = token;
      token = await tokenFor("9");
      assertEquals((await call("list_voices")).voices, []);
      assertEquals((await call("list_accounts")).accounts.length, 1);
      await refuses("get_post_stats", { account: "owner" }, "No account owner");
      await refuses("link_posts", { links: [{ post_id: "m1", planned_post_id: null }] }, "no published post");
      await refuses("delete_planned_posts", { post_ids: [ids[0]] }, "no planned post");
      await refuses("archive_voices", { voice_ids: [eggs] }, "no voice");
      await refuses("list_voices", { voice_id: eggs }, "No such voice");
      // Nor can they take an account over.
      const { link } = await call("connect_account");
      const page = await visit(link.slice(BASE.length));
      const state = threadsLink(await page.text()).searchParams.get("state");
      const taken = await visit(`/threads/callback?code=1&state=${state}`, { headers: { cookie: cookieOf(page) } });
      assertStringIncludes(await taken.text(), "already belongs to someone else");
      await refuses("disconnect_account", { account: "stranger" }, "only connected account");
      token = mine;
    });

    await t.step("disconnecting keeps the history and closes the door", async () => {
      Deno.env.set("TREDDY_ALLOWED_USERNAMES", "owner");
      await call("disconnect_account", { account: "second" });
      const { accounts } = await call("list_accounts");
      assertStringIncludes(accounts[1].connection, "disconnected");
      assertEquals(accounts[1].brief.goal, "Test ideas");
      const { back } = await signIn("2");
      assertEquals(back.status, 400);
    });

    await t.step("Treddy never wrote to Threads", () => {
      const writes = threads.calls.filter((call) => call.method !== "GET" && call.path !== "/oauth/access_token");
      assertEquals(writes, []);
    });

    await sql.end();
  },
});
