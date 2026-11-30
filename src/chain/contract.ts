import { UnitValue, type BigMapAbstraction, type MichelsonMap, type TezosToolkit } from "@tezos-x/octez.js";
import type BigNumber from "bignumber.js";
import { adventDay } from "./advent";
import { BADGES } from "./badges";
import { config, isImplicitAddress } from "./config";

export interface ScoreEntry { address: string; score: number }
export interface Champion { round: number; player: string; score: number }

export interface GameStorage {
  admin: string;
  entryFee: number;
  round: number;
  pool: number;
  /** When the current round ends (ms since epoch). From then on anyone can pay it out. */
  roundEnds: number;
  /** Seconds each new round runs for. */
  roundLength: number;
  /** The key whose attestations submit_score accepts. */
  verifier: string;
  /** Advent calendar: start (ms since epoch) and the token id of door 1. */
  adventStart: number;
  adventToken: number;
  /** This round's top scorer so far: None until someone scores above 0 (on a legacy contract, the first ticket holder at 0). */
  leader: ScoreEntry | null;
  /** Past round winners, most recent first. A legacy contract keeps them in storage; otherwise they come from TzKT (main.ts). */
  champions: Champion[];
  /**
   * Originated before 2026-11-30: champions in a plain map, the first ticket leads at 0, no pool rollover,
   * and Advent seeds and records keyed by the day rather than the door's token id. Told apart by the champions type.
   */
  legacy: boolean;
}

/** One player's state: all-time best, badges held, and their score this round (null without a ticket). */
export interface PlayerState {
  best: number;
  owned: ReadonlySet<number>;
  ticket: number | null;
  /** The round in which today's Advent door seed first counted for the leaderboard (null: not yet, or outside December). */
  doorRound: number | null;
}

interface RawLeaderRecord { player: string; score: BigNumber }
type RawLeader = RawLeaderRecord | { Some: RawLeaderRecord };

/**
 * Normalises the decoder's shape for `option (pair address nat)`. The node's answer is untrusted (it also
 * supplies the types the decoder uses), so anything but an implicit address and a whole score is dropped.
 */
export function decodeLeader(raw: RawLeader | null | undefined): ScoreEntry | null {
  if (!raw) return null;
  const rec = "Some" in raw ? raw.Some : raw;
  if (!rec || !isImplicitAddress(rec.player)) return null;
  const score = Number(rec.score);
  return Number.isSafeInteger(score) && score >= 0 ? { address: rec.player, score } : null;
}

/** The storage's champions map (legacy contracts), validated like the leader, most recent first. */
export function decodeChampions(raw: { forEach(fn: (c: { player: unknown; score: unknown }, round: unknown) => void): void }): Champion[] {
  const champions: Champion[] = [];
  raw.forEach((c, round) => {
    const r = Number(round), score = Number(c.score);
    if (isImplicitAddress(c.player) && Number.isSafeInteger(r) && Number.isSafeInteger(score)) champions.push({ round: r, player: c.player, score });
  });
  return champions.sort((a, b) => b.round - a.round);
}

interface RawStorage {
  admin: string;
  entry_fee: BigNumber;
  round: BigNumber;
  pool: BigNumber;
  round_ends: string;
  round_length: BigNumber;
  advent: { start: string; first_token: BigNumber };
  verifier: string;
  /** octez.js gives an option of a record as `{ Some: record }` (or the bare record), and null for None. */
  leader: RawLeader | null;
  scores: BigMapAbstraction;
  /** A big map since 2026-11-30; a plain map (MichelsonMap) on legacy contracts. */
  champions: MichelsonMap<BigNumber, { player: string; score: BigNumber }> | BigMapAbstraction;
  best: BigMapAbstraction;
  advent_days: BigMapAbstraction;
  ledger: BigMapAbstraction;
}

const isLegacy = (raw: RawStorage): boolean => typeof (raw.champions as MichelsonMap<BigNumber, unknown>).forEach === "function";

async function rawStorage(tezos: TezosToolkit): Promise<RawStorage> {
  const contract = await tezos.contract.at(config.contractAddress);
  return contract.storage<RawStorage>();
}

export const roundOver = (s: GameStorage, now = Date.now()): boolean => now >= s.roundEnds;

export async function readStorage(tezos: TezosToolkit): Promise<GameStorage> {
  const raw = await rawStorage(tezos);
  const legacy = isLegacy(raw);
  return {
    admin: raw.admin,
    entryFee: raw.entry_fee.toNumber(),
    round: raw.round.toNumber(),
    pool: raw.pool.toNumber(),
    roundEnds: Date.parse(raw.round_ends),
    roundLength: raw.round_length.toNumber(),
    verifier: raw.verifier,
    adventStart: Date.parse(raw.advent.start),
    adventToken: raw.advent.first_token.toNumber(),
    leader: decodeLeader(raw.leader),
    champions: legacy ? decodeChampions(raw.champions as MichelsonMap<BigNumber, { player: string; score: BigNumber }>) : [],
    legacy,
  };
}

/**
 * The Advent seed's number for a door: the token id (first_token + day), or the day itself on a legacy
 * contract. seed_for(n, 1) in the contract.
 */
export const doorSeedNumber = (st: Pick<GameStorage, "legacy" | "adventToken">, day: number): number => (st.legacy ? day : st.adventToken + day);

/** Big map lookups for one player: their ticket this round, all-time best, which badges they hold, and today's Advent record. */
export async function readPlayer(tezos: TezosToolkit, address: string): Promise<PlayerState> {
  const raw = await rawStorage(tezos);
  const legacy = isLegacy(raw);
  const day = adventDay(Date.now(), Date.parse(raw.advent.start));
  const door = day === null ? null : doorSeedNumber({ legacy, adventToken: raw.advent.first_token.toNumber() }, day);
  const [ticket, best, record, ...balances] = await Promise.all([
    raw.scores.get<BigNumber>(address),
    raw.best.get<BigNumber>(address),
    door === null ? undefined : raw.advent_days.get<{ round: BigNumber; door: boolean }>(legacy ? { player: address, day: door } : { player: address, token: door }),
    ...BADGES.map((b) => raw.ledger.get<BigNumber>({ owner: address, token_id: b.id })),
  ]);
  const owned = new Set<number>();
  balances.forEach((bal, i) => { if (bal && bal.gt(0)) owned.add(BADGES[i]!.id); });
  return { best: best?.toNumber() ?? 0, owned, ticket: ticket ? ticket.toNumber() : null, doorRound: record ? record.round.toNumber() : null };
}

async function method(tezos: TezosToolkit, name: string) {
  const c = await tezos.wallet.at(config.contractAddress);
  const m = c.methodsObject[name];
  if (!m) throw new Error(`contract has no entrypoint ${name}`);
  return m;
}

/** Pay the entry fee for the current round. Resolves with the operation hash once included. */
export async function buyTicket(tezos: TezosToolkit, entryFeeMutez: number): Promise<string> {
  const op = await (await method(tezos, "play"))(UnitValue).send({ amount: entryFeeMutez, mutez: true });
  await op.confirmation(1);
  return op.opHash;
}

/** Record an attested score: `expires` (unix seconds) and `proof` come from the verifier, `seed` is the game's. */
export async function submitScore(tezos: TezosToolkit, score: number, expires: number, seed: number, proof: string): Promise<string> {
  const op = await (await method(tezos, "submit_score"))({ score, expires: new Date(expires * 1000).toISOString(), seed, proof }).send();
  await op.confirmation(1);
  return op.opHash;
}

/** Claim today's Advent door with an attested score (ticket holders, over 500 points, 1-25 December). */
export async function claimAdvent(tezos: TezosToolkit, score: number, expires: number, seed: number, proof: string): Promise<string> {
  const op = await (await method(tezos, "claim_advent"))({ score, expires: new Date(expires * 1000).toISOString(), seed, proof }).send();
  await op.confirmation(1);
  return op.opHash;
}

/** Pay out the pool to the round's top scorer and open the next round. Admin any time; anyone after the deadline. */
export async function endRound(tezos: TezosToolkit): Promise<string> {
  const op = await (await method(tezos, "end_round"))(UnitValue).send();
  await op.confirmation(1);
  return op.opHash;
}

/** Admin only: set the round length in seconds. The current round is rescheduled to end that long from now. */
export async function setRoundLength(tezos: TezosToolkit, seconds: number): Promise<string> {
  const op = await (await method(tezos, "set_round_length"))(seconds).send();
  await op.confirmation(1);
  return op.opHash;
}
