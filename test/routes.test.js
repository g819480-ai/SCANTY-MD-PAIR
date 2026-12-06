'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const express = require('express');

const root = path.resolve(__dirname, '..');
const pairPath = path.join(root, 'pair.js');
const qrPath = path.join(root, 'qr.js');

class TestAuthSessionError extends Error {
    constructor(message, httpStatus = 503, disconnect = null) {
        super(message);
        this.httpStatus = httpStatus;
        this.disconnect = disconnect;
    }
}

function loadRouter(file, sessionApi) {
    const modulePath = path.resolve(root, file);
    const originalLoad = Module._load;
    Module._load = function (request, parent, isMain) {
        if (request === './session-flow' && [pairPath, qrPath].includes(parent?.filename)) {
            return sessionApi;
        }
        return originalLoad.call(this, request, parent, isMain);
    };
    delete require.cache[modulePath];
    try {
        return require(modulePath);
    } finally {
        Module._load = originalLoad;
    }
}

async function withServer(routerPath, mount, sessionApi, run) {
    const app = express();
    app.use(mount, loadRouter(routerPath, sessionApi));
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    const url = `http://127.0.0.1:${server.address().port}`;
    try {
        await run(url);
    } finally {
        await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
}

test('pair endpoint normalizes an international phone number and returns the pairing code', async () => {
    let requestedNumber = null;
    const session = {
        requestPairingCode: async number => { requestedNumber = number; return 'ABCD-1234'; },
        release: async () => {}
    };
    const api = {
        AuthSessionError: TestAuthSessionError,
        createSession: async mode => {
            assert.equal(mode, 'pair');
            return session;
        },
        getSessionStatus: () => ({ mode: 'pair', state: 'waiting-for-pairing' })
    };

    await withServer('pair.js', '/code', api, async url => {
        const response = await fetch(`${url}/code?number=${encodeURIComponent('+44 (20) 1234-5678')}`);
        const data = await response.json();
        assert.equal(response.status, 200);
        assert.equal(data.code, 'ABCD-1234');
        assert.equal(requestedNumber, '442012345678');
        assert.equal(response.headers.get('cache-control'), 'no-store');
    });
});

test('pair endpoint rejects malformed international phone numbers before creating a socket', async () => {
    let created = false;
    const api = {
        AuthSessionError: TestAuthSessionError,
        createSession: async () => { created = true; throw new Error('should not be called'); },
        getSessionStatus: () => ({ mode: 'pair', state: 'idle' })
    };

    await withServer('pair.js', '/code', api, async url => {
        const response = await fetch(`${url}/code?number=${encodeURIComponent('Call me at +44 20')}`);
        const data = await response.json();
        assert.equal(response.status, 400);
        assert.match(data.error, /international phone number/);
        assert.equal(created, false);
    });
});

test('QR endpoint returns a PNG produced from the current Baileys QR event and requests a newer version on refresh', async () => {
    const seenVersions = [];
    const session = {
        latestQR: { version: 2 },
        release: async () => {},
        waitForQR: async after => {
            seenVersions.push(after);
            return after === null
                ? { value: 'baileys-qr-payload-v1', version: 1 }
                : { value: 'baileys-qr-payload-v2', version: 2 };
        }
    };
    const api = {
        AuthSessionError: TestAuthSessionError,
        createSession: async mode => {
            assert.equal(mode, 'qr');
            return session;
        },
        getSessionStatus: () => ({ mode: 'qr', state: 'waiting-for-qr' })
    };

    await withServer('qr.js', '/server', api, async url => {
        const first = await fetch(`${url}/server`);
        const firstImage = Buffer.from(await first.arrayBuffer());
        assert.equal(first.status, 200);
        assert.match(first.headers.get('content-type'), /image\/png/);
        assert.equal(first.headers.get('x-qr-version'), '1');
        assert.deepEqual(firstImage.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
        assert.ok(firstImage.length > 100);

        const second = await fetch(`${url}/server?after=1&t=2`);
        assert.equal(second.status, 200);
        assert.equal(second.headers.get('x-qr-version'), '2');
        assert.deepEqual(seenVersions, [null, 1]);
    });
});

test('QR endpoint returns a meaningful error body and preserves Baileys disconnect status', async () => {
    let released = false;
    const session = {
        latestQR: null,
        waitForQR: async () => {
            throw new TestAuthSessionError(
                'WhatsApp connection closed before a QR code was ready. (connectionClosed, status 428)',
                503,
                { reason: 'connectionClosed', statusCode: 428 }
            );
        },
        release: async () => { released = true; }
    };
    const api = {
        AuthSessionError: TestAuthSessionError,
        createSession: async () => session,
        getSessionStatus: () => ({ mode: 'qr', state: 'failed' })
    };

    await withServer('qr.js', '/server', api, async url => {
        const response = await fetch(`${url}/server`);
        const message = await response.text();
        assert.equal(response.status, 503);
        assert.match(message, /connectionClosed, status 428/);
        assert.equal(released, true);
    });
});
