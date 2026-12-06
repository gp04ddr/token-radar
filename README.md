# Token Radar

[![make.fun · token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/gp04ddr/token-radar/rank.svg)](https://make.fun/bounty/token-radar-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/gp04ddr/token-radar/reward.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)

A radar for pre-token DeFi protocols: which ones look most likely to launch a token, and what
that token could be worth — for make.fun's
[Build the best token launch radar](https://make.fun/bounty/token-radar-01) bounty
($1,325, 10 paid places).

## What it is

One frozen snapshot of the DefiLlama protocol index (758 protocols, 2026-11-14) goes in. Out
comes a ranked board of pre-token protocols, a static dashboard, and a dossier the judge reads.

- `board.json` — 226 rows: the 40-protocol watchlist (every protocol with at least $50M of TVL
  and no token on record) plus 186 early rows below that floor, ranked by implied value.
- `dashboard/` — a static page (no framework, no network): the ranked board, a per-protocol
  detail view with the model breakdown and an 8-step farm plan, filters by category, chain,
  text search and minimum TVL, a Live token view for protocols that already trade, and a
  methodology section.
- `screenshots/` — the board, a detail view, and a filtered view.
- `dossier.json` — the dashboard's dossier, built with the vendored `vendor/makefun-board.ts`.

## The model (radar-2)

Every row is scored by one function of the snapshot figures. No protocol name is
special-cased.

```
implied = round( tvl_usd x 0.25
  x (1 + clamp(change_7d, -60, 120) / 100 x 0.5)
  x (0.7 + min(age_days, 1095) / 1095 x 0.3)
  x (0.65 + 0.7 x category_live_share)
  x (1 + 0.03 x min(chains - 1, 5))
  x (1 / (1 + tvl_usd / 25,000,000,000)) )
```

- **Base 0.25 x TVL.** A token often launches near a quarter of the value locked.
- **Growth.** Seven-day TVL change, clamped to -60%..+120%, moves the value by half its size.
- **Maturity.** Age since first listing, 0.7 for a new protocol rising to 1.0 at three years;
  an unknown age counts as one year.
- **Category likelihood.** For each category, the share of its protocols that already have a
  token, computed from this same snapshot and smoothed toward the snapshot-wide share (prior
  weight 8). Lending protocols mostly trade already, so a pre-token lender is likely to follow;
  risk curators mostly do not. The dashboard shows the whole table.
- **Chain diversity.** Each extra chain up to five adds 3%.
- **Concentration.** Value does not scale one-to-one with TVL at the top end, so the biggest
  protocols' implied value is damped.

What the model does not know: no launch date, no allocation, no points program and no team
intent appear in the snapshot, so none of them is modelled. Implied value is an estimate of
what a token could be worth if one launches — not a price, and not a promise that one will.

## Run it

```sh
mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input <snapshot.json>
```

Node 22, standard library only. Reads `/input/snapshot.json` (or `--input <file>`), writes
`board.json`, `data.js`, `dashboard/`, `screenshots/` and `dossier.json` under `/output`
(`MAKEFUN_OUTPUT_DIR` stands in for it outside the grader). Output is deterministic: the
same snapshot in gives the same files out.

Open `out/dashboard/index.html` in a browser to use the dashboard. The page reads `data.js`
beside it and makes no network request.
