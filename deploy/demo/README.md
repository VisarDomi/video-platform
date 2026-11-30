# The demo pod

All of Video Vault against its simulator, in one rootless Podman pod, the way production
runs: three made-up tennis broadcasters (Baseline, Netcord, Deucecast), each with about 40
players who stream a few sessions a day at their own times, a file host (Kitbag) and a video
host (Clipyard, or Reelbase), and the real services working them. The auth daemon keeps the
Baseline account signed in; its account follows 12 players. The downloader backs up the
players on the PC's download lists (5 on Baseline, 3 each on the others) whenever they go
live, and nobody else; add one on the website or with "+" in the phone's live app and they
are backed up from then on. The server repairs and closes the backups and serves the website
and the iPhone apps, the file-host queue copies single files, and the pipeline converts,
describes, uploads and verifies the offsite copy.

```sh
npm run demo          # deploy/demo/demo.sh start: a fresh demo (the image rebuilt when the sources changed)
npm run demo:down     # deploy/demo/demo.sh stop: stopped, and everything it made deleted
deploy/demo/demo.sh status
podman logs -f video-vault-demo-services
```

| On the host | What |
|---|---|
| `https://localhost:29999` | the website: recordings, the viewer, the download lists |
| `https://localhost:28791` | the pipeline dashboard |
| `https://localhost:29998/api/file-host/health` | the file-host queue |
| `https://localhost:28081` … `28087` | the simulated sites (live sites A–C, file host, form host, API host) |
| `https://localhost:28080` | the simulator's control API (`/state`, clock, site actions) |

Inside the pod every service keeps its usual port; the host sees them 20000 higher, so the
demo never meets a deployment on the same machine. Nothing is shared with the host but the
published ports and the `video-vault-demo` volume.

## What runs

`players.mjs` writes the scenario (`packages/simulator/scenarios/demo.json`) and the first
download lists from one seed: the players (made-up names, each site its own handle style),
their seeded day plans (4 to 6 sessions of 20 to 90 minutes, so a site has 5 to 10 live
most of the time), the account's follows, a few players on two sites under different handles,
a few handle changes during the first hours, and the faults, attached to listed players'
sessions so the backups meet them. The lists start with players who are live, so recording
begins at once.

`supervisor.mjs` is the pod's entrypoint. On the first start it prepares the simulator's
media (your videos when a folder is mounted at `/media`, otherwise three generated test
patterns), makes a certificate, and writes the sites file, the account files and the download
lists (`download-lists.json`; later edits stay). Then it starts the simulator and each
service, and restarts a service that exits. The description model is a stand-in that answers
in the descriptor's format; `DEMO_MODEL_URL` points the pipeline at a real one.

The pipeline uploads only the recordings someone kept in the viewer: published into a site's
`edited/` folder with a ready checkpoint, as a cut does. So that the demo runs on its own, the
supervisor keeps all of each finished recording five minutes after it appears, through the
server's API as a cut that keeps every segment does (`DEMO_AUTO_SAVE_MINUTES`;
`DEMO_AUTO_SAVE=0` leaves the choice to you, on the website or the phone).

Settings, in `video-vault-demo.yaml`:

- `DEMO_DESTINATION`: `form-host` (Clipyard, the default) or `api-host` (Reelbase); `demo.sh start
  --destination api-host` sets it.
- `DEMO_CERT_HOSTS`: more names or addresses for the certificate, e.g. the PC's LAN address
  so a phone can open the website. Or mount a certificate the phone already trusts at
  `/demo/home/.local/share/mkcert/pwa` (`cert.pem`, `key.pem`). A phone or another computer
  reaches the demo on the host ports 29998–29999, 28791 and 28080–28087, so a host firewall
  must let the LAN in on those.
- `DEMO_CLEANUP=1`: let the pipeline free a converted copy once the video host accepted its
  upload and the file's SHA-256 still matches the receipt. It never deletes a backup.
- A folder of videos mounted at `/media` (commented out in the YAML).
- The container is limited to two CPUs and 4 GiB.

## On demand

The demo runs when you need it, to show or record Video Vault, and not otherwise. Each
backed-up stream writes about 1 GB an hour; the lists start with live players, so the first
hour writes the most (8 streams at once, about 9 GB), and later about 2 to 3 GB an hour. It
converts on two CPUs, far slower than it records, so a demo left on would fill the disk. Only
the streams being backed up or watched cost CPU: the simulator serves the 120 players lazily
and logs its ground truth only for the streams someone requests (`--publish requested`),
about 7% of a core with 8 backups running and nothing with none. `deploy/demo/demo.sh`:

- `start [--hours N] [--destination form-host|api-host]` stops any demo first and starts a fresh one: a new volume, the image
  rebuilt only when the sources changed (labelled with their hash). It stops itself after N
  hours (default 8; `--hours 0` never), a transient systemd timer.
- `stop` stops the pod (SIGTERM: the supervisor ends the worker first and the simulator last,
  within 60 s) and deletes its volume and the timer. Nothing of the demo is left.
- `install` adds `video-vault-demo-cleanup.service`, which runs `stop` at every boot: a
  demo cut off by a power loss or a reboot never comes back by itself (the pod's restart policy
  is OnFailure, which Podman does not restart at boot) and its data is removed. It also links
  `video-demo` into `~/.local/bin`.

A deployment's own settings live in a folder the script mounts read-only at `/demo-config`
(`~/.config/video-vault-demo`, or `$DEMO_CONFIG_DIR`): `cert.pem` and `key.pem`, a certificate
its phones already trust, naming `127.0.0.1` and `localhost` (the services inside the pod use
them) and the address phones open, with its issuing CA appended to `cert.pem`; and
`<site>-phone-key` files, the keys its live apps were built with (`apps/ios`). The demo copies
them into place at start, so the apps keep working across fresh starts.
