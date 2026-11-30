# How Video Vault works

A guided tour: one backup from a live stream to a verified offsite copy, then the three ideas
everything else rests on (crash safety, the plug-in boundary, proof before action) and how
each one is tested. Every claim names the code or the command that holds it.

## One backup's journey

```
 live site ──► downloader ──► .pending ──► server finalizer ──► library ──► pipeline ──► video host
   ▲  (plug-in: who is live,     (durable      (integrity check,      (website,   (convert, describe,   (plug-in: upload,
   │   playlists, failover)       segments)     repair, checkpoint)    phone apps) upload, verify)       list, probe)
   └── auth daemon keeps the account signed in (plug-in: SiteAuth) ── credential store ──┘
```

The recording the downloader writes is the **backup** (the API and the website say `backup`;
list rows still carry the type `"original"` that installed phone apps match); the copy the
third-party video host keeps is the **offsite copy**. The system never deletes a backup.

1. **The sites file** (`~/.local/share/video-services/sites.json`) names the live sites, file
   hosts, upload destinations and content profile a deployment uses, each by the package of
   its plug-in and with its own config block. Every service loads the same file through
   `packages/sdk` (`registry.ts`); no service knows a site by name.
2. **The auth daemon** (`packages/auth`) signs in the accounts the sites file names and keeps
   their sessions fresh: a rotating refresh token, the session token, and short-lived
   stream tokens, renewed on the plug-in's intervals. It is the core's credential store's
   only writer: the session goes to the disk durably whenever it changes, the stream tokens
   only to memory (they expire in seconds, so their renewal never waits on the disk). Failures are
   decisions, not strings: the plug-in classifies each one as an outage (keep the tokens),
   a rejected session (sign in again), a verification request, or something only a person
   can fix (stop signing in).
3. **The downloader** (`packages/downloader`) asks each site who is live among the players on
   the PC's download list for that site, and backs up each live stream: it polls the playlist, writes every segment
   durably under `<downloads root>/<site>/downloaded/.active/<folder>/`, switches to
   another copy of the stream when an edge fails, and accounts for every sequence number:
   a segment the site skipped is logged as the site's, one the client missed as its own
   (`SEQUENCE-GAP`). Stream tokens come from the credential store on every request, so a
   renewal reaches the next poll without a restart. When a stream ends, the folder moves
   to `.pending`.
4. **The server's finalizer** (`packages/server`, `mediaIntegrityFinalizer.ts`) watches
   `.pending`, checks every segment, repairs what can be repaired, and publishes the folder
   into the library; a checkpoint per recording (SQLite) lets it resume after a crash. The
   server also serves the website, the iPhone apps and their API: lists, the viewer, editing
   (keep, cut, return to the backup), and the download lists (through each site's catalog
   plug-in), on the home network.
5. **The pipeline** (`packages/pipeline`) discovers the recordings kept in the viewer and moves each
   through a state machine in a SQLite ledger: provenance (the channel's pages, from the
   server), conversion, description (a local vision model with the content profile's
   prompt), joining short pieces, upload, and verification a day later. Its campaign
   worker runs, under a daily byte allowance per network, either one step at a time or (with
   a second uplink) three lanes at once: conversion on the CPU, description on the GPU and
   upload on the network, each taking the oldest recording waiting for its stage. It never
   deletes a backup. The only file it frees is the converted copy it made for the upload,
   and only once the video host accepted the upload and the file's SHA-256 still matches the
   receipt; the receipts stay. Backups are deleted by hand, when the disk needs room: once
   every offsite copy of a backup has been verified, `move-recordings` moves it to the
   Desktop for a person to delete.
6. **The destination plug-in** speaks the video host's protocol: sign in, transfer, create
   the video, list the account's uploads, and probe one. The core owns everything that
   must not go wrong around it: attempts, reservations, retries, verification, removal
   bans and cleanup.

## A second uplink

Uploads can also leave from a second network (the sites file's `uplink` section), with its
own daily allowance. The PC stays the **single writer** of the ledger: the other network's
machine runs only a **runner** that performs one upload when the PC tells it to (JSON lines
over an ssh session) and holds no state that matters. The PC reserves the bytes, records the
attempt, and records each progress and evidence report durably before the runner may go on,
so the creation boundary and every settlement are the PC's unchanged code; the runner checks
its network (the default gateway's hardware address) and the file's hash before anything
leaves, uploads on the PC's shared session without ever signing in, and stops when the PC
stops pinging. Files reach it on a **carrier** drive: the PC copies the ready recordings
beyond home's reserve to it (file first, read back against the ledger's hash, then the
row), keeps its own copy until the site accepted the upload, and alone deletes from the
drive; a pull at any moment leaves a state the next pass repairs. With the section,
conversion runs ahead of uploads up to one carrier's worth plus two days of home's
allowance, and a held upload holds uploads only. One in-process **account slot** lets one
upload or uploads-list scan run at a time across both networks.

Single files take a shorter road: a **file host** plug-in knows a file host's pages, and the
core's queue (`dist/fileHosts.js`) copies the original file into a local library, resuming
interrupted transfers only on proof that the entity is the same.

## Crash safety

The platform runs unattended on one PC, so a power cut can come at any instant. The rules:

- **Every durable file write** is a temporary file, fsync, rename, then fsync of the
  directory (`writeFileDurably` in `packages/sdk`). A reader sees the old file or the new
  one, never a torn one.
- **Every ledger change is one SQLite transaction** (WAL, `synchronous=FULL`), the creation
  of a new ledger included.
- **Progress is recorded before it happens**: upload bytes before they leave (so the budget
  never undercounts), the "creating the remote copy now" phase before the request that
  creates it, a file-host transfer's fsynced offset before more bytes are trusted.
- **A restart resumes**, it never repeats: the finalizer from its checkpoint, the pipeline
  from the ledger's state, a file-host transfer from its last fsynced byte, an upload by
  confirming the uncertain attempt before any retry.

The VM harness (`deploy/vm`) checks the rules against real power cuts: it hard-resets a QEMU
guest at random points and checks every invariant after each boot. A journal written by the
rules lost nothing in 160 cuts (130 with QEMU's `writeback` cache, 30 with `unsafe`); the same
journal without the fsyncs lost acknowledged records in 17 of 30 under `writeback`
(`deploy/vm/README.md` has the table and the raw results).

## The plug-in boundary

The core knows no site. `packages/sdk` defines the contracts (live capture, catalog,
sign-in, file host, destination, content profile) and the core reaches plug-ins only through
the sites file. Two tests keep it that way: no core package imports a plug-in or anything
under `private/`, and a plug-in imports only the SDK, Node's built-ins and the dependencies it
declares (`packages/sdk/test/boundaries.test.mjs`).

This repository ships public plug-ins for a **simulator** of every kind of site
(`packages/simulator`): three live sites with different protocols (made-up tennis
broadcasters, about 40 players each streaming at their own times), a file host, a
browser-style form host and an API host. A real deployment keeps its own plug-ins,
configuration and operations in a private repository checked out at `private/`; nothing else
changes.

## Proof before action

The decisions that cost something if they are wrong are taken only on proof:

- **"Absent" needs a complete listing.** Before an upload, the third-party host's list of
  uploads must be read to the end and agree with the account's own count; a page that fails,
  a cached answer or a count that does not match makes the answer inconclusive, and the
  upload waits.
- **The creation boundary.** A destination plug-in declares when the offsite copy comes
  into existence: when its metadata form is submitted (form host), or when the transfer starts
  (API host). A failure before it is a plain failure; after it, the attempt is uncertain
  and confirmed against the list before anything is sent again.
- **Removed means never again.** An offsite copy the third-party host removed (gone from
  its complete list) is recorded at once, and that recording is never uploaded there again.
- **A null lookup is no answer.** When a live site cannot say who is live, the downloader
  keeps every capture running; only the site's explicit "nobody" ends one.
- **The network guard.** The file-host queue contacts only the hosts the plug-in names, over
  HTTPS on the default port, on every request and every redirect hop; a page that redirects
  to the cloud metadata address is refused. Other ports need the operator's own setting.

## How it is tested

| What | Command | Proves |
|---|---|---|
| Unit and contract tests | `npm test -w sdk`, `npm test -w pipeline`, `npm run test:sim-plugins` | each package and plug-in on its own |
| Capture | `npm run e2e:capture` | the real downloader and auth daemon against three simulated live sites with outages, skips, restarts, edge failover, damaged segments, renames and a token revocation; every recording judged byte for byte against the simulator's ground-truth log |
| Pipeline | `npm run e2e:pipeline` (`-- --destination api-host`) | the real pipeline from finalized backups to verified offsite copies: a refused word learned, sessions ended mid-campaign, a removal banned |
| Second uplink | `npm run e2e:uplink` | conversion ahead of a spent allowance, a carrier pulled mid-copy and repaired, the real runner refusing the wrong network, killed before and after the creation boundary, every recording uploaded exactly once from the other network and verified, the drive cleaned at home |
| File host | `npm run e2e:file-host` | the queue service against the simulated file host: an off-site redirect refused, a dropped transfer resumed, the service killed mid-transfer and resumed from fsynced bytes |
| Power cuts | `deploy/vm/harness run` | the durability rules under real resets |
| Everything at once | `npm run demo` | the whole platform in a Podman pod against the simulator |

The simulator logs everything it served (`truth.jsonl`), and its checker compares a
recording folder with that log: every segment exact, every miss and skip accounted for, so
an end-to-end run is judged by evidence, not by its own logs.

## Read next

- [Engineering stories](STORIES.md): things that broke, how they were found, and the test
  that holds each fix.
- The decisions behind each package: `packages/*/decisions.md`.
- Writing a plug-in: [`plugins/README.md`](../plugins/README.md).
- The simulator and its scenarios: [`packages/simulator/README.md`](../packages/simulator/README.md).
