
'use strict';

const express = require('express');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 8000;

app.disable('x-powered-by');
app.use(express.json({ limit: '10kb' }));
app.use(express.urlencoded({ extended: true }));

app.use('/code', require('./pair'));
app.use('/server', require('./qr'));

app.get('/pair', (req, res) => {
    res.sendFile(path.join(__dirname, 'pair.html'));
});

app.get('/qr', (req, res) => {
    res.sendFile(path.join(__dirname, 'qr.html'));
});

app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'main.html'));
});

app.listen(PORT, '0.0.0.0', () => {
    console.log(`SCANTY MD BOT pairing website running on port ${PORT}`);
});
