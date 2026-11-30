import { describe, expect, it } from "vitest";
import { decodeLeader } from "./contract";

const score = { toNumber: () => 42, toString: () => "42" } as unknown as import("bignumber.js").default;
const A = "tz1N29q5T3jJ2i1JEWHax7q1NRkDMADj6fof", B = "tz5gUCWWwmwEpc7eVd4NHy3UhL28K4j9L6jy";
const EVIL = '"><img src=x onerror=alert(1)>';

describe("decodeLeader", () => {
  it("handles None, a wrapped Some and a bare record", () => {
    expect(decodeLeader(null)).toBeNull();
    expect(decodeLeader(undefined)).toBeNull();
    expect(decodeLeader({ Some: { player: A, score } })).toEqual({ address: A, score: 42 });
    expect(decodeLeader({ player: B, score })).toEqual({ address: B, score: 42 });
  });

  it("drops a leader whose address is not an implicit account (the node supplies it)", () => {
    expect(decodeLeader({ player: EVIL, score })).toBeNull();
    expect(decodeLeader({ Some: { player: "KT1LZS5ZoLrFywLtw1ejrXbUrCAJzbPqQTo9", score } })).toBeNull();
  });
});

