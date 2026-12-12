'use strict';

/**
 * Announcement — an offer or a news item the admin publishes on the
 * "Latest offers & news" page (WEB-015). Standalone: nothing else in the
 * catalog, orders or pricing reads this collection.
 */

const mongoose = require('mongoose');

const ANNOUNCEMENT_TYPES = Object.freeze({
    OFFER: 'offer',
    NEWS: 'news',
});

const announcementSchema = new mongoose.Schema(
    {
        type: {
            type: String,
            enum: Object.values(ANNOUNCEMENT_TYPES),
            required: true,
            index: true,
        },
        /** Arabic title (main language of the site). */
        title: { type: String, required: true, trim: true, maxlength: 160 },
        /** Optional English title; the Arabic one is shown when empty. */
        titleEn: { type: String, trim: true, maxlength: 160, default: '' },
        body: { type: String, trim: true, maxlength: 4000, default: '' },
        bodyEn: { type: String, trim: true, maxlength: 4000, default: '' },
        /** Path returned by POST /api/upload/announcements, or empty. */
        image: { type: String, trim: true, maxlength: 500, default: '' },
        /** Optional on-site link, e.g. /categories/pubg or /products/<id>. */
        link: { type: String, trim: true, maxlength: 500, default: '' },
        /** Optional label for the link button, e.g. "اشحن الآن". */
        linkLabel: { type: String, trim: true, maxlength: 60, default: '' },
        isPublished: { type: Boolean, default: false, index: true },
        /** Pinned items are listed first. */
        isPinned: { type: Boolean, default: false },
        /** Shown publicly from this time (defaults to when first published). */
        publishedAt: { type: Date, default: null },
        /** Hidden publicly after this time (offers that end). */
        expiresAt: { type: Date, default: null },
        createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    },
    { timestamps: true },
);

announcementSchema.index({ isPublished: 1, isPinned: -1, publishedAt: -1 });

const Announcement = mongoose.model('Announcement', announcementSchema);

module.exports = { Announcement, ANNOUNCEMENT_TYPES };
