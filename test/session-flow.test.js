'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const Module = require('node:module');
const path = require('node:path');

const sessionFlowPath = path.resolve(__dirname, '../session-flow.js');

function loadSessionFlow(options = {}) {
    const socketEvents = new EventEmitter();
    const counts = { sockets: 0, pairingRequests: [], promoted: 0, discarded: 0, closed: 0, endCalls: 0 };
    const auth = {
        state: { creds: { registered: false }, keys: {} },
        saveCreds: async () => {},
        promote: async () => { counts.promoted += 1; },
        discard: async () => { counts.discarded += 1; },
        close: async () => { counts.closed += 1; }
    };
    const socket = {
        ev: socketEvents,
        authState: { creds: { registered: false } },
        ready: false,
        end() { counts.endCalls += 1; },
        async requestPairingCode(number) {
            assert.equal(socket.ready, true, 'pairing must wait for the QR/readiness event');
            counts.pairingRequests.push(number);
            if (options.pairingError) throw options.pairingError;
            return 'ABCD-1234';
        },
        async sendMessage() {}
    };
    const fakeBaileys = {
        default: () => {
            counts.sockets += 1;
            return socket;
        },
        Browsers: { macOS: () => ['Mac OS', 'Desktop', '1.0'] },
        makeCacheableSignalKeyStore: keys => keys
    };

    const originalLoad = Module._load;
    Module._load = function (request, parent, isMain) {
        if (parent?.filename === sessionFlowPath) {
            if (request === 'pino') return () => ({ level: 'silent' });
            if (request === '@whiskeysockets/baileys') return fakeBaileys;
            if (request === './mongo-auth') return { useMongoAuthState: async () => auth };
        }
        return originalLoad.call(this, request, parent, isMain);
    };

    delete require.cache[sessionFlowPath];
    try {
        const flow = require(sessionFlowPath);
        return { flow, socket, auth, counts };
    } finally {
        Module._load = originalLoad;
    }
}

test('pairing request waits for the real QR/readiness event instead of a timer', async () => {
    const { flow, socket, counts } = loadSessionFlow();
    const session = await flow.createSession('pair');
    const pendingCode = session.requestPairingCode('447911123456');

    await new Promise(resolve => setTimeout(resolve, 15));
    assert.deepEqual(counts.pairingRequests, []);

    socket.ready = true;
    socket.ev.emit('connection.update', { qr: 'real-baileys-qr-payload' });
    assert.equal(await pendingCode, 'ABCD-1234');
    assert.deepEqual(counts.pairingRequests, ['447911123456']);

    await session.release();
    assert.equal(counts.discarded, 1);
    assert.equal(counts.closed, 1);
});

test('repeated requests reuse one socket and QR/pair methods cannot overlap', async () => {
    const { flow, socket, counts } = loadSessionFlow();
    const first = await flow.createSession('qr');
    const second = await flow.createSession('qr');

    assert.strictEqual(first, second);
    assert.equal(counts.sockets, 1);
    await assert.rejects(
        flow.createSession('pair'),
        error => error.httpStatus === 409
    );

    await first.release();
    assert.equal(counts.discarded, 1);
    assert.equal(counts.closed, 1);
});

test('close before QR reports the Baileys reason and status, then cleans staging state', async () => {
    const { flow, socket, counts } = loadSessionFlow();
    const session = await flow.createSession('pair');
    const pendingQR = session.waitForQR();

    socket.ev.emit('connection.update', {
        connection: 'close',
        lastDisconnect: { error: { output: { statusCode: 428 } } }
    });

    await assert.rejects(pendingQR, /connectionClosed, status 428/);
    for (let attempt = 0; attempt < 10 && counts.closed === 0; attempt += 1) {
        await new Promise(resolve => setTimeout(resolve, 5));
    }

    assert.equal(counts.discarded, 1);
    assert.equal(counts.closed, 1);
    assert.equal(flow.getSessionStatus('pair').state, 'failed');
});

test('successful connection promotes once and closes the temporary Mongo client once', async () => {
    const { flow, socket, counts } = loadSessionFlow();
    const session = await flow.createSession('qr');

    socket.ev.emit('connection.update', { connection: 'open' });
    for (let attempt = 0; attempt < 10 && counts.closed === 0; attempt += 1) {
        await new Promise(resolve => setTimeout(resolve, 5));
    }

    assert.equal(counts.promoted, 1);
    assert.equal(counts.discarded, 0);
    assert.equal(counts.closed, 1);
    assert.equal(counts.endCalls, 1);
    assert.equal(flow.getSessionStatus('qr').state, 'authenticated');
    assert.equal(session.terminal, true);
});

test('release remains idempotent when socket.end synchronously emits a close update', async () => {
    const { flow, socket, counts } = loadSessionFlow();
    const session = await flow.createSession('qr');
    socket.end = () => {
        counts.endCalls += 1;
        socket.ev.emit('connection.update', {
            connection: 'close',
            lastDisconnect: { error: { output: { statusCode: 428 } } }
        });
    };

    await session.release();
    assert.equal(counts.discarded, 1);
    assert.equal(counts.closed, 1);
    assert.equal(counts.endCalls, 1);
});

test('pairing API preserves a Baileys disconnect status without exposing the raw error', async () => {
    const { flow, socket, counts } = loadSessionFlow({
        pairingError: Object.assign(new Error('Connection Closed'), { output: { statusCode: 428 } })
    });
    const session = await flow.createSession('pair');
    const pendingCode = session.requestPairingCode('447911123456');

    socket.ready = true;
    socket.ev.emit('connection.update', { qr: 'qr-ready' });
    await assert.rejects(pendingCode, error => {
        assert.equal(error.httpStatus, 503);
        assert.match(error.message, /connectionClosed, status 428/);
        assert.equal(error.message.includes('raw error'), false);
        return true;
    });

    await session.release();
    assert.equal(counts.pairingRequests.length, 1);
});
