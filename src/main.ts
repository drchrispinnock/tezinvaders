import "./polyfills";
import { DEFAULT_NETWORK, NETWORKS, config, hasContract, networkFromPath, pathFor } from "./chain/config";
import { buyTicket, claimAdvent, doorSeedNumber, endRound, readPlayer, readStorage, setRoundLength, submitScore, type GameStorage } from "./chain/contract";
import { mergeLeader, readAllTime, readChampions, readLeaderboard, readTokenIds, resolveAliases } from "./chain/tzkt";
import { VerifierError, requestAttestation } from "./chain/verifier";
import { ContractMismatch } from "./chain/pin";
import { encodeLog } from "./game/sim";
import { adventDay } from "./chain/advent";
import { SEED_TAG_DAY, SEED_TAG_ROUND, seedFor } from "./chain/seed";
import { BADGES } from "./chain/badges";
import { Wallet } from "./chain/wallet";
import { Game } from "./game/Game";
import { Panel, type PanelState } from "./ui/panel";

const POLL_MS = 20_000;

// The URL names the network (/shadownet, /shadownet/tezosx, …). Anything else goes to the default.
if (!networkFromPath(location.pathname)) {
  location.replace(pathFor(DEFAULT_NETWORK) + location.search + location.hash);
} else if (location.pathname !== config.path) {
  history.replaceState(null, "", config.path + location.search + location.hash);
}

const canvas = document.getElementById("game") as HTMLCanvasElement;
const panelRoot = document.getElementById("panel") as HTMLElement;

const wallet = new Wallet();
const state: PanelState = { address: null, storage: null, scores: [], allTime: [], badges: null, prescribedSeed: null, busy: false, status: "", error: false, pendingScore: null, pendingGame: null, switching: null, tokens: new Set() };

const game = new Game(canvas, (e) => {
  if (e.type === "start") state.pendingScore = null;
  if (e.type === "gameover") {
    state.pendingScore = e.score;
    state.pendingGame = { seed: game.sim.seed, log: encodeLog(game.sim.log) };
  }
  if (e.type === "gameover" || e.type === "start") refreshPanel();
});

// Every game start asks for the chain-prescribed seed, so a late poll or a wallet change cannot leave a stale one.
game.sim.seedProvider = prescribedSeed;

// Dev only: lets the headless probes drive the game.
if (import.meta.env.DEV) (window as unknown as { __game: Game }).__game = game;

// Tezos X (L2) look: an X beside every ꜩ, a gold trim and its own favicon.
const onL2 = config.layer === "l2";
game.layer2 = onL2;
document.body.classList.toggle("l2", onL2);
if (onL2) document.querySelector<HTMLLinkElement>("link[rel=icon]")?.setAttribute("href", `${import.meta.env.BASE_URL}tezos-x.svg`);

function refreshPanel(): void {
  const me = state.address;
  game.staked = Boolean(me && state.badges?.ticket !== null && state.badges?.ticket !== undefined);
  state.prescribedSeed = prescribedSeed();
  panel.render(state);
}

function setStatus(status: string, error = false): void {
  state.status = status;
  state.error = error;
  refreshPanel();
}

/**
 * The seed the chain prescribes for the connected ticket holder's next game: today's Advent seed inside
 * the calendar (one December game counts for the leaderboard and the door), else this round's. A door
 * seed counts for the leaderboard in one round only, so once it has (doorRound is an earlier round) the
 * round seed takes over until midnight. Free play (no wallet, no ticket) keeps random seeds; those games
 * cannot be submitted anyway.
 */
function prescribedSeed(): number | null {
  const me = state.address, st = state.storage, player = state.badges;
  if (!me || !st || !hasContract() || player?.ticket === null || player?.ticket === undefined) return null;
  const day = adventDay(Date.now(), st.adventStart);
  const doorSpent = player.doorRound !== null && player.doorRound !== st.round;
  return day !== null && !doorSpent
    ? seedFor(config.contractAddress, me, doorSeedNumber(st, day), SEED_TAG_DAY)
    : seedFor(config.contractAddress, me, st.round, SEED_TAG_ROUND);
}

/** Thrown by an action to end with a custom (non-error) status line. */
class Status extends Error {}

async function run<T>(label: string, fn: () => Promise<T>): Promise<T | undefined> {
  state.busy = true;
  setStatus(`${label}…`);
  try {
    const result = await fn();
    state.busy = false;
    setStatus(`${label}: done`);
    return result;
  } catch (err) {
    state.busy = false;
    if (err instanceof Status) setStatus(`${label}: done · ${err.message}`);
    else setStatus(`${label} failed: ${describe(err)}`, true);
    return undefined;
  } finally {
    canvas.focus();
  }
}

/** A short, safe description of an error: the contract's FAILWITH code when there is one, else a fixed label (the raw text, which may come from a node or a wallet, goes to the console only). */
function describe(err: unknown): string {
  const msg = err && typeof err === "object" && "message" in err ? String((err as { message: unknown }).message) : String(err);
  const m = /with: \{"string":"([A-Z_]+)"\}/.exec(msg) ?? /"(BAD_FEE|NO_TICKET|NOT_ADMIN|NO_TEZ_ACCEPTED|ROUND_OVER|ROUND_RUNNING|BAD_LENGTH|BAD_PROOF|PROOF_EXPIRED|BAD_SEED|DAY_SEED_USED|IMPLICIT_ONLY|ADVENT_\w+|UNPAYABLE_\w+|FA2_\w+)"/.exec(msg);
  if (m) return m[1]!;
  console.error(err);
  if (/pairing cancelled|aborted|rejected|cancel/i.test(msg)) return "cancelled in the wallet";
  if (err instanceof VerifierError) return err.message;
  if (err instanceof ContractMismatch) return "the node serves a different contract script than this site was built for";
  if (/Failed to fetch|NetworkError|timeout/i.test(msg)) return "network error";
  return "unexpected error (see the console)";
}

/**
 * The chain first (storage, then the player's ticket and seed), then the indexer: TzKT feeds only the
 * tables and the Advent doors, each request has a timeout, and a slow or failing one never holds up
 * the ticket, the prescribed seed or the Submit button.
 */
async function loadStorage(): Promise<GameStorage | null> {
  if (!hasContract()) return null;
  try {
    const storage = await readStorage(wallet.tezos);
    const previous = state.storage;
    // The hall of fame comes from TzKT below; keep the last copy until it answers.
    if (previous) storage.champions = previous.champions;
    state.storage = storage;
    state.badges = state.address ? await readPlayer(wallet.tezos, state.address) : null;
    if (state.error) state.error = false;
  } catch (err) {
    setStatus(`Could not read contract: ${describe(err)}`, true);
    return state.storage;
  }
  refreshPanel();
  const st = state.storage, address = state.address;
  const [scores, allTime, champions, tokens] = await Promise.allSettled([
    readLeaderboard(),
    readAllTime(),
    readChampions(),
    address ? readTokenIds(address) : Promise.resolve(new Set<number>()),
  ]);
  state.scores = mergeLeader(scores.status === "fulfilled" ? scores.value : state.scores, st.leader);
  if (allTime.status === "fulfilled") state.allTime = allTime.value;
  if (champions.status === "fulfilled") st.champions = champions.value;
  if (tokens.status === "fulfilled" && address === state.address) state.tokens = tokens.value;
  refreshPanel();
  void nameAddresses();
  return state.storage;
}

/** Look up TzKT aliases for everyone on the boards (and the player), re-rendering if any are new. */
async function nameAddresses(): Promise<void> {
  const s = state.storage;
  const addresses = [...state.scores.map((e) => e.address), ...state.allTime.map((e) => e.address), ...(s?.champions ?? []).map((c) => c.player)];
  if (state.address) addresses.push(state.address);
  if (await resolveAliases(addresses)) refreshPanel();
}

const panel = new Panel(panelRoot, {
  connect: () => run("Connecting", async () => { state.address = await wallet.connect(); await loadStorage(); }),
  disconnect: () => run("Disconnecting", async () => { await wallet.disconnect(); state.address = null; }),
  buyTicket: () => run("Buying ticket", async () => {
    const fee = state.storage?.entryFee;
    if (fee === undefined) throw new Error("storage not loaded");
    const hash = await buyTicket(wallet.tezos, fee);
    await loadStorage();
    return hash;
  }),
  submitScore: () => run(`Submitting score ${state.pendingScore}`, async () => {
    const score = state.pendingScore, game = state.pendingGame, player = state.address, round = state.storage?.round;
    if (score === null || !game || round === undefined) throw new Error("no score to submit");
    if (!player) throw new Error("not connected");
    setStatus("Verifying the game…");
    const a = await requestAttestation(player, score, game, round);
    setStatus(`Submitting score ${score}…`);
    const hash = await submitScore(wallet.tezos, a.score, a.expires, game.seed, a.proof);
    state.pendingScore = null;
    state.pendingGame = null;
    const before = state.badges?.owned ?? new Set<number>();
    await loadStorage();
    const earned = BADGES.filter((b) => state.badges?.owned.has(b.id) && !before.has(b.id));
    if (earned.length) throw new Status(`Badge earned: ${earned.map((b) => b.name).join(", ")}`);
    return hash;
  }),
  claimAdvent: () => run("Claiming today's door", async () => {
    const score = state.pendingScore, game = state.pendingGame, player = state.address, st = state.storage;
    if (score === null || !game || !st) throw new Error("no game to claim with");
    if (!player) throw new Error("not connected");
    setStatus("Verifying the game…");
    const a = await requestAttestation(player, score, game, st.round);
    setStatus("Claiming today's door…");
    const hash = await claimAdvent(wallet.tezos, a.score, a.expires, game.seed, a.proof);
    const day = adventDay(Date.now(), st.adventStart);
    if (day !== null) state.tokens = new Set([...state.tokens, st.adventToken + day]);
    await loadStorage();
    return hash;
  }),
  endRound: () => run("Ending round", async () => { const hash = await endRound(wallet.tezos); await loadStorage(); return hash; }),
  setRoundLength: (seconds) => run(`Scheduling ${Math.round(seconds / 36) / 100}h rounds`, async () => {
    const hash = await setRoundLength(wallet.tezos, seconds);
    await loadStorage();
    return hash;
  }),
  // Each network is its own page: the wallet and toolkit are bound to one network, so switching
  // navigates to that network's URL at once. The wallet session is not torn down here (that takes
  // seconds); the new page drops a session that belongs to another network (Wallet.restore).
  switchNetwork: (name) => {
    state.busy = true;
    state.switching = NETWORKS[name]?.label ?? name;
    setStatus(`Switching to ${state.switching}…`);
    location.assign(pathFor(name));
  },
});

wallet.onAccountChange = (address) => { state.address = address; state.badges = null; state.tokens = new Set(); refreshPanel(); void loadStorage(); };
refreshPanel();
wallet.restore().then((address) => { state.address = address; return loadStorage(); }).catch(() => undefined);
loadStorage();
setInterval(loadStorage, POLL_MS);
