import { promises as fs } from "fs";
import * as path from "path";
import type { AliasBook, Catalog } from "sdk";
import { taggedLogger } from "shared";
import serverLogger from "../core/logger.js";
import { acquireLock } from "./fileLock.js";
import { mutateTextFile, writeFileAtomic } from "../core/durableFile.js";
import { renameListedTargets } from "./listRenames.js";

const logger = taggedLogger(serverLogger, "AliasRegistry");

interface AliasEntry {
    current: string;
    history: string[];
    lastVerifiedAt: number;
}

export interface AliasSnapshot {
    current: string;
    history: string[];
}

export type AliasFetcher = (streamerIds: string[]) =>
    Promise<Record<string, AliasSnapshot> | Map<string, AliasSnapshot>>;

// A download list whose lines take their names from the registry.
export interface AliasedList {
    path: string;
    catalog: Pick<Catalog, "parseTargetLine" | "formatTargetLine">;
}

// Every name an ID has been seen under (aliases.json: ID -> names, oldest first, current
// last). One registry serves the deployment; its file is replaced atomically under a
// lock, and the lists that follow it are rewritten through mutateTextFile.
export class AliasRegistry implements AliasBook {
    private readonly filePath: string;
    private readonly lockPath: string;
    private state: Map<string, AliasEntry> = new Map();
    private reverseCache: Record<string, string> | null = null;
    private loadedFromDisk = false;

    constructor(aliasesFilePath: string) {
        this.filePath = aliasesFilePath;
        this.lockPath = aliasesFilePath + ".lock";
    }

    async load(): Promise<void> {
        const raw = await this.readDisk();
        this.state = raw;
        this.reverseCache = null;
        this.loadedFromDisk = raw.size > 0;
        logger.debug(`Loaded ${this.state.size} aliases from disk`);
    }

    resolve(streamerId: string): string | undefined {
        return this.state.get(streamerId)?.current;
    }

    // ---- AliasBook: what catalogs see ----

    current(id: string): string | undefined {
        return this.resolve(id);
    }

    idForName(name: string): string | undefined {
        const reverse = this.cachedReverse();
        return Object.prototype.hasOwnProperty.call(reverse, name) ? reverse[name] : undefined;
    }

    // One lookup, not a copy of the registry: a list request asks once per listed target.
    names(id: string): string[] | undefined {
        const entry = this.state.get(id);
        return entry ? [...entry.history, entry.current] : undefined;
    }

    record(id: string, aliases: AliasSnapshot): Promise<boolean> {
        return this.mergeAliasSnapshot(id, aliases);
    }

    resolveAll(): Record<string, string> {
        const result: Record<string, string> = {};
        for (const [id, entry] of this.state) {
            result[id] = entry.current;
        }
        return result;
    }

    getAllWithHistory(): Record<string, string[]> {
        const result: Record<string, string[]> = {};
        for (const [id, entry] of this.state) {
            result[id] = [...entry.history, entry.current];
        }
        return result;
    }

    getReverse(): Record<string, string> {
        return { ...this.cachedReverse() };
    }

    private cachedReverse(): Record<string, string> {
        if (!this.reverseCache) {
            const reverse: Record<string, string> = Object.create(null);
            for (const [id, entry] of this.state) {
                reverse[entry.current] = id;
                for (const alias of entry.history) {
                    reverse[alias] = id;
                }
            }
            this.reverseCache = reverse;
        }
        return this.reverseCache;
    }

    async refresh(fetcher: AliasFetcher, streamerIds: string[]): Promise<void> {
        if (streamerIds.length === 0) return;

        const aliasMap = await fetcher(streamerIds);
        const entries = aliasMap instanceof Map ? [...aliasMap] : Object.entries(aliasMap);
        let updated = 0;

        for (const [streamerId, aliases] of entries) {
            const changed = this.recordAliases(streamerId, aliases);
            if (changed) updated++;
        }

        if (updated > 0 || !this.loadedFromDisk) {
            await this.persistToDisk();
            this.loadedFromDisk = true;
        }
        logger.debug(`Refresh complete: ${entries.length}/${streamerIds.length} resolved, ${updated} updated`);
    }

    async mergeAliasSnapshot(streamerId: string, aliases: AliasSnapshot): Promise<boolean> {
        const changed = this.recordAliases(streamerId, aliases);
        if (changed || !this.loadedFromDisk) {
            await this.persistToDisk();
            this.loadedFromDisk = true;
        }
        return changed;
    }

    startPeriodicRefresh(
        intervalMs: number,
        getStreamerIds: () => Promise<string[]>,
        fetcher: AliasFetcher,
        list?: AliasedList,
    ): () => void {
        const performRefresh = async () => {
            try {
                const ids = await getStreamerIds();
                await this.refresh(fetcher, ids);
                if (list) {
                    await this.syncList(list);
                }
            } catch (err: any) {
                logger.error(`Periodic refresh failed: ${err.message}`);
            }
        };

        void performRefresh();
        const timer = setInterval(performRefresh, intervalMs);
        return () => clearInterval(timer);
    }

    // Gives every listed ID its current name. Same serialized, atomic replacement as the
    // +/- routes, which write the list too.
    async syncList(list: AliasedList): Promise<void> {
        const fileName = path.basename(list.path);
        await mutateTextFile(list.path, (content) => {
            if (content === null) return { next: null, result: undefined };
            return {
                next: renameListedTargets(content, list.catalog, (id) => this.resolve(id),
                    (target, current) => logger.info(`${fileName} sync: ${target.id} ${target.label} -> ${current}`)),
                result: undefined,
            };
        });
    }

    private recordAliases(streamerId: string, aliases: AliasSnapshot): boolean {
        const existing = this.state.get(streamerId);
        const now = Date.now();
        const current = aliases.current.trim();
        if (!current) return false;

        const history = uniqueAliases([
            ...(existing?.history ?? []),
            ...(existing ? [existing.current] : []),
            ...aliases.history,
        ]).filter(alias => alias !== current);

        const changed = !existing
            || existing.current !== current
            || !sameAliases(existing.history, history);

        this.state.set(streamerId, { current, history, lastVerifiedAt: now });
        if (changed) this.reverseCache = null;
        return changed;
    }

    private async readDisk(): Promise<Map<string, AliasEntry>> {
        try {
            const raw = await fs.readFile(this.filePath, "utf-8");
            const json: Record<string, string | string[]> = JSON.parse(raw);
            const result = new Map<string, AliasEntry>();
            const now = Date.now();

            for (const [id, value] of Object.entries(json)) {
                if (typeof value === "string") {
                    const current = value.trim();
                    if (current) result.set(id, { current, history: [], lastVerifiedAt: now });
                } else if (Array.isArray(value) && value.length > 0) {
                    const storedAliases = value.map(alias => alias.trim()).filter(Boolean);
                    const current = storedAliases.at(-1);
                    if (!current) continue;
                    const history = uniqueAliases(storedAliases.slice(0, -1))
                        .filter(alias => alias !== current);
                    result.set(id, { current, history, lastVerifiedAt: now });
                }
            }
            return result;
        } catch {
            return new Map();
        }
    }

    private async persistToDisk(): Promise<void> {
        const release = await acquireLock({ lockPath: this.lockPath });
        try {
            const data: Record<string, string[]> = {};
            for (const [id, entry] of this.state) {
                data[id] = [...entry.history, entry.current];
            }

            await fs.mkdir(path.dirname(this.filePath), { recursive: true });
            await writeFileAtomic(this.filePath, JSON.stringify(data, null, 2));
        } finally {
            await release();
        }
    }
}

function uniqueAliases(aliases: string[]): string[] {
    const result: string[] = [];
    const seen = new Set<string>();

    for (const rawAlias of aliases) {
        const alias = rawAlias.trim();
        if (!alias || seen.has(alias)) continue;
        seen.add(alias);
        result.push(alias);
    }

    return result;
}

function sameAliases(left: string[], right: string[]): boolean {
    return left.length === right.length && left.every((alias, index) => alias === right[index]);
}
