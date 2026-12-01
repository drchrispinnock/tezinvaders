import { describe, expect, it } from "vitest";
import { PENDING_KEEP_S, clearPending, loadPending, savePending } from "./pending";

class MemoryStore {
  private m = new Map<string, string>();
  get length() { return this.m.size; }
  clear() { this.m.clear(); }
  getItem(k: string) { return this.m.get(k) ?? null; }
  key(i: number) { return [...this.m.keys()][i] ?? null; }
  removeItem(k: string) { this.m.delete(k); }
  setItem(k: string, v: string) { this.m.set(k, v); }
}

const CHAIN = "NetXdQprcVkpaWU", KT = "KT1SGeq5qgfZ7DaYMK6xuLGhb7QZEh4dXtUX", ME = "tz4PmKYAtRWyZxS6RCEo47Pj2GCKtgtkejtY";
const NOW = 1_800_000_000_000;
const ticket = { round: 1, started: NOW / 1000 - 600, ends: NOW / 1000 + 3600, seed: 42, tag: "ab".repeat(16) };
const pending = { player: ME, score: 2070, game: { ticket, log: "0*900,8*1" } };

describe("pending game across a reload", () => {
  it("comes back for the player who played it, on the same contract", () => {
    const store = new MemoryStore() as Storage;
    savePending(store, CHAIN, KT, pending);
    expect(loadPending(store, CHAIN, KT, ME, NOW)).toEqual(pending);
    expect(loadPending(store, CHAIN, KT, "tz1b62PHgB7NXSsUK6Q6NkQXGEgwWhycE9TE", NOW)).toBeNull();
    expect(loadPending(store, CHAIN, "KT1HLnad9ngCgwfpyS2dSjcvvwyuve6J8A85", ME, NOW)).toBeNull();
    clearPending(store, CHAIN, KT);
    expect(loadPending(store, CHAIN, KT, ME, NOW)).toBeNull();
  });

  it("is dropped once the verifier could no longer attest it, or when it is malformed", () => {
    const store = new MemoryStore() as Storage;
    savePending(store, CHAIN, KT, pending);
    expect(loadPending(store, CHAIN, KT, ME, (ticket.started + PENDING_KEEP_S + 1) * 1000)).toBeNull();
    expect(store.length).toBe(0);
    store.setItem(`tezinvaders.pending.${CHAIN}.${KT}`, "{not json");
    expect(loadPending(store, CHAIN, KT, ME, NOW)).toBeNull();
    store.setItem(`tezinvaders.pending.${CHAIN}.${KT}`, JSON.stringify({ ...pending, game: { ticket: null, log: "" } }));
    expect(loadPending(store, CHAIN, KT, ME, NOW)).toBeNull();
  });

  it("does nothing without storage", () => {
    savePending(undefined, CHAIN, KT, pending);
    expect(loadPending(undefined, CHAIN, KT, ME, NOW)).toBeNull();
  });
});
