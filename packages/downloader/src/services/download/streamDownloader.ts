import * as timersPromises from "timers/promises";
import * as path from "path";

import logger from "../../common/logger.js";
import { DownloadHandle } from "../state/downloadsManager.js";
import { FileSystemManager } from "../../common/fileSystemManager.js";
import type { PlaylistManager, SegmentInfo } from "./playlistManager.js";
import { extinfSeconds } from "./playlistManager.js";
import { InitWriteError, type InitTracker } from "./initTracker.js";
import type { DiskSession } from "./diskSession.js";
import { IDownloadSession, IStreamProvider, PlaylistFetchFailure, SegmentFetchResult, SegmentValidationResult } from "../core/interfaces.js";
import { resolveSegmentUrl } from "../core/downloadUtils.js";
import { STALE_STREAM_TIMEOUT_MS, QUALITY_CHECK_INTERVAL_MS, HEARTBEAT_INTERVAL_MS, NO_NEW_SEGMENTS_SLEEP_MS, INIT_RETRY_SLEEP_MS, EDGE_RECOVERY_SLEEP_MS, CDN_FETCH_TIMEOUT_MS, SEGMENT_RETRY_SLEEP_MS, POLL_WHILE_WAITING_MS, PLAYLIST_HEDGE_MS, PLAYLIST_REHEDGE_MS, PLAYLIST_MAX_REQUESTS, RATE_LIMIT_RETRY_MS } from "../../common/timing.js";
import { AccessIncidentTracker } from "./accessIncidentTracker.js";
import { PlaylistNotFoundError } from "sdk";
import { connectionSetupsSince, watchConnectionSetups } from "../../common/connectionSetups.js";

export type ExitReason = import("../core/interfaces.js").DownloadExitContext["exitReason"];

// An empty/unreadable segment is refetched on later polls while the window
// lists it. A live window bounds this by itself; the attempt bound only keeps a
// window that stops moving (ENDLIST, stalled edge) from blocking later media.
export const REJECTED_SEGMENT_MAX_ATTEMPTS = 5;

// A listed segment the provider answers 404/410 for is fetched once more on the next poll,
// then left out while the media after it is saved: ending the loop would restart the session
// (seconds), and a short live window moves past the segments after it meanwhile. The newest
// listed segment is often listed before the site serves it: it is fetched on each poll while
// nothing is listed after it, up to UNAVAILABLE_LAST_SEGMENT_MAX_ATTEMPTS (about the session
// restart's own wait), and left out like the others once a later one is listed. A run of
// such segments, or a newest one that stays unavailable while the window stands still, still
// ends the loop (a stream that ended or moved).
export const UNAVAILABLE_SEGMENT_MAX_ATTEMPTS = 2;
export const UNAVAILABLE_LAST_SEGMENT_MAX_ATTEMPTS = 5;
export const UNAVAILABLE_SEGMENT_MAX_RUN = 3;

export interface DownloadResult {
    segmentCount: number;
    aborted: boolean;
    exitReason: ExitReason;
    lastLiveUrl: string | null;
}

export class StreamDownloader {
    private handle: DownloadHandle;
    private provider: IStreamProvider;
    private accessIncidents: AccessIncidentTracker;
    private _aborted = false;
    private rejectedCount = 0;
    private activeSegmentRequests: AbortController | null = null;

    constructor(handle: DownloadHandle, provider: IStreamProvider, accessIncidents: AccessIncidentTracker) {
        this.handle = handle;
        this.provider = provider;
        this.accessIncidents = accessIncidents;
        watchConnectionSetups();
    }

    public abort(): void {
        this._aborted = true;
        this.activeSegmentRequests?.abort();
    }

    // Fetches segments four at a time; the consumer reads the results in order.
    // add() queues segments listed by a poll made while the consumer waited.
    private prefetchSegments(
        alias: string,
        segments: SegmentInfo[],
        session: IDownloadSession,
        isStale: () => boolean,
    ) {
        let stopped = false;
        const requests = new AbortController();
        this.activeSegmentRequests = requests;
        let next = 0;
        let active = 0;
        const cancelled: SegmentFetchResult = { data: null, retryable: true };
        const jobs: { segment: SegmentInfo; result: Promise<SegmentFetchResult>; resolve: (result: SegmentFetchResult) => void }[] = [];
        const workers: Promise<void>[] = [];
        const shouldStop = () => stopped || this._aborted || isStale();
        const worker = async () => {
            while (next < jobs.length) {
                const job = jobs[next++];
                let result = cancelled;
                try {
                    while (!shouldStop()) {
                        result = await session.fetchSegment(job.segment.remoteUrl, requests.signal);
                        if (result.data || !result.retryable) break;
                        logger.debug(`[StreamDownloader] ${alias} segment fetch failed — retrying`, {
                            segment: job.segment.localName,
                            error: result.error ?? "retryable-fetch-failure",
                        });
                        if (shouldStop()) break;
                        await timersPromises.setTimeout(SEGMENT_RETRY_SLEEP_MS);
                    }
                } catch (error) {
                    result = { data: null, retryable: false, error: String(error) };
                }
                job.resolve(result);
            }
        };
        // A worker takes its first job synchronously; idle workers have exited.
        const add = (more: readonly SegmentInfo[]) => {
            if (stopped) return;
            for (const segment of more) {
                let resolve!: (result: SegmentFetchResult) => void;
                const result = new Promise<SegmentFetchResult>(done => { resolve = done; });
                jobs.push({ segment, result, resolve });
            }
            // Retries occupy one worker, not the entire download loop's segment batch.
            while (active < 4 && next < jobs.length) {
                active++;
                workers.push(worker().finally(() => { active--; }));
            }
        };
        add(segments);
        return {
            result: (index: number) => jobs[index].result,
            add,
            close: async () => {
                stopped = true;
                requests.abort();
                try { await Promise.all(workers); }
                finally { if (this.activeSegmentRequests === requests) this.activeSegmentRequests = null; }
            },
        };
    }

    // A playlist request can stall for seconds while a fresh one answers at
    // once, and a short-lived stream token can expire in flight. A request
    // that went out during a dropped route stays stalled after the route is
    // back (its packets wait out TCP's growing retransmission delays), so
    // fresh requests keep starting, the first after PLAYLIST_HEDGE_MS and
    // then every PLAYLIST_REHEDGE_MS, up to PLAYLIST_MAX_REQUESTS. The first
    // answer is used and the other requests are aborted. playlistRequests
    // counts the requests the last poll started.
    private playlistRequests = 0;
    private async fetchPlaylist(session: IDownloadSession, url: string): Promise<string | null> {
        const requests: AbortController[] = [];
        const hedgeTimer = new AbortController();
        try {
            return await new Promise<string | null>((resolve, reject) => {
                const request = () => {
                    const controller = new AbortController();
                    requests.push(controller);
                    this.playlistRequests = requests.length;
                    try { session.fetchPlaylist(url, controller.signal).then(resolve, reject); }
                    catch (error) { reject(error); }
                };
                request();
                void (async () => {
                    for (let wait = PLAYLIST_HEDGE_MS; requests.length < PLAYLIST_MAX_REQUESTS; wait = PLAYLIST_REHEDGE_MS) {
                        const due = await timersPromises.setTimeout(wait, true, { signal: hedgeTimer.signal }).catch(() => false);
                        if (!due) return;
                        request();
                    }
                })();
            });
        } finally {
            hedgeTimer.abort();
            for (const controller of requests) controller.abort();
        }
    }

    // Waits for a segment's result, polling the live playlist every second
    // meanwhile: a slow download must not keep the loop from listing segments
    // that would leave the live window before the next regular poll. The poll
    // runs only while waiting, never beside an append.
    // How long a piece of disk work itself took, whatever the loop did while it waited.
    private static timed<T>(work: Promise<T>, record: (milliseconds: number) => void): Promise<T> {
        const startedAt = Date.now();
        return work.finally(() => record(Date.now() - startedAt));
    }

    // Waits for a segment's download or disk work, polling the playlist on a shared
    // schedule across the whole batch so back-to-back sub-second writes, checks and
    // appends never let the live window move past unpolled segments.
    private async awaitPolling<T>(
        result: Promise<T>,
        poll: () => Promise<void>,
        schedule: { nextPollAt: number },
    ): Promise<T> {
        while (true) {
            const waitMs = schedule.nextPollAt - Date.now();
            if (waitMs <= 0) {
                if (this._aborted) return await result;
                await poll();
                schedule.nextPollAt = Date.now() + POLL_WHILE_WAITING_MS;
                continue;
            }
            const timer = new AbortController();
            const settled = await Promise.race([
                result.then(() => true),
                timersPromises.setTimeout(waitMs, false, { signal: timer.signal }).catch(() => false),
            ]);
            timer.abort();
            if (settled || this._aborted) return await result;
            await poll();
            schedule.nextPollAt = Date.now() + POLL_WHILE_WAITING_MS;
        }
    }

    public async run(
        masterUrl: string,
        playlistManager: PlaylistManager,
        initTracker: InitTracker,
        disk: DiskSession,
    ): Promise<DownloadResult> {
        try {
            return await this.runAttempt(masterUrl, playlistManager, initTracker, disk);
        } catch (error) {
            if (!(error instanceof PlaylistNotFoundError)) throw error;
            logger.debug(`[StreamDownloader] ${this.handle.state?.alias}: live playlist returned 404; ending recording`, { url: error.url });
            return {
                segmentCount: initTracker.count,
                aborted: this._aborted,
                exitReason: this._aborted ? "aborted" : "playlist-not-found",
                lastLiveUrl: this.handle.state?.liveUrl ?? null,
            };
        }
    }

    private async runAttempt(
        masterUrl: string,
        playlistManager: PlaylistManager,
        initTracker: InitTracker,
        disk: DiskSession,
    ): Promise<DownloadResult> {
        const alias = this.handle.state?.alias ?? "unknown";
        const retainedLiveUrl = this.provider.refreshMasterDuringDownload === false
            ? this.handle.state?.liveUrl
            : null;
        const liveUrl = retainedLiveUrl ?? await this.provider.parseMasterPlaylist(masterUrl);

        if (!liveUrl) {
            logger.debug(`[StreamDownloader] EARLY-EXIT ${alias} reason=parseMasterPlaylist-failed`);
            return { segmentCount: 0, aborted: false, exitReason: "fetch-failed", lastLiveUrl: null };
        }

        this.handle.update({ liveUrl });

        // Which copy (CDN edge) serves this variant; null for single-copy sites.
        const edge = this.provider.edgeOf?.(liveUrl) ?? null;
        logger.debug(`[StreamDownloader] START ${alias} edge=${edge ?? "unknown"}`, {
            variant: this.provider.describeVariant?.(liveUrl) ?? null,
            variantPath: new URL(liveUrl).pathname,
        });

        let session = this.provider.createDownloadSession();
        // A new attempt of the same recording may start on another copy (the retry's
        // master names the healthiest edge). Copies number independently, so what it
        // re-lists is recognised by date-time, as after a failover within an attempt.
        const previousEdge = playlistManager.timeline.edge;
        playlistManager.setEdge(edge);
        if (edge && previousEdge && edge !== previousEdge) {
            playlistManager.onEdgeSwitch(previousEdge, edge);
            logger.debug(`[StreamDownloader] ${alias} EDGE-SWITCH ${previousEdge} → ${edge} (new attempt)`);
        }

        return await this.downloadLoop(alias, masterUrl, liveUrl, session, playlistManager, initTracker, disk);
    }

    private recordAccessFailure(
        stage: "playlist" | "segment",
        alias: string,
        masterUrl: string,
        liveUrl: string,
        failure: PlaylistFetchFailure,
    ): void {
        const state = this.handle.state;
        if (!state) return;
        const recorded = this.accessIncidents.record(failure);
        if (!recorded.opened) return;

        const identity = {
            provider: this.provider.providerName,
            streamerId: state.streamerId,
            alias,
            recordingId: state.recordingId,
        };
        const incidentStartedAt = recorded.snapshot.startedAt;
        const diagnose = this.provider.diagnoseAccessFailure;
        const evidencePending = !!diagnose && this.accessIncidents.beginEvidence();
        // Optional evidence must never consume the live window while capture
        // waits for probes. Open/close are immediate; late evidence is correlated.
        logger.warn(`[${this.provider.providerName.toUpperCase()}] ACCESS_INCIDENT_OPEN`, {
            ...identity,
            incidentStartedAt,
            stage,
            failure,
            selected: this.provider.describeVariant?.(liveUrl) ?? null,
            evidencePending,
            evidenceDeferred: !!diagnose && !evidencePending,
        });
        if (!diagnose || !evidencePending) return;
        void (async () => {
            let evidence: object;
            try {
                evidence = await diagnose.call(this.provider, { stage, ...identity, masterUrl, liveUrl, failure });
            } catch (error: any) {
                evidence = { evidenceUnavailable: error.name ?? "diagnostic-error" };
            }
            logger.info(`[${this.provider.providerName.toUpperCase()}] ACCESS_INCIDENT_EVIDENCE`, {
                ...identity, incidentStartedAt, stage, failure, ...evidence,
            });
        })().catch(error => {
            logger.debug(`[StreamDownloader] ${alias} access evidence could not be logged`, { error: String(error) });
        }).finally(() => { this.accessIncidents.finishEvidence(); });
    }

    private closeAccessIncident(alias: string, liveUrl: string, outcome: string): void {
        const state = this.handle.state;
        const closed = this.accessIncidents.close(outcome);
        if (!state || !closed) return;
        logger.info(`[${this.provider.providerName.toUpperCase()}] ACCESS_INCIDENT_CLOSE`, {
            provider: this.provider.providerName,
            streamerId: state.streamerId,
            alias,
            recordingId: state.recordingId,
            incidentStartedAt: closed.startedAt,
            outcome,
            durationMs: closed.durationMs,
            attempts: closed.attempts,
            failures: closed.failures,
            selected: this.provider.describeVariant?.(liveUrl) ?? null,
        });
    }

    private async checkForQualityUpgrade(
        alias: string,
        masterUrl: string,
        currentLiveUrl: string,
    ): Promise<string | null> {
        const betterUrl = await this.provider.parseMasterPlaylist(masterUrl);
        if (!betterUrl) {
            logger.debug(`[StreamDownloader] ${alias} quality check: master playlist unavailable`);
            return null;
        }

        const normalize = (url: string) =>
            this.provider.variantKey?.(url) ?? url.split("?")[0];

        if (normalize(betterUrl) === normalize(currentLiveUrl)) {
            logger.debug(`[StreamDownloader] ${alias} quality check: no change`);
            return null;
        }
        return betterUrl;
    }

    private async downloadLoop(
        alias: string,
        masterUrl: string,
        initialLiveUrl: string,
        initialSession: IDownloadSession,
        playlistManager: PlaylistManager,
        initTracker: InitTracker,
        disk: DiskSession,
    ): Promise<DownloadResult> {
        let liveUrl = initialLiveUrl;
        let session = initialSession;
        let lastDownload = Date.now();
        let segmentFailed = false;
        let remoteEndlist = false;
        let health: 'ok' | 'stale' = 'ok';
        let lastQualityCheck = Date.now();
        // The quality check runs beside polling: a slow master playlist must
        // not hold up the live one. betterUrl is undefined until it answers.
        let qualityCheck: { forLiveUrl: string; betterUrl?: string | null } | null = null;
        const staleTimeout = STALE_STREAM_TIMEOUT_MS;

        // The slowest disk steps since the last regular poll, for a late poll's gap line.
        let diskTimings = { write: 0, check: 0, append: 0 };
        // Listed segments left out in a row because the provider never served them.
        let unavailableRun = 0;
        // The listed segment a 404/410 is being refetched for: its access incident stays open
        // across the good playlist polls in between, and closes when it is saved, left out or
        // no longer listed (one incident and one evidence probe per unavailable segment).
        let unavailableSequence: number | null = null;
        const resolveUnavailable = (outcome: string) => {
            if (unavailableSequence === null) return;
            unavailableSequence = null;
            this.closeAccessIncident(alias, liveUrl, outcome);
        };
        // Playlist polls that got no playlist since the last one that did (a gap line reports
        // them: the provider's playlist was unavailable, the loop was not late).
        const failedPlaylistPolls = new Map<string, number>();
        const noteFailedPlaylistPoll = (failure: PlaylistFetchFailure | null | undefined) => {
            const failureKind = failure ? (failure.kind === "http" ? `http-${failure.status}` : failure.kind) : "no-answer";
            failedPlaylistPolls.set(failureKind, (failedPlaylistPolls.get(failureKind) ?? 0) + 1);
        };
        // When the last poll that got a playlist started: a late poll's gap line reports the
        // connections set up since (a stalled DNS lookup holds a request up).
        let previousPollStartedAt = Date.now();
        // What a late poll's gap line reports about this poll: how long its playlist request took
        // and how many requests it started, the slowest disk steps since the previous poll (write
        // with its fsyncs, the check, the playlist append), the polls that got no playlist, and
        // the new connections' slowest lookup and connect.
        const pollTimings = (fetchMs: number, requests: number) =>
            `playlistFetch=${fetchMs}ms playlistRequests=${requests} slowestWrite=${diskTimings.write}ms slowestCheck=${diskTimings.check}ms slowestAppend=${diskTimings.append}ms`
            + (failedPlaylistPolls.size > 0
                ? ` failedPlaylistPolls=${[...failedPlaylistPolls].map(([kind, count]) => `${kind}x${count}`).join(",")}` : "")
            + connectionSetupsSince(previousPollStartedAt);
        downloadLoop: while (!this._aborted && Date.now() - lastDownload < staleTimeout) {
            if (health === 'ok' && Date.now() - lastDownload > HEARTBEAT_INTERVAL_MS) {
                health = 'stale';
                const staleSec = ((Date.now() - lastDownload) / 1000).toFixed(0);
                logger.debug(`[StreamDownloader] STALE ${alias} segments=${initTracker.count} staleSec=${staleSec}`);
            }

            if (qualityCheck?.betterUrl !== undefined) {
                const { forLiveUrl, betterUrl } = qualityCheck;
                qualityCheck = null;
                // An answer for a live URL replaced meanwhile (variant recovery) is stale.
                if (betterUrl && forLiveUrl === liveUrl) {
                    logger.info(`[StreamDownloader] VARIANT_CHANGE ${alias}`, {
                        reason: "master-selection-changed",
                        from: this.provider.describeVariant?.(liveUrl) ?? null,
                        to: this.provider.describeVariant?.(betterUrl) ?? null,
                        fromPath: new URL(liveUrl).pathname,
                        toPath: new URL(betterUrl).pathname,
                    });
                    liveUrl = betterUrl;
                    this.handle.update({ liveUrl });
                }
            }
            if (qualityCheck === null && this.provider.refreshMasterDuringDownload !== false
                && Date.now() - lastQualityCheck > QUALITY_CHECK_INTERVAL_MS) {
                lastQualityCheck = Date.now();
                const check: { forLiveUrl: string; betterUrl?: string | null } = { forLiveUrl: liveUrl };
                qualityCheck = check;
                this.checkForQualityUpgrade(alias, masterUrl, liveUrl)
                    .catch((error) => {
                        logger.warn(`[StreamDownloader] ${alias} quality check failed`, { error: String(error) });
                        return null;
                    })
                    .then((betterUrl) => { check.betterUrl = betterUrl; });
            }

            const playlistFetchStartedAt = Date.now();
            let content = await this.fetchPlaylist(session, liveUrl);
            const playlistFetchMs = Date.now() - playlistFetchStartedAt;
            const playlistRequests = this.playlistRequests;
            if (!content) {
                const failure = session.getLastPlaylistFailure?.();
                if (failure) this.recordAccessFailure("playlist", alias, masterUrl, liveUrl, failure);
                noteFailedPlaylistPoll(failure);
                // Rate limited: the same playlist answers again shortly. Variant
                // recovery would add requests, and its 5-second pause lets the
                // window move past segments.
                if (failure?.kind === "http" && failure.status === 429) {
                    await timersPromises.setTimeout(RATE_LIMIT_RETRY_MS);
                    continue;
                }
                const recovered = await this.provider.recoverVariant(this.handle.masterPlaylistUrl);
                if (!recovered) {
                    logger.debug(`[StreamDownloader] ${alias} variant failed, no recovery candidate (segments=${initTracker.count})`);
                    await timersPromises.setTimeout(this.provider.playlistRetryMs ?? EDGE_RECOVERY_SLEEP_MS);
                    continue;
                }

                const oldEdge = playlistManager.timeline.edge;
                const newEdge = this.provider.edgeOf?.(recovered) ?? null;

                if (newEdge && newEdge !== oldEdge) {
                    playlistManager.setEdge(newEdge);
                    playlistManager.onEdgeSwitch(oldEdge, newEdge);
                    logger.debug(`[StreamDownloader] ${alias} EDGE-SWITCH ${oldEdge ?? "none"} → ${newEdge}`, {
                        variant: this.provider.describeVariant?.(recovered) ?? null,
                        variantPath: new URL(recovered).pathname,
                    });
                } else {
                    logger.debug(`[StreamDownloader] ${alias} recovery candidate uses same edge`);
                }

                liveUrl = recovered;
                this.handle.update({ liveUrl });
                session = this.provider.createDownloadSession();

                content = await this.fetchPlaylist(session, liveUrl);
                if (!content) {
                    const recoveredFailure = session.getLastPlaylistFailure?.();
                    if (recoveredFailure) this.recordAccessFailure("playlist", alias, masterUrl, liveUrl, recoveredFailure);
                    logger.debug(`[StreamDownloader] ${alias} recovery candidate also failed`);
                    await timersPromises.setTimeout(this.provider.playlistRetryMs ?? EDGE_RECOVERY_SLEEP_MS);
                    continue;
                }
            }
            if (unavailableSequence === null) this.closeAccessIncident(alias, liveUrl, "playlist-recovered");

            const mapMatch = content.match(/#EXT-X-MAP:URI="([^"]+)"/);
            if (mapMatch) {
                const mapUri = mapMatch[1];
                if (initTracker.needsUpdate(mapUri)) {
                    const initUrl = resolveSegmentUrl(liveUrl, mapUri);
                    const staged = await initTracker.stageInit(mapUri, () => session.fetchSegment(initUrl));
                    if (!staged) {
                        logger.debug(`[StreamDownloader] ${alias} init segment failed — retrying`);
                        await timersPromises.setTimeout(INIT_RETRY_SLEEP_MS);
                        continue;
                    }
                    if (staged === "staged") {
                        logger.debug(`[StreamDownloader] Staged init segment for ${alias}`);
                    }
                }
            }

            const identifiedSegments = await playlistManager.identifyNewSegments(
                content,
                (line) => resolveSegmentUrl(liveUrl, line),
                undefined,
                pollTimings(playlistFetchMs, playlistRequests),
            );
            diskTimings = { write: 0, check: 0, append: 0 };
            failedPlaylistPolls.clear();
            previousPollStartedAt = playlistFetchStartedAt;
            const segments = identifiedSegments.filter(segment => !playlistManager.shouldSkipByTimeline(segment));
            if (unavailableSequence !== null && !segments.some(segment => segment.providerSequence === unavailableSequence)) {
                resolveUnavailable("segment-no-longer-listed");
            }

            let downloadedThisIteration = false;
            let rejectedRetryPending = false;

            const prefetch = this.prefetchSegments(alias, segments, session,
                () => Date.now() - lastDownload >= staleTimeout);
            // Segments listed while waiting join this batch after the queued ones.
            // A playlist change that needs the main loop (an unavailable or ended
            // playlist, a new init map, a numbering restart) is left to the next
            // regular poll, after this batch is saved.
            const pollWhileWaiting = async () => {
                const queuedThrough = segments.at(-1)?.providerSequence;
                if (queuedThrough === undefined || Date.now() - lastDownload >= staleTimeout) return;
                const fetchStartedAt = Date.now();
                const latest = await this.fetchPlaylist(session, liveUrl).catch(() => null);
                if (!latest) {
                    noteFailedPlaylistPoll(session.getLastPlaylistFailure?.());
                    return;
                }
                const latestMap = latest.match(/#EXT-X-MAP:URI="([^"]+)"/)?.[1];
                if (latestMap && initTracker.needsUpdate(latestMap)) return;
                const more = (await playlistManager.identifyNewSegments(
                    latest,
                    (line) => resolveSegmentUrl(liveUrl, line),
                    queuedThrough,
                    `${pollTimings(Date.now() - fetchStartedAt, this.playlistRequests)} during=segment-batch`,
                )).filter(segment => !playlistManager.shouldSkipByTimeline(segment));
                failedPlaylistPolls.clear();
                previousPollStartedAt = fetchStartedAt;
                if (more.length === 0) return;
                segments.push(...more);
                prefetch.add(more);
            };
            const pollSchedule = { nextPollAt: playlistFetchStartedAt + POLL_WHILE_WAITING_MS };
            try {
                for (let index = 0; index < segments.length; index++) {
                    const segment = segments[index];
                    const fetchResult = await this.awaitPolling(prefetch.result(index), pollWhileWaiting, pollSchedule);
                    if (this._aborted || (!fetchResult.data && fetchResult.retryable)) break downloadLoop;

                    if (!fetchResult.data) {
                        if (fetchResult.status !== undefined) {
                            this.recordAccessFailure("segment", alias, masterUrl, liveUrl, {
                                kind: "http",
                                status: fetchResult.status,
                            });
                        }
                        const status = fetchResult.status;
                        if ((status === 404 || status === 410) && unavailableRun < UNAVAILABLE_SEGMENT_MAX_RUN) {
                            const newest = index === segments.length - 1;
                            const maxAttempts = newest ? UNAVAILABLE_LAST_SEGMENT_MAX_ATTEMPTS : UNAVAILABLE_SEGMENT_MAX_ATTEMPTS;
                            const attempts = playlistManager.noteRejectedSegment(segment.providerSequence);
                            const details = {
                                segment: segment.localName,
                                providerSequence: segment.providerSequence,
                                status,
                                attempt: attempts,
                                maxAttempts,
                                newest,
                            };
                            if (attempts < maxAttempts) {
                                // One warning per segment; its later attempts are routine.
                                logger.log(attempts === 1 ? "warn" : "debug", `[StreamDownloader] ${alias} segment unavailable — refetching on the next poll`, details);
                                rejectedRetryPending = true;
                                unavailableSequence = segment.providerSequence;
                                break;
                            }
                            if (!newest) {
                                unavailableRun++;
                                playlistManager.abandonUnavailableSegment(segment.providerSequence, status);
                                if (unavailableSequence === segment.providerSequence) resolveUnavailable("segment-left-out");
                                continue;
                            }
                        }
                        logger.warn(`[StreamDownloader] ${alias} segment download failed — stopping`, {
                            segment: segment.localName,
                            providerSequence: segment.providerSequence,
                            status: fetchResult.status ?? null,
                            error: fetchResult.error ?? null,
                        });
                        segmentFailed = true;
                        break;
                    }
                    const tsBuffer = fetchResult.data;

                    // An empty body carries no media: nothing is written.
                    let rejection: string | null = tsBuffer.length === 0 ? "empty-download" : null;
                    let result: SegmentValidationResult = { valid: false };
                    if (rejection === null) {
                        // The disk can stall for seconds (a flush behind a large write elsewhere):
                        // the playlist is polled meanwhile, and the time is reported with a gap.
                        const slowest = (step: keyof typeof diskTimings) => (milliseconds: number) => { diskTimings[step] = Math.max(diskTimings[step], milliseconds); };
                        if (!await this.awaitPolling(StreamDownloader.timed(disk.materialize(), slowest("write")), pollWhileWaiting, pollSchedule)) {
                            logger.error(`[StreamDownloader] ${alias} disk materialization failed — stopping`);
                            segmentFailed = true;
                            break;
                        }

                        // Commit any staged init map only once a real segment is ready to write.
                        let committedInit;
                        try {
                            committedInit = await this.awaitPolling(StreamDownloader.timed(
                                initTracker.flushPendingInit(segment.localNumber ?? playlistManager.nextSegmentNumber), slowest("write")), pollWhileWaiting, pollSchedule);
                        } catch (error) {
                            if (!(error instanceof InitWriteError)) throw error;
                            segmentFailed = true;
                            break;
                        }
                        if (committedInit?.isQualityChange) {
                            playlistManager.bufferQualityChange(committedInit.fileName);
                        }
                        if (committedInit) {
                            logger.debug(`[StreamDownloader] Downloaded init segment for ${alias} (${committedInit.fileName})`);
                        }

                        const segmentPath = path.join(disk.dirPath, segment.localName);
                        const written = await this.awaitPolling(StreamDownloader.timed(
                            FileSystemManager.writeFileExclusive(segmentPath, tsBuffer as unknown as Uint8Array), slowest("write")), pollWhileWaiting, pollSchedule);
                        if (written !== "written") {
                            logger.error(`[StreamDownloader] ${alias} disk write failed segment=${segmentPath} — stopping`);
                            segmentFailed = true;
                            break;
                        }

                        result = await this.awaitPolling(StreamDownloader.timed(this.provider.validateSegment(segmentPath), slowest("check")), pollWhileWaiting, pollSchedule);
                        // Received bytes are never deleted; an unreadable file
                        // stays on disk and finalization reports it.
                        if (!result.valid) rejection = "unreadable-after-write";
                    }

                    if (rejection !== null) {
                        // Not handled: the sequence stays below the baseline so
                        // the next poll fetches it again while the live window
                        // lists it. Later segments wait to keep playlist order.
                        this.rejectedCount++;
                        const attempts = playlistManager.noteRejectedSegment(segment.providerSequence);
                        const details = {
                            segment: segment.localName,
                            providerSequence: segment.providerSequence,
                            reason: rejection,
                            attempt: attempts,
                            maxAttempts: REJECTED_SEGMENT_MAX_ATTEMPTS,
                        };
                        if (attempts < REJECTED_SEGMENT_MAX_ATTEMPTS) {
                            logger.warn(`[StreamDownloader] ${alias} segment rejected — refetching on the next poll`, details);
                            rejectedRetryPending = true;
                            break;
                        }
                        logger.warn(`[StreamDownloader] ${alias} segment still rejected — continuing without it`, details);
                        playlistManager.abandonRejectedSegment(segment.providerSequence);
                    } else {
                        segment.dimensions = result.dimensions;
                        if (result.duration !== undefined) {
                            segment.accurateDuration = result.duration;
                        }
                        await this.awaitPolling(StreamDownloader.timed(playlistManager.appendSegmentToPlaylist(segment),
                            milliseconds => { diskTimings.append = Math.max(diskTimings.append, milliseconds); }), pollWhileWaiting, pollSchedule);
                        if (fetchResult.repair) {
                            logger.info(`[StreamDownloader] ${alias} repaired segment ${segment.localName}: ${fetchResult.repair}`);
                        }
                        playlistManager.recordDownloadedPDT(segment.programDateTime, extinfSeconds(segment.metadata));
                        if (health === 'stale') {
                            health = 'ok';
                            const staleSec = ((Date.now() - lastDownload) / 1000).toFixed(0);
                            logger.debug(`[StreamDownloader] RECOVERED ${alias} segments=${initTracker.count} staleSec=${staleSec}`);
                        }
                        lastDownload = Date.now();
                        unavailableRun = 0;
                        if (unavailableSequence === segment.providerSequence) resolveUnavailable("segment-recovered");
                        initTracker.incrementSegmentCount();
                        downloadedThisIteration = true;
                    }
                }
            } finally {
                await prefetch.close();
            }

            if (segmentFailed) break;

            // A final playlist still gets its rejected segment refetched (up
            // to the attempt bound) and every later segment saved.
            if (!rejectedRetryPending && content.split(/\r?\n/).some((line) => line.trim() === "#EXT-X-ENDLIST")) {
                remoteEndlist = true;
                logger.debug(`[StreamDownloader] ${alias}: upstream playlist supplied ENDLIST`);
                break;
            }

            if (!downloadedThisIteration) {
                await timersPromises.setTimeout(NO_NEW_SEGMENTS_SLEEP_MS);
            }
        }

        const staleSec = ((Date.now() - lastDownload) / 1000).toFixed(0);
        const staleTimedOut = Date.now() - lastDownload >= staleTimeout;
        let exitReason: ExitReason;
        if (this._aborted) {
            exitReason = "aborted";
        } else if (remoteEndlist) {
            exitReason = "remote-endlist";
        } else if (segmentFailed) {
            exitReason = "segment-failed";
        } else if (staleTimedOut) {
            exitReason = "stale-timeout";
        } else {
            exitReason = "fetch-failed";
        }
        const timeline = playlistManager.timeline;
        const timelineDetails = timeline.edge
            ? ` edge=${timeline.edge} seq=${timeline.mediaSequence} firstPDT=${timeline.firstProgramDateTime ?? "none"} lastPDT=${timeline.lastProgramDateTime ?? "none"}`
            : "";
        const rejStr = this.rejectedCount > 0 ? ` rejected=${this.rejectedCount}` : "";
        logger.debug(`[StreamDownloader] LOOP-EXIT ${alias} reason=${exitReason} staleSec=${staleSec} segments=${initTracker.count}${rejStr}${disk.materialized ? ` dir=${path.basename(disk.dirPath)}` : ""}${timelineDetails}`);

        return { segmentCount: initTracker.count, aborted: this._aborted, exitReason, lastLiveUrl: liveUrl };
    }
}
