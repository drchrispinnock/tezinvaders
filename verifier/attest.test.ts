import utils from "@tezos-x/octez.js-utils";
const { verifySignature } = utils;
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CHUNK_TICKS, Sim, decodeLog, encodeLog, roundTicks, type Input } from "../src/game/sim";
import { ATTESTATION_TTL_S, CHUNK_LATE_S, GAME_BUCKET_S, attest, chunkSeedsFor, issueChunk, attestationBytes, checkClaim, checkTiming, gameSeed, gameTag, issueGame, signClaim, verifierPublicKey, type AttestRequest } from "./attest";
import { MemoryLimiter, clientKey, handle, keyFor, keysFromEnv, keysFromJson } from "./http";

// A throwaway key made with verifier/keygen.ts.
const SK = "edsk3QoqBuvdamxouPhin7swCvkQNgq4jP5KZPbwWNnwdZpSpJiEbq";
const CHAIN = "NetXynUjJNZm7wi";
const KT = "KT1Ef9JmLVJNxbm8rezpAJ8cxX78V3yLFMSs";
const TZ = "tz1hr6Dvx4i686RFishFTWPeby949bjrV9KF";

/** A scripted game; with `chunk`, a staked one that asks for each chunk seed as the page does. */
function game(seed: number, chunk?: (k: number, prefix: number[]) => number, limit: number | null = null): { seed: number; log: string; score: number; ticks: number; timeUp: boolean } {
  const sim = new Sim();
  sim.startGame(seed, chunk !== undefined, limit);
  for (let t = 0; t < 60_000 && sim.phase !== "gameover"; t++) {
    const k = sim.awaitingChunk;
    if (k !== null) sim.chunkSeeds[k] = chunk!(k, sim.log.slice(0, (k - 1) * CHUNK_TICKS));
    const phase = Math.floor(t / 90) % 4;
    sim.step({ left: phase === 1, right: phase === 3, fire: t % 7 === 0, start: false } satisfies Input);
  }
  return { seed, log: encodeLog(sim.log), score: sim.score, ticks: sim.log.length, timeUp: sim.timeUp };
}

const T0 = 1_700_000_000_000;
/** The round's deadline in most tests: a day after T0. */
const ENDS = T0 / 1000 + 86_400;
/** issueGame as the server calls it, with the round read from the chain given directly. */
const issue = (req: { chainId: string; contract: string; player: string; round: number }, at: number, ends = ENDS) => issueGame(SK, req, at, undefined, { round: req.round, ends });
/** The verifier issues a seed at T0, the game is played with it, and the request comes in real time after. */
async function played(round = 3, player = TZ, chainId = CHAIN, ends = ENDS) {
  const ticket = await issue({ chainId, contract: KT, player, round }, T0, ends);
  // Each chunk is asked for in real time: as the game reaches the start of the chunk before.
  const g = game(ticket.seed, (k, prefix) => issueChunk(SK, { chainId, contract: KT, player, round, started: ticket.started, ends: ticket.ends, tag: ticket.tag, chunk: k, log: encodeLog(prefix) }, T0 + Math.ceil(prefix.length / 60) * 1000).seed, roundTicks(ticket.started, ticket.ends));
  const req: AttestRequest = { chainId, contract: KT, player, score: g.score, round, started: ticket.started, ends: ticket.ends, tag: ticket.tag, log: g.log };
  return { g, ticket, req, at: T0 + Math.ceil(g.ticks / 60) * 1000 + 5_000 };
}

describe("attestation", () => {
  it("packs the claim exactly as octez-client does", () => {
    // octez-client hash data 'Pair (Pair "NetXynUjJNZm7wi" "KT1Ef9…") (Pair (Pair "tz1hr6…" 1234) 1700000000)'
    //   of type 'pair (pair chain_id address) (pair (pair address nat) timestamp)'
    //   of type 'pair (pair chain_id address) (pair (pair address nat) (pair timestamp (pair nat nat)))', round 7 seed 4242
    // (a timestamp given as an int packs as the same int, so `started` 4242 gives the bytes a nat seed did)
    expect(attestationBytes({ chainId: CHAIN, contract: KT, player: TZ, score: 1234, expires: 1700000000, round: 7, started: 4242 })).toBe(
      "05070707070a00000004f3d485540a000000160142a4913cfbba67a4c6241096e53dd490bb58f8d800070707070a000000160000f39ab4de0f08de1fb69d51626677fefc6cd45c6400921307070080c49fd50c07070007009242");
  });

  it("signs with the verifier key so the public half verifies it", async () => {
    const claim = { chainId: CHAIN, contract: KT, player: TZ, score: 1234, expires: 1700000000, round: 1, started: 1 };
    const sig = await signClaim(SK, claim);
    expect(sig.startsWith("edsig")).toBe(true);
    expect(verifySignature(attestationBytes(claim), await verifierPublicKey(SK), sig)).toBe(true);
    expect(verifySignature(attestationBytes({ ...claim, score: 1235 }), await verifierPublicKey(SK), sig)).toBe(false);
  });

  it("attests a real game and refuses a doctored one", async () => {
    const { g, req, at } = await played();
    const a = await attest(SK, req, at);
    expect(a.expires).toBe(Math.floor(at / 1000) + ATTESTATION_TTL_S);
    const claim = { chainId: CHAIN, contract: KT, player: TZ, score: g.score, expires: a.expires, round: 3, started: req.started };
    expect(verifySignature(attestationBytes(claim), a.verifier, a.proof)).toBe(true);
    expect(verifySignature(attestationBytes({ ...claim, round: 4 }), a.verifier, a.proof)).toBe(false);
    const chunks = chunkSeedsFor(SK, req, decodeLog(req.log));
    expect(g.ticks).toBeGreaterThan(CHUNK_TICKS);   // the scripted game crosses at least one chunk
    expect(checkClaim(req, g.seed, undefined, chunks)).toBeNull();
    expect(checkClaim(req, g.seed)).not.toBeNull();   // the same inputs without the chunk seeds play out differently
    expect(checkClaim({ ...req, round: 0 }, g.seed)).toBe("bad round");
    expect(checkClaim({ ...req, player: "KT1Ef9JmLVJNxbm8rezpAJ8cxX78V3yLFMSs" }, g.seed)).toBe("bad player address");
    expect(checkClaim({ ...req, score: g.score + 10 }, g.seed, undefined, chunks)).toMatch(/replay scored/);
    expect(checkClaim(req, g.seed + 1)).not.toBeNull();
    expect(checkClaim({ ...req, log: g.log.replace(/,[^,]*$/, "") }, g.seed, undefined, chunks)).toMatch(/did not end|replay scored/);
    await expect(attest(SK, { ...req, score: 1 }, at)).rejects.toThrow(/replay scored/);
  });
});

describe("game seeds", () => {
  const who = { chainId: CHAIN, contract: KT, player: TZ, round: 3 };
  it("are the verifier's: the same within a bucket, new in the next, and different per player, round and key", async () => {
    const a = await issue(who, T0), b = await issue(who, T0 + 1000);
    const bucketStart = Math.floor(T0 / 1000 / GAME_BUCKET_S) * GAME_BUCKET_S;
    expect(b.seed).toBe(a.seed);
    expect((await issue(who, (bucketStart + GAME_BUCKET_S) * 1000)).seed).not.toBe(a.seed);
    expect((await issue({ ...who, round: 4 }, T0)).seed).not.toBe(a.seed);
    expect((await issue({ ...who, player: "tz1N29q5T3jJ2i1JEWHax7q1NRkDMADj6fof" }, T0)).seed).not.toBe(a.seed);
    expect(gameSeed("edsk4ArLQgBTLWG5FJmnGnT689VKoqhXwmDPBuGx3z4cvwU9MmrPZZ", { ...who, started: a.started })).not.toBe(a.seed);
    expect(a.tag).toBe(gameTag(SK, { ...who, started: a.started, ends: ENDS }));
  });

  it("refuse a forged start time, a game submitted faster than it plays, and a stale seed", async () => {
    const { req, at, g } = await played();
    // Claiming the game started earlier (to submit sooner) breaks the tag.
    await expect(attest(SK, { ...req, started: req.started - 600 }, at)).rejects.toThrow("bad game ticket");
    await expect(attest(SK, { ...req, tag: "00".repeat(16) }, at)).rejects.toThrow("bad game ticket");
    // A recording prepared in advance: submitted right after the seed was issued.
    await expect(attest(SK, req, T0 + 2000)).rejects.toThrow("sooner than it can be played");
    await expect(attest(SK, req, T0 + 10 * 3600 * 1000)).rejects.toThrow("too old");
    expect(checkTiming(100, 60 * 60, 100 + 40)).toMatch(/sooner/);   // a 60 s game, 15 s slack
    expect(checkTiming(100, 60 * 60, 100 + 50)).toBeNull();
    expect(checkTiming(100, 60, 99)).toMatch(/future/);
    expect(g.ticks).toBeGreaterThan(600);
  });
});

describe("the round's deadline", () => {
  const who = { chainId: CHAIN, contract: KT, player: TZ, round: 3 };
  it("ends a game at the deadline, and the verifier replays it to the same end", async () => {
    // The seed is issued 40 s before the deadline: the scripted game would last longer, so time runs out.
    const ends = T0 / 1000 + 40;
    const { g, req, at } = await played(3, TZ, CHAIN, ends);
    expect(g.timeUp).toBe(true);
    expect(g.ticks).toBe(40 * 60);
    expect((await attest(SK, req, at)).score).toBe(g.score);
    // Claiming a later deadline (to play on) breaks the tag.
    await expect(attest(SK, { ...req, ends: ends + 600 }, at)).rejects.toThrow("bad game ticket");
  });

  it("refuses seeds once the round is over, or for a round the contract is not in", async () => {
    await expect(issue(who, T0, T0 / 1000)).rejects.toThrow("the round is over");
    await expect(issue(who, T0, T0 / 1000 - 1)).rejects.toThrow("the round is over");
    await expect(issueGame(SK, who, T0, undefined, { round: 4, ends: ENDS })).rejects.toThrow("another round");
    await expect(issueGame(SK, who, T0)).rejects.toThrow("round check unavailable");
  });

  it("refuses chunk seeds shortly after the deadline, so a game paused across it cannot go on", async () => {
    const ends = T0 / 1000 + 600;
    const t = await issue(who, T0, ends);
    const ask = (at: number) => issueChunk(SK, { ...who, started: t.started, ends: t.ends, tag: t.tag, chunk: 2, log: "0*900" }, at);
    expect(ask((ends + CHUNK_LATE_S) * 1000).chunk).toBe(2);
    expect(() => ask((ends + CHUNK_LATE_S + 1) * 1000)).toThrow("the round is over");
  });

  it("reads the round from the node, then TzKT, and fails closed", async () => {
    const nets = [{ chainId: CHAIN, contractAddress: KT, tzktApi: "https://tzkt.test", rpcUrl: "https://rpc.test" }];
    // The live storage shape: admin pending_admin round paused round_ends …
    const storage = { prim: "Pair", args: [{ string: TZ }, { prim: "None" }, { int: "3" }, { prim: "False" }, { string: new Date(ENDS * 1000).toISOString() }, { int: "86400" }] };
    const via = (rpc: boolean, tzkt: boolean) => (async (url: string) => {
      if (url.startsWith("https://rpc.test")) return rpc && url.endsWith("/storage") ? { status: 200, ok: true, json: async () => storage } : { status: 502, ok: false, json: async () => null };
      if (url.endsWith("/storage")) return tzkt ? { status: 200, ok: true, json: async () => ({ round: "3", round_ends: new Date(ENDS * 1000).toISOString() }) } : { status: 503, ok: false, json: async () => null };
      return { status: 200, ok: true, json: async () => ({ key: TZ, value: "0", active: true }) };   // the ticket check
    }) as unknown as typeof fetch;
    expect((await issueGame(SK, who, T0, { networks: nets, fetchFn: via(true, false) })).ends).toBe(ENDS);
    expect((await issueGame(SK, who, T0, { networks: nets, fetchFn: via(false, true) })).ends).toBe(ENDS);
    await expect(issueGame(SK, who, T0, { networks: nets, fetchFn: via(false, false) })).rejects.toThrow("round check unavailable");
    await expect(issueGame(SK, { ...who, round: 2 }, T0, { networks: nets, fetchFn: via(true, false) })).rejects.toThrow("another round");
  });
});

describe("chunk seeds", () => {
  const who = { chainId: CHAIN, contract: KT, player: TZ, round: 3 };
  it("are issued only once the game has been played that far, and depend on how it was played", async () => {
    const t = await issue(who, T0);
    const ask = (chunk: number, log: string, at: number) => issueChunk(SK, { ...who, started: t.started, ends: t.ends, tag: t.tag, chunk, log }, at);
    const c1 = ask(1, "", T0).seed;                                   // chunk 1 binds nothing: available at once
    expect(() => ask(2, "0*900", T0)).toThrow("sooner than the game can be played");
    expect(ask(2, "0*900", T0 + 15_000).seed).not.toBe(c1);
    expect(ask(2, "0*900", T0 + 15_000).seed).not.toBe(ask(2, "4*900", T0 + 15_000).seed);   // other inputs, another future
    expect(() => ask(2, "0*899", T0 + 15_000)).toThrow("does not reach the chunk");
    expect(() => ask(2, "0*901", T0 + 15_000)).toThrow();
    expect(() => issueChunk(SK, { ...who, started: t.started - 60, ends: t.ends, tag: t.tag, chunk: 1, log: "" }, T0)).toThrow("bad game ticket");
    expect(() => ask(3, "0*1800", T0 + 20 * 3600_000)).toThrow("too old");
  });

  it("are the ones the verifier recomputes from the log at attestation", async () => {
    const { req, g } = await played();
    const seeds = chunkSeedsFor(SK, req, decodeLog(req.log));
    expect(seeds.length - 1).toBe(Math.ceil(g.ticks / CHUNK_TICKS) - 1);
  });
});

describe("post-quantum verifier key", () => {
  it("signs and verifies with an ML-DSA-44 key, as the Quantumnet contract requires", async () => {
    const pq = JSON.parse(readFileSync(new URL("./fixtures/mldsa-test-key.json", import.meta.url), "utf8")) as { secretKey: string; publicKey: string };
    const claim = { chainId: "NetXhb8apwTcVhJ", contract: KT, player: TZ, score: 777, expires: 1700000000, round: 2, started: 9 };
    const sig = await signClaim(pq.secretKey, claim);
    expect(sig.startsWith("mdsig")).toBe(true);
    expect(await verifierPublicKey(pq.secretKey)).toBe(pq.publicKey);
    expect(verifySignature(attestationBytes(claim), pq.publicKey, sig)).toBe(true);
    expect(verifySignature(attestationBytes({ ...claim, score: 778 }), pq.publicKey, sig)).toBe(false);
  });

  it("picks the chain's own key when one is configured", () => {
    const keys = keysFromEnv({ VERIFIER_SECRET_KEY: SK, VERIFIER_SECRET_KEY_NetXhb8apwTcVhJ: SK, VERIFIER_SECRET_KEY_bogus: SK });
    expect(Object.keys(keys.byChain)).toEqual(["NetXhb8apwTcVhJ"]);
    expect(keyFor(keys, "NetXhb8apwTcVhJ")).toBe(SK);
    expect(keyFor(keys, "NetXsqzbfFenSTS")).toBe(SK);
    expect(() => keysFromEnv({})).toThrow(/VERIFIER_SECRET_KEY/);
  });
});

describe("keysFromJson", () => {
  it("reads the Secrets Manager document and ignores malformed entries", () => {
    const keys = keysFromJson(JSON.stringify({ default: SK, byChain: { NetXhb8apwTcVhJ: SK, nope: SK, NetXsqzbfFenSTS: "garbage" } }));
    expect(keys.default).toBe(SK);
    expect(Object.keys(keys.byChain)).toEqual(["NetXhb8apwTcVhJ"]);
    expect(() => keysFromJson("{}")).toThrow(/default edsk/);
  });
});

describe("post-quantum players", () => {
  it("accepts a tz5 player and packs it as octez-client does", async () => {
    const tz5 = "tz5jcuNPWgD8b7sLNnYJnSQCy3uE5bbdGhWc";
    const { req, at } = await played(1, tz5, "NetXhb8apwTcVhJ");
    expect((await attest(SK, req, at)).score).toBe(req.score);
    expect(attestationBytes({ chainId: "NetXhb8apwTcVhJ", contract: "KT1SoXm3n9eds9eQXRFkTUTY8cq3UvkriYmo", player: tz5, score: 60, expires: 1700000000, round: 1, started: 0 }).length).toBeGreaterThan(100);
  });
});

describe("one game per recording", () => {
  it("refuses a recording that restarts after game over, however many times it is asked", async () => {
    // A losing game, then a start press and a second game: before the fix the second game ran under a
    // random seed, so repeated requests eventually matched a lucky score.
    const { req, g } = await played(1);
    const log = `${g.log},0*20000,8*1,${g.log}`;
    const chunks = (l: string) => chunkSeedsFor(SK, req, decodeLog(l, 1e7));
    for (let i = 0; i < 5; i++) expect(checkClaim({ ...req, log }, g.seed, undefined, chunks(log))).toBe("input after the game ended");
    expect(checkClaim({ ...req, log: `${g.log},0*3` }, g.seed, undefined, chunks(`${g.log},0*3`))).toBe("input after the game ended");
    expect(checkClaim(req, g.seed, undefined, chunks(g.log))).toBeNull();
  });
});

describe("request limits", () => {
  it("counts per client and minute, and IPv6 clients by their /64", async () => {
    const limiter = new MemoryLimiter();
    for (let i = 0; i < 3; i++) expect(await limiter.take("a", 3)).toBe(true);
    expect(await limiter.take("a", 3)).toBe(false);
    expect(await limiter.take("b", 3)).toBe(true);
    expect(clientKey("203.0.113.9")).toBe("ip:203.0.113.9");
    expect(clientKey("2001:db8:0:1:aaaa::1")).toBe(clientKey("2001:0db8:0000:0001:ffff:1:2:3"));
    expect(clientKey("2001:db8::1")).toBe("ip6:2001:db8:0:0");
  });

  it("answers 429 before parsing once a client is over the limit", async () => {
    const limiter = { take: async () => false };
    const r = await handle("POST", "/attest", "{}", { default: SK, byChain: {} }, { ip: "203.0.113.9", limiter });
    expect(r.status).toBe(429);
  });
});

describe("eligibility before replay", () => {
  const nets = [{ chainId: CHAIN, contractAddress: KT, tzktApi: "https://tzkt.test" }];
  const fake = (status: number, body: unknown = null) => (async () => ({ status, ok: status < 300, json: async () => body })) as unknown as typeof fetch;
  it("refuses unknown contracts and ticketless players without replaying, and lets ticket holders through", async () => {
    const { req, at } = await played(1);
    const other = { ...req, contract: "KT1SoXm3n9eds9eQXRFkTUTY8cq3UvkriYmo" };
    await expect(attest(SK, { ...other, tag: gameTag(SK, other) }, at, { networks: nets, fetchFn: fake(200, { key: TZ, value: "0", active: true }) })).rejects.toThrow("unknown chain or contract");
    await expect(attest(SK, req, at, { networks: nets, fetchFn: fake(204) })).rejects.toThrow("no ticket");
    await expect(attest(SK, req, at, { networks: nets, fetchFn: fake(200, { key: TZ, value: "0", active: false }) })).rejects.toThrow("no ticket");
    expect((await attest(SK, req, at, { networks: nets, fetchFn: fake(200, { key: TZ, value: "0", active: true }) })).proof.startsWith("edsig")).toBe(true);
    // a bare boolean (what `?select=active` would give, but TzKT ignores it here) is not a "yes"
    await expect(attest(SK, req, at, { networks: nets, fetchFn: fake(200, true) })).rejects.toThrow("ticket check unavailable");
    // nobody answering fails closed: an outage must not open the replay to everyone
    await expect(attest(SK, req, at, { networks: nets, fetchFn: fake(503) })).rejects.toThrow("ticket check unavailable");
  });

  it("checks a TzKT 'no ticket' against the node's scores big map", async () => {
    const { req, at } = await played(1);
    const withRpc = [{ ...nets[0]!, rpcUrl: "https://rpc.test" }];
    // Storage as a flat comb: admin fee round pool ends length advent verifier leader scores(id 42) …
    const storage = { prim: "Pair", args: [{ string: "tz1" }, { int: "1" }, { int: "1" }, { int: "0" }, { int: "0" }, { int: "1" }, { prim: "Pair", args: [{ int: "0" }, { int: "100" }] }, { string: "edpk" }, { prim: "None" }, { int: "42" }, { int: "43" }] };
    const urls: string[] = [];
    const node = (ticket: boolean) => (async (url: string) => {
      urls.push(url);
      if (url.startsWith("https://tzkt.test")) return { status: 204, ok: true, json: async () => null };
      if (url.endsWith("/storage")) return { status: 200, ok: true, json: async () => storage };
      return ticket ? { status: 200, ok: true, json: async () => ({ int: "0" }) } : { status: 404, ok: false, json: async () => null };
    }) as unknown as typeof fetch;
    expect((await attest(SK, req, at, { networks: withRpc, fetchFn: node(true) })).score).toBe(req.score);
    expect(urls.some((u) => /\/big_maps\/42\/expr[1-9A-HJ-NP-Za-km-z]{50}$/.test(u))).toBe(true);
    await expect(attest(SK, req, at, { networks: withRpc, fetchFn: node(false) })).rejects.toThrow("no ticket");
  });

  it("asks the fallback nodes when the network's RPC says no or does not answer", async () => {
    const { req, at } = await played(1);
    const storage = { prim: "Pair", args: [{ string: "tz1" }, { int: "1" }, { int: "1" }, { int: "0" }, { int: "0" }, { int: "1" }, { prim: "Pair", args: [{ int: "0" }, { int: "100" }] }, { string: "edpk" }, { prim: "None" }, { int: "42" }, { int: "43" }] };
    const withFallback = [{ ...nets[0]!, rpcUrl: "https://rpc.test", rpcFallbacks: ["https://other.test"] }];
    // TzKT and the primary node say "no ticket" (or fail); the independent node knows better.
    const net = (primary: "no" | "down") => (async (url: string) => {
      if (url.startsWith("https://tzkt.test")) return { status: primary === "down" ? 503 : 204, ok: primary !== "down", json: async () => null };
      if (url.startsWith("https://rpc.test")) return primary === "down" ? { status: 502, ok: false, json: async () => null } : url.endsWith("/storage") ? { status: 200, ok: true, json: async () => storage } : { status: 404, ok: false, json: async () => null };
      return url.endsWith("/storage") ? { status: 200, ok: true, json: async () => storage } : { status: 200, ok: true, json: async () => ({ int: "0" }) };
    }) as unknown as typeof fetch;
    expect((await attest(SK, req, at, { networks: withFallback, fetchFn: net("no") })).score).toBe(req.score);
    expect((await attest(SK, req, at, { networks: withFallback, fetchFn: net("down") })).score).toBe(req.score);
  });
});
