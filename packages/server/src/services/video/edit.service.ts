import { promises as fsPromises } from "fs";
import { randomUUID } from "node:crypto";
import path from "path";
import { FINALIZATION_DB_PATH, getAllProviders, getProviderPaths } from "../../core/config.js";
import logger from "../../core/logger.js";
import type { VideoRef } from "../../core/types.js";
import { ALL_VIDEO_PATHS_TYPES, DESTINATIONS, FILE_EXTENSIONS, FILE_NAMES, HLS } from "../../core/constants.js";
import { syncDirectory, writeFileAtomic } from "../../core/durableFile.js";
import { EditConflictError } from "../../core/errors.js";
import { FinalizationCheckpointStore, playlistFingerprint } from "../hls/finalizationCheckpointStore.js";
import * as moveService from "./move.service.js";

interface DerivePlaylistResult {
    content: string;
    keptSegmentCount: number;
    isFmp4: boolean;
    hasMapTag: boolean;
}

interface SourcePlaylistEntry {
    readonly name: string;
    readonly sourceIndex: number;
    readonly metadata: string[];
    readonly mapLine: string | null;
}

async function syncPath(targetPath: string): Promise<void> {
    const handle = await fsPromises.open(targetPath, "r");
    try {
        await handle.sync();
    } finally {
        await handle.close();
    }
}

async function writeFileDurably(filePath: string, content: string): Promise<void> {
    const handle = await fsPromises.open(filePath, "wx");
    try {
        await handle.writeFile(content, "utf-8");
        await handle.sync();
    } finally {
        await handle.close();
    }
}

export function deriveEditedPlaylist(content: string, keepSet: Set<string>): DerivePlaylistResult {
    const lines = content.split("\n");
    const header: string[] = [];
    const entries: SourcePlaylistEntry[] = [];
    const metadataBuffer: string[] = [];
    let currentMap: string | null = null;
    const isFmp4 = content.includes(HLS.MAP_PREFIX);

    for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed === "" || trimmed === HLS.ENDLIST) continue;

        if (
            trimmed.startsWith("#EXTM3U") ||
            trimmed.startsWith("#EXT-X-VERSION") ||
            trimmed.startsWith("#EXT-X-TARGETDURATION") ||
            trimmed.startsWith("#EXT-X-MEDIA-SEQUENCE")
        ) {
            header.push(trimmed);
        } else if (trimmed.startsWith(HLS.MAP_PREFIX)) {
            currentMap = trimmed;
        } else if (trimmed.startsWith("#")) {
            metadataBuffer.push(trimmed);
        } else {
            entries.push({
                name: trimmed,
                sourceIndex: entries.length,
                metadata: [...metadataBuffer],
                mapLine: currentMap,
            });
            metadataBuffer.length = 0;
        }
    }

    const keptEntries = entries.filter((entry) => keepSet.has(entry.name));
    const result = [...header];
    let previous: SourcePlaylistEntry | null = null;
    let emittedMap: string | null = null;

    for (const entry of keptEntries) {
        const sourceDiscontinuity = entry.metadata.includes(HLS.DISCONTINUITY);
        const userCut = previous !== null && entry.sourceIndex !== previous.sourceIndex + 1;
        const mapChanged = previous !== null && entry.mapLine !== emittedMap;
        if (previous !== null && (sourceDiscontinuity || userCut || mapChanged)) {
            result.push(HLS.DISCONTINUITY);
        }
        if (entry.mapLine && entry.mapLine !== emittedMap) {
            result.push(entry.mapLine);
            emittedMap = entry.mapLine;
        }
        result.push(...entry.metadata.filter((metadata) => metadata !== HLS.DISCONTINUITY));
        result.push(entry.name);
        previous = entry;
    }

    result.push(HLS.ENDLIST);
    const hasMapTag = result.some(l => l.startsWith(HLS.MAP_PREFIX));
    return {
        content: result.join("\n") + "\n",
        keptSegmentCount: keptEntries.length,
        isFmp4,
        hasMapTag,
    };
}

// The segment names a playlist lists, in order.
function playlistSegments(content: string): string[] {
    return content.split("\n").map((line) => line.trim()).filter((line) => line !== "" && !line.startsWith("#"));
}

function isInitFile(name: string): boolean {
    return name === "init.mp4" || (name.startsWith("init_") && name.endsWith(".mp4"));
}

async function exists(target: string): Promise<boolean> {
    try {
        await fsPromises.lstat(target);
        return true;
    } catch (error: any) {
        if (error?.code === "ENOENT") return false;
        throw error;
    }
}

// A cut in progress, written beside the edited recordings before any segment moves, so a
// power cut at any step is finished or undone at the next start (recoverInterruptedEdits).
interface EditIntent {
    readonly version: 1;
    readonly source: string;
    readonly building: string;
    readonly final: string;
}

const INTENT_PREFIX = ".edit-";
const INTENT_SUFFIX = ".json";

interface EditOptions { readonly finalizationDatabasePath?: string }

// Puts an unpublished cut back: every segment returns to the recording it came from, the
// copies (playlist, init files) are dropped, and the intent is removed. Returns false, and
// keeps the intent and whatever is left of the build, when something cannot go back safely.
async function rollBackEdit(intentPath: string, intent: EditIntent, options: EditOptions): Promise<boolean> {
    let entries: string[] | null = null;
    try {
        entries = await fsPromises.readdir(intent.building);
    } catch (error: any) {
        if (error?.code !== "ENOENT") throw error;
    }
    let returned = 0;
    if (entries) {
        if (!await exists(intent.source)) {
            logger.error(`[edit] cannot undo the interrupted cut in ${intent.building}: its recording ${intent.source} is gone; its segments stay there`);
            return false;
        }
        let kept = 0;
        for (const name of entries) {
            const built = path.join(intent.building, name);
            const original = path.join(intent.source, name);
            if (name === FILE_NAMES.HLS_PLAYLIST) {
                await fsPromises.unlink(built);
            } else if (!await exists(original)) {
                await fsPromises.rename(built, original);
                returned++;
            } else if (isInitFile(name)) {
                await fsPromises.unlink(built);
            } else {
                kept++;
            }
        }
        await syncDirectory(intent.source);
        if (kept > 0) {
            logger.error(`[edit] cannot undo the interrupted cut in ${intent.building}: ${kept} of its files are also in ${intent.source}; both copies stay`);
            return false;
        }
        await fsPromises.rmdir(intent.building);
    }
    if (!await exists(intent.final)) {
        const checkpoints = new FinalizationCheckpointStore(options.finalizationDatabasePath ?? FINALIZATION_DB_PATH);
        try {
            checkpoints.clear(intent.final);
        } finally {
            checkpoints.close();
        }
    }
    await fsPromises.unlink(intentPath);
    await syncDirectory(path.dirname(intentPath));
    if (returned > 0) logger.warn(`[edit] undid an unpublished cut of ${path.basename(intent.source)}: ${returned} segments returned to ${intent.source}`);
    return true;
}

async function removeIntent(intentPath: string): Promise<void> {
    await fsPromises.unlink(intentPath);
    await syncDirectory(path.dirname(intentPath));
}

// Cuts a recording to the named segments: they move to a new folder under edited/ with a
// playlist derived from the original's, and the original (the segments not kept) goes to
// the trash. Asking again for the cut a recording already has changes nothing ("already-cut").
export async function editVideo(ref: VideoRef, segments: string[], options: EditOptions = {}): Promise<"cut" | "already-cut"> {
    const paths = getProviderPaths(ref.provider);
    const videoPath = ref.dirPath;
    const filename = ref.filename;
    const segmentSet = new Set(segments);

    if (ref.type === ALL_VIDEO_PATHS_TYPES.EDITED) {
        const kept = playlistSegments(await fsPromises.readFile(path.join(videoPath, FILE_NAMES.HLS_PLAYLIST), "utf-8"));
        if (kept.length === segmentSet.size && kept.every((name) => segmentSet.has(name))) {
            logger.info(`[edit] ${filename}: already cut to these ${kept.length} segments; nothing to do`);
            return "already-cut";
        }
        throw new EditConflictError(`${filename} is already cut; return it to the original before cutting it again`);
    }

    const allFiles = await fsPromises.readdir(videoPath);
    const allSourceTsFiles = allFiles.filter((f) => f.endsWith(FILE_EXTENSIONS.TS));
    const validSegments = allSourceTsFiles.filter(f => segmentSet.has(f));
    const initFiles = allFiles.filter(isInitFile);
    const isFmp4 = initFiles.length > 0;

    logger.debug(`[edit] ${filename} [${ref.provider}]: requested=${segments.length} matched=${validSegments.length} diskTs=${allSourceTsFiles.length} initFiles=${initFiles.length} isFmp4=${isFmp4}`);

    if (validSegments.length === 0) {
        throw new EditConflictError(`None of the ${segments.length} requested segments are in ${filename} (first requested: ${segments[0] ?? "none"}, first on disk: ${allSourceTsFiles[0] ?? "none"})`);
    }
    if (validSegments.length < segments.length) {
        const missing = segments.filter(s => !allSourceTsFiles.includes(s));
        logger.warn(`[edit] ${filename}: ${missing.length} requested segments not found on disk: ${missing.slice(0, 5).join(", ")}${missing.length > 5 ? "..." : ""}`);
    }

    const editedRoot = paths.edited;
    const finalizedPath = path.join(editedRoot, filename);
    if (await exists(finalizedPath)) throw new Error(`Edited recording destination already exists: ${finalizedPath}`);
    // A fresh installation has no edited/ folder before its first edit; a new one is made
    // durable (its parent synced) before anything is built inside it.
    if (await fsPromises.mkdir(editedRoot, { recursive: true }) !== undefined) await syncPath(path.dirname(editedRoot));

    const id = randomUUID();
    const intentPath = path.join(editedRoot, `${INTENT_PREFIX}${id}${INTENT_SUFFIX}`);
    const intent: EditIntent = { version: 1, source: videoPath, building: path.join(editedRoot, `.building-${id}`), final: finalizedPath };
    const buildingPath = intent.building;
    await writeFileAtomic(intentPath, JSON.stringify(intent));
    try {
        await fsPromises.mkdir(buildingPath);
        await syncPath(editedRoot);

        const moved = await Promise.allSettled(validSegments.map((file) =>
            fsPromises.rename(path.join(videoPath, file), path.join(buildingPath, file))));
        await syncPath(buildingPath);
        await syncPath(videoPath);
        const failedMove = moved.find((result): result is PromiseRejectedResult => result.status === "rejected");
        if (failedMove) throw failedMove.reason;

        if (initFiles.length > 0) {
            await Promise.all(initFiles.map(f =>
                fsPromises.copyFile(path.join(videoPath, f), path.join(buildingPath, f))
            ));
            await Promise.all(initFiles.map((file) => syncPath(path.join(buildingPath, file))));
            logger.debug(`[edit] ${filename}: copied ${initFiles.length} init files: ${initFiles.join(", ")}`);
        }

        const playlistPath = path.join(videoPath, FILE_NAMES.HLS_PLAYLIST);
        const originalPlaylist = await fsPromises.readFile(playlistPath, "utf-8");
        const playlistResult = deriveEditedPlaylist(originalPlaylist, segmentSet);
        await writeFileDurably(
            path.join(buildingPath, FILE_NAMES.HLS_PLAYLIST),
            playlistResult.content,
        );
        logger.debug(`[edit] ${filename}: playlist derived — keptSegments=${playlistResult.keptSegmentCount} isFmp4=${playlistResult.isFmp4} hasMapTag=${playlistResult.hasMapTag}`);
        if (playlistResult.isFmp4 && !playlistResult.hasMapTag) {
            throw new Error(`[edit] ${filename}: fmp4 playlist lost #EXT-X-MAP tag`);
        }

        await syncPath(buildingPath);
        // The kept segments came from an already-validated recording and were
        // never modified: record a ready checkpoint by derivation instead of
        // re-running media validation. Both the pipeline's authority check and
        // the historical verifier accept this checkpoint, so the edited
        // recording is validated exactly once — at capture.
        const checkpointStore = new FinalizationCheckpointStore(options.finalizationDatabasePath ?? FINALIZATION_DB_PATH);
        try {
            checkpointStore.write(finalizedPath, playlistFingerprint(playlistResult.content), {
                version: 2,
                status: "ready",
                startedAt: new Date().toISOString(),
                completedAt: new Date().toISOString(),
                playlistPath: path.resolve(path.join(finalizedPath, FILE_NAMES.HLS_PLAYLIST)),
                segmentCount: playlistResult.keptSegmentCount,
                initialPlaylistValid: true,
                initialValidationError: null,
                deepScannedSegmentCount: 0,
                invalidSegments: [],
                error: null,
                trustedDerivation: "edited-from-validated-recording",
            });
        } finally {
            checkpointStore.close();
        }
        await fsPromises.rename(buildingPath, finalizedPath);
        await syncPath(editedRoot);
    } catch (error) {
        await rollBackEdit(intentPath, intent, options).catch((rollbackError) =>
            logger.error(`[edit] ${filename}: undoing the failed cut failed; the next start retries it`, { message: rollbackError?.message }));
        throw error;
    }
    logger.info(`[edit] ${filename}: published ${validSegments.length} edited segments at ${finalizedPath}`);

    await moveService.moveVideo(ref, DESTINATIONS.TRASH, options);
    await removeIntent(intentPath);
    logger.debug(`[edit] ${filename}: original moved to trash`);
    return "cut";
}

// Finishes or undoes every cut a stop or power cut interrupted, before the server takes
// requests: one still being built is undone (its segments go back to the recording), one
// already published has its original moved to the trash, as the cut would have.
export async function recoverInterruptedEdits(providers: readonly string[] = getAllProviders(), options: EditOptions = {}): Promise<void> {
    for (const provider of providers) {
        const editedRoot = getProviderPaths(provider).edited;
        let names: string[];
        try {
            names = await fsPromises.readdir(editedRoot);
        } catch (error: any) {
            if (error?.code === "ENOENT") continue;
            throw error;
        }
        for (const name of names.filter((entry) => entry.startsWith(INTENT_PREFIX) && entry.endsWith(INTENT_SUFFIX)).sort()) {
            const intentPath = path.join(editedRoot, name);
            try {
                const intent = JSON.parse(await fsPromises.readFile(intentPath, "utf-8")) as EditIntent;
                if (await exists(intent.building)) {
                    await rollBackEdit(intentPath, intent, options);
                } else if (await exists(intent.final)) {
                    if (await exists(intent.source)) {
                        const ref: VideoRef = { filename: path.basename(intent.source), provider, type: ALL_VIDEO_PATHS_TYPES.ORIGINAL, dirPath: intent.source };
                        await moveService.moveVideo(ref, DESTINATIONS.TRASH, options);
                        logger.warn(`[edit] finished an interrupted cut of ${ref.filename}: its original moved to the trash`);
                    }
                    await removeIntent(intentPath);
                } else {
                    await rollBackEdit(intentPath, intent, options);
                }
            } catch (error: any) {
                logger.error(`[edit] could not recover the interrupted cut ${intentPath}; it is kept for the next start`, { message: error?.message });
            }
        }
    }
}
