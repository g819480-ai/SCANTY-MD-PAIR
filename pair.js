'use strict';

const express = require('express');
const { createSession, getSessionStatus, AuthSessionError } = require('./session-flow');

const router = express.Router();

function parsePhoneNumber(value) {
    const raw = String(value || '').trim();

    if (!/^\+?[0-9\s().-]+$/.test(raw)) return null;

    const number = raw.replace(/\D/g, '');
    if (!/^[1-9]\d{7,14}$/.test(number)) return null;
    return number;
}

router.get('/status', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(getSessionStatus('pair'));
});

router.get('/', async (req, res) => {
    let session;

    try {
        const number = parsePhoneNumber(req.query.number);

        if (!number) {
            return res.status(400).json({
                code: null,
                error: 'Enter an international phone number with country code (8–15 digits).'
            });
        }

        session = await createSession('pair');
        const code = await session.requestPairingCode(number);

        res.set('Cache-Control', 'no-store');
        return res.json({ code });
    } catch (error) {
        const httpStatus = error instanceof AuthSessionError
            ? error.httpStatus
            : 503;

        console.error('[PAIR CODE ERROR]', error?.name || 'Error', error?.disconnect || '');

        if (session && httpStatus !== 409) {
            await session.release('Pairing request failed; the temporary authentication state was discarded.');
        }

        if (!res.headersSent) {
            return res.status(httpStatus).json({
                code: null,
                error: error instanceof AuthSessionError
                    ? error.message
                    : 'Pairing service could not complete the request. Check server logs.'
            });
        }
    }
});

module.exports = router;
