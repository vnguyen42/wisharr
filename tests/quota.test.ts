import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { parse } from "yaml";
import { type Config, configSchema } from "../src/config.js";
import { checkQuota, quotaRuleFor, quotaStatus } from "../src/quota.js";
import { updateConfigFile } from "../src/server/config-write.js";
import type { PushResult, Sink } from "../src/sinks/sink.js";
import { Store } from "../src/store.js";
import { runSync } from "../src/sync.js";

const DAY = 86_400_000;
const sqlite = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
const freshStore = () => new Store(join(mkdtempSync(join(tmpdir(), "wisharr-")), "test.db"));

function makeConfig(quotas: unknown, extra: Record<string, unknown> = {}): Config {
  return configSchema.parse({
    plex: { token: "fake-token" },
    sync: { friends: false, rss: false, ...extra },
    sinks: { overseerr: { url: "http://sink.invalid", apiKey: "x" } },
    quotas,
  });
}

const movie = (id: string, title = `Movie ${id}`) => ({
  guid: `plex://movie/${id}`,
  ratingKey: id,
  type: "movie" as const,
  title,
  tmdbId: Number.parseInt(id, 36),
});
const show = (id: string, title = `Show ${id}`) => ({
  guid: `plex://show/${id}`,
  ratingKey: id,
  type: "show" as const,
  title,
  tvdbId: Number.parseInt(id, 36),
});

// ---------------------------------------------------------------- config

test("no quotas section means no limits and the config still parses", () => {
  const cfg = makeConfig(undefined);
  assert.deepEqual(cfg.quotas, { default: {}, users: {} });
  assert.equal(quotaRuleFor(cfg, "Alice", "movie"), null);
  assert.equal(quotaStatus(freshStore(), cfg, "Alice", "movie"), null);
});

test("quota schema rejects nonsense", () => {
  const bad = (q: unknown) => assert.throws(() => makeConfig(q), q ? JSON.stringify(q) : "");
  bad({ default: { movies: { limit: 0, period: "week" } } });
  bad({ default: { movies: { limit: -1, period: "week" } } });
  bad({ default: { movies: { limit: 1.5, period: "week" } } });
  bad({ default: { movies: { limit: "3", period: "week" } } });
  bad({ default: { movies: { limit: 3, period: "year" } } });
  bad({ default: { movies: { period: "week" } } });
  bad({ default: { movies: { limit: 3 } } });
  bad({ users: { Kid: { exempt: "yes" } } });
});

test("rule resolution: default, per-type override, exempt", () => {
  const cfg = makeConfig({
    default: { movies: { limit: 5, period: "week" }, shows: { limit: 2, period: "month" } },
    users: {
      Kid: { movies: { limit: 1, period: "day" } },
      Boss: { exempt: true },
    },
  });
  assert.deepEqual(quotaRuleFor(cfg, "Anyone", "movie"), { limit: 5, period: "week" });
  assert.deepEqual(quotaRuleFor(cfg, "Anyone", "show"), { limit: 2, period: "month" });
  // The override replaces only the movie rule; shows keep the default.
  assert.deepEqual(quotaRuleFor(cfg, "Kid", "movie"), { limit: 1, period: "day" });
  assert.deepEqual(quotaRuleFor(cfg, "Kid", "show"), { limit: 2, period: "month" });
  assert.equal(quotaRuleFor(cfg, "Boss", "movie"), null);
  assert.equal(quotaRuleFor(cfg, "Boss", "show"), null);
});

test("only one media type limited: the other stays unlimited", () => {
  const cfg = makeConfig({ default: { movies: { limit: 1, period: "day" } } });
  assert.notEqual(quotaRuleFor(cfg, "A", "movie"), null);
  assert.equal(quotaRuleFor(cfg, "A", "show"), null);
});

test("editing the config from the UI keeps the quotas block and comments", () => {
  const dir = mkdtempSync(join(tmpdir(), "wisharr-"));
  const path = join(dir, "config.yml");
  writeFileSync(
    path,
    `# my comment
sync:
  intervalMinutes: 20
quotas:
  default:
    movies: { limit: 3, period: week }
  users:
    Kid:
      exempt: true
sinks:
  overseerr: { url: "http://o:5055", apiKey: "\${KEY}" }
`,
  );
  updateConfigFile(path, { sync: { intervalMinutes: 30 }, plex: { excludeUsers: ["X"] } });
  const text = readFileSync(path, "utf8");
  assert.match(text, /# my comment/);
  const parsed = parse(text);
  assert.equal(parsed.sync.intervalMinutes, 30);
  assert.deepEqual(parsed.quotas.default.movies, { limit: 3, period: "week" });
  assert.equal(parsed.quotas.users.Kid.exempt, true);
  assert.equal(parsed.sinks.overseerr.apiKey, "${KEY}");
});

// ----------------------------------------------------------------- store

test("pushedSince counts real pushes only, per user, kind and window", () => {
  const store = freshStore();
  const now = Date.parse("2026-12-20T12:00:00Z");
  const at = (daysAgo: number) => sqlite(now - daysAgo * DAY);

  store.markSynced("Alice", "plex://movie/a", "overseerr", "A", false, at(1));
  store.markSynced("Alice", "plex://movie/b", "overseerr", "B", false, at(3));
  store.markSynced("Alice", "plex://movie/old", "overseerr", "Old", false, at(9));
  store.markSynced("Alice", "plex://movie/seed", "overseerr", "Seed", true, at(1));
  store.markSynced("Alice", "plex://show/s", "overseerr", "S", false, at(1));
  store.markSynced("Bob", "plex://movie/c", "overseerr", "C", false, at(1));

  const since = sqlite(now - 7 * DAY);
  assert.deepEqual(
    store.pushedSince("Alice", "movie", since).map((r) => r.guid),
    ["plex://movie/b", "plex://movie/a"],
    "oldest first, seeded and out-of-window rows excluded",
  );
  assert.equal(store.pushedSince("Alice", "show", since).length, 1);
  assert.equal(store.pushedSince("Bob", "movie", since).length, 1);
  assert.equal(store.pushedSince("Nobody", "movie", since).length, 0);
  store.close();
});

test("an item pushed to two sinks counts once", () => {
  const store = freshStore();
  const now = Date.now();
  store.markSynced("Alice", "plex://movie/a", "radarr", "A", false, sqlite(now - 1000));
  store.markSynced("Alice", "plex://movie/a", "overseerr", "A", false, sqlite(now - 500));
  const rows = store.pushedSince("Alice", "movie", sqlite(now - DAY));
  assert.equal(rows.length, 1);
  store.close();
});

test("user names with SQL metacharacters are handled safely", () => {
  const store = freshStore();
  const evil = `Rob'; DROP TABLE synced; --`;
  store.markSynced(evil, "plex://movie/a", "overseerr", "A", false);
  assert.equal(store.pushedSince(evil, "movie", sqlite(Date.now() - DAY)).length, 1);
  assert.equal(store.rowsForUser(evil).length, 1);
  assert.equal(store.pushedSince("Rob", "movie", sqlite(Date.now() - DAY)).length, 0);
  store.close();
});

test("the guid kind filter does not confuse movies and shows", () => {
  const store = freshStore();
  store.markSynced("A", "plex://show/m1", "overseerr", "x", false);
  store.markSynced("A", "plex://movie/s1", "overseerr", "y", false);
  const since = sqlite(Date.now() - DAY);
  assert.deepEqual(
    store.pushedSince("A", "movie", since).map((r) => r.guid),
    ["plex://movie/s1"],
  );
  assert.deepEqual(
    store.pushedSince("A", "show", since).map((r) => r.guid),
    ["plex://show/m1"],
  );
  store.close();
});

// ------------------------------------------------------- status / window

test("rolling window: slot opens when the right push ages out", () => {
  const store = freshStore();
  const cfg = makeConfig({ default: { movies: { limit: 2, period: "week" } } });
  const now = Date.parse("2026-12-20T12:00:00Z");
  const at = (daysAgo: number) => sqlite(now - daysAgo * DAY);

  assert.equal(quotaStatus(store, cfg, "A", "movie", now)?.used, 0);
  assert.equal(quotaStatus(store, cfg, "A", "movie", now)?.resetsAt, null);

  store.markSynced("A", "plex://movie/1", "overseerr", "1", false, at(5));
  let st = quotaStatus(store, cfg, "A", "movie", now)!;
  assert.equal(st.used, 1);
  assert.equal(st.resetsAt, null, "under the limit: no wait");

  store.markSynced("A", "plex://movie/2", "overseerr", "2", false, at(2));
  st = quotaStatus(store, cfg, "A", "movie", now)!;
  assert.equal(st.used, 2);
  // The 5-day-old push expires 2 days from now.
  assert.equal(st.resetsAt, new Date(now + 2 * DAY).toISOString().replace(/\.\d+Z$/, ".000Z"));

  // Two days later the older push is out of the window: one slot is free.
  st = quotaStatus(store, cfg, "A", "movie", now + 2 * DAY + 1000)!;
  assert.equal(st.used, 1);
  assert.equal(st.resetsAt, null);
  store.close();
});

test("when over the limit, resetsAt waits for enough items to expire", () => {
  const store = freshStore();
  const cfg = makeConfig({ default: { movies: { limit: 1, period: "day" } } });
  const now = Date.parse("2026-12-20T12:00:00Z");
  // Over the limit (e.g. the limit was lowered after the fact): 3 pushes, limit 1.
  store.markSynced("A", "plex://movie/1", "overseerr", "1", false, sqlite(now - 20 * 3600_000));
  store.markSynced("A", "plex://movie/2", "overseerr", "2", false, sqlite(now - 10 * 3600_000));
  store.markSynced("A", "plex://movie/3", "overseerr", "3", false, sqlite(now - 1 * 3600_000));
  const st = quotaStatus(store, cfg, "A", "movie", now)!;
  assert.equal(st.used, 3);
  // Need all but limit-1 = 3 to age out → the newest one decides.
  assert.equal(st.resetsAt, new Date(now + 23 * 3600_000).toISOString());
  store.close();
});

test("window boundary is exclusive of items older than the period", () => {
  const store = freshStore();
  const cfg = makeConfig({ default: { movies: { limit: 1, period: "day" } } });
  const now = Date.parse("2026-12-20T12:00:00Z");
  store.markSynced("A", "plex://movie/1", "overseerr", "1", false, sqlite(now - DAY - 1000));
  assert.equal(quotaStatus(store, cfg, "A", "movie", now)?.used, 0);
  store.markSynced("A", "plex://movie/2", "overseerr", "2", false, sqlite(now - DAY + 1000));
  assert.equal(quotaStatus(store, cfg, "A", "movie", now)?.used, 1);
  store.close();
});

test("month is a 30-day window", () => {
  const store = freshStore();
  const cfg = makeConfig({ default: { shows: { limit: 1, period: "month" } } });
  const now = Date.parse("2026-12-20T12:00:00Z");
  store.markSynced("A", "plex://show/1", "overseerr", "1", false, sqlite(now - 29 * DAY));
  assert.equal(quotaStatus(store, cfg, "A", "show", now)?.used, 1);
  assert.equal(quotaStatus(store, cfg, "A", "show", now + 2 * DAY)?.used, 0);
  store.close();
});

test("checkQuota lets an already-pushed item through (partial push retry)", () => {
  const store = freshStore();
  const cfg = makeConfig({ default: { movies: { limit: 1, period: "week" } } });
  store.markSynced("A", "plex://movie/1", "radarr", "1", false);
  assert.equal(checkQuota(store, cfg, "A", movie("1")).allowed, true, "same item, 2nd sink");
  assert.equal(checkQuota(store, cfg, "A", movie("2")).allowed, false, "a different item");
  assert.equal(checkQuota(store, cfg, "B", movie("2")).allowed, true, "another user");
  store.close();
});

// ---------------------------------------------------- full sync cycle

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

interface FakeProfile {
  id: number;
  title: string;
  admin?: boolean;
  items: { type: "movie" | "show"; id: string; title: string }[];
}

/** Minimal fake of plex.tv + Discover, enough for one runSync() cycle. */
function fakePlex(profiles: FakeProfile[]) {
  const tokenToProfile = new Map<string, FakeProfile>();
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input.toString());
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

    if (url.pathname === "/api/home/users" && url.host === "plex.tv") {
      const users = profiles
        .map(
          (p) =>
            `<User id="${p.id}" uuid="u${p.id}" title="${p.title}" username="" admin="${p.admin ? 1 : 0}" restricted="${p.admin ? 0 : 1}" guest="0" protected="0"/>`,
        )
        .join("");
      return new Response(`<MediaContainer>${users}</MediaContainer>`);
    }
    const sw = url.pathname.match(/^\/api\/home\/users\/(\d+)\/switch$/);
    if (sw) {
      const p = profiles.find((x) => x.id === Number(sw[1]))!;
      tokenToProfile.set(`tok-${p.id}`, p);
      return new Response(`<user authenticationToken="tok-${p.id}"/>`);
    }
    if (url.pathname === "/library/sections/watchlist/all") {
      const p = headers["X-Plex-Token"] === "fake-token"
        ? profiles.find((x) => x.admin)!
        : tokenToProfile.get(headers["X-Plex-Token"]!)!;
      const start = Number(url.searchParams.get("X-Plex-Container-Start"));
      const size = Number(url.searchParams.get("X-Plex-Container-Size"));
      const page = p.items.slice(start, start + size);
      return json({
        MediaContainer: {
          Metadata: page.map((i) => ({
            guid: `plex://${i.type}/${i.id}`,
            ratingKey: i.id,
            type: i.type,
            title: i.title,
            Guid: [{ id: `${i.type === "movie" ? "tmdb" : "tvdb"}://${Number.parseInt(i.id, 36)}` }],
          })),
        },
      });
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;
}

function recordingSink(name = "overseerr", result: PushResult = "added") {
  const pushed: { user: string; title: string }[] = [];
  const sink: Sink = {
    name,
    label: name,
    push: async (item, requester) => {
      pushed.push({ user: requester.title, title: item.title });
      return result;
    },
  };
  return { sink, pushed };
}

const cycle = (cfg: Config, store: Store, sinks: Sink[]) => runSync(cfg, store, sinks);

test("cycle: over-quota items wait, then go through when a slot frees up", async () => {
  const store = freshStore();
  const cfg = makeConfig(
    { default: { movies: { limit: 2, period: "week" } } },
    { seedOnFirstRun: false },
  );
  fakePlex([
    {
      id: 1,
      title: "Admin",
      admin: true,
      items: ["m1", "m2", "m3", "m4"].map((id) => ({ type: "movie", id, title: id })),
    },
  ]);
  const { sink, pushed } = recordingSink();

  let report = await cycle(cfg, store, [sink]);
  assert.deepEqual(pushed.map((p) => p.title), ["m1", "m2"]);
  assert.deepEqual(report.users[0]!.deferred.map((d) => d.title), ["m3", "m4"]);
  assert.equal(report.users[0]!.added.length, 2);

  // Same day, next cycle: nothing new goes out, nothing is lost.
  report = await cycle(cfg, store, [sink]);
  assert.equal(pushed.length, 2);
  assert.deepEqual(report.users[0]!.deferred.map((d) => d.title), ["m3", "m4"]);

  // Age the first push out of the window: exactly one slot opens, m3 goes first.
  const db = (store as unknown as { db: { exec(sql: string): void } }).db;
  db.exec(
    "UPDATE synced SET synced_at = datetime('now', '-8 days') WHERE guid = 'plex://movie/m1'",
  );
  report = await cycle(cfg, store, [sink]);
  assert.deepEqual(pushed.map((p) => p.title), ["m1", "m2", "m3"]);
  assert.deepEqual(report.users[0]!.deferred.map((d) => d.title), ["m4"]);
  store.close();
});

test("cycle: movies and shows are limited independently", async () => {
  const store = freshStore();
  const cfg = makeConfig(
    { default: { movies: { limit: 1, period: "day" } } },
    { seedOnFirstRun: false },
  );
  fakePlex([
    {
      id: 1,
      title: "Admin",
      admin: true,
      items: [
        { type: "movie", id: "m1", title: "M1" },
        { type: "movie", id: "m2", title: "M2" },
        { type: "show", id: "s1", title: "S1" },
        { type: "show", id: "s2", title: "S2" },
      ],
    },
  ]);
  const { sink, pushed } = recordingSink();
  const report = await cycle(cfg, store, [sink]);
  assert.deepEqual(pushed.map((p) => p.title).sort(), ["M1", "S1", "S2"]);
  assert.deepEqual(report.users[0]!.deferred, [{ title: "M2", type: "movie" }]);
  store.close();
});

test("cycle: per-user limits, overrides and exemptions", async () => {
  const store = freshStore();
  const cfg = makeConfig(
    {
      default: { movies: { limit: 1, period: "week" } },
      users: { Free: { exempt: true }, Strict: { movies: { limit: 2, period: "day" } } },
    },
    { seedOnFirstRun: false },
  );
  const three = (p: string) =>
    ["a", "b", "c"].map((x) => ({ type: "movie" as const, id: `${p}${x}`, title: `${p}-${x}` }));
  fakePlex([
    { id: 1, title: "Admin", admin: true, items: three("ad") },
    { id: 2, title: "Free", items: three("fr") },
    { id: 3, title: "Strict", items: three("st") },
    { id: 4, title: "Default", items: three("de") },
  ]);
  const { sink, pushed } = recordingSink();
  await cycle(cfg, store, [sink]);
  const by = (u: string) => pushed.filter((p) => p.user === u).length;
  assert.equal(by("Admin"), 1);
  assert.equal(by("Free"), 3);
  assert.equal(by("Strict"), 2);
  assert.equal(by("Default"), 1);
  store.close();
});

test("cycle: seeded backlog and already-present items never use up a quota", async () => {
  const store = freshStore();
  const cfg = makeConfig(
    { default: { movies: { limit: 1, period: "week" } } },
    { seedOnFirstRun: true },
  );
  fakePlex([
    {
      id: 1,
      title: "Admin",
      admin: true,
      items: ["m1", "m2", "m3"].map((id) => ({ type: "movie", id, title: id })),
    },
  ]);
  const { sink, pushed } = recordingSink();

  // First run: the whole backlog is absorbed, nothing pushed, nothing deferred.
  let report = await cycle(cfg, store, [sink]);
  assert.equal(pushed.length, 0);
  assert.equal(report.users[0]!.deferred.length, 0);
  assert.equal(quotaStatus(store, cfg, "Admin", "movie")?.used, 0);

  // A new item afterwards still gets the full allowance.
  fakePlex([
    {
      id: 1,
      title: "Admin",
      admin: true,
      items: ["m1", "m2", "m3", "m4"].map((id) => ({ type: "movie", id, title: id })),
    },
  ]);
  report = await cycle(cfg, store, [sink]);
  assert.deepEqual(pushed.map((p) => p.title), ["m4"]);

  // "already-present" results are recorded as absorbed → they cost nothing.
  const store2 = freshStore();
  const dupSink = recordingSink("overseerr", "already-present");
  fakePlex([
    {
      id: 1,
      title: "Admin",
      admin: true,
      items: ["x1", "x2", "x3"].map((id) => ({ type: "movie", id, title: id })),
    },
  ]);
  report = await cycle({ ...cfg, sync: { ...cfg.sync, seedOnFirstRun: false } }, store2, [
    dupSink.sink,
  ]);
  assert.equal(dupSink.pushed.length, 3, "all attempted, none blocked by the quota");
  assert.equal(report.users[0]!.deferred.length, 0);
  store.close();
  store2.close();
});

test("cycle: two sinks receive the same item for one quota slot", async () => {
  const store = freshStore();
  const cfg = makeConfig(
    { default: { movies: { limit: 1, period: "week" } } },
    { seedOnFirstRun: false },
  );
  fakePlex([
    {
      id: 1,
      title: "Admin",
      admin: true,
      items: [
        { type: "movie", id: "m1", title: "M1" },
        { type: "movie", id: "m2", title: "M2" },
      ],
    },
  ]);
  const a = recordingSink("overseerr");
  const b = recordingSink("radarr");
  const report = await cycle(cfg, store, [a.sink, b.sink]);
  assert.deepEqual(a.pushed.map((p) => p.title), ["M1"]);
  assert.deepEqual(b.pushed.map((p) => p.title), ["M1"], "both sinks got the allowed item");
  assert.deepEqual(report.users[0]!.deferred.map((d) => d.title), ["M2"]);
  store.close();
});

test("cycle: a failing sink does not burn quota, and the retry is not blocked", async () => {
  const store = freshStore();
  const cfg = makeConfig(
    { default: { movies: { limit: 1, period: "week" } } },
    { seedOnFirstRun: false },
  );
  fakePlex([
    { id: 1, title: "Admin", admin: true, items: [{ type: "movie", id: "m1", title: "M1" }] },
  ]);
  const good = recordingSink("overseerr");
  let down = true;
  const flaky: Sink = {
    name: "radarr",
    label: "radarr",
    push: async () => {
      if (down) throw new Error("radarr down");
      return "added";
    },
  };
  await cycle(cfg, store, [good.sink, flaky]);
  assert.equal(quotaStatus(store, cfg, "Admin", "movie")?.used, 1, "pushed to overseerr");

  down = false;
  const report = await cycle(cfg, store, [good.sink, flaky]);
  assert.equal(report.users[0]!.deferred.length, 0, "retry of the same item is never deferred");
  assert.equal(report.users[0]!.added.length, 1);
  assert.equal(good.pushed.length, 1, "overseerr is not asked twice");
  store.close();
});

test("cycle: a sink that fails everywhere consumes no quota", async () => {
  const store = freshStore();
  const cfg = makeConfig(
    { default: { movies: { limit: 1, period: "week" } } },
    { seedOnFirstRun: false },
  );
  fakePlex([
    {
      id: 1,
      title: "Admin",
      admin: true,
      items: [
        { type: "movie", id: "m1", title: "M1" },
        { type: "movie", id: "m2", title: "M2" },
      ],
    },
  ]);
  const dead: Sink = {
    name: "overseerr",
    label: "overseerr",
    push: async () => {
      throw new Error("down");
    },
  };
  const report = await cycle(cfg, store, [dead]);
  assert.equal(quotaStatus(store, cfg, "Admin", "movie")?.used, 0);
  assert.equal(report.users[0]!.deferred.length, 0, "failures are retried, not deferred");
  store.close();
});

test("cycle: without a quotas section behaviour is unchanged", async () => {
  const store = freshStore();
  const cfg = makeConfig(undefined, { seedOnFirstRun: false });
  fakePlex([
    {
      id: 1,
      title: "Admin",
      admin: true,
      items: Array.from({ length: 12 }, (_, i) => ({
        type: "movie" as const,
        id: `m${i}`,
        title: `M${i}`,
      })),
    },
  ]);
  const { sink, pushed } = recordingSink();
  const report = await cycle(cfg, store, [sink]);
  assert.equal(pushed.length, 12);
  assert.equal(report.users[0]!.deferred.length, 0);
  store.close();
});

test("cycle: the deferral is logged once per type, not per item", async () => {
  const store = freshStore();
  const cfg = makeConfig(
    { default: { movies: { limit: 1, period: "week" } } },
    { seedOnFirstRun: false },
  );
  fakePlex([
    {
      id: 1,
      title: "Admin",
      admin: true,
      items: ["m1", "m2", "m3", "m4"].map((id) => ({ type: "movie", id, title: id })),
    },
  ]);
  const lines: string[] = [];
  const orig = console.log;
  console.log = (...a: unknown[]) => void lines.push(a.join(" "));
  try {
    await cycle(cfg, store, [recordingSink().sink]);
  } finally {
    console.log = orig;
  }
  const quotaLines = lines.filter((l) => l.includes("quota reached"));
  assert.equal(quotaLines.length, 1);
  assert.match(quotaLines[0]!, /3 item\(s\) waiting/);
  assert.match(quotaLines[0]!, /1\/1 per week/);
  store.close();
});
