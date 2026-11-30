import { promises as fs } from "fs";
import os from "os";
import path from "path";
import { writeFileDurably, type CredentialSource, type StoredCredentials } from "sdk";

// The services' home-relative state folder, ~/.local/share/video-services. The session
// files, browser profiles and phone handoff files live here whatever
// VIDEO_SERVICES_DATA_ROOT says (pinned: moving them would sign every consumer out).
export function servicesHome(): string {
    return path.join(os.homedir(), ".local", "share", "video-services");
}

// $XDG_RUNTIME_DIR/video-services/session: the short-lived tokens. The user's runtime
// directory is a RAM file system (tmpfs) that the system empties at every boot, so these
// tokens never reach the disk. Without one (a shell outside a login session) it is the
// system's temporary folder: still never flushed, though no longer RAM-only.
export function shortTokensHome(): string {
    const runtime = process.env.XDG_RUNTIME_DIR;
    return path.join(runtime && path.isAbsolute(runtime) ? runtime : os.tmpdir(), "video-services", "session");
}

// ~/.local/state/video-services: per-account sign-in coordination and diagnostics.
export function servicesStateHome(): string {
    return path.join(os.homedir(), ".local", "state", "video-services");
}

// The accounts the auth daemon keeps signed in (with their passwords), outside any
// checkout: $VIDEO_AUTH_ACCOUNTS_FILE, else ~/.config/video-services/auth-accounts.json.
export function authAccountsPath(): string {
    return process.env.VIDEO_AUTH_ACCOUNTS_FILE ?? path.join(os.homedir(), ".config", "video-services", "auth-accounts.json");
}

// The one reader and writer of the session files: session/<account>.json holds the record
// the site's auth serialized, minus its short-lived tokens, plus lastWriteMs, durably; the
// short-lived tokens are a second record of the same name in shortTokensHome(), kept in
// memory. The auth daemon writes both (in order, see packages/auth AuthContext); every
// consumer reads both, merged, on each use.
export class CredentialStore {
    private temporaryFiles = 0;

    constructor(
        readonly directory: string = path.join(servicesHome(), "session"),
        readonly shortDirectory: string = shortTokensHome(),
    ) {}

    public path(account: string): string {
        return path.resolve(this.directory, `${account}.json`);
    }

    public shortPath(account: string): string {
        return path.resolve(this.shortDirectory, `${account}.json`);
    }

    // For consumers: the durable record with the short-lived tokens merged in. A missing,
    // unreadable or torn session file has no record (short-lived tokens alone are none);
    // a missing or torn short-lived record leaves the session without them.
    public async read(account: string): Promise<StoredCredentials> {
        const readAtMs = Date.now();
        const [stored, short] = await Promise.all([readRecord(this.path(account)), readRecord(this.shortPath(account))]);
        if (!stored) return { record: null, writtenAtMs: null, readAtMs };
        const record = short ? { ...stored, ...short } : stored;
        return { record, writtenAtMs: (record.lastWriteMs ?? null) as number | null, readAtMs };
    }

    // For the auth daemon at start: the session file's JSON as it is (whatever value it
    // holds), undefined when there is no file; any other failure (unreadable, torn) throws
    // for the caller to report. Short-lived tokens are not restored: they are fetched anew.
    public async load(account: string): Promise<unknown> {
        try {
            return JSON.parse(await fs.readFile(this.path(account), "utf-8"));
        } catch (error: any) {
            if (error?.code === "ENOENT") return undefined;
            throw error;
        }
    }

    // Replaces the durable record: a temporary file, flushed, renamed over the old one,
    // then the directory flushed. A rotated refresh token invalidates the previous one,
    // so the new one must be on disk before the save counts as done.
    public async write(account: string, record: Record<string, unknown>): Promise<void> {
        const filePath = this.path(account);
        const serialized = { ...record, lastWriteMs: Date.now() };
        await writeFileDurably(filePath, JSON.stringify(serialized, null, 2), 0o600);
    }

    // Replaces the short-lived tokens in memory: a temporary file renamed over the old one,
    // so a reader sees the old or the new record whole. Never flushed: they expire in
    // seconds, and a flush would make their renewal wait on the disk.
    public async writeShort(account: string, record: Record<string, unknown>): Promise<void> {
        const filePath = this.shortPath(account);
        const temporary = `${filePath}.${process.pid}.${++this.temporaryFiles}.tmp`;
        await fs.mkdir(this.shortDirectory, { recursive: true, mode: 0o700 });
        try {
            await fs.writeFile(temporary, JSON.stringify({ ...record, lastWriteMs: Date.now() }), { mode: 0o600 });
            await fs.rename(temporary, filePath);
        } catch (error) {
            await fs.rm(temporary, { force: true });
            throw error;
        }
    }

    // One account's credentials, for a site's consumers. Without an account there are none.
    public source(account: string | undefined): CredentialSource {
        return {
            read: async () => account ? this.read(account) : { record: null, writtenAtMs: null, readAtMs: Date.now() },
        };
    }
}

// A record file's object; null when it is missing, unreadable, torn or not an object.
async function readRecord(file: string): Promise<Record<string, unknown> | null> {
    let record: unknown;
    try {
        record = JSON.parse(await fs.readFile(file, "utf-8"));
    } catch {
        return null;
    }
    return record && typeof record === "object" && !Array.isArray(record) ? record as Record<string, unknown> : null;
}
