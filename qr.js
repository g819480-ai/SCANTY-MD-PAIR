
'use strict';

const express = require('express');
const QRCode = require('qrcode');
const { createSession } = require('./session-flow');

const router = express.Router();

router.get('/', async (req, res) => {
    let session;
    let timeout;

    try {
        session = await createSession();

        const onQR = async qr => {
            try {
                const image = await QRCode.toBuffer(qr);

                if (!res.headersSent) {
                    res.writeHead(200, {
                        'Content-Type': 'image/png',
                        'Cache-Control': 'no-store'
                    });
                    res.end(image);
                }
            } catch (error) {
                if (!res.headersSent) {
                    res.status(500).send('QR generation failed');
                }
                await session.release();
            }
        };

        session.socket.ev.on('connection.update', update => {
            if (update.qr) onQR(update.qr);

            if (update.connection === 'close' && !res.headersSent) {
                res.status(503).send('WhatsApp connection closed. Reload and try again.');
            }
        });

        timeout = setTimeout(async () => {
            if (!res.headersSent) {
                res.status(504).send('QR generation timed out. Reload and try again.');
            }
            await session.release();
        }, 60000);

        res.on('close', () => {
            clearTimeout(timeout);
        });

    } catch (error) {
        console.error('[QR ERROR]', error.message);

        if (!res.headersSent) {
            res.status(500).send(error.message || 'QR service unavailable');
        }

        if (session) await session.release();
    }
});

module.exports = router;
