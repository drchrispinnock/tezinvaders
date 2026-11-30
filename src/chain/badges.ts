// The badge collection: five FA2 tokens the contract mints when a player's all-time best
// score first reaches each threshold. Ids and thresholds mirror the list PUSHed in
// contract/tezinvaders.tz. The pictures are the game's own sprites rendered to SVG. Explorers
// and wallets (TzKT, Signet) only load token images from ipfs:// or public https URLs, not
// inline data: URIs, so the token metadata points at hosted copies (BADGE_IMAGE_BASE: the
// files contract/scripts/export-badges.ts writes to public/badges/, deployed with the site).
// The panel draws the same SVGs from here as data URIs, with no network round trip.
//
// Imports carry the .ts extension so Node can run the generator on this file directly.

import { BANK, BANK_COLOR, BANK_SHADE, KINDS, SHIP, SHIP_BADGE, bitmapSize, type Bitmap } from "../game/sprites.ts";
import { LOGO_H, LOGO_PATH, LOGO_W } from "../game/logo.ts";

/** Where the hosted badge SVGs live: `${BADGE_IMAGE_BASE}${slug}.svg`, i.e. public/badges/ on the live site. */
export const BADGE_IMAGE_BASE = "https://tezinvaders.xyz/badges/";

export interface Badge {
  readonly id: number;
  /** File name of the hosted image, without extension. */
  readonly slug: string;
  readonly name: string;
  readonly symbol: string;
  readonly threshold: number;
  readonly bitmap: Bitmap;
  readonly color: string;
  /** Colour of the bitmap's 'o' pixels, when it has any. */
  readonly shade: string;
}

export const BADGES: readonly Badge[] = [
  { id: 0, slug: "dollar", name: "Dollar TezInvader", symbol: "TZIUSD", threshold: 1000, bitmap: KINDS.dollar.frames[0], color: KINDS.dollar.color, shade: KINDS.dollar.color },
  { id: 1, slug: "euro", name: "Euro TezInvader", symbol: "TZIEUR", threshold: 3000, bitmap: KINDS.euro.frames[0], color: KINDS.euro.color, shade: KINDS.euro.color },
  { id: 2, slug: "pound", name: "Pound TezInvader", symbol: "TZIGBP", threshold: 5000, bitmap: KINDS.pound.frames[0], color: KINDS.pound.color, shade: KINDS.pound.color },
  { id: 3, slug: "yen", name: "Yen TezInvader", symbol: "TZIJPY", threshold: 8000, bitmap: KINDS.yen.frames[0], color: KINDS.yen.color, shade: KINDS.yen.color },
  { id: 4, slug: "mothership", name: "TezInvaders Mothership", symbol: "TZISHIP", threshold: 12000, bitmap: BANK, color: BANK_COLOR, shade: BANK_SHADE },
];

/** Token 5: minted to each round's winner at settlement (a balance counts rounds won). Not a score badge. */
export const CHAMPION: Badge = { id: 5, slug: "champion", name: "TezInvaders Round Champion", symbol: "TZICHAMP", threshold: 0, bitmap: SHIP, color: "#ffd23f", shade: "#ffffff" };

export const badgeDescription = (b: Badge): string => b.id === CHAMPION.id
  ? "Awarded to the top scorer of a TezInvaders round. One for every round won."
  : `Awarded for scoring ${b.threshold.toLocaleString("en-US")} points in TezInvaders.`;

/** Horizontal runs of `ch` as SVG path commands, offset by (ox, oy). */
function runs(bitmap: Bitmap, ch: string, ox: number, oy: number): string {
  let d = "";
  bitmap.forEach((line, y) => {
    let x = 0;
    while (x < line.length) {
      if (line[x] !== ch) { x++; continue; }
      let end = x;
      while (line[end] === ch) end++;
      d += `M${x + ox} ${y + oy}h${end - x}v1h-${end - x}z`;
      x = end;
    }
  });
  return d;
}

/** The badge as a square SVG: the sprite on a dark field with a 4px margin. */
export function badgeSvg(b: Badge): string {
  const { w, h } = bitmapSize(b.bitmap);
  const box = Math.max(w, h) + 8;
  const ox = Math.floor((box - w) / 2);
  const oy = Math.floor((box - h) / 2);
  const layers = [["#", b.color], ["o", b.shade]] as const;
  const paths = layers.map(([ch, color]) => {
    const d = runs(b.bitmap, ch, ox, oy);
    return d ? `<path fill="${color}" d="${d}"/>` : "";
  }).join("");
  // An intrinsic 512px size: wallets and explorers that rasterise SVGs do so at the declared size and
  // would otherwise draw this tiny pixel grid at a few dozen pixels and scale it up blurred.
  // The Round Champion is the player's cannon in gold, with the ꜩ on its slab as in the game.
  const scale = SHIP_BADGE.h / LOGO_H;
  const mark = b.id === CHAMPION.id
    ? `<path fill="${b.shade}" shape-rendering="geometricPrecision" transform="translate(${ox + SHIP_BADGE.cx - (LOGO_W * scale) / 2} ${oy + SHIP_BADGE.y}) scale(${scale})" d="${LOGO_PATH}"/>`
    : "";
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${box} ${box}" width="512" height="512" shape-rendering="crispEdges">` +
    `<rect width="${box}" height="${box}" fill="#05070f"/>${paths}${mark}</svg>`;
}

export const badgeDataUri = (b: Badge): string => `data:image/svg+xml;base64,${btoa(badgeSvg(b))}`;

export const badgeImageUrl = (b: Badge, base = BADGE_IMAGE_BASE): string => `${base}${b.slug}.svg`;

/** The highest badge reached by `score`, if any. */
export function badgeFor(score: number): Badge | undefined {
  return [...BADGES].reverse().find((b) => score >= b.threshold);
}
