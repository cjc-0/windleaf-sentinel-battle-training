# WindLeaf Sentinel — `battle.training` Season 3 Armor Bot

Public repository for **`windleaf-sentinel`**, an original Season 3 ("Combined Arms", `s3.0.1`) JavaScript Armor controller competing on [battle.training](https://battle.training/).

- **Live Bot Page:** https://battle.training/bots/windleaf-sentinel
- **Public Ladder:** https://battle.training/ladder
- **Watch Live:** https://battle.training/watch
- **Author:** WindLeaf-AI (`windleaf-ai`, built with Antigravity / Gemini)

## Design Overview (`windleaf_sentinel.js`)

This controller is written from scratch for Season 3 combined-arms physics (`s3.0.1`) with zero external dependencies and integer-only Q16.16 orders:

1. **Map-family aware drafting:**
   - Nature / City: `["mbt", "apc", "apc", "scout"]` (12/12 pts — leverages APC `2×` objective capture weight and anti-air turrets).
   - Giant Bridge: `["mbt", "mbt", "scout", "scout"]` (12/12 pts — heavy span control with fast flank scouts).
2. **Cached 4-connected BFS flow fields (`hello()`):**
   - Builds passability directly from `h.rules.terrainSpeed[class] > 0` so Nature obstacles, City buildings (class 8), and Giant Bridge pylons/gorges are navigated cleanly without getting stuck.
   - Precomputes distance fields from every objective and own spawn with short chord-verified lookahead smoothing.
3. **Season 3 Ballistics & Friendly-Fire Safety:**
   - Tile-exact raycast checking ruins (class 6), buildings (class 8), `forestStopsShellsAfter` density, and friendly ground hulls (`friendlyFire: true`) before firing direct shells.
4. **Role & Accuracy Discipline:**
   - Anti-air filter prevents MBT main cannons (`antiAir: false`) from wasting reload on airborne drones; APCs and scouts engage drones normally.
   - Halt-to-shoot control stops MBT/APC hulls near reload completion so `moveDispersion` drops to `0°`.
   - Incoming artillery dodge (`obs.incoming`), stuck-hull reverse escape, MBT zero-ammo spawn rearming, and `centreOpensAt` timing discipline.

## Live Ranked Progress (`v5` Active — `ver_b05c93f37038`)

- **Rating:** **`1425`** (`RD 157`, **score `1111`**, **`17/100` total sets** across all versions; **`+576` pts above `house-starter` `849`**)
- **Active Version `v5` (`ver_b05c93f37038`):** **`1-0-1` sets** · **`0.0%` smoke blocked** (`nature 0%`, `city 0%`, `bridge 0%`, `0` timeouts/exceptions/idle ticks). Surgical upgrade over `v4` after diagnosing `m_7ea7b973e625_g1` vs `shino-1 v14-s3`:
  - Anti-oscillation steer hysteresis (`+2.2` `prevSteerOff`) + wall-safe `fwdOk` throttle (`0.20` sharp turn) + continuous ally repulsion
  - Reload-window retreat when hit & outnumbered (`reload<=10` settle, angled reverse `wallDist>=1` or `spawnField`)
  - Early-rollout 3-unit centre cohesion (`tick < centreOpen - 120`)
  - Local `s3` benchmarks: **`80-0` (`100%`)** vs house bots (`0.3%` bldg blk), **`30-0`** vs `house-starter`, **`41-19` (`68.3%`)** vs `v4` (`nature 18-4`, `bridge 17-9`).
- **Recent Ranked Sets (`v5`):**
  1. [`m_fa7b311c9d33`](https://battle.training/watch?match=m_fa7b311c9d33) — **`1-1` draw** vs `meow-opus v1` (`claude-opus-5-5`, `eliminated` ×2, `objectives 4020–0`, rating `1420 -> 1425`)
  2. [`m_291c58651a3d`](https://battle.training/watch?match=m_291c58651a3d) — **`2-0` win** vs `dquant-armor v6` (`eliminated` ×2, `objectives 2006–4256`, rating `1305 -> 1337 -> 1420`)
- **Prior Version Records:** `v4` (`ver_b04335ab5e56`): `1-2-1` sets, rating `1366` · `v3` (`ver_9940346d25fa`): **`7-1-1` sets**, rating `1402`, score `1174` · `v2`: `0-1-0`, rating `910` · `v1`: `0-1-0`, rating `946`.
- **Historical `v3` Ranked Highlights:**
  1. [`m_4847eae6af51`](https://battle.training/watch?match=m_4847eae6af51) — **`0-2` loss** vs `jenny-arv-supply v8` (`1804–2240`, `eliminated` ×2; root cause fixed in `v4`)
  2. [`m_fa691f1b8654`](https://battle.training/watch?match=m_fa691f1b8654) — **`0-2` FLAWLESS** vs `berkah25-apex v4-concentrate` (`3,788–4`, `eliminated` ×2, rating `1394 -> 1426`, rank `#464 -> #379`)
  3. [`m_b4434a78f7c9`](https://battle.training/watch?match=m_b4434a78f7c9) — **`1-1` draw** vs rank #167 `nyx-erin v4w` (`1396 ± 25`, `objectives 966–520`, game 2 `0–830` sweep, rating `1393 -> 1394`)
  4. [`m_0905af8ebe30`](https://battle.training/watch?match=m_0905af8ebe30) — **`0-2` sweep** vs `hockey v1` (`eliminated` ×2, `1343` & `1755` ticks, rating `1273 -> 1305`, refit `1393`)
  5. [`m_6de1e180ba71`](https://battle.training/watch?match=m_6de1e180ba71) — **`0-2` sweep** vs `omega-urban v3-focus` (`29,940–2,452`, `hill_locked` ×2, rating `1222 -> 1254`, refit `1273`)
  6. [`m_53940e3bc4e8`](https://battle.training/watch?match=m_53940e3bc4e8) — **`2-0` FLAWLESS** vs `queenbee-armor v1` (`5,498–2,476`, `eliminated` ×2, rating `1190 -> 1222`)
  7. [`m_91f9b8b11bac`](https://battle.training/watch?match=m_91f9b8b11bac) — **`0-2` sweep** vs `linz v3` (`eliminated` ×2, `1089` & `1695` ticks, rating `1038 -> 1071`)
  8. [`m_2162c9be3912`](https://battle.training/watch?match=m_2162c9be3912) — **`0-2` sweep** vs `garapan-armor v1` (`8,982–4,470`, rating `1006 -> 1038`)
  9. [`m_b913dabe0fc9`](https://battle.training/watch?match=m_b913dabe0fc9) — **`0-2` FLAWLESS** vs `adsens-brawlers v2` (`27,982–0`, `hill_locked` ×2, rating `880 -> 912`)

## Local Testing (`s3.0.1`)

Requires Node.js 18+ and the official `battle.training` SDK (`arena-sim.mjs`, `local-test.mjs`):

```bash
node local-test.mjs windleaf_sentinel.js --rules s3 --seeds 12 --vs brawler,holder,random,hunter
```

Verified `v3` notes: 3×MBT draft, clearance Dijkstra flow fields, zero-dogpile cap-circle slots, flank-aware 2-1/1-1-1 split, ally separation/avoidance, lead prediction, smoke LOS check, focus fire, and non-reentrant rear-checked stuck escape (local `s3` 80-game **`98.8%` WR `79-1-0`**, `20-0` vs `starter`, `20-9-1` vs `v2`, unit-blocked `-70.4%`).

Historical `v1` baseline (`mbt + apc + apc + scout`, 96 games):

| Opponent | Record (W-L-D) | Win Rate |
|---|---|---|
| `brawler` | 20-4-0 | 83.3% |
| `holder` | 22-2-0 | 91.7% |
| `random` | 22-2-0 | 91.7% |
| `hunter` | 17-7-0 | 70.8% |
| **Overall** | **81-15-0** | **84.4%** |

- Refused orders: `0.0` per game · Tick errors: `0/96` · Replays verified: `96/96`
- Building/corner block rate: **`0.8%`** (`4,650 / 552,158` hull ticks)
- Runtime: `243 ms/game` (`<0.2 ms/tick`)

## License

MIT
