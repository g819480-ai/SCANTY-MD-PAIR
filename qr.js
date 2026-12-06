'use strict';

const express = require('express');
const QRCode = require('qrcode');
const { createSession, getSessionStatus, AuthSessionError } = require('./session-flow');

const router = express.Router();

router.get('/status', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(getSessionStatus('qr'));
});

router.get('/', async (req, res) => {
    let session;

    try {
        const after = req.query.after === undefined ? null : Number(req.query.after);
        if (after !== null && (!Number.isSafeInteger(after) || after < 1)) {
            return res.status(400).type('text').send('Invalid QR refresh version.');
        }

        session = await createSession('qr');
        const qr = await session.waitForQR(after);
        const image = await QRCode.toBuffer(qr.value, { type: 'png' });

        res.status(200).set({
            'Content-Type': 'image/png',
            'Cache-Control': 'no-store',
            'X-QR-Version': String(qr.version)
        });
        return res.end(image);
    } catch (error) {
        const httpStatus = error instanceof AuthSessionError
            ? error.httpStatus
            : 503;

        console.error('[QR ERROR]', error?.name || 'Error', error?.disconnect || '');

        const shouldRelease = session && (
            !(error instanceof AuthSessionError) ||
            !session.latestQR ||
            httpStatus === 503
        );
        if (shouldRelease) {
            await session.release('QR generation failed before a usable image was delivered.');
        }

        if (!res.headersSent) {
            return res.status(httpStatus).type('text').send(
                error instanceof AuthSessionError
                    ? error.message
                    : 'QR service could not complete the request. Check server logs.'
            );
        }
    }
});

module.exports = router;
