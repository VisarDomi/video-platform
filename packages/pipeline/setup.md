# Durable video pipeline

This package owns the months-long per-recording processing queue: convert each
finalized edited recording, describe it, compose upload metadata, upload it to
the active provider and verify it online. It remains separate from Express; the
managed `video-pipeline` systemd user service runs its campaign worker.

## Campaign

The phone PWA at **https://192.168.1.197:8791/** visualizes the live pipeline,
queue, short batches, allowance and verification history. It stays available
while uploads are paused. [Dashboard setup and data meanings](dashboard/README.md).

The active generation is `production-v6` (`src/domain/productionVersion.ts`).
The campaign admits only `edited` recordings with an exact, current server
checkpoint (finalization report version 2, status `ready`) and orders them by
the timestamp in the folder name, oldest first, not by finalizer scan time.
Hidden directories and raw downloader folders are never admitted. Each
recording moves through convert → validate → describe → metadata → upload →
online verification.

- SQLite (`~/.local/share/video-services/pipeline/pipeline.sqlite`, override
  `VIDEO_PIPELINE_DB`; WAL, synchronous FULL, schema 17) holds recording state,
  transition events, leases, artifact hashes, description evidence, provenance,
  metadata, upload reservations/attempts, transmitted-byte accounting and remote
  identity. Recording IDs are the source folder names (datetime + alias).
- Provenance is resolved by the API server through `GET /api/{provider}/resolve`
  (each site plug-in's catalog says how: an alias registry, numeric IDs or a username
  lookup; server `https://127.0.0.1:9999`, override `VIDEO_SERVER_URL`), with
  grouped review and reusable manual overrides. Identifiers the server cannot
  resolve upload with the content profile's placeholder source (see
  `docs/upload-recovery.md`).
- Public titles are `<descriptive title> [<recording folder>]`, or
  `<descriptive title> [<recording folder> | part N]` for one shape of a split
  recording. Descriptions end with `Recorded:`, `Source:` and an optional
  `Alias:` line. The footer and the tags come from the content profile (the
  tennis profile: the site's ID and `tennis`).
- Upload identity is the local ledger plus the captured provider video ID and
  the exact bracketed title suffix; the model-written title is never used to
  find a video.
- Uploads are budgeted per day in `Europe/Tirane` (`VIDEO_PIPELINE_UPLOAD_TIMEZONE`),
  per uplink (the network the bytes leave from: `home`, plus the sites file's optional
  `uplink`). Home's daily amount is stored by `campaign:configure --daily-upload-bytes`
  (default 25,000,000,000 bytes); an uplink's is its `dailyBytes`. On day N of the local
  month N daily amounts are released, so unused allowance carries over until the month
  ends, and no more than twice the daily amount leaves in one local day. GB is decimal
  (1,000,000,000 bytes). Every transmitted byte, including failed/retried transfers,
  and outstanding reservations count against the uplink's allowance; bytes are billed
  to the uplink they left from. Campaign, direct upload and dry-run admission share
  these checks, including the 16 MiB request-overhead reservation. A quota wait keeps
  running intent and retries automatically after the next release; it needs no manual
  resume. `campaign:status` includes `uploadBudget` (home) and `uplinks` (each uplink's
  allowance: released, spent, spent today, reserved, available this month, room today
  and remaining bytes).
- File transfers belong to the destination's plug-in. It reports byte progress,
  which the ledger records durably, and the core decides what a failure means from
  the destination's creation boundary; see [upload recovery](docs/upload-recovery.md).
- Network commands require `VIDEO_PIPELINE_NETWORK_UPLOADS=1`. The managed
  worker verifies due uploads inline.

### Queue health and retained history

Use `python3 scripts/babysit_health.py` from the repository root for a human
queue summary, or add `--json` for monitoring. It separates current failed work,
actionable blocks, normal short waiting and recorded provider removals.
Service/journal/storage checks still run separately; a raw workflow-state count
is not a severity assessment.

Provider removals recorded in SQLite (`provider_removals`) automatically exclude
those recordings from re-upload to that provider (including inside short batches)
and from local cleanup. They require no manual acknowledgement in
`monitoring.json` and do not raise attention alerts; unrelated blocks or changed
failure reasons on the same recording remain actionable. A failed transfer
attempt is not a current failure once its recording has resumed.

Tests use temporary databases and monitor files:
`python3 -m unittest discover -s scripts -p 'test_babysit*.py'`.

## Conversion policy (resolution-policy-v6)

Every recording is converted; nothing is stream-copied and **no segment is
dropped**. Source folders and their playlists are never modified.

- **Shapes.** Segments are grouped by display aspect ratio (SAR applied, 1%
  tolerance; for fMP4 the last active `#EXT-X-MAP` owns a segment's size, MPEG-TS
  uses one whole-playlist keyframe scan). One shape is one upload (`full`).
  Several shapes are one upload each (`shape1`, `shape2`, … in order of first
  appearance), titled `<title> [<recording folder> | part N]`. Same shapes
  separated in time are joined in time order. The next shape is described and
  uploaded after the previous one is verified online.
- **Short footage.** Whole recordings and shape pieces below the active
  destination's minimum enter automatic same-streamer joining (below).
  Every shape is converted; small pieces do not become manual review items.
- **Size.** Each shape is scaled until it covers 1920×1080: at least 1920 wide
  **and** 1080 tall (a video host makes its 1080p version only from a source at least
  1920 wide, and names it by height; 4:3 becomes 1920×1440), keeping its aspect
  ratio, and never smaller than its largest picture: 1440p/4K keep their size. No crop, no
  padding; square pixels; zscale Lanczos, libx264 slow/CRF 16/yuv420p.
- **Portrait** pictures are turned 90° counterclockwise (`transpose=2`, head to
  the left) into a landscape frame. Artifacts are named
  `<id>.production-v6[-shapeN][-ccw].mp4`; `-ccw` tells the describe stage to show
  the model an upright copy (descriptor option `rotation: "clockwise"`).
- **Segment ownership.** The MPEG-TS scan streams the segment bytes in playlist
  order through one ffprobe keyframe pass; packet byte positions decide which
  segment owns a picture (a frame without a usable position fails the
  analysis). Discontinuities, init-map changes, observed size/SAR changes and
  MPEG-TS timestamp breaks (a segment whose first video timestamp is more than
  1 s off its run's EXTINF timeline: a reset or a jump) are input boundaries
  even when the playlist has no tag: each run is opened on its own through
  FFmpeg's concat demuxer, with EXTINF durations as the timeline, using
  temporary run playlists. A conversion more than 5 s longer than its segments
  fails instead of becoming an artifact.
- **Imperfect input is kept.** A segment that starts a run without a decodable
  keyframe joins the picture that follows it; such runs are decoded on their
  own (a run with no picture at all holds the previous frame and keeps its
  audio). Odd TS packet sizes and a size change inside a segment are warnings.
  Only zero-byte files are left out of the encoder input (they hold no media).
  Audio is stream-copied when the inputs allow it, else re-encoded once.
- **Sync.** Video encoder and track timestamps use a 90 kHz clock; MP4 edits use
  a 1 MHz movie clock. This preserves the source audio/video offset instead of
  rounding the video origin to a frame interval. Negative AAC pre-roll is normal:
  when audio must be encoded, FFmpeg's MP4 edit list/sample skip metadata handles
  its measured encoder delay. Never apply an assumed 2112-sample/44 ms correction
  to a recording. Capture and editing preserve provider bytes and timestamps;
  they do not use WebCodecs. Timestamp checks establish whether conversion adds
  skew, not whether an upstream camera/microphone feed was originally in sync.
- **Limits.** A short upload waits for automatic joining; other artifacts
  outside the active provider's limits are blocked, judged on their own
  duration/size. The limits are the destination plug-in's own
  (`DestinationPlugin.policy`).
- Local work without a `resolution-policy-v6` assessment is reset and
  converted again; uploaded recordings are not touched. The local-stage lease
  is 12 hours.

### Automatic same-streamer shorts

The campaign scans exact ready edited-source checkpoints every five minutes,
including recordings already held by the minimum-duration rule. It parks shorts
as `short_waiting`, resolves their provider's stable streamer ID, and continues
other work. No manual join command or additional service is involved. A short whose
streamer the server cannot name pools under the identifier it was recorded under
(`unresolved:<provider>:<identifier>`) and is asked about again hourly; its batch
uploads with an unknown source. Once the server names it, its parts not yet in a batch
move to that streamer's pool.

`short_parts` stores each source fingerprint, selected shape, duration, derived
playlist, streamer, destination and eventual batch. Only the same
streamer, source provider, destination and compatible display shapes (at most
1% difference across the whole group) can join. Portrait and landscape pools
remain separate. Clips are chronological and assigned once. Insufficient
compatible footage waits normally, without a manual-review notification.

At the destination minimum, the campaign creates a
normal pipeline recording. Everything public carries its first clip's name: the upload
title ends `[<first clip's folder>]`, the lookup identity and the description footer are
that folder's. Only the ledger key adds the members' hash
(`<first-recording prefix> joined-<hash>`, which also names the conversion file). Its
durable input playlist has per-clip discontinuities and distinct init maps, in
`artifacts/production-v6/joined-sources/<ledger key>/<first clip's folder>/`. Media entries link to the unchanged
backups, so the derived inputs retain no extra media bytes. The normal
conversion, validation, descriptor, metadata, upload and daily verification
stages process the batch. Actual encoded duration is checked too: an unsent batch
still too short returns for more footage rather than nesting joined batches.
Preparing batches does not change queue priority: the campaign compares capture
times across those batches, normal local stages, upload-ready recordings and
not-yet-admitted sources, completing the oldest work first.

Small shapes in a longer recording pool independently while its other shapes
keep processing. Every required part must be verified before a recording becomes
`cleanup_eligible`. Shared batch coverage creates no extra upload attempts or
bandwidth charges, and the manual cleanup commands understand it. A provider
removal applies to every included recording: grouping cannot bypass that ban.

Authority checks verify each backup and its server checkpoint before conversion
or upload. A changed or deleted input can cancel an unsent batch as
`short_cancelled`, returning usable members to their pools; unrelated work
continues. Deleted files are never restored. A batch with transfer history is
not discarded or duplicated automatically. Local deletion remains manual.

## Artifacts and generations

Artifacts live in `~/.local/share/video-services/pipeline/artifacts/production-v6/`
(`VIDEO_PIPELINE_ARTIFACTS_ROOT` overrides the common root;
`VIDEO_PIPELINE_STAGING` is accepted as an alias). Its `manual/` child holds
`remux-one` upscale variants. Older generation folders stay until explicitly
pruned. Loose files directly in the artifacts root are moved to
`legacy-production-v1/` whenever the campaign is resumed or prepared.

The database generation is versioned too. When `CURRENT_PRODUCTION_VERSION`
differs from the database's version, the next `campaign:resume` (or
`campaign:prepare`) performs a one-time rollover before changing the campaign
state. It refuses while the campaign is running, a recording lease exists, or
an upload attempt is active. It first saves and syncs a complete SQLite
snapshot under `pipeline/history/<old-production-version>/` (reported as
`historySnapshotPath`), then archives the old recording/upload history under
its version, retires those rows from the active workflow, moves their files
into `artifacts/<old-production-version>/`, and starts discovery again at the
oldest finalized source. Bandwidth accounting, provenance overrides, learned
rejected phrases, provider inventory, campaign provider/limit configuration,
source recordings and the finalization database are preserved.
`campaign:status` reports the active version and whether a rollover is pending.

A new generation reuses a whole-recording artifact from a history snapshot only
when it was produced under the current policy and recipe (`artifact-recipe-v4`)
from the same source fingerprint; split parts are never reused. Descriptions
are reused only through the descriptor's exact artifact-hash/prompt cache.
On a cache miss, an existing same-name generated MP4 cannot bypass conversion.
It is retained byte-for-byte under `artifacts/<generation>/.previous-recipes/<uuid>/`
before the new artifact is produced. This does not rewrite published copies,
alter remote ledger evidence, or enable automatic cleanup.

A description that is not cached starts the descriptor's llama-server, which holds
about 11 GB of RAM, and stops it when the description is written: the model holds no
memory between jobs. The upload's phrase rewrite starts and stops it the same way; in the
worker with three lanes (below) the two take turns, since the server has one port. The describe stage first waits until the machine has
`VIDEO_PIPELINE_DESCRIBE_MIN_MEMORY_GIB` (default 16) GiB available: until then the
campaign step is `resource_wait`, retried every 30 seconds, and the recording
keeps its state. Started on a machine short of memory, the server is killed by
the kernel and the recording would fail. It also waits while an uncapped `fstrim` runs: after a reboot ext4 re-trims all free space, which
can slow cold reads of the 8 GB model enough for startup to hit its ten-minute limit (a slice-capped
`fstrim` with a finite `wiops` limit in its cgroup's `io.max` does not block describing). A server
that still fails to start (it does not launch, exits, or misses its startup limit)
is the machine's trouble, not the recording's: the step is a `resource_wait`, the
server's output goes to the journal as `descriptor-start-failed`, and a later step
describes the recording again; the third failed start in a row fails the recording, so a
missing runtime or a broken model shows. While a local stage waits like this, a recording
already prepared for upload still goes ahead; nothing new is admitted.

### Accepted conversions and daily confirmation

The managed service sets `VIDEO_PIPELINE_CLEANUP=1`. This deletes **only matching
pipeline conversion MP4s after durable provider acceptance**: the complete file
transfer and successful metadata submission have a captured remote ID. A progress
counter, acknowledged chunk, submit click, or uncertain submission without an ID
cannot authorize deletion. Comparison-trial evidence and legacy published
rendition holds remain retained; unmatched older files are not guessed from names.

Before transfer, `upload_artifact_receipts` snapshots each part's path, size,
SHA-256, source identity and submitted metadata. Acceptance, the first daily
check and the seven-day retry deadline commit before deletion. Cleanup checks staging containment, regular files,
exact bytes and concurrent work, unlinks the MP4, flushes the directory and then
checkpoints deletion. The startup pass keeps a live heartbeat; stopping the worker
interrupts hashing without deleting or failing the unfinished receipt. A restart
retries interrupted cleanup, including the crash
window after the provider ID was saved but before the uploader returned. Artifact
ledger rows remain available after their file is gone.

Check the known remote ID every 24 hours from acceptance and require the existing
Full-HD playback verification. A ready copy verifies on that check, even during
its first week; only full verified coverage of every required part/batch makes the recording cleanup-eligible. If the
never-verified submission is still definitively absent, failed processing or still
processing without a public copy at least seven days after acceptance, queue
conversion/upload from the unchanged backup again. Retry only that part/batch, retaining other parts. A successful
retry deletes its new conversion and starts a **new** seven-day retry window
and daily checks. Other recordings continue during the wait. Auth/network/CDN failures remain inconclusive;
a published but uncertain rendition is retained for verification, checked daily (the
third-party host keeps a published copy; it is never uploaded again), indefinitely. Only an
explicit owner decision about named copies accepts one whose best version stays below
Full-HD as the offsite copy:
`accept-below-full-hd --remote-id <id> [--remote-id <id> ...] --apply` (worker stopped; without
`--apply` a preview; with the worker's `VIDEO_PIPELINE_CLEANUP=1`) verifies it as it is, ending
its daily check, releasing its conversion's retention hold and cleaning the conversion up, and
making its recording cleanup-eligible; its evidence keeps `accepted_below_full_hd` with the best
version found. Run again on an accepted copy, it finishes what an earlier run could not. It refuses any ID whose last check found no published copy or a Full-HD
version. Known provider
removals and previously verified copies later removed remain restoration bans.
All retry traffic counts against the uplink's allowance.

Backups (the downloader's and editor's folders) are **never automatically deleted or moved**.
Local presence lives separately in `local_source_presence`; source deletion never
erases recordings, state events, attempts, receipts, provider IDs, removal bans or
byte accounting. Remote confirmation continues without the backup. An absent or
changed source cannot be rebuilt: retain the pending check and source-unavailable
retry evidence, without blocking unrelated work. Restoring an unchanged source
lets the next confirmation queue its retry. There is no destructive missing-source
sweep. `VIDEO_PIPELINE_CLEANUP=0` can retain conversion files without disabling
source-presence tracking or daily verification/seven-day retry.

### Move files to the Desktop for manual deletion

Two standalone commands in the repository's `scripts/` directory are installed
in `~/.local/bin`:

```sh
move-conversions --dry-run    # preview conversions older than seven days
move-conversions             # move eligible conversions
move-recordings --dry-run     # preview source recordings older than one calendar month
move-recordings              # move eligible source folders
```

They move files on the same filesystem into
`~/Desktop/video-pipeline/move-conversions/<generation>/` and
`~/Desktop/video-pipeline/move-recordings/<provider>/<edited|downloaded>/`.
The user reviews and deletes them manually. Moving them does not free disk space.
Both commands also accept `--days N` to override their cutoff and `--json` for a
complete preview/result. They run without rebuilding or restarting any service.

- Conversion age is the later of its file modification and ledger validation
  dates, not the capture date in its filename. Current conversions move only
  after every part is verified. Retired conversions must be present in a history
  snapshot, absent from active work, and have their unchanged backup still
  available (or a fully verified current recording).
- Source age is the capture date in the folder name. A source must match the
  current ledger's exact provider, path, playlist and media fingerprint. Every
  upload part needs an accepted attempt and a verified remote ID/URL; pending
  confirmations, manual pieces, active work and matching provider-removal records
  prevent a move. A backup or Trash counterpart of an uploaded edited recording is
  not assumed to have an offsite copy. Unreferenced media also prevents a source move.
- Verification uses the pipeline's recorded destination evidence; these commands
  do not log in or perform a fresh crawl of the provider. Each review CSV includes
  the provider links. The ledger and remote identities remain intact after moves.
- A SQLite write lock protects the final state check and rename against the
  worker. Paths and source identity are checked again, partial files and symlinks
  are excluded, and an atomic no-overwrite rename prevents destination collisions.
  A move across filesystems is refused rather than copied.
- Each run writes `review-<time>.csv` and a durable `moves-<time>.jsonl` journal
  inside its review folder, recording both paths, sizes, reasons and upload
  evidence. Reruns leave already staged files alone. Nothing is deleted.

Tests use temporary folders and databases:
`python3 -m unittest discover -s scripts -p 'test_video_cleanup.py'` from the
repository root. Direct entry points are `scripts/move-conversions` and
`scripts/move-recordings`; both support explicit root/database arguments for tests.

The `verify_after` receipt column stores the seven-day retry gate, which never
moves; `upload_confirmations.confirm_after` is the next daily availability check.
Reopening the ledger does not reset a later daily backoff. There is no extra timer
or recurring task.

## Durable campaign controls

Campaign intent is stored in SQLite independently of worker lifetime.

```bash
npm run campaign:configure -w pipeline -- \
  --provider all --daily-upload-bytes 25000000000 --apply
npm run campaign:status -w pipeline
npm run campaign:resume -w pipeline
npm run campaign:pause -w pipeline
```

The provider filter may be `all` or one of the sites file's site IDs; ordering is always
oldest first. The worker rereads paused/running intent between every durable
stage. `campaign:step` advances at most one admission, local stage, or upload
and is meant for bounded integration testing.

The `video-pipeline.service` user unit (`systemd/user/` at the repository
root) runs `npm run campaign-worker -w pipeline` (`campaign-worker` requires
`VIDEO_PIPELINE_SERVICE_MODE=1`) with `VIDEO_PIPELINE_NETWORK_UPLOADS=1`,
`VIDEO_PIPELINE_CLEANUP=1` and `DISPLAY=:111`. It idles while SQLite says
paused, clears stale leases and half-written conversion files when it starts,
verifies due uploads inline, and
sends desktop notifications for attention pauses, cooldowns, rejected words,
removed videos and errors (`VIDEO_PIPELINE_NOTIFY=0` disables them). Control it
with `systemctl --user start|stop|restart video-pipeline` and the campaign
intent with `campaign:resume` / `campaign:pause`.

With the sites file's `uplink` section the worker runs three lanes at once, each on its own
resource and its own recording: conversion and validation (`server_ready`, `remuxed`; the
CPU; the only lane that admits new recordings, up to the ahead cap), description and
metadata (`artifact_valid`, `described`; the GPU), and home upload with the daily
verification (`metadata_ready`; the network, holding the account slot). Each takes the
oldest recording waiting for its stage, so one recording follows the next through the
three. A lane that finishes a stage wakes the others; an idle one looks again every 30
seconds. An upload hold (a cooldown, a lost session, a failed verification) stops only the
upload lane; a manual pause stops all three. Its journal lines carry the lane
(`"lane":"convert"`). Without the section one loop takes whichever step is due.

A stop sends SIGTERM to the whole unit, so a running stage's ffmpeg or
llama-server dies with the worker. A stage that fails while the worker is stopping
leaves its recording in its state, and the next start resumes it; only a failure
without a stop marks the recording failed.

While the worker runs, its heartbeat makes `remux-one`, `describe-one`,
`process-one`, `upload-one`, `upload-provider:set`,
`campaign:prepare` and `campaign:select` refuse to start; stop the service
first.

Upload cooldowns pause the campaign with a resume time: a human-action error
(captcha) backs off from one minute, doubling up to 24 hours; another failure
before anything was sent (a page timeout) backs off from 15 minutes, doubling up
to 24 hours; a provider login problem waits 24 hours.
A session-loss hold can resume only after an authenticated same-session check;
a manual pause remains indefinite.

Failures and blocks retain the stage they came from. Return one to it:

```bash
npm run retry -w pipeline -- RECORDING_ID
```

A recording whose upload a provider removed is never uploaded to that provider
again: `retry` refuses while it is the active provider, and an upload there is
blocked before any request. A removal discovered after verification also revokes
cleanup eligibility and shared-batch coverage. Historical verification receipts and
bandwidth accounting remain in the ledger; a removed copy is no longer evidence of an offsite copy.

### Optional per-provider trial cap

```sh
npm run campaign:configure -w pipeline -- --provider all --trial-per-provider 10 --apply
```

With a cap, the worker admits at most N recordings per source site, oldest
eligible first; queued work also consumes slots and cannot bypass
older sources. Slots persist across restarts, pauses, retries and missing
sources; failures and uncertain uploads keep their slot. Once every admitted
recording is verified, the campaign pauses; a shortfall or failed/blocked slot
pauses it for attention instead. The next `campaign:resume` after a finished
trial clears the cap and continues normal oldest-first processing; a resume
during the trial keeps it. Change the size while paused with
`--trial-per-provider N`, or cancel it with `--trial-per-provider none`.
`campaign:status` shows `trialPerProvider`, `trialFinishedAt` and per-provider
admissions.

### Optional selected comparison queue

`npm run campaign:prepare -w pipeline` (campaign paused, worker stopped)
performs any pending rollover and arms a selection-only comparison queue,
leaving the campaign paused. While that queue exists the worker processes and
uploads only selected recordings, never discovers others, pauses when a
selected recording fails, keeps every artifact (accepted-conversion cleanup and presence tracking
are off), and titles uploads with the diagnostic suffix
`[<recording folder> | production-v6 | <part>]`. No command removes the queue;
only the next production rollover clears it.

Select recordings with one full, unquoted edited recording-folder path per line
(blank lines and `#` comments ignored):

```sh
npm run campaign:select -w pipeline -- --file /absolute/path/selection.txt --apply
```

Valid paths queue in file order; invalid lines are reported, not admitted.
Re-running with an edited file removes pending entries the file omits; recordings that already started a local stage keep their workflow and
evidence. The worker does not watch the file. While the queue exists,
`comparison:report` writes `artifacts/production-v6/comparison.md` (backup → local MP4 → uploaded copy)
and `comparison.json` (source fingerprints, policy decision, artifact
path/SHA-256/size, remote ID, verification). Online verification is not a
frame-fidelity test or human quality approval.

## Upload providers

Destinations are the sites file's `destinations` entries, each a plug-in (see
`packages/sdk/src/destination.ts`); a new ledger starts with the first. SQLite stores
the active one in `campaign_control.upload_provider`; the credentials file holds
secrets only. Inspect or switch it while the campaign is paused:

```sh
npm run upload-provider -w pipeline
npm run upload-provider:set -w pipeline -- --provider DESTINATION
```

A switch waits until the leaving destination has no upload in flight and no
confirmation pending; a retired destination never becomes active again.

Credentials live in `~/.config/video-services/upload-providers.json` (chmod
600 is enforced; format in `config/upload-providers.example.json`; override
`VIDEO_UPLOAD_PROVIDERS_FILE`). A destination that drives a browser (for an upload or
a sign-in) gets a headed Chromium (`/usr/bin/chromium`, override `VIDEO_CHROMIUM_PATH`)
on a persistent profile the core owns; outside the service set `DISPLAY=:111`. Only one
Chromium may use a profile directory at a time. The uplink runner gives no browser.

Before any bytes are sent, an upload checks: the recording has no verified or
pending remote copy in the ledger, passed `resolution-policy-v6`, fits the
provider's duration/size limits, contains no learned rejected phrase, has no
copy in a synchronized provider inventory, fits the uplink's allowance, and (for a
retry) is not found by an exact lookup. A submitted upload is never accepted on
submit alone: durable complete-file/metadata acceptance and a captured ID release
only the matching conversion; playback is checked daily; seven days is only the re-upload gate. Recovery rules are in `docs/upload-recovery.md`.

## Rejected metadata phrases

The metadata guard avoids learned rejected phrases as case-insensitive substrings, so
innocent words trip them: "surface" (ace), "planet" (net),
"sunset" (set), "global" (lob). Such a refusal means the
form was never validated and no video exists. The pipeline therefore:

- learns every refused phrase per provider in SQLite (`rejected_phrases`), plus
  the words the third-party host silently replaced in a published video,
- appends all learned phrases to the description prompt (the base prompt file is
  unchanged; the appended text is part of the prompt version),
- checks composed metadata locally before any reservation or byte is sent. A
  hit is first rewritten by the local model; if that fails, a description
  older than the current prompt is described again, otherwise the recording is
  blocked for manual review,
- records a refusal during upload as a definitive failure (bytes still count,
  no weekly duplicate hold, no reconcile) and returns the recording to
  upload-ready, where that check runs again.

`npm run metadata:check -w pipeline [-- --provider DESTINATION]` is the
read-only version of that check over every composed, not-yet-verified recording
(default: the active provider). Visibility labels on published videos ("limited
visibility due to : …", naming a topic) are informational only and never affect retries.

## Commands

Run isolated tests (generated media and databases under the system temporary
directory only):

```bash
npm test -w pipeline
```

Inspect the ledger, and list everything that needs a person (blocked
recordings with reasons, `manual_pieces`) and, for information, the
unresolved streamers that upload with an unknown source:

```bash
npm run status -w pipeline
npm run review -w pipeline
```

Preview or apply finalized-recording discovery. Applying writes only the
pipeline ledger and is refused until the server's historical finalization
contract is complete:

```bash
npm run discover:plan -w pipeline
npm run discover -w pipeline
```

`remux-one` makes a stream-copy MP4 of one managed downloader or edited folder
for inspection, in a systemd scope under `video-processing.slice`. If the
folder's server checkpoint is absent or stale, it first finalizes that folder
with the server processor; with `VIDEO_PIPELINE_NETWORK_UPLOADS=1` it first
looks the folder up on the active provider and parks an existing upload
instead. This is not the production conversion: the campaign
converts the recording again, and `upload-one` refuses an artifact that has not
passed `resolution-policy-v6`.

```bash
npm run remux-one -w pipeline -- --recording "/absolute/managed/recording/folder"
```

The same command can write a named upscale variant to `artifacts/production-v6/manual/`
without changing the recording's artifact or upload state:

```bash
npm run remux-one -w pipeline -- \
  --recording "/absolute/managed/recording/folder" --upscale1080p

npm run remux-one -w pipeline -- \
  --recording "/absolute/managed/recording/folder" --upscale1440p
```

The flags are mutually exclusive. `--upscale1080p` drops decoded source frames
whose coded short edge is below 720 pixels and targets a 1080-pixel short edge;
`--upscale1440p` uses a 1080-pixel floor and a 1440-pixel target. Both keep the
display aspect ratio (portrait stays portrait) with no crop or padding, use
zscale Lanczos plus libx264 slow/CRF 16/yuv420p, and stream-copy audio. Files
end in `.upscale1080p.mp4` or `.upscale1440p.mp4`; their validation records live
in `artifact_variants`. They are never campaign/upload inputs.

Describe a recording's validated artifact and compose its upload metadata
durably (bounded systemd scope):

```bash
npm run describe-one -w pipeline -- --recording RECORDING_ID
```

For prompt experiments outside the durable upload flow, use the descriptor
package directly:

```bash
npm run describe-one:bounded -w descriptor -- "/absolute/test-video.mp4"
```

`process-one` is a low-level debugging worker. It advances one already-admitted
edited recording by one stage; it is not the operator-facing campaign:

```bash
npm run process-one -w pipeline
```

Refresh provenance, then inspect unresolved identifiers grouped by provider and
observed folder alias. They upload with an unknown source without either command; an
override only fills in what is known:

```bash
npm run provenance:refresh -w pipeline
npm run provenance:review -w pipeline
```

One manual override applies to every matching recording (`--alias-url` is
optional):

```bash
npm run provenance:set -w pipeline -- RECORDING_ID \
  --streamer-id ID --alias NAME --streamer-url URL --alias-url URL
```

Preview upload admission without credentials, reservations, or network access:

```bash
npm run dry-run -w pipeline
```

Manual network commands need both the explicit mutation flag and the
environment opt-in; `upload-one` also refuses while the worker runs:

```bash
VIDEO_PIPELINE_NETWORK_UPLOADS=1 DISPLAY=:111 npm run upload-one -w pipeline -- \
  --recording RECORDING_ID --apply

VIDEO_PIPELINE_NETWORK_UPLOADS=1 DISPLAY=:111 npm run reconcile-uploads -w pipeline
```

## A second uplink

The sites file's optional `uplink` section (`packages/sdk/src/uplink.ts`) adds a network
uploads leave from besides the PC's own (`home`). Its runner (`dist/uplinkRunner.js`,
started by the section's `runner` command, usually over ssh) performs one upload at a
time on that network's machine, from the carrier drive's copy of the artifact, when the
PC tells it to; it speaks JSON lines on stdin/stdout (`src/uplink/protocol.ts`). The PC
keeps the ledger: it reserves the bytes on the uplink, records the attempt, records each
progress and evidence report durably before the runner may go on, and settles the attempt
with its usual code. The runner checks its network (the default gateway's hardware
address, or the section's `network.probe`), the carrier's `carrier.json` and the file's
size and SHA-256 before anything leaves, checks the network again during the transfer and
right before the step that creates the remote copy, and stops when the PC stops pinging
or closes the connection. It uploads on the PC's shared session (the destination's
`readSharedSession` and `createCompanionDestination`), never signs in, and hands back a
session the site replaced (`adoptSharedSession`). The PC refuses a runner whose protocol
or commit differs from the one recorded in `uplink-runner.json` beside the ledger (the
deployment's runner deploy writes it).

With the section, conversion runs ahead of uploads (except in a per-provider trial or a
comparison run). Each campaign step uploads to home when it can (no hold, the account slot
free, home's allowance), else runs the oldest local stage, else admits the next recording
while the ready files (`metadata_ready`, on a carrier or not) stay under one carrier's
capacity plus two days of home's allowance and the artifacts filesystem keeps more than
`minFreeBytes` free; at the cap the step reports `full_ahead`. A cooldown or an attention
hold (a lost session) holds uploads only; a manual pause still stops everything. A failed
daily verification holds uploads for that step instead of stopping it. The account slot
lets one upload or uploads-list scan run at a time across both uplinks, and the recovery of
interrupted uploads runs only while it is free (another lane may have an upload in flight).
A file on a carrier never uploads from home. Without the section, a recording waiting for
allowance (or any hold) still stops conversion, as before.

The carrier lane runs in the worker beside the campaign when the section names a carrier
(a drive by its filesystem label, mounted through UDisks only while the PC works on it, or
a directory). Every 30 seconds, while the carrier is in the PC, one pass: it checks the
carrier's `carrier.json`; deletes unfinished copies, files the ledger does not know, files
whose upload the site accepted (row `uploaded`) and stale files (the recording was banned,
converted again or left the upload path: row `removed`); settles a recorded file that is
missing or the wrong size (the recording is home's again); then copies the ready
recordings home does not keep in its reserve (what home may still send today plus one
daily amount, oldest first), oldest first, while they fit with a margin: the file is
written as `files/<name>.partial`, flushed, read back against the ledger's hash, renamed,
the folder flushed, and only then its `copied` row written, and only while the recording
is still ready with that artifact. Any error ends the pass as "the drive is gone"; the next
pass repairs whatever it left. The lane notifies once per plug-in when the drive is ready,
full ("take it to the office") or not a set-up carrier, and records where it was last seen
(`carrier_state`). The PC keeps its own copy of every file until the site accepted it.

The office lane runs in the worker beside the other two. Every five minutes, while the
ledger has files on the carrier and the carrier is not in the PC, it asks the runner where
it is (`probe`); on the uplink's network with the carrier there, it sends the oldest ready
recording the carrier holds (name and size as the probe lists them, hash still the
artifact's) within the uplink's own allowance, through the same `upload-one` as home,
holding the account slot. A failure holds this lane only (`uplink_holds`: 15 minutes,
twice as long after each failure in a row, at most a day; a day at once, with a
notification, when a person is needed); the home campaign and its cooldowns are untouched.
A copy the runner refused (missing, the wrong size or hash) is settled and copied again at
home. A manual pause, an attention hold (a lost session: the uplink shares it), a trial or
comparison run, or a failed daily verification hold it. With nothing left to send it asks
the runner to unmount the carrier and notifies once that the drive is done. The lane sends
nothing until a first upload from the uplink, run by a person with `upload-one --uplink`,
settled with the site's video ID.

```bash
node packages/pipeline/dist/main.js carrier-init --apply      # an empty drive becomes the carrier
node packages/pipeline/dist/main.js carrier-status            # where it is, what it holds, what waits
node packages/pipeline/dist/main.js carrier-recall [--apply]  # give its files back to home (drive in the PC, worker stopped)
node packages/pipeline/dist/main.js carrier-writeoff --carrier ID --apply  # a carrier that never comes back
```

```bash
# Where the runner is: its network, the carrier and its files, its commit.
node packages/pipeline/dist/main.js uplink-probe [--carrier-dir DIR]
# One upload from the uplink (the worker stopped); --carrier-dir names another carrier folder.
VIDEO_PIPELINE_NETWORK_UPLOADS=1 node packages/pipeline/dist/main.js upload-one \
  --recording RECORDING_ID --uplink office [--carrier-dir DIR] --apply
```
