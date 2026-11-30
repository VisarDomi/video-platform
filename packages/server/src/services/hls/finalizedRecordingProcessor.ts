import { promises as fs } from "node:fs";
import path from "node:path";

import logger from "../../core/logger.js";
import {
    finalizeMediaIntegrity,
    type MediaIntegrityFinalizationResult,
    type MediaIntegrityFinalizerOptions,
    type MediaIntegrityReport,
    type MediaIntegrityWarning,
} from "./mediaIntegrityFinalizer.js";
import { finalizeFmp4Capture } from "./fmp4CaptureFinalization.js";
import { dropEntriesWithoutMedia } from "./emptyEntries.js";
import { type FinalizationCheckpointStore, playlistFingerprint } from "./finalizationCheckpointStore.js";
import {
    annotateCompoundSequenceRestarts,
    repairPlaylistDurations,
} from "./playlistAuthority.js";

// Finalization is NON-DESTRUCTIVE: it may rewrite playlist.m3u8 (durations,
// discontinuity tags, entries whose files hold no bytes) but never removes an
// entry that holds media and never moves or deletes a media file of the backup.
// A mixed AVC capture may produce lossless sample-copy fragments and a matching
// initialization map; the captured fragments and the playlist journal remain available.
export interface FinalizedRecordingProcessorDependencies {
    // Playlist-only repair; returns findings to record as warnings.
    readonly repairPlaylist?: (streamPath: string) => Promise<readonly MediaIntegrityWarning[] | void>;
    readonly listUnreferenced?: (streamPath: string) => Promise<readonly string[]>;
    readonly validate?: (
        streamPath: string,
        options: MediaIntegrityFinalizerOptions,
    ) => Promise<MediaIntegrityFinalizationResult>;
}

// The shape of a destructive-repair journal in media_repairs (validator revisions up to 3).
interface RetiredRepairJournal {
    readonly originalPlaylist?: string;
    readonly candidatePlaylist?: string;
    readonly invalidSegmentNames?: readonly string[];
    readonly phase?: string;
}

function isOwnedMediaFile(name: string): boolean {
    return name.endsWith(".ts")
        || name.endsWith(".m4s")
        || /^init(?:_\d+(?:_\d+)?)?\.mp4$/.test(name);
}

// Media files in the recording folder that the playlist does not reference
// (segments or init maps). They are reported and left exactly where they are.
export async function findUnreferencedMediaFiles(streamPath: string): Promise<string[]> {
    const playlist = await fs.readFile(path.join(streamPath, "playlist.m3u8"), "utf8");
    const referenced = new Set<string>();
    for (const rawLine of playlist.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (line === "") continue;
        const map = line.match(/^#EXT-X-MAP:.*\bURI="([^"]+)"/);
        if (map) referenced.add(map[1]);
        else if (!line.startsWith("#")) referenced.add(line);
    }
    const files = await fs.readdir(streamPath, { withFileTypes: true });
    return files
        .filter((file) => file.isFile() && isOwnedMediaFile(file.name) && !referenced.has(file.name))
        .map((file) => file.name)
        .sort((left, right) => left.localeCompare(right, undefined, { numeric: true }));
}

async function defaultRepairPlaylist(streamPath: string, store?: FinalizationCheckpointStore): Promise<{ warnings: MediaIntegrityWarning[]; preservedNames: string[] }> {
    const { dropped } = await dropEntriesWithoutMedia(streamPath);
    const fmp4 = await finalizeFmp4Capture(streamPath, store);
    const restarts = await annotateCompoundSequenceRestarts(streamPath);
    await repairPlaylistDurations(streamPath, { apply: true });
    const empty: MediaIntegrityWarning[] = dropped.length === 0 ? [] : [{
        kind: "empty-entries",
        message: `${dropped.length} entr${dropped.length === 1 ? "y" : "ies"} whose file holds no bytes (a power loss) left the playlist; the files stay on disk`,
        names: dropped,
    }];
    const sequence: MediaIntegrityWarning[] = restarts.restartSegmentNames.length === 0 ? [] : [{
        kind: "sequence-restart",
        message: `provider media sequence restarted ${restarts.restartSegmentNames.length} time(s); every segment kept`
            + (restarts.insertedDiscontinuityCount > 0
                ? `, ${restarts.insertedDiscontinuityCount} missing discontinuity tag(s) added`
                : ""),
        names: [...restarts.restartSegmentNames],
    }];
    return { preservedNames: fmp4.preservedNames, warnings: [...fmp4.warnings, ...empty, ...sequence] };
}

// A destructive-repair journal found in media_repairs is resolved without moving
// any file: whichever playlist is on disk (original, or the already-published
// candidate) is kept as is, and the journal is cleared.
async function clearRetiredRepairJournal(
    streamPath: string,
    checkpointStore: FinalizationCheckpointStore | undefined,
): Promise<MediaIntegrityWarning | null> {
    const journal = checkpointStore?.readRepair<RetiredRepairJournal>(streamPath);
    if (!journal || !checkpointStore) return null;
    const playlist = await fs.readFile(path.join(streamPath, "playlist.m3u8"), "utf8");
    const playlistState = playlist === journal.candidatePlaylist
        ? "candidate already published; kept as is"
        : playlist === journal.originalPlaylist
            ? "original playlist retained"
            : "playlist differs from both journal versions; kept as is";
    checkpointStore.clearRepair(streamPath);
    const names = [...(journal.invalidSegmentNames ?? [])];
    logger.warn("[Finalization] cleared a retired destructive repair journal; no files moved", {
        streamPath,
        phase: journal.phase ?? null,
        playlistState,
        segmentNames: names,
    });
    return {
        kind: "retired-repair-journal",
        message: `a destructive repair journal (phase ${journal.phase ?? "unknown"}) was cleared without moving files: ${playlistState}`,
        names,
    };
}

export async function processFinalizedRecording(
    streamPath: string,
    options: MediaIntegrityFinalizerOptions = {},
    dependencies: FinalizedRecordingProcessorDependencies = {},
): Promise<MediaIntegrityFinalizationResult> {
    const retiredJournal = await clearRetiredRepairJournal(streamPath, options.checkpointStore);
    if (options.checkpointStore && options.revalidate !== true && !retiredJournal) {
        const playlistPath = path.join(streamPath, "playlist.m3u8");
        const playlist = await fs.readFile(playlistPath, "utf8");
        const existingReport = options.checkpointStore.read<MediaIntegrityReport>(
            streamPath,
            playlistFingerprint(playlist),
        );
        if (existingReport?.version === 2 && existingReport.status === "ready") {
            return { kind: "already-processed", report: existingReport };
        }
    }

    const preserved = new Set<string>();
    const repairPlaylist = dependencies.repairPlaylist ?? (async (folder: string) => {
        const result = await defaultRepairPlaylist(folder, options.checkpointStore);
        result.preservedNames.forEach(name => preserved.add(name));
        return result.warnings;
    });
    const listUnreferenced = dependencies.listUnreferenced ?? (async (folder: string) =>
        (await findUnreferencedMediaFiles(folder)).filter(name => !preserved.has(name)));
    const validate = dependencies.validate ?? finalizeMediaIntegrity;

    const findings: MediaIntegrityWarning[] = retiredJournal ? [retiredJournal] : [];
    findings.push(...(await repairPlaylist(streamPath) ?? []));
    const unreferenced = await listUnreferenced(streamPath);
    if (unreferenced.length > 0) {
        findings.push({
            kind: "unreferenced-media",
            message: `${unreferenced.length} media file(s) on disk are not referenced by the playlist; left in place`,
            names: [...unreferenced],
        });
    }
    return validate(streamPath, {
        ...options,
        // A cleared journal may sit next to a ready checkpoint that predates
        // it; validate again so the report records the journal.
        revalidate: options.revalidate === true || retiredJournal !== null,
        findings: [...(options.findings ?? []), ...findings],
    });
}
