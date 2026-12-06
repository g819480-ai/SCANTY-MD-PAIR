'use strict';

const express = require('express');
const { delay } = require('@whiskeysockets/baileys');
const { createSession } = require('./session-flow');

const router = express.Router();

router.get('/', async (req, res) => {
    let session = null;
    let timeout = null;
    let codeDelivered = false;

    res.set({
        'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
        'Pragma': 'no-cache',
        'Expires': '0'
    });

    try {
        const number = String(req.query.number || '')
            .replace(/\D/g, '');

        if (!/^\d{8,15}$/.test(number)) {
            return res.status(400).json({
                success: false,
                code: null,
                error: 'Enter a valid phone number with country code.'
            });
        }

        session = await createSession();

        // Allow the Baileys socket to initialize before requesting
        // the genuine WhatsApp pairing code.
        await delay(2000);

        const code = await Promise.race([
            session.socket.requestPairingCode(number),
            new Promise((_, reject) => {
                timeout = setTimeout(() => {
                    reject(new Error(
                        'WhatsApp pairing-code request timed out. Please try again.'
                    ));
                }, 30000);
            })
        ]);

        if (timeout) {
            clearTimeout(timeout);
            timeout = null;
        }

        if (!code) {
            throw new Error('WhatsApp did not return a pairing code.');
        }

        if (res.destroyed || res.headersSent) {
            await session.release();
            return;
        }

        codeDelivered = true;

        console.log('[PAIR] WhatsApp pairing code generated');

        return res.status(200).json({
            success: true,
            code: String(code)
        });

    } catch (error) {
        if (timeout) {
            clearTimeout(timeout);
            timeout = null;
        }

        console.error('[PAIR CODE ERROR]', error.message);

        if (session) {
            await session.release();
        }

        if (!res.headersSent && !res.destroyed) {
            return res.status(500).json({
                success: false,
                code: null,
                error: error.message || 'Pairing service unavailable.'
            });
        }
    }

    if (session) {
        res.on('close', () => {
            if (!codeDelivered && !res.writableEnded) {
                session.release().catch(error => {
                    console.error('[PAIR RELEASE ERROR]', error.message);
                });
            }
        });
    }
});

module.exports = router;
