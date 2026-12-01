import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { StreamDownloader } from '../dist/services/download/streamDownloader.js';
import { PlaylistManager } from '../dist/services/download/playlistManager.js';
import { DiskSession } from '../dist/services/download/diskSession.js';
import { InitTracker } from '../dist/services/download/initTracker.js';
import { AccessIncidentTracker } from '../dist/services/download/accessIncidentTracker.js';
import { validateTsSegment } from './helpers/tsValidator.mjs';
import logger from '../dist/common/logger.js';

async function fixture(t, provider) {
    const root = await mkdtemp(path.join(os.tmpdir(), 'playlist-stall-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const handle = { state: { alias: 'example', streamerId: '123', recordingId: 'recording' }, update(value) { Object.assign(this.state, value); } };
    const disk = new DiskSession('example', handle, async () => root);
    const manager = new PlaylistManager(disk, 'recording');
    const incidents = new AccessIncidentTracker();
    const downloader = new StreamDownloader(handle, {
        providerName: 'live-a',
        playlistRetryMs: 100,
        parseMasterPlaylist: async () => 'https://example.test/live.m3u8',
        recoverVariant: async () => null,
        validateSegment: validateTsSegment,
        ...provider,
    }, incidents);
    return { manager, downloader, handle, incidents, run: () => downloader.run('https://example.test/master.m3u8', manager, new InitTracker(disk), disk) };
}

const fetchSegment = async url => ({ data: Buffer.from(`unprobeable media: ${url}`) });

// A live window of one-second segments (two unless given) that moves on every second.
function movingWindow(endAfterMs, size = 2) {
    const started = performance.now();
    return () => {
        const elapsed = performance.now() - started;
        const first = 10 + Math.floor(elapsed / 1000);
        return `#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:${first}\n`
            + Array.from({ length: size }, (_, index) => first + index).map(sequence => `#EXTINF:1,\ns${sequence}.ts\n`).join('')
            + (elapsed > endAfterMs ? '#EXT-X-ENDLIST\n' : '');
    };
}

test('a playlist request that hangs is hedged: a second request answers and the hung one is aborted', { timeout: 20000 }, async (t) => {
    const window = movingWindow(4000);
    let calls = 0;
    const aborted = [];
    const fetchPlaylist = (url, signal) => {
        const call = ++calls;
        // The third request stalls like a dead connection: it answers only
        // when aborted, or after eight seconds.
        if (call !== 3) return Promise.resolve(window());
        return new Promise(resolve => {
            const timer = setTimeout(() => resolve(null), 8000);
            signal?.addEventListener('abort', () => { clearTimeout(timer); aborted.push(call); resolve(null); });
        });
    };
    const f = await fixture(t, { refreshMasterDuringDownload: false, createDownloadSession: () => ({ fetchPlaylist, fetchSegment }) });
    const result = await f.run();
    assert.equal(result.exitReason, 'remote-endlist');
    assert.deepEqual(aborted, [3]);
    assert.equal(f.manager.missedSegmentCount, 0);
});

test('requests sent while the route is down stay stalled; a fresh one after it is back answers in time', { timeout: 30000 }, async (t) => {
    // A six-segment window, and a route that drops for four seconds from the
    // third request on. Requests sent meanwhile never answer until their own
    // fifteen-second timeout, like packets waiting out TCP's retransmission
    // delays; one sent after the route is back answers at once. Two stalled
    // requests (one hedge) would leave the poll blind for fifteen seconds,
    // past the window.
    const window = movingWindow(9000, 6);
    let calls = 0, downUntil = 0;
    const gaps = [];
    t.mock.method(logger, 'warn', (name) => { if (String(name).includes('SEQUENCE-GAP')) gaps.push(name); });
    const fetchPlaylist = (url, signal) => {
        if (++calls === 3) downUntil = performance.now() + 4000;
        if (performance.now() >= downUntil) return Promise.resolve(window());
        return new Promise(resolve => {
            const timer = setTimeout(() => resolve(null), 15000);
            signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(null); });
        });
    };
    const f = await fixture(t, { refreshMasterDuringDownload: false, createDownloadSession: () => ({ fetchPlaylist, fetchSegment }) });
    const result = await f.run();
    assert.equal(result.exitReason, 'remote-endlist');
    assert.equal(f.manager.missedSegmentCount, 0);
    assert.deepEqual(gaps, []);
});

test('a slow master check does not hold up playlist polling', { timeout: 20000 }, async (t) => {
    // The quality check runs every QUALITY_CHECK_INTERVAL_MS by Date.now();
    // the first poll moves that clock past it.
    const realNow = Date.now;
    let offset = 0;
    t.mock.method(Date, 'now', () => realNow.call(Date) + offset);
    const window = movingWindow(5000);
    let polls = 0;
    const fetchPlaylist = async () => {
        if (polls++ === 0) offset = 11_000;
        return window();
    };
    // The first master parse picks the live URL before polling starts.
    let masterChecks = 0;
    const parseMasterPlaylist = async () => {
        if (polls > 0) {
            masterChecks++;
            await new Promise(resolve => setTimeout(resolve, 3500));
        }
        return 'https://example.test/live.m3u8';
    };
    const f = await fixture(t, { parseMasterPlaylist, createDownloadSession: () => ({ fetchPlaylist, fetchSegment }) });
    const result = await f.run();
    assert.equal(result.exitReason, 'remote-endlist');
    assert.equal(masterChecks, 1);
    assert.equal(f.manager.missedSegmentCount, 0);
});

test('slow access diagnostics do not hold capture behind a moving live window', { timeout: 15000 }, async t => {
    const window = movingWindow(5000);
    let calls = 0, diagnostics = 0;
    const events = [];
    t.mock.method(logger, 'warn', (name, data) => events.push({ name, data }));
    t.mock.method(logger, 'info', (name, data) => events.push({ name, data }));
    const f = await fixture(t, {
        refreshMasterDuringDownload: false,
        recoverVariant: async () => 'https://example.test/live.m3u8',
        diagnoseAccessFailure: async () => {
            diagnostics++;
            await new Promise(resolve => setTimeout(resolve, 3500));
            return { diagnosticMarker: true };
        },
        createDownloadSession: () => ({
            fetchPlaylist: async () => ++calls === 3 ? null : window(),
            getLastPlaylistFailure: () => ({ kind: 'network', error: 'TypeError' }),
            fetchSegment,
        }),
    });
    const result = await f.run();
    assert.equal(result.exitReason, 'remote-endlist');
    assert.equal(diagnostics, 1);
    assert.equal(f.manager.missedSegmentCount, 0);
    const open = events.findIndex(e => e.name.includes('ACCESS_INCIDENT_OPEN'));
    const close = events.findIndex(e => e.name.includes('ACCESS_INCIDENT_CLOSE'));
    const evidence = events.findIndex(e => e.name.includes('ACCESS_INCIDENT_EVIDENCE'));
    assert(open >= 0 && close > open && evidence > close);
    assert.equal(events[evidence].data.incidentStartedAt, events[open].data.incidentStartedAt);
});

test('an outstanding diagnostic does not multiply probes or borrow a later recording identity', async t => {
    let finish;
    const pending = new Promise(resolve => { finish = resolve; });
    t.after(() => finish({}));
    let probes = 0;
    const events = [];
    t.mock.method(logger, 'warn', (name, data) => events.push({ name, data }));
    t.mock.method(logger, 'info', (name, data) => events.push({ name, data }));
    const f = await fixture(t, { diagnoseAccessFailure: () => { probes++; return pending; } });
    const failure = { kind: 'network', error: 'TypeError' };
    const nextAttempt = new StreamDownloader(f.handle,
        { providerName: 'live-a', diagnoseAccessFailure: () => { probes++; return pending; } }, f.incidents);
    nextAttempt.recordAccessFailure('playlist', 'example', 'https://example.test/master', 'https://example.test/live', failure);
    f.downloader.closeAccessIncident('example', 'https://example.test/live', 'recovered');
    f.handle.update({ recordingId: 'later-recording' });
    f.downloader.recordAccessFailure('playlist', 'example', 'https://example.test/master', 'https://example.test/live', failure);
    assert.equal(probes, 1);
    finish({ diagnosticMarker: true });
    await new Promise(resolve => setImmediate(resolve));
    const evidence = events.filter(e => e.name.includes('ACCESS_INCIDENT_EVIDENCE'));
    assert.equal(evidence.length, 1);
    assert.equal(evidence[0].data.recordingId, 'recording');
    assert.equal(events.filter(e => e.name.includes('ACCESS_INCIDENT_OPEN')).length, 2);
});

test('a gap found while a segment batch downloads reports the poll\'s timings', { timeout: 20000 }, async (t) => {
    // s12 takes four seconds to arrive; meanwhile the polls made while waiting get no playlist
    // for three seconds, so the window moves past s14 before one answers.
    const window = movingWindow(7000);
    let stallUntil = 0;
    const lines = [];
    t.mock.method(logger, 'log', (level, message) => { if (String(message).includes('SEQUENCE-GAP')) lines.push(String(message)); });
    const fetchPlaylist = async () => (performance.now() < stallUntil ? null : window());
    const fetchSegmentSlowly = async (url) => {
        if (url.endsWith('/s12.ts')) {
            stallUntil = performance.now() + 3000;
            await new Promise((resolve) => setTimeout(resolve, 4000));
        }
        return fetchSegment(url);
    };
    const f = await fixture(t, {
        refreshMasterDuringDownload: false,
        createDownloadSession: () => ({
            fetchPlaylist,
            fetchSegment: fetchSegmentSlowly,
            getLastPlaylistFailure: () => ({ kind: 'network', error: 'TypeError' }),
        }),
    });
    const result = await f.run();
    assert.equal(result.exitReason, 'remote-endlist');
    const during = lines.filter((line) => line.includes('during=segment-batch'));
    assert.equal(during.length, 1, lines.join('\n'));
    assert.match(during[0], /playlistFetch=\d+ms playlistRequests=\d+ slowestWrite=\d+ms/);
    assert.match(during[0], /failedPlaylistPolls=networkx\d+/);
});
