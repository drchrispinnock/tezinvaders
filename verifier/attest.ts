// The score verifier. It issues each game's seed (issueGame: unpredictable, derived from its secret key,
// at most one new seed per player, round and GAME_BUCKET_S), then replays the recorded game (src/game/sim.ts
// is deterministic given its seed and per-tick inputs), checks the claimed score and the time the game
// took, and signs an attestation the contract checks in submit_score and claim_advent:
//
//   PACK (pair (pair chain_id self_address) (pair (pair player score) (pair expires (pair round started))))
//
// expires is a short deadline (ATTESTATION_TTL_S from now); round pins the attestation to the round the
// game's seed was issued for (the contract packs its own, so a stale one fails); started is when the seed
// was issued, which the contract compares with the round's deadline and uses as the Advent door's day.
// Because nobody knows a seed before it is issued, and a game cannot be attested sooner after its seed
// than it takes to play, recordings cannot be prepared in advance. The contract's verifier key is the
// public half of VERIFIER_SECRET_KEY (verifier/keygen.ts makes a pair; the admin sets it with set_verifier).

// The octez.js packages are CommonJS to Node, so they are default-imported and destructured.
import type { MichelsonData, MichelsonType } from "@tezos-x/octez.js-michel-codec";
import signer from "@tezos-x/octez.js-signer";
import utils from "@tezos-x/octez.js-utils";
const { InMemorySigner } = signer;
const { encodeExpr } = utils;
import { blake2b } from "@noble/hashes/blake2.js";
import { CHUNK_TICKS, decodeLog, replay, roundTicks } from "../src/game/sim.ts";
// michel-codec alone cannot pack tz4 (BLS) addresses; packData can.
import { packData } from "../src/chain/packer.ts";

export const ATTESTATION_TTL_S = 15 * 60;
/**
 * Longest game the verifier will replay: 2,160,000 ticks is 10 hours at 60 Hz, a few seconds of replay,
 * and its run-length log stays well inside MAX_BODY_BYTES for any human input rate.
 */
export const MAX_TICKS = 2_160_000;
/** Each eligibility lookup gives up after this long, so a hanging indexer or node cannot hold the verifier. */
export const LOOKUP_TIMEOUT_MS = 3_000;
/** Seeds are issued per bucket of this many seconds: asking again within it gives the same seed. */
export const GAME_BUCKET_S = 300;
/** A game may be attested this much sooner than its ticks at 60 Hz say (clock and frame-timing slack). */
export const TIMING_SLACK_S = 15;
/** And this much later: time between fetching the seed and starting, pauses, and the bucket itself. */
export const PAUSE_ALLOWANCE_S = 3600 + GAME_BUCKET_S;
/** A chunk seed may be asked for this much before the play time its prefix stands for has passed. */
export const CHUNK_SLACK_S = 2;
/**
 * And no later than this after the round's deadline: a game stops at the deadline (its time limit), so a
 * chunk asked for later belongs to a game paused across the deadline, which would be played after it.
 */
export const CHUNK_LATE_S = 30;

export interface Claim {
  chainId: string;
  contract: string;
  player: string;
  score: number;
  /** Unix seconds. */
  expires: number;
  /** The round the score is for (the contract packs its own round number). */
  round: number;
  /** When the game's seed was issued (unix seconds). */
  started: number;
}

export interface AttestRequest {
  chainId: string;
  contract: string;
  player: string;
  score: number;
  round: number;
  /** The `started`, `ends` and `tag` of the game's seed (issueGame). */
  started: number;
  ends: number;
  tag: string;
  /** encodeLog() text of the game's inputs. */
  log: string;
}

/**
 * A request for the seed of chunk `chunk` (>= 1) of a game: its ticket (`started`, `tag`) and the inputs
 * recorded so far, of which the first (chunk - 1) * CHUNK_TICKS are bound into the seed.
 */
export interface ChunkRequest { chainId: string; contract: string; player: string; round: number; started: number; ends: number; tag: string; chunk: number; log: string }

/** A request for a game seed: who will play, where, in which round. */
export interface GameRequest { chainId: string; contract: string; player: string; round: number }

/**
 * A game's seed, the exact time it was issued and the round's deadline then (unix seconds), with the
 * verifier's tag over both, so later requests can name them again but not move them. The game's time limit
 * is the deadline (roundTicks), so no game played after the round can count for it.
 */
export interface GameTicket { round: number; started: number; ends: number; seed: number; tag: string }

export interface Attestation {
  proof: string;
  expires: number;
  score: number;
  /** The verifier's public key, so a client can compare it with the contract's. */
  verifier: string;
}

export class ClaimError extends Error {}

/**
 * What the verifier knows about a chain: the one contract it attests for, and where to check tickets
 * (TzKT, the network's RPC, and any independent nodes in `rpcFallbacks`).
 */
export interface KnownNetwork { chainId: string; contractAddress: string; tzktApi: string; rpcUrl?: string; rpcFallbacks?: string[] }

type Answer = "yes" | "no" | "unknown";

/** TzKT's view: is the player a key of the current scores big map? */
async function tzktHasTicket(net: KnownNetwork, player: string, fetchFn: typeof fetch): Promise<Answer> {
  try {
    // The single-key endpoint ignores `select` and answers with the key object ({ key, value, active, … }).
    const res = await fetchFn(`${net.tzktApi}/v1/contracts/${net.contractAddress}/bigmaps/scores/keys/${player}`, { signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS) });
    if (res.status === 204 || res.status === 404) return "no";
    if (!res.ok) return "unknown";
    const body = (await res.json()) as { active?: unknown } | null;
    const active = body && typeof body === "object" ? body.active : undefined;
    return active === true ? "yes" : active === false ? "no" : "unknown";
  } catch { return "unknown"; }
}

/** The round a contract is in and when it ends (unix seconds), as one source reports it, or null. */
interface RoundState { round: number; ends: number }

const unixOf = (v: unknown): number | null => {
  if (typeof v === "string" && /^\d+$/.test(v)) return Number(v);
  const ms = typeof v === "string" ? Date.parse(v) : NaN;
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
};
const roundOf = (round: unknown, ends: unknown): RoundState | null => {
  const r = typeof round === "string" && /^\d+$/.test(round) ? Number(round) : NaN, e = unixOf(ends);
  return Number.isSafeInteger(r) && e !== null ? { round: r, ends: e } : null;
};

/** One node's view of the round: storage fields 2 (round) and 4 (round_ends) of the comb. */
async function rpcRound(rpcUrl: string, net: KnownNetwork, fetchFn: typeof fetch): Promise<RoundState | null> {
  try {
    const res = await fetchFn(`${rpcUrl}/chains/main/blocks/head/context/contracts/${net.contractAddress}/storage`, { signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS) });
    if (!res.ok) return null;
    const fields = flatComb((await res.json()) as Micheline) as (Micheline & { string?: string })[];
    return roundOf(fields[ROUND_FIELD]?.int, fields[ROUND_ENDS_FIELD]?.string ?? fields[ROUND_ENDS_FIELD]?.int);
  } catch { return null; }
}

/** TzKT's view of the round, by field name. */
async function tzktRound(net: KnownNetwork, fetchFn: typeof fetch): Promise<RoundState | null> {
  try {
    const res = await fetchFn(`${net.tzktApi}/v1/contracts/${net.contractAddress}/storage`, { signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS) });
    if (!res.ok) return null;
    const st = (await res.json()) as { round?: unknown; round_ends?: unknown } | null;
    return st && typeof st === "object" ? roundOf(st.round, st.round_ends) : null;
  } catch { return null; }
}

/**
 * The round a game seed is issued for and its deadline: the network's RPC first, then its fallback nodes,
 * then TzKT. Fails closed (null) when nobody answers.
 */
export async function roundState(net: KnownNetwork, fetchFn: typeof fetch): Promise<RoundState | null> {
  for (const url of [net.rpcUrl, ...(net.rpcFallbacks ?? [])].filter((u): u is string => !!u)) {
    const r = await rpcRound(url, net, fetchFn);
    if (r) return r;
  }
  return tzktRound(net, fetchFn);
}

/** A right comb as the node may give it, nested or flat. */
interface Micheline { prim?: string; args?: Micheline[]; int?: string }
const flatComb = (n: Micheline): Micheline[] => n.prim === "Pair" && n.args ? n.args.flatMap((a, i) => (i === n.args!.length - 1 ? flatComb(a) : [a])) : [n];
/** Positions in the storage comb (0-based; see the field list in contract/tezinvaders.tz). */
const ROUND_FIELD = 2, ROUND_ENDS_FIELD = 4, SCORES_FIELD = 9;

/** One node's view, read straight from the scores big map, for when TzKT says no or does not answer. */
async function rpcHasTicket(rpcUrl: string, net: KnownNetwork, player: string, fetchFn: typeof fetch): Promise<Answer> {
  try {
    const head = `${rpcUrl}/chains/main/blocks/head/context`;
    const res = await fetchFn(`${head}/contracts/${net.contractAddress}/storage`, { signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS) });
    if (!res.ok) return "unknown";
    const id = flatComb((await res.json()) as Micheline)[SCORES_FIELD]?.int;
    if (!id || !/^\d+$/.test(id)) return "unknown";
    const key = encodeExpr(packData({ string: player }, { prim: "address" }));
    const entry = await fetchFn(`${head}/big_maps/${id}/${key}`, { signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS) });
    return entry.ok ? "yes" : entry.status === 404 ? "no" : "unknown";
  } catch { return "unknown"; }
}

/**
 * Cheap eligibility checks before the (expensive) replay: the claim must name a configured contract
 * for its chain, and the player must hold a ticket there (a key in the scores big map). TzKT answers
 * first; a "no" or no answer is put to the network's RPC and then to each fallback node in turn, and
 * the first "yes" lets the player through, so one lying or hanging service cannot shut a player out.
 * Fails closed: when nobody answers, the claim is refused rather than replayed, so an outage cannot be
 * used to spend the verifier's compute. Returns the reason to refuse, or null.
 */
const networkFor = (req: GameRequest, networks: readonly KnownNetwork[]): KnownNetwork | undefined =>
  networks.find((n) => n.chainId === req.chainId && n.contractAddress && n.contractAddress === req.contract);

export async function checkEligibility(req: GameRequest, networks: readonly KnownNetwork[], fetchFn: typeof fetch): Promise<string | null> {
  const net = networkFor(req, networks);
  if (!net) return "unknown chain or contract";
  let answered = false;
  for (const ask of [() => tzktHasTicket(net, req.player, fetchFn), ...[net.rpcUrl, ...(net.rpcFallbacks ?? [])].filter((u): u is string => !!u).map((u) => () => rpcHasTicket(u, net, req.player, fetchFn))]) {
    const answer = await ask();
    if (answer === "yes") return null;
    if (answer === "no") answered = true;
  }
  return answered ? "no ticket" : "ticket check unavailable";
}

const ATTESTATION_TYPE: MichelsonType = {
  prim: "pair",
  args: [
    { prim: "pair", args: [{ prim: "chain_id" }, { prim: "address" }] },
    { prim: "pair", args: [{ prim: "pair", args: [{ prim: "address" }, { prim: "nat" }] }, { prim: "pair", args: [{ prim: "timestamp" }, { prim: "pair", args: [{ prim: "nat" }, { prim: "timestamp" }] }] }] },
  ],
};

// tz5 is the post-quantum (ML-DSA) account kind, the norm on Quantumnet.
// Implicit accounts only, as the contract requires of ticket holders (a contract could refuse the payout).
const ADDRESS = /^tz[1-5][1-9A-HJ-NP-Za-km-z]{33}$/;
const CHAIN_ID = /^Net[1-9A-HJ-NP-Za-km-z]{12}$/;

/** The bytes the contract PACKs for this claim, as hex without 0x. */
export function attestationBytes(c: Claim): string {
  const data: MichelsonData = {
    prim: "Pair",
    args: [
      { prim: "Pair", args: [{ string: c.chainId }, { string: c.contract }] },
      { prim: "Pair", args: [{ prim: "Pair", args: [{ string: c.player }, { int: String(c.score) }] }, { prim: "Pair", args: [{ int: String(c.expires) }, { prim: "Pair", args: [{ int: String(c.round) }, { int: String(c.started) }] }] }] },
    ],
  };
  return packData(data, ATTESTATION_TYPE);
}

/** Sign a claim with the verifier's edsk; returns the edsig the contract expects. */
export async function signClaim(secretKey: string, c: Claim): Promise<string> {
  const signer = new InMemorySigner(secretKey);
  return (await signer.sign(attestationBytes(c))).prefixSig;
}

export const verifierPublicKey = (secretKey: string): Promise<string> => new InMemorySigner(secretKey).publicKey();

const keyed = (secretKey: string, purpose: string, text: string): Uint8Array =>
  blake2b(new TextEncoder().encode(text), { key: blake2b(new TextEncoder().encode(`tezinvaders ${purpose}\n${secretKey}`), { dkLen: 32 }), dkLen: 32 });
const identity = (g: GameRequest): string => `${g.chainId}|${g.contract}|${g.player}|${g.round}`;

/**
 * The seed of a player's game in a round, for the GAME_BUCKET_S bucket `started` falls in: keyed Blake2b
 * with a key derived from the verifier's secret key, so only the verifier can compute it and nobody can
 * know it in advance, and asking again within the bucket gives the same seed. 32 bits, like the sim's.
 */
export function gameSeed(secretKey: string, g: GameRequest & { started: number }): number {
  const h = keyed(secretKey, "game seed", `${identity(g)}|${Math.floor(g.started / GAME_BUCKET_S)}`);
  return ((h[0]! << 24) | (h[1]! << 16) | (h[2]! << 8) | h[3]!) >>> 0;
}

/** The verifier's tag over a game's exact start time and the round's deadline. */
export const gameTag = (secretKey: string, g: GameRequest & { started: number; ends: number }): string =>
  Buffer.from(keyed(secretKey, "game tag", `${identity(g)}|${g.started}|${g.ends}`).slice(0, 16)).toString("hex");

/**
 * Digests of a log's whole chunks, chained: digests[j] covers the first j chunks (digests[0] = nothing), so
 * computing every chunk seed of a long game stays linear.
 */
export function chunkDigests(log: readonly number[], upTo: number): Uint8Array[] {
  const out = [blake2b(new Uint8Array(0), { dkLen: 32 })];
  for (let j = 1; j <= upTo; j++) {
    const part = Uint8Array.from(log.slice((j - 1) * CHUNK_TICKS, j * CHUNK_TICKS));
    const buf = new Uint8Array(32 + part.length);
    buf.set(out[j - 1]!); buf.set(part, 32);
    out.push(blake2b(buf, { dkLen: 32 }));
  }
  return out;
}

/**
 * The seed of chunk k (>= 1) of a game: keyed Blake2b of the game's identity, its start, k, and the digest
 * of the inputs up to the end of chunk k - 2 (`digest` = chunkDigests(log)[k - 1]). Chunk 1 thus depends on
 * the ticket alone, and each later chunk on how the game was played until the chunk before last.
 */
export function chunkSeed(secretKey: string, g: GameRequest & { started: number }, k: number, digest: Uint8Array): number {
  const h = keyed(secretKey, "chunk seed", `${identity(g)}|${g.started}|${k}|${Buffer.from(digest).toString("hex")}`);
  return ((h[0]! << 24) | (h[1]! << 16) | (h[2]! << 8) | h[3]!) >>> 0;
}

/** Every chunk seed a recorded game of `log.length` ticks needed, indexed by chunk (index 0 unused). */
export function chunkSeedsFor(secretKey: string, g: GameRequest & { started: number }, log: readonly number[]): number[] {
  const chunks = Math.max(0, Math.ceil(log.length / CHUNK_TICKS) - 1);
  const digests = chunkDigests(log, Math.max(0, chunks - 1));
  const seeds: number[] = [];
  for (let k = 1; k <= chunks; k++) seeds[k] = chunkSeed(secretKey, g, k, digests[k - 1]!);
  return seeds;
}

function checkGameRequest(req: GameRequest): string | null {
  if (typeof req !== "object" || req === null) return "bad request";
  if (typeof req.chainId !== "string" || !CHAIN_ID.test(req.chainId)) return "bad chain id";
  if (typeof req.contract !== "string" || !/^KT1[1-9A-HJ-NP-Za-km-z]{33}$/.test(req.contract)) return "bad contract address";
  if (typeof req.player !== "string" || !ADDRESS.test(req.player)) return "bad player address";
  if (!Number.isInteger(req.round) || req.round < 1) return "bad round";
  return null;
}

/**
 * Issue a ticket holder's game seed for the current bucket, for the round the contract is in now and with
 * its deadline (read from the chain; tests without `eligibility` pass `round` instead). Refused once the
 * round's deadline has passed: a game seeded then could not count for it. Throws ClaimError when refused.
 */
export async function issueGame(secretKey: string, req: GameRequest, now = Date.now(), eligibility?: { networks: readonly KnownNetwork[]; fetchFn: typeof fetch }, round?: RoundState): Promise<GameTicket> {
  const bad = checkGameRequest(req);
  if (bad) throw new ClaimError(bad);
  if (eligibility) {
    const net = networkFor(req, eligibility.networks);
    if (!net) throw new ClaimError("unknown chain or contract");
    round = (await roundState(net, eligibility.fetchFn)) ?? undefined;
    if (!round) throw new ClaimError("round check unavailable");
  }
  if (!round) throw new ClaimError("round check unavailable");
  if (round.round !== req.round) throw new ClaimError("bad round: the contract is in another round");
  const started = Math.floor(now / 1000);
  if (started >= round.ends) throw new ClaimError("the round is over");
  if (eligibility) {
    const refusal = await checkEligibility(req, eligibility.networks, eligibility.fetchFn);
    if (refusal) throw new ClaimError(refusal);
  }
  const g = { chainId: req.chainId, contract: req.contract, player: req.player, round: req.round, started, ends: round.ends };
  return { round: req.round, started, ends: round.ends, seed: gameSeed(secretKey, g), tag: gameTag(secretKey, g) };
}

/**
 * Issue chunk `chunk`'s seed once the game has really been played up to the start of chunk - 1: the inputs
 * that seed binds are those of chunks 0 .. chunk - 2, and at least (chunk - 1) * 15 s must have passed since
 * the ticket. So the randomness is never more than about one chunk ahead of real play.
 */
export function issueChunk(secretKey: string, req: ChunkRequest, now = Date.now()): { chunk: number; seed: number } {
  const bad = checkGameRequest(req) ?? checkStart(req) ?? (!Number.isInteger(req.chunk) || req.chunk < 1 ? "bad chunk" : null) ?? (typeof req.log !== "string" ? "bad input log" : null);
  if (bad) throw new ClaimError(bad);
  if (typeof req.tag !== "string" || req.tag !== gameTag(secretKey, req)) throw new ClaimError("bad game ticket");
  if (Math.floor(now / 1000) > req.ends + CHUNK_LATE_S) throw new ClaimError("the round is over");
  const bound = (req.chunk - 1) * CHUNK_TICKS;
  let log: number[];
  try { log = decodeLog(req.log, Math.min(MAX_TICKS, bound)); } catch (e) { throw new ClaimError((e as Error).message); }
  if (log.length !== bound) throw new ClaimError("the log does not reach the chunk");
  const elapsed = Math.floor(now / 1000) - req.started;
  if (elapsed < bound / 60 - CHUNK_SLACK_S) throw new ClaimError("the chunk was asked for sooner than the game can be played");
  if (elapsed > bound / 60 + PAUSE_ALLOWANCE_S) throw new ClaimError("the game's seed is too old");
  const digest = chunkDigests(log, req.chunk - 1)[req.chunk - 1]!;
  return { chunk: req.chunk, seed: chunkSeed(secretKey, req, req.chunk, digest) };
}

const checkStart = (req: { started: unknown; ends: unknown }): string | null =>
  !Number.isInteger(req.started) || (req.started as number) < 0 ? "bad start time"
  : !Number.isInteger(req.ends) || (req.ends as number) <= (req.started as number) ? "bad round end"
  : null;

/** Whether a game of `ticks` ticks could have been played between `started` and `now` (seconds). */
export function checkTiming(started: number, ticks: number, now: number): string | null {
  const elapsed = now - started, playing = ticks / 60;
  if (elapsed < 0) return "the game's seed is from the future";
  if (elapsed < playing - TIMING_SLACK_S) return "the game was submitted sooner than it can be played";
  if (elapsed > playing + PAUSE_ALLOWANCE_S) return "the game's seed is too old";
  return null;
}

/** Replays the game under `seed` (and its chunk seeds) and returns the reason the claim is wrong, or null when it holds. */
export function checkClaim(req: AttestRequest, seed: number, log?: number[], chunkSeeds?: readonly number[]): string | null {
  const bad = checkGameRequest(req);
  if (bad) return bad;
  if (!Number.isInteger(req.score) || req.score < 0) return "bad score";
  const start = checkStart(req);
  if (start) return start;
  if (typeof req.log !== "string") return "bad input log";
  if (!log) {
    try { log = decodeLog(req.log, MAX_TICKS); } catch (e) { return (e as Error).message; }
  }
  // Exactly one game: it must end on the last input, under the seed that is signed. replay() stops
  // stepping at game over, so a restart smuggled into the log can neither run nor change the seed.
  // A staked game's time limit is the round's deadline (roundTicks), so the replay ends where the game did.
  const { sim, consumed } = replay(seed, log, chunkSeeds, chunkSeeds ? roundTicks(req.started, req.ends) : null);
  if (sim.phase !== "gameover") return "the game did not end";
  if (consumed !== log.length) return "input after the game ended";
  if (sim.seed !== seed) return "the game changed seed";
  if (sim.score !== req.score) return `the replay scored ${sim.score}, not ${req.score}`;
  return null;
}

/**
 * Verify the request and sign it. Throws ClaimError when the claim does not hold. Cheap checks first
 * (format, the log's length against the time since the seed was issued), then the eligibility lookups,
 * then the replay.
 */
export async function attest(secretKey: string, req: AttestRequest, now = Date.now(), eligibility?: { networks: readonly KnownNetwork[]; fetchFn: typeof fetch }): Promise<Attestation> {
  const bad = checkGameRequest(req) ?? checkStart(req) ?? (typeof req.log !== "string" ? "bad input log" : null);
  if (bad) throw new ClaimError(bad);
  if (typeof req.tag !== "string" || req.tag !== gameTag(secretKey, req)) throw new ClaimError("bad game ticket");
  let log: number[];
  try { log = decodeLog(req.log, MAX_TICKS); } catch (e) { throw new ClaimError((e as Error).message); }
  const nowS = Math.floor(now / 1000);
  const late = checkTiming(req.started, log.length, nowS);
  if (late) throw new ClaimError(late);
  if (eligibility) {
    const refusal = await checkEligibility(req, eligibility.networks, eligibility.fetchFn);
    if (refusal) throw new ClaimError(refusal);
  }
  const reason = checkClaim(req, gameSeed(secretKey, req), log, chunkSeedsFor(secretKey, req, log));
  if (reason) throw new ClaimError(reason);
  const expires = nowS + ATTESTATION_TTL_S;
  const claim: Claim = { chainId: req.chainId, contract: req.contract, player: req.player, score: req.score, expires, round: req.round, started: req.started };
  return { proof: await signClaim(secretKey, claim), expires, score: req.score, verifier: await verifierPublicKey(secretKey) };
}
