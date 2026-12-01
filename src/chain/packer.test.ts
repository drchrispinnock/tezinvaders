import { describe, expect, it } from "vitest";
import { LocalPacker, packData } from "./packer";
import { attestationBytes } from "../../verifier/attest";

const TZ4 = "tz4PmKYAtRWyZxS6RCEo47Pj2GCKtgtkejtY";

// Expected bytes from a Mainnet node: POST helpers/scripts/pack_data on rpc.tzkt.io/mainnet.
describe("local packing", () => {
  it("packs tz4 (BLS) addresses as the node does, which michel-codec alone cannot", () => {
    expect(packData({ string: TZ4 }, { prim: "address" })).toBe("050a000000160003a1e75d0467d3a3214dc3df1cb40020cb2c7470a6");
    expect(packData({ prim: "Pair", args: [{ string: TZ4 }, { int: "100" }] }, { prim: "pair", args: [{ prim: "address" }, { prim: "nat" }] }))
      .toBe("0507070a000000160003a1e75d0467d3a3214dc3df1cb40020cb2c7470a600a401");
  });

  it("leaves other addresses to michel-codec", async () => {
    expect((await new LocalPacker().packData({ data: { string: "tz1b62PHgB7NXSsUK6Q6NkQXGEgwWhycE9TE" }, type: { prim: "address" } })).packed)
      .toBe("050a000000160000a97471f456c48b3e467666a54a90c751ebb8e912");
  });

  it("lets the verifier attest a tz4 player's score", () => {
    expect("05" + attestationBytes({ chainId: "NetXdQprcVkpaWU", contract: "KT1SGeq5qgfZ7DaYMK6xuLGhb7QZEh4dXtUX", player: TZ4, score: 1234, expires: 1700000000, round: 1, started: 1700000000 }).slice(2))
      .toBe("05070707070a000000047a06a7700a0000001601c205276a3b71d3f4e2bb5572e39a102c8baf648a00070707070a000000160003a1e75d0467d3a3214dc3df1cb40020cb2c7470a600921307070080c49fd50c070700010080c49fd50c");
  });
});
