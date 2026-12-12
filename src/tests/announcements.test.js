'use strict';

// WEB-015 — Latest offers & news: admin CRUD and the public listing.

const jwt = require('jsonwebtoken');
const app = require('../app');
const config = require('../config/config');
const { Announcement } = require('../modules/announcements/announcement.model');
const { AuditLog } = require('../modules/audit/audit.model');
const { connectTestDB, disconnectTestDB, createAdmin, createCustomer } = require('./testHelpers');

let server;
let baseUrl;

const tokenFor = (user) => jwt.sign({ id: user._id, role: user.role, v: user.authVersion ?? 0 }, config.jwt.secret, { expiresIn: '1h' });

const request = async (path, { method = 'GET', token, body } = {}) => {
    const response = await fetch(`${baseUrl}${path}`, {
        method,
        headers: {
            ...(token ? { authorization: `Bearer ${token}` } : {}),
            ...(body ? { 'content-type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, body: await response.json() };
};

const hour = 60 * 60 * 1000;

beforeAll(async () => {
    await connectTestDB();
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}/api`;
});

afterAll(async () => {
    await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    await disconnectTestDB();
});

beforeEach(async () => {
    await Announcement.deleteMany({});
});

describe('admin offers & news management', () => {
    it('creates, edits, publishes and deletes an offer, with audit entries', async () => {
        const admin = await createAdmin();
        const token = tokenFor(admin);

        const created = await request('/admin/announcements', {
            method: 'POST',
            token,
            body: { type: 'offer', title: 'خصم ١٠٪ على شدات ببجي', link: '/categories/pubg', linkLabel: 'اشحن الآن' },
        });
        expect(created.status).toBe(201);
        const id = String(created.body.data.announcement._id);
        expect(created.body.data.announcement.isPublished).toBe(false);
        expect(created.body.data.announcement.publishedAt).toBeNull();

        // Draft is not public.
        expect((await request('/public/announcements')).body.data.items).toHaveLength(0);

        const published = await request(`/admin/announcements/${id}`, { method: 'PATCH', token, body: { isPublished: true } });
        expect(published.status).toBe(200);
        expect(published.body.data.announcement.publishedAt).toBeTruthy();

        const publicList = await request('/public/announcements');
        expect(publicList.status).toBe(200);
        expect(publicList.body.data.items).toEqual([
            expect.objectContaining({ id, type: 'offer', title: 'خصم ١٠٪ على شدات ببجي', link: '/categories/pubg', linkLabel: 'اشحن الآن' }),
        ]);
        expect(publicList.body.data.items[0]).not.toHaveProperty('createdBy');

        const adminList = await request('/admin/announcements', { token });
        expect(adminList.body.data.items).toEqual([expect.objectContaining({ id, isPublished: true })]);

        const deleted = await request(`/admin/announcements/${id}`, { method: 'DELETE', token });
        expect(deleted.status).toBe(200);
        expect(await Announcement.countDocuments()).toBe(0);
        expect((await request(`/admin/announcements/${id}`, { method: 'DELETE', token })).status).toBe(404);

        await new Promise((resolve) => setTimeout(resolve, 50));
        const actions = (await AuditLog.find({ entityId: id }).lean()).map((log) => log.action).sort();
        expect(actions).toEqual(['ANNOUNCEMENT_CREATED', 'ANNOUNCEMENT_DELETED', 'ANNOUNCEMENT_UPDATED']);
    });

    it('rejects customers and anonymous users on admin routes', async () => {
        const customer = await createCustomer();
        expect((await request('/admin/announcements', { token: tokenFor(customer) })).status).toBe(403);
        expect((await request('/admin/announcements')).status).toBe(401);
        expect((await request('/admin/announcements', {
            method: 'POST', token: tokenFor(customer), body: { type: 'news', title: 'x' },
        })).status).toBe(403);
        expect(await Announcement.countDocuments()).toBe(0);
    });

    it('validates input and only allows on-site links and images', async () => {
        const token = tokenFor(await createAdmin());
        const post = (body) => request('/admin/announcements', { method: 'POST', token, body });

        expect((await post({ type: 'promo', title: 'x' })).status).toBe(400);
        expect((await post({ type: 'news', title: '   ' })).status).toBe(400);
        expect((await post({ type: 'news', title: 'x', link: 'https://evil.example' })).status).toBe(422);
        expect((await post({ type: 'news', title: 'x', link: 'javascript:alert(1)' })).status).toBe(422);
        expect((await post({ type: 'news', title: 'x', link: '//evil.example' })).status).toBe(422);
        expect((await post({ type: 'news', title: 'x', image: 'https://evil.example/a.png' })).status).toBe(422);
        expect((await post({
            type: 'offer', title: 'x', publishedAt: '2026-12-10T00:00:00Z', expiresAt: '2026-12-09T00:00:00Z',
        })).status).toBe(422);
        expect(await Announcement.countDocuments()).toBe(0);
    });
});

describe('public offers & news listing', () => {
    it('shows only published, started, unexpired items, pinned first then newest, filtered by type', async () => {
        const now = Date.now();
        await Announcement.create([
            { type: 'offer', title: 'old offer', isPublished: true, publishedAt: new Date(now - 5 * hour) },
            { type: 'offer', title: 'new offer', isPublished: true, publishedAt: new Date(now - 1 * hour) },
            { type: 'news', title: 'pinned news', isPublished: true, isPinned: true, publishedAt: new Date(now - 9 * hour) },
            { type: 'offer', title: 'draft', isPublished: false },
            { type: 'offer', title: 'scheduled', isPublished: true, publishedAt: new Date(now + 2 * hour) },
            { type: 'offer', title: 'expired', isPublished: true, publishedAt: new Date(now - 9 * hour), expiresAt: new Date(now - 1 * hour) },
            { type: 'offer', title: 'ending later', isPublished: true, publishedAt: new Date(now - 3 * hour), expiresAt: new Date(now + 1 * hour) },
        ]);

        const all = await request('/public/announcements');
        expect(all.body.data.items.map((item) => item.title)).toEqual(['pinned news', 'new offer', 'ending later', 'old offer']);

        const offers = await request('/public/announcements?type=offer');
        expect(offers.body.data.items.map((item) => item.title)).toEqual(['new offer', 'ending later', 'old offer']);

        expect((await request('/public/announcements?type=bogus')).status).toBe(400);
    });
});
