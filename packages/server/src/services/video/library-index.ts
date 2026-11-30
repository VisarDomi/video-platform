import { randomUUID } from "crypto";
import { promises as fs, watch, type FSWatcher } from "fs";
import path from "path";
import { promisify } from "node:util";
import zlib from "zlib";
import * as config from "../../core/config.js";
import * as constants from "../../core/constants.js";
import * as types from "../../core/types.js";
import logger from "../../core/logger.js";
import { writeFileAtomic } from "../../core/durableFile.js";
import { recordingDisplaySize, type DisplaySize } from "./displayMetadata.js";

const gzipAsync = promisify(zlib.gzip);

// Each provider's recordings, kept instead of rescanned for every request (a rescan is three
// directory scans and a stat per recording; the whole list of the largest site's 4,000
// recordings is 450 KB uncompressed):
// - the index lives in memory and on disk (<shared state>/list-index/<provider>.json, written
//   atomically), so a restart rescans with stats only and reads only playlists that changed;
// - it follows the folders as they change (inotify watches, debounced, plus a periodic stat
//   rescan in case an event is lost), so a new recording, a finished one, an edit or a deletion
//   shows up within a second;
// - every change has a revision; `changes(since)` answers with only what changed (or waits for
//   the next change: long polling), and the full list is encoded and gzipped once per revision.
// Order is plain code-unit order of the filename (as `after` compares), then the type, so a
// client can place a changed row itself. Rows carry the listed type (constants.LISTED_TYPES).

// The folder an entry was found in: `downloaded/.active` (live), `downloaded/` (a backup) or
// `edited/`.
type Kind = "live" | "backup" | "edited";
interface Entry extends types.VideoItem {
    kind: Kind;
    // The playlist's stat when its duration was read; an unchanged stat reuses the duration.
    mtimeMs: number;
    bytes: number;
}
export interface Change {
    revision: number;
    item?: types.VideoItem;
    removed?: { filename: string; type: types.ListedType };
}
export interface ChangeSet {
    // Revisions are only comparable within one epoch (one run of the server: a crash before
    // the last save could hand out a revision again); another epoch gets the full list.
    epoch: string;
    revision: number;
    // Present instead of `changes` when the client is too far behind (or new).
    videos?: types.VideoItem[];
    changes?: Change[];
}

const KEEP_CHANGES = 5000;
const EPOCH = randomUUID();
const SAFETY_RESCAN_MS = 30_000;
const ACTIVE_RESCAN_MS = 2_000;
const DEBOUNCE_MS = 150;
const RECONCILE_CONCURRENCY = 64;

async function mapBounded<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
    const results = new Array<R>(items.length);
    let next = 0;
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (next < items.length) {
            const index = next++;
            results[index] = await fn(items[index]);
        }
    });
    await Promise.all(workers);
    return results;
}

// A saved index file may name the backup "original", in its kind and its listed type (as
// earlier versions wrote it); both are read as `backup`, and the next save writes them so.
function savedKind(kind: string): Kind { return kind === "original" ? "backup" : kind as Kind; }
function savedType(type: string): types.ListedType { return (type === "original" ? constants.LISTED_TYPES.BACKUP : type) as types.ListedType; }

export function key(filename: string, type: string): string { return filename + "\u001f" + type; }

export function compareVideos(a: types.VideoItem, b: types.VideoItem): number {
    if (a.filename !== b.filename) return a.filename < b.filename ? -1 : 1;
    return a.type < b.type ? -1 : a.type > b.type ? 1 : 0;
}

// The playlist's duration: the sum of its #EXTINF values (as the Go helper summed them).
export function playlistDuration(text: string): number {
    let duration = 0;
    for (const line of text.split("\n")) {
        if (!line.startsWith("#EXTINF:")) continue;
        const value = line.slice(8).split(",")[0].replace(/\r$/, "");
        const seconds = Number(value);
        if (value !== "" && Number.isFinite(seconds)) duration += seconds;
    }
    return duration;
}

function item(entry: Entry): types.VideoItem {
    return { filename: entry.filename, type: entry.type, size: 0, duration: entry.duration, isLive: entry.isLive, ...(entry.width && entry.height ? { width: entry.width, height: entry.height } : {}) };
}

export class ProviderIndex {
    private entries = new Map<string, Entry>();
    private revision = 0;
    private changeLog: Change[] = [];
    private encoded: { revision: number; json: Buffer; gzip: Buffer } | null = null;
    private encodedFullChangeSet: { revision: number; json: Buffer; gzip: Buffer } | null = null;
    private waiters = new Set<() => void>();
    private watchers: FSWatcher[] = [];
    private timers: NodeJS.Timeout[] = [];
    private pending: NodeJS.Timeout | null = null;
    private reconciling: Promise<void> = Promise.resolve();
    private saveTimer: NodeJS.Timeout | null = null;
    private saving: Promise<void> | null = null;
    private saveQueued = false;
    private started: Promise<void> | null = null;
    private closed = false;
    private sizing = new Set<string>();
    private sizeRetry = new Map<string, number>();
    private readySizes = new Map<string, DisplaySize>();
    private sizeTimer: NodeJS.Timeout | null = null;

    constructor(
        readonly provider: string,
        private readonly dirs: { live: string; backup: string; edited: string },
        private readonly stateFile: string,
        private readonly sizeProbe = recordingDisplaySize,
    ) {}

    static forProvider(provider: string): ProviderIndex {
        const paths = config.getProviderPaths(provider);
        return new ProviderIndex(provider, { live: path.join(paths.downloaded, ".active"), backup: paths.downloaded, edited: paths.edited },
            path.join(config.SHARED_STATE_PATH, "list-index", provider + ".json"));
    }

    start(): Promise<void> {
        this.started ??= (async () => {
            await this.load();
            await this.reconcile();
            this.watch();
            this.timers.push(setInterval(() => void this.reconcile(), SAFETY_RESCAN_MS).unref());
            // A live recording's folder appears before its playlist: watch for the playlist.
            this.timers.push(setInterval(() => void this.reconcile(["live"]), ACTIVE_RESCAN_MS).unref());
        })();
        return this.started;
    }

    // Stops following the folders; a save still due is written first.
    async stop(): Promise<void> {
        if (this.sizeTimer) { clearTimeout(this.sizeTimer); this.flushSizes(); }
        this.closed = true;
        this.watchers.forEach(watcher => watcher.close());
        this.timers.forEach(clearInterval);
        if (this.pending) clearTimeout(this.pending);
        this.watchers = [];
        this.timers = [];
        if (this.saveTimer) {
            clearTimeout(this.saveTimer);
            this.saveTimer = null;
            this.saveQueued = true;
        }
        if (this.saving || this.saveQueued) {
            await this.flushSaves();
        }
    }

    // The list in order; `after`: only names after it (the website's polling).
    async videos(after?: string): Promise<types.VideoItem[]> {
        await this.start();
        const all = this.sorted();
        return after ? all.filter(video => video.filename > after) : all;
    }

    // The whole list, encoded once per revision (and gzipped).
    async encodedList(): Promise<{ revision: number; json: Buffer; gzip: Buffer }> {
        await this.start();
        const rev = this.revision;
        if (this.encoded?.revision !== rev) {
            const json = Buffer.from(JSON.stringify(this.sorted()));
            const gzip = await gzipAsync(json);
            if (this.revision === rev) this.encoded = { revision: rev, json, gzip };
            else return { revision: rev, json, gzip };
        }
        return this.encoded;
    }

    // The full-list ChangeSet returned to new or stale clients, encoded and gzipped once
    // per revision so cold app opens avoid per-request JSON serialization and gzip on the
    // event loop.
    async encodedFullChanges(): Promise<{ revision: number; json: Buffer; gzip: Buffer }> {
        await this.start();
        const rev = this.revision;
        if (this.encodedFullChangeSet?.revision !== rev) {
            const json = Buffer.from(JSON.stringify({ epoch: EPOCH, revision: rev, videos: this.sorted() }));
            const gzip = await gzipAsync(json);
            if (this.revision === rev) this.encodedFullChangeSet = { revision: rev, json, gzip };
            else return { revision: rev, json, gzip };
        }
        return this.encodedFullChangeSet;
    }

    // Whether `changes(since, epoch)` would return the full list rather than an incremental delta.
    needsFullSnapshot(since: number | undefined, epoch: string | undefined): boolean {
        return since === undefined || epoch !== EPOCH || since > this.revision
            || (this.changeLog[0] !== undefined && since < this.changeLog[0].revision - 1)
            || (!this.changeLog.length && since < this.revision);
    }

    // What changed after `since` (of `epoch`); waits up to `waitMs` for a change when nothing has.
    async changes(since: number | undefined, epoch: string | undefined, waitMs = 0): Promise<ChangeSet> {
        await this.start();
        if (since === undefined || this.needsFullSnapshot(since, epoch)) {
            return { epoch: EPOCH, revision: this.revision, videos: this.sorted() };
        }
        if (since === this.revision && waitMs > 0) {
            await new Promise<void>(resolve => {
                const done = () => { clearTimeout(timer); this.waiters.delete(done); resolve(); };
                const timer = setTimeout(done, waitMs);
                this.waiters.add(done);
            });
        }
        return { epoch: EPOCH, revision: this.revision, changes: this.changeLog.filter(change => change.revision > since) };
    }

    get currentRevision(): number { return this.revision; }
    get epoch(): string { return EPOCH; }

    // A change made by this server (an edit, a move): reflect it now, not on the next event.
    refresh(): Promise<void> { return this.reconcile(); }

    private sorted(): types.VideoItem[] {
        return [...this.entries.values()].map(item).sort(compareVideos);
    }

    private async load(): Promise<void> {
        try {
            const saved = JSON.parse(await fs.readFile(this.stateFile, "utf8")) as { revision: number; entries: Entry[] };
            this.revision = Number.isSafeInteger(saved.revision) ? saved.revision : 0;
            for (const saved_ of saved.entries ?? []) {
                const entry = { ...saved_, type: savedType(saved_.type), kind: savedKind(saved_.kind) };
                this.entries.set(key(entry.filename, entry.type), entry);
            }
        } catch { /* First start, or an unreadable file: rebuilt from the folders. */ }
    }

    private scheduleSave(): void {
        this.saveQueued = true;
        if (this.saveTimer) return;
        this.saveTimer = setTimeout(() => {
            this.saveTimer = null;
            void this.flushSaves();
        }, 1000);
        this.saveTimer.unref();
    }

    private flushSaves(): Promise<void> {
        if (this.saving) return this.saving;
        this.saving = (async () => {
            while (this.saveQueued) {
                this.saveQueued = false;
                await this.save();
            }
        })().finally(() => {
            this.saving = null;
            if (this.saveQueued && !this.closed) this.scheduleSave();
        });
        return this.saving;
    }

    private async save(): Promise<void> {
        const data = JSON.stringify({ revision: this.revision, entries: [...this.entries.values()] });
        try {
            await fs.mkdir(path.dirname(this.stateFile), { recursive: true });
            await writeFileAtomic(this.stateFile, data, 0o600);
        } catch (error) {
            logger.warn(`[list-index] ${this.provider}: could not save`, { error });
        }
    }

    private watch(): void {
        for (const [kind, dir] of Object.entries(this.dirs) as [Kind, string][]) {
            try {
                const watcher = watch(dir, { persistent: false }, () => this.debounce(kind));
                watcher.on("error", () => { /* The safety rescan covers a lost watch. */ });
                this.watchers.push(watcher);
            } catch { /* A missing folder (no recordings yet): the rescans cover it. */ }
        }
    }

    private dirty = new Set<Kind>();
    private debounce(kind: Kind): void {
        this.dirty.add(kind);
        if (this.pending) return;
        this.pending = setTimeout(() => {
            this.pending = null;
            const kinds = [...this.dirty];
            this.dirty.clear();
            void this.reconcile(kinds);
        }, DEBOUNCE_MS);
    }

    // Brings the entries of the given folders in line with the disk, one pass at a time.
    private reconcile(kinds: Kind[] = ["live", "backup", "edited"]): Promise<void> {
        this.reconciling = this.reconciling.then(() => this.reconcileNow(kinds)).catch(error => {
            logger.warn(`[list-index] ${this.provider}: rescan failed`, { error });
        });
        return this.reconciling;
    }

    private async reconcileNow(kinds: Kind[]): Promise<void> {
        // When `backup` is rescanned, also scan `live` so a finished recording replaces its
        // live entry (or falls back to live if a backup disappeared). A `live`-only tick
        // must NOT scan all thousands of backups every 2 seconds.
        const scan = new Set<Kind>(kinds);
        if (scan.has("backup")) scan.add("live");
        const found = new Map<string, Entry>();
        for (const kind of ["live", "backup", "edited"] as Kind[]) {
            if (!scan.has(kind)) continue;
            let names: string[] = [];
            try {
                names = (await fs.readdir(this.dirs[kind], { withFileTypes: true }))
                    .filter(entry => entry.isDirectory() && !entry.name.startsWith(".")).map(entry => entry.name);
            } catch { continue; }
            await mapBounded(names, RECONCILE_CONCURRENCY, async name => {
                const entry = await this.read(kind, name);
                if (entry) found.set(key(entry.filename, entry.type), entry);
            });
        }
        let changed = false;
        for (const [entryKey, entry] of found) {
            const existing = this.entries.get(entryKey);
            // A `live`-only rescan must not overwrite an already-published backup's entry.
            if (!scan.has("backup") && existing?.kind === "backup" && entry.kind === "live") continue;
            if (existing?.width && existing.height && !entry.width) Object.assign(entry, { width: existing.width, height: existing.height });
            if (existing && existing.duration === entry.duration && existing.isLive === entry.isLive && existing.kind === entry.kind) {
                existing.mtimeMs = entry.mtimeMs;
                existing.bytes = entry.bytes;
                this.requestSize(entryKey, existing);
                continue;
            }
            this.entries.set(entryKey, entry);
            this.requestSize(entryKey, entry);
            this.record({ item: item(entry) });
            changed = true;
        }
        for (const [entryKey, entry] of this.entries) {
            if (!scan.has(entry.kind) || found.has(entryKey)) continue;
            this.entries.delete(entryKey);
            this.record({ removed: { filename: entry.filename, type: entry.type } });
            changed = true;
        }
        if (changed) {
            this.scheduleSave();
            for (const waiter of [...this.waiters]) waiter();
        }
    }

    // One recording's entry: a live one counts once its playlist exists; others get their
    // duration from the playlist, read only when its stat changed.
    private async read(kind: Kind, name: string): Promise<Entry | null> {
        const playlist = path.join(this.dirs[kind], name, constants.FILE_NAMES.HLS_PLAYLIST);
        const type = kind === "edited" ? constants.LISTED_TYPES.EDITED : constants.LISTED_TYPES.BACKUP;
        let stat;
        try { stat = await fs.stat(playlist); } catch { return kind === "live" ? null : { filename: name, type, size: 0, duration: 0, isLive: false, kind, mtimeMs: 0, bytes: 0 }; }
        const previous = this.entries.get(key(name, type));
        const dimensions = previous?.width && previous.height ? { width: previous.width, height: previous.height } : {};
        if (kind === "live") return { filename: name, type, size: 0, duration: 0, isLive: true, kind, mtimeMs: 0, bytes: 0, ...dimensions };
        let duration = previous?.duration ?? 0;
        if (!previous || previous.kind !== kind || previous.mtimeMs !== stat.mtimeMs || previous.bytes !== stat.size) {
            try { duration = playlistDuration(await fs.readFile(playlist, "utf8")); } catch { duration = 0; }
        }
        return { filename: name, type, size: 0, duration, isLive: false, kind, mtimeMs: stat.mtimeMs, bytes: stat.size, ...dimensions };
    }

    // Backfill independently of list startup. Successful results join the ordinary
    // durable revision feed in batches; a phone never has to download video to learn its size.
    private requestSize(entryKey: string, entry: Entry): void {
        if (this.closed || (entry.width && entry.height) || this.sizing.has(entryKey) || (this.sizeRetry.get(entryKey) ?? 0) > Date.now()) return;
        this.sizing.add(entryKey);
        const directory = path.join(this.dirs[entry.kind], entry.filename);
        const active = () => !this.closed && this.entries.get(entryKey)?.kind === entry.kind;
        void this.sizeProbe(directory, active).then(size => {
            if (!active()) return;
            if (size?.width && size.height) {
                this.readySizes.set(entryKey, size);
                if (!this.sizeTimer) this.sizeTimer = setTimeout(() => this.flushSizes(), 250);
            } else this.sizeRetry.set(entryKey, Date.now() + 30_000);
        }).catch(() => this.sizeRetry.set(entryKey, Date.now() + 30_000)).finally(() => this.sizing.delete(entryKey));
    }

    private flushSizes(): void {
        this.sizeTimer = null;
        if (this.closed) return;
        for (const [entryKey, size] of this.readySizes) {
            const entry = this.entries.get(entryKey);
            if (!entry || (entry.width === size.width && entry.height === size.height)) continue;
            Object.assign(entry, size);
            this.record({ item: item(entry) });
        }
        this.readySizes.clear();
        this.scheduleSave();
        for (const waiter of [...this.waiters]) waiter();
    }

    private record(change: Omit<Change, "revision">): void {
        this.revision += 1;
        this.changeLog.push({ revision: this.revision, ...change });
        if (this.changeLog.length > KEEP_CHANGES) this.changeLog.splice(0, this.changeLog.length - KEEP_CHANGES);
        this.encoded = null;
        this.encodedFullChangeSet = null;
    }
}

const indexes = new Map<string, ProviderIndex>();

export function libraryIndex(provider: string): ProviderIndex {
    let index = indexes.get(provider);
    if (!index) {
        index = ProviderIndex.forProvider(provider);
        indexes.set(provider, index);
    }
    return index;
}

// Started with the server, so the first request finds the index ready.
export function startLibraryIndexes(): void {
    for (const provider of config.getAllProviders()) {
        void libraryIndex(provider).start().catch(error => logger.warn(`[list-index] ${provider}: start failed`, { error }));
    }
}
