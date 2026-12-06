
'use strict';

const express = require('express');
const QRCode = require('qrcode');
const { createSession } = require('./session-flow');

const router = express.Router();

router.get('/', async (req, res) => {
    let session;
    let timeout;
    let qrSent = false;

    const clearQRTimeout = () => {
        if (timeout) {
            clearTimeout(timeout);
            timeout = null;
        }
    };

    try {
        session = await createSession();

        const handleUpdate = async update => {
            if (update.qr && !qrSent && !res.destroyed) {
                try {
                    const image = await QRCode.toBuffer(
                        update.qr,
                        {
                            type: 'png',
                            errorCorrectionLevel: 'M',
                            margin: 2,
                            width: 400
                        }
                    );

                    if (res.destroyed || res.headersSent) return;

                    qrSent = true;
                    clearQRTimeout();

                    res.status(200);
                    res.set({
                        'Content-Type': 'image/png',
                        'Content-Length': String(image.length),
                        'Cache-Control': 'no-store, no-cache, must-revalidate',
                        'Pragma': 'no-cache'
                    });

                    res.end(image);

                    console.log('[QR] QR image generated successfully');

                } catch (error) {
                    console.error('[QR IMAGE ERROR]', error.message);

                    clearQRTimeout();

                    if (!res.headersSent && !res.destroyed) {
                        res.status(500).send('QR image generation failed.');
                    }

                    await session.release();
                }
            }

            if (
                update.connection === 'close' &&
                !qrSent &&
                !res.headersSent &&
                !res.destroyed
            ) {
                clearQRTimeout();

                res.status(503).send(
                    'WhatsApp connection closed. Please refresh and try again.'
                );

                await session.release();
            }
        };

        session.socket.ev.on('connection.update', handleUpdate);

        timeout = setTimeout(async () => {
            if (!qrSent && !res.headersSent && !res.destroyed) {
                res.status(504).send(
                    'QR generation timed out. Please refresh and try again.'
                );
            }

            await session.release();
        }, 60000);

        res.on('close', () => {
            clearQRTimeout();

            // If the browser disconnected before receiving the QR,
            // release the abandoned pairing session.
            if (!res.writableEnded && session) {
                session.release().catch(error => {
                    console.error('[QR RELEASE ERROR]', error.message);
                });
            }
        });

    } catch (error) {
        clearQRTimeout();

        console.error('[QR ERROR]', error.message);

        if (!res.headersSent && !res.destroyed) {
            const conflict = /already running/i.test(error.message);

            res.status(conflict ? 409 : 500).send(
                error.message || 'QR service unavailable.'
            );
        }

        if (session) {
            await session.release();
        }
    }
});

module.exports = router;
