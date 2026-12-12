'use strict';

const { Announcement } = require('./announcement.model');
const { NotFoundError, BusinessRuleError } = require('../../shared/errors/AppError');
const { createAuditLog } = require('../audit/audit.service');
const { ANNOUNCEMENT_ACTIONS, ENTITY_TYPES, ACTOR_ROLES } = require('../audit/audit.constants');

const EDITABLE_FIELDS = [
    'type', 'title', 'titleEn', 'body', 'bodyEn', 'image', 'link', 'linkLabel',
    'isPublished', 'isPinned', 'publishedAt', 'expiresAt',
];

// Links and images must stay on this site: a relative path, never a full URL
// or a javascript:/data: scheme.
const isSafeSitePath = (value) => !value || (/^\/(?!\/)/.test(value) && !/[\s<>"']/.test(value));

const pickEditable = (data) => Object.fromEntries(
    EDITABLE_FIELDS.filter((field) => data[field] !== undefined).map((field) => [field, data[field]]),
);

const assertSafePaths = (values) => {
    if (!isSafeSitePath(values.link)) {
        throw new BusinessRuleError('The link must be a page on this site, starting with "/".', 'ANNOUNCEMENT_LINK_INVALID');
    }
    if (!isSafeSitePath(values.image)) {
        throw new BusinessRuleError('The image must be an uploaded image path.', 'ANNOUNCEMENT_IMAGE_INVALID');
    }
};

const assertDates = (publishedAt, expiresAt) => {
    if (publishedAt && expiresAt && new Date(expiresAt) <= new Date(publishedAt)) {
        throw new BusinessRuleError('The end date must be after the publish date.', 'ANNOUNCEMENT_DATES_INVALID');
    }
};

const toPublic = (item) => ({
    id: String(item._id),
    type: item.type,
    title: item.title,
    titleEn: item.titleEn || '',
    body: item.body || '',
    bodyEn: item.bodyEn || '',
    image: item.image || '',
    link: item.link || '',
    linkLabel: item.linkLabel || '',
    isPinned: Boolean(item.isPinned),
    publishedAt: item.publishedAt,
    expiresAt: item.expiresAt,
});

const audit = (adminId, action, item) => void createAuditLog({
    actorId: adminId,
    actorRole: ACTOR_ROLES.ADMIN,
    action,
    entityType: ENTITY_TYPES.ANNOUNCEMENT,
    entityId: item._id,
    metadata: { type: item.type, title: item.title, isPublished: item.isPublished },
});

/** Published, started and not yet expired items, pinned first then newest. */
const listPublic = async ({ type, limit = 24 } = {}) => {
    const now = new Date();
    const filter = {
        isPublished: true,
        publishedAt: { $lte: now },
        $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
    };
    if (type) filter.type = type;

    const items = await Announcement.find(filter)
        .sort({ isPinned: -1, publishedAt: -1, _id: -1 })
        .limit(Math.min(Math.max(Number(limit) || 24, 1), 50))
        .lean();
    return { items: items.map(toPublic) };
};

const listAdmin = async ({ type } = {}) => {
    const filter = type ? { type } : {};
    const items = await Announcement.find(filter).sort({ isPinned: -1, createdAt: -1, _id: -1 }).lean();
    return {
        items: items.map((item) => ({
            ...toPublic(item),
            isPublished: Boolean(item.isPublished),
            createdAt: item.createdAt,
            updatedAt: item.updatedAt,
        })),
    };
};

const create = async (data, adminId) => {
    const values = pickEditable(data);
    assertSafePaths(values);
    if (values.isPublished && !values.publishedAt) values.publishedAt = new Date();
    assertDates(values.publishedAt, values.expiresAt);

    const item = await Announcement.create({ ...values, createdBy: adminId || null });
    audit(adminId, ANNOUNCEMENT_ACTIONS.CREATED, item);
    return item.toObject();
};

const update = async (id, data, adminId) => {
    const item = await Announcement.findById(id);
    if (!item) throw new NotFoundError('Announcement');

    const values = pickEditable(data);
    assertSafePaths({ link: values.link ?? item.link, image: values.image ?? item.image });
    Object.assign(item, values);
    if (item.isPublished && !item.publishedAt) item.publishedAt = new Date();
    assertDates(item.publishedAt, item.expiresAt);

    await item.save();
    audit(adminId, ANNOUNCEMENT_ACTIONS.UPDATED, item);
    return item.toObject();
};

const remove = async (id, adminId) => {
    const item = await Announcement.findByIdAndDelete(id);
    if (!item) throw new NotFoundError('Announcement');
    audit(adminId, ANNOUNCEMENT_ACTIONS.DELETED, item);
};

module.exports = { listPublic, listAdmin, create, update, remove, isSafeSitePath };
