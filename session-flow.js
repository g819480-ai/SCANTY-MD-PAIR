
'use strict';

const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const pino = require('pino');

const {
    default: makeWASocket,
    Browsers,
    makeCacheableSignalKeyStore,
    fetchLatestWaWebVersion
} = require('@whiskeysockets/baileys');

const { useMongoAuthState } = require('./mongo-auth');

const SESSION_TIMEOUT = 3 * 60 * 1000;
const activeSessions = new Map();

function generateSessionId() {
    return 'SCANTY-MD~' +
        crypto.randomBytes(36).toString('base64url');
}

async function createSession() {
    const sessionId = generateSessionId();
    const events = new EventEmitter();

    const session = {
        sessionId,
        socket: null,
        auth: null,
        state: 'starting',
        latestQR: null,
        cleanupPromise: null,
        timer: null,
        events
    };

    activeSessions.set(sessionId, session);

    function waitForQR(timeoutMs = 60000) {
        if (session.latestQR) {
            return Promise.resolve(session.latestQR);
        }

        if (session.state === 'closed') {
            return Promise.reject(
                new Error('Pairing session has closed.')
            );
        }

        return new Promise((resolve, reject) => {
            let timer;

            const finish = (error, value) => {
                clearTimeout(timer);
                events.removeListener('qr', onQR);
                events.removeListener('closed', onClosed);

                if (error) reject(error);
                else resolve(value);
            };

            const onQR = qr => finish(null, qr);

            const onClosed = () => finish(
                new Error('WhatsApp disconnected before QR generation.')
            );

            events.once('qr', onQR);
            events.once('closed', onClosed);

            timer = setTimeout(() => {
                finish(
                    new Error('Timed out waiting for WhatsApp QR generation.')
                );
            }, timeoutMs);

            if (session.latestQR) {
                onQR(session.latestQR);
            }
        });
    }

    async function cleanup(discard = true) {
        if (session.cleanupPromise) {
            return session.cleanupPromise;
        }

        if (session.state === 'closed') return;

        session.state = 'closing';

        if (session.timer) {
            clearTimeout(session.timer);
            session.timer = null;
        }

        session.cleanupPromise = (async () => {
            try {
                if (session.socket) {
                    try {
                        session.socket.end(undefined);
                    } catch (_) {}
                }

                if (session.auth) {
                    if (discard) {
                        await session.auth.discard();
                        await session.auth.close({
                            flush: false
                        });
                    } else {
                        await session.auth.close();
                    }
                }
            } catch (error) {
                console.error(
                    '[PAIR CLEANUP]',
                    error.message
                );
            } finally {
                session.state = 'closed';
                events.emit('closed');

                activeSessions.delete(sessionId);

                console.log(
                    '[PAIR] Session released:',
                    sessionId
                );
            }
        })();

        return session.cleanupPromise;
    }

    try {
        // Resolve the current WhatsApp Web client version.
        const waVersionResult = await fetchLatestWaWebVersion({});

        if (
            !waVersionResult ||
            waVersionResult.isLatest !== true ||
            !Array.isArray(waVersionResult.version) ||
            waVersionResult.version.length !== 3
        ) {
            throw new Error(
                'Unable to retrieve the current WhatsApp Web version. ' +
                (waVersionResult?.error?.message || 'Version lookup failed.')
            );
        }

        const waVersion = waVersionResult.version;

        console.log(
            '[PAIR] Using WhatsApp Web version:',
            waVersion.join('.')
        );

        session.auth = await useMongoAuthState(sessionId);

        const logger = pino({
            level: 'silent'
        });

        session.socket = makeWASocket({
            version: waVersion,

            auth: {
                creds: session.auth.state.creds,
                keys: makeCacheableSignalKeyStore(
                    session.auth.state.keys,
                    logger
                )
            },

            logger,

            printQRInTerminal: false,

            browser: Browsers.macOS('Desktop'),

            syncFullHistory: false,

            markOnlineOnConnect: false
        });

        session.socket.ev.on(
            'creds.update',
            session.auth.saveCreds
        );

        session.state = 'waiting';

        session.timer = setTimeout(() => {
            console.log(
                '[PAIR] Session expired:',
                sessionId
            );

            cleanup(true);
        }, SESSION_TIMEOUT);

        session.timer.unref?.();

        session.socket.ev.on(
            'connection.update',
            update => {
                const disconnectError =
                    update.lastDisconnect?.error;

                console.log('[PAIR SOCKET UPDATE]', {
                    connection: update.connection || null,
                    qrReceived: Boolean(update.qr),
                    disconnectMessage:
                        disconnectError?.message || null,
                    disconnectStatusCode:
                        disconnectError?.output?.statusCode || null
                });

                if (update.qr) {
                    session.latestQR = update.qr;
                    events.emit('qr', update.qr);
                }

                events.emit('update', update);

                if (update.connection === 'close') {
                    events.emit('disconnected', update);
                }

                if (
                    update.connection !== 'open' ||
                    session.state !== 'waiting'
                ) {
                    return;
                }

                session.state = 'connected';

                console.log(
                    '[PAIR] WhatsApp connected:',
                    sessionId
                );

                (async () => {
                    try {
                        await session.auth.flush();

                        await session.auth.promote();

                        const jid = session.socket.user?.id;

                        if (!jid) {
                            throw new Error(
                                'Connected WhatsApp identity is unavailable.'
                            );
                        }

                        await session.socket.sendMessage(jid, {
                            text:
                                '*SCANTY MD BOT — CONNECTION VERIFIED*\n\n' +
                                'Your WhatsApp account has been linked successfully.\n\n' +
                                '*Your SCANTY MD Session ID:*\n' +
                                sessionId +
                                '\n\n' +
                                'Copy this Session ID and paste it into SCANTY HOST when deploying Mizuki. Keep it private.'
                        });

                        await new Promise(resolve =>
                            setTimeout(resolve, 1500)
                        );

                        await cleanup(false);

                    } catch (error) {
                        console.error(
                            '[PAIR FINISH]',
                            error.message
                        );

                        await cleanup(
                            !session.auth?.isPromoted
                        );
                    }
                })();
            }
        );

        return {
            socket: session.socket,
            sessionId,
            waitForQR,
            events,
            release: () => cleanup(true)
        };

    } catch (error) {
        await cleanup(true);
        throw error;
    }
}

module.exports = {
    createSession
};
