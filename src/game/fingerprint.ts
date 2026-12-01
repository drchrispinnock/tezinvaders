// A fingerprint of the simulation's behaviour: a few fixed games are played with scripted inputs and
// their state is hashed as they go. The site and the verifier each compute it from the code they were
// built with, so a verifier bundled from a different sim.ts or sprites.ts shows up as a different
// value (GET /key returns it) before a player is told their replay "scored X, not Y".

import { CHUNK_TICKS, Sim } from "./sim.ts";

const GAMES = [0x7e2_1a5, 0xc0ffee, 0x1234_5678];
const MAX_TICKS = 20_000;

/** FNV-1a over 32-bit words. */
function fold(h: number, n: number): number {
  for (let i = 0; i < 4; i++) {
    h ^= (n >>> (i * 8)) & 0xff;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

let cached: string | null = null;

/** Eight hex digits; costs a few tens of milliseconds on first use, then cached. */
export function simFingerprint(): string {
  if (cached) return cached;
  let h = 0x811c9dc5;
  for (const [i, seed] of GAMES.entries()) {
    const sim = new Sim();
    // The last game is chunked (reseeded every CHUNK_TICKS, as staked games are), with made-up chunk seeds.
    const chunked = i === GAMES.length - 1;
    // It also has a time limit (as staked games do: the round's deadline), short enough to end it.
    sim.startGame(seed, chunked, chunked ? 4_321 : null);
    if (chunked) sim.chunkSeeds = Array.from({ length: Math.ceil(MAX_TICKS / CHUNK_TICKS) + 1 }, (_, k) => (Math.imul(seed, 31) + Math.imul(k, 0x9e3779b9)) >>> 0);
    let script = seed >>> 0;
    for (let t = 0; t < MAX_TICKS && sim.phase !== "gameover"; t++) {
      // A deterministic, wandering player: an LCG picks a direction every 24 ticks and fires often.
      if (t % 24 === 0) script = (Math.imul(script, 1664525) + 1013904223) >>> 0;
      const move = script >>> 30;
      sim.step({ left: move === 1, right: move === 2, fire: t % 5 === 0, start: false });
      if (t % 30 === 0) {
        for (const n of [sim.tick, sim.score, sim.lives, sim.wave, Math.round(sim.playerX * 16), Math.round(sim.formX * 16), Math.round(sim.formY * 16), sim.aliveCount, sim.bombs.length, sim.bank ? Math.round(sim.bank.x * 16) : -1]) h = fold(h, n | 0);
      }
    }
    h = fold(fold(fold(h, sim.score), sim.tick), sim.timeUp ? 1 : 0);
  }
  cached = h.toString(16).padStart(8, "0");
  return cached;
}
