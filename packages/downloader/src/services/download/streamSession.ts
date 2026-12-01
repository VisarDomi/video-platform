import * as path from "path";
import * as timersPromises from "timers/promises";

import logger from "../../common/logger.js";
import { SESSION_RETRY_SLEEP_MS } from "../../common/timing.js";
import { DownloadHandle } from "../state/downloadsManager.js";
import { IStreamProvider, DownloadExitContext } from "../core/interfaces.js";
import { setupDownloadDir } from "../core/downloadUtils.js";
import { StreamDownloader, DownloadResult } from "./streamDownloader.js";
import { PlaylistManager } from "./playlistManager.js";
import { InitTracker } from "./initTracker.js";
import { DiskSession } from "./diskSession.js";
import { handoffActiveRecording } from "./activeRecording.js";
import { AccessIncidentTracker } from "./accessIncidentTracker.js";

export interface SessionResult {
    totalSegments: number;
    aborted: boolean;
}

export class StreamSession {
    private readonly streamerId: string;
    private readonly alias: string;
    private readonly handle: DownloadHandle;
    private readonly provider: IStreamProvider;
    private _aborted = false;
    private activeDownloader: StreamDownloader | null = null;
    private _finalizeRequested = false;
    private finalizeReason = "";
    private readonly recordingId: string;
    private readonly existingDirPath?: string;

    constructor(
        streamerId: string,
        alias: string,
        handle: DownloadHandle,
        provider: IStreamProvider,
        recordingId: string,
        existingDirPath?: string,
    ) {
        this.streamerId = streamerId;
        this.alias = alias;
        this.handle = handle;
        this.provider = provider;
        this.recordingId = recordingId;
        this.existingDirPath = existingDirPath;
    }

    public abort(): void {
        this._aborted = true;
        this.activeDownloader?.abort();
    }

    public finalize(reason: string): void {
        this._finalizeRequested = true;
        this.finalizeReason = reason;
        this._aborted = true;
        this.activeDownloader?.abort();
    }

    public async run(initialMasterUrl: string): Promise<SessionResult> {
        const disk = new DiskSession(
            this.alias,
            this.handle,
            (claim) => setupDownloadDir(this.provider.providerName, this.alias, new Date(), claim),
            this.existingDirPath,
        );
        const playlistManager = new PlaylistManager(disk, this.recordingId);
        const initTracker = new InitTracker(disk);
        if (this.existingDirPath) {
            await playlistManager.initializeFromExistingPlaylist((filePath) => this.provider.validateSegment(filePath));
            const existingInit = await playlistManager.activeInitMap();
            initTracker.markResumeBoundary(playlistManager.nextSegmentNumber, existingInit?.bytes ?? null, existingInit?.fileName ?? null);
        }

        let masterUrl = initialMasterUrl;
        let endedByUpstream = false;
        let endReason = "";
        let folderLost = false;
        const accessIncidents = new AccessIncidentTracker();

        while (!this._aborted) {
            const downloader = new StreamDownloader(this.handle, this.provider, accessIncidents);
            this.activeDownloader = downloader;
            const result = await downloader.run(masterUrl, playlistManager, initTracker, disk);
            this.activeDownloader = null;
            if (result.exitReason === "remote-endlist" || result.exitReason === "playlist-not-found") {
                endedByUpstream = true;
                endReason = result.exitReason === "remote-endlist" ? "the provider ended the playlist" : "the live playlist is gone";
                break;
            }

            if (result.aborted) break;
            // Retrying into a folder that no longer exists fails forever; the next
            // discovery starts a new recording if the streamer is still live.
            if (result.exitReason === "segment-failed" && !await disk.present()) {
                folderLost = true;
                logger.error(`[StreamSession] ${this.alias}: recording folder ${path.basename(disk.dirPath)} disappeared; ending the session`);
                break;
            }

            const context: DownloadExitContext = {
                streamerId: this.streamerId,
                recordingId: this.recordingId,
                lookupAlias: this.alias,
                exitReason: result.exitReason,
                lastMasterUrl: masterUrl,
                lastLiveUrl: result.lastLiveUrl,
            };

            const retryUrl = await this.provider.shouldRetry(context);
            if (!retryUrl) {
                logger.debug(`[StreamSession] ${this.alias}: provider state not resumable yet; retaining active recording (reason=${result.exitReason})`);
                masterUrl = context.lastMasterUrl;
            } else {
                masterUrl = retryUrl;
            }

            logger.debug(`[StreamSession] ${this.alias}: retrying (reason=${result.exitReason}, newMaster=${masterUrl !== context.lastMasterUrl})`);
            // A request that got no answer (an expired token, a network blip; at an attempt's
            // start the master or live playlist) is retried as soon as the site retries a
            // failed playlist poll: the live window moves on while this waits.
            await timersPromises.setTimeout(result.exitReason === "fetch-failed"
                ? this.provider.playlistRetryMs ?? SESSION_RETRY_SLEEP_MS
                : SESSION_RETRY_SLEEP_MS);
        }

        const outstandingIncident = accessIncidents.close(
            this._finalizeRequested
                ? "provider-finalized"
                : this._aborted
                    ? "shutdown-abort"
                    : endedByUpstream
                        ? "upstream-endlist"
                        : "session-ended",
        );
        if (outstandingIncident) {
            logger.info(`[${this.provider.providerName.toUpperCase()}] ACCESS_INCIDENT_CLOSE`, {
                provider: this.provider.providerName,
                streamerId: this.streamerId,
                alias: this.alias,
                recordingId: this.recordingId,
                outcome: outstandingIncident.outcome,
                durationMs: outstandingIncident.durationMs,
                attempts: outstandingIncident.attempts,
                failures: outstandingIncident.failures,
                selected: this.handle.state?.liveUrl
                    ? this.provider.describeVariant?.(this.handle.state.liveUrl) ?? null
                    : null,
            });
        }

        if (disk.materialized && !folderLost && (endedByUpstream || this._finalizeRequested)) {
            await playlistManager.finalizePlaylist();
            const pendingPath = await handoffActiveRecording(disk.dirPath);
            this.handle.update({ segmentsDirPath: pendingPath });
            const reason = this._finalizeRequested ? this.finalizeReason : endReason;
            const missed = playlistManager.missedSegmentCount;
            logger.info(`[StreamSession] ${this.alias}: recording ended (${reason}), ${initTracker.count} segments handed to the server in ${path.basename(pendingPath)}${missed > 0 ? `; ${missed} provider segments missed` : ""}`);
        }

        this.handle.remove();
        return { totalSegments: initTracker.count, aborted: this._aborted && !this._finalizeRequested };
    }
}
