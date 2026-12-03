# Deploy to the hardware

How to build the current working tree into the Docker image and update the running
instance on the test Pi. The instance runs a **locally-built** image
(`encore:test`), not the ghcr image in the repo's `docker-compose.yml`.

## Connection

Host, SSH login, and web credentials live in `.hardware` (never hardcode them). The
target is an aarch64 Raspberry Pi 4 (Armbian trixie). `PI_SSHKEY` is the path to a
gitignored private key in the repo root. Connect with:

```bash
set -a; . ./.hardware; set +a
SSH_OPTS="-i $PI_SSHKEY -o IdentitiesOnly=yes -o StrictHostKeyChecking=no"
SSH="ssh $SSH_OPTS $PI_USERNAME@$PI_IP"
```

## Layout on the server (`/opt/encore/`)

- `docker-compose.yml` — the deploy compose. `image: encore:test` (if it still says
  `ghcr.io/applied-chaos/encore:latest`, switch it once the first local build succeeds),
  `network_mode: host` (required: Spotify Connect login is mDNS and does not cross
  Docker's bridge). Do not edit to add a `build:` — the build is a separate step.
  It should match the repo compose's runtime options: `cap_add: [SYS_NICE]`,
  `ulimits: rtprio: 95`, and the `/run/udev` and `/run/dbus` read-only mounts.
- `build/` — a **plain source copy** (not a git checkout) used as the Docker build
  context. This is what you sync into; create it on first deploy.
- `config/`, `soloist-data/`, `soloist-cache/` — persistent bind mounts (config.yaml,
  the Spotify login, the binary cache). **Recreating the container preserves these;
  never delete or rsync into them.**

## Process

1. **Sync the working tree into `build/`.** Run from the repo root. `--delete` mirrors;
   the excludes keep local secrets, caches, and dev cruft off the server (the image's
   `.dockerignore` also drops most of these from the build context):

   ```bash
   rsync -az --delete \
     --exclude='.git' --exclude='node_modules' --exclude='dist' \
     --exclude='.soloist-data' --exclude='.soloist-cache' --exclude='.hardware' \
     --exclude='.impeccable' --exclude='.claude' --exclude='.pi-key' --exclude='config.yaml' --exclude='.env' \
     -e "ssh $SSH_OPTS" \
     ./ $PI_USERNAME@$PI_IP:/opt/encore/build/
   ```

   Preview first with `--dry-run --itemize-changes`; a checksum diff
   (`rsync -a -c --dry-run --itemize-changes ./src/ …:/opt/encore/build/src/ | grep '^<f.*c'`)
   confirms which source files actually changed.

2. **Build the image** (context is `build/`; the heavy apt layers are cached, so only
   the `npm ci` + `vite build` layers rebuild — ~1 min on the Pi):

   ```bash
   $SSH 'cd /opt/encore/build && docker build -t encore:test .'
   ```

3. **Recreate the container** from the deploy compose (uses the local image; no pull):

   ```bash
   $SSH 'cd /opt/encore && docker compose up -d --force-recreate'
   ```

4. **Verify health** (the container has a healthcheck; wait for `healthy`):

   ```bash
   $SSH 'for i in $(seq 1 20); do
     s=$(docker inspect -f "{{.State.Health.Status}}" encore-encore-1); echo "$s";
     [ "$s" = healthy ] && break; sleep 3; done
     docker ps --format "{{.Names}}\t{{.Image}}\t{{.Status}}"'
   ```

## Bluetooth on the test Pi

The Pi's host `bluetoothd` (BlueZ 5.82) runs with a powered `hci0` and no host
PipeWire/PulseAudio, so no host setup is needed. Check with `bluetoothctl show`. Pair a
speaker on the host with `bluetoothctl` (`pair`, `trust`, `connect`); its
`bluez_output.*` sink then appears in the container's `pw-dump`.

## Notes

- The recreate causes a brief service interruption — the running party audio drops for
  a few seconds. Confirm with the user before deploying if a session is live.
- The web session cookie is signed with the session secret **and** the web password,
  both in the persisted `config.yaml`, so an existing cookie usually survives a
  recreate. Re-login (`POST /login` with the `.hardware` web creds) if it doesn't.
- Config is the single source of truth (ADR-0010); it is never baked into the image.
  Change runtime settings in the web UI or `config/config.yaml`, not by rebuilding.
