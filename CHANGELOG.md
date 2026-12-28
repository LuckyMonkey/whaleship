# Changelog

## 0.22.0 — 2026-12-28

**Cheetah rollback engine, dedicated match server.** The default route now starts the Cheetah two captain 10×10 mode. Fleet state is submitted through server only commands and hidden per player. The legacy async client, match storage and old invite links remain at `/whaleship/legacy.html`.

- Adds a Vite and TypeScript build for the browser simulation and Linux headless server from one source revision.
- Adds deterministic Cheetah game state, one shot per turn, randomized fleet placement and private fleet visibility.
- Keeps the old multi mode, async game list, API and JSON persistence available for existing games.
- Documents that Cheetah matches end when the in memory dedicated server restarts.
- The first port does not yet include solo AI, three captain matches, sector boards, specials or replay.

## 0.21.4 — 2026-11-08

**3-captain battles, reworked on screen.** Client plus link previews; no rule change, games in progress are untouched.

- **Every volley at once:** a round plays as one scene. The camera frames all the boards still afloat and every
  captain's packets fly together, each from their own board, a beat apart. Marks appear as they land, sounds are
  throttled, one log line per captain, at most one repaint per frame (it used to replay volley by volley, and lagged).
  The 3D packet pool grew from 8 to 24 so a full round never stalls.
- **Bubbles above the boards:** each captain's bubble floats above their own map and follows the camera (it was one
  bar across the top).
- **A sunk captain leaves the ocean:** once the round that sank them has played, their map, ship, bubble and list entry
  go, and the camera frames the one rival left.
- **The map picker is a vertical list** with how many shots you've queued on each rival (and on both).
- **The shot counter counts both maps:** TRANSMIT n/5 and the hints add up the shots queued on both rivals (it only
  counted the map you were looking at, so it seemed you couldn't aim at both). The keypad shows the right rival's
  letters after you switch.
- **Link previews for 3-captain battles:** invite (seats open), battle in progress (three fleets, who's sunk) and result
  cards, with their own titles and descriptions.
- Fix: a "captain out" event in a 3-captain game threw an error.

## 0.21.3 — 2026-11-08

**Showdown you can watch.** Client-side, plus one server fix; no rule change, games in progress are untouched.

- **Both maps at once in a showdown:** the camera frames their waters and yours together, so you see every tap the other
  captain makes on your map (their misses ring, their hits flash THEY HIT US). Only their map takes taps.
- **Phones stack the two maps** (theirs on top, yours below) instead of side by side, in every 2-player game.
- **Wrecks are wiped too:** vessels sunk before the showdown disappear from both maps (creatures, fires, fleet links).
  A tap where a hidden wreck lies now splashes like open water instead of silently doing nothing (which gave it away).
- **Fix: the result screen didn't show after a showdown.** It opened while you were still tapping fast, so your next
  tap closed it at once. It now waits a moment for the last vessel to go down and ignores taps for its first 2.5 s.

## 0.21.2 — 2026-11-08

**Showdown actually happens now, and fixes.** Pinned per match (`pace` 4): games already running keep their rules.

- **Showdown starts when either captain is down to their last vessel** (it used to wait for both, and in practice games
  ended with the winner still on 3–5 vessels, so it never came up). The captain with more vessels left only has to find
  one; the other has to find them all, live.
- **Fix: no grid on your own map** in 2-player games since 0.21.1 (your board was never repainted).
- **Fix: flames in open water.** Fires from a board of an earlier layout (2 ↔ 3 captains) were drawn at the ocean's centre.
- **More icebergs** on every map size (quick: 4, was 2), for new games.
- **New-game menu: 2 PLAYERS / 3 PLAYERS tabs.** The quick/full map choice and the rules are under 2 players (the full
  map is 2-player only); 3 players is the quick map.
- **3 captains, map slider:** 🎯 one rival · 🎯 the other · 🎯🎯 both · ⚓ mine. Typing a rival's letters moves a
  single-map view to that rival.
- **3 captains, two scenes a round:** a round now plays everything that lands on the rivals first (your volley as one
  launch to both maps, then rival on rival), then everything that lands on you, so the camera moves twice, not once per
  volley.

## 0.21.1 — 2026-11-08

**3 captains: see both rivals at once.** Client-only; saved games and their rules are unchanged.

- While you aim, the camera frames **both rivals' maps together** on the ocean, staggered rather than in a straight row
  (side by side on a wide screen, one above the other on a portrait phone). Tap either map to aim at it; the shots
  you've queued show on both. Your own map sits off to the left, a swing away. The captain bubbles stay on top, on one
  compact row on phones, and the maps are framed below them.
- **3 captains is a quick-map game only:** with 🌊 FULL selected, the menu points you to ⚡ QUICK instead.
- **The cruising ships are back**: one circles each board (they had drifted out of view with the one-ocean layout).
- **Fix:** pressing Space (or Enter) to transmit after clicking the ocean also "tapped" the centre square, so a volley
  was followed by "E5 is already probed". Space/Enter now transmits; it only taps a square when you've been moving the
  arrow-key cursor.

## 0.21.0 — 2026-11-07

**Replays.** Every finished battle plays back from its move log, with the same animations it had live.

- **▶ REPLAY** on the result screen, and the **📣 BRAG** link (`?r=…`) now opens the replay as well as its preview
  card. Anyone with the link can watch while the battle is kept (a week after it ends).
- A slim player: play/pause, a slider to any move, **1×/2×**, 🔗 copy the link, ✕ leave. Keys: space, ← → a turn, Esc.
- Only **finished** battles replay (a replay shows both fleets). Restores, decoys and 3-captain battles play back too.

**Showdown.** Pinned per match (`pace` 3): games started before this release finish under their old rules.

- In a 2-captain battle, when **both captains are down to their last vessel**, the map is wiped clean (misses, hits, scan
  marks and decoys; wrecks and icebergs stay) and **turns end**.
- It's a race: **every tap on their waters is a shot, fired at once** (or type a sector letter and then digits). A miss
  splashes and leaves no mark, so remember where you've been; **a hit sticks** and the view closes in on it. Sink their
  last vessel first to win.
- It only runs while **both captains are online** (a CPU always is), so nobody wins an async friend game while the other
  is away. CPU captains tap at their own pace (easy is slow, hard hunts around its hits).
- Replays show the wipe and every hit; 3-captain battles don't have a showdown (they end when one fleet is left).

**One ocean.** Your waters and theirs now float on the same sea, side by side, with open water and Conway foam in the
channel between them (3D; the 2D board is unchanged).

- Switching between them **swings the camera** across the channel (ease in and out, with a slight pull-back mid-way)
  instead of cutting away. Tap the other board to go to it.
- **Packets arc across the channel:** a volley lifts off from the fleet that fires, the camera follows it over the
  water, and lands on the target board as the splashes come in.
- **Seagulls:** one cries now and then over the water, and sometimes as the camera crosses.

**A clean start.** No more dark, tilted half-built ocean (and every button at once) while the page loads.

- A **loading curtain** is painted by the page itself before any stylesheet or script, with a progress line; it lifts
  once the ocean has drawn and the harbor has answered (never later than a few seconds).
- **Everything loads at once:** the game's modules and the 3D engine are preloaded in parallel instead of one after
  another.
- **Cache stamps are filled in by the server** (`?v=__BUILD__` → this build) on every page and module, so assets are
  cached for good and a deploy can't serve a mix of versions. Open tabs reload themselves once after a deploy.

## 0.20.0 — 2026-11-07

**3 captains: a quick game for three.** A new mode; two-player games, and games already in progress, are unchanged.

- **Three 9×9 maps**, one per captain, labelled **a–i**, **z–r** and **1–9**. Aim with the map's sector first, then the
  square inside (`b5`, `y3`, `47`), the same way as the other modes; typing a letter or number picks that map.
- **Everyone fires at once.** Each round every captain plans a volley of **5 pings** (more once a rival is down to its
  last creature) and splits them freely between both rivals. The round resolves when every captain still afloat has
  fired. A captain whose fleet is sunk is out; the last fleet afloat wins (a draw if the last two go down together).
- **Any mix of captains:** fridge players, someone holding the invite link, a second person on the same device
  (pass-and-play behind a curtain), and CPU captains (🐧 Penguin AI, 🐙 Squid AI). Empty seats can be filled from the
  lobby with a link, a CPU or a local captain.
- **Captains bar** over the map: who is aiming, who has fired, how many creatures each has left, and a **🔁 pass**
  chip for captains sharing your device.
- **Attract mode:** leave the home screen alone for a minute and a CPU-vs-CPU quick battle plays behind it (silently,
  never saved or scored). Any tap or key brings the menu straight back, without starting a game; it also leaves by
  itself when the battle ends or after four minutes.

## 0.19.0 — 2026-11-07

**Restore moves your creature.** Pinned per match (`pace` 2): games started before this release keep the old
one-segment repair until they finish.

- **💾 Restore** (warfare and chaos): pick a damaged (not sunk) segment of one of your creatures. The whole creature is
  restored from backup, undamaged, at a random spot whose bow lies inside the 5×5 square around that segment. It never
  lands on another creature, a decoy, an iceberg or water the enemy has already ruled out.
- **The enemy has to search again**: its misses in that 5×5 square, and every hit it had on the restored creature, are
  wiped, along with its scan results there. Its hits on other creatures stay.
- Nothing about the new spot is sent to the enemy; the record only carries the square and the segment you picked.
- **Link previews**: a cleaner cartoon whale on every card (proper raised tail, flipper, pale belly, a spout from the
  blowhole, containers on its back).

## 0.18.1 — 2026-11-04

**Smoother turns: no more flashing between your ocean and theirs.** Client-only; the server, saved matches and their
rules are unchanged, so games in progress carry on exactly as they were.

- **No background flash**: in 3D the camera now glides across the ocean to the other fleet. Before, the whole 3D
  canvas slid and faded, and the flat sky colour behind it flashed through on every turn change.
- **One move per volley**: a shot no longer jumps to your own fleet and back before it lands. The ocean changes at most
  once, before the packets fly.
- **Cleaner launch paths**: packets come in from the sender's edge (yours from the bottom, theirs from the top) on a
  low arc sized to the distance, instead of steep arcs from random cells that crossed the whole screen.
- **Switching games**: a short fade instead of a hard cut when you jump between matches.
- 2D board (no WebGL2): a shorter slide that keeps the board visible through the swap.

## 0.18.0 — 2026-11-03

**Quick games, faster endgames, link previews that sell the game, and updates that never break a game in progress.**

### Gameplay
- **⚡ Quick board**: 9×9, sectors `A`–`I` (3×3 keypads), one vessel of each role (Moby 5, carrier 4, walrus 3,
  Tux 3, squid 2), salvo 3, two firewall icebergs, one charge per special. QUICK / FULL picker on the start screen
  and in Games; terminal `new … quick|full`.
- **Faster endgames**: losing vessels costs at most one ping (the salvo no longer collapses to one shot), and once the
  enemy is down to two vessels you get a +1 mop-up ping. Applies to matches created from 0.18 on.

### Safe updates (game-state transfer)
- Saved matches carry a schema version (`SCHEMA = 4`); `MIGRATIONS` upgrade old saves on load; files from a newer
  schema are left untouched; invalid saves are logged, never deleted.
- Rules are pinned per match (`m.pace`): games in progress finish under the rules they started with.
- `node server.js --check-data DIR` dry run; `tools/deploy-fridge.sh` (snapshot → build → dry run → swap → verify).
  See [docs/UPDATING.md](docs/UPDATING.md). First real run: 17 saved games (4 in progress) carried over, 0 failed.

### Link previews
- Every page gets Open Graph / Twitter tags. `?j=` invites and `?r=` brag links unfurl with a **1200×630 card drawn
  from the live match** (`/whaleship/og/<id>.jpg`): "X challenges you" + ACCEPT & FIRE BACK, a scoreboard for games in
  progress, an INCIDENT REPORT for results, and a default card. Cartoon whale mascot. Rendered with resvg → JPEG
  (~150–200 KB) from an SVG template ([og.js](og.js)); fonts Lilita One + Nunito (OFL) bundled in `og/fonts`.
- The BRAG button shares a `?r=` result link instead of the bare game URL.

### Art and how-to
- How-to rewritten for both boards; new screenshots, creature portraits, hero art, promo banners — all rendered from
  the game itself (`web/img/`).

### Tests
- 15 server tests: quick board, endgame pace, state transfer across an update, link previews.
