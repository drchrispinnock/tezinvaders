import { UnitValue, type BigMapAbstraction, type TezosToolkit } from "@tezos-x/octez.js";
import type BigNumber from "bignumber.js";
import { adventDay } from "./advent";
import { BADGES, CHAMPION } from "./badges";
import { config, isImplicitAddress } from "./config";
import { checkPinned } from "./pin";

export interface ScoreEntry { address: string; score: number }
export interface Champion { round: number; player: string; score: number }

export interface GameStorage {
  admin: string;
  round: number;
  /** The admin's emergency stop: joining, submitting and claiming are refused while it is on. */
  paused: boolean;
  /** When the current round ends (ms since epoch): games started from then on do not count. Scores of earlier games are accepted for ROUND_GRACE_S more; then anyone can pay it out. */
  roundEnds: number;
  /** Seconds each new round runs for. */
  roundLength: number;
  /** The key whose attestations submit_score accepts. */
  verifier: string;
  /** Advent calendar: start (ms since epoch) and the token id of door 1. */
  adventStart: number;
  adventToken: number;
  /** This round's top scorer so far: None until someone scores above 0. */
  leader: ScoreEntry | null;
  /** Past round winners, most recent first. The contract keeps them in a big map; main.ts fills this from TzKT. */
  champions: Champion[];
}

/** One player's state: all-time best, badges held, and their score this round (null without a ticket). */
export interface PlayerState {
  best: number;
  owned: ReadonlySet<number>;
  ticket: number | null;
  /** Round Champion tokens held: one per round won (unless given away). */
  champion: number;
  /** Whether today's Advent door is claimed, from the contract's own record (survives giving the token away). */
  doorClaimed: boolean;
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

interface RawStorage {
  admin: string;
  round: BigNumber;
  paused: boolean;
  round_ends: string;
  round_length: BigNumber;
  advent: { start: string; first_token: BigNumber };
  verifier: string;
  /** octez.js gives an option of a record as `{ Some: record }` (or the bare record), and null for None. */
  leader: RawLeader | null;
  scores: BigMapAbstraction;
  champions: BigMapAbstraction;
  best: BigMapAbstraction;
  advent_days: BigMapAbstraction;
  ledger: BigMapAbstraction;
}

async function rawStorage(tezos: TezosToolkit): Promise<RawStorage> {
  const contract = await tezos.contract.at(config.contractAddress);
  checkPinned(contract);
  return contract.storage<RawStorage>();
}

/**
 * Seconds after the deadline during which the contract still takes scores of games started before it, sells no
 * new tickets and lets only the admin end the round (GRACE in contract/tezinvaders.tz), so a burst of traffic at the
 * deadline cannot shut out a game that was finished in time.
 */
export const ROUND_GRACE_S = 600;
/** The deadline has passed: no new game counts for this round. */
export const roundOver = (s: GameStorage, now = Date.now()): boolean => now >= s.roundEnds;
/** The grace has passed too: anyone may end the round, and the next player to join settles it. */
export const roundSettleable = (s: GameStorage, now = Date.now()): boolean => now >= s.roundEnds + ROUND_GRACE_S * 1000;

export async function readStorage(tezos: TezosToolkit): Promise<GameStorage> {
  const raw = await rawStorage(tezos);
  return {
    admin: raw.admin,
    round: raw.round.toNumber(),
    paused: raw.paused === true,
    roundEnds: Date.parse(raw.round_ends),
    roundLength: raw.round_length.toNumber(),
    verifier: raw.verifier,
    adventStart: Date.parse(raw.advent.start),
    adventToken: raw.advent.first_token.toNumber(),
    leader: decodeLeader(raw.leader),
    champions: [],
  };
}

/** Big map lookups for one player: their ticket this round, all-time best, which badges they hold, and today's Advent record. */
export async function readPlayer(tezos: TezosToolkit, address: string): Promise<PlayerState> {
  const raw = await rawStorage(tezos);
  const day = adventDay(Date.now(), Date.parse(raw.advent.start));
  const door = day === null ? null : raw.advent.first_token.toNumber() + day;
  const [ticket, best, record, champion, ...balances] = await Promise.all([
    raw.scores.get<BigNumber>(address),
    raw.best.get<BigNumber>(address),
    door === null ? undefined : raw.advent_days.get<{ round: BigNumber; door: boolean }>({ player: address, token: door }),
    raw.ledger.get<BigNumber>({ owner: address, token_id: CHAMPION.id }),
    ...BADGES.map((b) => raw.ledger.get<BigNumber>({ owner: address, token_id: b.id })),
  ]);
  const owned = new Set<number>();
  balances.forEach((bal, i) => { if (bal && bal.gt(0)) owned.add(BADGES[i]!.id); });
  return { best: best?.toNumber() ?? 0, owned, ticket: ticket ? ticket.toNumber() : null, champion: champion?.toNumber() ?? 0, doorClaimed: record?.door === true };
}

async function method(tezos: TezosToolkit, name: string) {
  const c = await tezos.wallet.at(config.contractAddress);
  checkPinned(c);
  const m = c.methodsObject[name];
  if (!m) throw new Error(`contract has no entrypoint ${name}`);
  return m;
}

/** Join the current round (free; the network fee only). Resolves with the operation hash once included. */
export async function joinRound(tezos: TezosToolkit): Promise<string> {
  const op = await (await method(tezos, "play"))(UnitValue).send();
  await op.confirmation(1);
  return op.opHash;
}

const isoTime = (unixSeconds: number): string => new Date(unixSeconds * 1000).toISOString();

/** Record an attested score: `expires` (unix seconds) and `proof` come from the verifier, `started` from the game's seed ticket. */
export async function submitScore(tezos: TezosToolkit, score: number, expires: number, started: number, proof: string): Promise<string> {
  const op = await (await method(tezos, "submit_score"))({ score, expires: isoTime(expires), started: isoTime(started), proof }).send();
  await op.confirmation(1);
  return op.opHash;
}

/** Claim the Advent door of the day the game started with an attested score (ticket holders, over 500 points, 1-25 December). */
export async function claimAdvent(tezos: TezosToolkit, score: number, expires: number, started: number, proof: string): Promise<string> {
  const op = await (await method(tezos, "claim_advent"))({ score, expires: isoTime(expires), started: isoTime(started), proof }).send();
  await op.confirmation(1);
  return op.opHash;
}

/** Close the round (its top scorer gets a Round Champion token) and open the next. Admin any time; anyone after the deadline and grace. */
export async function endRound(tezos: TezosToolkit): Promise<string> {
  const op = await (await method(tezos, "end_round"))(UnitValue).send();
  await op.confirmation(1);
  return op.opHash;
}

/** Admin only: the emergency stop for joining, submitting and claiming. */
export async function setPaused(tezos: TezosToolkit, paused: boolean): Promise<string> {
  const op = await (await method(tezos, "set_paused"))(paused).send();
  await op.confirmation(1);
  return op.opHash;
}

/** Admin only: set the round length in seconds. The current round is rescheduled to end that long from now. */
export async function setRoundLength(tezos: TezosToolkit, seconds: number): Promise<string> {
  const op = await (await method(tezos, "set_round_length"))(seconds).send();
  await op.confirmation(1);
  return op.opHash;
}
