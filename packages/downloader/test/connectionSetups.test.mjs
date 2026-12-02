// A late poll's gap line names the slowest connection setups since the previous poll: a
// stalled DNS lookup (the resolver failing over) holds a live capture's request up.
import assert from 'node:assert/strict';
import net from 'node:net';
import test from 'node:test';
import { connectionSetupsSince, watchConnectionSetups } from '../dist/common/connectionSetups.js';

watchConnectionSetups();

function delayedLookup(ms, error) {
    return (hostname, options, callback) => setTimeout(() => {
        if (error) return callback(Object.assign(new Error(error), { code: error }));
        if (options?.all) return callback(null, [{ address: '127.0.0.1', family: 4 }]);
        callback(null, '127.0.0.1', 4);
    }, ms);
}

async function listening(t) {
    const server = net.createServer((socket) => socket.end());
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    return server.address().port;
}

function connect(port, host, lookup) {
    return new Promise((resolve) => {
        const socket = net.connect({ host, port, lookup });
        socket.once('connect', () => { socket.destroy(); resolve('connected'); });
        socket.once('error', (error) => resolve(error.code));
    });
}

test('the slowest lookup since a poll is named with its host', async (t) => {
    const port = await listening(t);
    const since = Date.now();
    assert.equal(await connect(port, 'quick.test', delayedLookup(0)), 'connected');
    assert.equal(await connect(port, 'stalled.test', delayedLookup(400)), 'connected');
    const fields = connectionSetupsSince(since);
    assert.match(fields, / newConnections=2 /);
    const lookup = Number(/slowestLookup=(\d+)ms@stalled\.test/.exec(fields)?.[1]);
    assert.ok(lookup >= 390 && lookup < 2000, fields);
    assert.match(fields, /slowestConnect=\d+ms@/);
    assert.doesNotMatch(fields, /connectionErrors/);
});

test('failed lookups are counted by code; setups before the poll are left out', async (t) => {
    const port = await listening(t);
    await connect(port, 'earlier.test', delayedLookup(300));
    const since = Date.now();
    assert.equal(await connect(port, 'missing.test', delayedLookup(10, 'ENOTFOUND')), 'ENOTFOUND');
    const fields = connectionSetupsSince(since);
    assert.match(fields, /connectionErrors=ENOTFOUNDx1/);
    assert.doesNotMatch(fields, /earlier\.test/);
});

// The HTTP client closes idle keep-alive connections by destroying them with an
// informational error (UND_ERR_INFO): that is how a connection ends, not a failed setup.
test('a connected socket that is later destroyed with an error is not a failed setup', async (t) => {
    const port = await listening(t);
    const since = Date.now();
    const code = await new Promise((resolve) => {
        const socket = net.connect({ host: 'idle.test', port, lookup: delayedLookup(0) });
        socket.once('connect', () => socket.destroy(Object.assign(new Error('socket idle timeout'), { code: 'UND_ERR_INFO' })));
        socket.once('error', (error) => resolve(error.code));
    });
    assert.equal(code, 'UND_ERR_INFO');
    const fields = connectionSetupsSince(since);
    assert.match(fields, / newConnections=1 /);
    assert.doesNotMatch(fields, /connectionErrors/);
});

test('a lookup still waiting counts with its time so far', async (t) => {
    const port = await listening(t);
    const since = Date.now();
    const pending = connect(port, 'waiting.test', delayedLookup(600));
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.match(connectionSetupsSince(since), /slowestLookup=\d+ms\+@\?/);
    await pending;
});

test('no new connection since the poll adds nothing', () => {
    assert.equal(connectionSetupsSince(Date.now() + 60_000), '');
});
