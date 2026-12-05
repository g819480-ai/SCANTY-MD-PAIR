
'use strict';

const pino = require('pino');
const {
    default: makeWASocket,
    Browsers,
    makeCacheableSignalKeyStore,
    delay
} = require('@whiskeysockets/baileys');

const { useMongoAuthState } = require('./mongo-auth');

let active = false;

async function createSession() {
    if (active) {
        throw new Error('Another pairing session is already running.');
    }

    active = true;

    let auth;

    try {
        auth = await useMongoAuthState();

        if (auth.state.creds.registered) {
            throw new Error(
                'The configured MongoDB session is already registered. Stop before replacing it.'
            );
        }

        const logger = pino({ level: 'silent' });

        const socket = makeWASocket({
            auth: {
                creds: auth.state.creds,
                keys: makeCacheableSignalKeyStore(
                    auth.state.keys,
                    logger
                )
            },
            logger,
            printQRInTerminal: false,
            browser: Browsers.macOS('Desktop'),
            syncFullHistory: false
        });

        socket.ev.on('creds.update', auth.saveCreds);

        let finished = false;

        async function finish() {
            if (finished) return;
            finished = true;

            try {
                await delay(3000);
                await auth.flush();

                if (socket.user?.id) {
                    await socket.sendMessage(socket.user.id, {
                        text:
                            '*SCANTY MD BOT connected successfully.*\n\n' +
                            'Your WhatsApp authentication has been saved directly to MongoDB.\n\n' +
                            'Restart SCANTY MD BOT to load this session.'
                    });
                }

                await delay(1500);
            } catch (error) {
                console.error('[PAIR FINISH]', error.message);
            } finally {
                try {
                    socket.end(undefined);
                } catch (_) {}

                try {
                    await auth.close();
                } catch (error) {
                    console.error('[PAIR MONGO CLOSE]', error.message);
                }

                active = false;
            }
        }

        socket.ev.on('connection.update', update => {
            if (update.connection === 'open') {
                console.log('SCANTY MD BOT pairing completed');
                finish();
            }

            if (update.connection === 'close') {
                console.log('Pairing socket closed');
            }
        });

        return {
            socket,
            release: async () => {
                if (finished) return;

                finished = true;

                try {
                    socket.end(undefined);
                } catch (_) {}

                try {
                    await auth.close();
                } catch (_) {}

                active = false;
            }
        };
    } catch (error) {
        try {
            await auth?.close();
        } catch (_) {}

        active = false;
        throw error;
    }
}

module.exports = { createSession };
