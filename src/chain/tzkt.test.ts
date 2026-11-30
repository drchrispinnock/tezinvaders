import { afterEach, describe, expect, it, vi } from "vitest";
import { config } from "./config";
import { aliasOf, clearAliasCache, mergeLeader, operationStatus, readChampions, resolveAliases } from "./tzkt";

const A = "tz1N29q5T3jJ2i1JEWHax7q1NRkDMADj6fof", B = "tz1gUCWWwmwEpc7eVd4NHy3UhL28K4j9L6jy", C = "tz1hr6Dvx4i686RFishFTWPeby949bjrV9KF";
const reply = (body: unknown, ok = true) => ({ ok, json: async () => body }) as unknown as Response;

describe("resolveAliases", () => {
  afterEach(clearAliasCache);

  it("names the addresses TzKT knows and remembers the rest as unnamed", async () => {
    const fetchFn = vi.fn(async (_url: string | URL | Request) => reply([{ address: A, alias: "Ms BLS" }, { address: B, alias: null }, { address: "tz1nope", alias: "<b>x</b>" }]));
    expect(await resolveAliases([A, B, C, A], fetchFn)).toBe(true);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(String(fetchFn.mock.calls[0]?.[0])).toContain(`address.in=${encodeURIComponent(`${A},${B},${C}`)}`);
    expect(aliasOf(A)).toBe("Ms BLS");
    expect(aliasOf(B)).toBeUndefined();
    expect(aliasOf(C)).toBeUndefined();
    expect(aliasOf("tz1nope")).toBeUndefined(); // malformed addresses from the indexer are ignored
    // Everything is cached now: no second request.
    expect(await resolveAliases([A, C], fetchFn)).toBe(false);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("leaves addresses unresolved when TzKT fails, so they are retried later", async () => {
    const failing = vi.fn(async (_url: string | URL | Request) => { throw new Error("offline"); });
    expect(await resolveAliases([A], failing)).toBe(false);
    expect(aliasOf(A)).toBeUndefined();
    const working = vi.fn(async (_url: string | URL | Request) => reply([{ address: A, alias: "boot1" }]));
    expect(await resolveAliases([A], working)).toBe(true);
    expect(aliasOf(A)).toBe("boot1");
  });
});

describe("mergeLeader", () => {
  it("replaces a stale indexer row with the chain's leader instead of duplicating it", () => {
    const rows = [{ address: A, score: 500 }, { address: B, score: 0 }];
    expect(mergeLeader(rows, { address: B, score: 280 })).toEqual([{ address: B, score: 280 }]);
    expect(mergeLeader(rows, { address: C, score: 900 })).toEqual([{ address: C, score: 900 }, ...rows]);
    expect(mergeLeader(rows, { address: A, score: 500 })).toEqual(rows);
  });

  it("drops indexer rows above the chain's leader, so the board's #1 is the payee", () => {
    const rows = [{ address: A, score: 9999 }, { address: B, score: 300 }, { address: C, score: 0 }];
    expect(mergeLeader(rows, { address: B, score: 300 })).toEqual([{ address: B, score: 300 }, { address: C, score: 0 }]);
    expect(mergeLeader(rows, null)).toEqual([{ address: C, score: 0 }]);
  });
});

describe("readChampions", () => {
  it("keeps well-formed rows only, newest round first", async () => {
    const fetchFn = vi.fn(async (_url: string | URL | Request) => reply([
      { key: "3", value: { player: A, score: "1200" } },
      { key: "4", value: { player: "\"><img src=x onerror=alert(1)>", score: "1" } },
      { key: "1", value: { player: B, score: "9" } },
      { key: "x", value: { player: C, score: "9" } },
    ]));
    vi.spyOn(config, "tzktApi", "get").mockReturnValue("https://api.example");
    vi.spyOn(config, "contractAddress", "get").mockReturnValue("KT1LZS5ZoLrFywLtw1ejrXbUrCAJzbPqQTo9");
    expect(await readChampions(10, fetchFn)).toEqual([{ round: 3, player: A, score: 1200 }, { round: 1, player: B, score: 9 }]);
    expect(String(fetchFn.mock.calls[0]?.[0])).toContain("/bigmaps/champions/keys?active=true&sort.desc=id");
  });
});

describe("operationStatus", () => {
  afterEach(() => vi.restoreAllMocks());
  const H = "ooPfXe1uzfFdL3xaw9HqFeLbzfZ1oj59iN5KN7LVo7t5PDioCx1";
  const answer = (body: unknown, status = 200) => (async () => ({ ok: status < 300, status, json: async () => body })) as unknown as typeof fetch;
  it("reads TzKT's verdict on an operation, and refuses to guess", async () => {
    vi.spyOn(config, "tzktApi", "get").mockReturnValue("https://api.example");
    expect(await operationStatus(H, answer([{ status: "applied" }, { status: "applied" }]))).toBe("applied");
    expect(await operationStatus(H, answer([{ status: "applied" }, { status: "backtracked" }]))).toBe("failed");
    expect(await operationStatus(H, answer([]))).toBe("unknown");
    expect(await operationStatus(H, answer(null, 500))).toBe("unknown");
    expect(await operationStatus("o&x", answer([{ status: "applied" }]))).toBe("unknown");
  });
});
