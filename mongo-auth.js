
'use strict';

const { MongoClient } = require('mongodb');

async function useMongoAuthState(targetSessionId) {
    const {
        initAuthCreds,
        BufferJSON,
        proto
    } = await import('@whiskeysockets/baileys');

    const uri = process.env.MONGO_URI;

    if (!uri) {
        throw new Error('MONGO_URI is missing');
    }

    if (
        typeof targetSessionId !== 'string' ||
        !/^SCANTY-MD~[A-Za-z0-9_-]{40,}$/.test(targetSessionId)
    ) {
        throw new Error('Invalid SCANTY MD Session ID.');
    }

    const dbName = process.env.MONGO_DB_NAME || 'scanty_md_bot';
    const stagingId = `${targetSessionId}-pending`;

    const client = new MongoClient(uri, {
        maxPoolSize: 10,
        retryWrites: true,
        retryReads: true
    });

    await client.connect();

    try {
        const db = client.db(dbName);
        const authCollection = db.collection('whatsapp_auth');
        const keysCollection = db.collection('whatsapp_auth_keys');

        await keysCollection.createIndex(
            { sessionId: 1, type: 1, keyId: 1 },
            { unique: true }
        );

        const serialize = value =>
            JSON.stringify(value, BufferJSON.replacer);

        const deserialize = value =>
            JSON.parse(value, BufferJSON.reviver);

        const creds = initAuthCreds();

        let writeQueue = Promise.resolve();
        let promoted = false;
        let discarded = false;
        let closed = false;

        function queueWrite(operation) {
            if (closed || discarded || promoted) {
                return Promise.resolve();
            }

            const task = writeQueue.then(() => {
                if (closed || discarded || promoted) return;
                return operation();
            });

            writeQueue = task.catch(error => {
                console.error('[PAIR MONGO WRITE]', error.message);
            });

            return task;
        }

        const keys = {
            get: async (type, ids) => {
                if (!ids?.length || closed || discarded || promoted) {
                    return {};
                }

                const docs = await keysCollection.find({
                    sessionId: stagingId,
                    type,
                    keyId: { $in: ids }
                }).toArray();

                const stored = new Map(
                    docs.map(doc => [doc.keyId, doc.value])
                );

                const result = {};

                for (const id of ids) {
                    let value = stored.has(id)
                        ? deserialize(stored.get(id))
                        : undefined;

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
                                    filter: {
                                        sessionId: stagingId,
                                        type,
                                        keyId
                                    },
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
                                deleteOne: {
                                    filter: {
                                        sessionId: stagingId,
                                        type,
                                        keyId
                                    }
                                }
                            });
                        }
                    }
                }

                if (operations.length) {
                    await keysCollection.bulkWrite(
                        operations,
                        { ordered: true }
                    );
                }
            })
        };

        async function saveCreds() {
            return queueWrite(() =>
                authCollection.updateOne(
                    { _id: stagingId },
                    {
                        $set: {
                            creds: serialize(creds),
                            updatedAt: new Date()
                        },
                        $setOnInsert: {
                            createdAt: new Date()
                        }
                    },
                    { upsert: true }
                )
            );
        }

        async function flush() {
            if (closed || discarded || promoted) return;

            await writeQueue;
            await saveCreds();
            await writeQueue;
        }

        async function promote() {
            if (promoted) return;

            if (closed || discarded) {
                throw new Error('Pairing session is already closed.');
            }

            await flush();

            if (!creds.registered) {
                throw new Error('WhatsApp credentials are not registered.');
            }

            const pendingKeys = await keysCollection.find({
                sessionId: stagingId
            }).toArray();

            const sessionDocument = await authCollection.findOne({
                _id: stagingId
            });

            if (!sessionDocument?.creds) {
                throw new Error('Temporary credentials were not saved.');
            }

            let targetInserted = false;

            try {
                // Never replace an existing customer's session.
                await authCollection.insertOne({
                    _id: targetSessionId,
                    creds: sessionDocument.creds,
                    createdAt: new Date(),
                    updatedAt: new Date()
                });

                targetInserted = true;

                if (pendingKeys.length) {
                    await keysCollection.insertMany(
                        pendingKeys.map(({ _id, ...doc }) => ({
                            ...doc,
                            sessionId: targetSessionId
                        })),
                        { ordered: true }
                    );
                }

                // Remove temporary records only after the new session
                // and all its encryption keys have been copied.
                await keysCollection.deleteMany({
                    sessionId: stagingId
                });

                await authCollection.deleteOne({
                    _id: stagingId
                });

                promoted = true;

                console.log(
                    '[PAIR] Unique session saved:',
                    targetSessionId
                );

            } catch (error) {
                // Roll back only the target record created by this attempt.
                // Never delete a pre-existing customer's session.
                if (targetInserted) {
                    try {
                        await keysCollection.deleteMany({
                            sessionId: targetSessionId
                        });

                        await authCollection.deleteOne({
                            _id: targetSessionId
                        });
                    } catch (rollbackError) {
                        console.error(
                            '[PAIR PROMOTION ROLLBACK]',
                            rollbackError.message
                        );
                    }
                }

                throw error;
            }
        }

        async function discard() {
            if (promoted || discarded) return;

            await flush();

            await keysCollection.deleteMany({
                sessionId: stagingId
            });

            await authCollection.deleteOne({
                _id: stagingId
            });

            discarded = true;
        }

        async function close(options = {}) {
            if (closed) return;

            if (
                options.flush !== false &&
                !discarded &&
                !promoted
            ) {
                await flush();
            }

            closed = true;
            await client.close();
        }

        return {
            state: { creds, keys },
            saveCreds,
            flush,
            promote,
            discard,
            close,
            get isPromoted() {
                return promoted;
            }
        };

    } catch (error) {
        await client.close();
        throw error;
    }
}

module.exports = { useMongoAuthState };
