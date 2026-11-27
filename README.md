[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/joninyeleh/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/joninyeleh/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

# png-squeeze-01 — lossless PNG re-encoder

`main.ts` (Node 22, no dependencies, no network) reads each set's eight
1280×720 RGBA screenshots from `/input/<id>/image.png` and writes a
lossless, smaller PNG to `/output/<id>/image.png` — every pixel's RGBA
decodes exactly, including fully transparent pixels' colours.

## How it works

1. **Decode.** An own PNG decoder: chunk walk with CRC checks, inflate,
   unfilter — back to raw RGBA.
2. **Analyse.** Per image: is every pixel opaque? Is every pixel grey
   (R = G = B)? At most 256 distinct RGBA colours? Is there a single
   fully-transparent colour value that no opaque pixel uses?
3. **Forms.** Every lossless form that can hold the image exactly:
   - palette (colour type 3, ≤ 256 colours), entries ordered by count or
     by luminance, transparent entries first so `tRNS` stays short;
   - grey (type 0) / grey+alpha (type 4) for grey images;
   - RGB (type 2) / RGBA (type 6) otherwise, with a `tRNS` key instead of
     an alpha channel when the image has a single transparent value.
4. **Filters.** Each form is tried with fixed filters 0/1/2/4, the
   minimum-sum heuristic, the fewest-distinct-byte-pairs heuristic, and
   brute force (every filter deflated per row against the 32 KiB already
   written, smallest kept). Candidates are screened at zlib level 6; the
   three smallest are re-ranked by one level-9 shot.
5. **Final write.** The winner is written six ways at level 9, memLevel 8
   (measured better than memLevel 9 on these images): whole and
   row-block-split (32 / 64 rows, so each block gets its own Huffman
   tables while the dictionary is kept across blocks via a sync flush),
   default and filtered strategies — smallest stream kept.
   Output is one valid PNG: bit depth 8, no interlace, only
   IHDR / PLTE / tRNS / IDAT / IEND chunks.

Deterministic: every decision depends only on the input bytes — no clock,
no environment, no randomness — so two runs write identical bytes.
One run answers all eight instances in ~33 s locally.

## Practice-set results (kit scorer, 8 instances)

| instance | theme | house baseline (fixed-paeth) | this entry | scale bytes | points |
|----------|-------|------------------------------|------------|-------------|--------|
| i001 | flat | 25,099 | **12,494** | 13,547 | 718.5 |
| i002 | rich | 59,994 | **51,362** | 55,063 | 711.5 |
| i003 | alpha | 107,297 | **105,437** | 107,892 | 681.8 |
| i004 | grey | 159,860 | **105,433** | 110,521 | 697.4 |
| i005 | flat | 30,157 | **16,489** | 18,669 | 744.5 |
| i006 | rich | 203,550 | **177,098** | 185,295 | 696.2 |
| i007 | alpha | 78,176 | **60,537** | 64,285 | 705.5 |
| i008 | grey | 44,018 | **24,664** | 26,807 | 720.0 |
| **total** | | **708,151 bytes / 420,399 pts** | **653,614 bytes / 709,409 pts** | 582,079 | |

Score **709,409** vs the house baseline's **420,399** on the practice set;
all 8 instances answered exactly (`passed: 1`).

## Run locally

```sh
mkdir -p out
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```
