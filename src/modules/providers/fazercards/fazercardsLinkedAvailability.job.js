'use strict';

const mongoose = require('mongoose');
const config = require('../../../config/config');
const { Product } = require('../../products/product.model');
const { ProviderProduct, SOURCE_AVAILABILITY } = require('../providerProduct.model');
const { PROVIDER_CODES } = require('../provider.constants');
const { FazerCardsAdapter } = require('./fazercards.adapter');
const { getFazerCardsCooldownRemainingSeconds } = require('./fazercards.client');
const { getAutoProviderIdentifiers } = require('./fazercardsContracts');
const { findFazerCardsProvider, getProviderProductFamilyKey, blockLinkedProductsForSource } = require('./fazercardsCatalog.service');

const catalogs = {
    GIFTCARDS: { path: '/giftcards/cards', kind: 'gift_card', parent: 'category_id', list: 'offers', id: 'card_id' },
    GAME_KEYS: { path: '/gamekeys/keys', kind: 'game_key', parent: 'game_id', list: 'keys', id: 'key_id' },
    TOPUPS: { path: '/topups/offers', kind: 'topup', parent: 'category_id', list: 'offers', id: 'offer_id' },
};

async function loadLinkedCatalogs(providerId) {
    const linkedIds = await Product.distinct('providerProduct', {
        deletedAt: null, provider: providerId, isActive: true, status: 'available',
        visibleInStore: { $ne: false }, customerPurchaseEnabled: { $ne: false }, isPaused: { $ne: true },
    });
    const sources = await ProviderProduct.find({ _id: { $in: linkedIds }, provider: providerId, providerCode: PROVIDER_CODES.FAZER_CARDS })
        .select('category offerId familyKey externalProductId fulfillmentMode rawPayload.family rawPayload.category.category_id rawPayload.game.game_id rawPayload.offer.offer_id rawPayload.offer.card_id rawPayload.key.key_id updatedAt').lean();
    const groups = new Map();
    for (const source of sources) {
        const family = getProviderProductFamilyKey(source);
        if (!Object.hasOwn(catalogs, family)) continue;
        const ids = getAutoProviderIdentifiers(family, source);
        const parent = ids.gameId || ids.categoryId;
        const item = ids.offerId || ids.cardId || ids.keyId;
        if (!parent || !item || /^unknown(?:_|$)/i.test(parent) || /^unknown(?:_|$)/i.test(item)) continue;
        const key = JSON.stringify([family, parent]);
        if (!groups.has(key)) groups.set(key, { family, parent, offers: [] });
        groups.get(key).offers.push({ id: source._id, item, updatedAt: source.updatedAt });
    }
    return [...groups.values()];
}

function readCompleteList(data, spec, parent) {
    if (data?.ok !== true || data.kind !== spec.kind || String(data[spec.parent]) !== parent
        || !Array.isArray(data[spec.list])) return null;
    const rows = data[spec.list];
    for (const meta of [data, data.meta, data.pagination].filter(Boolean)) {
        if (meta.has_more || meta.hasMore || meta.next_cursor || meta.nextCursor || meta.partial || meta.truncated
            || Number(meta.total_pages ?? meta.pages ?? 1) > 1
            || (meta.total != null && Number(meta.total) !== rows.length)) return null;
    }
    const result = new Map();
    for (const row of rows) {
        const id = row?.[spec.id];
        if (typeof id !== 'string' || !id.trim() || result.has(id)) return null;
        if (spec.kind !== 'topup' && (!Number.isInteger(row.stock) || row.stock < 0)) return null;
        result.set(id, row);
    }
    return result;
}

async function checkLinkedCatalog(adapter, group) {
    const spec = catalogs[group.family];
    const { data, status } = await adapter.fetchCatalogPath(spec.path, { [spec.parent]: group.parent }, 'linked_availability');
    const rows = status === 200 && readCompleteList(data, spec, group.parent);
    if (!rows) return { complete: false, blocked: 0 };
    let blocked = 0;
    for (const offer of group.offers) {
        const row = rows.get(offer.item);
        if (row && (spec.kind === 'topup' || row.stock > 0)) continue;
        const state = row ? SOURCE_AVAILABILITY.EXPLICITLY_UNAVAILABLE : SOURCE_AVAILABILITY.MISSING_CONFIRMED;
        const now = new Date();
        const changed = await mongoose.connection.transaction(async session => {
            const source = await ProviderProduct.findOneAndUpdate({ _id: offer.id, updatedAt: offer.updatedAt ?? null }, {
                $set: {
                    sourceAvailability: state,
                    sourceAvailabilityChangedAt: now,
                    sourceAvailabilityReason: row ? 'FAZERCARDS_SOURCE_EXPLICITLY_UNAVAILABLE' : 'FAZERCARDS_SOURCE_MISSING_CONFIRMED',
                    ...(row ? { stock: 0 } : {}),
                },
            }, { new: true, session });
            if (!source) return false;
            await blockLinkedProductsForSource(source, now, session);
            return true;
        });
        if (changed) blocked++;
    }
    return { complete: true, blocked };
}

// WEB-014: say which catalog failed and how, so repeated failures can be traced.
// Only non-secret fields: the client already strips credentials from these.
function describeCheckFailure(group, error) {
    const spec = catalogs[group?.family] || {};
    const detail = {
        family: group?.family ?? null,
        path: spec.path ?? null,
        parent: group?.parent ?? null,
        offers: Array.isArray(group?.offers) ? group.offers.length : 0,
        httpStatus: error?.httpStatus ?? null,
        requestId: error?.requestId ?? null,
        message: String(error?.safeUpstreamMessage || error?.message || '').slice(0, 200) || null,
    };
    try {
        return JSON.stringify(detail);
    } catch {
        return '';
    }
}

// The application's background-job owner runs one catalog per tick; checkout
// shares the client's supplier-wide rate-limit cooldown.
const SWEEP_INTERVAL_MS = 15 * 60_000;
let pending = [];
let adapter;
let nextSweep = 0;
let timer;
let running = false;

async function tick() {
    if (running || !config.providers.fazerCards.enabled || getFazerCardsCooldownRemainingSeconds()) return;
    running = true;
    try {
        if (!pending.length) {
            if (Date.now() < nextSweep) return;
            nextSweep = Date.now() + SWEEP_INTERVAL_MS;
            const provider = await findFazerCardsProvider();
            if (!provider?.isActive) return;
            pending = await loadLinkedCatalogs(provider._id);
            adapter = new FazerCardsAdapter(provider);
        }
        const group = pending.shift();
        if (!group) return;
        try {
            const { complete } = await checkLinkedCatalog(adapter, group);
            if (!complete) console.warn('[FazerCardsAvailability] Incomplete catalog response; availability retained.');
        } catch (error) {
            if (error.code === 'FAZERCARDS_RATE_LIMITED' && !group.retried) pending.push({ ...group, retried: true });
            else console.warn('[FazerCardsAvailability] Catalog check failed:', error.code || error.name, describeCheckFailure(group, error));
        }
    } catch (error) {
        console.warn('[FazerCardsAvailability] Catalog scan failed:', error.code || error.name);
    } finally {
        running = false;
    }
}

function start() {
    if (timer || process.env.NODE_ENV === 'test' || !config.providers.fazerCards.enabled) return;
    timer = setInterval(tick, 5000);
    void tick();
}

function stop() {
    clearInterval(timer);
    timer = null;
}

module.exports = { start, stop, loadLinkedCatalogs, checkLinkedCatalog, describeCheckFailure };
