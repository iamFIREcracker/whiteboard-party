# Deploying whiteboard.party via ONCE

Findings from the once-deploy discovery (bead whiteboard-party-bzh.7), verified on the
myvps droplet on 2026-08-14. Short version: the "unproven custom-image path" is proven —
`once` v0.3.0 on the box already runs three custom apps from ghcr.io images behind
Kamal Proxy with Let's Encrypt TLS (`aspettandoemma.com`, `matteolandi.net`, and
polaroid-wall at `wedding.matteolandi.net`). No contingency needed.

## The verified command shape

```bash
# on the box (ssh -p 2222 -i ~/.ssh/id_myvps root@100.109.29.49)
once deploy ghcr.io/iamfirecracker/whiteboard-party:latest \
  --host whiteboard.party \
  --env NODE_ENV=production \
  --env STATE_FILE=/storage/state.json
```

`once deploy <image> [flags]` takes an arbitrary image ref as its positional argument.
Relevant flags (from `once deploy --help`, v0.3.0):

| Flag | Notes |
|---|---|
| `--host string` | hostname for the app. **Single string, not repeatable** — no multi-hostname support, so `www.whiteboard.party` cannot be added this way; skip it (feeds the DNS bead's "skip www" branch). |
| `--env stringArray` | `KEY=VALUE`, repeatable. |
| `--auto-update` | default **true**: the once background service re-pulls the image tag and restarts the app when it changes (observed doing so for the other apps). Pushing a new `:latest` to ghcr is a deploy. |
| `--auto-backup`, `--backup-path` | opt-in periodic backups (`once backup` / `once restore` also exist). |
| `--cpus`, `--memory` | container limits, optional. |
| `--disable-tls` | TLS (Let's Encrypt) is on by default; leave it on. |

Settings can be changed later without redeploying from scratch:
`once update <host> [same flags] [--image <ref>]`. Other useful commands: `once list`,
`once exec`, `once stop|start`, `once remove`.

## The container contract (verified against the running polaroid-wall app)

- **Port**: the container must serve HTTP on **port 80**. There is no port flag;
  Kamal Proxy targets the container directly. (Every deployed app exposes `80/tcp`.)
  The whiteboard Dockerfile/app must therefore listen on 80 in production (e.g. honor a
  `PORT` env var and pass `--env PORT=80`, or default to 80 under `NODE_ENV=production`).
  The internal 127.0.0.1:23434 Socket.IO server is unaffected — Kamal Proxy proxies
  WebSockets through the single port 80 fine.
- **Health check**: Kamal Proxy probes `GET /up` and only routes once it answers 200
  (this is why the app needs the side-effect-free `/up` endpoint from bead .1).
- **Storage**: once creates one named Docker volume per app
  (`once-app-<name>.<hash>`) and mounts it at **`/storage`** (and also `/rails/storage`,
  a 37signals convention — same volume). No volume flag exists and none is needed.
  Hence `STATE_FILE=/storage/state.json`.
- **TLS**: automatic Let's Encrypt at deploy time — DNS for `whiteboard.party` must
  already point at the droplet (167.71.75.236) **before** running `once deploy`.
- **Restart policy**: once sets `always`; the app should handle SIGTERM (bead .1).

## Image build & push

- Registry: public `ghcr.io/iamfirecracker/<app>:latest`, same as the other apps.
- The droplet is **amd64**; the laptop is arm64. Build multi-arch (or at least
  `linux/amd64`): `docker buildx build --platform linux/amd64,linux/arm64 --push ...`.
  (polaroid-wall's first arm64-only push died on the box — recorded in its bead ho9.6.)

### Build & push

The `Dockerfile` in the repo root builds the image (pinned `node:26.x-alpine` patch tag,
see its `FROM` line; prod deps only via `npm ci --omit=dev`; `node_modules` shipped
because the server serves it at `/node_modules`; runs as the `node` user; listens on 80;
`/storage` pre-created and owned by `node`).

```bash
# local sanity build (laptop arch only)
docker build -t whiteboard-party:dev .
docker run --rm -d -p 18080:80 -e STATE_FILE=/storage/state.json \
  --name wbtest whiteboard-party:dev
curl -fsS localhost:18080/up
docker rm -f wbtest   # unconditional: --rm only fires on exit, so a failed probe
                      # would otherwise leave wbtest holding the name and port 18080

# build & push (the droplet is amd64; add linux/arm64 if multi-arch is ever wanted)
docker buildx build --platform linux/amd64 \
  -t ghcr.io/iamfirecracker/whiteboard-party:$(git rev-parse --short HEAD) \
  -t ghcr.io/iamfirecracker/whiteboard-party:latest --push .
```

Auth: the laptop's existing Docker Desktop `ghcr.io` login already carries
`write:packages` (verified via the GitHub API's `x-oauth-scopes` header), so no
separate `docker login` is needed — the originally planned dedicated `ghcr-push-pat`
Keychain entry was skipped as unnecessary. The droplet keeps its own read-only
(`read:packages`) PAT for pulls.

Pushing a new `:latest` is itself a deploy once the app is up (`--auto-update` is on).

### Local verification (2026-08-16)

`whiteboard-party:dev`, built from commit `9ab1f86`, was exercised end to end before
anything was pushed. The sanity snippet above skips the volume; the fuller run below
mirrors what ONCE actually mounts, and is the one to use when re-verifying:

```bash
docker build -t whiteboard-party:dev .
docker volume create wp-state
docker run --rm -d -p 18080:80 -v wp-state:/storage \
  -e STATE_FILE=/storage/state.json --name wp whiteboard-party:dev
# ... checks ...
docker rm -f wp; docker volume rm wp-state
```

Host port 18080 rather than 3000, which the dev server usually holds.

1. **Health** — `curl -fsS localhost:18080/up` → 200 `OK`. PASS
2. **Room creation** — `/` → 302 `/new` → 302 `/20260816.yr5xufnp88`, room page 200; `/20200101.nope` → 404. PASS
3. **Draw / undo / redo / clear** — stroke emitted and echoed by the server; ink 0 → 2600, undo → 0, redo → 2600, clear → 0. PASS
4. **Reload restores canvas** — `init` replayed the one shape, ink 2719 before and after. PASS
5. **Two-window live sync** — a shape drawn in page A appeared in page B and vice versa, and an undo and a clear both propagated, none needing a reload. PASS
6. **No dev-server leakage** — zero `/lr` requests and zero console errors across every page load, probed on both `localhost:18080` and `127.0.0.1:18080`; no 4xx responses at all (only a p5 `willReadFrequently` warning). PASS
7. **SIGTERM persistence** — a fresh shape was still absent from `state.json` at `docker stop` time, with no periodic `Persisted` logged between the `Draw` and `Received SIGTERM` lines, yet present in the file afterwards; a new container on the same volume re-rendered it. So the shutdown flush, not the 30s timer, saved it. PASS
8. **Fresh empty volume** — boots with no `state.json` present, `/up` 200, `/new` gives a working room, and the first flush writes `state.json` owned by `node`. PASS

The browser steps (items 3–7) were driven with headless Playwright against the running
container, not simulated.

### First push (2026-08-16)

Built from commit `b98147e` and pushed as
`ghcr.io/iamfirecracker/whiteboard-party:b98147e` and `:latest` — single-platform
`linux/amd64`, manifest digest `sha256:589d0658c9eb…`. The first push created the ghcr
package **private** (expected; unlike the older apps' public packages — the droplet's
read PAT covers it). The droplet then pulled `:latest` successfully with that PAT and
got the same digest.

## First deploy (2026-08-16)

Deployed with exactly the verified command shape above (run manually on the box — the
Claude Code permission classifier blocked SSH from the session, so the operator ran the
on-box commands and pasted output back). App container:
`once-app-whiteboard-party.a7d346-caec93`. First deploy included Let's Encrypt issuance.

Verification, all from outside except where noted:

1. **App up** — container running alongside the three pre-existing apps and
   `once-proxy` (80/443). PASS
2. **TLS + health** — `curl -sv https://whiteboard.party/up` → HTTP/2 200 `OK`;
   issuer `C=US; O=Let's Encrypt; CN=YE2`, subject `CN=whiteboard.party`, expires
   2026-11-14. PASS
3. **HTTP redirect** — `http://whiteboard.party/up` → 301 `https://…`. PASS
4. **Room lifecycle** — `/new` → 302 to a fresh room → 200; bogus room → 404. PASS
5. **WebSocket, explicitly** — two Node socket.io-clients with
   `transports: ['websocket']` and a `Referer: https://whiteboard.party/<room>` header
   (the server derives the room from Referer; non-browser clients must set it) both
   connected with `engine.transport.name === 'websocket'` — no polling fallback. PASS
6. **Two-client sync** — client B received client A's `draw` rebroadcast in the same
   room, through Kamal Proxy. PASS
7. **Restart persistence** — after the draw, `docker restart` of the app container;
   room still 200 and its `init` history still contained the drawn shape (SIGTERM
   flush → volume → reload). PASS
8. **Storage ownership** (on box) — `/storage` and `state.json` (711 bytes after the
   test draw) owned `1000:1000` (`node`), as expected from volume copy-on-first-use.
   PASS
9. **Memory headroom** (on box) — app at 19.25MiB; box: 453MB total, 278MB available,
   204MB swap used. Fine for now; the box runs 4 apps + proxy in 512MB, so watch this
   as rooms accumulate (state is held fully in memory). PASS
10. **Other apps untouched** — routing table unchanged apart from the new host;
    `matteolandi.net`, `aspettandoemma.com`, `wedding.matteolandi.net` all still 200.
    PASS

Not yet done: drawing from a phone on cellular, and eyeballing the 101 upgrade in real
browser devtools (item 5's scripted check is the automated stand-in).

### Seeding the pinned room — done (2026-08-16, crafted seed)

The original ~69KB drawing was never recovered (local copy overwritten with `{}` on
2026-08-15; no laptop backup). Instead, room `20220402.b4t4fmyrcf` was seeded with a
generated welcome message: `seed/gen-seed.js` renders text as stroke shapes
(`seed/seed-state.json`, 76 shapes). Procedure used (the app must be DOWN when the
file lands, because the SIGTERM flush overwrites `state.json` on every shutdown):

1. `docker stop once-app-whiteboard-party.a7d346-caec93` (flushes current state).
2. Pull `state.json` from the volume to the laptop, merge the seed into it (the seed
   file alone would wipe every other live room), push the merged file back.
3. `cp` it over `/var/lib/docker/volumes/once-app-whiteboard-party.a7d346/_data/state.json`,
   `chown 1000:1000`, `docker start` — state is read once at boot.

Volume (previously uncaptured): `once-app-whiteboard-party.a7d346`, mounted at both
`/storage` and `/rails/storage` in the container. Verified after restart: `/up` 200,
pinned room 200 serving all 76 `seed-*` shapes over websocket `init`, the one
pre-existing room with a drawing intact, unknown rooms still 404.

Note: the room is NOT read-only — any visitor can draw over or clear the seed and the
next flush persists that. Tracked as bead `whiteboard-party-bzh.13`.

## Second deploy (2026-08-16): read-only pinned room + landing redirect

Shipped commit `f6d2a32` (bead .13): the pinned room rejects draw/undo/redo/clear
server-side (`init` now carries a `readonly` flag; the client hides drawing controls
and switches to panning), and `GET /` lands on the pinned room instead of `/new`
(fallback to `/new` if the room is ever missing from state).

Deploy path learnings:

- Pushing a new `:latest` did NOT roll the app within 15 minutes — `--auto-update`'s
  cadence is longer than that (or triggered otherwise). Don't rely on it for prompt
  deploys.
- `once deploy` fails with `hostname already in use` for an existing app. The forced
  update that worked (on box): `docker pull ghcr.io/iamfirecracker/whiteboard-party:latest
  && once update whiteboard.party --image ghcr.io/iamfirecracker/whiteboard-party:latest
  --env NODE_ENV=production --env STATE_FILE=/storage/state.json` (explicit pull first,
  in case `once update` skips pulling when the image ref string is unchanged).

Verified from the laptop after the update: `/` 302 → pinned room; `/new` still creates
rooms; `/up` 200; pinned room `init` has `readonly: true` and all 76 seed shapes;
draw/undo/redo/clear over websocket produce no echoes and no state change across
reconnect; a normal room still accepts and persists drawings (`readonly: false`);
the other three apps still 200. Restart preserved the seeded state (SIGTERM flush).

## Third deploy (2026-08-16): pinned room ephemeral instead of read-only

Shipped commit `32c4fcc` (bead .14), superseding the second deploy's read-only
behavior — hiding the drawing controls looked bad. The pinned room now serves the
full toolbar; draw/undo/redo/clear broadcast live to connected clients exactly like
normal rooms, but the server never mutates `state[room]` for `EPHEMERAL_ROOMS`, so
every reconnect/refresh (and every restart/flush) resets it to the seeded drawing.
`init` carries `ephemeral` (the `readonly` flag and the client's `enterReadonlyMode`
gating are gone). Accepted trade-off: late joiners miss earlier ephemeral strokes, so
client histories can diverge until a refresh — no server-side session history on
purpose.

Deployed with the forced-update one-liner from the second deploy. Verified from the
laptop: `/` 302 → pinned room; two websocket clients see each other's draw/undo live
and clear reaches only the non-sender (normal protocol semantics); a fresh connection
gets exactly the 76 `seed-*` shapes back; a normal room still persists across
reconnect (`ephemeral: false`).

## Fourth deploy (2026-10-24): Node.js 26.12.1 (Node2Shell fix)

Shipped commit `81d0714` (bead vxj): base image `node:22.23.2-alpine` →
`node:26.12.1-alpine`. 22.23.2 was affected by Node2Shell (CVE-2026-111497, an
out-of-bounds write in the bundled Brotli decoder) and the other CVEs in the
2026-10-21 Node.js security release; 26.12.1 is the latest release and carries the fixes for all of
them. The app itself never decompresses Brotli (Express 4's body-parser has no Brotli
support, socket.io only compresses, `responseInterceptor` is unused), so exposure was
low, but the upgrade was taken anyway. Image `:81d0714` / `:latest`, linux/amd64,
digest `sha256:c6d92c7bb096…`.

Deployed with the forced-update one-liner from the second deploy, plus
`--auto-backup --backup-path /var/backups/once` (`once update` recreates the container
from the flags it is given, so the backup settings were passed again to keep them).
The container reported `node --version` → `v26.12.1` on box. Verified from the
laptop: `/up` 200; `/` 302 → pinned room; `/new` creates a room (200); unknown room 404;
two websocket clients (`transport: websocket`) see each other's draw; the pinned room's
`init` has all 76 seed shapes with `ephemeral: true` (so `state.json` was read back
after the container was recreated); the other three apps still 200. The only new log
output is a harmless `DEP0060` (`util._extend`) deprecation warning from
http-proxy, which http-proxy-middleware depends on.

## Fifth deploy (2026-12-18): Node.js 26.15.1 (CVE-2026-143945)

Shipped commit `3f0557d` (bead wuc): base image `node:26.12.1-alpine` →
`node:26.15.1-alpine`. Node.js 26 up to 26.15.0 is affected by CVE-2026-143945
(critical, announced 2026-12-17): `JSON.parse()` on certain deeply nested, malformed
input corrupts V8's memory even though it throws, so catching the `SyntaxError` does
not help. The Node.js project reproduced remote code execution against a minimal HTTP
app with no nginx in front. This app was exposed. Socket.IO decodes every client
packet with `JSON.parse`, rooms need no login, `draw` payloads are rebroadcast to the
room, and Kamal Proxy, not nginx, fronts the container. Image `:3f0557d` / `:latest`,
linux/amd64, digest `sha256:2a1808fabb3f…`.

Checked locally first with the volume run from "Local verification": `node --version`
→ `v26.15.1`, and the HTTP routes and two-client websocket sync passed. Deployed with
the same pull and `once update` as the fourth deploy, `--auto-backup --backup-path
/var/backups/once` included, which left the container's `once` label settings as they
were. The new container `once-app-whiteboard-party.a7d346-161e90` runs the pushed digest
and reports `node --version` → `v26.15.1` on the box. Verified from the laptop:
- `/up` returns 200.
- `/` redirects (302) to the pinned room, and an unknown room returns 404.
- `/new` creates a room.
- Two websocket-only clients see each other's draw, and a fresh connection's `init`
  carries it.
- The pinned room's `init` has all 76 `seed-*` shapes, with `ephemeral: true`.
- The other apps still answer.

## Sixth deploy (2026-12-30): HTTP response compression

Shipped commit `18da57c` (bead olh): the `compression` middleware, mounted after the
Socket.IO proxy and before the static routes. Neither Express nor Kamal Proxy compressed
anything before, so a first visit transferred 4.9 MB, 4.3 MB of it `p5.js`. Image
`:18da57c` / `:latest`, linux/amd64, digest `sha256:c87024b12b9e…`.

Checked locally first in a container: gzip served, and draw and undo synced between two
browsers. Pushing `:latest` had not rolled the app after 30 minutes, so it was deployed
with the same pull and `once update` as the fifth deploy. Verified from the laptop:
- `p5.js` with `Accept-Encoding: gzip` is 668,673 bytes instead of 4,318,061, and is
  identical to the original once decoded. It downloads in about 1.5 s; earlier the same
  day, over a slow link, it took 15–22 s.
- A first visit to the pinned room transfers 834 KB.
- `/up` returns 200, `/` redirects (302) to the pinned room, and an unknown room returns 404.
- Two browsers in a new room see each other's draw and undo over `wss`.
- The pinned room's `init` has all 76 `seed-*` shapes, with `ephemeral: true`.
- The other three apps still return 200.

Check compression with a GET, not `curl -I`: the middleware skips HEAD requests, so their
responses never show `Content-Encoding`. The CPU cost on the box was not measured;
responses are compressed on every request, with no cache.

## Seventh deploy (2026-12-31): strokes drawn up to the pointer

Shipped commit `37a4a1d` (bead f8c), a client-only change: new strokes reach the pointer
from the first move on, and a finished stroke stays visible until the server echoes it.
Image `:37a4a1d` / `:latest`, linux/amd64, digest `sha256:7428e8251b80…`.

Checked locally first: `scripts/verify_drawing.js` passed against the linux/amd64 image in
Chrome, and against an arm64 build of the same app code in Chrome, WebKit and Firefox.
SSH from the session was refused again, and a `!` command cannot ask for the key's
passphrase, so the pull and `once update` of the sixth deploy were handed to the operator to
run in a terminal; the new version was live by 12:28 CET. Verified from the laptop:
- `/public/main.js` is identical to the commit.
- In a new room, ink spans from the press to the pointer after a single move, and a finished
  stroke is missing in 0 of 90 frames while the next one starts.
- Two browsers see each other's draw and undo, without page errors.
- The pinned room's `init` has all 76 `seed-*` shapes, with `ephemeral: true`.
- `/up` returns 200, `/` redirects (302) to the pinned room, and an unknown room returns 404.
- `p5.js` is still served compressed, and the other three apps still return 200.

Not checked: CPU, memory and backup settings on the box. Tabs opened before the deploy keep
the old client until reloaded; the two versions work together in one room.

## Backups (layer 2: ONCE app-aware)

Two layers: layer 1 is DigitalOcean's daily whole-disk snapshots of the droplet (the
myvps repo's concern, already in place), layer 2 — this section — is ONCE's own
app-aware backups of the app's only persistent state, `state.json` in the volume
`once-app-whiteboard-party.a7d346`, written on box and pulled to the laptop.

### The `once` backup surface (verified 2026-08-16)

- `once backup <host> <filename>` — one-shot backup of an app to a file. It pauses the
  container for the duration (~0.3s for this app's small state), writes the file,
  resumes. The output is a gzipped tar: a test backup came out at 10463 bytes from an
  original 43008. Mode `0600`, owner root. Beware: a manual backup also stamps
  `lastBackup` in ONCE's state, which **defers the next automatic backup by up to
  24 h** — the full story is in myvps INFRA.md, "ONCE auto-backups — the
  phantom-success incident".
- `once restore <filename>` — restores an app from a backup file.
- `--auto-backup` / `--backup-path` turn on periodic backups: one archive per app per
  24 h (driven by `once-background.service`), named
  `<app>.<hash>-<YYYYMMDD-HHMMSS>.tar.gz`, trimmed on box after 30 days. Enabled with
  (on box, the settings-only form of `once update` — note it recreates the app
  container, so pass the full env again):

  ```bash
  once update whiteboard.party \
    --auto-backup \
    --backup-path /var/backups/once \
    --env NODE_ENV=production \
    --env STATE_FILE=/storage/state.json
  ```

  `/var/backups/once` — flat, not a per-app subdirectory — is the box convention: the
  other auto-backed-up apps write there, `bin/myvps-review`'s weekly check watches
  exactly that directory at depth 1, and the path is plain on-disk so layer 1's
  snapshots capture the archives too. (First enabled 2026-08-16 pointing at a
  `whiteboard-party/` subdirectory by mistake — invisible to that check; corrected to
  the flat path 2026-08-17.)

### The laptop pull — myvps repo's job

Everything after the archive lands on disk — the off-box pull, per-app freshness
monitoring, the daily laptop schedule — is box ops, not app deployability, and lives in
the myvps repo: `bin/pull-once-backups` +
`launchd/com.matteolandi.once-backup-pull.plist`, documented in INFRA.md under "ONCE
auto-backups". Archives land in `~/Backups/once/` on the laptop. (This repo briefly held
a whiteboard-only pull script on 2026-08-16; it moved there, generalized, the next day.)

### Restoring

Manual, on the box:

```bash
once restore /var/backups/once/<archive>.tar.gz
```

If the archive only exists on the laptop (`~/Backups/once/`), push it over first:

```bash
scp -P 2222 -i ~/.ssh/id_myvps <file> root@100.109.29.49:/tmp/
```

A restore has not been exercised yet; the above is what the commands are documented to
do. The record of the first real restore test goes here once it has been run.

## Box state (2026-08-14)

- `once` v0.3.0 at `/usr/local/bin/once`, `once-background.service` running.
- Kamal Proxy already running as container `once-proxy` (`basecamp/kamal-proxy:once-01`),
  bound to 80/443 — contrary to the earlier assumption that it would first appear with
  our deploy. `docker exec once-proxy kamal-proxy list` shows the routing table.
- App containers are named `once-app-<name>.<hash>`; namespace defaults to `once`
  (`-n` flag to change, not needed).
