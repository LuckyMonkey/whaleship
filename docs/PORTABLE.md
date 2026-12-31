# WhaleShip as a portable container

The game server and its client in one image. The production Dockerfile already did this; it now pins its base, owns `/data`, and its health check follows `PORT`.

## Build

    infrastructure/portable/portable-build.sh whaleship      # in fridge-go; makes portable-whaleship:<commit>

The recipe is `Dockerfile` in this repository. The script also scans the finished image for secrets, databases and private paths.

## Run

    docker run -d --name whaleship --read-only --tmpfs /tmp:mode=1777 --cap-drop ALL --security-opt no-new-privileges \
      --memory 256m -p 127.0.0.1:8080:8080 -v whaleship-data:/data -e ALLOWED_ORIGINS=https://your.host portable-whaleship:<commit>

| Setting | Default | What |
|---|---|---|
| `PORT` | 8080 | where it listens; health is `/healthz` |
| `/data` | needed | matches, results, the push key; one writer only |
| `ALLOWED_ORIGINS` | empty (any) | the public address, comma separated |
| `INVITE_BASE`, `LOGIN_URL` | empty | the address in invitations; the Sign in button |
| `AUTH_BRIDGE`, `AUTH_SECRET`, `AUTH_COOKIE` | empty | who the visitor is; empty means everybody plays as a guest |

The base path is `/whaleship` and is compiled in.

## What it cannot do away from home

- **Know fridge.run accounts.** At home `AUTH_BRIDGE` is an address on the fridge's own network, which nothing outside can reach. Guests work fully.
- **Keep games in progress across a move by itself.** Matches are files in `/data` and are held in memory: stop it, copy `/data`, start the other copy. Never two copies on one folder.
- Web Push needs the internet.

## Proof

Glacier (2 CPUs, 4 GB), 30 December 2026 UTC, with a read-only root, no capabilities, the memory limit above, empty data
and a network with no way out (`portable-prove.sh whaleship <image>`): every page and the two API calls answered in under a second from start (660 ms), 14 MiB idle, 16 MiB peak in that test, 69 MB to download (262 MB unpacked), stops in 0.1 s. Its own rules tests: 21 of 22 pass inside the image; the Web Push test needs the `openssl` command, which the image does not have, so it could not run.
