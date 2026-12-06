
'use strict';

const express = require('express');
const { delay } = require('@whiskeysockets/baileys');
const { createSession } = require('./session-flow');

const router = express.Router();

router.get('/', async (req, res) => {
    let session;
    let timeout;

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

        await delay(3000);

        const codePromise = session.socket.requestPairingCode(number);

        const timeoutPromise = new Promise((_, reject) => {
            timeout = setTimeout(() => {
                reject(new Error(
                    'Pairing code request timed out. Please try again.'
                ));
            }, 30000);
        });

        const code = await Promise.race([
            codePromise,
            timeoutPromise
        ]);

        clearTimeout(timeout);
        timeout = null;

        if (!code) {
            throw new Error(
                'WhatsApp did not return a pairing code.'
            );
        }

        res.set({
            'Cache-Control': 'no-store, no-cache, must-revalidate',
            'Pragma': 'no-cache'
        });

        console.log('[PAIR] Pairing code generated successfully');

        return res.status(200).json({
            success: true,
            code: String(code)
        });

    } catch (error) {
        if (timeout) clearTimeout(timeout);

        console.error('[PAIR CODE ERROR]', error.message);

        if (session) {
            await session.release();
        }

        if (!res.headersSent) {
            const conflict = /already running/i.test(error.message);

            return res.status(conflict ? 409 : 500).json({
                success: false,
                code: null,
                error: error.message || 'Pairing service unavailable.'
            });
        }
    }
});

module.exports = router;
