import { open, readdir, stat } from "node:fs/promises";
import * as path from "node:path";
import { moveToDesktopTrash, providerFolder } from "shared";

import logger from "../../common/logger.js";
import { DownloadsManager } from "../state/downloadsManager.js";
import { finalizeInactiveRecording, handoffActiveRecording } from "../download/activeRecording.js";
import { parseCompoundSegmentName } from "../download/segmentIdentity.js";
import type { ProviderSnapshot } from "./providerSnapshot.js";

const TERMINAL_CONFIRMATION_MS = 60_000;
const PLAYLIST_TAIL_BYTES = 16_384;

interface ActiveRecording {
    kind: "resumable";
    path: string;
    alias: string;
    recordingId: string;
    playlistMtimeMs: number;
    hasEndlist: boolean;
}

interface NonResumableRecording {
    kind: "empty" | "legacy" | "blocked";
    path: string;
}

interface TerminalConfirmation {
    firstObservedAt: number;
    observationCount: number;
    playlistMtimeMs: number;
}

export interface ReconcileResult {
    resumePaths: Map<string, string>;
}

function aliasFromFolderName(folderName: string): string | null {
    const match = folderName.match(/^\d{4}-\d{2}-\d{2} \d{6} (.+)$/);
    return match?.[1] ?? null;
}

async function readTail(filePath: string): Promise<string | null> {
    let handle;
    try {
        handle = await open(filePath, "r");
        const stats = await handle.stat();
        const length = Math.min(stats.size, PLAYLIST_TAIL_BYTES);
        const buffer = Buffer.allocUnsafe(length);
        await handle.read(buffer, 0, length, stats.size - length);
        return buffer.toString("utf8");
    } catch (error: any) {
        if (error?.code === "ENOENT") return null;
        throw error;
    } finally {
        await handle?.close();
    }
}

interface InspectionCacheEntry {
    mtimeMs: number;
    size: number;
    result: ActiveRecording | NonResumableRecording;
}

async function inspectActiveRecording(
    recordingPath: string,
    cache?: Map<string, InspectionCacheEntry>,
): Promise<ActiveRecording | NonResumableRecording | null> {
    const alias = aliasFromFolderName(path.basename(recordingPath));
    if (!alias) return null;
    const playlistPath = path.join(recordingPath, "playlist.m3u8");
    const playlistStat = await stat(playlistPath).catch((error: any) => error?.code === "ENOENT" ? null : Promise.reject(error));
    if (playlistStat && cache) {
        const cached = cache.get(recordingPath);
        if (cached && cached.mtimeMs === playlistStat.mtimeMs && cached.size === playlistStat.size) {
            return cached.result;
        }
    }
    const tail = playlistStat ? await readTail(playlistPath) : null;
    const names = (tail ?? "").split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line !== "" && !line.startsWith("#"));
    let identity = [...names].reverse()
        .map((name) => parseCompoundSegmentName(name))
        .find((candidate) => candidate !== null) ?? null;
    let activityMtimeMs: number;

    if (!identity) {
        const entries = await readdir(recordingPath, { withFileTypes: true });
        const diskIdentities = entries
            .filter((entry) => entry.isFile())
            .map((entry) => parseCompoundSegmentName(entry.name))
            .filter((candidate): candidate is NonNullable<typeof candidate> => candidate !== null);
        const recordingIds = new Set(diskIdentities.map((candidate) => candidate.recordingId));
        if (recordingIds.size > 1) return { kind: "blocked", path: recordingPath };
        identity = diskIdentities.at(-1) ?? null;
        if (!identity) return { kind: tail === null || names.length === 0 ? "empty" : "legacy", path: recordingPath };
        activityMtimeMs = (await stat(recordingPath)).mtimeMs;
    } else {
        activityMtimeMs = playlistStat ? playlistStat.mtimeMs : (await stat(playlistPath)).mtimeMs;
    }

    const result: ActiveRecording = {
        kind: "resumable",
        path: recordingPath,
        alias,
        recordingId: identity.recordingId,
        playlistMtimeMs: activityMtimeMs,
        hasEndlist: (tail ?? "").split(/\r?\n/).some((line) => line.trim() === "#EXT-X-ENDLIST"),
    };
    if (playlistStat && cache) {
        cache.set(recordingPath, { mtimeMs: playlistStat.mtimeMs, size: playlistStat.size, result });
    }
    return result;
}

export class ActiveRecordingReconciler {
    private readonly activeRoot: string;
    private readonly confirmations = new Map<string, TerminalConfirmation>();
    // Sessions without media whose streamer the provider reports offline, by streamer.
    private readonly sessionConfirmations = new Map<string, Omit<TerminalConfirmation, "playlistMtimeMs">>();
    private readonly inspectionCache = new Map<string, InspectionCacheEntry>();

    constructor(
        private readonly providerName: string,
        private readonly downloadsManager: DownloadsManager,
        private readonly targetIdForAlias: (alias: string) => string | null,
        activeRoot?: string,
    ) {
        this.activeRoot = activeRoot ?? path.join(providerFolder(providerName, "downloaded"), ".active");
    }

    public async recoverLocalState(): Promise<void> {
        let entries;
        try {
            entries = await readdir(this.activeRoot, { withFileTypes: true });
        } catch (error: any) {
            if (error?.code === "ENOENT") return;
            throw error;
        }
        for (const entry of entries) {
            if (!entry.isDirectory()) continue;
            const recording = await inspectActiveRecording(path.join(this.activeRoot, entry.name));
            if (!recording) continue;
            if (recording.kind === "blocked") {
                logger.warn(`[${this.providerName}] Leaving ambiguous active folder untouched: ${entry.name}`);
            } else if (recording.kind === "empty") {
                logger.info(`[${this.providerName}] Moving abandoned active folder without media to desktop Trash: ${entry.name}`);
                await moveToDesktopTrash(recording.path);
            } else if (recording.kind === "legacy") {
                logger.info(`[${this.providerName}] Handing legacy active recording to the server without guessing an identity: ${entry.name}`);
                await finalizeInactiveRecording(recording.path);
            } else if (recording.kind === "resumable" && recording.hasEndlist) {
                const pendingPath = await handoffActiveRecording(recording.path);
                logger.info(`[${this.providerName}] Completed interrupted active-to-pending handoff: ${path.basename(pendingPath)}`);
            }
        }
    }

    // A session whose streamer left the download list ends at once, recorded media handed off.
    // The folder scan cannot do this: the folder no longer names a target, and only the session
    // can stop itself. Called before each provider lookup, so it also applies while the lookup
    // fails or the list is empty.
    public async endRemovedSessions(listed: ReadonlySet<string>): Promise<void> {
        for (const { streamerId } of this.downloadsManager.activeSessions(this.providerName)) {
            if (listed.has(streamerId)) continue;
            logger.info(`[${this.providerName}] Ending the session of ${streamerId}: removed from the download list`);
            await this.downloadsManager.finalizeStreamer(streamerId, "removed from the download list", this.providerName);
            this.sessionConfirmations.delete(streamerId);
        }
    }

    public async reconcile(snapshot: ProviderSnapshot): Promise<ReconcileResult> {
        await this.endOfflineSessionsWithoutMedia(snapshot);
        const resumePaths = new Map<string, string>();
        let entries;
        try {
            entries = await readdir(this.activeRoot, { withFileTypes: true });
        } catch (error: any) {
            if (error?.code === "ENOENT") return { resumePaths };
            throw error;
        }

        const seenPaths = new Set<string>();
        for (const entry of entries) {
            if (!entry.isDirectory()) continue;
            const recordingPath = path.join(this.activeRoot, entry.name);
            seenPaths.add(recordingPath);
            const recording = await inspectActiveRecording(recordingPath, this.inspectionCache);
            if (!recording) continue;
            if (recording.kind !== "resumable") {
                if (this.downloadsManager.getActiveSegmentPaths().has(recording.path)) continue;
                if (recording.kind === "blocked") {
                    logger.warn(`[${this.providerName}] Leaving ambiguous active folder untouched: ${entry.name}`);
                } else if (recording.kind === "empty") {
                    logger.info(`[${this.providerName}] Moving abandoned active folder without media to desktop Trash: ${entry.name}`);
                    await moveToDesktopTrash(recording.path);
                } else {
                    logger.info(`[${this.providerName}] Handing legacy active recording to the server without guessing an identity: ${entry.name}`);
                    await finalizeInactiveRecording(recording.path);
                }
                continue;
            }

            if (recording.hasEndlist) {
                // A running session writes ENDLIST, then hands the folder off itself.
                if (this.downloadsManager.getActiveSegmentPaths().has(recording.path)) continue;
                const pendingPath = await handoffActiveRecording(recording.path);
                this.confirmations.delete(recording.path);
                logger.info(`[${this.providerName}] Recovered completed recording for server processing: ${path.basename(pendingPath)}`);
                continue;
            }

            const aliasTargetId = this.targetIdForAlias(recording.alias);
            const identityMatch = aliasTargetId
                ? undefined
                : [...snapshot.live.values()]
                    .find((stream) => stream.recordingId === recording.recordingId);
            const targetId = aliasTargetId ?? identityMatch?.targetId ?? null;

            const current = targetId ? snapshot.live.get(targetId) : undefined;
            if (targetId && current?.recordingId === recording.recordingId) {
                this.confirmations.delete(recording.path);
                if (!this.downloadsManager.hasStreamer(targetId, this.providerName)) resumePaths.set(targetId, recording.path);
                continue;
            }

            if (current && current.recordingId !== recording.recordingId) {
                await this.finalize(targetId, recording.path, "recording identity changed");
                continue;
            }

            if (targetId && !snapshot.terminalTargetIds.has(targetId)) continue;

            const prior = this.confirmations.get(recording.path);
            const confirmation = !prior || recording.playlistMtimeMs > prior.playlistMtimeMs
                ? {
                    firstObservedAt: snapshot.observedAt,
                    observationCount: 1,
                    playlistMtimeMs: recording.playlistMtimeMs,
                }
                : {
                    ...prior,
                    observationCount: prior.observationCount + 1,
                };
            this.confirmations.set(recording.path, confirmation);

            if (
                confirmation.observationCount >= 2
                && snapshot.observedAt - confirmation.firstObservedAt >= TERMINAL_CONFIRMATION_MS
            ) {
                await this.finalize(targetId, recording.path, "terminal provider state confirmed for 60s without media progress");
            }
        }

        for (const cachedPath of this.inspectionCache.keys()) {
            if (!seenPaths.has(cachedPath)) this.inspectionCache.delete(cachedPath);
        }

        return { resumePaths };
    }

    // A session that never recorded anything has no folder for the scan below to judge, so it
    // would retry forever after its streamer went offline (a playlist URL can keep answering).
    // It ends after the same confirmation as a folder: offline for 60s over two observations.
    private async endOfflineSessionsWithoutMedia(snapshot: ProviderSnapshot): Promise<void> {
        const sessions = this.downloadsManager.activeSessions(this.providerName);
        const waiting = new Set(sessions
            .filter(({ streamerId, hasMedia }) => !hasMedia && snapshot.terminalTargetIds.has(streamerId))
            .map(({ streamerId }) => streamerId));
        for (const streamerId of this.sessionConfirmations.keys()) {
            if (!waiting.has(streamerId)) this.sessionConfirmations.delete(streamerId);
        }
        for (const streamerId of waiting) {
            const prior = this.sessionConfirmations.get(streamerId);
            const confirmation = prior
                ? { ...prior, observationCount: prior.observationCount + 1 }
                : { firstObservedAt: snapshot.observedAt, observationCount: 1 };
            this.sessionConfirmations.set(streamerId, confirmation);
            if (confirmation.observationCount >= 2 && snapshot.observedAt - confirmation.firstObservedAt >= TERMINAL_CONFIRMATION_MS) {
                logger.info(`[${this.providerName}] Ending the session of ${streamerId}: offline for 60s without any media`);
                await this.downloadsManager.finalizeStreamer(streamerId, "offline for 60s without any media", this.providerName);
                this.sessionConfirmations.delete(streamerId);
            }
        }
    }

    private async finalize(targetId: string | null, recordingPath: string, reason: string): Promise<void> {
        // A running session logs the end itself, with its segment count.
        const finalizedActiveSession = targetId
            ? await this.downloadsManager.finalizeStreamer(targetId, reason, this.providerName)
            : false;
        if (!finalizedActiveSession) {
            logger.info(`[${this.providerName}] Finalizing ${path.basename(recordingPath)}: ${reason}`);
            await finalizeInactiveRecording(recordingPath);
        }
        this.confirmations.delete(recordingPath);
    }
}
