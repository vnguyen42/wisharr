import type { Config, QuotaPeriod, QuotaRule } from "./config.js";
import type { WatchlistItem } from "./plex/watchlist.js";
import type { Store } from "./store.js";

export const PERIOD_DAYS: Record<QuotaPeriod, number> = { day: 1, week: 7, month: 30 };
const DAY_MS = 86_400_000;

export interface QuotaStatus {
  rule: QuotaRule;
  /** Items pushed inside the current window. */
  used: number;
  /** When the next slot frees up (ISO); null while the user is under the limit. */
  resetsAt: string | null;
}

/** The limit that applies to one user and media type, or null when unlimited. */
export function quotaRuleFor(
  config: Config,
  user: string,
  type: WatchlistItem["type"],
): QuotaRule | null {
  const key = type === "movie" ? "movies" : "shows";
  const override = config.quotas.users[user];
  if (override?.exempt) return null;
  return override?.[key] ?? config.quotas.default[key] ?? null;
}

const toSqlite = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
const fromSqlite = (s: string) => Date.parse(`${s.replace(" ", "T")}Z`);

/** Current usage of a user's quota for one media type; null when unlimited. */
export function quotaStatus(
  store: Store,
  config: Config,
  user: string,
  type: WatchlistItem["type"],
  now = Date.now(),
): QuotaStatus | null {
  const rule = quotaRuleFor(config, user, type);
  if (!rule) return null;

  const windowMs = PERIOD_DAYS[rule.period] * DAY_MS;
  const pushed = store.pushedSince(user, type, toSqlite(now - windowMs));
  const used = pushed.length;
  // Rolling window: once the (used - limit + 1) oldest items age out the count
  // drops below the limit, so that one's timestamp decides when a slot opens.
  const resetsAt =
    used >= rule.limit
      ? new Date(fromSqlite(pushed[used - rule.limit]!.at) + windowMs).toISOString()
      : null;
  return { rule, used, resetsAt };
}

export type QuotaDecision = { allowed: true } | { allowed: false; status: QuotaStatus };

/**
 * May this item be pushed now? An item Wisharr already pushed to one sink is
 * always allowed through, so a half-finished push (one sink down) can be
 * completed without the item blocking itself.
 */
export function checkQuota(
  store: Store,
  config: Config,
  user: string,
  item: WatchlistItem,
  now = Date.now(),
): QuotaDecision {
  const status = quotaStatus(store, config, user, item.type, now);
  if (!status || status.used < status.rule.limit) return { allowed: true };
  if (store.hasPushed(user, item.guid)) return { allowed: true };
  return { allowed: false, status };
}
