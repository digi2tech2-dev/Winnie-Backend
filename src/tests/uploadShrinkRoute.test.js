'use strict';

// POST /api/upload/:category end to end: catalog images come back smaller at
// the same path; payment logos are stored exactly as uploaded.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const sharp = require('sharp');
const app = require('../app');
const config = require('../config/config');
const { connectTestDB, disconnectTestDB, createAdmin } = require('./testHelpers');

const UPLOADS_ROOT = path.join(__dirname, '..', '..', 'uploads');

let server;
let baseUrl;
const createdFiles = [];

const tokenFor = (user) => jwt.sign({ id: user._id, role: user.role, v: user.authVersion ?? 0 }, config.jwt.secret, { expiresIn: '1h' });

const bigPng = () => sharp(crypto.randomBytes(1254 * 1254 * 3), { raw: { width: 1254, height: 1254, channels: 3 } }).png().toBuffer();

const upload = async (category, buffer, token) => {
    const form = new FormData();
    form.append('image', new Blob([buffer], { type: 'image/png' }), 'banner.png');
    const response = await fetch(`${baseUrl}/upload/${category}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
        body: form,
    });
    const body = await response.json();
    if (body?.data?.path) createdFiles.push(path.join(UPLOADS_ROOT, body.data.path.replace(/^\/uploads\//, '')));
    return { response, body };
};

beforeAll(async () => {
    await connectTestDB();
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}/api`;
});

afterAll(async () => {
    createdFiles.forEach((file) => fs.rmSync(file, { force: true }));
    await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    await disconnectTestDB();
});

describe('POST /api/upload/:category image shrinking', () => {
    it('stores a smaller category image at the returned path, same format', async () => {
        const token = tokenFor(await createAdmin());
        const original = await bigPng();

        const { response, body } = await upload('categories', original, token);

        expect(response.status).toBe(200);
        expect(body.data.path).toMatch(/^\/uploads\/categories\/.+\.png$/);
        const stored = createdFiles[createdFiles.length - 1];
        const meta = await sharp(stored).metadata();
        expect(meta.format).toBe('png');
        expect(meta.width).toBe(800);
        expect(fs.statSync(stored).size).toBeLessThan(original.length);
    });

    it('stores payment logos exactly as uploaded', async () => {
        const token = tokenFor(await createAdmin());
        const original = await bigPng();

        const { response } = await upload('payments', original, token);

        expect(response.status).toBe(200);
        expect(fs.readFileSync(createdFiles[createdFiles.length - 1]).equals(original)).toBe(true);
    });
});
