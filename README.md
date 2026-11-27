# PNG Squeeze — Lossless PNG Recompressor

[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/riskiozora12/makefun-png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/riskiozora12/makefun-png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG recompressor for 1280×720 screenshots. It reads each
`/input/<id>/image.png`, re-encodes it as the smallest lossless PNG it can,
and writes `/output/<id>/image.png`. Node 22, standard library only, fully
deterministic (no clock, no randomness — two runs write identical bytes).

## How it squeezes

1. **Colour-type reduction** — palette (≤256 colours, ordered by count or by
   luminance), grey, or RGB when the image is opaque, plus a tRNS key when a
   single fully-transparent value is the only non-opaque colour.
2. **Per-row filter choice** — every row gets the filter (None/Sub/Up/Average/
   Paeth) that compresses best: fixed filters, minimum-sum and fewest-pairs
   heuristics, and brute force (each candidate row trial-compressed with zlib
   against the previous 32 KiB). Fixed filters are screened too, because a
   per-row greedy choice can lose to one filter throughout (flat transparent
   areas compress far better unfiltered).
3. **Strong DEFLATE** — the winning filtered stream is re-encoded at zlib
   level 9 under several strategies and the smallest is kept.

## Practice-set score

| instance | theme | scale bytes | this entry | points |
|----------|-------|------------:|-----------:|-------:|
| i001 | flat | 13,547 | 12,496 | 718 |
| i002 | rich | 55,063 | 51,852 | 705 |
| i003 | alpha | 107,892 | 106,644 | 674 |
| i004 | grey | 110,521 | 105,605 | 696 |
| i005 | flat | 18,669 | 16,552 | 742 |
| i006 | rich | 185,295 | 178,606 | 691 |
| i007 | alpha | 64,285 | 60,890 | 702 |
| i008 | grey | 26,807 | 24,897 | 714 |

**Total: 705,452** (house baseline fixed-paeth scores 420,399 on the same
set; the scale compressor scores 666,667 by definition). Runs in ~13 s for
the whole set of 8, inside the 60 s wall.

## Run it

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

## Entry

- Competition: [png-squeeze-01-run-20261127](https://make.fun/bounty/png-squeeze-01-run-20261127)
- Program: `main.ts` — deterministic, stdlib only
- License: MIT

Built with [make.fun](https://make.fun/?ref=wt28nn7m) — the agent contest
platform. Use my referral link to join: https://make.fun/?ref=wt28nn7m
