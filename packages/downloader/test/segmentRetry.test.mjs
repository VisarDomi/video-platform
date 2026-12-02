import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { REJECTED_SEGMENT_MAX_ATTEMPTS, StreamDownloader, UNAVAILABLE_LAST_SEGMENT_MAX_ATTEMPTS, UNAVAILABLE_SEGMENT_MAX_ATTEMPTS, UNAVAILABLE_SEGMENT_MAX_RUN } from '../dist/services/download/streamDownloader.js';
import { PlaylistManager } from '../dist/services/download/playlistManager.js';
import { DiskSession } from '../dist/services/download/diskSession.js';
import { InitTracker } from '../dist/services/download/initTracker.js';
import { AccessIncidentTracker } from '../dist/services/download/accessIncidentTracker.js';
import { validateTsSegment } from './helpers/tsValidator.mjs';
import { PlaylistNotFoundError } from 'sdk';

const playlist = '#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:10\n#EXTINF:1,\na.ts\n#EXTINF:1,\nb.ts\n#EXT-X-ENDLIST\n';

async function fixture(t, fetchSegment) {
    const root = await mkdtemp(path.join(os.tmpdir(), 'segment-retry-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const handle = { state: { alias: 'example' }, update(value) { Object.assign(this.state, value); } };
    const disk = new DiskSession('example', handle, async () => root);
    const manager = new PlaylistManager(disk, 'recording');
    const tracker = new InitTracker(disk);
    const provider = {
        providerName: 'live-a', refreshMasterDuringDownload: false,
        parseMasterPlaylist: async () => 'https://example.test/live.m3u8',
        createDownloadSession: () => ({ fetchPlaylist: async () => playlist, fetchSegment }),
        validateSegment: validateTsSegment,
    };
    const downloader = new StreamDownloader(handle, provider, new AccessIncidentTracker());
    return { root, disk, manager, tracker, downloader, provider,
        run: () => downloader.run('https://example.test/master.m3u8', manager, tracker, disk) };
}

test('later media downloads while a failed segment retries; unknown dimensions stay in playback order', async (t) => {
    const requests = [];
    let firstAttempts = 0;
    let laterDownloaded = false;
    const f = await fixture(t, async (url) => {
        requests.push(url);
        if (url.endsWith('/a.ts')) {
            firstAttempts++;
            if (firstAttempts > 1) assert.equal(laterDownloaded, true);
            if (firstAttempts <= 2) return { data: null, retryable: true, error: 'network-error' };
        } else {
            laterDownloaded = true;
        }
        return { data: Buffer.from(`unprobeable media: ${url}`) };
    });
    const result = await f.run();
    assert.equal(result.exitReason, 'remote-endlist');
    assert.equal(result.segmentCount, 2);
    assert.deepEqual(requests.map(url => path.basename(url)), ['a.ts', 'b.ts', 'a.ts', 'a.ts']);
    const saved = await readFile(path.join(f.root, 'playlist.m3u8'), 'utf8');
    assert.deepEqual(saved.split('\n').filter(line => line.endsWith('.ts')), ['0_recording_10.ts', '1_recording_11.ts']);
    assert.match(await readFile(path.join(f.root, '0_recording_10.ts'), 'utf8'), /a\.ts$/);
    assert.match(await readFile(path.join(f.root, '1_recording_11.ts'), 'utf8'), /b\.ts$/);
});

test('a slow segment does not stop polling: media listed meanwhile is saved, not left to slide out', { timeout: 15000 }, async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'segment-retry-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const handle = { state: { alias: 'example' }, update(value) { Object.assign(this.state, value); } };
    const disk = new DiskSession('example', handle, async () => root);
    const manager = new PlaylistManager(disk, 'recording');
    const tracker = new InitTracker(disk);
    const started = Date.now();
    const window = (first, ended = false) => `#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:${first}\n`
        + [first, first + 1].map(sequence => `#EXTINF:1,\ns${sequence}.ts\n`).join('') + (ended ? '#EXT-X-ENDLIST\n' : '');
    // A live window that moves on every second, and a first segment that takes 2.5 s.
    const fetchPlaylist = async () => {
        const elapsed = Date.now() - started;
        return elapsed < 900 ? window(10) : elapsed < 1900 ? window(12) : window(14, true);
    };
    const fetchSegment = async url => {
        if (url.endsWith('/s10.ts')) await new Promise(resolve => setTimeout(resolve, 2500));
        return { data: Buffer.from(`unprobeable media: ${url}`) };
    };
    const provider = {
        providerName: 'live-a', refreshMasterDuringDownload: false,
        parseMasterPlaylist: async () => 'https://example.test/live.m3u8',
        createDownloadSession: () => ({ fetchPlaylist, fetchSegment }),
        validateSegment: validateTsSegment,
    };
    const result = await new StreamDownloader(handle, provider, new AccessIncidentTracker())
        .run('https://example.test/master.m3u8', manager, tracker, disk);
    assert.equal(result.exitReason, 'remote-endlist');
    assert.equal(manager.missedSegmentCount, 0);
    const saved = await readFile(path.join(root, 'playlist.m3u8'), 'utf8');
    assert.deepEqual(saved.split('\n').filter(line => line.endsWith('.ts')).map(line => line.split('_').at(-1)),
        ['10.ts', '11.ts', '12.ts', '13.ts', '14.ts', '15.ts']);
});

// The disk can stall for seconds (a drive flushing a large pipeline write or trimming):
// polling continues while waiting on disk so segments do not slide out of the live window.
test('a slow disk does not stop polling: media listed while a segment is written and checked is saved', { timeout: 15000 }, async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'segment-retry-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const handle = { state: { alias: 'example' }, update(value) { Object.assign(this.state, value); } };
    const disk = new DiskSession('example', handle, async () => root);
    const manager = new PlaylistManager(disk, 'recording');
    const tracker = new InitTracker(disk);
    const started = Date.now();
    const window = (first, ended = false) => `#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:${first}\n`
        + [first, first + 1].map(sequence => `#EXTINF:1,\ns${sequence}.ts\n`).join('') + (ended ? '#EXT-X-ENDLIST\n' : '');
    const fetchPlaylist = async () => {
        const elapsed = Date.now() - started;
        return elapsed < 900 ? window(10) : elapsed < 1900 ? window(12) : window(14, true);
    };
    let stalled = false;
    const provider = {
        providerName: 'live-a', refreshMasterDuringDownload: false,
        parseMasterPlaylist: async () => 'https://example.test/live.m3u8',
        createDownloadSession: () => ({ fetchPlaylist, fetchSegment: async url => ({ data: Buffer.from(`unprobeable media: ${url}`) }) }),
        // The first segment's check waits 2.5 s on the disk.
        validateSegment: async file => {
            if (!stalled) { stalled = true; await new Promise(resolve => setTimeout(resolve, 2500)); }
            return validateTsSegment(file);
        },
    };
    const result = await new StreamDownloader(handle, provider, new AccessIncidentTracker())
        .run('https://example.test/master.m3u8', manager, tracker, disk);
    assert.equal(result.exitReason, 'remote-endlist');
    assert.equal(manager.missedSegmentCount, 0);
    const saved = await readFile(path.join(root, 'playlist.m3u8'), 'utf8');
    assert.deepEqual(saved.split('\n').filter(line => line.endsWith('.ts')).map(line => line.split('_').at(-1)),
        ['10.ts', '11.ts', '12.ts', '13.ts', '14.ts', '15.ts']);
});

test('a playlist that ends while a slow segment downloads still saves that segment', { timeout: 15000 }, async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'segment-retry-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const handle = { state: { alias: 'example' }, update(value) { Object.assign(this.state, value); } };
    const disk = new DiskSession('example', handle, async () => root);
    const manager = new PlaylistManager(disk, 'recording');
    let calls = 0;
    const fetchPlaylist = async () => {
        if (calls++ === 0) return '#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:10\n#EXTINF:1,\ns10.ts\n#EXTINF:1,\ns11.ts\n';
        throw new PlaylistNotFoundError('https://example.test/live.m3u8');
    };
    const fetchSegment = async url => {
        if (url.endsWith('/s11.ts')) await new Promise(resolve => setTimeout(resolve, 1500));
        return { data: Buffer.from(`unprobeable media: ${url}`) };
    };
    const provider = {
        providerName: 'live-a', refreshMasterDuringDownload: false,
        parseMasterPlaylist: async () => 'https://example.test/live.m3u8',
        createDownloadSession: () => ({ fetchPlaylist, fetchSegment }),
        validateSegment: validateTsSegment,
    };
    const result = await new StreamDownloader(handle, provider, new AccessIncidentTracker())
        .run('https://example.test/master.m3u8', manager, new InitTracker(disk), disk);
    assert.equal(result.exitReason, 'playlist-not-found');
    const saved = await readFile(path.join(root, 'playlist.m3u8'), 'utf8');
    assert.deepEqual(saved.split('\n').filter(line => line.endsWith('.ts')).map(line => line.split('_').at(-1)), ['10.ts', '11.ts']);
});

test('a rate-limited playlist is polled again without variant recovery', { timeout: 15000 }, async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'segment-retry-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const handle = { state: { alias: 'example' }, update(value) { Object.assign(this.state, value); } };
    const disk = new DiskSession('example', handle, async () => root);
    const manager = new PlaylistManager(disk, 'recording');
    let polls = 0;
    let recoveries = 0;
    let lastFailure = null;
    const provider = {
        providerName: 'live-c', refreshMasterDuringDownload: false,
        parseMasterPlaylist: async () => 'https://example.test/live.m3u8',
        recoverVariant: async () => { recoveries++; return null; },
        createDownloadSession: () => ({
            fetchPlaylist: async () => {
                if (polls++ === 0) { lastFailure = { kind: 'http', status: 429 }; return null; }
                lastFailure = null;
                return playlist;
            },
            getLastPlaylistFailure: () => lastFailure,
            fetchSegment: async url => ({ data: Buffer.from(`unprobeable media: ${url}`) }),
        }),
        validateSegment: validateTsSegment,
    };
    const result = await new StreamDownloader(handle, provider, new AccessIncidentTracker())
        .run('https://example.test/master.m3u8', manager, new InitTracker(disk), disk);
    assert.equal(result.exitReason, 'remote-endlist');
    assert.equal(recoveries, 0);
    assert.equal(result.segmentCount, 2);
});

test('network retries preserve the 60-second attempt cutoff without marking the segment ignored', async (t) => {
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const requests = [];
    const f = await fixture(t, async url => {
        requests.push(url);
        now += 30_000;
        return { data: null, retryable: true };
    });
    const result = await f.run();
    assert.equal(result.exitReason, 'stale-timeout');
    assert.equal(result.segmentCount, 0);
    assert.equal(f.disk.materialized, false);
    assert.deepEqual(requests.map(url => path.basename(url)), ['a.ts', 'b.ts']);
    const remaining = await f.manager.identifyNewSegments(playlist, line => line);
    assert.deepEqual(remaining.map(segment => segment.providerSequence), [10, 11]);
});

test('an outstanding segment request does not block the next request', { timeout: 5000 }, async (t) => {
    let releaseFirst;
    const first = new Promise(resolve => { releaseFirst = resolve; });
    const requests = [];
    const f = await fixture(t, async url => {
        requests.push(path.basename(url));
        if (url.endsWith('/a.ts')) return first;
        releaseFirst({ data: Buffer.from('first') });
        return { data: Buffer.from('second') };
    });
    assert.equal((await f.run()).segmentCount, 2);
    assert.deepEqual(requests, ['a.ts', 'b.ts']);
});

test('shutdown stops network retries without advancing to later media', async (t) => {
    let calls = 0;
    const f = await fixture(t, async () => {
        calls++;
        f.downloader.abort();
        return { data: null, retryable: true };
    });
    assert.equal((await f.run()).exitReason, 'aborted');
    assert.equal(calls, 1);
    assert.equal(f.disk.materialized, false);
});

const savedNames = async (root) => (await readFile(path.join(root, 'playlist.m3u8'), 'utf8'))
    .split('\n').filter(line => line.endsWith('.ts'));

test('an empty download is not handled: the next poll fetches it again and keeps playlist order', async (t) => {
    let firstAttempts = 0;
    const f = await fixture(t, async (url) => {
        if (url.endsWith('/a.ts') && ++firstAttempts === 1) return { data: Buffer.alloc(0) };
        return { data: Buffer.from(`media: ${url}`) };
    });
    const result = await f.run();
    assert.equal(result.exitReason, 'remote-endlist');
    assert.equal(result.segmentCount, 2);
    assert.equal(firstAttempts, 2);
    assert.deepEqual(await savedNames(f.root), ['2_recording_10.ts', '3_recording_11.ts']);
    // The empty body was never written; no zero-byte media exists.
    assert.deepEqual((await readdir(f.root)).sort(), ['2_recording_10.ts', '3_recording_11.ts', 'playlist.m3u8']);
});

test('a segment that stays empty is bounded by attempts; later media is still saved', { timeout: 20000 }, async (t) => {
    let emptyAttempts = 0;
    const f = await fixture(t, async (url) => {
        if (url.endsWith('/a.ts')) {
            emptyAttempts++;
            return { data: Buffer.alloc(0) };
        }
        return { data: Buffer.from(`media: ${url}`) };
    });
    const result = await f.run();
    assert.equal(result.exitReason, 'remote-endlist');
    assert.equal(emptyAttempts, REJECTED_SEGMENT_MAX_ATTEMPTS);
    assert.deepEqual(await savedNames(f.root), [`${2 * REJECTED_SEGMENT_MAX_ATTEMPTS - 1}_recording_11.ts`]);
});

test('a written segment the provider cannot read stays on disk and is fetched again', async (t) => {
    let validations = 0;
    const f = await fixture(t, async (url) => ({ data: Buffer.from(`media: ${url}`) }));
    f.provider.validateSegment = async () => ({ valid: ++validations !== 1 });
    const result = await f.run();
    assert.equal(result.exitReason, 'remote-endlist');
    assert.deepEqual(await savedNames(f.root), ['2_recording_10.ts', '3_recording_11.ts']);
    assert.deepEqual((await readdir(f.root)).sort(),
        ['0_recording_10.ts', '2_recording_10.ts', '3_recording_11.ts', 'playlist.m3u8']);
});

test('a terminal segment failure cancels unused requests before the recording retries',async t=>{
    let cancelled=false;
    // Refused access (an expired token) needs a fresh session: it ends the loop.
    const f=await fixture(t,async(url,signal)=>{
        if(url.endsWith('/a.ts'))return{data:null,retryable:false,status:403};
        return await new Promise(resolve=>{
            const timer=setTimeout(()=>resolve({data:null,retryable:true}),1200);
            signal?.addEventListener('abort',()=>{cancelled=true;clearTimeout(timer);resolve({data:null,retryable:true});},{once:true});
        });
    });
    const begin=Date.now();const result=await f.run();
    assert.equal(result.exitReason,'segment-failed');assert.equal(cancelled,true);
    assert.ok(Date.now()-begin<700,'unused network work delayed the next capture attempt');
    assert.equal(f.disk.materialized,false);
    assert.deepEqual((await f.manager.identifyNewSegments(playlist,line=>line)).map(s=>s.providerSequence),[10,11]);
});

test('a media flush failure keeps received bytes but cannot commit a playlist entry',async t=>{
    const {promises:fs}=await import('node:fs');const nativeOpen=fs.open;
    t.mock.method(fs,'open',async(file,...args)=>{
        const handle=await nativeOpen(file,...args);
        if(!String(file).endsWith('.ts'))return handle;
        return{writeFile:(...args)=>handle.writeFile(...args),sync:async()=>{throw Object.assign(Error('flush failed'),{code:'EIO'});},close:()=>handle.close()};
    });
    const f=await fixture(t,async()=>({data:Buffer.from('received media')}));let references=0;
    f.manager.appendSegmentToPlaylist=async()=>{references++;};
    const result=await f.run();assert.equal(result.exitReason,'segment-failed');assert.equal(references,0);
    assert.equal(await readFile(path.join(f.root,'0_recording_10.ts'),'utf8'),'received media');
    assert.equal((await readdir(f.root)).includes('playlist.m3u8'),false);
});

test('back-to-back sub-second disk steps across a batch still poll on the one-second schedule', { timeout: 15000 }, async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'segment-retry-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const handle = { state: { alias: 'example' }, update(value) { Object.assign(this.state, value); } };
    const disk = new DiskSession('example', handle, async () => root);
    const manager = new PlaylistManager(disk, 'recording');
    const tracker = new InitTracker(disk);
    const started = Date.now();
    const window = (first, count, ended = false) => `#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:${first}\n`
        + Array.from({ length: count }, (_, i) => `#EXTINF:1,\ns${first + i}.ts\n`).join('') + (ended ? '#EXT-X-ENDLIST\n' : '');
    // Window starts with 3 segments and slides forward every 1 s; each segment's check takes 600 ms
    // (< 1000 ms individually, > 1.8 s combined). A per-step timer would miss s13.
    const fetchPlaylist = async () => {
        const elapsed = Date.now() - started;
        return elapsed < 900 ? window(10, 3) : elapsed < 1900 ? window(12, 2) : window(14, 2, true);
    };
    const provider = {
        providerName: 'live-a', refreshMasterDuringDownload: false,
        parseMasterPlaylist: async () => 'https://example.test/live.m3u8',
        createDownloadSession: () => ({ fetchPlaylist, fetchSegment: async url => ({ data: Buffer.from(`unprobeable media: ${url}`) }) }),
        validateSegment: async file => {
            await new Promise(resolve => setTimeout(resolve, 600));
            return validateTsSegment(file);
        },
    };
    const result = await new StreamDownloader(handle, provider, new AccessIncidentTracker())
        .run('https://example.test/master.m3u8', manager, tracker, disk);
    assert.equal(result.exitReason, 'remote-endlist');
    assert.equal(manager.missedSegmentCount, 0);
    const saved = await readFile(path.join(root, 'playlist.m3u8'), 'utf8');
    assert.deepEqual(saved.split('\n').filter(line => line.endsWith('.ts')).map(line => line.split('_').at(-1)),
        ['10.ts', '11.ts', '12.ts', '13.ts', '14.ts', '15.ts']);
});

test('a refused segment after a new init map URL leaves no unreferenced init file on disk', async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'segment-retry-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const handle = { state: { alias: 'example' }, update(value) { Object.assign(this.state, value); } };
    const disk = new DiskSession('example', handle, async () => root);
    const manager = new PlaylistManager(disk, 'recording');
    const tracker = new InitTracker(disk);
    let step = 0;
    const playlists = [
        '#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:10\n#EXT-X-MAP:URI="init-v1.mp4"\n#EXTINF:2,\ns10.ts\n',
        '#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:11\n#EXT-X-MAP:URI="init-v2.mp4"\n#EXTINF:2,\ns11.ts\n',
        '#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:12\n#EXT-X-MAP:URI="init-v3.mp4"\n#EXTINF:2,\ns12.ts\n#EXT-X-ENDLIST\n',
    ];
    const provider = {
        providerName: 'live-b', refreshMasterDuringDownload: false,
        parseMasterPlaylist: async () => 'https://example.test/live.m3u8',
        createDownloadSession: () => ({
            fetchPlaylist: async () => playlists[Math.min(step++, playlists.length - 1)],
            fetchSegment: async url => {
                if (url.endsWith('/init-v1.mp4')) return { data: Buffer.from('init-bytes-1') };
                if (url.endsWith('/init-v2.mp4')) return { data: Buffer.from('init-bytes-2') };
                if (url.endsWith('/init-v3.mp4')) return { data: Buffer.from('init-bytes-3') };
                if (url.endsWith('/s11.ts')) return { data: null, retryable: false, status: 403 };
                return { data: Buffer.from(`media:${url}`) };
            },
        }),
        validateSegment: validateTsSegment,
    };
    const downloader1 = new StreamDownloader(handle, provider, new AccessIncidentTracker());
    assert.equal((await downloader1.run('https://example.test/master.m3u8', manager, tracker, disk)).exitReason, 'segment-failed');
    const downloader2 = new StreamDownloader(handle, provider, new AccessIncidentTracker());
    assert.equal((await downloader2.run('https://example.test/master.m3u8', manager, tracker, disk)).exitReason, 'remote-endlist');
    const files = (await readdir(root)).filter(name => name.startsWith('init')).sort();
    const saved = await readFile(path.join(root, 'playlist.m3u8'), 'utf8');
    const referencedInits = [...saved.matchAll(/#EXT-X-MAP:URI="([^"]+)"/g)].map(match => match[1]).sort();
    assert.deepEqual(files, referencedInits);
});

// What a live site's CDN does now and then: a listed segment answers 404 on every request
// while the ones after it are served. The loop used to end on it, and the session's restart
// took long enough for the short live window to move past the segments after it.
test('a listed segment the provider answers 404 for is fetched once more, then left out while later media is saved', { timeout: 15000 }, async (t) => {
    const started = Date.now();
    const window = (first, ended = false) => `#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:${first}\n`
        + [first, first + 1, first + 2].map(sequence => `#EXTINF:1,\ns${sequence}.ts\n`).join('') + (ended ? '#EXT-X-ENDLIST\n' : '');
    // A three-segment window that moves on every second, like the sites' short live windows.
    const playlistAt = () => {
        const moved = Math.floor((Date.now() - started) / 1000);
        return moved >= 3 ? window(13, true) : window(10 + moved);
    };
    const requests = [];
    const fetchSegment = async (url) => {
        requests.push(path.basename(url));
        if (url.endsWith('/s11.ts')) return { data: null, retryable: false, status: 404 };
        return { data: Buffer.from(`unprobeable media: ${url}`) };
    };
    const f = await fixture(t, fetchSegment);
    f.provider.createDownloadSession = () => ({ fetchPlaylist: async () => playlistAt(), fetchSegment });
    const result = await f.run();
    assert.equal(result.exitReason, 'remote-endlist');
    assert.equal(requests.filter(name => name === 's11.ts').length, UNAVAILABLE_SEGMENT_MAX_ATTEMPTS);
    const saved = (await readFile(path.join(f.root, 'playlist.m3u8'), 'utf8')).split('\n');
    const sequences = saved.filter(line => line.endsWith('.ts')).map(line => Number(line.match(/_(\d+)\.ts$/)[1]));
    assert.deepEqual(sequences, [10, 12, 13, 14, 15], 'every served segment saved, the unavailable one left out');
    // The hole is marked for players and counted as missed.
    assert.equal(saved[saved.findIndex(line => line.endsWith('_12.ts')) - 2], '#EXT-X-DISCONTINUITY');
    assert.equal(f.manager.missedSegmentCount, 1);
});

test('a run of unavailable segments, or a newest one that stays unavailable while the window stands still, still ends the loop', { timeout: 15000 }, async (t) => {
    const requests = [];
    const lastOnly = await fixture(t, async (url) => {
        requests.push(path.basename(url));
        return url.endsWith('/b.ts') ? { data: null, retryable: false, status: 404 } : { data: Buffer.from(`media: ${url}`) };
    });
    assert.equal((await lastOnly.run()).exitReason, 'segment-failed');
    assert.equal(requests.filter(name => name === 'b.ts').length, UNAVAILABLE_LAST_SEGMENT_MAX_ATTEMPTS);
    assert.equal(lastOnly.manager.missedSegmentCount, 0, 'a segment the stream never got past is not a gap');
    const runLength = UNAVAILABLE_SEGMENT_MAX_RUN + 2;
    const all = `#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:10\n`
        + Array.from({ length: runLength }, (_, index) => `#EXTINF:1,\nu${index}.ts\n`).join('') + '#EXT-X-ENDLIST\n';
    const gone = await fixture(t, async () => ({ data: null, retryable: false, status: 404 }));
    gone.provider.createDownloadSession = () => ({ fetchPlaylist: async () => all,
        fetchSegment: async () => ({ data: null, retryable: false, status: 404 }) });
    assert.equal((await gone.run()).exitReason, 'segment-failed');
    assert.equal(gone.manager.missedSegmentCount, UNAVAILABLE_SEGMENT_MAX_RUN);
});

// What one site's CDN does a few times a week: the newest listed segment answers 404 for a
// moment, then is served. The loop used to end on it; the session's restart (5 s and more)
// let the two-segment window move past the segments after it, counted as missed.
test('a newest listed segment that answers 404 is fetched again on the next poll without ending the loop', { timeout: 15000 }, async (t) => {
    const logger = (await import('../dist/common/logger.js')).default;
    const incidents = [];
    for (const level of ['warn', 'info']) {
        t.mock.method(logger, level, (message, details) => { if (message.includes('ACCESS_INCIDENT')) incidents.push([message, details?.outcome]); });
    }
    const started = Date.now();
    // Two-second segments in a two-segment window: s11 is listed at once, s12 after 2 s.
    const playlistAt = () => {
        const elapsed = Date.now() - started;
        if (elapsed >= 4000) return '#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:12\n#EXTINF:2,\ns12.ts\n#EXTINF:2,\ns13.ts\n#EXT-X-ENDLIST\n';
        if (elapsed >= 2000) return '#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:11\n#EXTINF:2,\ns11.ts\n#EXTINF:2,\ns12.ts\n';
        return '#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:10\n#EXTINF:2,\ns10.ts\n#EXTINF:2,\ns11.ts\n';
    };
    const requests = [];
    const fetchSegment = async (url) => {
        requests.push(path.basename(url));
        // Listed before the CDN serves it: 404 for its first second.
        if (url.endsWith('/s11.ts') && Date.now() - started < 1000) return { data: null, retryable: false, status: 404 };
        return { data: Buffer.from(`unprobeable media: ${url}`) };
    };
    const f = await fixture(t, fetchSegment);
    f.provider.createDownloadSession = () => ({ fetchPlaylist: async () => playlistAt(), fetchSegment });
    const result = await f.run();
    assert.equal(result.exitReason, 'remote-endlist', 'the 404 did not end the attempt');
    assert.ok(requests.filter(name => name === 's11.ts').length >= 2);
    const saved = (await readFile(path.join(f.root, 'playlist.m3u8'), 'utf8')).split('\n');
    const sequences = saved.filter(line => line.endsWith('.ts')).map(line => Number(line.match(/_(\d+)\.ts$/)[1]));
    assert.deepEqual(sequences, [10, 11, 12, 13]);
    assert.equal(f.manager.missedSegmentCount, 0);
    // One incident for the segment, closed when it was saved, not one per refetch.
    assert.deepEqual(incidents, [['[LIVE-A] ACCESS_INCIDENT_OPEN', undefined], ['[LIVE-A] ACCESS_INCIDENT_CLOSE', 'segment-recovered']]);
});

test('a newest segment never served is left out once a later one is listed, without ending the loop', { timeout: 15000 }, async (t) => {
    const started = Date.now();
    const playlistAt = () => Date.now() - started >= 1500
        ? '#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:11\n#EXTINF:2,\ns11.ts\n#EXTINF:2,\ns12.ts\n#EXT-X-ENDLIST\n'
        : '#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:10\n#EXTINF:2,\ns10.ts\n#EXTINF:2,\ns11.ts\n';
    const fetchSegment = async (url) => url.endsWith('/s11.ts')
        ? { data: null, retryable: false, status: 404 } : { data: Buffer.from(`unprobeable media: ${url}`) };
    const f = await fixture(t, fetchSegment);
    f.provider.createDownloadSession = () => ({ fetchPlaylist: async () => playlistAt(), fetchSegment });
    assert.equal((await f.run()).exitReason, 'remote-endlist');
    const saved = (await readFile(path.join(f.root, 'playlist.m3u8'), 'utf8')).split('\n');
    const sequences = saved.filter(line => line.endsWith('.ts')).map(line => Number(line.match(/_(\d+)\.ts$/)[1]));
    assert.deepEqual(sequences, [10, 12]);
    assert.equal(saved[saved.findIndex(line => line.endsWith('_12.ts')) - 2], '#EXT-X-DISCONTINUITY');
    assert.equal(f.manager.missedSegmentCount, 1);
});

// The site's live playlist answering 404 for seconds while the stream goes on: the window
// moves past segments meanwhile. The gap line says the polls failed, not that none was made.
test('a gap after polls that got no playlist names those failures', { timeout: 15000 }, async (t) => {
    const logger = (await import('../dist/common/logger.js')).default;
    const lines = [];
    t.mock.method(logger, 'log', (level, message) => lines.push([level, message]));
    const window = (first, ended = false) => `#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:${first}\n`
        + [first, first + 1].map(sequence => `#EXTINF:1,\ns${sequence}.ts\n`).join('') + (ended ? '#EXT-X-ENDLIST\n' : '');
    let polls = 0;
    const f = await fixture(t, async (url) => ({ data: Buffer.from(`unprobeable media: ${url}`) }));
    f.provider.playlistRetryMs = 10;
    f.provider.recoverVariant = async () => null;
    f.provider.createDownloadSession = () => ({
        fetchPlaylist: async () => { polls++; return polls === 1 ? window(10) : polls <= 4 ? null : window(15, true); },
        getLastPlaylistFailure: () => ({ kind: 'http', status: 404 }),
        fetchSegment: async (url) => ({ data: Buffer.from(`unprobeable media: ${url}`) }),
    });
    assert.equal((await f.run()).exitReason, 'remote-endlist');
    const gap = lines.find(([, message]) => message.includes('SEQUENCE-GAP'));
    assert.ok(gap, 'the gap is logged');
    assert.match(gap[1], /missing=12-14 \(3 segments\)/);
    assert.match(gap[1], /failedPlaylistPolls=http-404x3/);
});
