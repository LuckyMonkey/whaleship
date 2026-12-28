# 🐋 WHALESHIP

**▶ [Play now](https://go.fridge.run/whaleship/)** · [Cheetah rules](https://go.fridge.run/whaleship/cheetah-how.html) · [Saved async games](https://go.fridge.run/whaleship/legacy.html)

Battleship where the ships are infrastructure. New matches use PurrNet Cheetah for deterministic simulation, client side prediction and rollback, with a dedicated server so enemy fleet positions stay private.

## Current Cheetah mode

- Two captains on a 10×10 board, alternating one shot at a time.
- Each fleet has ships of lengths 5, 4, 3, 3 and 2.
- Each browser generates its own fleet layout. The layout is submitted with a server only command and hidden per player with Cheetah visibility rules.
- The dedicated Cheetah server is authoritative. Cheetah predicts the player’s private aim selection and handles rollback; shots use server only commands so the hit check cannot expose the rival’s hidden fleet. Public shot results are shared; private fleet cells are not.
- Active Cheetah matches live in server memory. Restarting the Cheetah service ends those rooms.

This is the first engine port. Solo AI, three captain games, the large and sector boards, special attacks, replay mode, push notices and the asynchronous games UI remain available in the legacy client while their rules are ported.

## Saved asynchronous games

Open [Old games](https://go.fridge.run/whaleship/legacy.html) to reach the existing async client and the JSON match files in DATA_DIR. The update keeps the old API server and its data volume. Existing invite and replay URLs with ?j= or ?r= are served by the legacy client.

## Run it

The build needs Node.js 24.22.1 or newer. Set the public server address in .env; forward both TCP and UDP on the Cheetah port to the host.

```sh
cp .env.example .env
# Set CHEETAH_SERVER_ROOM to the public host and port.
docker compose up -d --build
```

The web/API service listens on WHALESHIP_PORT (8080 by default). The dedicated Cheetah service listens on WHALESHIP_CHEETAH_PORT (7777 by default). The app reads CHEETAH_SERVER_ROOM from the API; set it to the public address clients should use, such as games.example.com:7777.

For local frontend development, run npm install and npm run dev. A dedicated harbor is still needed to create an online room.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| WHALESHIP_PORT | 8080 | HTTP and legacy WebSocket port |
| WHALESHIP_CHEETAH_PORT | 7777 | Dedicated Cheetah TCP and UDP port |
| CHEETAH_SERVER_ROOM | empty | Public Cheetah server address returned to the browser; match the address clients can reach |
| ALLOWED_ORIGINS | empty | Origins accepted by the legacy WebSocket server |

The legacy API continues to provide profiles, scores, push and saved match access. Its auth bridge settings remain available in server.js.

## How it’s built

- web/src/cheetah/game.ts contains Cheetah simulated state and server validated fleet and shot commands.
- web/src/cheetah/main.ts loads the match, connects to the dedicated server and renders the board with Three.js.
- vite.config.ts builds the Cheetah simulation and packages legacy static assets.
- server.js still runs the legacy WebSocket protocol, serves both clients and preserves the async data files.
- cheetah-server is built from the same simulation settings as the browser build.
- docs/UPDATING.md describes deployment and the two state lifecycles.

See the original feature set in the [legacy how to play page](https://go.fridge.run/whaleship/how.html). WHALESHIP is an unofficial fan project, not affiliated with Docker, Kubernetes or the Linux Foundation.

Licensed under the [MIT License](LICENSE).
