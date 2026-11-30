# Server

This subtree owns the HTTP API, frontend serving, alias refresh, finalization of
recordings handed off through `.pending`, and non-download operational logic.

## API details

- The website's sites: `GET /api/sites` → `{ sites: [{ id, label, list }] }`, the sites
  file's capture sites in order (`src/api/sites.routes.ts`).
- Recordings (`provider` is a capture site of the sites file; without one, the first capture
  site), served from the library index
  (`src/services/video/library-index.ts`: in memory and in
  `~/.local/share/video-services/list-index/<provider>.json`, following the folders through
  inotify and a 30 s stat rescan; playlists are read only when their stat changes):
  - `GET /api/videos?provider=` → every recording `{ filename, type, size: 0, duration, isLive, width?, height? }`
    in code-unit order of the filename, encoded once per revision, gzipped, with a revision
    ETag (`304` when unchanged); `&after=<filename>` only the names after it.
  - `GET /api/videos/changes?provider=&epoch=&since=&wait=` → `{ epoch, revision, changes }`
    (each change `{ revision, item }` or `{ revision, removed: { filename, type } }`), waiting
    up to `wait` seconds (at most 25) for the next change when there is none; a client
    without a revision, of another epoch (the server restarted) or too far behind gets
    `{ epoch, revision, videos }` instead. The iPhone local apps keep their list this way.
  - A row's `type` is `"edited"` for a recording under `edited/` and `"original"` for a
    backup: the listed name the installed phone apps match (`LISTED_TYPES`).
  - `POST /api/videos/:filename/{backup|edited|trash}?provider=` returns a recording to its
    backup, saves it to `edited/` or moves it to the trash; `original` is read as `backup`
    (the name installed phone apps send). `POST /api/edit` with `{ filename, segments,
    provider }` cuts a backup to the named segments.
  - Edits and moves through the API refresh the index before answering.
- Download list endpoints, one set per site in the sites file that has a catalog
  (`provider` is the site ID). The core serves them (`src/api/providers/list-routes.ts`)
  and owns the list file; each site's plug-in catalog parses and formats its lines with
  the same parser the downloader records from, and knows the site:
  - `POST /api/{provider}/add` with `{ identifier }`
  - `POST /api/{provider}/remove` with `{ identifier }`
  - `GET /api/{provider}/list`
  - `GET /api/{provider}/member?identifier=` → `{ member }`, by ID: a listed name or ID answers at once; any other name resolves through the provider (as its catalog knows how: an alias registry, a username lookup that also knows old names, or IDs only).
  - `GET /api/{provider}/exists?identifier=` → `{ exists }`: whether the provider itself has a streamer by that name (by current or recent alias, by username including old ones, or by channel ID, as the catalog decides). A provider that cannot answer is `502 { error }`, never `exists: false`.
  - `GET /api/{provider}/resolve?identifier=` → `{ id, label }`: read-only resolution with the same logic as add (no list write, no follow); used by the pipeline for provenance.
  - A catalog may do more on add (one follows the account on the site, unblocking it first).
- Library maintenance: `POST /api/videos/:filename/repair-playlist` and
  `POST /api/videos/repair-playlists?provider=&scope=all|downloads|edited` run
  PlaylistAuthority duration repair (the bulk form skips `.active` and `.pending`).

Display dimensions are backfilled by at most two local ffprobe jobs, without blocking HLS
list startup. They include sample aspect ratio and track rotation, persist with the index,
and publish through the existing revision feed. Fragmented/encrypted HLS is probed with
its local playlist context so init maps and keys are available. MP4 dimensions share the
existing stat-fingerprint metadata cache. Neither path transcodes or changes media files.

File-host playback (`src/fileHosts.ts`) serves original files byte-for-byte. Automatic conversion/transcoding is
not permitted. Codec incompatibility must be reported without rewriting or substituting media.
The queue and local library use the same completed-container contract (MP4, M4V,
MOV, MKV, WebM, AVI and TS); partially downloaded files remain private. Playback
lookups verify a published file's identity without waiting for metadata probes
of unrelated new files. Renames preserve the original container extension and
their existing durable file identity/journal.
