import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { AuthContext } from '../dist/auth/authContext.js';
import { getConfig } from '../dist/common/config.js';
import logger from '../dist/common/logger.js';

const provider = { serializeTokens: bag => structuredClone(bag), shortTokenFields: [] };
const bag = value => ({ refreshToken: value, sessionToken: value, extras: {} });

async function fixture(t) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'auth-session-save-'));
    const shortDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'auth-short-tokens-'));
    const config = getConfig();
    const originalPath = config.sessionPath;
    const originalShortPath = config.shortSessionPath;
    config.sessionPath = directory;
    config.shortSessionPath = shortDirectory;
    const errors = [];
    t.mock.method(logger, 'error', (...args) => errors.push(args));
    t.after(async () => {
        t.mock.restoreAll();
        syncBuiltinESMExports();
        config.sessionPath = originalPath;
        config.shortSessionPath = originalShortPath;
        await fs.rm(directory, { recursive: true, force: true });
        await fs.rm(shortDirectory, { recursive: true, force: true });
    });
    return { context: new AuthContext('fixture@example.invalid', provider),
        file: path.join(directory, 'fixture@example.invalid.json'),
        shortFile: path.join(shortDirectory, 'fixture@example.invalid.json'), errors };
}

// A site whose stream token is short-lived: the store keeps it in memory only.
const streamSite = { shortTokenFields: ['stream'],
    serializeTokens: bag => ({ refresh: bag.refreshToken, session: bag.sessionToken, stream: bag.extras.stream ?? null }) };
const streamBag = (refresh, stream) => ({ refreshToken: refresh, sessionToken: `access-${refresh}`, extras: { stream } });
const readJson = async file => JSON.parse(await fs.readFile(file, 'utf8'));
const without = ({ lastWriteMs, ...record }) => record;

// Counts the durable writes (writeFileDurably opens its temporary file with 'wx'); hold()
// keeps the next one from finishing until release().
function durableWrites(t) {
    const open = fs.open;
    const state = { count: 0, held: null, release: () => {} };
    state.hold = () => { state.held = new Promise(resolve => { state.release = resolve; }); };
    t.mock.method(fs, 'open', async (target, flags, ...rest) => {
        const handle = await open(target, flags, ...rest);
        if (flags !== 'wx') return handle;
        state.count++;
        const held = state.held;
        state.held = null;
        if (held) {
            const origSync = handle.sync.bind(handle);
            handle.sync = async () => { await held; return origSync(); };
        }
        return handle;
    });
    syncBuiltinESMExports();
    return state;
}

test('short-lived tokens are kept in memory and never reach the session file', async t => {
    const { file, shortFile, errors } = await fixture(t);
    const context = new AuthContext('fixture@example.invalid', streamSite);
    context.updateFromLogin(streamBag('rt-1', 'stream-1'));
    await context.saveTokenToFile();
    assert.deepEqual(without(await readJson(file)), { refresh: 'rt-1', session: 'access-rt-1' });
    assert.deepEqual(without(await readJson(shortFile)), { stream: 'stream-1' });
    assert.deepEqual(errors, []);
});

test('a stream-token save writes the disk only when the session changed', async t => {
    const { file, shortFile, errors } = await fixture(t);
    const writes = durableWrites(t);
    const context = new AuthContext('fixture@example.invalid', streamSite);
    context.updateFromLogin(streamBag('rt-1', 'stream-1'));
    await context.saveTokenToFile();
    assert.equal(writes.count, 1);

    for (const stream of ['stream-2', 'stream-3']) {
        context.updateFromTokenData({ extras: { stream } });
        await context.saveShortTokens();
    }
    assert.equal(writes.count, 1, 'unchanged session: no durable write');
    assert.deepEqual(without(await readJson(shortFile)), { stream: 'stream-3' });

    // A stream-token answer that brought a session renewal saves it durably.
    context.updateFromRefresh({ newSessionToken: 'access-rt-2', newRefreshToken: 'rt-2' });
    await context.saveShortTokens();
    assert.equal(writes.count, 2);
    assert.deepEqual(without(await readJson(file)), { refresh: 'rt-2', session: 'access-rt-2' });
    assert.deepEqual(errors, []);
});

test('a stream-token save never waits on a session save still being flushed', async t => {
    const { file, shortFile, errors } = await fixture(t);
    const writes = durableWrites(t);
    const context = new AuthContext('fixture@example.invalid', streamSite);
    context.updateFromLogin(streamBag('rt-1', 'stream-1'));
    writes.hold();
    const sessionSave = context.saveTokenToFile();
    let sessionSaved = false;
    sessionSave.then(() => { sessionSaved = true; });

    context.updateFromTokenData({ extras: { stream: 'stream-2' } });
    await context.saveShortTokens();
    assert.equal(sessionSaved, false, 'the session flush is still held');
    assert.deepEqual(without(await readJson(shortFile)), { stream: 'stream-2' });

    // A save that needs the session on disk does wait for it.
    let durableSaved = false;
    const durable = context.saveTokenToFile().then(() => { durableSaved = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(durableSaved, false);
    writes.release();
    await Promise.all([sessionSave, durable]);
    assert.equal(writes.count, 1);
    assert.deepEqual(without(await readJson(file)), { refresh: 'rt-1', session: 'access-rt-1' });
    assert.deepEqual(errors, []);
});

test('a failed session save is written again by the next save, even when unchanged', async t => {
    const { file, errors } = await fixture(t);
    const open = fs.open;
    let attempts = 0;
    t.mock.method(fs, 'open', async (target, flags, ...rest) => {
        if (flags === 'wx' && ++attempts === 1) throw new Error('fixture write failure');
        return open(target, flags, ...rest);
    });
    syncBuiltinESMExports();
    const context = new AuthContext('fixture@example.invalid', streamSite);
    context.updateFromLogin(streamBag('rt-1', 'stream-1'));
    await assert.rejects(context.saveTokenToFile(), /fixture write failure/);
    context.updateFromTokenData({ extras: { stream: 'stream-2' } });
    await context.saveShortTokens();
    assert.equal(attempts, 2);
    assert.deepEqual(without(await readJson(file)), { refresh: 'rt-1', session: 'access-rt-1' });
    assert.equal(errors.length, 1);
});

test('overlapping stream and session saves commit the rotated token last', async t => {
    const { context, file, errors } = await fixture(t);
    const open = fs.open;
    let writes = 0;
    let releaseFirst;
    let firstWritten;
    const held = new Promise(resolve => { releaseFirst = resolve; });
    const started = new Promise(resolve => { firstWritten = resolve; });
    t.mock.method(fs, 'open', async (target, flags, ...rest) => {
        const handle = await open(target, flags, ...rest);
        if (flags !== 'wx') return handle;
        const origWriteFile = handle.writeFile.bind(handle);
        handle.writeFile = async (...args) => {
            writes++;
            await origWriteFile(...args);
            if (writes === 1) {
                firstWritten();
                await held;
            }
        };
        return handle;
    });
    syncBuiltinESMExports();

    context.updateFromLogin(bag('old-token'));
    const first = context.saveTokenToFile();
    await started;
    context.updateFromLogin(bag('rotated-token'));
    const second = context.saveTokenToFile();
    const writesBeforeFirstCommit = writes;
    releaseFirst();
    await Promise.all([first, second]);

    assert.equal(writesBeforeFirstCommit, 1, 'the next save must wait for the first rename');
    assert.deepEqual(errors, []);
    assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).refreshToken, 'rotated-token');
    assert.deepEqual(await fs.readdir(path.dirname(file)), [path.basename(file)]);
});

test('a failed save does not prevent a later token from being saved', async t => {
    const { context, file, errors } = await fixture(t);
    const open = fs.open;
    let writes = 0;
    t.mock.method(fs, 'open', async (target, flags, ...rest) => {
        if (flags === 'wx' && ++writes === 1) throw new Error('fixture write failure');
        return open(target, flags, ...rest);
    });
    syncBuiltinESMExports();
    context.updateFromLogin(bag('old-token'));
    const first = context.saveTokenToFile();
    context.updateFromLogin(bag('rotated-token'));
    const second = context.saveTokenToFile();
    await assert.rejects(first, /fixture write failure/);
    await second;

    assert.equal(errors.length, 1);
    assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).refreshToken, 'rotated-token');
});

test('loading a session: a missing file is no session, a torn or unreadable one is reported', async t => {
    const { file, errors } = await fixture(t);
    // The site's auth reads its own fields (here data.accessRT).
    const reader = { deserializeTokens: data => data.accessRT ? bag(data.accessRT) : null };
    const context = new AuthContext('fixture@example.invalid', reader);
    assert.equal(await context.loadTokenFromFile(), false);
    assert.equal(errors.length, 0, 'a missing file is not an error');

    await fs.writeFile(file, JSON.stringify({ accessRT: 'saved' }));
    assert.equal(await context.loadTokenFromFile(), true);
    assert.equal(context.getRefreshToken(), 'saved');

    for (const content of ['{ torn', 'null']) {
        errors.length = 0;
        await fs.writeFile(file, content);
        assert.equal(await new AuthContext('fixture@example.invalid', reader).loadTokenFromFile(), false, content);
        assert.equal(errors.length, 1, content);
        assert.equal(errors[0][0], `Failed to read session file for fixture@example.invalid at ${file}`);
    }

    // A record without the site's fields is no session, silently.
    errors.length = 0;
    await fs.writeFile(file, '{}');
    assert.equal(await new AuthContext('fixture@example.invalid', reader).loadTokenFromFile(), false);
    assert.equal(errors.length, 0);
});
