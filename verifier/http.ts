// HTTP handling shared by the plain Node server and the Lambda handler:
//   POST /game    GameRequest   -> GameTicket (the seed for a ticket holder's next game)
//   POST /chunk   ChunkRequest  -> { chunk, seed } (the next 15 s of a staked game's randomness, during play)
//   POST /attest  AttestRequest -> Attestation (a replayed game's signed score)
//   GET  /key                   -> the public keys and the simulation fingerprint
// Errors answer { error }. Both POSTs count against a per-client limit first (Limiter), so one caller
// cannot occupy the verifier's few concurrent executions.

import networks from "../src/chain/networks.json" with { type: "json" };
import { ClaimError, attest, issueChunk, issueGame, verifierPublicKey, type AttestRequest, type ChunkRequest, type GameRequest, type KnownNetwork } from "./attest.ts";
import { simFingerprint } from "../src/game/fingerprint.ts";

/** The contracts the verifier attests for: every configured network with an address. */
const KNOWN: readonly KnownNetwork[] = (networks.networks as KnownNetwork[]).filter((n) => n.contractAddress);

export const MAX_BODY_BYTES = 4 * 1024 * 1024;

export interface HttpResult { status: number; body: string }

export const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Content-Type": "application/json",
};

/**
 * Signing keys: VERIFIER_SECRET_KEY by default, and VERIFIER_SECRET_KEY_<chainId> for a chain that needs
 * its own (Quantumnet rejects ed25519 keys in contracts, so its contract holds an ML-DSA-44 mdpk).
 */
export interface VerifierKeys { default: string; byChain: Record<string, string> }

export const keyFor = (keys: VerifierKeys, chainId: string): string => keys.byChain[chainId] ?? keys.default;

/** Requests one client may make per minute (game seeds, chunk seeds every 15 s of play, attestations). */
export const REQUESTS_PER_MINUTE = 60;
/**
 * Times one chunk of one game may be asked for per hour: enough for retries, too few to try many
 * alternative histories and pick the friendliest future.
 */
export const ASKS_PER_CHUNK = 3;

/** Counts requests per key in fixed windows of `windowS` seconds; false once the key is over `limit`. */
export interface Limiter { take(key: string, limit: number, windowS?: number): Promise<boolean> }

/** In-process limiter for the plain server (one process sees every request). */
export class MemoryLimiter implements Limiter {
  private counts = new Map<string, { n: number; until: number }>();
  async take(key: string, limit: number, windowS = 60): Promise<boolean> {
    const now = Date.now(), window = Math.floor(now / 1000 / windowS);
    const k = `${key}#${windowS}#${window}`;
    const entry = this.counts.get(k) ?? { n: 0, until: (window + 1) * windowS * 1000 };
    entry.n++;
    this.counts.set(k, entry);
    if (this.counts.size > 10_000) for (const [key2, e] of this.counts) if (e.until < now) this.counts.delete(key2);
    return entry.n <= limit;
  }
}

/** The limiter's key for a client address: IPv4 as is, IPv6 by its /64, which one subscriber usually holds whole. */
export function clientKey(ip: string): string {
  if (!ip.includes(":")) return `ip:${ip}`;
  const [head, tail = ""] = ip.split("::");
  const left = head ? head.split(":") : [], right = tail ? tail.split(":") : [];
  const full = ip.includes("::") ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right] : left;
  return `ip6:${full.slice(0, 4).map((g) => g.toLowerCase().replace(/^0+(?=.)/, "")).join(":")}`;
}

export interface Client { ip: string; limiter: Limiter }

const error = (status: number, message: string): HttpResult => ({ status, body: JSON.stringify({ error: message }) });

export async function handle(method: string, path: string, body: string, keys: VerifierKeys, client?: Client): Promise<HttpResult> {
  if (method === "OPTIONS") return { status: 204, body: "" };
  if (method === "GET" && (path === "/" || path === "/key")) {
    const verifiers: Record<string, string> = { default: await verifierPublicKey(keys.default) };
    for (const [chain, key] of Object.entries(keys.byChain)) verifiers[chain] = await verifierPublicKey(key);
    // sim: the fingerprint of the simulation this verifier replays with; the site compares it with its own.
    return { status: 200, body: JSON.stringify({ verifier: verifiers.default, verifiers, sim: simFingerprint() }) };
  }
  if (method !== "POST" || (path !== "/attest" && path !== "/game" && path !== "/chunk")) return error(404, "not found");
  if (body.length > MAX_BODY_BYTES) return error(413, "request too large");
  if (client && !(await client.limiter.take(clientKey(client.ip), REQUESTS_PER_MINUTE))) return error(429, "too many requests");
  let req: AttestRequest & GameRequest & ChunkRequest;
  try { req = JSON.parse(body) as AttestRequest & GameRequest & ChunkRequest; } catch { return error(400, "bad JSON"); }
  if (typeof req !== "object" || req === null || typeof req.chainId !== "string") return error(400, "bad request");
  const eligibility = { networks: KNOWN, fetchFn: fetch };
  try {
    const key = keyFor(keys, req.chainId);
    if (path === "/chunk" && client && !(await client.limiter.take(`chunk:${String(req.tag).slice(0, 32)}:${Number(req.chunk) | 0}`, ASKS_PER_CHUNK, 3600))) return error(429, "too many requests for this chunk");
    const result = path === "/game" ? await issueGame(key, req, Date.now(), eligibility)
      : path === "/chunk" ? issueChunk(key, req, Date.now())
      : await attest(key, req, Date.now(), eligibility);
    return { status: 200, body: JSON.stringify(result) };
  } catch (e) {
    if (e instanceof ClaimError) return error(422, e.message);
    console.error(e);
    return error(500, "verifier error");
  }
}

const SECRET_KEY = /^(edsk|mdsk)[1-9A-HJ-NP-Za-km-z]{50,6000}$/;

/** Keys from a JSON document `{ "default": "edsk…", "byChain": { "NetX…": "mdsk…" } }` (the Secrets Manager secret). */
export function keysFromJson(text: string): VerifierKeys {
  const doc = JSON.parse(text) as Partial<VerifierKeys>;
  if (typeof doc.default !== "string" || !SECRET_KEY.test(doc.default)) throw new Error("the secret needs a default edsk");
  const byChain: Record<string, string> = {};
  for (const [chain, key] of Object.entries(doc.byChain ?? {})) {
    if (/^Net[1-9A-HJ-NP-Za-km-z]{12}$/.test(chain) && typeof key === "string" && SECRET_KEY.test(key)) byChain[chain] = key;
  }
  return { default: doc.default, byChain };
}

export function keysFromEnv(env: NodeJS.ProcessEnv = process.env): VerifierKeys {
  const key = env.VERIFIER_SECRET_KEY;
  if (!key || !SECRET_KEY.test(key)) throw new Error("set VERIFIER_SECRET_KEY to the verifier secret key, edsk… (node verifier/keygen.ts makes one)");
  const byChain: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    const m = /^VERIFIER_SECRET_KEY_(Net[1-9A-HJ-NP-Za-km-z]{12})$/.exec(name);
    if (m && value && SECRET_KEY.test(value)) byChain[m[1]!] = value;
  }
  return { default: key, byChain };
}
