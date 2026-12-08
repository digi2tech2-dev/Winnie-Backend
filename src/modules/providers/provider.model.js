'use strict';

const mongoose = require('mongoose');
const { PROVIDER_CODES } = require('./provider.constants');
const {
    encryptSecret,
    getProviderCredential,
    hasSecretValue,
} = require('../../shared/utils/secretEncryption');

const CREDENTIAL_FIELDS = ['apiToken', 'apiKey', 'username', 'password'];
const PROVIDER_INTEGRATION_TYPES = Object.freeze({
    API: 'API',
});
const PROVIDER_AUTH_TYPES = Object.freeze({
    NONE: 'NONE',
    API_KEY: 'API_KEY',
    BEARER_TOKEN: 'BEARER_TOKEN',
    USERNAME_PASSWORD: 'USERNAME_PASSWORD',
});
const PROVIDER_ADAPTER_TYPES = Object.freeze({
    CANONICAL_B2B: 'canonical-b2b',
    BRAND_ONE_CARD: 'brand-one-card',
    LUBAN_PLAY: 'luban-play',
});

/**
 * Provider — an external data source that supplies raw product inventory.
 *
 * Layer 1 of the 3-layer architecture:
 *   Provider → ProviderProduct → Product
 *
 * Each provider has its own HTTP API adapter. The sync engine calls the
 * adapter and writes raw data into ProviderProducts. Admins then
 * cherry-pick which raw products to expose as platform Products.
 */
const providerSchema = new mongoose.Schema(
    {
        name: {
            type: String,
            required: [true, 'Provider name is required'],
            trim: true,
            unique: true,
            minlength: [2, 'Provider name must be at least 2 characters'],
            maxlength: [100, 'Provider name cannot exceed 100 characters'],
        },

        /**
         * URL-safe identifier, e.g. "royal-crown".
         * Auto-generated from name if not supplied.
         * Used as adapter registry key.
         */
        slug: {
            type: String,
            trim: true,
            unique: true,
            sparse: true,
            lowercase: true,
        },

        providerCode: {
            type: String,
            enum: Object.values(PROVIDER_CODES),
            uppercase: true,
            trim: true,
            default: null,
            sparse: true,
        },

        /**
         * Optional explicit adapter registry key. Existing providers continue
         * to use their slug/name/providerCode resolution when it is absent.
         */
        adapterType: {
            type: String,
            trim: true,
            lowercase: true,
            enum: Object.values(PROVIDER_ADAPTER_TYPES),
            set: (value) => {
                if (value == null) return null;
                const normalized = String(value).trim().toLowerCase();
                return normalized || null;
            },
            default: null,
        },

        /**
         * Base URL of the provider's API.
         * The adapter uses this as the root for all HTTP calls.
         */
        baseUrl: {
            type: String,
            required: [true, 'baseUrl is required'],
            trim: true,
        },

        /**
         * High-level integration shape. Kept intentionally narrow until
         * provider-specific adapters require more modes.
         */
        integrationType: {
            type: String,
            enum: Object.values(PROVIDER_INTEGRATION_TYPES),
            default: PROVIDER_INTEGRATION_TYPES.API,
            uppercase: true,
            trim: true,
        },

        /**
         * Credential strategy selected by admin quick-create/edit screens.
         * Secrets themselves remain in credential fields and are encrypted.
         */
        authType: {
            type: String,
            enum: Object.values(PROVIDER_AUTH_TYPES),
            default: PROVIDER_AUTH_TYPES.NONE,
            uppercase: true,
            trim: true,
        },

        /**
         * Primary API token / key for this provider.
         * Stored encrypted at rest and never returned by API serializers.
         */
        apiToken: {
            type: String,
            trim: true,
            default: null,
        },

        /**
         * @deprecated — kept for backward compatibility, maps to apiToken.
         */
        apiKey: {
            type: String,
            trim: true,
            default: null,
        },

        /**
         * Optional username for USERNAME_PASSWORD providers.
         * Stored encrypted at rest and never returned by API serializers.
         */
        username: {
            type: String,
            trim: true,
            default: null,
        },

        /**
         * Optional password for USERNAME_PASSWORD providers.
         * Stored encrypted at rest and never returned by API serializers.
         */
        password: {
            type: String,
            trim: true,
            default: null,
        },

        isActive: {
            type: Boolean,
            default: true,
        },

        /**
         * How often (in minutes) the scheduler should sync this provider.
         * 0 = never sync automatically (manual-only).
         */
        syncInterval: {
            type: Number,
            default: 60,
            min: [0, 'syncInterval cannot be negative'],
        },

        /** Timestamp of the last fully successful catalog sync. */
        lastCatalogSyncedAt: {
            type: Date,
            default: null,
        },

        /**
         * List of feature strings this provider supports.
         * Examples: ['placeOrder', 'checkOrder', 'checkOrdersBatch', 'fetchProducts']
         * Used by the adapter factory to validate capabilities before calling.
         */
        supportedFeatures: {
            type: [String],
            default: [],
        },

        /** Soft-delete timestamp. Null = not deleted. */
        deletedAt: {
            type: Date,
            default: null,
        },
    },
    {
        timestamps: true,
    }
);

// ─── Virtuals ──────────────────────────────────────────────────────────────────

/**
 * effectiveToken — resolves apiToken → apiKey for backward compatibility.
 * Always use this in adapters instead of reading either field directly.
 */
providerSchema.virtual('effectiveToken').get(function () {
    return getProviderCredential(this.apiToken || this.apiKey || null);
});

providerSchema.virtual('effectiveUsername').get(function () {
    return getProviderCredential(this.username || null);
});

providerSchema.virtual('effectivePassword').get(function () {
    return getProviderCredential(this.password || null);
});

const addCredentialStatus = (doc, ret) => {
    const hasApiToken = hasSecretValue(doc.apiToken);
    const hasApiKey = hasSecretValue(doc.apiKey);
    const hasUsername = hasSecretValue(doc.username);
    const hasPassword = hasSecretValue(doc.password);

    ret.hasApiToken = hasApiToken;
    ret.hasApiKey = hasApiKey;
    ret.hasUsername = hasUsername;
    ret.hasPassword = hasPassword;
    ret.credentialConfigured = hasApiToken || hasApiKey || hasUsername || hasPassword;
    ret.credentialsConfigured = ret.credentialConfigured;

    delete ret.apiToken;
    delete ret.apiKey;
    delete ret.username;
    delete ret.password;
    delete ret.effectiveToken;
    delete ret.effectiveUsername;
    delete ret.effectivePassword;
    return ret;
};

providerSchema.set('toJSON', {
    virtuals: false,
    versionKey: false,
    transform: addCredentialStatus,
});

providerSchema.set('toObject', {
    virtuals: false,
    versionKey: false,
    transform: addCredentialStatus,
});

// ─── Pre-save: auto-generate slug ───────────────────────────────────────────────

providerSchema.pre('validate', async function enforceUniqueProviderIdentity() {
    if (!this.isNew && !this.isModified('name') && !this.isModified('slug')) return;

    const clauses = [];
    if (this.name) clauses.push({ name: this.name });
    if (this.slug) clauses.push({ slug: this.slug });
    if (!clauses.length) return;

    const existing = await this.constructor.exists({
        _id: { $ne: this._id },
        $or: clauses,
    });

    if (existing) {
        throw new Error('Provider name or slug must be unique');
    }
});

providerSchema.pre('save', function (next) {
    if (!this.slug && this.name) {
        this.slug = this.name
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-+|-+$/g, '');
    }

    for (const field of CREDENTIAL_FIELDS) {
        if (!this.isModified(field)) continue;

        const value = this[field];
        if (!hasSecretValue(value)) {
            this[field] = null;
            continue;
        }

        this[field] = encryptSecret(String(value).trim());
    }

    next();
});

// ─── Indexes ──────────────────────────────────────────────────────────────────

providerSchema.index({ isActive: 1 });

const Provider = mongoose.model('Provider', providerSchema);

module.exports = {
    Provider,
    PROVIDER_ADAPTER_TYPES,
    PROVIDER_AUTH_TYPES,
    PROVIDER_INTEGRATION_TYPES,
};
