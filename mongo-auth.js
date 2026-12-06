'use strict';

const { MongoClient } = require('mongodb');
const crypto = require('crypto');

const LOCK_LEASE_MS = 90 * 1000;
const LOCK_RENEW_MS = 30 * 1000;

function logMongoFailure(label, error) {
    console.error(label, error?.name || 'Error', error?.code || '');
}

async function useMongoAuthState() {
    const {
        initAuthCreds,
        BufferJSON,
        proto
    } = await import('@whiskeysockets/baileys');

    const uri = process.env.MONGO_URI;
    if (!uri) throw new Error('MONGO_URI is missing.');

    const dbName = process.env.MONGO_DB_NAME || 'SCANTY_MD';
    const targetSessionId = process.env.MONGO_SESSION_ID || 'scanty-md-bot-v2';
    const stagingId = `${targetSessionId}-pending-${crypto.randomUUID()}`;
    const lockOwner = crypto.randomUUID();
    const client = new MongoClient(uri, {
        maxPoolSize: 10,
        retryWrites: true,
        retryReads: true
    });

    let db;
    try {
        await client.connect();
        db = client.db(dbName);
        await db.collection('whatsapp_auth_keys').createIndex(
            { sessionId: 1, type: 1, keyId: 1 },
            { unique: true }
        );
    } catch (error) {
        logMongoFailure('[AUTH MONGODB INITIALIZATION FAILED]', error);
        try {
            await client.close();
        } catch (_) {}
        throw new Error('Could not connect to or initialize MongoDB authentication storage.');
    }

    const authCollection = db.collection('whatsapp_auth');
    const keysCollection = db.collection('whatsapp_auth_keys');
    const lockCollection = db.collection('whatsapp_auth_locks');
    const now = new Date();

    try {
        await lockCollection.updateOne(
            {
                _id: targetSessionId,
                $or: [
                    { expiresAt: { $lte: now } },
                    { ownerId: lockOwner }
                ]
            },
            {
                $set: {
                    ownerId: lockOwner,
                    expiresAt: new Date(now.getTime() + LOCK_LEASE_MS),
                    updatedAt: now
                },
                $setOnInsert: { createdAt: now }
            },
            { upsert: true }
        );

        const lock = await lockCollection.findOne({ _id: targetSessionId });
        if (lock?.ownerId !== lockOwner) {
            const busy = new Error('Another authentication session is already active.');
            busy.code = 'AUTH_SESSION_BUSY';
            throw busy;
        }
    } catch (error) {
        try {
            await client.close();
        } catch (_) {}

        if (error?.code === 11000) {
            const busy = new Error('Another authentication session is already active.');
            busy.code = 'AUTH_SESSION_BUSY';
            throw busy;
        }
        if (error?.code === 'AUTH_SESSION_BUSY') throw error;

        logMongoFailure('[AUTH MONGODB SESSION LOCK FAILED]', error);
        throw new Error('Could not reserve the MongoDB authentication session.');
    }

    const serialize = value => JSON.stringify(value, BufferJSON.replacer);
    const deserialize = value => JSON.parse(value, BufferJSON.reviver);
    const creds = initAuthCreds();

    let writeQueue = Promise.resolve();
    let writeFailure = null;
    let finalized = false;
    let closed = false;
    let promoted = false;
    let lockLost = false;
    let lockLostHandler = null;

    const lockRenewal = setInterval(async () => {
        if (closed || lockLost) return;

        try {
            const currentTime = new Date();
            const result = await lockCollection.updateOne(
                { _id: targetSessionId, ownerId: lockOwner },
                { $set: { expiresAt: new Date(currentTime.getTime() + LOCK_LEASE_MS), updatedAt: currentTime } }
            );
            if (result.matchedCount !== 1) throw new Error('session lease no longer owned');
        } catch (error) {
            lockLost = true;
            logMongoFailure('[AUTH MONGODB SESSION LOCK LOST]', error);
            lockLostHandler?.();
        }
    }, LOCK_RENEW_MS);
    lockRenewal.unref?.();

    function queueWrite(operation) {
        const task = writeQueue.then(operation);
        writeQueue = task.catch(error => {
            if (!writeFailure) writeFailure = error;
            logMongoFailure('[AUTH MONGODB WRITE FAILED]', error);
        });
        return task;
    }

    async function saveCreds() {
        if (finalized || closed) return;
        return queueWrite(() => authCollection.updateOne(
            { _id: stagingId },
            {
                $set: {
                    creds: serialize(creds),
                    updatedAt: new Date()
                },
                $setOnInsert: { createdAt: new Date() }
            },
            { upsert: true }
        ));
    }

    async function flush() {
        await writeQueue;
        if (writeFailure) {
            throw new Error('A MongoDB authentication write failed; staged credentials were not promoted.');
        }
        await saveCreds();
        await writeQueue;
        if (writeFailure) {
            throw new Error('A MongoDB authentication write failed; staged credentials were not promoted.');
        }
    }

    const keys = {
        get: async (type, ids) => {
            if (!ids?.length) return {};

            const docs = await keysCollection.find({
                sessionId: stagingId,
                type,
                keyId: { $in: ids }
            }).toArray();

            const stored = new Map(docs.map(doc => [doc.keyId, doc.value]));
            const result = {};

            for (const id of ids) {
                let value = stored.has(id) ? deserialize(stored.get(id)) : undefined;
                if (type === 'app-state-sync-key' && value) {
                    value = proto.Message.AppStateSyncKeyData.create(value);
                }
                result[id] = value;
            }

            return result;
        },

        set: async data => queueWrite(async () => {
            const operations = [];

            for (const [type, values] of Object.entries(data || {})) {
                for (const [keyId, value] of Object.entries(values || {})) {
                    if (value) {
                        operations.push({
                            updateOne: {
                                filter: { sessionId: stagingId, type, keyId },
                                update: {
                                    $set: {
                                        value: serialize(value),
                                        updatedAt: new Date()
                                    },
                                    $setOnInsert: {
                                        sessionId: stagingId,
                                        type,
                                        keyId,
                                        createdAt: new Date()
                                    }
                                },
                                upsert: true
                            }
                        });
                    } else {
                        operations.push({
                            deleteOne: { filter: { sessionId: stagingId, type, keyId } }
                        });
                    }
                }
            }

            if (operations.length) {
                await keysCollection.bulkWrite(operations, { ordered: true });
            }
        })
    };

    async function promote() {
        if (promoted) return;
        if (finalized) throw new Error('Staged credentials are no longer available.');

        await flush();
        if (!creds.registered) {
            throw new Error('WhatsApp credentials are not registered yet.');
        }

        const pendingKeys = await keysCollection.find({ sessionId: stagingId }).toArray();
        if (!pendingKeys.length) {
            throw new Error('No WhatsApp encryption keys were saved; the existing session was left unchanged.');
        }

        const sessionDocument = await authCollection.findOne({ _id: stagingId });
        if (!sessionDocument?.creds) {
            throw new Error('Temporary WhatsApp credentials were not saved.');
        }

        const previousKeys = await keysCollection.find({ sessionId: targetSessionId }).toArray();
        const previousSession = await authCollection.findOne({ _id: targetSessionId });

        try {
            await keysCollection.deleteMany({ sessionId: targetSessionId });
            await keysCollection.insertMany(
                pendingKeys.map(({ _id, ...doc }) => ({ ...doc, sessionId: targetSessionId }))
            );
            await authCollection.updateOne(
                { _id: targetSessionId },
                {
                    $set: {
                        creds: sessionDocument.creds,
                        updatedAt: new Date()
                    },
                    $setOnInsert: { createdAt: new Date() }
                },
                { upsert: true }
            );
            await keysCollection.deleteMany({ sessionId: stagingId });
            await authCollection.deleteOne({ _id: stagingId });

            promoted = true;
            finalized = true;
            console.log('SCANTY MD BOT MongoDB session replaced successfully');
        } catch (error) {
            try {
                await keysCollection.deleteMany({ sessionId: targetSessionId });
                if (previousKeys.length) await keysCollection.insertMany(previousKeys);
                if (previousSession) {
                    await authCollection.replaceOne(
                        { _id: targetSessionId },
                        previousSession,
                        { upsert: true }
                    );
                } else {
                    await authCollection.deleteOne({ _id: targetSessionId });
                }
            } catch (rollbackError) {
                logMongoFailure('[AUTH MONGODB ROLLBACK FAILED]', rollbackError);
            }

            logMongoFailure('[AUTH MONGODB PROMOTION FAILED]', error);
            throw new Error('Could not safely activate the new WhatsApp session; the prior session was preserved where possible.');
        }
    }

    async function discard() {
        if (finalized) return;

        let flushError = null;
        try {
            await flush();
        } catch (error) {
            flushError = error;
        }

        try {
            await keysCollection.deleteMany({ sessionId: stagingId });
            await authCollection.deleteOne({ _id: stagingId });
            finalized = true;
        } catch (error) {
            logMongoFailure('[AUTH MONGODB DISCARD FAILED]', error);
            throw new Error('Could not completely remove temporary WhatsApp credentials.');
        }

        if (flushError) throw flushError;
    }

    async function close() {
        if (closed) return;

        try {
            if (!finalized) await flush();
        } finally {
            closed = true;
            clearInterval(lockRenewal);
            try {
                await lockCollection.deleteOne({ _id: targetSessionId, ownerId: lockOwner });
            } catch (error) {
                logMongoFailure('[AUTH MONGODB SESSION LOCK RELEASE FAILED]', error);
            }
            try {
                await client.close();
            } catch (error) {
                logMongoFailure('[AUTH MONGODB CLOSE FAILED]', error);
            }
        }
    }

    return {
        state: { creds, keys },
        saveCreds,
        flush,
        promote,
        discard,
        close,
        onLockLost(handler) {
            lockLostHandler = handler;
            if (lockLost) handler();
        }
    };
}

module.exports = { useMongoAuthState };
