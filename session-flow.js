
'use strict';

const crypto = require('node:crypto');
const pino = require('pino');
const {
    default: makeWASocket,
    Browsers,
    makeCacheableSignalKeyStore
} = require('@whiskeysockets/baileys');

const { useMongoAuthState } = require('./mongo-auth');

let activeSession = null;
const SESSION_TIMEOUT = 3 * 60 * 1000;

function generateSessionId() {
    return 'SCANTY-MD~' + crypto.randomBytes(36).toString('base64url');
}

async function createSession() {
    if (activeSession) {
        throw new Error(
            'Another pairing session is already running. Please wait or refresh after it expires.'
        );
    }

    const sessionId = generateSessionId();

    const session = {
        socket: null,
        auth: null,
        state: 'starting',
        timer: null,
        cleanupPromise: null
    };

    activeSession = session;

    async function cleanup(discard = true) {
        if (session.cleanupPromise) return session.cleanupPromise;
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
                        await session.auth.close({ flush: false });
                    } else {
                        await session.auth.close();
                    }
                }
            } catch (error) {
                console.error('[PAIR CLEANUP]', error.message);
            } finally {
                session.state = 'closed';

                if (activeSession === session) {
                    activeSession = null;
                }

                console.log('SCANTY MD pairing session released');
            }
        })();

        return session.cleanupPromise;
    }

    try {
        session.auth = await useMongoAuthState(sessionId);

        const logger = pino({ level: 'silent' });

        session.socket = makeWASocket({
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
            syncFullHistory: false
        });

        session.socket.ev.on(
            'creds.update',
            session.auth.saveCreds
        );

        session.state = 'waiting';

        session.timer = setTimeout(() => {
            console.log('SCANTY MD pairing session expired');
            cleanup(true);
        }, SESSION_TIMEOUT);

        session.timer.unref?.();

        session.socket.ev.on('connection.update', update => {
            if (
                update.connection !== 'open' ||
                session.state !== 'waiting'
            ) {
                return;
            }

            session.state = 'connected';

            console.log('SCANTY MD BOT pairing completed');

            (async () => {
                try {
                    await new Promise(resolve =>
                        setTimeout(resolve, 3000)
                    );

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
                            '\n\nCopy this Session ID and paste it into SCANTY HOST when deploying Mizuki. Keep it private.'
                    });

                    await new Promise(resolve =>
                        setTimeout(resolve, 1500)
                    );

                    await cleanup(false);

                } catch (error) {
                    console.error('[PAIR FINISH]', error.message);
                    await cleanup(true);
                }
            })();
        });

        return {
            socket: session.socket,
            sessionId,
            release: async () => cleanup(true)
        };

    } catch (error) {
        await cleanup(true);
        throw error;
    }
}

module.exports = { createSession };
