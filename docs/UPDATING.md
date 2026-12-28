# Updating WHALESHIP and its match state

WHALESHIP has two separate match lifecycles. Keep the browser simulation and dedicated server built from the same Cheetah sources.

## Cheetah matches

New matches use the headless `cheetah` service. Its authoritative match state is in server memory. A Cheetah service restart, replacement or host failure ends active Cheetah rooms; this version does not snapshot or migrate rollback state.

The page and native server must use the same simulation and settings. The Dockerfile builds both from the same checkout:

1. `vite build` compiles the browser client and Cheetah simulation.
2. `purr-server build --linux --release` compiles the headless server from that Vite configuration.
3. Compose runs the HTTP/API container and the dedicated TCP/UDP Cheetah service from the same image.

Set `CHEETAH_SERVER_ROOM` to the public server address clients can reach. Forward both TCP and UDP for `WHALESHIP_CHEETAH_PORT` (7777 by default). The first captain creates a room through `/0`; their invite carries the resulting room code for the second captain.

## Saved async games

The old WebSocket server and the mounted `DATA_DIR` stay in place. Existing JSON match files are not migrated into Cheetah and remain available through `/whaleship/legacy.html`. Old invitation and replay links containing `?j=` or `?r=` still load the legacy page.

Before replacing the image, keep the existing `./data` mount. The legacy match data is still validated by `node server.js --check-data` and survives an API container rebuild. Cheetah rooms do not appear in that data directory.

## Deploying

Build and start both services together:

```sh
docker compose up -d --build
```

The API health check only proves the HTTP and legacy WebSocket service is running. Check the `cheetah` container logs separately for its listening room/address, then make sure `CHEETAH_SERVER_ROOM` names the public address. A reverse proxy that only forwards HTTP does not expose the Cheetah port.

A build with changed simulation code must replace the browser and Cheetah server together. Do not serve one revision of the simulation with a server binary built from another.

## Rollback

The legacy client and stored games remain accessible at `/whaleship/legacy.html`. Rolling back the image restores the old default route. It does not restore a Cheetah room that ended when its dedicated server stopped.
