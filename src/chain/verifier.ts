// Client for the score verifier (verifier/). Before each game a ticket holder asks it for the game's seed
// (requestGame: unpredictable, so no recording can be prepared in advance); afterwards it replays the
// recorded game and signs an attestation that the contract's submit_score and claim_advent check. One
// verifier serves every network; the attestation names the chain, the contract, the round and when the
// game's seed was issued.

import { config } from "./config";
import { simFingerprint } from "../game/fingerprint";

export interface Attestation {
  proof: string;
  /** Unix seconds; the contract refuses the proof after this. */
  expires: number;
  score: number;
  verifier: string;
}

/**
 * A game's seed from the verifier, the time it was issued and the round's deadline (unix seconds), and the
 * verifier's tag over them. The game ends at the deadline (roundTicks in sim.ts).
 */
export interface GameTicket { round: number; started: number; ends: number; seed: number; tag: string }

/** A finished game: the ticket it was played with (null: a random seed, so not submittable) and its inputs. */
export interface GameRecord { ticket: GameTicket | null; log: string }

const isTicket = (t: Partial<GameTicket>): t is GameTicket =>
  Number.isInteger(t.round) && Number.isInteger(t.started) && Number.isInteger(t.ends) && t.ends! > t.started! && Number.isInteger(t.seed) && t.seed! >= 0 && t.seed! <= 0xffffffff && typeof t.tag === "string" && /^[0-9a-f]{32}$/.test(t.tag);

/** The seed for the connected ticket holder's next game in `round`. */
export async function requestGame(player: string, round: number, fetchFn: typeof fetch = fetch): Promise<GameTicket> {
  if (!config.verifierUrl) throw new Error("no score verifier configured");
  const res = await fetchFn(`${config.verifierUrl}/game`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chainId: config.chainId, contract: config.contractAddress, player, round }),
    signal: AbortSignal.timeout(15_000),
  });
  const body = (await res.json().catch(() => ({}))) as Partial<GameTicket> & { error?: string };
  if (!res.ok) throw new VerifierError(verifierReason(body.error, res.status));
  if (!isTicket(body) || body.round !== round) throw new Error("bad verifier answer");
  return body;
}

/** A refusal or failure of the verifier, with a message that is safe to show (see verifierReason). */
export class VerifierError extends Error {}

/** The verifier's refusal as a fixed label: its reasons are a small closed set, and nothing it says is shown verbatim. */
export function verifierReason(error: string | undefined, status: number): string {
  const e = error ?? "";
  if (/replay scored/.test(e)) return "the verifier replayed the game and got a different score";
  if (/did not end/.test(e)) return "the verifier could not replay the game to its end";
  if (/bad (chain|contract|player|score|round|seed)/.test(e)) return "the verifier rejected the request";
  if (/input log/.test(e)) return "the verifier could not read the game recording";
  if (/sooner than it can be played/.test(e)) return "the verifier saw the game finish sooner than it can be played";
  if (/seed is too old|from the future/.test(e)) return "the game's seed has expired; play a new game";
  if (/round is over/.test(e)) return "the round is over; games count again once the next round starts";
  if (/round check unavailable/.test(e)) return "the verifier cannot reach the chain right now; try again shortly";
  if (/another round/.test(e)) return "the round has just changed; try again in a minute";
  if (/bad game ticket/.test(e)) return "the verifier did not recognise the game's seed";
  if (status === 429) return "too many requests to the verifier; try again in a minute";
  if (/no ticket/.test(e)) return "the verifier sees no ticket for this round yet; try again in a minute";
  if (/ticket check unavailable/.test(e)) return "the verifier cannot reach the chain right now; try again shortly";
  if (status === 413) return "the game recording is too large";
  return `the verifier answered ${status}`;
}

/** The verifier's simulation fingerprint (GET /key), or null when it does not say (an older verifier) or cannot be reached. */
export async function verifierSim(fetchFn: typeof fetch = fetch): Promise<string | null> {
  try {
    const res = await fetchFn(`${config.verifierUrl}/key`);
    const body = (await res.json()) as { sim?: unknown };
    return typeof body.sim === "string" ? body.sim : null;
  } catch { return null; }
}

/**
 * The seed of chunk `chunk` of a staked game, binding `prefix` (encodeLog of the inputs up to the start of
 * chunk - 1). The verifier answers only once that much of the game can really have been played.
 */
export async function requestChunk(player: string, ticket: GameTicket, chunk: number, prefix: string, fetchFn: typeof fetch = fetch): Promise<number> {
  if (!config.verifierUrl) throw new Error("no score verifier configured");
  const res = await fetchFn(`${config.verifierUrl}/chunk`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chainId: config.chainId, contract: config.contractAddress, player, round: ticket.round, started: ticket.started, ends: ticket.ends, tag: ticket.tag, chunk, log: prefix }),
    signal: AbortSignal.timeout(10_000),
  });
  const body = (await res.json().catch(() => ({}))) as { chunk?: unknown; seed?: unknown; error?: string };
  if (!res.ok) throw new VerifierError(verifierReason(body.error, res.status));
  if (body.chunk !== chunk || !Number.isInteger(body.seed) || (body.seed as number) < 0 || (body.seed as number) > 0xffffffff) throw new Error("bad verifier answer");
  return body.seed as number;
}

/** An attestation for a game played with a verifier-issued seed, for the round its ticket names. */
export async function requestAttestation(player: string, score: number, game: GameRecord, fetchFn: typeof fetch = fetch): Promise<Attestation> {
  if (!config.verifierUrl) throw new Error("no score verifier configured");
  const t = game.ticket;
  if (!t) throw new VerifierError("that game was not played with a seed from the verifier; play again to submit");
  const res = await fetchFn(`${config.verifierUrl}/attest`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chainId: config.chainId, contract: config.contractAddress, player, score, round: t.round, started: t.started, ends: t.ends, tag: t.tag, log: game.log }),
  });
  const body = (await res.json().catch(() => ({}))) as Partial<Attestation> & { error?: string };
  if (!res.ok) {
    // A replay that scored differently usually means the verifier was bundled from another version of the game.
    if (/replay scored/.test(body.error ?? "") && (await verifierSim(fetchFn)) !== simFingerprint()) {
      throw new VerifierError("the verifier runs a different version of the game; try again once it is updated");
    }
    throw new VerifierError(verifierReason(body.error, res.status));
  }
  if (typeof body.proof !== "string" || typeof body.expires !== "number") throw new Error("bad verifier answer");
  return body as Attestation;
}
