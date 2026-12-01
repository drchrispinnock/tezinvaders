import "./polyfills";
import { DEFAULT_NETWORK, NETWORKS, config, hasContract, networkFromPath, pathFor } from "./chain/config";
import { claimAdvent, endRound, joinRound, readPlayer, readStorage, setPaused, setRoundLength, submitScore, type GameStorage } from "./chain/contract";
import { mergeLeader, operationStatus, readAllTime, readChampions, readLeaderboard, readTokenIds, resolveAliases } from "./chain/tzkt";
import { VerifierError, requestAttestation, requestChunk, requestGame, type GameTicket } from "./chain/verifier";
import { ContractMismatch } from "./chain/pin";
import { CHUNK_TICKS, encodeLog, roundTicks } from "./game/sim";
import { adventDay } from "./chain/advent";
import { BADGES } from "./chain/badges";
import { Wallet, WrongNetwork } from "./chain/wallet";
import { Game } from "./game/Game";
import { Panel, type PanelState } from "./ui/panel";
import { clearPending, loadPending, savePending } from "./chain/pending";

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
const state: PanelState = { address: null, storage: null, scores: [], allTime: [], badges: null, nextGame: null, busy: false, status: "", error: false, pendingScore: null, pendingGame: null, switching: null, tokens: new Set() };

const browserStore = (): Storage | undefined => { try { return localStorage; } catch { return undefined; } };

/** Bring back the connected player's finished game from before a reload (see pending.ts), unless one is already here. */
function restorePending(): void {
  if (!state.address || state.pendingGame || !hasContract()) return;
  const saved = loadPending(browserStore(), config.chainId, config.contractAddress, state.address);
  if (saved) { state.pendingScore = saved.score; state.pendingGame = saved.game; }
}

/** The ticket of the game being played (null: random seed, free play). */
let playing: GameTicket | null = null;

const game = new Game(canvas, (e) => {
  if (e.type === "start") {
    state.pendingScore = null;
    state.pendingGame = null;
    clearPending(browserStore(), config.chainId, config.contractAddress);
    playing = state.nextGame && game.sim.seed === state.nextGame.seed ? state.nextGame : null;
    void fetchNextGame(true);
  }
  if (e.type === "gameover") {
    state.pendingScore = e.score;
    state.pendingGame = { ticket: playing, log: encodeLog(game.sim.log) };
    // A staked game survives a reload, so its score can still be submitted and its door claimed.
    if (playing && state.address) savePending(browserStore(), config.chainId, config.contractAddress, { player: state.address, score: e.score, game: state.pendingGame });
  }
  if (e.type === "gameover" || e.type === "start") refreshPanel();
});

// Every game start asks for the seed: the verifier's for a ticket holder, so the game can be submitted.
game.sim.seedProvider = nextSeed;

// Dev only: lets the headless probes drive the game.
if (import.meta.env.DEV) (window as unknown as { __game: Game }).__game = game;

// Tezos X (L2) look: an X beside every ꜩ, a gold trim and its own favicon.
const onL2 = config.layer === "l2";
game.layer2 = onL2;
document.body.classList.toggle("l2", onL2);
if (onL2) document.querySelector<HTMLLinkElement>("link[rel=icon]")?.setAttribute("href", `${import.meta.env.BASE_URL}tezos-x.svg`);

function refreshPanel(): void {
  // The gold mark (staked) only for a game that can be submitted: during one, whether it started with the verifier's seed;
  // between games, whether the next one will (a ticket and a seed in hand).
  const inGame = !["intro", "title", "gameover"].includes(game.sim.phase);
  game.staked = inGame ? playing !== null : holdsTicket() && usable(state.nextGame);
  void fetchNextGame();
  panel.render(state);
}

function setStatus(status: string, error = false): void {
  state.status = status;
  state.error = error;
  refreshPanel();
}

const holdsTicket = (): boolean => Boolean(state.address && state.badges?.ticket !== null && state.badges?.ticket !== undefined);

/**
 * A ticket for the round the page shows, recent enough to start a game with (the verifier issues a seed per
 * 5 minutes), before the round's deadline (the game would end at once).
 */
const usable = (t: GameTicket | null): t is GameTicket =>
  t !== null && t.round === state.storage?.round && Date.now() / 1000 - t.started < TICKET_REFRESH_S + 60 && Date.now() / 1000 < t.ends;
const TICKET_REFRESH_S = 240;
let fetching = false;
/** When the last request went out: a refused or failed one is not repeated for RETRY_MS (the verifier limits requests per client). */
let lastFetch = 0;
const RETRY_MS = 30_000;

/**
 * Keep a seed from the verifier ready for the connected ticket holder's next game: game starts are synchronous,
 * so it is fetched ahead, again every few minutes (so `started`, which the verifier times the game from and the
 * Advent door goes by, stays close to the real start), at every game start, and when the round changes.
 */
async function fetchNextGame(force = false): Promise<void> {
  const me = state.address, st = state.storage;
  if (!me || !st || !holdsTicket() || !config.verifierUrl || fetching) return;
  if (!force && usable(state.nextGame) && Date.now() / 1000 - state.nextGame.started < TICKET_REFRESH_S) return;
  if (Date.now() - lastFetch < (force ? 5_000 : RETRY_MS)) return;
  lastFetch = Date.now();
  fetching = true;
  try {
    const ticket = await requestGame(me, st.round);
    if (me === state.address) state.nextGame = ticket;
  } catch (err) {
    console.warn("no game seed from the verifier", err);
  } finally {
    fetching = false;
  }
  refreshPanel();
}

let chunkInFlight = false;
let chunkRetryAt = 0;

/**
 * Keep a staked game supplied with chunk seeds: chunk k can be asked for once the game reaches the start of
 * chunk k - 1, and is needed at the start of chunk k, so a normal connection never makes the game wait
 * (when it does, the game shows WAITING FOR THE VERIFIER until the seed arrives).
 */
async function feedChunks(): Promise<void> {
  const sim = game.sim, ticket = playing, me = state.address;
  if (!ticket || !me || !sim.chunked || sim.phase === "gameover" || chunkInFlight || Date.now() < chunkRetryAt) return;
  let k = 1;
  while (sim.chunkSeeds[k] !== undefined) k++;
  const bound = (k - 1) * CHUNK_TICKS;
  if (sim.log.length < bound) return;
  chunkInFlight = true;
  try {
    const seed = await requestChunk(me, ticket, k, encodeLog(sim.log.slice(0, bound)));
    if (playing === ticket && sim.chunked) sim.chunkSeeds[k] = seed;
  } catch (err) {
    chunkRetryAt = Date.now() + 3_000;
    console.warn(`chunk ${k} seed`, err);
    if (sim.awaitingChunk !== null) setStatus(`Waiting for the verifier: ${describe(err)}`, true);
  } finally {
    chunkInFlight = false;
  }
}
setInterval(() => void feedChunks(), 500);

/**
 * The seed for a game starting now: the verifier's for a ticket holder, with the game's time limit (it ends at
 * the round's deadline), else null (a random seed; free play).
 */
function nextSeed(): { seed: number; limit: number } | null {
  const t = state.nextGame;
  return holdsTicket() && usable(t) ? { seed: t.seed, limit: roundTicks(t.started, t.ends) } : null;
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
    if (typeof result === "string") void checkIndexed(label, result);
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
  const m = /with: \{"string":"([A-Z_]+)"\}/.exec(msg) ?? /"(PAUSED|NOT_PENDING_ADMIN|NO_TICKET|NOT_ADMIN|NO_TEZ_ACCEPTED|ROUND_OVER|ROUND_RUNNING|ROUND_SETTLING|BAD_LENGTH|BAD_PROOF|PROOF_EXPIRED|IMPLICIT_ONLY|ADVENT_\w+|FA2_\w+)"/.exec(msg);
  if (m) return m[1]!;
  console.error(err);
  if (/pairing cancelled|aborted|rejected|cancel/i.test(msg)) return "cancelled in the wallet";
  if (err instanceof VerifierError) return err.message;
  if (err instanceof WrongNetwork) return `your wallet is on another network; switch it to ${err.expected} and connect again`;
  if (err instanceof ContractMismatch) return "the node serves a different contract script than this site was built for";
  if (/Failed to fetch|NetworkError|timeout/i.test(msg)) return "network error";
  return "unexpected error (see the console)";
}

/**
 * The chain first (storage, then the player's ticket), then the indexer: TzKT feeds only the
 * tables and the Advent doors, each request has a timeout, and a slow or failing one never holds up
 * the ticket, the game seed or the Submit button.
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

/**
 * After the node confirmed an operation, ask TzKT too: the page's RPC could report an operation as included
 * that never landed. Says so if TzKT reports it failed, or has still not seen it after half a minute.
 */
async function checkIndexed(label: string, hash: string): Promise<void> {
  const done = `${label}: done`;
  for (const wait of [3_000, 7_000, 20_000]) {
    await new Promise((r) => setTimeout(r, wait));
    const status = await operationStatus(hash);
    if (status === "applied") return;
    if (status === "failed") { if (state.status === done) setStatus(`${label}: TzKT reports operation ${hash.slice(0, 10)}… failed`, true); return; }
  }
  if (state.status === done) setStatus(`${label}: done, though TzKT has not indexed ${hash.slice(0, 10)}… yet`);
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
  joinRound: () => run("Joining the round", async () => {
    const hash = await joinRound(wallet.tezos);
    await loadStorage();
    return hash;
  }),
  submitScore: () => run(`Submitting score ${state.pendingScore}`, async () => {
    const score = state.pendingScore, game = state.pendingGame, player = state.address;
    if (score === null || !game?.ticket) throw new Error("no score to submit");
    if (!player) throw new Error("not connected");
    setStatus("Verifying the game…");
    const a = await requestAttestation(player, score, game);
    setStatus(`Submitting score ${score}…`);
    const hash = await submitScore(wallet.tezos, a.score, a.expires, game.ticket!.started, a.proof);
    // The game stays pending: its Advent door can still be claimed with it. The Submit button goes by itself,
    // since the score is no longer above the one on chain.
    const before = state.badges?.owned ?? new Set<number>();
    await loadStorage();
    const earned = BADGES.filter((b) => state.badges?.owned.has(b.id) && !before.has(b.id));
    if (earned.length) throw new Status(`Badge earned: ${earned.map((b) => b.name).join(", ")}`);
    return hash;
  }),
  claimAdvent: () => run("Claiming the door", async () => {
    const score = state.pendingScore, game = state.pendingGame, player = state.address, st = state.storage;
    if (score === null || !game?.ticket || !st) throw new Error("no game to claim with");
    if (!player) throw new Error("not connected");
    setStatus("Verifying the game…");
    const a = await requestAttestation(player, score, game);
    setStatus("Claiming the door…");
    const hash = await claimAdvent(wallet.tezos, a.score, a.expires, game.ticket.started, a.proof);
    // The door is the day the game's seed was issued.
    const day = adventDay(game.ticket.started * 1000, st.adventStart);
    if (day !== null) state.tokens = new Set([...state.tokens, st.adventToken + day]);
    await loadStorage();
    return hash;
  }),
  endRound: () => run("Ending round", async () => { const hash = await endRound(wallet.tezos); await loadStorage(); return hash; }),
  setPaused: (paused) => run(paused ? "Pausing the game" : "Resuming the game", async () => { const hash = await setPaused(wallet.tezos, paused); await loadStorage(); return hash; }),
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

wallet.onAccountChange = (address) => { state.address = address; restorePending(); state.badges = null; state.tokens = new Set(); state.nextGame = null; lastFetch = 0; refreshPanel(); void loadStorage(); };
refreshPanel();
wallet.restore().then((address) => { state.address = address; restorePending(); return loadStorage(); }).catch(() => undefined);
loadStorage();
setInterval(loadStorage, POLL_MS);
