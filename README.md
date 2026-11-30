# Video Vault

A self-hosted backup for live video. It backs up live streams as they happen, repairs and
closes the recordings, lets you watch and edit them on an iPhone over the home network,
converts them, describes them with a local vision model, and keeps a verified offsite copy
on a video host. It runs unattended on one PC and is built to survive a power cut at any
moment.

The recording on the PC is the **backup**; the copy on the video host is the **offsite
copy**. Video Vault never deletes a backup. The only file it frees is the converted copy it
made for an upload, and only after the host accepted that upload and the file's SHA-256
still matches the receipt. Backups are deleted by hand, when the disk needs room.

It runs every day in production. A test program with its write rules lost no saved data in
160 random power cuts of a virtual machine; with ordinary writes it lost data in 17 of 30
([deploy/vm/README.md](deploy/vm/README.md)). `npm run demo` runs all of it against a
simulator ([Running it](#running-it)).

## What it does

1. **Back up live streams.** You follow players on the live sites and put a few on the PC's
   download list (on the website, or with "+" in the phone's live app). Whenever one of them
   goes live, the downloader records the stream segment by segment, each written durably,
   switching edges when one fails and accounting for every missing segment: the site's skip
   or its own miss. The auth daemon keeps the site accounts signed in, unattended.
2. **Repair.** When a stream ends, the server's finalizer checks every segment, repairs what
   can be repaired and publishes the backup into the library, resuming from a checkpoint
   after a crash.
3. **Watch and edit on the iPhone.** Native apps play the backups over the home network
   (one per site, and one for the file host's single files), keep their place across kills
   and lock screens, and edit: keep, cut, return to the backup, markers. A live app shows the
   followed players who are live now and plays their streams; "+" puts the player on the
   PC's download list. Its Safari extensions add the same button to the other sites and a
   send-to-PC button to the file host. Offsite browses the offsite copies.
4. **Convert and describe.** The pipeline converts each kept recording and describes it with
   a local vision model (llama.cpp) for the title and description.
5. **Keep a verified offsite copy.** It uploads to the video host under a daily allowance
   per network (a second uplink optional), never uploads the same recording twice, verifies
   the copy online a day later, and remembers removals so a removed recording is never
   uploaded there again.
6. **Run unattended and survive power cuts.** Every service is a user systemd unit; every
   durable write and ledger change is crash-safe, and a restart resumes, never redoes or
   skips.

The core knows no site. Live sources, file hosts, video hosts and the way recordings are
described are **plug-ins** behind a small SDK. This repository ships the core, the SDK, a
**simulator** of every kind of site, and public plug-ins written against the simulator, so
the whole system runs end to end without touching a real service. The simulated live sites
are three made-up tennis broadcasters, each a different kind of live site: **Baseline**
(`ts-live`: account-gated HLS over MPEG-TS), **Netcord** (`ladder-live`: an HLS address from
a control-channel handshake) and **Deucecast** (`fmp4-live`: fMP4 from several CDN edges).
Each has about 40 made-up players who stream a few sessions a day at their own times, so 5
to 10 are live at any moment; the demo account follows 12 on Baseline and the PC records the
few on its download lists. The file host is **Kitbag**; the video hosts are **Clipyard** (a
browser-driven form host) and **Reelbase** (an API host). Recordings are described with a
tennis content profile.

## What is in here

| Path | What it is |
|---|---|
| `packages/sdk` | The plug-in contracts (site, live capture, catalog, sign-in, file host, destination, content profile), the plug-in registry and a crash-safe plug-in store |
| `packages/downloader` | The backups: HLS playlists polled per listed player, segments written durably, edge failover, honest gap accounting |
| `packages/server` | The API, finalization (repairing and closing backups), download lists, the backend of the website and the iPhone apps |
| `packages/auth` | Keeps every site's sign-in fresh, in one place |
| `packages/pipeline` | Conversion, description, upload and verification of the offsite copy: a SQLite ledger with a state machine, a daily upload allowance per network (a second uplink optional), retries that never duplicate an upload, removal bans, freeing a converted copy only on a matching receipt, and a dashboard |
| `packages/descriptor` | Describes a recording with a local vision model (llama.cpp) for its title and description |
| `packages/app` | The website: lists, a viewer with editing, phone-first gestures |
| `packages/live-extensions` | Safari web extensions built from each plug-in's `extension.json`: download-list bars for live sites, send-to-PC for a file host |
| `apps/ios` | The iPhone apps (Swift, one engine): a local app per site and one for the file host that play and edit the PC's backups ("Baseline local", "Netcord local", "Deucecast local", "Kitbag local"), the live app for the account-gated site ("Baseline": the followed players who are live, their streams, "+" for the download list; it hosts the Safari extensions), and the offsite-copy browser ("Offsite"), with walk-throughs on a simulator ([apps/ios/README.md](apps/ios/README.md)) |
| `packages/simulator` | Simulated live sites, a file host and two video hosts (a browser-style form host and an API host), with seeded player schedules, faults, a ground-truth log and a checker |
| `plugins/*` | Public plug-ins for the simulated sites: `ts-live` (Baseline, an account-gated live source, with its sign-in), `ladder-live` (Netcord), `fmp4-live` (Deucecast), `file-host` (Kitbag: single files copied to the PC), `form-host` (Clipyard), `api-host` (Reelbase): the video hosts |
| `profiles/tennis` | The tennis content profile: the descriptor's prompt, the description footer and the tags |
| `e2e/` | End-to-end runs: the real downloader and auth daemon against the simulated live sites (`npm run e2e:capture`), the real pipeline against either simulated destination (`npm run e2e:pipeline`, `-- --destination api-host`), the second uplink's carrier, runner and office lane (`npm run e2e:uplink`), the real file-host queue against the simulated file host, killed mid-transfer (`npm run e2e:file-host`) |
| `deploy/demo` | The whole platform against the simulator in one rootless Podman pod, on demand (`npm run demo`; stopping it, or a power cut, leaves nothing behind) |
| `deploy/vm` | A QEMU harness that hard-resets a VM at random points and checks every invariant after each boot |
| `systemd/` | The user services |

A deployment's own plug-ins, configuration and operations live in a separate private
repository, checked out at `private/`. The core finds them through the sites file, so it
never imports one (a test enforces it).

How it fits together, one backup from live stream to verified offsite copy:
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). Things that broke and the tests that hold the
fixes: [docs/STORIES.md](docs/STORIES.md).

## Ideas worth a look

- **A backup is never deleted by the system.** Only a converted copy is freed, and only on
  the host's acceptance plus a matching SHA-256; the receipts stay.
- **No lost or duplicated work across a power cut.** Every durable write is temp file +
  fsync + rename + directory fsync; every ledger change is one SQLite transaction, a new
  ledger included (tested by killing the process in the middle of creating one); the VM
  harness cuts power for real.
- **The creation boundary.** A destination plug-in says when the offsite copy comes into
  existence on the third-party host (at the metadata form, or when the transfer starts).
  Before it, a failure is a plain failure; after it, the attempt is confirmed against the
  host's list, never retried blind.
- **"Absent" needs proof.** A video may count as absent from the third-party host only
  after a complete listing; a cached page or a page that should exist but fails is
  inconclusive.
- **Removed means never again.** An offsite copy the host removed is recorded and that
  recording is never uploaded there again.
- **Bytes are reserved before they leave**, so the upload allowance holds even when a
  transfer dies halfway.
- **Only what someone watches costs CPU.** The simulator computes playlists and segments
  when asked; its ground-truth log follows only the streams being requested, so a demo of
  120 players costs about what the few recorded ones do.

## Running it

Node 22, ffmpeg, and the system Chromium (`/usr/bin/chromium`; browsers that Playwright
downloads are never used).

```sh
npm ci
npm run build:backend
npm test -w sdk && npm test -w pipeline
npm run build -w simulator && npm run build:sim-plugins
npm run test:sim-plugins
npm run e2e:capture     # about two minutes
npm run e2e:pipeline    # about twenty seconds
npm run e2e:pipeline -- --destination api-host
npm run e2e:uplink      # about a minute
npm run e2e:file-host   # about a minute
```

Or the whole platform at once, against the simulator, in a Podman pod (Podman only):

```sh
npm run demo            # then https://localhost:29999 (see deploy/demo/README.md)
```

## Licence

MIT, see [LICENSE](./LICENSE).
