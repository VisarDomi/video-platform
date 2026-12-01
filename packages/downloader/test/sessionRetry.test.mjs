// A capture whose attempt got no answer (at a restart, the master playlist refused with
// the token the auth daemon was just replacing) starts its next attempt after the site's
// playlist retry, not the core's five seconds: a live window may hold only six seconds.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const sandbox = await mkdtemp(path.join(os.tmpdir(), 'session-retry-'));
process.env.VIDEO_DOWNLOADS_ROOT = path.join(sandbox, 'downloads');
test.after(() => rm(sandbox, { recursive: true, force: true }));

const { StreamSession } = await import('../dist/services/download/streamSession.js');
const { SESSION_RETRY_SLEEP_MS } = await import('../dist/common/timing.js');

async function gapBetweenAttempts(provider) {
    const handle = { state: { alias: 'retry', streamerId: '1', recordingId: 'rec' }, update(value) { Object.assign(this.state, value); }, remove() {} };
    const starts = [];
    let session;
    Object.assign(provider, {
        providerName: 'retry-test',
        parseMasterPlaylist: async () => {
            starts.push(Date.now());
            if (starts.length === 2) session.abort();
            return null;
        },
        shouldRetry: async (context) => context.lastMasterUrl,
        recoverVariant: async () => null,
        validateSegment: async () => ({ valid: true }),
        createDownloadSession: () => ({ fetchPlaylist: async () => null, fetchSegment: async () => ({ data: null, retryable: true }) }),
    });
    session = new StreamSession('1', 'retry', handle, provider, 'rec');
    await session.run('https://cdn.test/master.m3u8');
    assert.equal(starts.length, 2);
    return starts[1] - starts[0];
}

test('an attempt that got no answer is retried after the site\'s playlist retry', async () => {
    const gap = await gapBetweenAttempts({ playlistRetryMs: 50 });
    assert.ok(gap < 1_000, `next attempt after ${gap} ms`);
});

test('a site without its own playlist retry keeps the core\'s pause', { timeout: 3 * SESSION_RETRY_SLEEP_MS }, async () => {
    const gap = await gapBetweenAttempts({});
    assert.ok(gap >= SESSION_RETRY_SLEEP_MS - 50, `next attempt after ${gap} ms`);
});
