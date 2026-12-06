'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');

const mongoAuthPath = path.resolve(__dirname, '../mongo-auth.js');
const sharedCollections = new Map();
let failNextKeyInsert = false;
let failNextBulkWrite = false;

function matches(document, query = {}) {
    if (!document) return false;
    if (query.$or && !query.$or.some(part => matches(document, part))) return false;

    for (const [key, expected] of Object.entries(query)) {
        if (key === '$or') continue;
        const actual = document[key];
        if (expected && typeof expected === 'object' && !Array.isArray(expected)) {
            if ('$in' in expected && !expected.$in.includes(actual)) return false;
            if ('$lte' in expected && !(actual instanceof Date && actual <= expected.$lte)) return false;
        } else if (actual !== expected) {
            return false;
        }
    }
    return true;
}

function applyUpdate(document, update, inserting = false) {
    const result = { ...document };
    if (inserting) Object.assign(result, update.$setOnInsert || {});
    Object.assign(result, update.$set || {});
    return result;
}

class FakeCollection {
    constructor(name) {
        this.name = name;
        if (!sharedCollections.has(name)) sharedCollections.set(name, []);
        this.documents = sharedCollections.get(name);
    }

    async createIndex() { return 'index'; }

    find(query = {}) {
        return { toArray: async () => this.documents.filter(doc => matches(doc, query)).map(doc => ({ ...doc })) };
    }

    async findOne(query = {}) {
        const doc = this.documents.find(item => matches(item, query));
        return doc ? { ...doc } : null;
    }

    async updateOne(filter, update, options = {}) {
        const index = this.documents.findIndex(doc => matches(doc, filter));
        if (index >= 0) {
            this.documents[index] = applyUpdate(this.documents[index], update, false);
            return { matchedCount: 1, modifiedCount: 1, upsertedCount: 0 };
        }
        if (!options.upsert) return { matchedCount: 0, modifiedCount: 0, upsertedCount: 0 };

        const id = filter._id;
        if (id !== undefined && this.documents.some(doc => doc._id === id)) {
            const error = new Error('duplicate key');
            error.code = 11000;
            throw error;
        }
        const base = Object.fromEntries(Object.entries(filter).filter(([key]) => key !== '$or'));
        const inserted = applyUpdate(base, update, true);
        if (inserted._id === undefined) inserted._id = `fake-${Math.random()}`;
        this.documents.push(inserted);
        return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1, upsertedId: inserted._id };
    }

    async bulkWrite(operations) {
        if (failNextBulkWrite) {
            failNextBulkWrite = false;
            throw new Error('injected bulk write failure');
        }
        for (const operation of operations) {
            if (operation.updateOne) {
                await this.updateOne(operation.updateOne.filter, operation.updateOne.update, { upsert: operation.updateOne.upsert });
            } else if (operation.deleteOne) {
                await this.deleteOne(operation.deleteOne.filter);
            }
        }
        return { acknowledged: true };
    }

    async insertMany(documents) {
        if (this.name === 'whatsapp_auth_keys' && failNextKeyInsert) {
            failNextKeyInsert = false;
            throw new Error('injected target-key insert failure');
        }
        for (const original of documents) {
            const document = { ...original };
            if (document._id === undefined) document._id = `fake-${Math.random()}`;
            if (this.documents.some(existing => existing._id === document._id)) {
                const error = new Error('duplicate key');
                error.code = 11000;
                throw error;
            }
            this.documents.push(document);
        }
        return { insertedCount: documents.length };
    }

    async deleteMany(filter) {
        const before = this.documents.length;
        const retained = this.documents.filter(doc => !matches(doc, filter));
        this.documents.splice(0, this.documents.length, ...retained);
        return { deletedCount: before - this.documents.length };
    }

    async deleteOne(filter) {
        const index = this.documents.findIndex(doc => matches(doc, filter));
        if (index < 0) return { deletedCount: 0 };
        this.documents.splice(index, 1);
        return { deletedCount: 1 };
    }

    async replaceOne(filter, replacement, options = {}) {
        const index = this.documents.findIndex(doc => matches(doc, filter));
        if (index >= 0) this.documents[index] = { ...replacement };
        else if (options.upsert) this.documents.push({ ...replacement });
        return { matchedCount: index >= 0 ? 1 : 0, upsertedCount: index < 0 && options.upsert ? 1 : 0 };
    }
}

class FakeMongoClient {
    constructor(uri) {
        assert.equal(uri, 'mongodb://test.invalid');
        this.closed = false;
    }
    async connect() {}
    db(name) {
        assert.equal(name, 'SCANTY_MD');
        return { collection: collectionName => new FakeCollection(collectionName) };
    }
    async close() { this.closed = true; }
}

function loadMongoAuth() {
    const originalLoad = Module._load;
    Module._load = function (request, parent, isMain) {
        if (request === 'mongodb' && parent?.filename === mongoAuthPath) {
            return { MongoClient: FakeMongoClient };
        }
        return originalLoad.call(this, request, parent, isMain);
    };
    delete require.cache[mongoAuthPath];
    try {
        return require(mongoAuthPath);
    } finally {
        Module._load = originalLoad;
    }
}

function resetFakeDB() {
    sharedCollections.clear();
    failNextKeyInsert = false;
    failNextBulkWrite = false;
    process.env.MONGO_URI = 'mongodb://test.invalid';
    process.env.MONGO_DB_NAME = 'SCANTY_MD';
    process.env.MONGO_SESSION_ID = 'test-session';
}

function collection(name) {
    return new FakeCollection(name).documents;
}

test('successful promotion moves credentials and keys to the stable session and close leaves no staging records', async () => {
    resetFakeDB();
    const { useMongoAuthState } = loadMongoAuth();
    const auth = await useMongoAuthState();
    auth.state.creds.registered = true;
    await auth.state.keys.set({ 'pre-key': { '1': { public: Buffer.from('public'), private: Buffer.from('private') } } });
    await auth.saveCreds();
    await auth.promote();
    await auth.close();

    assert.equal(collection('whatsapp_auth').length, 1);
    assert.equal(collection('whatsapp_auth')[0]._id, 'test-session');
    assert.equal(collection('whatsapp_auth_keys').length, 1);
    assert.equal(collection('whatsapp_auth_keys')[0].sessionId, 'test-session');
    assert.equal(collection('whatsapp_auth_locks').length, 0);
});

test('discard and close do not recreate temporary credential records', async () => {
    resetFakeDB();
    const { useMongoAuthState } = loadMongoAuth();
    const auth = await useMongoAuthState();
    await auth.saveCreds();
    await auth.discard();
    await auth.close();

    assert.equal(collection('whatsapp_auth').length, 0);
    assert.equal(collection('whatsapp_auth_keys').length, 0);
    assert.equal(collection('whatsapp_auth_locks').length, 0);
});

test('a second process cannot acquire a live Mongo session lease', async () => {
    resetFakeDB();
    const { useMongoAuthState } = loadMongoAuth();
    const first = await useMongoAuthState();

    await assert.rejects(
        useMongoAuthState(),
        error => error.code === 'AUTH_SESSION_BUSY'
    );

    await first.discard();
    await first.close();
});

test('failed target-key replacement restores the previously valid session', async () => {
    resetFakeDB();
    const authDocs = collection('whatsapp_auth');
    authDocs.push({ _id: 'test-session', creds: 'old-creds', updatedAt: new Date(1) });
    collection('whatsapp_auth_keys').push({
        _id: 'old-key', sessionId: 'test-session', type: 'pre-key', keyId: 'old', value: 'old-value'
    });

    const { useMongoAuthState } = loadMongoAuth();
    const auth = await useMongoAuthState();
    auth.state.creds.registered = true;
    await auth.state.keys.set({ 'pre-key': { '1': { key: 'new-value' } } });
    await auth.saveCreds();
    failNextKeyInsert = true;

    await assert.rejects(auth.promote(), /prior session was preserved where possible/);
    await auth.discard();
    await auth.close();

    assert.equal(collection('whatsapp_auth').find(doc => doc._id === 'test-session').creds, 'old-creds');
    assert.deepEqual(
        collection('whatsapp_auth_keys').filter(doc => doc.sessionId === 'test-session').map(doc => doc._id),
        ['old-key']
    );
});
