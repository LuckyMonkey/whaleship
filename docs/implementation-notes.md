# Implementation notes

These notes preserve explanatory comments from the 0.21.4 source. Version-specific descriptions are historical; the current code and tests determine behavior. In particular, pace 4 starts showdown when either fleet reaches its last vessel, while pace 3 waits for both.

## server.js

### SHOWDOWN (pace 3, v0.21): the end of a 2-captain battle, in real time

When both captains are down to their last vessel, the map is wiped clean (misses, hits, scan marks and decoys; icebergs
stay; wrecks stay in the record but the client hides them and a tap there splashes like water) and turns end: both captains tap the enemy's waters as fast as they can (SNAP, one shot a tap).
A miss splashes and leaves no mark; a hit sticks. Sink their last vessel to win. It only runs while both captains are
online (an AI always is), so nobody wins an async friend game while the other is away. CPU captains tap at their pace.

### 3-player quick battles (v0.20, m.players === 3)

Three quick maps (9×9, 3×3 sectors each), one per captain. Sector letters are per map so a shot reads unambiguously:
map 1 a–i, map 2 z–r, map 3 1–9, then the square inside the sector as in every other mode ("c5", "w2", "73").
Everyone fires at once: each round, every captain still afloat sends one volley (TRIO_SALVO shots, split freely across
both opponents); when the last human volley is in, the CPU captains aim and every shot lands together. A captain whose
whole fleet is sunk is out; the last fleet afloat wins (two sunk in the same round: the one still afloat wins; all of
them: a draw). Seats can be: the host, an invite holder (join link), a CPU, or a second captain on the host's device
("local": same browser, its own seat key). Classic rules only: no specials, so every round is a clean salvo.

### attract mode (v0.20): CPU vs CPU behind the home screen

A browser left idle on the home screen asks for a demo battle. It lives only on that socket: never saved, listed,
counted against MAX_ACTIVE or scored. The client paces it (DEMO_STEP after each turn has played out) and drops it
(DEMO_STOP) on the first touch.

### replays (v0.21): a finished battle plays back from its move log

Anyone holding the match link can watch it while the match is kept (7 days after it ends). Only finished battles:
a replay shows both fleets, which must never leak while a game is still being played. A seat key picks that
captain's side; otherwise it's shown from the first captain's side.

### link previews (Open Graph): dynamic cards per match

`?j=<short id>` (invite / your game) and `?r=<short id>` (brag a result) unfurl with a 1200×630 JPEG drawn from the
match: lobby → "X challenges you", in progress → A vs B with vessels afloat, finished → winner + stats.
Crawlers don't run JS, so the server swaps the `<!--og-->` block in index.html. Only what a player would see is
exposed (captain names, board, mode, turn, sunk counts, hit stats) — never credentials or ship positions.

## web/src/app.js

### 3 captains: a round, all at once (0.21.4)

Every captain's volley is in the air together: the camera frames all the boards still afloat, each captain's packets
leave their own board a beat apart and land where they were aimed. Marks appear as they land (one repaint per frame at
most), sounds are throttled, and the log gets one line per captain instead of one per shot.

### showdown (pace 3, v0.21): both down to one vessel - the map is wiped and it's a race

Every tap on their waters is one shot, sent at once (no queue, no TRANSMIT). A miss splashes and vanishes; a hit sticks
and the view closes in on it. Sink their last vessel first.

### attract mode: a CPU battle plays behind the home screen when nobody's touched it

After IDLE_MS on the home screen (no dialog open, tab visible, connected), the server plays a CPU-vs-CPU quick
battle for this tab only (never saved or scored). The first touch or key drops it and brings the menu back; it also
leaves by itself when the battle ends or after DEMO_MAX_MS.

### replays (v0.21): a finished battle plays back from its move log

The server sends the finished match once (both fleets + every move); each frame is rebuilt here from the first k
moves and fed through onState, so playback uses exactly the animations the battle had live. `?r=<id>` links open it.
