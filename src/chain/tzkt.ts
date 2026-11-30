// TzKT account aliases ("Ms BLS", "Kraken Legacy Baker", …) for the leaderboards, looked up
// in batches from the active network's TzKT API and cached for the page's lifetime. A lookup
// failure just leaves the addresses unnamed; the panel falls back to the short address.

import { TZ_ADDRESS, config, hasContract } from "./config";
import type { Champion } from "./contract";

interface TzktAccount { address: string; alias: string | null }

/** No indexer request may hold up the page: each gives up after this long. */
export const TZKT_TIMEOUT_MS = 8_000;
const get = (fetchFn: typeof fetch, url: string): Promise<Response> => fetchFn(url, { signal: AbortSignal.timeout(TZKT_TIMEOUT_MS) });

/** address → alias, for every address asked about so far (null when TzKT has no alias). */
const cache = new Map<string, string | null>();

export const aliasOf = (address: string): string | undefined => cache.get(address) ?? undefined;

/** Fetch aliases for any of `addresses` not already cached; resolves to true when something new was learned. */
export async function resolveAliases(addresses: Iterable<string>, fetchFn: typeof fetch = fetch): Promise<boolean> {
  const wanted = [...new Set(addresses)].filter((a) => TZ_ADDRESS.test(a) && !cache.has(a));
  if (wanted.length === 0 || !config.tzktApi) return false;
  let learned = false;
  for (let i = 0; i < wanted.length; i += 100) {
    const chunk = wanted.slice(i, i + 100);
    try {
      const res = await get(fetchFn, `${config.tzktApi}/v1/accounts?address.in=${encodeURIComponent(chunk.join(","))}&select=address,alias&limit=${chunk.length}`);
      if (!res.ok) continue;
      const accounts = (await res.json()) as TzktAccount[];
      for (const a of accounts) {
        if (typeof a.address !== "string" || !TZ_ADDRESS.test(a.address)) continue;
        cache.set(a.address, typeof a.alias === "string" ? a.alias : null);
        if (a.alias) learned = true;
      }
      // Addresses TzKT has never seen are missing from the answer; remember that too.
      for (const a of chunk) if (!cache.has(a)) cache.set(a, null);
    } catch { /* offline or TzKT down: try again next poll */ }
  }
  return learned;
}

export interface ScoreRow { address: string; score: number }

/**
 * This round's scores, highest first, from the indexer: the contract keeps them in a big map,
 * which TzKT lists but cannot sort by value, so every key is fetched (up to 10,000) and sorted here.
 */
export async function readLeaderboard(limit = 10, fetchFn: typeof fetch = fetch): Promise<ScoreRow[]> {
  return readScoreMap("scores", limit, fetchFn);
}

/** Every player's all-time best (the `best` big map), highest first. */
export async function readAllTime(limit = 10, fetchFn: typeof fetch = fetch): Promise<ScoreRow[]> {
  return readScoreMap("best", limit, fetchFn);
}

async function readScoreMap(name: "scores" | "best", limit: number, fetchFn: typeof fetch): Promise<ScoreRow[]> {
  if (!config.tzktApi || !hasContract()) return [];
  const res = await get(fetchFn, `${config.tzktApi}/v1/contracts/${config.contractAddress}/bigmaps/${name}/keys?active=true&limit=10000&select=key,value`);
  if (!res.ok) throw new Error(`TzKT ${res.status}`);
  // Indexer JSON is untrusted: only well-formed addresses and numeric scores reach the page.
  const rows = (await res.json()) as { key: unknown; value: unknown }[];
  return rows
    .filter((r): r is { key: string; value: string } => typeof r.key === "string" && TZ_ADDRESS.test(r.key) && typeof r.value === "string" && /^\d+$/.test(r.value))
    .map((r) => ({ address: r.key, score: Number(r.value) }))
    .sort((a, b) => b.score - a.score || a.address.localeCompare(b.address)).slice(0, limit);
}

/** The hall of fame (the `champions` big map, round -> winner), most recent rounds first. Keys are added in round order. */
export async function readChampions(limit = 10, fetchFn: typeof fetch = fetch): Promise<Champion[]> {
  if (!config.tzktApi || !hasContract()) return [];
  const res = await get(fetchFn, `${config.tzktApi}/v1/contracts/${config.contractAddress}/bigmaps/champions/keys?active=true&sort.desc=id&limit=${limit}&select=key,value`);
  if (!res.ok) throw new Error(`TzKT ${res.status}`);
  const rows = (await res.json()) as { key: unknown; value: unknown }[];
  const champions: Champion[] = [];
  for (const r of rows) {
    const v = r.value as { player?: unknown; score?: unknown } | null;
    if (typeof r.key !== "string" || !/^\d+$/.test(r.key) || !v || typeof v.player !== "string" || !TZ_ADDRESS.test(v.player) || typeof v.score !== "string" || !/^\d+$/.test(v.score)) continue;
    champions.push({ round: Number(r.key), player: v.player, score: Number(v.score) });
  }
  return champions.sort((a, b) => b.round - a.round);
}

/** Token ids of this contract that `address` holds (badges and Advent doors), from the indexer. */
export async function readTokenIds(address: string, fetchFn: typeof fetch = fetch): Promise<Set<number>> {
  if (!config.tzktApi || !hasContract() || !TZ_ADDRESS.test(address)) return new Set();
  const res = await get(fetchFn, `${config.tzktApi}/v1/tokens/balances?account=${address}&token.contract=${config.contractAddress}&balance.gt=0&select=token.tokenId&limit=1000`);
  if (!res.ok) throw new Error(`TzKT ${res.status}`);
  const ids = (await res.json()) as unknown[];
  return new Set(ids.map(Number).filter((n) => Number.isInteger(n) && n >= 0));
}

/**
 * The indexer's rows with the on-chain leader merged in: the indexer lags a few seconds after a
 * submission, so the leader's row is replaced (never duplicated) when the chain knows a higher score.
 * The leader holds the round's highest score by construction (none above 0 when there is no leader),
 * so an indexer row above it is stale or false and is dropped: the board's #1 is always the payee.
 */
export function mergeLeader(rows: readonly ScoreRow[], leader: ScoreRow | null, limit = 10): ScoreRow[] {
  const top = leader?.score ?? 0;
  const byAddress = new Map(rows.filter((r) => r.score <= top).map((r) => [r.address, { ...r }]));
  if (leader) {
    const row = byAddress.get(leader.address);
    if (!row || row.score < leader.score) byAddress.set(leader.address, { ...leader });
  }
  return [...byAddress.values()].sort((a, b) => b.score - a.score || a.address.localeCompare(b.address)).slice(0, limit);
}

/** For tests. */
export const clearAliasCache = (): void => cache.clear();

const OP_HASH = /^o[1-9A-HJ-NP-Za-km-z]{50}$/;

/**
 * What TzKT says about an operation the page's RPC reported as included: applied, failed (any part failed,
 * backtracked or skipped), or unknown (not indexed yet, or TzKT unreachable). A second opinion, since the
 * confirmation comes from the same node the page reads everything else from.
 */
export async function operationStatus(hash: string, fetchFn: typeof fetch = fetch): Promise<"applied" | "failed" | "unknown"> {
  if (!config.tzktApi || !OP_HASH.test(hash)) return "unknown";
  try {
    const res = await get(fetchFn, `${config.tzktApi}/v1/operations/${hash}`);
    if (!res.ok) return "unknown";
    const ops = (await res.json()) as { status?: unknown }[];
    const statuses = Array.isArray(ops) ? ops.map((o) => o?.status).filter((x): x is string => typeof x === "string") : [];
    if (statuses.length === 0) return "unknown";
    return statuses.every((x) => x === "applied") ? "applied" : "failed";
  } catch { return "unknown"; }
}
