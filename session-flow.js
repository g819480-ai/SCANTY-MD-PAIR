'use strict';

const { EventEmitter } = require('events');
const pino = require('pino');
const {
    default: makeWASocket,
    Browsers,
    makeCacheableSignalKeyStore
} = require('@whiskeysockets/baileys');

const { useMongoAuthState } = require('./mongo-auth');

const SESSION_TIMEOUT_MS = 5 * 60 * 1000;
const QR_WAIT_TIMEOUT_MS = 65 * 1000;
const DISCONNECT_REASONS = {
    401: 'loggedOut',
    403: 'forbidden',
    408: 'connectionLostOrTimedOut',
    411: 'multideviceMismatch',
    428: 'connectionClosed',
    440: 'connectionReplaced',
    500: 'badSession',
    503: 'unavailableService',
    515: 'restartRequired'
};

let activeSession = null;
let creatingSession = null;
let lastOutcome = null;
let nextQRVersion = 0;

class AuthSessionError extends Error {
    constructor(message, httpStatus = 503, disconnect = null) {
        super(message);
        this.name = 'AuthSessionError';
        this.httpStatus = httpStatus;
        this.disconnect = disconnect;
    }
}

function disconnectInfo(error) {
    const statusCode = Number(
        error?.output?.statusCode ?? error?.statusCode ?? error?.data?.statusCode
    ) || null;

    return {
        statusCode,
        reason: statusCode ? (DISCONNECT_REASONS[statusCode] || 'unknown') : 'unknown'
    };
}

function errorWithDisconnect(message, details, status = 503) {
    const suffix = details?.statusCode
        ? ` (${details.reason}, status ${details.statusCode})`
        : '';
    return new AuthSessionError(`${message}${suffix}`, status, details || null);
}

function publishOutcome(session, state, disconnect = null, message = null) {
    lastOutcome = {
        mode: session.mode,
        state,
        disconnect,
        message,
        updatedAt: Date.now()
    };
}

function clearActive(session) {
    if (activeSession === session) activeSession = null;
}

function makeSnapshot(session) {
    return {
        mode: session.mode,
        state: session.state,
        error: session.error || null,
        disconnect: session.disconnect || null,
        updatedAt: Date.now()
    };
}

async function createSession(mode) {
    if (mode !== 'qr' && mode !== 'pair') {
        throw new AuthSessionError('Unknown authentication method.', 400);
    }

    if (activeSession && !activeSession.terminal) {
        if (activeSession.mode === mode) return activeSession;
        throw new AuthSessionError(
            'Another authentication method is already running. Wait for it to finish or expire.',
            409
        );
    }

    if (creatingSession) {
        if (creatingSession.mode !== mode) {
            throw new AuthSessionError(
                'Another authentication method is starting. Try again shortly.',
                409
            );
        }
        return creatingSession.promise;
    }

    const pending = { mode, promise: buildSession(mode) };
    creatingSession = pending;

    try {
        const session = await pending.promise;
        if (!session.terminal) activeSession = session;
        return session;
    } finally {
        if (creatingSession === pending) creatingSession = null;
    }
}

async function buildSession(mode) {
    let auth;
    let socket;

    try {
        auth = await useMongoAuthState();
        const logger = pino({ level: 'silent' });

        socket = makeWASocket({
            auth: {
                creds: auth.state.creds,
                keys: makeCacheableSignalKeyStore(auth.state.keys, logger)
            },
            logger,
            printQRInTerminal: false,
            browser: Browsers.macOS('Desktop'),
            syncFullHistory: false
        });

        const events = new EventEmitter();
        const session = {
            mode,
            socket,
            auth,
            events,
            state: 'connecting',
            error: null,
            disconnect: null,
            latestQR: null,
            qrVersion: 0,
            phoneNumber: null,
            pairingCode: null,
            pairingRequest: null,
            timer: null,
            terminal: false,
            finalizing: null,
            notify() {
                events.emit('state', makeSnapshot(session));
            },
            snapshot() {
                return makeSnapshot(session);
            },
            async waitForQR(afterVersion = null, timeoutMs = QR_WAIT_TIMEOUT_MS) {
                const hasNewQR = () => session.latestQR && (
                    afterVersion === null || session.latestQR.version > afterVersion
                );

                if (session.terminal || ['failed', 'expired', 'cancelled', 'saving', 'authenticated'].includes(session.state)) {
                    throw errorWithDisconnect(
                        session.error || (session.state === 'authenticated'
                            ? 'WhatsApp authentication has already completed.'
                            : 'WhatsApp connection ended before a QR code was ready.'),
                        session.disconnect,
                        503
                    );
                }
                if (hasNewQR()) return session.latestQR;

                return new Promise((resolve, reject) => {
                    const finish = (fn, value) => {
                        clearTimeout(timer);
                        events.off('qr', onQR);
                        events.off('state', onState);
                        fn(value);
                    };
                    const onQR = qr => {
                        if (afterVersion === null || qr.version > afterVersion) {
                            finish(resolve, qr);
                        }
                    };
                    const onState = snapshot => {
                        if (['failed', 'expired', 'cancelled', 'saving', 'authenticated'].includes(snapshot.state)) {
                            finish(reject, errorWithDisconnect(
                                snapshot.error || (snapshot.state === 'authenticated'
                                    ? 'WhatsApp authentication has already completed.'
                                    : 'WhatsApp connection ended before a QR code was ready.'),
                                snapshot.disconnect,
                                503
                            ));
                        }
                    };
                    const timer = setTimeout(() => {
                        finish(reject, new AuthSessionError(
                            'Timed out waiting for a WhatsApp QR event. Check the server connection and try again.',
                            504
                        ));
                    }, timeoutMs);

                    events.on('qr', onQR);
                    events.on('state', onState);
                });
            },
            async requestPairingCode(number) {
                if (mode !== 'pair') {
                    throw new AuthSessionError('This session is not a phone-number pairing session.', 409);
                }
                if (session.phoneNumber && session.phoneNumber !== number) {
                    throw new AuthSessionError(
                        'A pairing request is already active for this session. Wait for it to finish before retrying.',
                        409
                    );
                }
                if (session.pairingRequest) return session.pairingRequest;

                session.phoneNumber = number;
                session.pairingRequest = (async () => {
                    await session.waitForQR();

                    if (session.terminal) {
                        throw errorWithDisconnect(
                            'WhatsApp connection closed before the pairing code was requested.',
                            session.disconnect,
                            503
                        );
                    }
                    if (session.socket.authState?.creds?.registered) {
                        throw new AuthSessionError(
                            'This WhatsApp session is already registered. Existing credentials were preserved.',
                            409
                        );
                    }

                    session.state = 'requesting-code';
                    session.notify();

                    try {
                        const code = await socket.requestPairingCode(number);
                        if (!code) throw new Error('empty pairing code');
                        session.pairingCode = code;
                        session.state = 'waiting-for-pairing';
                        session.notify();
                        return code;
                    } catch (error) {
                        const details = disconnectInfo(error);
                        console.error('[PAIR CODE REQUEST FAILED]', JSON.stringify(details));
                        throw errorWithDisconnect(
                            details.statusCode === 428
                                ? 'WhatsApp connection closed before a pairing code could be created.'
                                : 'WhatsApp could not create a pairing code.',
                            details,
                            503
                        );
                    }
                })();

                return session.pairingRequest;
            },
            async release(reason = 'Authentication session cancelled.') {
                return finalizeFailure(session, 'cancelled', reason, null);
            }
        };

        auth.onLockLost?.(() => {
            void finalizeFailure(
                session,
                'failed',
                'The authentication session lease was lost. Start a new request.',
                null
            );
        });

        socket.ev.on('creds.update', auth.saveCreds);
        socket.ev.on('connection.update', update => {
            if (update.qr) {
                session.latestQR = {
                    value: update.qr,
                    version: ++nextQRVersion,
                    generatedAt: Date.now()
                };
                session.qrVersion = session.latestQR.version;
                if (session.state === 'connecting') session.state = 'waiting-for-qr';
                events.emit('qr', session.latestQR);
                session.notify();
            }

            if (update.connection === 'open') {
                session.state = 'saving';
                session.notify();
                void finalizeSuccess(session);
            }

            if (update.connection === 'close') {
                if (session.finalizing) return;
                const details = disconnectInfo(update.lastDisconnect?.error);
                session.disconnect = details;
                session.error = 'WhatsApp connection closed before authentication completed.';
                console.error('[WHATSAPP CONNECTION CLOSED]', JSON.stringify({ mode, ...details }));
                void finalizeFailure(session, 'failed', session.error, details);
            }
        });

        session.timer = setTimeout(() => {
            void finalizeFailure(
                session,
                'expired',
                'Authentication timed out. Start a new QR or pairing-code request.',
                null
            );
        }, SESSION_TIMEOUT_MS);
        session.timer.unref?.();

        return session;
    } catch (error) {
        try {
            socket?.end(undefined);
        } catch (_) {}

        try {
            await auth?.discard();
        } catch (cleanupError) {
            console.error('[AUTH STAGING CLEANUP FAILED]', cleanupError?.name || 'Error', cleanupError?.code || '');
        }

        try {
            await auth?.close();
        } catch (cleanupError) {
            console.error('[AUTH DATABASE CLOSE FAILED]', cleanupError?.name || 'Error', cleanupError?.code || '');
        }

        if (error?.code === 'AUTH_SESSION_BUSY') {
            throw new AuthSessionError(
                'Another authentication session is already active for this stored session. Try again later.',
                409
            );
        }

        const safeMongoMessage = [
            'MONGO_URI is missing.',
            'Could not connect to or initialize MongoDB authentication storage.',
            'Could not reserve the MongoDB authentication session.'
        ].includes(error?.message) ? error.message : null;
        console.error('[AUTH SESSION START FAILED]', safeMongoMessage || error?.name || 'Error', error?.code || '');
        if (safeMongoMessage) throw new AuthSessionError(safeMongoMessage, 503);
        if (error instanceof AuthSessionError) throw error;
        throw new AuthSessionError(
            'Could not start authentication. Check the MongoDB connection and server logs.',
            503
        );
    }
}

async function finalizeSuccess(session) {
    if (session.finalizing) return session.finalizing;

    session.finalizing = (async () => {
        try {
            await session.auth.promote();

            if (session.socket.user?.id) {
                try {
                    await session.socket.sendMessage(session.socket.user.id, {
                        text:
                            '*SCANTY MD BOT connected successfully.*\n\n' +
                            'Your new WhatsApp authentication has been saved to MongoDB.\n\n' +
                            'Restart SCANTY MD BOT to load the new session.'
                    });
                } catch (error) {
                    console.error('[AUTH SUCCESS NOTICE FAILED]', error?.name || 'Error', error?.code || '');
                }
            }

            session.state = 'authenticated';
            session.error = null;
            session.disconnect = null;
            publishOutcome(session, 'authenticated');
        } catch (error) {
            session.state = 'failed';
            session.error = 'WhatsApp linked, but its credentials could not be saved safely.';
            console.error('[AUTH PROMOTION FAILED]', error?.name || 'Error', error?.code || '');
            publishOutcome(session, 'failed', null, session.error);

            try {
                await session.auth.discard();
            } catch (cleanupError) {
                console.error('[AUTH STAGING CLEANUP FAILED]', cleanupError?.name || 'Error', cleanupError?.code || '');
            }
        } finally {
            try {
                session.socket.end(undefined);
            } catch (_) {}
            await closeResources(session);
        }

        return session.snapshot();
    })();

    return session.finalizing;
}

async function finalizeFailure(session, state, message, disconnect) {
    if (session.finalizing) return session.finalizing;

    session.finalizing = Promise.resolve().then(async () => {
        session.state = state;
        session.error = message;
        session.disconnect = disconnect;
        publishOutcome(session, state, disconnect, message);
        session.notify();

        try {
            session.socket.end(undefined);
        } catch (_) {}

        try {
            await session.auth.discard();
        } catch (error) {
            console.error('[AUTH STAGING CLEANUP FAILED]', error?.name || 'Error', error?.code || '');
        } finally {
            await closeResources(session);
        }

        return session.snapshot();
    });

    return session.finalizing;
}

async function closeResources(session) {
    clearTimeout(session.timer);

    try {
        await session.auth.close();
    } catch (error) {
        console.error('[AUTH DATABASE CLOSE FAILED]', error?.name || 'Error', error?.code || '');
    }

    session.terminal = true;
    clearActive(session);
    session.notify();
}

function getSessionStatus(mode) {
    if (activeSession && !activeSession.terminal && activeSession.mode === mode) {
        return activeSession.snapshot();
    }

    if (creatingSession?.mode === mode) {
        return { mode, state: 'connecting', error: null, disconnect: null, updatedAt: Date.now() };
    }

    if (lastOutcome?.mode === mode && Date.now() - lastOutcome.updatedAt < SESSION_TIMEOUT_MS) {
        return { ...lastOutcome };
    }

    return { mode, state: 'idle', error: null, disconnect: null, updatedAt: Date.now() };
}

module.exports = {
    AuthSessionError,
    createSession,
    getSessionStatus
};
