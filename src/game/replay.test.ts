import { describe, expect, it } from "vitest";
import { CHUNK_TICKS, Sim, decodeInput, decodeLog, encodeInput, encodeLog, replay, type Input } from "./sim";

const IDLE: Input = { left: false, right: false, fire: false, start: false };

/** Plays a seeded game with a simple scripted pilot until it ends (or `max` ticks). */
function playGame(seed: number, max = 60_000): Sim {
  const sim = new Sim();
  sim.step({ ...IDLE, start: true }); // intro -> title
  sim.startGame(seed);
  for (let t = 0; t < max && sim.phase !== "gameover"; t++) {
    const phase = Math.floor(t / 90) % 4;
    sim.step({ left: phase === 1, right: phase === 3, fire: t % 7 === 0, start: false });
  }
  return sim;
}

describe("recording and replay", () => {
  it("input codes round-trip", () => {
    for (let c = 0; c < 16; c++) expect(encodeInput(decodeInput(c))).toBe(c);
  });

  it("log text round-trips and rejects garbage", () => {
    const log = [0, 0, 0, 4, 4, 5, 0, 12];
    expect(encodeLog(log)).toBe("0*3,4*2,5*1,0*1,12*1");
    expect(decodeLog(encodeLog(log))).toEqual(log);
    expect(decodeLog("")).toEqual([]);
    expect(() => decodeLog("0*3,x")).toThrow(/bad input log/);
    expect(() => decodeLog("16*1")).toThrow(/bad input log/);
    expect(() => decodeLog("0*5", 4)).toThrow(/too long/);
  });

  it("a game ends and replays to the same score from its seed and log", () => {
    const game = playGame(12345);
    expect(game.phase).toBe("gameover");
    expect(game.score).toBeGreaterThan(0);
    expect(game.log.length).toBeGreaterThan(100);
    const { sim: again, consumed } = replay(game.seed, decodeLog(encodeLog(game.log)));
    expect(again.phase).toBe("gameover");
    expect(again.score).toBe(game.score);
    expect(again.wave).toBe(game.wave);
    expect(consumed).toBe(game.log.length);
  });

  it("a different seed or a tampered log gives a different game", () => {
    const game = playGame(777);
    const other = replay(778, game.log).sim;
    const tampered = replay(777, game.log.slice(0, -200)).sim;
    expect(other.score === game.score && other.phase === game.phase && other.log.length === game.log.length).toBe(false);
    expect(tampered.phase).not.toBe("gameover");
  });

  it("replays one game only: a restart hidden after game over is never stepped", () => {
    const game = playGame(31337);
    const padded = [...game.log, 0, 0, 8, ...game.log]; // wait, press start, play again
    const { sim, consumed } = replay(game.seed, padded);
    expect(consumed).toBe(game.log.length);
    expect(sim.seed).toBe(game.seed);
    expect(sim.score).toBe(game.score);
  });

  it("stops recording at game over and starts afresh with the next game", () => {
    const game = playGame(99);
    const len = game.log.length;
    game.step(IDLE);
    expect(game.log.length).toBe(len);
    game.step({ ...IDLE, start: true });
    expect(game.log).toEqual([]);
    expect(game.seed).not.toBe(99);
  });
});

describe("chunked games", () => {
  const play = (sim: Sim, ticks: number, seeds?: (k: number) => number) => {
    for (let t = 0; t < ticks && sim.phase !== "gameover"; t++) {
      const k = sim.awaitingChunk;
      if (k !== null) { if (!seeds) return; sim.chunkSeeds[k] = seeds(k); }
      sim.step({ left: t % 200 < 100, right: t % 200 >= 100, fire: t % 9 === 0, start: false });
    }
  };

  it("waits at a chunk boundary until the chunk's seed arrives, then goes on", () => {
    const sim = new Sim();
    sim.startGame(42, true);
    play(sim, CHUNK_TICKS + 50);
    expect(sim.log.length).toBe(CHUNK_TICKS);
    expect(sim.awaitingChunk).toBe(1);
    const tick = sim.tick;
    sim.step({ left: false, right: false, fire: true, start: false });
    expect(sim.tick).toBe(tick);                     // no step without the seed
    sim.chunkSeeds[1] = 7;
    play(sim, 50);
    expect(sim.log.length).toBe(CHUNK_TICKS + 50);
  });

  it("ends a game with a time limit at the limit, and replays it to the same end", () => {
    const sim = new Sim();
    sim.startGame(42, true, CHUNK_TICKS + 300);
    play(sim, 60_000, (k) => k * 1000 + 1);
    expect(sim.phase).toBe("gameover");
    expect(sim.timeUp).toBe(true);
    expect(sim.log.length).toBe(CHUNK_TICKS + 300);
    expect(sim.events.at(-1)).toMatchObject({ type: "gameover", timeUp: true });
    const again = replay(42, sim.log, sim.chunkSeeds, CHUNK_TICKS + 300);
    expect(again.sim.score).toBe(sim.score);
    expect(again.sim.timeUp).toBe(true);
    expect(again.consumed).toBe(sim.log.length);
    // Without the limit the same inputs run on: the replay does not end there.
    expect(replay(42, sim.log, sim.chunkSeeds).sim.phase).not.toBe("gameover");
  });

  it("replays exactly with the same chunk seeds, and differently with others", () => {
    const sim = new Sim();
    sim.startGame(42, true);
    play(sim, 60_000, (k) => k * 1000 + 1);
    expect(sim.phase).toBe("gameover");
    expect(sim.log.length).toBeGreaterThan(CHUNK_TICKS);
    const seeds = sim.chunkSeeds;
    const same = replay(42, sim.log, seeds);
    expect(same.sim.score).toBe(sim.score);
    expect(same.consumed).toBe(sim.log.length);
    const other = replay(42, sim.log, seeds.map((s) => s + 1));
    expect(other.sim.score !== sim.score || other.consumed !== sim.log.length || other.sim.tick !== sim.tick).toBe(true);
    // Without the seeds the replay stops at the first boundary.
    expect(replay(42, sim.log, []).consumed).toBe(CHUNK_TICKS);
  });
});
