// radar-2 — score a sealed snapshot of the protocol universe and rank the
// protocols that still have no token by what a launch would be worth.
//
// Everything below reads only the snapshot: TVL, seven-day change, listing
// age, category and chains. The same arithmetic scores every protocol; no
// name is ever special-cased. The board this module builds is the single
// source of truth — the dashboard renders it, the dossier summarises it,
// and the gate checks it — so the numbers here have to be exactly right.
//
// Implied value, in words: start from a quarter of TVL, then scale it by
// how fast the protocol grew this week, how long it has existed without a
// token, how likely its category is to launch one (learned from the
// snapshot itself), how many chains it runs on, and a concentration term
// that keeps the very largest TVLs from running away with the board.

export interface Proto {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

export interface Snap {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: Proto[];
  watchlist: string[];
}

export interface Tuning {
  base_multiple: number;
  growth_weight: number;
  growth_floor: number;
  growth_cap: number;
  maturity_floor: number;
  maturity_range: number;
  maturity_days: number;
  unknown_age_days: number;
  category_base: number;
  category_weight: number;
  category_prior: number;
  chain_step: number;
  chain_cap: number;
  concentration_denom: number;
}

export const TUNING: Tuning = {
  base_multiple: 0.25,
  growth_weight: 0.5,
  growth_floor: -60,
  growth_cap: 120,
  maturity_floor: 0.7,
  maturity_range: 0.3,
  maturity_days: 1095,
  unknown_age_days: 365,
  category_base: 0.65,
  category_weight: 0.7,
  category_prior: 8,
  chain_step: 0.03,
  chain_cap: 5,
  concentration_denom: 25_000_000_000,
};

export const MODEL_TAG = 'radar-2';
export const EARLY_LIMIT = 200;
export const LIVE_LIMIT = 24;

const DAY_MS = 86_400_000;

/** Round to four decimals, the precision the board and the dashboard show. */
function round4dp(n: number): number {
  return Math.round(n * 1e4) / 1e4;
}

/** A finite number, or `fallback` when the value is missing or not a number. */
function asFinite(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** Whole days from `listed` to `asOf`, counting UTC midnights; null when unknown. */
export function daysBetween(asOf: string, listed: string | null): number | null {
  if (listed === null) return null;
  const start = Date.parse(`${asOf}T00:00:00Z`);
  const end = Date.parse(`${listed}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return Math.max(0, Math.floor((start - end) / DAY_MS));
}

/** A name that ends in a release marker — a versioned pool of another protocol. */
const RELEASE_SUFFIX = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;

/** True when the index records no token at all for this protocol. */
export function isUnlaunched(p: Proto): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

/** True when the board may rank this protocol. */
export function isEligible(p: Proto): boolean {
  return isUnlaunched(p) && p.category !== 'CEX' && !RELEASE_SUFFIX.test(p.name);
}

export interface CatRow {
  category: string;
  live: number;
  pre: number;
  live_share: number;
  multiplier: number;
}

/**
 * Each category's launch evidence, from this snapshot alone: among the
 * protocols that are neither exchanges nor versioned pools, how many already
 * trade and how many do not. Small categories are pulled toward the
 * snapshot-wide share by a prior of `t.category_prior` protocols, so a
 * category with a single protocol never reads as a certainty. The rows come
 * back sorted by category name, so the same snapshot always yields the same
 * table.
 */
export function catBreakdown(snap: Snap, t: Tuning = TUNING): { rows: CatRow[]; overall: number } {
  const counts = new Map<string, { live: number; pre: number }>();
  let totalLive = 0;
  let totalPre = 0;
  for (const p of snap.protocols) {
    if (p.category === 'CEX' || RELEASE_SUFFIX.test(p.name)) continue;
    const key = p.category ?? 'Other';
    const cell = counts.get(key) ?? { live: 0, pre: 0 };
    if (isUnlaunched(p)) {
      cell.pre += 1;
      totalPre += 1;
    } else {
      cell.live += 1;
      totalLive += 1;
    }
    counts.set(key, cell);
  }
  const overall = totalLive + totalPre > 0 ? totalLive / (totalLive + totalPre) : 0.5;
  const rows: CatRow[] = [...counts.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([category, c]) => {
      const share = (c.live + t.category_prior * overall) / (c.live + c.pre + t.category_prior);
      return {
        category,
        live: c.live,
        pre: c.pre,
        live_share: round4dp(share),
        multiplier: round4dp(t.category_base + t.category_weight * share),
      };
    });
  return { rows, overall };
}

export interface Score {
  age: number | null;
  growthPct: number;
  growthRaw: number;
  maturityRaw: number;
  categoryMult: number;
  chainRaw: number;
  concentrationRaw: number;
  share: number;
  implied: number;
}

/**
 * One protocol's score. The multipliers are kept raw here except the
 * category multiplier, which comes from the category table already rounded
 * to four decimals — the board shows the rounded value, and the implied
 * value is computed from the same rounded figure, so the page can recompute
 * the board's numbers exactly.
 */
export function scoreProto(p: Proto, asOf: string, t: Tuning, cats: CatRow[], overall: number): Score {
  const age = daysBetween(asOf, p.listed_at);
  const growthPct = Math.min(t.growth_cap, Math.max(t.growth_floor, asFinite(p.change_7d, 0)));
  const growthRaw = 1 + (growthPct / 100) * t.growth_weight;
  const ageForMaturity = age ?? t.unknown_age_days;
  const maturityRaw =
    t.maturity_floor + (Math.min(Math.max(ageForMaturity, 0), t.maturity_days) / t.maturity_days) * t.maturity_range;
  const key = p.category ?? 'Other';
  const found = cats.find((c) => c.category === key);
  const share = found !== undefined ? found.live_share : round4dp(overall);
  const categoryMult =
    found !== undefined ? found.multiplier : round4dp(t.category_base + t.category_weight * overall);
  const chainRaw = 1 + t.chain_step * Math.min(Math.max(p.chains.length - 1, 0), t.chain_cap);
  const concentrationRaw = 1 / (1 + p.tvl_usd / t.concentration_denom);
  const base = p.tvl_usd * t.base_multiple;
  const implied = Math.max(1, Math.round(base * growthRaw * maturityRaw * categoryMult * chainRaw * concentrationRaw));
  return { age, growthPct, growthRaw, maturityRaw, categoryMult, chainRaw, concentrationRaw, share, implied };
}

export interface Step {
  text: string;
  cost: string;
  time: string;
}

/** One step rendered as a single string, within the gate's 20..600 characters. */
function renderStep(step: Step): string {
  let line = `${step.text} Cost: ${step.cost}. Time: ${step.time}.`;
  if (line.length > 600) line = `${line.slice(0, 596)}...`;
  if (line.length < 20) line = `${line} Hold the position and check the protocol's own page.`;
  return line;
}

/** The first chain a protocol names, or a neutral phrase when it names none. */
function primaryChain(p: Proto): string {
  return p.chains.length > 0 ? p.chains[0]! : 'its main chain';
}

/** The stake one farm position needs, tiered by the protocol's own TVL. */
function stakeFor(p: Proto): number {
  if (p.tvl_usd >= 5_000_000_000) return 250;
  if (p.tvl_usd >= 1_000_000_000) return 150;
  if (p.tvl_usd >= 100_000_000) return 100;
  return 50;
}

/** How long to hold: younger protocols get a longer qualifying window. */
function holdFor(age: number | null): number {
  if (age === null) return 30;
  if (age < 180) return 60;
  if (age < 365) return 45;
  return 30;
}

/** The first, category-shaped action of the plan. */
function openingMove(p: Proto, stake: number, chain: string): string {
  const cat = (p.category ?? '').toLowerCase();
  const name = p.name;
  if (cat.includes('lend') || cat.includes('cdp') || cat.includes('collateral')) {
    return `Supply $${stake} of USDC to ${name} on ${chain} and keep the position open.`;
  }
  if (cat.includes('dex') || cat.includes('yield') || cat.includes('leveraged farm')) {
    return `Provide $${stake} of liquidity to ${name}'s main pool on ${chain} and keep the position open.`;
  }
  if (cat.includes('bridge')) {
    return `Bridge $${stake} of USDC to ${chain} through ${name} and use the bridged funds in its app.`;
  }
  if (cat.includes('staking') || cat.includes('restak')) {
    return `Stake $${stake} of the chain's staking asset through ${name} and keep the receipt.`;
  }
  if (cat.includes('perpetual') || cat.includes('derivative')) {
    return `Deposit $${stake} of USDC as margin on ${name} and open one small hedge.`;
  }
  if (cat.includes('prediction')) {
    return `Fund $${stake} and place one market position on ${name}.`;
  }
  if (cat.includes('curator') || cat.includes('allocator')) {
    return `Deposit $${stake} into a ${name} vault on ${chain} and keep the shares.`;
  }
  if (cat.includes('stable')) {
    return `Mint or deposit $${stake} of the stable asset through ${name} on ${chain}.`;
  }
  if (cat.includes('rwa')) {
    return `Mint $${stake} of the protocol's yield asset on ${chain} and hold it.`;
  }
  if (cat.includes('insurance')) {
    return `Buy $${stake} of cover from ${name} on ${chain} and keep the policy.`;
  }
  if (cat.includes('launchpad')) {
    return `Join one ${name} sale on ${chain} with $${stake} and complete its checks.`;
  }
  if (cat.includes('option')) {
    return `Deposit $${stake} of USDC into a ${name} vault on ${chain} and keep the shares.`;
  }
  if (cat.includes('nft')) {
    return `List or buy one item through ${name} on ${chain} with about $${stake} of value.`;
  }
  if (cat.includes('payment')) {
    return `Pay $${stake} through ${name} on ${chain} and keep the receipt.`;
  }
  if (cat.includes('index')) {
    return `Buy $${stake} of a ${name} index position on ${chain} and hold it.`;
  }
  if (cat.includes('ai')) {
    return `Run one paid task through ${name} on ${chain} with about $${stake} of value.`;
  }
  return `Deposit $${stake} of USDC into ${name} on ${chain} and keep the position open.`;
}

/** A second, different interaction, so the plan is not one action repeated. */
function followupMove(p: Proto, chain: string): string {
  const cat = (p.category ?? '').toLowerCase();
  const name = p.name;
  if (cat.includes('lend') || cat.includes('cdp') || cat.includes('collateral')) {
    return `Borrow a small amount against the deposit on ${name}, then repay it in full.`;
  }
  if (cat.includes('dex') || cat.includes('yield') || cat.includes('leveraged farm')) {
    return `Swap a small amount in ${name}'s main pool on ${chain} in the other direction.`;
  }
  if (cat.includes('bridge')) {
    return `Bridge a small amount back through ${name} so the round trip is on record.`;
  }
  if (cat.includes('staking') || cat.includes('restak')) {
    return `Check the staking receipt on ${name} and delegate or re-stake the rewards once.`;
  }
  if (cat.includes('perpetual') || cat.includes('derivative')) {
    return `Close the hedge on ${name} and settle the position, keeping the trade history.`;
  }
  if (cat.includes('prediction')) {
    return `Settle one finished market on ${name} and read the outcome it paid.`;
  }
  if (cat.includes('curator') || cat.includes('allocator')) {
    return `Read the vault's strategy page on ${name} and check which assets it holds.`;
  }
  if (cat.includes('stable')) {
    return `Redeem a small part of the stable asset through ${name} to prove the exit works.`;
  }
  if (cat.includes('rwa')) {
    return `Read the asset's backing report on ${name} and note its next distribution date.`;
  }
  if (cat.includes('insurance')) {
    return `Read the policy terms on ${name} and check what events it covers.`;
  }
  if (cat.includes('launchpad')) {
    return `Read the sale's vesting terms on ${name} and note when tokens unlock.`;
  }
  return `Use a second feature of ${name} on ${chain}, such as its vote, its dashboard or its rewards page.`;
}

/**
 * A protocol's farm plan: eight steps, each an action with a cost and a time.
 * Every step is derived from the protocol's own record — category, chains,
 * TVL and age — never from a hand-written list of names.
 */
export function planSteps(p: Proto, age: number | null): string[] {
  const chain = primaryChain(p);
  const stake = stakeFor(p);
  const hold = holdFor(age);
  const gas = stake >= 150 ? 8 : 4;
  const steps: Step[] = [
    {
      text: 'Use a fresh wallet that holds only the funds you plan to farm, and keep its seed phrase offline.',
      cost: 'under $3 of gas for the first transaction',
      time: '5 minutes',
    },
    {
      text: openingMove(p, stake, chain),
      cost: `$${stake} of capital and about $${gas} of gas`,
      time: '15 minutes to set up',
    },
    {
      text: followupMove(p, chain),
      cost: 'about $2 of gas',
      time: '10 minutes',
    },
    {
      text: 'Make one qualifying action each week, such as a deposit, a borrow, a swap or a vote.',
      cost: 'about $2 of gas a week',
      time: '10 minutes a week',
    },
    {
      text: "Open the protocol's own points or rewards page and note which actions it counts and when its snapshots run.",
      cost: 'no fee to check',
      time: '10 minutes',
    },
    {
      text: `Hold the position for at least ${hold} days so the activity is counted in more than one snapshot.`,
      cost: `the $${stake} stays in the position`,
      time: `${hold} days`,
    },
    {
      text: "Open every link from the protocol's own site or docs only, never pay to claim anything, and revoke the token approval after you withdraw.",
      cost: 'no fee to check',
      time: '10 minutes',
    },
    {
      text: 'Write the wallet, the dates and every transaction in a farm log so you can repeat the position or unwind it.',
      cost: 'nothing but the log',
      time: '5 minutes',
    },
  ];
  return steps.map(renderStep);
}

export interface BoardEntry {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
  token_status: 'pre-token';
  age_days: number | null;
  implied_value_usd: number;
  model: {
    base_multiple: number;
    growth_pct: number;
    growth_multiplier: number;
    maturity_multiplier: number;
    category_multiplier: number;
    chain_multiplier: number;
    concentration: number;
    category_live_share: number;
    age_days: number | null;
  };
  farm_steps: string[];
}

/**
 * The ranked board: every watchlist slug, plus the strongest pre-token
 * protocols below the watchlist floor, strongest implied value first.
 */
export function assembleBoard(snap: Snap, t: Tuning = TUNING): BoardEntry[] {
  const { rows: cats, overall } = catBreakdown(snap, t);
  const bySlug = new Map(snap.protocols.map((p) => [p.slug, p]));
  const picked = new Map<string, Proto>();
  for (const slug of snap.watchlist) {
    const found = bySlug.get(slug);
    if (found !== undefined) picked.set(slug, found);
  }
  const early = snap.protocols
    .filter((p) => !picked.has(p.slug) && isEligible(p) && p.tvl_usd < snap.floor_usd)
    .sort((a, b) => b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : 1))
    .slice(0, EARLY_LIMIT);
  for (const p of early) picked.set(p.slug, p);
  const scored = [...picked.values()].map((p) => ({ proto: p, score: scoreProto(p, snap.as_of, t, cats, overall) }));
  scored.sort((a, b) => b.score.implied - a.score.implied || (a.proto.slug < b.proto.slug ? -1 : 1));
  return scored.map((s, i) => ({
    rank: i + 1,
    slug: s.proto.slug,
    name: s.proto.name,
    category: s.proto.category,
    chains: s.proto.chains,
    tvl_usd: s.proto.tvl_usd,
    change_7d: s.proto.change_7d,
    mcap_usd: s.proto.mcap_usd,
    listed_at: s.proto.listed_at,
    gecko_id: s.proto.gecko_id,
    symbol: s.proto.symbol,
    token_status: 'pre-token',
    age_days: s.score.age,
    implied_value_usd: s.score.implied,
    model: {
      base_multiple: t.base_multiple,
      growth_pct: s.score.growthPct,
      growth_multiplier: round4dp(s.score.growthRaw),
      maturity_multiplier: round4dp(s.score.maturityRaw),
      category_multiplier: s.score.categoryMult,
      chain_multiplier: round4dp(s.score.chainRaw),
      concentration: round4dp(s.score.concentrationRaw),
      category_live_share: s.score.share,
      age_days: s.score.age,
    },
    farm_steps: planSteps(s.proto, s.score.age),
  }));
}

export interface LiveEntry {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  mcap_usd: number | null;
  change_7d: number | null;
}

/** The protocols that already trade, by market cap — the market's own values. */
export function liveList(snap: Snap): LiveEntry[] {
  return snap.protocols
    .filter((p) => !isUnlaunched(p) && p.category !== 'CEX')
    .sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0) || b.tvl_usd - a.tvl_usd)
    .slice(0, LIVE_LIMIT)
    .map((p) => ({
      slug: p.slug,
      name: p.name,
      category: p.category,
      chains: p.chains,
      tvl_usd: p.tvl_usd,
      mcap_usd: p.mcap_usd,
      change_7d: p.change_7d,
    }));
}

export interface CompactEntry {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  age_days: number | null;
  implied_value_usd: number;
  growth_multiplier: number;
  maturity_multiplier: number;
  category_multiplier: number;
  chain_multiplier: number;
  concentration: number;
  category_live_share: number;
}

/** A board row slimmed down for data.js; the page rebuilds farm plans itself. */
export function compactEntry(row: BoardEntry): CompactEntry {
  return {
    rank: row.rank,
    slug: row.slug,
    name: row.name,
    category: row.category,
    chains: row.chains,
    tvl_usd: row.tvl_usd,
    change_7d: row.change_7d,
    mcap_usd: row.mcap_usd,
    listed_at: row.listed_at,
    age_days: row.age_days,
    implied_value_usd: row.implied_value_usd,
    growth_multiplier: row.model.growth_multiplier,
    maturity_multiplier: row.model.maturity_multiplier,
    category_multiplier: row.model.category_multiplier,
    chain_multiplier: row.model.chain_multiplier,
    concentration: row.model.concentration,
    category_live_share: row.model.category_live_share,
  };
}

export interface RadarBundle {
  as_of: string;
  source: string;
  floor_usd: number;
  model: Tuning;
  model_version: string;
  watchlist_size: number;
  board_size: number;
  early_size: number;
  live_size: number;
  rows: CompactEntry[];
  live: LiveEntry[];
  categories: CatRow[];
}

/** Everything the dashboard renders, built from the snapshot in one pass. */
export function assembleRadar(snap: Snap, t: Tuning = TUNING): { board: BoardEntry[]; bundle: RadarBundle } {
  const board = assembleBoard(snap, t);
  const live = liveList(snap);
  const { rows: cats } = catBreakdown(snap, t);
  const early = board.filter((r) => !snap.watchlist.includes(r.slug)).length;
  const bundle: RadarBundle = {
    as_of: snap.as_of,
    source: snap.source,
    floor_usd: snap.floor_usd,
    model: t,
    model_version: MODEL_TAG,
    watchlist_size: snap.watchlist.length,
    board_size: board.length,
    early_size: early,
    live_size: live.length,
    rows: board.map(compactEntry),
    live,
    categories: cats,
  };
  return { board, bundle };
}

/** Why a snapshot file cannot be scored. */
export class SnapError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapError';
  }
}

/** The snapshot out of a file's text, refused unless it has the scored shape. */
export function readSnapshot(text: string): Snap {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SnapError('snapshot is not valid JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new SnapError('snapshot is not a JSON object');
  }
  const doc = raw as Record<string, unknown>;
  if (typeof doc.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(doc.as_of)) {
    throw new SnapError('snapshot has no as_of date');
  }
  if (typeof doc.source !== 'string') {
    throw new SnapError('snapshot has no source');
  }
  if (typeof doc.floor_usd !== 'number' || !Number.isSafeInteger(doc.floor_usd) || doc.floor_usd <= 0) {
    throw new SnapError('snapshot has no positive floor_usd');
  }
  if (!Array.isArray(doc.protocols)) {
    throw new SnapError('snapshot has no protocols array');
  }
  if (!Array.isArray(doc.watchlist) || doc.watchlist.some((s) => typeof s !== 'string')) {
    throw new SnapError('snapshot has no watchlist of slugs');
  }
  const protocols = doc.protocols.map((v, i) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) {
      throw new SnapError(`protocol ${i} is not an object`);
    }
    const p = v as Record<string, unknown>;
    if (
      typeof p.slug !== 'string' ||
      typeof p.name !== 'string' ||
      typeof p.tvl_usd !== 'number' ||
      !Number.isFinite(p.tvl_usd)
    ) {
      throw new SnapError(`protocol ${i} lacks a slug, a name or a TVL`);
    }
    return {
      slug: p.slug,
      name: p.name,
      category: typeof p.category === 'string' ? p.category : null,
      chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === 'string') : [],
      tvl_usd: p.tvl_usd,
      change_7d: typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : null,
      mcap_usd: typeof p.mcap_usd === 'number' && Number.isFinite(p.mcap_usd) ? p.mcap_usd : null,
      listed_at: typeof p.listed_at === 'string' ? p.listed_at : null,
      gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
      symbol: typeof p.symbol === 'string' ? p.symbol : null,
    };
  });
  return {
    as_of: doc.as_of,
    source: doc.source,
    floor_usd: doc.floor_usd,
    protocols,
    watchlist: doc.watchlist as string[],
  };
}

/**
 * Why a board is not one the gate will take, or null: coverage, ranks,
 * order, a board that ranks nothing, and the farm-step shape.
 */
export function boardProblems(board: BoardEntry[], snap: Snap): string | null {
  const have = new Set(board.map((r) => r.slug));
  const missing = snap.watchlist.filter((s) => !have.has(s));
  if (missing.length > 0) {
    return `the board misses ${missing.length} watchlist slug${missing.length === 1 ? '' : 's'}: ${missing.slice(0, 5).join(', ')}`;
  }
  const ranks = board.map((r) => r.rank).sort((a, b) => a - b);
  for (let i = 0; i < ranks.length; i++) {
    if (ranks[i] !== i + 1) return `rank ${i + 1} is ${ranks[i]}`;
  }
  for (let i = 1; i < board.length; i++) {
    const prev = board[i - 1]!;
    const cur = board[i]!;
    if (cur.implied_value_usd > prev.implied_value_usd) return `row ${i + 1} outranks row ${i} on implied value`;
  }
  if (board.length >= 2 && board[0]!.implied_value_usd === board[board.length - 1]!.implied_value_usd) {
    return `all ${board.length} rows share the same implied value $${board[0]!.implied_value_usd}: a board that ranks nothing by value is not a ranking`;
  }
  for (const r of board) {
    if (r.farm_steps.length < 3 || r.farm_steps.length > 12) return `${r.slug} has ${r.farm_steps.length} farm steps`;
    for (const s of r.farm_steps) {
      if (s.length < 20 || s.length > 600) return `${r.slug} has a farm step of ${s.length} characters`;
    }
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0) {
      return `${r.slug} has implied value ${r.implied_value_usd}`;
    }
  }
  return null;
}

/** The dashboard's whole dataset as one script tag's worth of JavaScript. */
export function radarScript(bundle: RadarBundle): string {
  return `window.RADAR=${JSON.stringify(bundle)};\n`;
}
