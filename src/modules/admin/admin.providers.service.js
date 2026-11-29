'use strict';

/**
 * admin.providers.service.js
 *
 * Admin management of Provider documents.
 * Wraps the provider model with business rules + audit.
 */

const {
    Provider,
    PROVIDER_AUTH_TYPES,
    PROVIDER_INTEGRATION_TYPES,
} = require('../providers/provider.model');
const { PROVIDER_CODES } = require('../providers/provider.constants');
const { getProviderAdapter } = require('../providers/adapters/adapter.factory');
const { NotFoundError, BusinessRuleError } = require('../../shared/errors/AppError');
const { createAuditLog } = require('../audit/audit.service');
const { ADMIN_ACTIONS, ENTITY_TYPES, ACTOR_ROLES } = require('../audit/audit.constants');
const { safeCreateAdminActorNotifications } = require('../notifications/notification.service');
const { hasSecretValue, redactSecretText } = require('../../shared/utils/secretEncryption');
const {
    assertSafeProviderBaseUrl,
    assertCredentialsReenteredForUrlChange,
} = require('../../shared/utils/providerUrlSecurity');

const extractProviderBalanceAmount = (balance) => {
    if (typeof balance === 'number') {
        return balance;
    }

    if (typeof balance === 'string') {
        const parsed = Number(balance.replace(/[^\d.-]/g, ''));
        return Number.isFinite(parsed) ? parsed : NaN;
    }

    if (balance && typeof balance === 'object') {
        const candidateKeys = [
            'balance',
            'Balance',
            'amount',
            'Amount',
            'credit',
            'Credit',
            'funds',
            'Funds',
        ];

        for (const key of candidateKeys) {
            if (balance[key] !== undefined && balance[key] !== null) {
                return extractProviderBalanceAmount(balance[key]);
            }
        }
    }

    return NaN;
};

const normalizeProviderPayload = (data = {}, { applyDefaults = false } = {}) => {
    const hasTokenCredential = hasSecretValue(data.apiToken) || hasSecretValue(data.bearerToken);
    const hasApiKeyCredential = hasSecretValue(data.apiKey);
    const hasUsernamePasswordCredential = hasSecretValue(data.username) || hasSecretValue(data.password);
    const inferredAuthType = hasUsernamePasswordCredential
        ? PROVIDER_AUTH_TYPES.USERNAME_PASSWORD
        : hasTokenCredential
            ? PROVIDER_AUTH_TYPES.BEARER_TOKEN
            : hasApiKeyCredential
                ? PROVIDER_AUTH_TYPES.API_KEY
                : PROVIDER_AUTH_TYPES.NONE;
    const authType = data.authType !== undefined || applyDefaults
        ? String(data.authType || inferredAuthType).toUpperCase()
        : undefined;
    const integrationType = data.integrationType !== undefined || data.providerType !== undefined || applyDefaults
        ? String(data.integrationType || data.providerType || PROVIDER_INTEGRATION_TYPES.API).toUpperCase()
        : undefined;
    const adapterType = data.adapterType !== undefined
        ? (String(data.adapterType || '').trim().toLowerCase() || null)
        : undefined;
    const normalized = {
        ...data,
        slug: data.slug || data.code,
        providerCode: data.providerCode ? String(data.providerCode).toUpperCase() : undefined,
        adapterType,
        integrationType,
        authType,
    };

    if (!normalized.providerCode && String(data.code || data.slug || '').toLowerCase() === 'fazer-cards') {
        normalized.providerCode = PROVIDER_CODES.FAZER_CARDS;
    }
    if (!normalized.providerCode && (adapterType === 'luban-play' || String(data.code || data.slug || '').toLowerCase() === 'luban-play')) {
        normalized.providerCode = PROVIDER_CODES.LUBAN_PLAY;
    }

    if (data.bearerToken !== undefined && data.apiToken === undefined) {
        normalized.apiToken = data.bearerToken;
    }

    delete normalized.code;
    delete normalized.providerType;
    delete normalized.bearerToken;

    if (data.authType !== undefined && authType === PROVIDER_AUTH_TYPES.NONE) {
        delete normalized.apiToken;
        delete normalized.apiKey;
        delete normalized.username;
        delete normalized.password;
    }

    return normalized;
};

// ─── List ──────────────────────────────────────────────────────────────────────

const listProviders = async ({ includeInactive = true } = {}) => {
    const filter = { deletedAt: null };
    if (!includeInactive) filter.isActive = true;
    return Provider.find(filter).sort({ name: 1 });
};

// ─── Get one ──────────────────────────────────────────────────────────────────

const getProviderById = async (id) => {
    const provider = await Provider.findById(id);
    if (!provider) throw new NotFoundError('Provider');
    return provider;
};

// ─── Create ───────────────────────────────────────────────────────────────────

const createProvider = async (data, adminId) => {
    const payload = normalizeProviderPayload(data, { applyDefaults: true });
    payload.baseUrl = await assertSafeProviderBaseUrl(payload.baseUrl);
    const provider = await Provider.create(payload);

    createAuditLog({
        actorId: adminId,
        actorRole: ACTOR_ROLES.ADMIN,
        action: ADMIN_ACTIONS.PROVIDER_CREATED,
        entityType: ENTITY_TYPES.PROVIDER,
        entityId: provider._id,
        metadata: { name: provider.name, slug: provider.slug, baseUrl: provider.baseUrl },
    });

    return provider;
};

// ─── Update ───────────────────────────────────────────────────────────────────

const updateProvider = async (id, data, adminId) => {
    const provider = await Provider.findById(id);
    if (!provider) throw new NotFoundError('Provider');

    const before = provider.toObject();
    const {
        name,
        slug,
        baseUrl,
        apiToken,
        apiKey,
        isActive,
        syncInterval,
        supportedFeatures,
        integrationType,
        authType,
        username,
        password,
        providerCode,
        adapterType,
    } = normalizeProviderPayload(data);

    let safeBaseUrl;
    if (baseUrl !== undefined) {
        safeBaseUrl = await assertSafeProviderBaseUrl(baseUrl);
        if (safeBaseUrl !== provider.baseUrl) {
            assertCredentialsReenteredForUrlChange(provider, { apiToken, apiKey, username, password });
        }
    }

    if (name !== undefined) provider.name = name;
    if (slug !== undefined) provider.slug = slug;
    if (providerCode !== undefined) provider.providerCode = providerCode;
    if (adapterType !== undefined) provider.adapterType = adapterType;
    if (safeBaseUrl !== undefined) provider.baseUrl = safeBaseUrl;
    if (integrationType !== undefined) provider.integrationType = integrationType;
    if (authType !== undefined) provider.authType = authType;
    if (apiToken !== undefined && hasSecretValue(apiToken)) provider.apiToken = apiToken;
    if (apiKey !== undefined && hasSecretValue(apiKey)) provider.apiKey = apiKey;
    if (username !== undefined && hasSecretValue(username)) provider.username = username;
    if (password !== undefined && hasSecretValue(password)) provider.password = password;
    if (isActive !== undefined) provider.isActive = isActive;
    if (syncInterval !== undefined) provider.syncInterval = syncInterval;
    if (supportedFeatures !== undefined) provider.supportedFeatures = supportedFeatures;

    await provider.save();

    createAuditLog({
        actorId: adminId,
        actorRole: ACTOR_ROLES.ADMIN,
        action: ADMIN_ACTIONS.PROVIDER_UPDATED,
        entityType: ENTITY_TYPES.PROVIDER,
        entityId: provider._id,
        metadata: { before, after: provider.toObject() },
    });

    return provider;
};

// ─── Soft Delete ──────────────────────────────────────────────────────────────

const deleteProvider = async (id, adminId) => {
    const provider = await Provider.findById(id);
    if (!provider) throw new NotFoundError('Provider');
    if (provider.deletedAt) throw new BusinessRuleError('Provider is already deleted.', 'ALREADY_DELETED');

    provider.isActive = false;
    provider.deletedAt = new Date();
    await provider.save();

    createAuditLog({
        actorId: adminId,
        actorRole: ACTOR_ROLES.ADMIN,
        action: ADMIN_ACTIONS.PROVIDER_DELETED,
        entityType: ENTITY_TYPES.PROVIDER,
        entityId: provider._id,
        metadata: { name: provider.name },
    });

    return provider;
};

// ─── Toggle Active ────────────────────────────────────────────────────────────

const toggleProvider = async (id, adminId) => {
    const provider = await Provider.findById(id);
    if (!provider) throw new NotFoundError('Provider');

    provider.isActive = !provider.isActive;
    await provider.save();

    createAuditLog({
        actorId: adminId,
        actorRole: ACTOR_ROLES.ADMIN,
        action: ADMIN_ACTIONS.PROVIDER_TOGGLED,
        entityType: ENTITY_TYPES.PROVIDER,
        entityId: provider._id,
        metadata: { name: provider.name, isActive: provider.isActive },
    });

    return provider;
};

// ─── Get Provider Balance ─────────────────────────────────────────────────────

const getProviderBalance = async (id) => {
    const provider = await Provider.findById(id);
    if (!provider) throw new NotFoundError('Provider');
    if (!provider.isActive) throw new BusinessRuleError('Provider is inactive.', 'PROVIDER_INACTIVE');

    const adapter = getProviderAdapter(provider);
    const balance = await adapter.getBalance();

    const balanceAmount = extractProviderBalanceAmount(balance);
    if (Number.isFinite(balanceAmount) && balanceAmount < 10) {
        const utcDay = new Date().toISOString().slice(0, 10);
        void safeCreateAdminActorNotifications({
            title: 'رصيد المورد منخفض',
            message: `رصيد المورد ${provider.name} انخفض إلى ${balanceAmount}. يرجى شحن الرصيد.`,
            type: 'admin',
            priority: 'high',
            route: `/admin/suppliers?providerId=${provider._id.toString()}`,
            entityType: 'provider',
            entityId: provider._id,
            metadata: {
                eventKey: `provider-low-balance:${provider._id.toString()}:${utcDay}`,
                eventType: 'provider_low_balance',
                providerId: provider._id.toString(),
                providerName: provider.name,
                balance: balanceAmount,
                threshold: 10,
                day: utcDay,
            },
        });
    }

    return { provider: provider.name, balance };
};

// ─── Get Provider Products (live from API) ─────────────────────────────────────

const getProviderLiveProducts = async (id) => {
    const provider = await Provider.findById(id);
    if (!provider) throw new NotFoundError('Provider');
    if (!provider.isActive) throw new BusinessRuleError('Provider is inactive.', 'PROVIDER_INACTIVE');

    const adapter = getProviderAdapter(provider);
    const products = await adapter.getProducts();
    return { provider: provider.name, count: products.length, products };
};

// ─── Test Provider Connection ─────────────────────────────────────────────────

/**
 * Ping the provider API to verify credentials and connectivity.
 * Uses getBalance() as a lightweight health-check call.
 * Wraps in a timeout to prevent hanging if the provider is unresponsive.
 */
const testProviderConnection = async (id) => {
    const provider = await Provider.findById(id);
    if (!provider) throw new NotFoundError('Provider');

    const adapter = getProviderAdapter(provider);
    const startTime = Date.now();

    try {
        // Use a 10-second timeout to prevent indefinite hanging
        const timeoutPromise = new Promise((_, reject) =>
            setTimeout(() => reject(new Error('Connection timed out after 10 seconds')), 10000)
        );
        await Promise.race([adapter.getBalance(), timeoutPromise]);

        const latency = Date.now() - startTime;
        return {
            success: true,
            provider: provider.name,
            latencyMs: latency,
            message: `Connection successful (${latency}ms)`,
            testedAt: new Date().toISOString(),
        };
    } catch (err) {
        const latency = Date.now() - startTime;
        return {
            success: false,
            provider: provider.name,
            latencyMs: latency,
            message: redactSecretText(err.message || 'Connection failed'),
            testedAt: new Date().toISOString(),
        };
    }
};

// ─── Get Single Product Price (live from provider API) ────────────────────────

/**
 * Fetch a single product's live price from the provider.
 * Calls getProducts() and filters by externalProductId.
 */
const getProductPrice = async (providerId, externalProductId) => {
    const provider = await Provider.findById(providerId);
    if (!provider) throw new NotFoundError('Provider');
    if (!provider.isActive) throw new BusinessRuleError('Provider is inactive.', 'PROVIDER_INACTIVE');

    const adapter = getProviderAdapter(provider);

    try {
        const products = await adapter.getProducts();
        const product = products.find(
            (p) => String(p.externalProductId) === String(externalProductId)
        );

        if (!product) {
            return {
                found: false,
                provider: provider.name,
                externalProductId,
                rawPrice: null,
                message: 'Product not found in provider catalog',
            };
        }

        return {
            found: true,
            provider: provider.name,
            externalProductId: product.externalProductId,
            rawName: product.rawName,
            rawPrice: product.rawPrice,
            isActive: product.isActive,
        };
    } catch (err) {
        throw new BusinessRuleError(
            `Failed to fetch price from provider: ${redactSecretText(err.message)}`,
            'PROVIDER_API_ERROR'
        );
    }
};

// ─── Check Provider Order (Debug) ─────────────────────────────────────────────

/**
 * Hit the provider adapter's checkOrder() directly and return the result
 * with unified status. Used by the admin debug/testing modal.
 *
 * Error handling / DLQ:
 *   - Network timeouts, 401/403, 404 → graceful failure with HOLD status
 *   - Other errors → re-thrown so the controller returns an error response
 */
const checkProviderOrder = async (id, orderId) => {
    const provider = await Provider.findById(id);
    if (!provider) throw new NotFoundError('Provider');
    if (!provider.isActive) throw new BusinessRuleError('Provider is inactive.', 'PROVIDER_INACTIVE');
    if (!orderId) throw new BusinessRuleError('orderId query parameter is required.', 'MISSING_ORDER_ID');

    const adapter = getProviderAdapter(provider);

    try {
        const result = await adapter.checkOrder(orderId);

        return {
            provider: provider.name,
            orderId,
            ...result,
        };

    } catch (err) {
        const httpStatus = err.statusCode ?? err.response?.status;
        const errMsg = redactSecretText(err.message || 'Unknown error');



        // Determine if this is a DLQ-worthy error (needs manual review)
        const isTimeout = err.code === 'ECONNABORTED' || /timeout/i.test(errMsg);
        const isAuthError = httpStatus === 401 || httpStatus === 403;
        const isNotFound = httpStatus === 404;
        const needsDLQ = isTimeout || isAuthError || isNotFound;

        return {
            provider: provider.name,
            orderId,
            providerOrderId: null,
            providerStatus: null,
            unifiedStatus: 'HOLD',
            rawResponse: { error: errMsg, httpStatus },
            // DLQ metadata — frontend can use this to show a warning
            dlq: needsDLQ,
            dlqReason: isTimeout ? 'TIMEOUT'
                : isAuthError ? 'AUTH_ERROR'
                : isNotFound ? 'ORDER_NOT_FOUND'
                : 'PROVIDER_ERROR',
            errorMessage: errMsg,
        };
    }
};

module.exports = {
    listProviders,
    getProviderById,
    createProvider,
    updateProvider,
    deleteProvider,
    toggleProvider,
    getProviderBalance,
    getProviderLiveProducts,
    testProviderConnection,
    getProductPrice,
    checkProviderOrder,
};
