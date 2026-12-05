
'use strict';

const express = require('express');
const { delay } = require('@whiskeysockets/baileys');
const { createSession } = require('./session-flow');

const router = express.Router();

router.get('/', async (req, res) => {
    let session;

    try {
        const number = String(req.query.number || '').replace(/\D/g, '');

        if (!/^\d{8,15}$/.test(number)) {
            return res.status(400).json({
                code: null,
                error: 'Enter a valid phone number with country code.'
            });
        }

        session = await createSession();

        await delay(1500);

        const code = await session.socket.requestPairingCode(number);

        if (!code) {
            throw new Error('WhatsApp did not generate a pairing code.');
        }

        console.log('SCANTY MD BOT pairing code generated');

        return res.json({ code });

    } catch (error) {
        console.error('[PAIR CODE ERROR]', error.message);

        if (session) {
            await session.release();
        }

        if (!res.headersSent) {
            return res.status(500).json({
                code: null,
                error: error.message || 'Pairing service unavailable'
            });
        }
    }
});

module.exports = router;
