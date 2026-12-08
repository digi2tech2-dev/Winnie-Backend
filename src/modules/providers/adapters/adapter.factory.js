'use strict';

/**
 * adapter.factory.js
 *
 * Resolves the correct provider adapter for a given Provider document.
 *
 * ─── Lookup priority ──────────────────────────────────────────────────────────
 * 1. provider.adapterType (explicit shared adapter key)
 * 2. provider.slug   (preferred legacy key — URL-safe, e.g. "royal-crown")
 * 3. provider.name   (lowercased, trimmed  — e.g. "royal crown" → found via "royal crown")
 * 4. provider.providerCode
 *
 * Falls back to MockProviderAdapter if no match is found, which is
 * appropriate for development and test environments.
 *
 * ─── Adding a new provider ───────────────────────────────────────────────────
 * 1. Create  src/modules/providers/adapters/<name>.adapter.js
 *            extending BaseProviderAdapter
 * 2. Import it here and add to the registry map below.
 *
 * ─── Registered providers ────────────────────────────────────────────────────
 *   royal-crown  → RoyalCrownAdapter
 *   toros        → TorosfonAdapter
 *   alkasr       → AlkasrVipAdapter
 *   mock         → MockProviderAdapter  (dev / test fallback)
 *
 * ─── Export ───────────────────────────────────────────────────────────────────
 *   getAdapter(provider, adapterOptions?)     — main factory function
 *   getProviderAdapter(provider)              — alias (new canonical name)
 *   registerAdapter(providerName, Class)      — register at runtime (tests)
 */

const { MockProviderAdapter } = require('./mock.adapter');
const { RoyalCrownAdapter } = require('./royalCrown.adapter');
const { TorosfonAdapter } = require('./toros.adapter');
const { BrandOneCardAdapter } = require('./brandOneCard.adapter');
const { AlkasrVipAdapter } = require('./alkasr.adapter');
const { XenaRechargeAdapter } = require('./xenaRecharge.adapter');
const { FazerCardsAdapter } = require('../fazercards/fazercards.adapter');
const { CanonicalB2BAdapter } = require('./canonicalB2B.adapter');
const { LubanPlayAdapter } = require('./lubanPlay.adapter');

// ─── Registry ────────────────────────────────────────────────────────────────
//
// Keys must be lowercase.  Both slug and display-name variants are registered
// so the lookup works regardless of whether provider.slug is set.
//
const registry = new Map([
    // ── Royal Crown ──────────────────────────────────────────────────────────
    ['royal-crown', RoyalCrownAdapter],   // slug
    ['royal crown', RoyalCrownAdapter],   // name (lowercase)
    ['royalcrown', RoyalCrownAdapter],   // compact variant

    // ── Torosfon Store ────────────────────────────────────────────────────────
    ['toros', TorosfonAdapter],  // slug
    ['torosfon', TorosfonAdapter],
    ['torosfon store', TorosfonAdapter],  // full display name
    ['toros-store', TorosfonAdapter],
    ['torosfonstore', TorosfonAdapter],  // compact

    // ── Alkasr VIP ────────────────────────────────────────────────────────────
    ['alkasr', AlkasrVipAdapter],  // slug
    ['alkasr-vip', AlkasrVipAdapter],
    ['alkasr vip', AlkasrVipAdapter],  // display name
    ['alkasrvip', AlkasrVipAdapter],  // compact

    // ── brand1-card (Uses Alkasr Adapter) ─────────────────────────────────────
    ['brand1-card', AlkasrVipAdapter], // slug
    ['brand1 card', AlkasrVipAdapter], // name
    ['brand1card', AlkasrVipAdapter],  // compact

    // ── sultan-card (Uses Alkasr Adapter) ─────────────────────────────────────
    ['sultan-card', AlkasrVipAdapter], // slug
    ['sultan card', AlkasrVipAdapter], // name
    ['sultancard', AlkasrVipAdapter],  // compact

    ['brand-one-card', BrandOneCardAdapter],
    ['brand one card', BrandOneCardAdapter],
    ['brandonecard', BrandOneCardAdapter],

    ['xena-recharge', XenaRechargeAdapter],
    ['xena recharge', XenaRechargeAdapter],
    ['xenarecharge', XenaRechargeAdapter],

    ['fazer-cards', FazerCardsAdapter],
    ['fazercards', FazerCardsAdapter],
    ['fazer cards', FazerCardsAdapter],

    ['luban-play', LubanPlayAdapter],
    ['luban play', LubanPlayAdapter],
    ['lubanplay', LubanPlayAdapter],

    // ── Default test / dev adapter ────────────────────────────────────────────
    ['mock', MockProviderAdapter],
]);

const adapterTypeRegistry = new Map([
    ['canonical-b2b', CanonicalB2BAdapter],
    ['brand-one-card', BrandOneCardAdapter],
    ['luban-play', LubanPlayAdapter],
]);

const unsupportedAdapterTypeError = (adapterType) => {
    const error = new Error(`UNSUPPORTED_PROVIDER: Unsupported adapterType="${adapterType}".`);
    error.code = 'UNSUPPORTED_PROVIDER';
    return error;
};

const resolveAdapterClass = (provider) => {
    const byAdapterType = (provider.adapterType ?? '').toLowerCase().trim();
    if (byAdapterType) {
        const AdapterClass = adapterTypeRegistry.get(byAdapterType);
        if (!AdapterClass) throw unsupportedAdapterTypeError(byAdapterType);
        return AdapterClass;
    }

    const bySlug = (provider.slug ?? '').toLowerCase().trim();
    const byName = (provider.name ?? '').toLowerCase().trim();
    const byCode = (provider.providerCode ?? '').toLowerCase().trim();
    return registry.get(bySlug)
        ?? registry.get(byName)
        ?? registry.get(byCode.replace(/_/g, '-'))
        ?? null;
};

// ─── Factory ─────────────────────────────────────────────────────────────────

/**
 * Get an adapter instance for the given provider document.
 *
 * Lookup order:
 *   1. provider.adapterType (exact match, lowercase)
 *   2. provider.slug  (exact match, lowercase)
 *   3. provider.name  (lowercase, trimmed)
 *   4. provider.providerCode
 *   5. Fallback → MockProviderAdapter
 *
 * @param {Object} provider          - Provider Mongoose document
 * @param {Object} [adapterOptions]  - extra options forwarded to adapter constructor
 *                                     (used in tests to inject mock data / behavior)
 * @returns {BaseProviderAdapter}
 */
const getAdapter = (provider, adapterOptions = {}) => {
    const AdapterClass = resolveAdapterClass(provider) ?? MockProviderAdapter;

    return new AdapterClass(provider, adapterOptions);
};

/**
 * getProviderAdapter — canonical alias for getAdapter.
 * Use this in new code; getAdapter is kept for backward compat with sync.service.js.
 *
 * @throws {Error} 'UNSUPPORTED_PROVIDER' if slug/name is unknown AND strict=true
 *
 * @param {Object}  provider
 * @param {Object}  [options]
 * @param {boolean} [options.strict=false] — throw instead of falling back to mock
 * @returns {BaseProviderAdapter}
 */
const getProviderAdapter = (provider, options = {}) => {
    const bySlug = (provider.slug ?? '').toLowerCase().trim();
    const byName = (provider.name ?? '').toLowerCase().trim();
    const byAdapterType = (provider.adapterType ?? '').toLowerCase().trim();
    const AdapterClass = resolveAdapterClass(provider);

    if (!AdapterClass) {
        if (options.strict) {
            throw new Error(
                `UNSUPPORTED_PROVIDER: No adapter registered for adapterType="${byAdapterType}" / slug="${bySlug}" / name="${byName}".`
            );
        }
        return new MockProviderAdapter(provider, options);
    }

    return new AdapterClass(provider, options);
};

/**
 * Register a new adapter class at runtime.
 * Useful for plugins or test overrides.
 *
 * @param {string}   providerKey   - slug or lowercase name
 * @param {Function} AdapterClass  - must extend BaseProviderAdapter
 */
const registerAdapter = (providerKey, AdapterClass) => {
    registry.set(providerKey.toLowerCase().trim(), AdapterClass);
};

const isBrandOneCardProvider = provider => {
    if (!provider) return false;
    try {
        return resolveAdapterClass(provider) === BrandOneCardAdapter;
    } catch (error) {
        if (error.code !== 'UNSUPPORTED_PROVIDER') throw error;
        return false;
    }
};

module.exports = { getAdapter, getProviderAdapter, registerAdapter, isBrandOneCardProvider };
