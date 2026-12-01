// The finished staked game the player has not yet submitted or claimed a door with, kept in localStorage so a
// reload does not lose it. One per contract (a new game replaces it, as on the page). Only the player it was
// played by gets it back, and only while the verifier can still attest it.

import type { GameRecord, GameTicket } from "./verifier";

/** The verifier refuses a game attested more than about an hour after its seed (plus the game's length): keep it 2 h. */
export const PENDING_KEEP_S = 2 * 3600;

export interface PendingGame { player: string; score: number; game: GameRecord }

const key = (chainId: string, contract: string) => `tezinvaders.pending.${chainId}.${contract}`;

const isTicket = (t: unknown): t is GameTicket => {
  const x = t as Partial<GameTicket> | null;
  return !!x && [x.round, x.started, x.ends, x.seed].every(Number.isInteger) && typeof x.tag === "string";
};

export function savePending(store: Storage | undefined, chainId: string, contract: string, p: PendingGame): void {
  try { store?.setItem(key(chainId, contract), JSON.stringify(p)); } catch { /* storage full or unavailable: the game stays in memory only */ }
}

export function clearPending(store: Storage | undefined, chainId: string, contract: string): void {
  try { store?.removeItem(key(chainId, contract)); } catch { /* unavailable */ }
}

/** The saved game for `player`, if there is one and it can still be attested; an expired one is removed. */
export function loadPending(store: Storage | undefined, chainId: string, contract: string, player: string, now = Date.now()): PendingGame | null {
  try {
    const text = store?.getItem(key(chainId, contract));
    if (!text) return null;
    const p = JSON.parse(text) as Partial<PendingGame>;
    const ok = typeof p.player === "string" && Number.isInteger(p.score) && typeof p.game?.log === "string" && isTicket(p.game.ticket);
    if (!ok || now / 1000 - p.game!.ticket!.started > PENDING_KEEP_S) {
      clearPending(store, chainId, contract);
      return null;
    }
    return p.player === player ? (p as PendingGame) : null;
  } catch { return null; }
}
