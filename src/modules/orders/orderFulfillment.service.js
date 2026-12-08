'use strict';

/**
 * orderFulfillment.service.js
 *
 * Handles the post-payment provider fulfillment lifecycle.
 * Completely decoupled from order.service.js — called after the financial
 * transaction has committed, so no wallet/session logic lives here.
 *
 * Responsibilities:
 *   1. Call provider.placeOrder()      → executeOrder()
 *   2. Atomic idempotent refund        → refundFailedOrder()
 *   3. Process one status update       → processOrderStatusResult()
 *   4. Cron: batch-poll PROCESSING     → pollProcessingOrders()
 *
 * Design contract:
 *   - executeOrder() NEVER throws — returns result object, logs audit.
 *   - refundFailedOrder() is idempotent via transactional order + ledger checks.
 *   - pollProcessingOrders() is idempotent — safe to run 1× per minute.
 */

const mongoose = require('mongoose');
const { Order, ORDER_STATUS, ORDER_PAYMENT_METHODS, MAX_RETRY_COUNT, ORDER_EXECUTION_TYPES } = require('../orders/order.model');
const { getExternalProductId } = require('../products/product.service');
const { ProviderProduct, FULFILLMENT_MODES } = require('../providers/providerProduct.model');
const { PROVIDER_CODES } = require('../providers/provider.constants');
const { getLivePrice } = require('../providers/providerPriceCache');
const { applyLiveProviderPrice } = require('../providers/providerProductSync.service');
const config = require('../../config/config');
const { refundWalletAtomic } = require('../wallet/wallet.service');
const {
    WalletTransaction,
    LEDGER_TRANSACTION_TYPES,
    TRANSACTION_SOURCE_TYPES,
} = require('../wallet/walletTransaction.model');
const { createAuditLog } = require('../audit/audit.service');
const { applyProviderMapping } = require('./orderFields.validator');
const {
    ORDER_ACTIONS,
    WALLET_ACTIONS,
    PROVIDER_ACTIONS,
    ENTITY_TYPES,
    ACTOR_ROLES,
} = require('../audit/audit.constants');
const { toInternalStatus, isTerminal, requiresRefund } = require('../providers/statusMapper');
const { compare } = require('../../shared/utils/decimalPrecision');
const {
    notifyOrderCompleted,
    notifyOrderFailed,
    notifyOrderManualReview,
    notifyOrderRefunded,
} = require('../notifications/notification.events');
const fazerCardsContracts = require('../providers/fazercards/fazercardsContracts');
const { FAZER_CARDS_OUTCOMES, classifyFazerCardsOutcome } = require('../providers/fazercards/fazercardsOutcome.service');
const {
    claimFazerCardsPlacement,
    markFazerCardsPlacementSubmitted,
    markFazerCardsPlacementOutcome,
} = require('../providers/fazercards/fazercardsPlacement.service');
const { storeDeliveredCodesForOrder, sanitizeProviderCodePayload } = require('../providers/fazercards/fazercardsDelivery.service');
const { storeLubanDeliveredCodes } = require('../providers/lubanPlay/lubanPlayDelivery.service');
const xenaService = require('../providers/xena/xena.service');
const {
    XenaConnection,
    XENA_PLACEMENT_LOCK_PHASES,
} = require('../providers/xena/xenaConnection.model');

// ─────────────────────────────────────────────────────────────────────────────
// IDEMPOTENT REFUND
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Atomically refund a failed order exactly once.
 *
 * CROSS-CURRENCY SAFE:
 *   Uses order.usdAmount (the USD truth frozen at order time) and converts
 *   it to the user's CURRENT currency rate before crediting the wallet.
 *
 * The refund marker, wallet credit, and deterministic ledger row are written in
 * one transaction. Existing ledger evidence is authoritative for recovery.
 *
 * @param {Object} order  - Mongoose Order document
 * @returns {Promise<boolean>} true if refund was applied, false if already refunded
 */
const refundFailedOrder = async (order, notificationContext = {}) => {
    // Tamara is a direct external order payment, not wallet top-up. Its
    // cancellation/refund is handled by Tamara settlement reconciliation; a
    // provider failure must never create wallet credit for this order.
    if (order?.paymentMethod !== ORDER_PAYMENT_METHODS.WALLET) return false;

    const session = await mongoose.startSession();
    try {
        session.startTransaction({
            readConcern: { level: 'snapshot' },
            writeConcern: { w: 'majority' },
        });

        const currentOrder = await Order.findById(order._id).session(session);
        if (!currentOrder) {
            await session.abortTransaction();
            return false;
        }
        order = currentOrder;

        // The ledger is the financial source of truth. It lets this path repair
        // stale order flags without issuing another credit, and also protects
        // legacy orders whose refund marker was persisted before a crash.
        const existingRefund = await WalletTransaction.findOne({
            reference: order._id,
            type: 'REFUND',
            semanticType: LEDGER_TRANSACTION_TYPES.ORDER_REFUND,
        }).session(session);
        if (existingRefund) {
            if (!order.refunded || !order.refundedAt) {
                order.refunded = true;
                order.refundedAt = existingRefund.createdAt || new Date();
                await order.save({ session });
            }
            await session.commitTransaction();
            return false;
        }

        // This marker is deliberately written in the SAME transaction as the
        // wallet credit and refund ledger row. No crash window may leave a
        // permanent refunded=true / no-credit state.
        order.refunded = true;
        order.refundedAt = new Date();

        // ── Use the EXACT amounts originally deducted ────────────────────
        // NEVER do a live currency conversion. Exchange rates fluctuate.
        // The user must receive back exactly what was taken from their wallet.
        //
        // Source of truth (frozen at order creation):
        //   walletDeducted   – amount taken from the wallet balance
        //   creditUsedAmount – amount taken from the credit line
        //   chargedAmount    – total (fallback for legacy orders)
        const walletPortion = Number(order.walletDeducted || 0);
        const creditPortion = Number(order.creditUsedAmount || 0);

        // Fallback: if split fields are 0 but chargedAmount exists, use it
        const refundWallet = walletPortion > 0 ? walletPortion : Number(order.chargedAmount || 0);
        const refundCredit = creditPortion;
        const totalRefund = refundWallet + refundCredit;

        if (totalRefund <= 0) {
            throw new Error(`refundFailedOrder: order ${order._id} has 0 refundable amount`);
        }

        await order.save({ session });

        await refundWalletAtomic({
            userId: order.userId,
            walletDeducted: refundWallet,
            creditUsedAmount: refundCredit,
            reference: order._id,
            semanticType: LEDGER_TRANSACTION_TYPES.ORDER_REFUND,
            sourceType: TRANSACTION_SOURCE_TYPES.ORDER,
            sourceId: order._id,
            currency: order.currency || 'USD',
            description: `Auto-refund: provider order ${order.providerOrderId ?? 'N/A'} failed (${totalRefund} ${order.currency || 'USD'})`,
            metadata: {
                orderId: order._id.toString(),
                orderNumber: order.orderNumber,
                providerOrderId: order.providerOrderId,
                walletRefunded: refundWallet,
                creditRefunded: refundCredit,
                totalRefund,
                reason: 'PROVIDER_ORDER_FAILED',
            },
            idempotencyKey: `order:${order._id.toString()}:refund:provider`,
            actorId: order.userId,
            actorRole: ACTOR_ROLES.SYSTEM,
            session,
        });

        await session.commitTransaction();

        // Audit — fire-and-forget, after commit
        createAuditLog({
            actorId: order.userId,
            actorRole: ACTOR_ROLES.SYSTEM,
            action: ORDER_ACTIONS.REFUNDED,
            entityType: ENTITY_TYPES.ORDER,
            entityId: order._id,
            metadata: {
                orderId: order._id.toString(),
                providerOrderId: order.providerOrderId,
                currency: order.currency,
                walletRefunded: refundWallet,
                creditRefunded: refundCredit,
                totalRefund,
                originalChargedAmount: order.chargedAmount,
                originalWalletDeducted: order.walletDeducted,
            },
        });

        createAuditLog({
            actorId: order.userId,
            actorRole: ACTOR_ROLES.SYSTEM,
            action: WALLET_ACTIONS.CREDIT,
            entityType: ENTITY_TYPES.WALLET,
            entityId: order.userId,
            metadata: {
                orderId: order._id.toString(),
                providerOrderId: order.providerOrderId,
                walletRefunded: refundWallet,
                creditRefunded: refundCredit,
                totalRefund,
                currency: order.currency,
                reason: 'PROVIDER_ORDER_FAILED',
            },
        });

        if (notificationContext.suppressNotifications !== true) {
            notifyOrderRefunded(order, {
                refundAmount: totalRefund,
                currency: order.currency,
                source: notificationContext.source || 'provider_failure',
                reason: notificationContext.reason || 'PROVIDER_ORDER_FAILED',
                providerRejected: notificationContext.providerRejected === true,
            });
        }

        return true;

    } catch (err) {
        if (session.inTransaction()) await session.abortTransaction();
        // A duplicate key means a concurrent transaction committed the same
        // deterministic refund first; its wallet mutation committed with it.
        if ([11000, 112, 244, 251].includes(err?.code)) return false;
        throw err;
    } finally {
        try { session.endSession(); } catch (_) { /* already ended */ }
    }
};
const { getProviderAdapter, isBrandOneCardProvider } = require('../providers/adapters/adapter.factory');
const { Provider } = require('../providers/provider.model');
const { Product } = require('../products/product.model');

const _firstPresent = (...values) => values.find((value) => value !== undefined && value !== null && value !== '');

const _plainMapping = (mapping) => {
    if (!mapping) return {};
    if (mapping instanceof Map) return Object.fromEntries(mapping.entries());
    if (typeof mapping.toObject === 'function') return mapping.toObject();
    return mapping;
};

const _extractSingleProviderParamKey = (providerProduct) => {
    const rawParams = providerProduct?.rawPayload?.params
        ?? providerProduct?.rawPayload?.parameters
        ?? providerProduct?.rawPayload?.fields
        ?? [];
    if (!Array.isArray(rawParams) || rawParams.length !== 1) return null;
    const param = rawParams[0];
    return typeof param === 'string'
        ? param
        : (param?.key ?? param?.name ?? param?.id ?? null);
};

const buildProviderParams = (order, product, providerProduct) => {
    const values = order.customerInput?.values ?? {};
    const mapped = applyProviderMapping(values, _plainMapping(product?.providerMapping));

    const singleParamKey = _extractSingleProviderParamKey(providerProduct);
    const fallbackPlayerId = _firstPresent(
        mapped.playerId,
        mapped.player_id,
        mapped.account_id,
        mapped.user_id,
        mapped.uid,
        mapped.userId,
        values.playerId,
        values.player_id,
        values.account_id,
        values.user_id,
        values.uid,
        values.userId,
        singleParamKey ? values[singleParamKey] : undefined,
        ...Object.values(values)
    );

    if (_firstPresent(mapped.playerId) === undefined && fallbackPlayerId !== undefined) {
        mapped.playerId = fallbackPlayerId;
    }

    return mapped;
};

// Luban's top-up endpoint has a named player_id contract.  The generic
// single-field fallback above is useful for legacy providers, but it must not
// reinterpret an unrelated value (for example server_id) as a player ID.
const buildLubanProviderParams = (order, product, providerProduct) => {
    const values = order.customerInput?.values ?? {};
    const mapped = applyProviderMapping(values, _plainMapping(product?.providerMapping));
    if (_firstPresent(mapped.player_id, mapped.playerId) !== undefined) return mapped;

    const explicitFieldKey = _extractSingleProviderParamKey(providerProduct);
    const playerId = _firstPresent(
        mapped.account_id,
        mapped.user_id,
        mapped.uid,
        mapped.userId,
        values.player_id,
        values.playerId,
        values.account_id,
        values.user_id,
        values.uid,
        values.userId,
        explicitFieldKey ? values[explicitFieldKey] : undefined,
    );
    if (playerId !== undefined) mapped.playerId = playerId;
    return mapped;
};

const normalizeProviderCode = (value) => String(value || '').trim().toUpperCase();

const normalizeProviderSlug = (value) => String(value || '').trim().toLowerCase();

const CANONICAL_B2B_ADAPTER_TYPE = 'canonical-b2b';
const LUBAN_PLAY_ADAPTER_TYPE = 'luban-play';
const LUBAN_ATTEMPT_ENDPOINTS = new Set(['createOrder', 'createTopupOrder']);
const LUBAN_ATTEMPT_PHASES = new Set([
    'pre_post_failure',
    'supplier_response_received',
    'post_dispatch_unknown',
]);
const LUBAN_ATTEMPT_CLASSIFICATIONS = new Set([
    'pre_post_failure',
    'supplier_accepted',
    'supplier_response_missing_order_reference',
    'supplier_rejection_definitive',
    'supplier_rejection_unconfirmed',
    'post_dispatch_invalid_response',
    'transport_uncertain',
]);
const LUBAN_NETWORK_ERROR_CODES = new Set([
    'ECONNABORTED',
    'ETIMEDOUT',
    'ECONNRESET',
    'ECONNREFUSED',
    'EHOSTUNREACH',
    'ENETUNREACH',
    'ENOTFOUND',
    'EAI_AGAIN',
]);
const KANZCOINS_PROVIDER_SLUG = 'kanzcoins';
const KANZ_PRICE_REJECTION_HTTP_STATUS = 422;
const KANZ_PRICE_REJECTION_CODE = 114;
const KANZ_PRICE_REFRESH_MAX_ATTEMPTS = 3;
const KANZ_PRICE_REFRESH_DELAYS_MS = [250, 500];

const isCanonicalB2BProvider = (providerDoc = null) => (
    providerDoc?.adapterType === CANONICAL_B2B_ADAPTER_TYPE
);

const isKanzcoinsProvider = (providerDoc = null) => (
    isCanonicalB2BProvider(providerDoc)
    && normalizeProviderSlug(providerDoc?.slug) === KANZCOINS_PROVIDER_SLUG
);

const isKanzPriceChangeRejection = (result = {}, providerDoc = null, order = {}) => (
    isKanzcoinsProvider(providerDoc)
    && order?.source === 'web'
    && order?.priceRecovery?.originalOrderId == null
    && !result?.providerOrderId
    && Number(result?.rawResponse?.httpStatus) === KANZ_PRICE_REJECTION_HTTP_STATUS
    && Number(result?.rawResponse?.code) === KANZ_PRICE_REJECTION_CODE
    && /supplier price changed during final validation|provider has increased the price for this service/i
        .test(String(result?.errorMessage || result?.rawResponse?.message || ''))
);

const waitForKanzCatalogPropagation = (delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs));

/**
 * Kanz returns 422/114 before it creates an upstream order, after scheduling
 * its own catalog update. Re-read its catalog briefly to obtain that newly
 * published price before a single, fresh local checkout is attempted.
 */
const refreshKanzPriceAfterRejection = async ({ order, product, providerProduct, adapter }) => {
    if (!product?.provider || !providerProduct?.externalProductId || typeof adapter?.getProducts !== 'function') {
        return null;
    }

    const observedBeforeRejection = String(providerProduct.rawPrice ?? '');
    for (let attempt = 0; attempt < KANZ_PRICE_REFRESH_MAX_ATTEMPTS; attempt += 1) {
        try {
            const livePrice = await getLivePrice(
                String(product.provider),
                providerProduct.externalProductId,
                adapter,
                { forceRefresh: true }
            );
            if (livePrice != null && compare(String(livePrice), observedBeforeRejection) !== 0) {
                await applyLiveProviderPrice({
                    providerProductId: providerProduct._id,
                    rawPrice: livePrice,
                });
                return String(livePrice);
            }
        } catch (error) {
            // The original rejection remains a normal failed-and-refunded
            // order if Kanz's refreshed catalog cannot be read safely.
            console.warn(
                `[Fulfillment] Kanz price refresh failed for order ${order._id}: ${error.message}`
            );
        }

        const delayMs = KANZ_PRICE_REFRESH_DELAYS_MS[attempt];
        if (delayMs) await waitForKanzCatalogPropagation(delayMs);
    }
    return null;
};

const attemptKanzPriceRecovery = async ({
    order,
    result,
    product,
    providerProduct,
    adapter,
    providerIdempotencyKey,
    auditContext,
    actorId,
    actorRole,
    ipAddress,
    userAgent,
}) => {
    const refreshedProviderPrice = await refreshKanzPriceAfterRejection({
        order,
        product,
        providerProduct,
        adapter,
    });
    if (!refreshedProviderPrice) return null;

    const now = new Date();
    const failedOrder = await Order.findOneAndUpdate({
        _id: order._id,
        status: ORDER_STATUS.PROCESSING,
        providerOrderId: { $in: [null, ''] },
        providerIdempotencyKey: providerIdempotencyKey || order.providerIdempotencyKey,
    }, {
        $set: {
            status: ORDER_STATUS.FAILED,
            ...buildProviderResultUpdate({
                ...result,
                providerErrorCode: 'KANZ_PRICE_REQUOTED',
                providerErrorMessage: 'Kanz updated the supplier price; a replacement checkout is being created.',
            }),
            rejectionReason: 'Supplier price changed; checkout is being repriced automatically.',
            failedAt: now,
            lastCheckedAt: now,
            priceRecovery: {
                state: 'REFRESHED',
                refreshedProviderPrice,
                detectedAt: now,
            },
        },
    }, { new: true });
    if (!failedOrder) return null;

    createAuditLog({
        actorId,
        actorRole,
        ipAddress,
        userAgent,
        action: PROVIDER_ACTIONS.ORDER_PLACE_FAILED,
        entityType: ENTITY_TYPES.ORDER,
        entityId: order._id,
        metadata: {
            orderId: order._id.toString(),
            providerStatus: result.providerStatus,
            reason: 'KANZ_PRICE_REQUOTED',
            refreshedProviderPrice,
        },
    });

    let refundIssued;
    try {
        refundIssued = await refundFailedOrder(failedOrder, {
            source: 'kanz_price_recovery',
            reason: 'KANZ_PRICE_REQUOTED',
            providerRejected: true,
            suppressNotifications: true,
        });
    } catch (error) {
        console.error(`[Fulfillment] Failed to refund Kanz price-change order ${order._id}:`, error.message);
        return null;
    }
    if (!refundIssued) return null;

    try {
        // Lazy require keeps the existing order-service <-> fulfillment-service
        // boundary free of a top-level cycle.
        const { createOrder } = require('./order.service');
        const customerInput = failedOrder.customerInput?.toObject
            ? failedOrder.customerInput.toObject()
            : failedOrder.customerInput;
        const retry = await createOrder({
            userId: failedOrder.userId,
            productId: failedOrder.productId,
            quantity: failedOrder.quantity,
            idempotencyKey: `kanz-price-recovery:${failedOrder._id}`,
            auditContext,
            customerInput,
            provider: adapter,
            source: failedOrder.source,
            apiKeyPrefix: failedOrder.apiKeyPrefix,
            externalOrderId: null,
            priceRecovery: {
                originalOrderId: failedOrder._id,
                attempt: 1,
                refreshedProviderPrice,
            },
            suppressNotifications: true,
        });

        await Order.updateOne({ _id: failedOrder._id }, {
            $set: {
                priceRecovery: {
                    state: 'REPLACED',
                    refreshedProviderPrice,
                    replacementOrderId: retry.order._id,
                    replacedAt: new Date(),
                },
            },
        });

        return {
            order: retry.order,
            placed: false,
            refunded: true,
            replacementOrderId: retry.order._id,
        };
    } catch (error) {
        const insufficientFunds = error?.code === 'INSUFFICIENT_FUNDS';
        await Order.updateOne({ _id: failedOrder._id }, {
            $set: {
                priceRecovery: {
                    state: 'REFUND_ONLY',
                    refreshedProviderPrice,
                    retryErrorCode: error?.code || null,
                    retryFailedAt: new Date(),
                },
                rejectionReason: insufficientFunds
                    ? 'Wallet balance is insufficient at the current supplier price.'
                    : 'The supplier price changed and the replacement checkout could not be created.',
            },
        });
        const notificationOrder = await Order.findById(failedOrder._id);
        notifyOrderFailed(notificationOrder, {
            source: 'kanz_price_recovery',
            reason: insufficientFunds ? 'INSUFFICIENT_FUNDS_CURRENT_PRICE' : 'KANZ_PRICE_RECOVERY_FAILED',
            notifyUser: true,
        });
        return {
            order: notificationOrder,
            placed: false,
            refunded: true,
        };
    }
};

const isLubanPlayProvider = (providerDoc = null, order = {}) => {
    if (normalizeProviderSlug(providerDoc?.adapterType) === LUBAN_PLAY_ADAPTER_TYPE) return true;
    const candidates = [
        providerDoc?.providerCode,
        providerDoc?.slug,
        order?.providerCode,
        order?.productId?.providerCode,
    ].map(normalizeProviderCode).map((value) => value.replace(/[-\s]+/g, '_'));
    return candidates.includes(PROVIDER_CODES.LUBAN_PLAY);
};

const buildLubanProviderIdempotencyKey = (order) => `provider:luban-play:${String(order._id)}`;
const buildLubanClientReference = (order) => `winnie-lp-${String(order._id)}`;
// A placement with no supplier order ID cannot enter the normal polling path.
// Do not let it remain in PROCESSING for the general 24-poll provider window:
// after twelve reference lookups it needs an operator to correlate it safely.
const LUBAN_PLACEMENT_MAX_RECOVERY_ATTEMPTS = 12;

const hasLubanPlacementUncertainty = (order = {}) => (
    order.status === ORDER_STATUS.PROCESSING
    && !order.providerOrderId
    && order.providerStatus === 'PLACEMENT_UNCERTAIN'
    && order.providerIdempotencyKey === buildLubanProviderIdempotencyKey(order)
);

const safeLubanDiagnosticCode = (value) => {
    const normalized = String(value ?? '').trim();
    return /^[A-Za-z0-9_.:-]{1,120}$/.test(normalized) ? normalized : null;
};

const safeLubanHttpStatus = (value) => {
    const status = Number(value);
    return Number.isInteger(status) && status >= 100 && status <= 599 ? status : null;
};

const buildLubanFirstPlacementAttempt = (result = {}, kind) => {
    const provided = result.placementAttemptDiagnostic || {};
    const endpoint = LUBAN_ATTEMPT_ENDPOINTS.has(provided.endpoint)
        ? provided.endpoint
        : kind === 'topup' ? 'createTopupOrder' : 'createOrder';
    const responseClassification = LUBAN_ATTEMPT_CLASSIFICATIONS.has(provided.responseClassification)
        ? provided.responseClassification
        : result.providerOrderId
            ? 'supplier_accepted'
            : result.providerStatus === 'Failed'
                ? 'supplier_rejection_definitive'
                : 'transport_uncertain';
    const dispatchPhase = LUBAN_ATTEMPT_PHASES.has(provided.dispatchPhase)
        ? provided.dispatchPhase
        : responseClassification === 'pre_post_failure'
            ? 'pre_post_failure'
            : responseClassification.startsWith('supplier_')
                ? 'supplier_response_received'
                : 'post_dispatch_unknown';
    const networkErrorCode = String(provided.networkErrorCode || '').toUpperCase();

    return {
        dispatchPhase,
        endpoint,
        httpStatus: safeLubanHttpStatus(provided.httpStatus),
        providerErrorCode: safeLubanDiagnosticCode(provided.providerErrorCode || result.providerErrorCode),
        networkErrorCode: LUBAN_NETWORK_ERROR_CODES.has(networkErrorCode) ? networkErrorCode : null,
        responseClassification,
    };
};

const buildCanonicalProviderIdempotencyKey = (order) => (
    `provider:canonical-b2b:${String(order.orderNumber)}`
);
const buildBrandOneCardPlacementKey = order => `provider:brand-one-card:${String(order._id)}`;
const isBrandOneCardPlacement = order => order.providerIdempotencyKey === buildBrandOneCardPlacementKey(order);
const placementReference = order => String(isBrandOneCardPlacement(order) ? order._id : order.orderNumber);
const findReferencePlacementProvider = order => (
    isBrandOneCardPlacement(order) && order.providerCode
        ? Provider.findOne({ slug: order.providerCode })
        : order.productId?.provider ? Provider.findById(order.productId.provider) : Promise.resolve(null)
);
const supportsReferenceRecovery = (provider, order) => isBrandOneCardPlacement(order)
    ? isBrandOneCardProvider(provider)
    : isCanonicalB2BProvider(provider);

/**
 * A durable Canonical placement claim is deliberately more specific than a
 * providerStatus check. It identifies only an order for which a Canonical
 * POST may already have reached the upstream supplier, including after a
 * process crash. Never let such an order enter a generic failure/refund path.
 */
const hasReferencePlacementUncertainty = (order = {}) => (
    order.status === ORDER_STATUS.PROCESSING
    && !order.providerOrderId
    && order.providerStatus === 'PLACEMENT_UNCERTAIN'
    && (order.providerIdempotencyKey === buildCanonicalProviderIdempotencyKey(order) || isBrandOneCardPlacement(order))
);

const isXenaFulfillmentOrder = (order = {}, providerDoc = null) => {
    const candidates = [
        order.providerCode,
        order.productId?.providerCode,
        providerDoc?.slug,
        providerDoc?.name,
        providerDoc?.providerCode,
    ].map(normalizeProviderSlug);
    return candidates.includes('xena-recharge') || candidates.includes('xena recharge') || candidates.includes('xenarecharge');
};

const buildXenaProviderIdempotencyKey = (orderId) => `provider:xena:${String(orderId)}`;

const buildXenaPlacementStartedPayload = ({ order, providerProduct, mappedCustomerFields, idempotencyKey }) => ({
    action: 'xena_place_order_started',
    endpoint: 'POST /v1/recharges',
    idempotencyKey,
    requestStartedAt: new Date().toISOString(),
    requestSummary: {
        orderId: order._id.toString(),
        orderNumber: order.orderNumber || null,
        providerCode: order.providerCode || null,
        productId: order.productId?._id?.toString?.() || null,
        providerProductId: order.productId?.providerProduct?.toString?.() || null,
        externalProductId: providerProduct?.externalProductId || null,
        amount: order.quantity,
        targetFieldKeys: Object.keys(mappedCustomerFields || {}).filter((key) => ['target_uid', 'account_id'].includes(key)),
    },
});

const claimXenaFulfillmentAttempt = async ({ order, providerProduct, mappedCustomerFields }) => {
    const idempotencyKey = buildXenaProviderIdempotencyKey(order._id);
    const now = new Date();
    const claimed = await Order.findOneAndUpdate(
        {
            _id: order._id,
            status: ORDER_STATUS.PROCESSING,
            providerOrderId: { $in: [null, ''] },
            providerIdempotencyKey: { $in: [null, ''] },
        },
        {
            $set: {
                providerIdempotencyKey: idempotencyKey,
                providerStatus: 'PlacementStarted',
                providerRawResponse: buildXenaPlacementStartedPayload({
                    order,
                    providerProduct,
                    mappedCustomerFields,
                    idempotencyKey,
                }),
                lastCheckedAt: now,
            },
        },
        { new: true }
    );

    if (claimed) return { claimed, idempotencyKey };

    const current = await Order.findById(order._id);
    return { claimed: null, current, idempotencyKey };
};

const XENA_GATE_WAIT_TIMEOUT_MS = 120_000;
const XENA_GATE_WAIT_INTERVAL_MS = 250;

const waitFor = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const xenaPlacementIdentityFilter = (orderId) => ({
    _id: orderId,
    status: ORDER_STATUS.PROCESSING,
    providerOrderId: { $in: [null, ''] },
    providerIdempotencyKey: buildXenaProviderIdempotencyKey(orderId),
    providerCode: 'xena-recharge',
});

const getXenaOrdersProtectedByPlacementGate = async (orders) => {
    const orderById = new Map(orders.map((order) => [String(order._id), order]));
    if (!orderById.size) return new Set();

    const locks = await XenaConnection.find({
        'placementLock.orderId': { $in: [...orderById.keys()] },
        'placementLock.ownerToken': { $type: 'string' },
        'placementLock.phase': {
            $in: [
                XENA_PLACEMENT_LOCK_PHASES.PREFLIGHT,
                XENA_PLACEMENT_LOCK_PHASES.POST_DISPATCHING,
                XENA_PLACEMENT_LOCK_PHASES.POST_AMBIGUOUS,
            ],
        },
    }).select('provider placementLock').lean();

    const now = Date.now();
    const protectedOrderIds = new Set();
    for (const connection of locks) {
        const orderId = String(connection.placementLock.orderId);
        const order = orderById.get(orderId);
        const orderProviderId = order?.productId?.provider;
        if (!order || String(orderProviderId || '') !== String(connection.provider || '')) continue;

        const { phase, expiresAt } = connection.placementLock;
        const activePreflight = phase === XENA_PLACEMENT_LOCK_PHASES.PREFLIGHT
            && expiresAt
            && new Date(expiresAt).getTime() > now;
        if (activePreflight || phase === XENA_PLACEMENT_LOCK_PHASES.POST_DISPATCHING || phase === XENA_PLACEMENT_LOCK_PHASES.POST_AMBIGUOUS) {
            protectedOrderIds.add(orderId);
        }
    }

    return protectedOrderIds;
};

const loadExactXenaPlacementOwner = async ({ provider, lock }) => {
    if (!lock?.orderId || !lock?.ownerToken) return null;
    const ownerOrder = await Order.findById(lock.orderId)
        .populate('productId', 'provider providerCode')
        .catch(() => null);
    const ownerProviderId = ownerOrder?.productId?.provider?._id || ownerOrder?.productId?.provider;
    if (!ownerOrder || !isXenaFulfillmentOrder(ownerOrder, provider) || String(ownerProviderId || '') !== String(provider?._id || '')) {
        return null;
    }
    return ownerOrder;
};

// A local order status is never evidence that an already-dispatched Xena POST
// did not execute. Until an authoritative manual-resolution workflow exists,
// only a trusted persisted Xena recharge id can release POST_AMBIGUOUS.
const xenaOwnerIsDurablyResolved = (ownerOrder) => Boolean(
    typeof ownerOrder?.providerOrderId === 'string' && ownerOrder.providerOrderId.trim()
);

const blockNewXenaPlacementForAmbiguousGate = () => {
    const err = new Error('Xena has an unresolved recharge dispatch and is temporarily unavailable for new placements.');
    err.code = xenaService.XENA_PLACEMENT_GATE_AMBIGUOUS;
    return err;
};

const recoverStaleXenaPostDispatchingLock = async ({ provider, lock }) => {
    const ownerOrder = await loadExactXenaPlacementOwner({ provider, lock });
    if (!ownerOrder) {
        // A malformed/cross-provider lock must never modify an unrelated order
        // or be opened simply because its timestamp elapsed.
        return { released: false, blocked: true };
    }

    if (xenaOwnerIsDurablyResolved(ownerOrder)) {
        const released = await xenaService.releasePlacementGate({
            provider,
            orderId: lock.orderId,
            ownerToken: lock.ownerToken,
            expectedPhase: lock.phase,
        });
        return { released, blocked: !released };
    }

    if (lock.phase === 'POST_AMBIGUOUS') {
        return { released: false, blocked: true };
    }

    // Win the order-state race before fencing the gate. The old worker's
    // post-dispatch persistence uses this same identity filter and therefore
    // cannot resurrect this MANUAL_REVIEW state after this update succeeds.
    const manualReviewOrder = await moveOrderToManualReview(ownerOrder, {
        providerOrderId: null,
        providerStatus: 'Unknown',
        providerIdempotencyKey: buildXenaProviderIdempotencyKey(ownerOrder._id),
        providerErrorCode: xenaService.XENA_STALE_POST_DISPATCHING_LOCK,
        providerErrorMessage: 'Xena recharge dispatch was interrupted and requires manual review.',
        rawResponse: {
            errorCode: xenaService.XENA_STALE_POST_DISPATCHING_LOCK,
            placementLockPhase: lock.phase,
            placementLockExpiredAt: lock.expiresAt || null,
        },
        errorMessage: 'Xena recharge dispatch was interrupted and requires manual review.',
    }, {
        reason: xenaService.XENA_STALE_POST_DISPATCHING_LOCK,
        filter: xenaPlacementIdentityFilter(ownerOrder._id),
    });

    if (!manualReviewOrder) {
        // The owner may have persisted a trusted provider id between our read
        // and CAS. Re-read; only durable resolution can release this exact lock.
        const currentOwner = await loadExactXenaPlacementOwner({ provider, lock });
        if (xenaOwnerIsDurablyResolved(currentOwner)) {
            const released = await xenaService.releasePlacementGate({
                provider,
                orderId: lock.orderId,
                ownerToken: lock.ownerToken,
                expectedPhase: lock.phase,
            });
            return { released, blocked: !released };
        }
        if (currentOwner?.status === ORDER_STATUS.MANUAL_REVIEW) {
            // Recovery may have won the owner CAS before a process died. Finish
            // fencing this exact gate; it must never be released by age alone.
            await xenaService.markPlacementGatePostAmbiguous({
                provider,
                orderId: lock.orderId,
                ownerToken: lock.ownerToken,
            }).catch(() => null);
        }
        return { released: false, blocked: true };
    }

    // Do not release after an uncertain POST. POST_AMBIGUOUS is durable
    // evidence and blocks new Xena placements until the owner is resolved.
    await xenaService.markPlacementGatePostAmbiguous({
        provider,
        orderId: lock.orderId,
        ownerToken: lock.ownerToken,
    });
    return { released: false, blocked: true };
};

const acquireXenaPlacementGateWithWaiting = async ({ order, provider }) => {
    const deadline = Date.now() + XENA_GATE_WAIT_TIMEOUT_MS;

    while (Date.now() < deadline) {
        const gate = await xenaService.acquirePlacementGate({ provider, orderId: order._id.toString() });
        if (gate.acquired) return gate;

        if ((gate.stalePostDispatching || gate.ambiguousPostDispatching) && gate.lock?.ownerToken && gate.lock?.orderId) {
            const recovery = await recoverStaleXenaPostDispatchingLock({ provider, lock: gate.lock });
            if (recovery.released) continue;
            throw blockNewXenaPlacementForAmbiguousGate();
        }

        await waitFor(XENA_GATE_WAIT_INTERVAL_MS);
    }

    const err = new Error('Timed out waiting for the Xena placement gate before recharge dispatch.');
    err.code = xenaService.XENA_PLACEMENT_GATE_BUSY;
    throw err;
};

const isFazerCardsCodeDeliveryOrder = (product = {}, providerProduct = {}) => {
    const safeProduct = product || {};
    const safeProviderProduct = providerProduct || {};
    return normalizeProviderCode(safeProduct.providerCode || safeProviderProduct.providerCode) === PROVIDER_CODES.FAZER_CARDS
        && safeProviderProduct.fulfillmentMode === FULFILLMENT_MODES.CODE_DELIVERY
        && ['GIFTCARDS', 'GAME_KEYS'].includes(String(safeProviderProduct.familyKey || safeProduct.familyKey || '').trim().toUpperCase());
};

const FAZER_CARDS_CONTROLLED_AUTO_FAMILIES = new Set(['TELEGRAM', 'STEAM_TOPUP', 'STEAM_GIFTS', 'MANUAL_SERVICES']);

const isFazerCardsControlledAutoOrder = (product = {}, providerProduct = {}) => {
    const safeProduct = product || {};
    const safeProviderProduct = providerProduct || {};
    const familyKey = String(safeProviderProduct.familyKey || safeProduct.familyKey || '').trim().toUpperCase();
    return normalizeProviderCode(safeProduct.providerCode || safeProviderProduct.providerCode) === PROVIDER_CODES.FAZER_CARDS
        && FAZER_CARDS_CONTROLLED_AUTO_FAMILIES.has(familyKey);
};

const isFazerCardsOrder = (product = {}, providerProduct = {}) => (
    normalizeProviderCode(product?.providerCode || providerProduct?.providerCode) === PROVIDER_CODES.FAZER_CARDS
);

const getCodeDeliveryMaxOrderUsd = () => {
    const max = Number(config.providers.fazerCards.codeDeliveryMaxOrderUsd);
    return Number.isFinite(max) && max > 0 ? max : null;
};

const getFazerCardsMaxOrderUsd = () => {
    const max = Number(config.providers.fazerCards.maxOrderUsd);
    return Number.isFinite(max) && max > 0 ? max : null;
};

const buildCodeDeliveryManualReviewResult = ({
    providerIdempotencyKey,
    providerErrorCode,
    providerErrorMessage,
    providerRequestId = null,
    providerOrderId = null,
    providerStatus = 'Unknown',
    rawResponse = null,
} = {}) => ({
    success: false,
    manualReview: true,
    providerOrderId,
    providerStatus,
    providerRequestId,
    providerIdempotencyKey,
    providerErrorCode,
    providerErrorMessage,
    providerRawResponse: rawResponse,
    rawResponse: sanitizeProviderCodePayload(rawResponse || { errorCode: providerErrorCode, message: providerErrorMessage }),
    errorMessage: providerErrorMessage,
});

const buildCodeDeliveryRejectedResult = ({
    providerIdempotencyKey,
    providerErrorCode,
    providerErrorMessage,
    rawResponse = null,
} = {}) => ({
    success: false,
    providerOrderId: null,
    providerStatus: 'Cancelled',
    providerIdempotencyKey,
    providerErrorCode,
    providerErrorMessage,
    rawResponse: sanitizeProviderCodePayload(rawResponse || { errorCode: providerErrorCode, message: providerErrorMessage }),
    errorMessage: providerErrorMessage,
});

const buildFazerCardsManualReviewResult = buildCodeDeliveryManualReviewResult;
const buildFazerCardsRejectedResult = buildCodeDeliveryRejectedResult;

const getFazerCardsBalance = async (adapter) => {
    if (typeof adapter.getBalance === 'function') return adapter.getBalance();
    if (adapter.client && typeof adapter.client.getBalance === 'function') {
        const response = await adapter.client.getBalance();
        const raw = response?.data || {};
        const balance = raw.balance ?? raw.data?.balance ?? raw.wallet?.balance ?? raw.available_balance;
        return { balance, currency: raw.currency || raw.data?.currency || 'USD', requestId: response?.requestId || null, raw };
    }
    throw new Error('FazerCards balance preflight is unavailable.');
};

const buildFazerCardsParsedOrderResult = ({
    familyKey,
    response,
    providerIdempotencyKey,
    defaultErrorCode,
    defaultErrorMessage,
} = {}) => {
    const data = response?.data || {};
    const parsed = fazerCardsContracts.parseResponseForFamily(familyKey, data);
    const base = {
        success: parsed.status !== fazerCardsContracts.PARSED_STATUSES.FAILED,
        manualReview: parsed.status === fazerCardsContracts.PARSED_STATUSES.MANUAL_REVIEW,
        providerOrderId: parsed.providerOrderId || null,
        providerStatus: parsed.providerStatus,
        providerRequestId: response?.requestId || null,
        providerIdempotencyKey,
        providerErrorCode: parsed.status === fazerCardsContracts.PARSED_STATUSES.MANUAL_REVIEW
            ? (parsed.code || defaultErrorCode)
            : null,
        providerErrorMessage: parsed.warnings?.[0] || null,
        outcome: parsed.outcome || null,
        rawResponse: sanitizeProviderCodePayload(data),
        errorMessage: parsed.warnings?.[0] || null,
    };

    if (parsed.status === fazerCardsContracts.PARSED_STATUSES.PROCESSING) {
        return { ...base, success: true, providerStatus: 'Pending' };
    }
    if (parsed.status === fazerCardsContracts.PARSED_STATUSES.COMPLETED) {
        return { ...base, success: true, providerStatus: 'Completed' };
    }
    if (parsed.status === fazerCardsContracts.PARSED_STATUSES.FAILED) {
        return {
            ...base,
            success: false,
            manualReview: false,
            providerStatus: 'Cancelled',
            providerErrorCode: base.providerErrorCode || defaultErrorCode,
            providerErrorMessage: base.providerErrorMessage || defaultErrorMessage,
            errorMessage: base.errorMessage || defaultErrorMessage,
        };
    }
    return {
        ...base,
        success: false,
        manualReview: true,
        providerErrorCode: base.providerErrorCode || defaultErrorCode,
        providerErrorMessage: base.providerErrorMessage || defaultErrorMessage,
        errorMessage: base.errorMessage || defaultErrorMessage,
    };
};

const placeFazerCardsControlledAutoOrder = async ({
    order,
    product,
    providerProduct,
    adapter,
    mappedCustomerFields = {},
} = {}) => {
    const familyKey = String(providerProduct.familyKey || product.familyKey || '').trim().toUpperCase();
    const contractPayload = fazerCardsContracts.buildPayloadFromContract({
        familyKey,
        providerProduct,
        fields: mappedCustomerFields,
        quantity: order.quantity,
    });
    const telegramKind = familyKey === 'TELEGRAM'
        ? fazerCardsContracts.extractTelegramIdentifiers(providerProduct).kind
        : null;
    const providerIdempotencyKey = order.providerIdempotencyKey || (familyKey === 'TELEGRAM'
        ? `fazercards:telegram-${telegramKind || 'unknown'}:${order._id.toString()}`
        : familyKey === 'STEAM_GIFTS'
            ? `fazercards:steam-gift:${order._id.toString()}`
            : familyKey === 'MANUAL_SERVICES'
                ? `fazercards:manual-service:${order._id.toString()}`
                : `fazercards:steam-topup:${order._id.toString()}`);

    if (product.providerExecutionMode !== fazerCardsContracts.PROVIDER_EXECUTION_MODES.AUTO_PROVIDER) {
        return buildFazerCardsManualReviewResult({
            providerIdempotencyKey,
            providerErrorCode: 'FAZERCARDS_MANUAL_FULFILLMENT_REQUIRED',
            providerErrorMessage: 'Manual fulfillment required because provider execution mode is not AUTO_PROVIDER.',
        });
    }
    if (product.providerExecutionEnabled !== true) {
        return buildFazerCardsManualReviewResult({
            providerIdempotencyKey,
            providerErrorCode: 'FAZERCARDS_PROVIDER_EXECUTION_DISABLED',
            providerErrorMessage: 'FazerCards provider execution is disabled for this product.',
        });
    }
    if (['MISSING_CONFIRMED', 'EXPLICITLY_UNAVAILABLE'].includes(String(providerProduct.sourceAvailability || '').toUpperCase())) {
        return buildFazerCardsManualReviewResult({
            providerIdempotencyKey,
            providerErrorCode: 'FAZERCARDS_SOURCE_UNAVAILABLE',
            providerErrorMessage: providerProduct.sourceAvailabilityReason || 'FazerCards source availability is confirmed unavailable; placement is held for reconciliation.',
        });
    }
    if (product.providerExecutionBlocked === true || providerProduct.executionBlocked === true) {
        return buildFazerCardsManualReviewResult({
            providerIdempotencyKey,
            providerErrorCode: 'FAZERCARDS_PROVIDER_EXECUTION_BLOCKED',
            providerErrorMessage: product.providerBlockReason || providerProduct.blockReason || 'FazerCards provider execution is blocked.',
        });
    }
    if (providerProduct.isSupported !== true) {
        return buildFazerCardsRejectedResult({
            providerIdempotencyKey,
            providerErrorCode: 'FAZERCARDS_PROVIDER_PRODUCT_UNSUPPORTED',
            providerErrorMessage: 'FazerCards ProviderProduct is not marked as supported.',
        });
    }
    if (providerProduct.isBlocked === true) {
        return buildFazerCardsRejectedResult({
            providerIdempotencyKey,
            providerErrorCode: providerProduct.blockReason || 'FAZERCARDS_PROVIDER_PRODUCT_BLOCKED',
            providerErrorMessage: 'FazerCards ProviderProduct is blocked.',
        });
    }
    if (contractPayload.success !== true) {
        return buildFazerCardsRejectedResult({
            providerIdempotencyKey,
            providerErrorCode: contractPayload.code || 'FAZERCARDS_PAYLOAD_INVALID',
            providerErrorMessage: contractPayload.message || 'FazerCards provider payload is invalid.',
            rawResponse: { contract: familyKey, missing: contractPayload.missing || [] },
        });
    }
    if (familyKey === 'TELEGRAM' && telegramKind === 'premium' && Number(order.quantity || 1) !== 1) {
        return buildFazerCardsRejectedResult({
            providerIdempotencyKey,
            providerErrorCode: 'FAZERCARDS_TELEGRAM_PREMIUM_QUANTITY_INVALID',
            providerErrorMessage: 'Telegram Premium orders must use quantity 1.',
        });
    }
    if (familyKey === 'STEAM_TOPUP' && Number(order.quantity || 1) !== 1) {
        return buildFazerCardsRejectedResult({
            providerIdempotencyKey,
            providerErrorCode: 'FAZERCARDS_STEAM_TOPUP_QUANTITY_INVALID',
            providerErrorMessage: 'Steam top-up orders must use quantity 1.',
        });
    }
    if (familyKey === 'STEAM_GIFTS' && Number(order.quantity || 1) !== 1) {
        return buildFazerCardsRejectedResult({
            providerIdempotencyKey,
            providerErrorCode: 'FAZERCARDS_STEAM_GIFT_QUANTITY_INVALID',
            providerErrorMessage: 'Steam Gift orders must use quantity 1.',
        });
    }
    if (config.providers.fazerCards.enabled !== true) {
        return buildFazerCardsManualReviewResult({
            providerIdempotencyKey,
            providerErrorCode: 'FAZERCARDS_DISABLED',
            providerErrorMessage: 'FazerCards integration is disabled.',
            rawResponse: { gate: 'FAZERCARDS_ENABLED' },
        });
    }
    if (config.providers.fazerCards.realOrdersEnabled !== true) {
        return buildFazerCardsManualReviewResult({
            providerIdempotencyKey,
            providerErrorCode: 'FAZERCARDS_REAL_ORDERS_DISABLED',
            providerErrorMessage: 'FazerCards real orders are disabled by global safety gate.',
            rawResponse: { gate: 'FAZERCARDS_REAL_ORDERS_ENABLED' },
        });
    }

    const rawCost = _firstPresent(providerProduct.costPrice, providerProduct.rawPrice);
    const unitCost = Number(rawCost);
    const quantityForCost = familyKey === 'TELEGRAM' && telegramKind === 'stars'
        ? Number(order.quantity || 1)
        : 1;
    const totalProviderCost = Number.isFinite(unitCost) && unitCost > 0
        ? Number((unitCost * quantityForCost).toFixed(6))
        : null;
    if (totalProviderCost === null) {
        return buildFazerCardsRejectedResult({
            providerIdempotencyKey,
            providerErrorCode: 'FAZERCARDS_PROVIDER_PRODUCT_INVALID_COST',
            providerErrorMessage: 'FazerCards ProviderProduct has an invalid cost price.',
        });
    }

    const maxOrderUsd = getFazerCardsMaxOrderUsd();
    if (maxOrderUsd !== null && totalProviderCost > maxOrderUsd) {
        return buildFazerCardsManualReviewResult({
            providerIdempotencyKey,
            providerErrorCode: 'FAZERCARDS_MAX_COST_GUARD',
            providerErrorMessage: 'FazerCards order blocked by max cost guard.',
            rawResponse: { gate: 'FAZERCARDS_MAX_ORDER_USD', totalProviderCost, maxOrderUsd },
        });
    }

    let balanceResult;
    try {
        balanceResult = await getFazerCardsBalance(adapter);
    } catch (err) {
        return buildFazerCardsManualReviewResult({
            providerIdempotencyKey,
            providerRequestId: err.requestId || null,
            providerErrorCode: 'FAZERCARDS_BALANCE_UNKNOWN',
            providerErrorMessage: 'FazerCards balance could not be checked; provider execution requires manual review.',
            rawResponse: err.providerBody || { errorCode: err.code || 'FAZERCARDS_BALANCE_UNKNOWN', message: err.safeUpstreamMessage || err.message },
        });
    }
    const balance = Number(balanceResult?.balance);
    if (!Number.isFinite(balance)) {
        return buildFazerCardsManualReviewResult({
            providerIdempotencyKey,
            providerRequestId: balanceResult?.requestId || null,
            providerErrorCode: 'FAZERCARDS_BALANCE_UNKNOWN',
            providerErrorMessage: 'FazerCards balance response did not include a valid balance.',
            rawResponse: balanceResult?.raw || { balance: balanceResult?.balance ?? null },
        });
    }
    if (balance < totalProviderCost) {
        return buildFazerCardsRejectedResult({
            providerIdempotencyKey,
            providerErrorCode: 'FAZERCARDS_INSUFFICIENT_PROVIDER_BALANCE',
            providerErrorMessage: 'FazerCards balance is insufficient for this order.',
            rawResponse: { gate: 'FAZERCARDS_BALANCE_PREFLIGHT', balance, totalProviderCost },
        });
    }

    let response;
    try {
        const payload = contractPayload.payload;
        if (familyKey === 'TELEGRAM' && telegramKind === 'stars') {
            response = await adapter.client.buyTelegramStars({
                telegram_username: payload.telegram_username,
                quantity: payload.quantity,
                idempotencyKey: providerIdempotencyKey,
            });
        } else if (familyKey === 'TELEGRAM' && telegramKind === 'premium') {
            response = await adapter.client.buyTelegramPremium({
                telegram_username: payload.telegram_username,
                months: payload.months,
                idempotencyKey: providerIdempotencyKey,
            });
        } else if (familyKey === 'STEAM_TOPUP') {
            const check = await adapter.client.checkSteamTopupLogin({ steamLogin: payload.steamLogin });
            const checkData = check?.data || {};
            const canRefill = checkData.can_refill ?? checkData.canRefill ?? checkData.data?.can_refill ?? checkData.data?.canRefill;
            if (checkData.ok === false || canRefill !== true) {
                return buildFazerCardsRejectedResult({
                    providerIdempotencyKey,
                    providerRequestId: check?.requestId || null,
                    providerErrorCode: 'FAZERCARDS_STEAM_LOGIN_CHECK_FAILED',
                    providerErrorMessage: 'Steam login cannot receive a wallet top-up.',
                    rawResponse: sanitizeProviderCodePayload(checkData),
                });
            }
            response = await adapter.client.buySteamTopup({
                steamLogin: payload.steamLogin,
                currency: payload.currency,
                amount: payload.amount,
                idempotencyKey: providerIdempotencyKey,
            });
        } else if (familyKey === 'STEAM_GIFTS') {
            response = await adapter.client.buySteamGift({
                invite_url: payload.invite_url,
                sub_id: payload.sub_id,
                app_id: payload.app_id,
                region: payload.region,
                idempotencyKey: providerIdempotencyKey,
            });
        } else if (familyKey === 'MANUAL_SERVICES') {
            response = await adapter.client.createManualServiceOrder({
                manual_service_id: payload.manual_service_id,
                product_id: payload.product_id,
                fields: payload.fields,
                idempotencyKey: providerIdempotencyKey,
            });
        } else {
            return buildFazerCardsRejectedResult({
                providerIdempotencyKey,
                providerErrorCode: 'FAZERCARDS_UNSUPPORTED_CONTROLLED_FAMILY',
                providerErrorMessage: 'This FazerCards family is not supported for controlled auto execution.',
            });
        }
    } catch (err) {
        const httpStatus = Number(err.httpStatus || err.statusCode || err.response?.status || 0);
        const retryUnsafe = err.code === 'FAZERCARDS_TIMEOUT'
            || err.code === 'FAZERCARDS_NETWORK_ERROR'
            || err.code === 'ECONNABORTED'
            || err.code === 'ETIMEDOUT'
            || httpStatus === 0
            || httpStatus === 429
            || httpStatus >= 500;

        if (retryUnsafe) {
            return buildFazerCardsManualReviewResult({
                providerIdempotencyKey,
                providerRequestId: err.requestId || null,
                providerErrorCode: err.code || 'FAZERCARDS_CONTROLLED_ORDER_UNKNOWN',
                providerErrorMessage: 'FazerCards controlled order outcome is uncertain and requires manual review.',
                rawResponse: err.providerBody || { errorCode: err.code || 'FAZERCARDS_CONTROLLED_ORDER_UNKNOWN', message: err.safeUpstreamMessage || err.message },
            });
        }

        // The public contract does not establish that arbitrary 4xx responses
        // are pre-creation rejections. Hold correlation for review instead of
        // treating an undocumented stock/validation error as refund evidence.
        return buildFazerCardsManualReviewResult({
            providerIdempotencyKey,
            providerRequestId: err.requestId || null,
            providerErrorCode: err.code || 'FAZERCARDS_CONTROLLED_ORDER_UNKNOWN',
            providerErrorMessage: 'FazerCards controlled order outcome is uncertain and requires manual review.',
            rawResponse: err.providerBody || { errorCode: err.code, message: err.safeUpstreamMessage || err.message },
        });
    }

    return buildFazerCardsParsedOrderResult({
        familyKey,
        response,
        providerIdempotencyKey,
        defaultErrorCode: familyKey === 'TELEGRAM'
            ? 'FAZERCARDS_TELEGRAM_ORDER_REVIEW'
            : familyKey === 'STEAM_GIFTS'
                ? 'FAZERCARDS_STEAM_GIFT_ORDER_REVIEW'
                : familyKey === 'MANUAL_SERVICES'
                    ? 'FAZERCARDS_MANUAL_SERVICE_ORDER_REVIEW'
                    : 'FAZERCARDS_STEAM_TOPUP_ORDER_REVIEW',
        defaultErrorMessage: familyKey === 'TELEGRAM'
            ? 'FazerCards Telegram order requires manual review.'
            : familyKey === 'STEAM_GIFTS'
                ? 'FazerCards Steam Gift order requires manual review.'
                : familyKey === 'MANUAL_SERVICES'
                    ? 'FazerCards Manual Service order requires manual review.'
                    : 'FazerCards Steam top-up order requires manual review.',
    });
};

const placeFazerCardsCodeDeliveryOrder = async ({
    order,
    product,
    providerProduct,
    adapter,
    providerDoc = null,
} = {}) => {
    const familyKey = String(providerProduct.familyKey || product.familyKey || '').trim().toUpperCase();
    const providerIdempotencyKey = order.providerIdempotencyKey || `fazercards:code-delivery:${order._id.toString()}`;
    const unitCost = Number(providerProduct.costPrice ?? providerProduct.rawPrice);
    const quantity = Number(order.quantity || 1);
    const totalProviderCost = Number.isFinite(unitCost) && Number.isFinite(quantity)
        ? Number((unitCost * quantity).toFixed(6))
        : null;

    if (product.providerExecutionMode !== fazerCardsContracts.PROVIDER_EXECUTION_MODES.AUTO_PROVIDER) {
        return buildCodeDeliveryManualReviewResult({
            providerIdempotencyKey,
            providerErrorCode: 'FAZERCARDS_MANUAL_FULFILLMENT_REQUIRED',
            providerErrorMessage: 'Manual fulfillment required because provider execution mode is not AUTO_PROVIDER.',
        });
    }
    if (product.providerExecutionEnabled !== true) {
        return buildCodeDeliveryManualReviewResult({
            providerIdempotencyKey,
            providerErrorCode: 'FAZERCARDS_PROVIDER_EXECUTION_DISABLED',
            providerErrorMessage: 'FazerCards provider execution is disabled for this product.',
        });
    }
    if (['MISSING_CONFIRMED', 'EXPLICITLY_UNAVAILABLE'].includes(String(providerProduct.sourceAvailability || '').toUpperCase())) {
        return buildCodeDeliveryManualReviewResult({
            providerIdempotencyKey,
            providerErrorCode: 'FAZERCARDS_SOURCE_UNAVAILABLE',
            providerErrorMessage: providerProduct.sourceAvailabilityReason || 'FazerCards source availability is confirmed unavailable; placement is held for reconciliation.',
        });
    }
    if (product.providerExecutionBlocked === true || providerProduct.executionBlocked === true) {
        return buildCodeDeliveryManualReviewResult({
            providerIdempotencyKey,
            providerErrorCode: 'FAZERCARDS_PROVIDER_EXECUTION_BLOCKED',
            providerErrorMessage: product.providerBlockReason || providerProduct.blockReason || 'FazerCards provider execution is blocked.',
        });
    }
    if (providerProduct.isSupported !== true) {
        return buildCodeDeliveryManualReviewResult({
            providerIdempotencyKey,
            providerErrorCode: 'FAZERCARDS_PROVIDER_PRODUCT_UNSUPPORTED',
            providerErrorMessage: 'FazerCards ProviderProduct is not marked as supported.',
        });
    }
    if (providerProduct.isBlocked === true) {
        return buildCodeDeliveryManualReviewResult({
            providerIdempotencyKey,
            providerErrorCode: providerProduct.blockReason || 'FAZERCARDS_PROVIDER_PRODUCT_BLOCKED',
            providerErrorMessage: 'FazerCards ProviderProduct is blocked.',
        });
    }
    if (config.providers.fazerCards.enabled !== true) {
        return buildCodeDeliveryManualReviewResult({
            providerIdempotencyKey,
            providerErrorCode: 'FAZERCARDS_DISABLED',
            providerErrorMessage: 'FazerCards integration is disabled.',
            rawResponse: { gate: 'FAZERCARDS_ENABLED' },
        });
    }
    if (config.providers.fazerCards.realOrdersEnabled !== true) {
        return buildCodeDeliveryManualReviewResult({
            providerIdempotencyKey,
            providerErrorCode: 'FAZERCARDS_REAL_ORDERS_DISABLED',
            providerErrorMessage: 'FazerCards real orders are disabled by global safety gate.',
            rawResponse: { gate: 'FAZERCARDS_REAL_ORDERS_ENABLED' },
        });
    }
    if (config.providers.fazerCards.codeDeliveryEnabled !== true) {
        return buildCodeDeliveryManualReviewResult({
            providerIdempotencyKey,
            providerErrorCode: 'FAZERCARDS_CODE_DELIVERY_DISABLED',
            providerErrorMessage: 'FazerCards code delivery is disabled by global safety gate.',
            rawResponse: { gate: 'FAZERCARDS_CODE_DELIVERY_ENABLED' },
        });
    }
    if (!Number.isFinite(unitCost) || unitCost <= 0 || totalProviderCost === null) {
        return buildCodeDeliveryRejectedResult({
            providerIdempotencyKey,
            providerErrorCode: 'FAZERCARDS_PROVIDER_PRODUCT_INVALID_COST',
            providerErrorMessage: 'FazerCards ProviderProduct has an invalid cost price.',
        });
    }

    const maxOrderUsd = getCodeDeliveryMaxOrderUsd();
    if (maxOrderUsd !== null && totalProviderCost > maxOrderUsd) {
        return buildCodeDeliveryManualReviewResult({
            providerIdempotencyKey,
            providerErrorCode: 'FAZERCARDS_CODE_DELIVERY_MAX_COST_GUARD',
            providerErrorMessage: 'FazerCards code-delivery order blocked by max cost guard.',
            rawResponse: { gate: 'FAZERCARDS_CODE_DELIVERY_MAX_ORDER_USD', totalProviderCost, maxOrderUsd },
        });
    }

    const contractPayload = fazerCardsContracts.buildPayloadFromContract({
        familyKey,
        providerProduct,
        quantity,
    });
    if (contractPayload.success !== true) {
        return buildCodeDeliveryManualReviewResult({
            providerIdempotencyKey,
            providerErrorCode: contractPayload.code || 'CONTRACT_UNCONFIRMED',
            providerErrorMessage: contractPayload.message || 'FazerCards code-delivery payload contract is not confirmed.',
            rawResponse: {
                contract: familyKey,
                missing: contractPayload.missing || [],
            },
        });
    }

    let balanceResult;
    try {
        balanceResult = await getFazerCardsBalance(adapter);
    } catch (err) {
        return buildCodeDeliveryManualReviewResult({
            providerIdempotencyKey,
            providerRequestId: err.requestId || null,
            providerErrorCode: 'FAZERCARDS_BALANCE_UNKNOWN',
            providerErrorMessage: 'FazerCards balance could not be checked; provider execution requires manual review.',
            rawResponse: err.providerBody || { errorCode: err.code || 'FAZERCARDS_BALANCE_UNKNOWN', message: err.safeUpstreamMessage || err.message },
        });
    }

    const balance = Number(balanceResult?.balance);
    if (!Number.isFinite(balance)) {
        return buildCodeDeliveryManualReviewResult({
            providerIdempotencyKey,
            providerRequestId: balanceResult?.requestId || null,
            providerErrorCode: 'FAZERCARDS_BALANCE_UNKNOWN',
            providerErrorMessage: 'FazerCards balance response did not include a valid balance.',
            rawResponse: balanceResult?.raw || { balance: balanceResult?.balance ?? null },
        });
    }
    if (balance < totalProviderCost) {
        return buildCodeDeliveryRejectedResult({
            providerIdempotencyKey,
            providerErrorCode: 'FAZERCARDS_INSUFFICIENT_PROVIDER_BALANCE',
            providerErrorMessage: 'FazerCards balance is insufficient for this code-delivery order.',
            rawResponse: { gate: 'FAZERCARDS_BALANCE_PREFLIGHT', balance, totalProviderCost },
        });
    }

    let response;
    try {
        if (familyKey === 'GIFTCARDS') {
            const payload = contractPayload.payload;
            response = await adapter.client.createGiftCardOrder({
                categoryId: payload.category_id,
                cardId: payload.card_id,
                quantity: payload.quantity,
                idempotencyKey: providerIdempotencyKey,
            });
        } else {
            const payload = contractPayload.payload;
            response = await adapter.client.createGameKeyOrder({
                gameId: payload.game_id,
                keyId: payload.key_id,
                quantity: payload.quantity,
                idempotencyKey: providerIdempotencyKey,
            });
        }
    } catch (err) {
        const httpStatus = Number(err.httpStatus || err.statusCode || 0);
        const retryUnsafe = err.code === 'FAZERCARDS_TIMEOUT'
            || err.code === 'FAZERCARDS_NETWORK_ERROR'
            || httpStatus === 0
            || httpStatus === 429
            || httpStatus >= 500;

        if (retryUnsafe) {
            return buildCodeDeliveryManualReviewResult({
                providerIdempotencyKey,
                providerRequestId: err.requestId || null,
                providerErrorCode: err.code || 'FAZERCARDS_CODE_DELIVERY_UNKNOWN',
                providerErrorMessage: 'FazerCards code-delivery order outcome is uncertain and requires manual review.',
                rawResponse: err.providerBody || { errorCode: err.code || 'FAZERCARDS_CODE_DELIVERY_UNKNOWN', message: err.safeUpstreamMessage || err.message },
            });
        }

        // No documented 4xx no-order-created contract exists for this family.
        // A response that arrived after submission may still represent an
        // accepted provider order, so it cannot authorize a wallet refund.
        return buildCodeDeliveryManualReviewResult({
            providerIdempotencyKey,
            providerRequestId: err.requestId || null,
            providerErrorCode: err.code || 'FAZERCARDS_CODE_DELIVERY_UNKNOWN',
            providerErrorMessage: 'FazerCards code-delivery order outcome is uncertain and requires manual review.',
            rawResponse: err.providerBody || { errorCode: err.code, message: err.safeUpstreamMessage || err.message },
        });
    }

    const data = response?.data || {};
    const parsed = fazerCardsContracts.parseResponseForFamily(familyKey, data);
    let codeStorage = {
        deliveredCodeCount: 0,
        hasPin: false,
        hasSerial: false,
        storedEncrypted: false,
    };
    if (parsed.status !== fazerCardsContracts.PARSED_STATUSES.FAILED) {
        codeStorage = await storeDeliveredCodesForOrder({
            order,
            providerDoc,
            providerProduct,
            product,
            familyKey,
            rawResponse: data,
        });
    }

    const base = {
        success: parsed.status !== fazerCardsContracts.PARSED_STATUSES.FAILED,
        manualReview: parsed.status === fazerCardsContracts.PARSED_STATUSES.MANUAL_REVIEW,
        providerOrderId: parsed.providerOrderId || null,
        providerStatus: parsed.providerStatus,
        providerRequestId: response?.requestId || null,
        providerIdempotencyKey,
        providerErrorCode: parsed.status === fazerCardsContracts.PARSED_STATUSES.MANUAL_REVIEW ? (parsed.code || 'FAZERCARDS_CODE_DELIVERY_MANUAL_REVIEW') : null,
        providerErrorMessage: parsed.warnings?.[0] || null,
        outcome: parsed.outcome || null,
        rawResponse: {
            ...sanitizeProviderCodePayload(data),
            deliveredCodeCount: codeStorage.deliveredCodeCount,
            storedEncrypted: codeStorage.storedEncrypted,
        },
        errorMessage: parsed.warnings?.[0] || null,
    };

    if (parsed.status === fazerCardsContracts.PARSED_STATUSES.COMPLETED && codeStorage.deliveredCodeCount <= 0) {
        return {
            ...base,
            success: false,
            manualReview: true,
            providerErrorCode: 'FAZERCARDS_CODE_DELIVERY_CODE_MISSING',
            providerErrorMessage: 'Provider response did not contain a recognized code payload.',
            errorMessage: 'Provider response did not contain a recognized code payload.',
        };
    }

    if (parsed.status === fazerCardsContracts.PARSED_STATUSES.PROCESSING) {
        return { ...base, success: true, providerStatus: 'Pending' };
    }

    if (parsed.status === fazerCardsContracts.PARSED_STATUSES.FAILED) {
        return {
            ...base,
            success: false,
            manualReview: false,
            providerStatus: 'Cancelled',
            providerErrorCode: base.providerErrorCode || 'FAZERCARDS_CODE_DELIVERY_ORDER_FAILED',
            providerErrorMessage: base.providerErrorMessage || 'FazerCards code-delivery order failed.',
            errorMessage: base.errorMessage || 'FazerCards code-delivery order failed.',
        };
    }

    if (parsed.status === fazerCardsContracts.PARSED_STATUSES.MANUAL_REVIEW) {
        return {
            ...base,
            success: false,
            manualReview: true,
            providerErrorCode: base.providerErrorCode || 'FAZERCARDS_CODE_DELIVERY_MANUAL_REVIEW',
            providerErrorMessage: base.providerErrorMessage || 'FazerCards code-delivery order requires manual review.',
        };
    }

    return { ...base, success: true, providerStatus: 'Completed' };
};

const buildProviderResultUpdate = (result = {}) => {
    const update = {
        providerOrderId: result.providerOrderId,
        providerStatus: result.providerStatus,
        providerRawResponse: result.rawResponse,
    };

    for (const key of [
        'providerRequestId',
        'providerIdempotencyKey',
        'providerMessage',
        'providerErrorCode',
        'providerErrorMessage',
        'providerTargetSnapshot',
        'retryCount',
    ]) {
        if (result[key] !== undefined) {
            update[key] = result[key];
        }
    }

    return update;
};

const moveOrderToManualReview = async (order, statusResult = {}, { reason = 'PROVIDER_REQUIRES_MANUAL_REVIEW', filter = null } = {}) => {
    const now = new Date();
    const manualReviewOrder = await Order.findOneAndUpdate({ _id: order._id, ...(filter || {}) }, {
        $set: {
            status: ORDER_STATUS.MANUAL_REVIEW,
            ...buildProviderResultUpdate(statusResult),
            rejectionReason: statusResult.errorMessage
                ?? statusResult.providerErrorMessage
                ?? statusResult.rawResponse?.message
                ?? 'Provider order requires manual review',
            lastCheckedAt: now,
        },
    }, { new: true });

    if (!manualReviewOrder) return null;

    createAuditLog({
        actorId: order.userId,
        actorRole: ACTOR_ROLES.SYSTEM,
        action: ORDER_ACTIONS.MANUAL_REVIEW,
        entityType: ENTITY_TYPES.ORDER,
        entityId: order._id,
        metadata: {
            orderId: order._id.toString(),
            providerOrderId: statusResult.providerOrderId ?? order.providerOrderId,
            providerRequestId: statusResult.providerRequestId,
            providerErrorCode: statusResult.providerErrorCode,
            reason,
        },
    });

    notifyOrderManualReview(manualReviewOrder || order, {
        reason: statusResult.providerErrorCode || reason,
    });

    return manualReviewOrder;
};

const claimReferencePlacementAttempt = async (order, brandOneCard, provider) => {
    const referenceId = String(brandOneCard ? order._id : order.orderNumber);
    const providerIdempotencyKey = brandOneCard ? buildBrandOneCardPlacementKey(order) : buildCanonicalProviderIdempotencyKey(order);
    const now = new Date();

    return Order.findOneAndUpdate(
        {
            _id: order._id,
            status: ORDER_STATUS.PROCESSING,
            providerOrderId: { $in: [null, ''] },
            providerIdempotencyKey: { $in: [null, ''] },
        },
        {
            $set: {
                providerIdempotencyKey,
                ...(brandOneCard && provider?.slug ? { providerCode: provider.slug } : {}),
                // Persist the conservative state before POST. If this process
                // stops after dispatch, later work can only reconcile by the
                // stable upstream reference; it must never re-place.
                providerStatus: 'PLACEMENT_UNCERTAIN',
                providerRawResponse: {
                    placement: 'attempt_claimed',
                    referenceId,
                },
                lastCheckedAt: now,
            },
        },
        { new: true }
    );
};

const buildReferenceUncertaintyRawResponse = (order, recovery) => ({
    placement: 'uncertain',
    referenceId: placementReference(order),
    recovery,
    placementDiagnostic: order.providerRawResponse?.placementDiagnostic ?? order.providerRawResponse ?? null,
});

const moveCanonicalUnavailablePlacementToManualReview = async (order, reason, message) => (
    moveOrderToManualReview(order, {
        providerOrderId: null,
        providerStatus: 'PLACEMENT_UNCERTAIN',
        providerIdempotencyKey: order.providerIdempotencyKey || buildCanonicalProviderIdempotencyKey(order),
        providerErrorCode: reason,
        providerErrorMessage: message,
        rawResponse: buildReferenceUncertaintyRawResponse(order, 'provider_unavailable'),
        errorMessage: message,
    }, { reason })
);

/**
 * Reconcile an already-claimed Canonical placement only by orderNumber.
 * This intentionally never calls placeOrder(), so it is safe after any
 * unknown placement outcome or process interruption.
 */
const recoverUncertainPlacementByReference = async (order, adapter, { countRetry = false } = {}) => {
    const referenceId = placementReference(order);
    const defer = async (recovery) => {
        const now = new Date();
        const retryCount = Number(order.retryCount || 0) + (countRetry ? 1 : 0);
        const statusResult = {
            providerOrderId: null,
            providerStatus: 'PLACEMENT_UNCERTAIN',
            providerIdempotencyKey: order.providerIdempotencyKey || buildCanonicalProviderIdempotencyKey(order),
            rawResponse: buildReferenceUncertaintyRawResponse(order, recovery),
            errorMessage: null,
        };

        if (countRetry && retryCount >= MAX_RETRY_COUNT) {
            const reviewOrder = await moveOrderToManualReview(order, {
                ...statusResult,
                retryCount,
            }, { reason: isBrandOneCardPlacement(order) ? 'BRAND_ONE_CARD_PLACEMENT_UNRESOLVED' : 'CANONICAL_B2B_PLACEMENT_UNRESOLVED' });
            return { action: 'manualReview', order: reviewOrder };
        }

        const deferredOrder = await Order.findByIdAndUpdate(order._id, {
            $set: {
                status: ORDER_STATUS.PROCESSING,
                ...buildProviderResultUpdate(statusResult),
                retryCount,
                lastCheckedAt: now,
            },
        }, { new: true });
        return { action: 'pending', order: deferredOrder };
    };

    if (typeof adapter?.checkOrderByReference !== 'function') {
        return defer('unsupported');
    }

    try {
        const result = await adapter.checkOrderByReference(referenceId);
        if (!result?.found || result.providerOrderId === null || result.providerOrderId === undefined || result.providerOrderId === '') {
            return defer('not_found');
        }

        const recoveredOrder = await Order.findByIdAndUpdate(order._id, {
            $set: {
                ...buildProviderResultUpdate(result),
                lastCheckedAt: new Date(),
            },
        }, { new: true });

        // An immediate recovered wait is equivalent to a normal successful
        // placement response: it should not consume a scheduled poll retry.
        if (!countRetry && toInternalStatus(result.providerStatus) === ORDER_STATUS.PROCESSING) {
            return { action: 'pending', order: recoveredOrder };
        }

        const processed = await processOrderStatusResult(recoveredOrder, result);
        return { ...processed, order: await Order.findById(order._id) };
    } catch (_) {
        return defer('lookup_failed');
    }
};

const getLubanOrderKind = (providerProduct = {}) => (
    providerProduct?.rawPayload?.lubanKind === 'topup' ? 'topup' : 'giftcard'
);

const lubanText = (value) => String(value ?? '').trim();

// This is deliberately local, deterministic validation.  It runs before the
// durable dispatch marker and before the adapter can call axios, so a missing
// mapped player ID is recorded as a proven no-dispatch failure rather than an
// ambiguous supplier outcome.  Never include the player ID itself in this
// diagnostic: customerInput remains the controlled source for that value.
const validateLubanPlacementPreflight = ({ order, providerProduct, params, clientReference }) => {
    const raw = providerProduct?.rawPayload || {};
    const kind = raw.lubanKind;
    const quantity = Number(order.quantity);
    const maxQuantity = kind === 'giftcard' ? 50 : kind === 'topup' ? 20 : 0;
    const playerId = params?.player_id ?? params?.playerId;
    const serverId = params?.server_id ?? params?.serverId;
    const diagnostic = {
        phase: 'pre_dispatch_validated',
        kind: kind || null,
        clientReference,
        quantity: Number.isSafeInteger(quantity) ? quantity : null,
        gameId: kind === 'topup' && lubanText(raw.game_id) ? String(raw.game_id) : null,
        packageId: kind === 'topup' && lubanText(raw.package_id) ? String(raw.package_id) : null,
        productId: kind === 'giftcard' && lubanText(raw.product_id) ? String(raw.product_id) : null,
        playerIdPresent: kind === 'topup' ? Boolean(lubanText(playerId)) : null,
        serverIdPresent: kind === 'topup' ? Boolean(lubanText(serverId)) : null,
    };

    let errorMessage = null;
    if (!clientReference) errorMessage = '[LubanPlay] stable client_reference is required';
    else if (!['giftcard', 'topup'].includes(kind)) errorMessage = '[LubanPlay] provider product kind is unsupported';
    else if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > maxQuantity) errorMessage = '[LubanPlay] quantity is outside the documented range';
    else if (kind === 'giftcard' && !diagnostic.productId) errorMessage = '[LubanPlay] product_id is required for gift cards';
    else if (kind === 'topup' && !diagnostic.gameId) errorMessage = '[LubanPlay] game_id is required for game top-ups';
    else if (kind === 'topup' && !diagnostic.packageId) errorMessage = '[LubanPlay] package_id is required for game top-ups';
    else if (kind === 'topup' && !diagnostic.playerIdPresent) errorMessage = '[LubanPlay] player_id is required for game top-ups';

    return errorMessage
        ? { valid: false, errorMessage, diagnostic: { ...diagnostic, phase: 'pre_dispatch_rejected' } }
        : { valid: true, diagnostic };
};

const buildLubanUncertaintyRawResponse = (order, recovery) => ({
    placement: 'uncertain',
    clientReference: buildLubanClientReference(order),
    recovery,
    // Recovery evidence must never replace the original local validation and
    // dispatch marker.  This is essential when a supplier says "not found".
    placementDiagnostic: order.providerRawResponse?.placementDiagnostic
        ?? order.providerRawResponse
        ?? null,
    firstPlacementAttempt: order.providerRawResponse?.firstPlacementAttempt ?? null,
});

const persistLubanFirstPlacementAttempt = async (order, providerProduct, result) => {
    const existing = order.providerRawResponse?.firstPlacementAttempt;
    if (existing) return { order, diagnostic: existing };

    const diagnostic = buildLubanFirstPlacementAttempt(result, getLubanOrderKind(providerProduct));
    const updated = await Order.findOneAndUpdate({
        _id: order._id,
        status: ORDER_STATUS.PROCESSING,
        providerOrderId: { $in: [null, ''] },
        providerIdempotencyKey: order.providerIdempotencyKey || buildLubanProviderIdempotencyKey(order),
        'providerRawResponse.firstPlacementAttempt': { $exists: false },
    }, {
        $set: {
            providerRawResponse: {
                placement: 'first_attempt_recorded',
                clientReference: buildLubanClientReference(order),
                kind: getLubanOrderKind(providerProduct),
                placementDiagnostic: order.providerRawResponse?.placementDiagnostic
                    ?? order.providerRawResponse
                    ?? null,
                firstPlacementAttempt: diagnostic,
            },
            lastCheckedAt: new Date(),
        },
    }, { new: true });

    const persisted = updated || await Order.findById(order._id);
    return {
        order: persisted,
        diagnostic: persisted?.providerRawResponse?.firstPlacementAttempt || diagnostic,
    };
};

const claimLubanPlacementAttempt = async (order, providerProduct, placementDiagnostic) => {
    const providerIdempotencyKey = buildLubanProviderIdempotencyKey(order);
    const clientReference = buildLubanClientReference(order);
    const claimed = await Order.findOneAndUpdate(
        {
            _id: order._id,
            status: ORDER_STATUS.PROCESSING,
            providerOrderId: { $in: [null, ''] },
            providerIdempotencyKey: { $in: [null, ''] },
        },
        {
            $set: {
                providerIdempotencyKey,
                providerStatus: 'PLACEMENT_UNCERTAIN',
                providerRawResponse: {
                    placement: 'pre_dispatch_validated',
                    clientReference,
                    kind: getLubanOrderKind(providerProduct),
                    placementDiagnostic,
                },
                lastCheckedAt: new Date(),
            },
        },
        { new: true }
    );
    return { claimed, current: claimed ? null : await Order.findById(order._id), clientReference, providerIdempotencyKey };
};

// The last durable write before calling the adapter.  A crash after this point
// is intentionally treated as ambiguous, even though it may have occurred
// before bytes reached the supplier; that conservative uncertainty prevents a
// second create request.
const markLubanPlacementDispatching = async (order) => Order.findOneAndUpdate({
    _id: order._id,
    status: ORDER_STATUS.PROCESSING,
    providerOrderId: { $in: [null, ''] },
    providerIdempotencyKey: order.providerIdempotencyKey || buildLubanProviderIdempotencyKey(order),
}, {
    $set: {
        providerStatus: 'PLACEMENT_UNCERTAIN',
        providerRawResponse: {
            placement: 'dispatching',
            clientReference: buildLubanClientReference(order),
            placementDiagnostic: order.providerRawResponse?.placementDiagnostic
                ?? order.providerRawResponse
                ?? null,
        },
        lastCheckedAt: new Date(),
    },
}, { new: true });

const deferLubanPlacementRecovery = async (order, { countRetry = false, recovery = 'lookup_failed', forceManualReview = false } = {}) => {
    const retryCount = Number(order.retryCount || 0) + (countRetry ? 1 : 0);
    const statusResult = {
        providerOrderId: null,
        providerStatus: 'PLACEMENT_UNCERTAIN',
        providerIdempotencyKey: order.providerIdempotencyKey || buildLubanProviderIdempotencyKey(order),
        rawResponse: buildLubanUncertaintyRawResponse(order, recovery),
        errorMessage: null,
    };
    if (forceManualReview || (countRetry && retryCount >= LUBAN_PLACEMENT_MAX_RECOVERY_ATTEMPTS)) {
        const reviewOrder = await moveOrderToManualReview(order, { ...statusResult, retryCount }, {
            reason: 'LUBAN_PLAY_PLACEMENT_UNRESOLVED',
        });
        return { action: 'manualReview', order: reviewOrder };
    }
    const deferred = await Order.findByIdAndUpdate(order._id, {
        $set: {
            status: ORDER_STATUS.PROCESSING,
            ...buildProviderResultUpdate(statusResult),
            retryCount,
            lastCheckedAt: new Date(),
        },
    }, { new: true });
    return { action: 'pending', order: deferred };
};

// Once the durable claim exists, this function is the only automated route:
// query the supplier's documented client_reference; never send a replacement
// create-order request and never issue a refund for an unknown outcome.
const recoverLubanUncertainPlacement = async (order, adapter, providerProduct, { countRetry = false } = {}) => {
    if (typeof adapter?.checkOrderByReference !== 'function') {
        return deferLubanPlacementRecovery(order, { countRetry, recovery: 'unsupported' });
    }
    try {
        const result = await adapter.checkOrderByReference(buildLubanClientReference(order), getLubanOrderKind(providerProduct));
        if (!result?.found || !result.providerOrderId) {
            return deferLubanPlacementRecovery(order, { countRetry, recovery: 'not_found' });
        }
        const recoveredOrder = await Order.findByIdAndUpdate(order._id, {
            $set: {
                ...buildProviderResultUpdate({
                    ...result,
                    rawResponse: {
                        ...(result.rawResponse && typeof result.rawResponse === 'object' ? result.rawResponse : {}),
                        placementDiagnostic: order.providerRawResponse?.placementDiagnostic
                            ?? order.providerRawResponse
                            ?? null,
                        firstPlacementAttempt: order.providerRawResponse?.firstPlacementAttempt ?? null,
                    },
                }),
                lastCheckedAt: new Date(),
            },
        }, { new: true });
        if (!countRetry && toInternalStatus(result.providerStatus) === ORDER_STATUS.PROCESSING) {
            return { action: 'pending', order: recoveredOrder };
        }
        const processed = await processOrderStatusResult(recoveredOrder, result);
        return { ...processed, order: await Order.findById(order._id) };
    } catch (_) {
        return deferLubanPlacementRecovery(order, { countRetry, recovery: 'lookup_failed' });
    }
};

// ─────────────────────────────────────────────────────────────────────────────
// EXECUTE ORDER (called immediately after createOrder commits)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * executeOrder(orderId, provider?, auditContext?)
 *
 * Calls provider.placeOrder(), interprets the result, and updates the Order.
 *
 * Case A: success=true  + Completed  → COMPLETED
 * Case B: success=true  + Pending    → keep PROCESSING, save providerOrderId
 * Case C: success=true  + Cancelled  → CANCELED + refund
 * Case D: success=false              → FAILED + refund
 *
 * If no provider adapter is passed, the function self-resolves it from
 * Product.provider. If that also fails, the order is marked FAILED + refund.
 *
 * This function NEVER throws — all errors are caught, the order is marked
 * FAILED, and a refund is attempted.
 *
 * @param {string|ObjectId} orderId
 * @param {Object|null}     [provider]      - adapter instance (null = self-resolve)
 * @param {Object|null}     [auditContext]
 * @returns {Promise<{ order: Order, placed: boolean, refunded: boolean }>}
 */
const executeOrder = async (orderId, provider = null, auditContext = null) => {
    let activeXenaPlacementGate = null;
    let resolvedProviderDoc = null;
    let releaseXenaPlacementGate = true;
    // ─── TOP-LEVEL CRASH GUARD ─────────────────────────────────────────────
    // Wraps the entire function so ANY crash (parsing, DB, provider resolution)
    // marks the order FAILED + refund instead of leaving it stuck in PROCESSING.
    try {

    const order = await Order.findById(orderId)
        .populate('productId', 'name providerProduct providerMapping provider providerCode providerExecutionEnabled providerExecutionMode providerExecutionBlocked providerBlockReason familyKey fulfillmentMode');
    if (!order) {
        console.error(`[Fulfillment] executeOrder: order ${orderId} not found`);
        return { order: null, placed: false, refunded: false };
    }

    // Guard: only attempt execution once
    if (order.status !== ORDER_STATUS.PROCESSING) {
        return { order, placed: false, refunded: false };
    }

    if (order.providerOrderId) {
        return { order, placed: false, refunded: order.refunded === true };
    }

    // This must run before generic provider resolution. A persisted Canonical
    // claim means an upstream POST may already exist, so an inactive/deleted
    // provider is not evidence of rejection and must never trigger a refund.
    if (hasReferencePlacementUncertainty(order)) {
        const claimedProvider = await findReferencePlacementProvider(order).catch(() => null);

        if (!claimedProvider || !claimedProvider.isActive || !supportsReferenceRecovery(claimedProvider, order)) {
            const reason = !claimedProvider
                ? 'CANONICAL_B2B_PROVIDER_MISSING'
                : !claimedProvider.isActive
                    ? 'CANONICAL_B2B_PROVIDER_INACTIVE'
                    : 'CANONICAL_B2B_PROVIDER_UNAVAILABLE';
            const message = !claimedProvider
                ? 'Canonical B2B provider is no longer available for placement recovery.'
                : !claimedProvider.isActive
                    ? `Canonical B2B provider '${claimedProvider.name}' is inactive; placement requires manual review.`
                    : 'Canonical B2B provider can no longer be used for placement recovery.';
            const reviewOrder = await moveCanonicalUnavailablePlacementToManualReview(order, reason, message);
            return { order: reviewOrder, placed: false, refunded: false };
        }

        try {
            const adapter = provider || getProviderAdapter(claimedProvider);
            const recovery = await recoverUncertainPlacementByReference(order, adapter);
            return {
                order: recovery.order || await Order.findById(orderId),
                placed: false,
                refunded: recovery.order?.refunded === true,
            };
        } catch (_) {
            const reviewOrder = await moveCanonicalUnavailablePlacementToManualReview(
                order,
                'CANONICAL_B2B_PROVIDER_UNAVAILABLE',
                'Canonical B2B provider cannot be used for placement recovery.'
            );
            return { order: reviewOrder, placed: false, refunded: false };
        }
    }

    // A Luban claim is the same financial boundary: it records the stable
    // client_reference before any supplier POST.  On a re-entry, reconcile the
    // documented reference rather than attempting placement again.
    if (hasLubanPlacementUncertainty(order)) {
        const claimedProvider = order.productId?.provider
            ? await Provider.findById(order.productId.provider).catch(() => null)
            : null;
        const claimedProviderProduct = order.productId?.providerProduct
            ? await ProviderProduct.findById(order.productId.providerProduct).select('rawPayload').lean().catch(() => null)
            : null;
        if (!claimedProvider || !claimedProvider.isActive || !isLubanPlayProvider(claimedProvider, order)) {
            const reviewOrder = await moveOrderToManualReview(order, {
                providerOrderId: null,
                providerStatus: 'PLACEMENT_UNCERTAIN',
                providerIdempotencyKey: order.providerIdempotencyKey,
                providerErrorCode: 'LUBAN_PLAY_PLACEMENT_PROVIDER_UNAVAILABLE',
                providerErrorMessage: 'Luban Play is unavailable for placement reconciliation.',
                rawResponse: buildLubanUncertaintyRawResponse(order, 'provider_unavailable'),
            }, { reason: 'LUBAN_PLAY_PLACEMENT_PROVIDER_UNAVAILABLE' });
            return { order: reviewOrder, placed: false, refunded: false };
        }
        const recovery = await recoverLubanUncertainPlacement(
            order,
            provider || getProviderAdapter(claimedProvider),
            claimedProviderProduct
        );
        return { order: recovery.order || await Order.findById(orderId), placed: false, refunded: recovery.order?.refunded === true };
    }

    const actorId = auditContext?.actorId ?? order.userId;
    const actorRole = auditContext?.actorRole ?? ACTOR_ROLES.SYSTEM;
    const ipAddress = auditContext?.ipAddress ?? null;
    const userAgent = auditContext?.userAgent ?? null;

    // ── Self-resolve provider adapter if none was passed ──────────────────
    let resolvedProvider = provider;
    if (!resolvedProvider) {
        try {
            const productProviderId = order.productId?.provider;
            if (!productProviderId) {
                throw new Error('Product has no Provider linked.');
            }
            const providerDoc = await Provider.findById(productProviderId);
            if (!providerDoc) {
                throw new Error(`Provider ${productProviderId} not found in DB.`);
            }
            if (!providerDoc.isActive) {
                throw new Error(`Provider '${providerDoc.name}' is inactive.`);
            }
            resolvedProviderDoc = providerDoc;
            resolvedProvider = getProviderAdapter(providerDoc);
        } catch (resolveErr) {
            console.error(`[Fulfillment] Provider resolution failed for order ${orderId}:`, resolveErr.message);

            // Mark FAILED with clear diagnostic message
            const now = new Date();
            await Order.findByIdAndUpdate(orderId, {
                $set: {
                    status: ORDER_STATUS.FAILED,
                    providerStatus: 'Cancelled',
                    providerRawResponse: { error: resolveErr.message },
                    rejectionReason: resolveErr.message,
                    failedAt: now,
                    lastCheckedAt: now,
                },
            });

            createAuditLog({
                actorId, actorRole, ipAddress, userAgent,
                action: ORDER_ACTIONS.FAILED,
                entityType: ENTITY_TYPES.ORDER,
                entityId: orderId,
                metadata: { orderId: orderId.toString(), reason: 'PROVIDER_RESOLUTION_FAILED', error: resolveErr.message },
            });

            // Refund the user
            let refundIssued = false;
            try {
                const freshOrder = await Order.findById(orderId);
                refundIssued = await refundFailedOrder(freshOrder, {
                    source: 'provider_resolution_failed',
                    reason: 'PROVIDER_RESOLUTION_FAILED',
                });
                notifyOrderFailed(freshOrder, {
                    source: 'provider_resolution_failed',
                    reason: 'PROVIDER_RESOLUTION_FAILED',
                    notifyUser: !(refundIssued || freshOrder?.refunded === true),
                });
            } catch (refundErr) {
                console.error(`[Fulfillment] Refund FAILED for order ${orderId}:`, refundErr.message);
            }

            return { order: await Order.findById(orderId), placed: false, refunded: refundIssued };
        }
    } else if (resolvedProvider.provider) {
        resolvedProviderDoc = resolvedProvider.provider;
    }

    // Test callers can inject an adapter directly. Canonical behavior must
    // still be selected from the persisted Provider relationship, never from
    // an adapter name, slug, or providerCode.
    if (!resolvedProviderDoc && order.productId?.provider) {
        resolvedProviderDoc = await Provider.findById(order.productId.provider).catch(() => null);
    }

    // ── Resolve externalProductId via the 3-layer chain ─────────────────────
    // Order → Platform Product → ProviderProduct → externalProductId
    let externalProductId = null;
    let providerProduct = null;
    try {
        if (order.productId?.providerProduct) {
            providerProduct = await ProviderProduct.findById(order.productId.providerProduct)
                .select('externalProductId rawPayload providerCode familyKey category categoryName offerId offerName fulfillmentMode supportLevel executionBlocked isSupported isBlocked blockReason requiredFields costPrice rawPrice currency stock minQty maxQty isActive available sourceAvailability sourceAvailabilityReason')
                .lean();
            externalProductId = providerProduct?.externalProductId ?? null;
        }
        if (order.productId?._id) {
            externalProductId = externalProductId ?? await getExternalProductId(order.productId._id);
        }
    } catch (_) { /* non-fatal — fallback to productId below */ }

    // ── Build provider params from customerInput.values + providerMapping ───────
    // Convert internal field keys → provider-expected parameter names.
    // Falls back to identity mapping when no providerMapping is defined.
    const genericMappedCustomerFields = buildProviderParams(order, order.productId, providerProduct);
    const stableOrderUuid = order.idempotencyKey || order._id.toString();
    const isXenaOrder = isXenaFulfillmentOrder(order, resolvedProviderDoc);
    const isBrandOneCard = isBrandOneCardProvider(resolvedProviderDoc);
    const usesReferenceRecovery = isCanonicalB2BProvider(resolvedProviderDoc) || isBrandOneCard;
    const isFazerOrder = isFazerCardsOrder(order.productId, providerProduct);
    const isLubanOrder = isLubanPlayProvider(resolvedProviderDoc, order);
    const mappedCustomerFields = isLubanOrder
        ? buildLubanProviderParams(order, order.productId, providerProduct)
        : genericMappedCustomerFields;

    if (isXenaOrder) {
        const claim = await claimXenaFulfillmentAttempt({
            order,
            providerProduct,
            mappedCustomerFields,
        });
        if (!claim.claimed) {
            return {
                order: claim.current || await Order.findById(orderId),
                placed: false,
                refunded: claim.current?.refunded === true,
            };
        }

        // The local order claim is intentionally acquired first. The durable
        // provider gate then serializes every Xena preflight and dispatch across
        // orders and processes without changing any other provider flow.
        activeXenaPlacementGate = await acquireXenaPlacementGateWithWaiting({
            order,
            provider: resolvedProviderDoc,
        });
    }

    // A persisted Canonical claim means a POST may already have reached the
    // upstream provider. Reconcile only by the stable orderNumber reference;
    // never issue a replacement placement request.
    if (usesReferenceRecovery && (order.providerStatus === 'PLACEMENT_UNCERTAIN' || order.providerIdempotencyKey)) {
        const recovery = await recoverUncertainPlacementByReference(order, resolvedProvider);
        return {
            order: recovery.order || await Order.findById(orderId),
            placed: false,
            refunded: recovery.order?.refunded === true,
        };
    }

    let referencePlacementClaim = null;
    if (usesReferenceRecovery) {
        referencePlacementClaim = await claimReferencePlacementAttempt(order, isBrandOneCard, resolvedProviderDoc);
        if (!referencePlacementClaim) {
            const currentOrder = await Order.findById(orderId);
            if (currentOrder?.status === ORDER_STATUS.PROCESSING &&
                !currentOrder.providerOrderId &&
                (currentOrder.providerStatus === 'PLACEMENT_UNCERTAIN' || currentOrder.providerIdempotencyKey)) {
                const recovery = await recoverUncertainPlacementByReference(currentOrder, resolvedProvider);
                return {
                    order: recovery.order || await Order.findById(orderId),
                    placed: false,
                    refunded: recovery.order?.refunded === true,
                };
            }
            return { order: currentOrder, placed: false, refunded: currentOrder?.refunded === true };
        }
    }

    let lubanPlacementClaim = null;
    let lubanPreDispatchResult = null;
    let lubanPreflight = null;
    if (isLubanOrder) {
        const clientReference = buildLubanClientReference(order);
        lubanPreflight = validateLubanPlacementPreflight({
            order,
            providerProduct,
            params: mappedCustomerFields,
            clientReference,
        });
        if (!lubanPreflight.valid) {
            // This was rejected before the durable dispatch marker and before
            // adapter invocation, so no supplier create request was attempted.
            lubanPreDispatchResult = {
                success: false,
                providerOrderId: null,
                providerStatus: 'Failed',
                providerIdempotencyKey: null,
                providerErrorCode: 'LUBAN_PLAY_PRE_DISPATCH_VALIDATION',
                providerErrorMessage: lubanPreflight.errorMessage,
                rawResponse: {
                    placement: 'pre_dispatch_rejected',
                    clientReference,
                    placementDiagnostic: lubanPreflight.diagnostic,
                    firstPlacementAttempt: {
                        dispatchPhase: 'pre_post_failure',
                        endpoint: getLubanOrderKind(providerProduct) === 'topup' ? 'createTopupOrder' : 'createOrder',
                        httpStatus: null,
                        providerErrorCode: 'LUBAN_PLAY_PRE_DISPATCH_VALIDATION',
                        networkErrorCode: null,
                        responseClassification: 'pre_post_failure',
                    },
                },
                errorMessage: lubanPreflight.errorMessage,
            };
        }
    }

    if (isLubanOrder && !lubanPreDispatchResult) {
        lubanPlacementClaim = await claimLubanPlacementAttempt(order, providerProduct, lubanPreflight.diagnostic);
        if (!lubanPlacementClaim.claimed) {
            const current = lubanPlacementClaim.current;
            if (current && hasLubanPlacementUncertainty(current)) {
                const recovery = await recoverLubanUncertainPlacement(current, resolvedProvider, providerProduct);
                return { order: recovery.order || await Order.findById(orderId), placed: false, refunded: recovery.order?.refunded === true };
            }
            return { order: current || await Order.findById(orderId), placed: false, refunded: current?.refunded === true };
        }
    }

    // Persist ownership before the external side effect. A process crash after
    // this point leaves a durable correlation record and is held for review;
    // it must never be retried with a fresh idempotency key.
    let fazerCardsPlacementClaim = null;
    if (isFazerOrder) {
        fazerCardsPlacementClaim = await claimFazerCardsPlacement({
            order,
            family: providerProduct?.familyKey || order.productId?.familyKey,
        });
        if (!fazerCardsPlacementClaim.claimed) {
            const current = fazerCardsPlacementClaim.current;
            // Another worker may still be persisting the same placement. Do not
            // overwrite its PROCESSING transition; the durable claim itself
            // prevents a second POST. A later recovery action can escalate a
            // stale claim without racing the active owner.
            return { order: current || await Order.findById(orderId), placed: false, refunded: false };
        }
    }

    // ── Call the provider ──────────────────────────────────────────────────────
    let result = lubanPreDispatchResult;
    try {
        if (result) {
            // A pre-dispatch Luban rejection is already fully classified.
            // Do not invoke any provider adapter method.
        } else {
        if (fazerCardsPlacementClaim) {
            const submitted = await markFazerCardsPlacementSubmitted({
                orderId: order._id,
                ownerToken: fazerCardsPlacementClaim.ownerToken,
            });
            if (!submitted) return { order: await Order.findById(orderId), placed: false, refunded: false };
        }
        const useFazerCardsCodeDelivery = isFazerCardsCodeDeliveryOrder(order.productId, providerProduct);
        const useFazerCardsControlledAuto = isFazerCardsControlledAutoOrder(order.productId, providerProduct);
        if (useFazerCardsCodeDelivery) {
            result = await placeFazerCardsCodeDeliveryOrder({
                order,
                product: order.productId,
                providerProduct,
                adapter: resolvedProvider,
            });
        } else if (useFazerCardsControlledAuto) {
            result = await placeFazerCardsControlledAutoOrder({
                order,
                product: order.productId,
                providerProduct,
                adapter: resolvedProvider,
                mappedCustomerFields,
            });
        } else {
        if (!externalProductId) {
            const missingExternalIdError = new Error('Provider product externalProductId is missing');
            missingExternalIdError.providerBody = {
                error: missingExternalIdError.message,
                productId: order.productId?._id?.toString?.() ?? null,
                providerProductId: order.productId?.providerProduct?.toString?.() ?? null,
            };
            throw missingExternalIdError;
        }

        const placementParams = {
            productId: String(externalProductId),
            externalProductId: String(externalProductId),
            amount: order.quantity,
            quantity: order.quantity,
            localOrderId: order._id.toString(),
            orderId: order._id.toString(),
            orderNumber: order.orderNumber,
            referenceId: stableOrderUuid,
            idempotencyKey: order.idempotencyKey ?? null,
            orderUuid: stableOrderUuid,
            order_uuid: stableOrderUuid,
            params: mappedCustomerFields,
            product: order.productId,
            providerProduct,
            ...mappedCustomerFields,
        };
        if (isXenaOrder) placementParams.xenaPlacementGate = activeXenaPlacementGate;
        if (isLubanOrder) placementParams.lubanClientReference = lubanPlacementClaim.clientReference;

        if (isLubanOrder) {
            const dispatching = await markLubanPlacementDispatching(lubanPlacementClaim.claimed);
            if (!dispatching) return { order: await Order.findById(orderId), placed: false, refunded: false };
            lubanPlacementClaim.claimed = dispatching;
            console.log(`[Fulfillment] Dispatching Luban Play order ${orderId} after pre-dispatch validation.`);
        } else {
            console.log(`[Fulfillment] Placing order ${orderId} with provider…`);
        }

        result = usesReferenceRecovery
            ? await resolvedProvider.placeOrder({
                externalProductId: String(externalProductId),
                quantity: order.quantity,
                referenceId: placementReference(referencePlacementClaim),
                params: isBrandOneCard
                    ? applyProviderMapping(order.customerInput?.values || {}, _plainMapping(order.productId?.providerMapping))
                    : mappedCustomerFields,
                ...(isBrandOneCard ? { providerProduct } : {}),
            })
            : await resolvedProvider.placeOrder(placementParams);
        }
        }
    } catch (err) {
        if (usesReferenceRecovery) {
            // A thrown placement error has an unknown remote outcome.
            // Keep diagnostics intentionally small and never retain request data.
            result = {
                success: true,
                providerOrderId: null,
                providerStatus: 'PLACEMENT_UNCERTAIN',
                unifiedStatus: 'PENDING',
                referenceId: placementReference(referencePlacementClaim || order),
                rawResponse: {
                    placement: 'uncertain',
                    referenceId: placementReference(referencePlacementClaim || order),
                    transportCode: typeof err?.code === 'string' ? err.code : null,
                    httpStatus: Number(err?.response?.status ?? err?.statusCode) || null,
                },
                errorMessage: null,
            };
        } else if (isXenaOrder && activeXenaPlacementGate?.phase === 'POST_DISPATCHING') {
            // The durable marker was written immediately before the POST. Any
            // subsequent throw has an ambiguous remote outcome and must not be
            // converted into a retry or refund.
            result = {
                success: false,
                manualReview: true,
                providerOrderId: null,
                providerStatus: 'Unknown',
                providerIdempotencyKey: activeXenaPlacementGate.orderId
                    ? buildXenaProviderIdempotencyKey(activeXenaPlacementGate.orderId)
                    : null,
                providerErrorCode: 'XENA_RECHARGE_UNKNOWN',
                providerErrorMessage: 'Xena recharge outcome is uncertain and requires manual review.',
                rawResponse: {
                    errorCode: 'XENA_RECHARGE_UNKNOWN',
                    placementLockPhase: activeXenaPlacementGate.phase,
                },
                errorMessage: 'Xena recharge outcome is uncertain and requires manual review.',
            };
        } else if (isFazerOrder) {
            // FazerCards' HTTP rejection contract is not sufficiently documented
            // to prove no upstream order exists. Preserve the stable claim and
            // require correlation instead of refunding or retrying blindly.
            result = buildFazerCardsManualReviewResult({
                providerIdempotencyKey: fazerCardsPlacementClaim?.providerIdempotencyKey || order.providerIdempotencyKey,
                providerErrorCode: err.code || 'FAZERCARDS_PLACEMENT_UNKNOWN',
                providerErrorMessage: 'FazerCards placement outcome is uncertain and requires reconciliation.',
                rawResponse: err.providerBody || { httpStatus: Number(err.response?.status || err.statusCode || 0) || null, code: err.code || null },
            });
        } else {
        // Classify the error: transient (network/timeout) vs hard rejection.
        //
        // TRANSIENT → keep PROCESSING so the cron can retry later.
        //   Refunding immediately on a network blip would cause a double-loss:
        //   the provider may have already accepted and queued the order.
        //
        // HARD FAILURE → order cannot proceed → mark FAILED + refund.
        const isTransient =
            err.code === 'ECONNABORTED'  ||
            err.code === 'ETIMEDOUT'     ||
            err.code === 'ECONNRESET'    ||
            err.code === 'ENOTFOUND'     ||
            err.response?.status === 503 ||
            err.response?.status === 504 ||
            String(err.message ?? '').toLowerCase().includes('timeout');

        if (isTransient) {
            console.warn(`[Fulfillment] Transient error placing order ${orderId} — leaving PROCESSING for cron retry:`, err.message);
            // Return a synthetic "still pending" result — DO NOT refund.
            result = {
                success: false,
                providerOrderId: null,
                providerStatus: 'Pending',         // → stays PROCESSING
                rawResponse: { message: err.message, isTransient: true },
                errorMessage: err.message,
            };
        } else {
            // Hard failure: provider explicitly rejected or gave an unexpected error.
            result = {
                success: false,
                providerOrderId: null,
                providerStatus: 'Cancelled',
                rawResponse: err.providerBody ?? { message: err.message },
                errorMessage: err.message,
            };
        }
        }
    }

    if (isLubanOrder && lubanPlacementClaim?.claimed && result) {
        const firstAttempt = await persistLubanFirstPlacementAttempt(
            lubanPlacementClaim.claimed,
            providerProduct,
            result
        );
        lubanPlacementClaim.claimed = firstAttempt.order || lubanPlacementClaim.claimed;
        // Keep the original field-mapping diagnostic with every final result;
        // supplier responses and later recovery must not erase it.
        result = {
            ...result,
            rawResponse: {
                ...(result.rawResponse && typeof result.rawResponse === 'object' ? result.rawResponse : {}),
                placementDiagnostic: lubanPlacementClaim.claimed?.providerRawResponse?.placementDiagnostic
                    ?? lubanPlacementClaim.claimed?.providerRawResponse
                    ?? null,
                firstPlacementAttempt: firstAttempt.diagnostic,
            },
        };
    }

    if (isFazerOrder && result?.success === false && result?.manualReview !== true && !result?.providerOrderId &&
        /^FAZERCARDS_HTTP_/.test(String(result?.providerErrorCode || ''))) {
        // The adapter normalized a transport-level 4xx before this layer saw
        // it. Without a provider order id or documented no-order proof it is
        // still an ambiguous placement, never an automatic-refund outcome.
        result = buildFazerCardsManualReviewResult({
            providerIdempotencyKey: result.providerIdempotencyKey || fazerCardsPlacementClaim?.providerIdempotencyKey || order.providerIdempotencyKey,
            providerRequestId: result.providerRequestId || null,
            providerErrorCode: result.providerErrorCode,
            providerErrorMessage: 'FazerCards placement outcome is uncertain and requires manual review.',
            rawResponse: result.rawResponse,
        });
    }

    if (fazerCardsPlacementClaim) {
        const outcome = result?.outcome || classifyFazerCardsOutcome({ rawStatus: result?.providerStatus });
        const state = result?.manualReview === true || outcome === FAZER_CARDS_OUTCOMES.UNKNOWN_REMOTE_OUTCOME && !result?.providerOrderId
            ? 'AMBIGUOUS'
            : result?.providerOrderId
                ? 'SUBMITTED'
                : 'RESOLVED';
        await markFazerCardsPlacementOutcome({
            orderId: order._id,
            ownerToken: fazerCardsPlacementClaim.ownerToken,
            state,
        });
    }

    if (isLubanOrder && !result?.providerOrderId && (
        result?.manualReview === true
        || result?.success === true
        || ['Unknown', 'Pending', 'PLACEMENT_UNCERTAIN'].includes(String(result?.providerStatus || ''))
    )) {
        // A timeout, disconnect, or incomplete accepted response is never a
        // licence to repeat a create request.  The durable claim above is
        // intentionally reconciled only through client_reference.
        const claimed = await Order.findById(orderId);
        const recovery = await recoverLubanUncertainPlacement(claimed, resolvedProvider, providerProduct);
        return { order: recovery.order || await Order.findById(orderId), placed: false, refunded: false };
    }

    const logResult = isLubanOrder
        ? {
            success: result?.success,
            manualReview: result?.manualReview,
            providerStatus: result?.providerStatus,
            providerOrderId: result?.providerOrderId || null,
            providerRequestId: result?.providerRequestId || null,
            providerErrorCode: result?.providerErrorCode || null,
            deliveredCodeCount: Array.isArray(result?.deliveryCodes) ? result.deliveryCodes.length : 0,
        }
        : isFazerCardsCodeDeliveryOrder(order.productId, providerProduct)
        ? {
            success: result?.success,
            manualReview: result?.manualReview,
            providerStatus: result?.providerStatus,
            providerOrderId: result?.providerOrderId || null,
            providerRequestId: result?.providerRequestId || null,
            providerErrorCode: result?.providerErrorCode || null,
            deliveredCodeCount: result?.rawResponse?.deliveredCodeCount || 0,
            storedEncrypted: result?.rawResponse?.storedEncrypted === true,
        }
        : isFazerCardsControlledAutoOrder(order.productId, providerProduct)
            ? {
                success: result?.success,
                manualReview: result?.manualReview,
                providerStatus: result?.providerStatus,
                providerOrderId: result?.providerOrderId || null,
                providerRequestId: result?.providerRequestId || null,
                providerErrorCode: result?.providerErrorCode || null,
            }
        : result;
    console.log(`[Fulfillment] Provider response for order ${orderId}:`, JSON.stringify(logResult));

    // ── Interpret result ───────────────────────────────────────────────────────
    let newStatus;
    let refundIssued = false;
    const now = new Date();

    if (usesReferenceRecovery && result?.providerStatus === 'PLACEMENT_UNCERTAIN' && !result.providerOrderId) {
        const uncertainOrder = await Order.findByIdAndUpdate(orderId, {
            $set: {
                status: ORDER_STATUS.PROCESSING,
                ...buildProviderResultUpdate({
                    ...result,
                    providerIdempotencyKey: referencePlacementClaim?.providerIdempotencyKey
                        || order.providerIdempotencyKey
                        || buildCanonicalProviderIdempotencyKey(order),
                }),
                lastCheckedAt: now,
            },
        }, { new: true });
        const recovery = await recoverUncertainPlacementByReference(uncertainOrder, resolvedProvider);
        return {
            order: recovery.order || await Order.findById(orderId),
            placed: false,
            refunded: recovery.order?.refunded === true,
        };
    }

    if (result.manualReview === true) {
        const fencedXenaDispatch = isXenaOrder && activeXenaPlacementGate?.phase === 'POST_DISPATCHING';
        const reviewOrder = await moveOrderToManualReview(order, result, fencedXenaDispatch
            ? { filter: xenaPlacementIdentityFilter(order._id) }
            : undefined);

        if (fencedXenaDispatch) {
            // A POST outcome that reaches MANUAL_REVIEW remains provider-wide
            // ambiguous. Never let this worker's finally block reopen the gate.
            releaseXenaPlacementGate = false;
            if (reviewOrder) {
                try {
                    const ambiguousGate = await xenaService.markPlacementGatePostAmbiguous({
                        provider: resolvedProviderDoc,
                        orderId: activeXenaPlacementGate.orderId,
                        ownerToken: activeXenaPlacementGate.ownerToken,
                    });
                    activeXenaPlacementGate.phase = ambiguousGate.phase;
                } catch (gateErr) {
                    console.error(`[Fulfillment] Failed to preserve ambiguous Xena gate for order ${orderId}:`, gateErr.message);
                }
            }
        }

        return { order: reviewOrder || await Order.findById(orderId), placed: false, refunded: false };
    }

    if (isKanzPriceChangeRejection(result, resolvedProviderDoc, order)) {
        const recovery = await attemptKanzPriceRecovery({
            order,
            result,
            product: order.productId,
            providerProduct,
            adapter: resolvedProvider,
            providerIdempotencyKey: referencePlacementClaim?.providerIdempotencyKey,
            auditContext,
            actorId,
            actorRole,
            ipAddress,
            userAgent,
        });
        if (recovery) return recovery;
    }

    if (!result.success) {
        newStatus = ORDER_STATUS.FAILED;
    } else {
        try {
            newStatus = toInternalStatus(result.providerStatus);
        } catch (_) {
            newStatus = ORDER_STATUS.FAILED;
        }
    }

    // A Xena create-recharge response is only acceptance, never delivery
    // confirmation. Keep it pollable even if an upstream payload says success.
    if (isXenaOrder && newStatus === ORDER_STATUS.COMPLETED) {
        result = { ...result, providerStatus: 'Pending' };
        newStatus = ORDER_STATUS.PROCESSING;
    }

    // ── Persist the provider response onto the order ───────────────────────────
    if (newStatus === ORDER_STATUS.CANCELED || newStatus === ORDER_STATUS.PARTIAL) {
        const preparedOrder = await Order.findByIdAndUpdate(
            orderId,
            {
                $set: {
                    ...buildProviderResultUpdate(result),
                    lastCheckedAt: now,
                },
            },
            { new: true }
        );

        const { action } = await processOrderStatusResult(preparedOrder, {
            providerOrderId: result.providerOrderId,
            providerStatus: result.providerStatus,
            rawResponse: result.rawResponse,
        });
        const resolvedOrder = await Order.findById(orderId);

        return {
            order: resolvedOrder,
            placed: action !== 'skipped',
            refunded: resolvedOrder?.refunded === true,
        };
    }

    if (newStatus === ORDER_STATUS.FAILED) {
        const failedOrder = await Order.findOneAndUpdate(
            isXenaOrder && activeXenaPlacementGate?.phase === 'POST_DISPATCHING'
                ? xenaPlacementIdentityFilter(order._id)
                : { _id: orderId }, {
            $set: {
                status: ORDER_STATUS.FAILED,
                ...buildProviderResultUpdate(result),
                rejectionReason: result.errorMessage ?? result.rawResponse?.message ?? result.rawResponse?.error ?? 'Provider order failed',
                failedAt: now,
                lastCheckedAt: now,
            },
        }, { new: true });

        if (!failedOrder && isXenaOrder && activeXenaPlacementGate?.phase === 'POST_DISPATCHING') {
            releaseXenaPlacementGate = false;
            return { order: await Order.findById(orderId), placed: false, refunded: false };
        }

        // Audit: placement failed
        createAuditLog({
            actorId, actorRole, ipAddress, userAgent,
            action: PROVIDER_ACTIONS.ORDER_PLACE_FAILED,
            entityType: ENTITY_TYPES.ORDER,
            entityId: orderId,
            metadata: {
                orderId: orderId.toString(),
                errorMessage: result.errorMessage,
                providerStatus: result.providerStatus,
                rawResponse: result.rawResponse,
            },
        });

        createAuditLog({
            actorId, actorRole, ipAddress, userAgent,
            action: ORDER_ACTIONS.FAILED,
            entityType: ENTITY_TYPES.ORDER,
            entityId: orderId,
            metadata: { orderId: orderId.toString(), reason: 'PROVIDER_REJECTED' },
        });

        // Refund
        try {
            const freshOrder = await Order.findById(orderId);
            refundIssued = await refundFailedOrder(freshOrder, {
                source: 'provider_rejected',
                reason: 'PROVIDER_REJECTED',
                providerRejected: true,
            });
            notifyOrderFailed(freshOrder, {
                source: 'provider_rejected',
                reason: 'PROVIDER_REJECTED',
                notifyUser: !(refundIssued || freshOrder?.refunded === true),
            });
        } catch (refundErr) {
            console.error(`[Fulfillment] Refund FAILED for order ${orderId}:`, refundErr.message);
        }

        return { order: await Order.findById(orderId), placed: false, refunded: refundIssued };
    }

    if (newStatus === ORDER_STATUS.PROCESSING) {
        // Case B: pending — save providerOrderId, cron will poll
        const pendingOrder = await Order.findOneAndUpdate(
            isXenaOrder && activeXenaPlacementGate?.phase === 'POST_DISPATCHING'
                ? xenaPlacementIdentityFilter(order._id)
                : { _id: orderId }, {
            $set: {
                ...buildProviderResultUpdate(result),
                lastCheckedAt: now,
            },
        }, { new: true });

        if (!pendingOrder && isXenaOrder && activeXenaPlacementGate?.phase === 'POST_DISPATCHING') {
            releaseXenaPlacementGate = false;
            return { order: await Order.findById(orderId), placed: false, refunded: false };
        }

        createAuditLog({
            actorId, actorRole, ipAddress, userAgent,
            action: PROVIDER_ACTIONS.ORDER_PLACED,
            entityType: ENTITY_TYPES.ORDER,
            entityId: orderId,
            metadata: {
                orderId: orderId.toString(),
                providerOrderId: result.providerOrderId,
                providerStatus: result.providerStatus,
            },
        });

        return { order: await Order.findById(orderId), placed: true, refunded: false };
    }

    // Gift-card completion is not durable until the delivered code/PIN payload
    // has been encrypted in ProviderDeliveredCode.  Reuse the polling handler
    // so immediate and delayed delivery have identical safety semantics.
    if (isLubanOrder &&
        String(order.productId?.fulfillmentMode || '').trim().toUpperCase() === FULFILLMENT_MODES.CODE_DELIVERY &&
        String(result.providerStatus || '').trim().toLowerCase() === 'delivered') {
        const preparedOrder = await Order.findByIdAndUpdate(orderId, {
            $set: {
                ...buildProviderResultUpdate(result),
                lastCheckedAt: now,
            },
        }, { new: true });
        const processed = await processOrderStatusResult(preparedOrder, result);
        return {
            order: await Order.findById(orderId),
            placed: processed.action === 'completed',
            refunded: false,
        };
    }

    // Case A: Completed immediately
    await Order.findByIdAndUpdate(orderId, {
        $set: {
            status: ORDER_STATUS.COMPLETED,
            ...buildProviderResultUpdate(result),
            lastCheckedAt: now,
        },
    });

    createAuditLog({
        actorId, actorRole, ipAddress, userAgent,
        action: PROVIDER_ACTIONS.ORDER_COMPLETED,
        entityType: ENTITY_TYPES.ORDER,
        entityId: orderId,
        metadata: {
            orderId: orderId.toString(),
            providerOrderId: result.providerOrderId,
        },
    });

    createAuditLog({
        actorId, actorRole, ipAddress, userAgent,
        action: ORDER_ACTIONS.COMPLETED,
        entityType: ENTITY_TYPES.ORDER,
        entityId: orderId,
        metadata: { orderId: orderId.toString() },
    });

    const completedOrder = await Order.findById(orderId);
    if (newStatus === ORDER_STATUS.COMPLETED) {
        notifyOrderCompleted(completedOrder, { source: 'provider_immediate' });
    }

    return { order: completedOrder, placed: true, refunded: false };

    // ─── END OF TOP-LEVEL CRASH GUARD ──────────────────────────────────────
    } catch (fatalErr) {
        // A Canonical placement claim is durable evidence that POST may have
        // been dispatched. Even a local follow-up failure must not turn that
        // unknown remote outcome into a refund; the reference poller owns its
        // later reconciliation.
        const claimedOrder = await Order.findById(orderId)
            .populate('productId', 'provider')
            .catch(() => null);
        const claimedProvider = claimedOrder?.productId?.provider
            ? await Provider.findById(claimedOrder.productId.provider).catch(() => null)
            : null;
        if (claimedOrder && hasReferencePlacementUncertainty(claimedOrder)) {
            console.error(`[Fulfillment] Reference recovery crash for order ${orderId}; retaining placement uncertainty:`, fatalErr.message);
            return { order: claimedOrder, placed: false, refunded: claimedOrder.refunded === true };
        }

        if (isLubanPlayProvider(claimedProvider, claimedOrder) && hasLubanPlacementUncertainty(claimedOrder)) {
            console.error(`[Fulfillment] Luban Play recovery crash for order ${orderId}; retaining placement uncertainty:`, fatalErr.message);
            return { order: claimedOrder, placed: false, refunded: claimedOrder.refunded === true };
        }

        // FazerCards has the same no-second-placement safety boundary. Once a
        // persistent claim exists, an interrupted local writer is ambiguous;
        // never let the generic crash handler manufacture a failure/refund.
        if (normalizeProviderCode(claimedOrder?.providerCode).replace(/[-\s]+/g, '_') === PROVIDER_CODES.FAZER_CARDS &&
            claimedOrder?.status === ORDER_STATUS.PROCESSING &&
            !claimedOrder.providerOrderId &&
            ['CLAIMED', 'SUBMITTED', 'AMBIGUOUS'].includes(claimedOrder.fazerCardsPlacementState)) {
            const reviewOrder = await moveOrderToManualReview(claimedOrder, {
                providerOrderId: null,
                providerStatus: 'Unknown',
                providerIdempotencyKey: claimedOrder.providerIdempotencyKey,
                providerErrorCode: 'FAZERCARDS_PLACEMENT_UNKNOWN',
                providerErrorMessage: 'FazerCards placement was interrupted and requires correlation before any retry.',
                rawResponse: { errorCode: 'FAZERCARDS_PLACEMENT_UNKNOWN' },
                errorMessage: 'FazerCards placement was interrupted and requires correlation before any retry.',
            }, { reason: 'FAZERCARDS_PLACEMENT_UNKNOWN' });
            return { order: reviewOrder || await Order.findById(orderId), placed: false, refunded: false };
        }

        if (activeXenaPlacementGate?.phase === 'POST_DISPATCHING' || activeXenaPlacementGate?.phase === 'POST_AMBIGUOUS') {
            // Set this before any local write. If MANUAL_REVIEW persistence is
            // unavailable, the durable dispatch marker must remain blocking.
            releaseXenaPlacementGate = false;
            const xenaOrder = await Order.findById(orderId).catch(() => null);
            if (xenaOrder?.status === ORDER_STATUS.PROCESSING && !xenaOrder.providerOrderId) {
                const reviewOrder = await moveOrderToManualReview(xenaOrder, {
                    providerOrderId: null,
                    providerStatus: 'Unknown',
                    providerIdempotencyKey: xenaOrder.providerIdempotencyKey || buildXenaProviderIdempotencyKey(xenaOrder._id),
                    providerErrorCode: 'XENA_RECHARGE_UNKNOWN',
                    providerErrorMessage: 'Xena recharge dispatch was interrupted and requires manual review.',
                    rawResponse: {
                        errorCode: 'XENA_RECHARGE_UNKNOWN',
                        placementLockPhase: activeXenaPlacementGate.phase,
                    },
                    errorMessage: 'Xena recharge dispatch was interrupted and requires manual review.',
                }, {
                    reason: 'XENA_RECHARGE_UNKNOWN',
                    filter: xenaPlacementIdentityFilter(xenaOrder._id),
                });
                if (reviewOrder && activeXenaPlacementGate.phase === 'POST_DISPATCHING') {
                    try {
                        const ambiguousGate = await xenaService.markPlacementGatePostAmbiguous({
                            provider: resolvedProviderDoc,
                            orderId: activeXenaPlacementGate.orderId,
                            ownerToken: activeXenaPlacementGate.ownerToken,
                        });
                        activeXenaPlacementGate.phase = ambiguousGate.phase;
                    } catch (gateErr) {
                        console.error(`[Fulfillment] Failed to preserve ambiguous Xena gate after crash for order ${orderId}:`, gateErr.message);
                    }
                }
                return { order: reviewOrder || await Order.findById(orderId), placed: false, refunded: false };
            }
            return { order: xenaOrder, placed: false, refunded: xenaOrder?.refunded === true };
        }

        // Something completely unexpected crashed — mark FAILED + refund
        console.error(`[Fulfillment] FATAL crash in executeOrder for ${orderId}:`, fatalErr);

        try {
            const now = new Date();
            await Order.findByIdAndUpdate(orderId, {
                $set: {
                    status: ORDER_STATUS.FAILED,
                    providerStatus: 'Cancelled',
                    providerRawResponse: { fatalError: fatalErr.message, stack: fatalErr.stack },
                    rejectionReason: fatalErr.message,
                    failedAt: now,
                    lastCheckedAt: now,
                },
            });

            const freshOrder = await Order.findById(orderId);
            if (freshOrder) {
                const refundIssued = await refundFailedOrder(freshOrder, {
                    source: 'fulfillment_crash',
                    reason: 'FULFILLMENT_CRASH',
                });
                notifyOrderFailed(freshOrder, {
                    source: 'fulfillment_crash',
                    reason: 'FULFILLMENT_CRASH',
                    notifyUser: !(refundIssued || freshOrder?.refunded === true),
                });
            }
        } catch (cleanupErr) {
            console.error(`[Fulfillment] Cleanup also failed for ${orderId}:`, cleanupErr.message);
        }

        return { order: await Order.findById(orderId).catch(() => null), placed: false, refunded: false };
    } finally {
        // The lock is released only after this execution has persisted its
        // terminal/pending/manual-review result. A process death before this
        // point leaves POST_DISPATCHING durable for the stale-lock recovery.
        if (releaseXenaPlacementGate && activeXenaPlacementGate?.ownerToken && activeXenaPlacementGate?.orderId && resolvedProviderDoc) {
            try {
                await xenaService.releasePlacementGate({
                    provider: resolvedProviderDoc,
                    orderId: activeXenaPlacementGate.orderId,
                    ownerToken: activeXenaPlacementGate.ownerToken,
                });
            } catch (releaseErr) {
                console.error(`[Fulfillment] Failed to release Xena placement gate for order ${orderId}:`, releaseErr.message);
            }
        }
    }
};

// ─────────────────────────────────────────────────────────────────────────────
// PROCESS ONE STATUS RESULT (shared between cron and manual check)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * processOrderStatusResult(order, statusResult)
 *
 * Given a fresh OrderStatusResult from the provider, update the local order.
 * Handles COMPLETED, CANCELLED (→ refund), and PENDING (→ increment retry).
 *
 * @param {Object} order        - Mongoose Order document (must be PROCESSING)
 * @param {Object} statusResult - { providerOrderId, providerStatus, rawResponse }
 * @returns {Promise<{ action: 'completed'|'failed'|'pending'|'skipped' }>}
 */
const processOrderStatusResult = async (order, statusResult) => {
    if (order.status !== ORDER_STATUS.PROCESSING) {
        return { action: 'skipped' };
    }

    const now = new Date();
    const providerStatus = statusResult.providerStatus;

    // FazerCards GiftCards/GameKeys require encrypted code storage before
    // local COMPLETED. Only intercept provider COMPLETED here; pending/failed
    // statuses keep the existing generic retry/failure behaviour.
    const isFazerCardsCodeDeliveryCompletion =
        normalizeProviderCode(order.providerCode).replace(/[-\s]+/g, '_') === PROVIDER_CODES.FAZER_CARDS
        && String(order.fulfillmentMode || '').trim().toUpperCase() === FULFILLMENT_MODES.CODE_DELIVERY
        && ['GIFTCARDS', 'GAME_KEYS'].includes(
            String(order.familyKey || '').trim().toUpperCase()
        )
        && (
            String(statusResult.normalizedStatus || '').trim().toUpperCase() === 'COMPLETED'
            || String(providerStatus || '').trim().toLowerCase() === 'completed'
        );

    if (isFazerCardsCodeDeliveryCompletion) {
        // Lazy require avoids the catalog-service <-> fulfillment-service cycle.
        const fazerCardsCatalogSvc = require('../providers/fazercards/fazercardsCatalog.service');
        const providerPayload = statusResult.rawProviderPayload
            || statusResult.rawResponse
            || {};

        await fazerCardsCatalogSvc.applyProviderStatusPayloadToOrder(
            order._id,
            providerPayload,
            { source: 'fulfillment_poll' }
        );

        const refreshed = await Order.findById(order._id);

        if (refreshed?.status === ORDER_STATUS.COMPLETED) {
            return { action: 'completed' };
        }
        if (
            refreshed?.status === ORDER_STATUS.FAILED
            || refreshed?.status === ORDER_STATUS.CANCELED
            || refreshed?.status === ORDER_STATUS.PARTIAL
        ) {
            return { action: 'failed' };
        }
        if (refreshed?.status === ORDER_STATUS.MANUAL_REVIEW) {
            return { action: 'manualReview' };
        }

        return { action: 'pending' };
    }

    const isLubanGiftCardDeliveryCompletion =
        (
            normalizeProviderCode(order.providerCode).replace(/[-\s]+/g, '_') === PROVIDER_CODES.LUBAN_PLAY
            || String(order.providerIdempotencyKey || '').startsWith('provider:luban-play:')
        )
        && String(order.fulfillmentMode || '').trim().toUpperCase() === FULFILLMENT_MODES.CODE_DELIVERY
        && String(providerStatus || '').trim().toLowerCase() === 'delivered';

    if (isLubanGiftCardDeliveryCompletion) {
        try {
            const delivery = await storeLubanDeliveredCodes({
                order,
                deliveredCodes: statusResult.deliveryCodes || [],
            });
            if (delivery.deliveredCodeCount < Number(order.quantity || 1)) {
                await moveOrderToManualReview(order, {
                    ...statusResult,
                    providerErrorCode: 'LUBAN_PLAY_DELIVERY_CODES_MISSING',
                    providerErrorMessage: 'Luban Play reported delivery without all required encrypted code records.',
                    rawResponse: statusResult.rawResponse,
                }, { reason: 'LUBAN_PLAY_DELIVERY_CODES_MISSING' });
                return { action: 'manualReview' };
            }
        } catch (error) {
            await moveOrderToManualReview(order, {
                ...statusResult,
                providerErrorCode: 'LUBAN_PLAY_DELIVERY_STORAGE_FAILED',
                providerErrorMessage: 'Luban Play delivered codes could not be stored securely.',
                rawResponse: statusResult.rawResponse,
            }, { reason: 'LUBAN_PLAY_DELIVERY_STORAGE_FAILED' });
            return { action: 'manualReview' };
        }
    }

    if (statusResult.manualReview === true) {
        await moveOrderToManualReview(order, statusResult);
        return { action: 'manualReview' };
    }

    if (!isTerminal(providerStatus)) {
        // Still pending — bump retry count
        const newRetry = order.retryCount + 1;

        if (newRetry >= MAX_RETRY_COUNT) {
            // Exceeded retry limit → force-fail
            if (statusResult.manualReviewOnRetryLimit === true) {
                await moveOrderToManualReview(order, {
                    ...statusResult,
                    retryCount: newRetry,
                }, { reason: statusResult.providerErrorCode || 'PROVIDER_OFFLINE_OR_STUCK' });
                return { action: 'manualReview' };
            }

            await Order.findByIdAndUpdate(order._id, {
                $set: {
                    status: ORDER_STATUS.FAILED,
                    ...buildProviderResultUpdate(statusResult),
                    retryCount: newRetry,
                    failedAt: now,
                    lastCheckedAt: now,
                },
            });

            createAuditLog({
                actorId: order.userId,
                actorRole: ACTOR_ROLES.SYSTEM,
                action: PROVIDER_ACTIONS.RETRY_LIMIT_EXCEEDED,
                entityType: ENTITY_TYPES.ORDER,
                entityId: order._id,
                metadata: {
                    orderId: order._id.toString(),
                    providerOrderId: order.providerOrderId,
                    retryCount: newRetry,
                },
            });

            createAuditLog({
                actorId: order.userId,
                actorRole: ACTOR_ROLES.SYSTEM,
                action: ORDER_ACTIONS.FAILED,
                entityType: ENTITY_TYPES.ORDER,
                entityId: order._id,
                metadata: { orderId: order._id.toString(), reason: 'RETRY_LIMIT_EXCEEDED' },
            });

            const freshOrder = await Order.findById(order._id);
            let refundIssued = false;
            try {
                refundIssued = await refundFailedOrder(freshOrder, {
                    source: 'retry_limit_exceeded',
                    reason: 'RETRY_LIMIT_EXCEEDED',
                });
            } catch (e) {
                console.error(`[Fulfillment] Refund error (retry limit) for ${order._id}:`, e.message);
            }
            notifyOrderFailed(freshOrder, {
                source: 'retry_limit_exceeded',
                reason: 'RETRY_LIMIT_EXCEEDED',
                notifyUser: !(refundIssued || freshOrder?.refunded === true),
            });

            return { action: 'failed' };
        }

        // Not yet at limit — just update retry count and lastCheckedAt
        await Order.findByIdAndUpdate(order._id, {
            $set: {
                ...buildProviderResultUpdate(statusResult),
                retryCount: newRetry,
                lastCheckedAt: now,
            },
        });

        return { action: 'pending' };
    }

    // Terminal: Completed — no refund needed
    if (!requiresRefund(providerStatus)) {
        await Order.findByIdAndUpdate(order._id, {
            $set: {
                status: ORDER_STATUS.COMPLETED,
                ...buildProviderResultUpdate(statusResult),
                lastCheckedAt: now,
            },
        });

        createAuditLog({
            actorId: order.userId,
            actorRole: ACTOR_ROLES.SYSTEM,
            action: PROVIDER_ACTIONS.ORDER_COMPLETED,
            entityType: ENTITY_TYPES.ORDER,
            entityId: order._id,
            metadata: {
                orderId: order._id.toString(),
                providerOrderId: order.providerOrderId,
                status: providerStatus,
            },
        });

        createAuditLog({
            actorId: order.userId,
            actorRole: ACTOR_ROLES.SYSTEM,
            action: ORDER_ACTIONS.COMPLETED,
            entityType: ENTITY_TYPES.ORDER,
            entityId: order._id,
            metadata: { orderId: order._id.toString() },
        });

        const completedOrder = await Order.findById(order._id);
        notifyOrderCompleted(completedOrder, { source: 'provider_poll' });

        return { action: 'completed' };
    }

    // ── Determine if this is CANCELED or PARTIAL ─────────────────────────
    const mappedStatus = toInternalStatus(providerStatus);

    if (mappedStatus === ORDER_STATUS.PARTIAL) {
        // ── PARTIAL: extract remains from provider response ──────────────
        const remainsStr = statusResult?.rawResponse?.remains
            || statusResult?.rawResponse?.data?.remains
            || '0';
        const remains = parseInt(remainsStr, 10) || 0;

        await Order.findByIdAndUpdate(order._id, {
            $set: {
                status: ORDER_STATUS.PARTIAL,
                ...buildProviderResultUpdate(statusResult),
                remains: remains,
                lastCheckedAt: now,
            },
        });

        createAuditLog({
            actorId: order.userId,
            actorRole: ACTOR_ROLES.SYSTEM,
            action: ORDER_ACTIONS.PARTIAL_REFUNDED,
            entityType: ENTITY_TYPES.ORDER,
            entityId: order._id,
            metadata: {
                orderId: order._id.toString(),
                providerOrderId: order.providerOrderId,
                status: providerStatus,
                remains,
                quantity: order.quantity,
            },
        });

        // Trigger partial refund via processOrderRefund
        const { processOrderRefund } = require('./order.service');
        try {
            await processOrderRefund(order._id, remains, {
                actorId: order.userId,
                actorRole: ACTOR_ROLES.SYSTEM,
                notificationSource: 'provider_partial',
                notificationReason: 'PARTIAL_DELIVERY',
            });
        } catch (e) {
            console.error(`[Fulfillment] Partial refund error for ${order._id}:`, e.message);
        }

        return { action: 'failed' };
    }

    if (mappedStatus === ORDER_STATUS.CANCELED) {
        // ── CANCELED: full refund ────────────────────────────────────────
        await Order.findByIdAndUpdate(order._id, {
            $set: {
                status: ORDER_STATUS.CANCELED,
                ...buildProviderResultUpdate(statusResult),
                failedAt: now,
                lastCheckedAt: now,
            },
        });

        createAuditLog({
            actorId: order.userId,
            actorRole: ACTOR_ROLES.SYSTEM,
            action: PROVIDER_ACTIONS.ORDER_CANCELLED,
            entityType: ENTITY_TYPES.ORDER,
            entityId: order._id,
            metadata: {
                orderId: order._id.toString(),
                providerOrderId: order.providerOrderId,
                status: providerStatus,
            },
        });

        createAuditLog({
            actorId: order.userId,
            actorRole: ACTOR_ROLES.SYSTEM,
            action: ORDER_ACTIONS.CANCELED,
            entityType: ENTITY_TYPES.ORDER,
            entityId: order._id,
            metadata: { orderId: order._id.toString(), reason: 'PROVIDER_CANCELLED' },
        });

        // Trigger full refund via processOrderRefund
        const { processOrderRefund } = require('./order.service');
        let refundIssued = false;
        let notificationOrder = null;
        try {
            notificationOrder = await processOrderRefund(order._id, 0, {
                actorId: order.userId,
                actorRole: ACTOR_ROLES.SYSTEM,
                notificationSource: 'provider_canceled',
                notificationReason: 'PROVIDER_CANCELLED',
                providerRejected: true,
            });
            refundIssued = true;
        } catch (e) {
            console.error(`[Fulfillment] Full refund error for ${order._id}:`, e.message);
            notificationOrder = await Order.findById(order._id).catch(() => null);
        }
        notifyOrderFailed(notificationOrder || order, {
            source: 'provider_canceled',
            reason: 'PROVIDER_CANCELLED',
            notifyUser: !(refundIssued || notificationOrder?.refunded === true),
        });

        return { action: 'failed' };
    }

    // ── FAILED (internal failures, rejected) — existing refund path ──────
    await Order.findByIdAndUpdate(order._id, {
        $set: {
            status: ORDER_STATUS.FAILED,
            ...buildProviderResultUpdate(statusResult),
            failedAt: now,
            lastCheckedAt: now,
        },
    });

    createAuditLog({
        actorId: order.userId,
        actorRole: ACTOR_ROLES.SYSTEM,
        action: PROVIDER_ACTIONS.ORDER_CANCELLED,
        entityType: ENTITY_TYPES.ORDER,
        entityId: order._id,
        metadata: {
            orderId: order._id.toString(),
            providerOrderId: order.providerOrderId,
            status: providerStatus,
        },
    });

    createAuditLog({
        actorId: order.userId,
        actorRole: ACTOR_ROLES.SYSTEM,
        action: ORDER_ACTIONS.FAILED,
        entityType: ENTITY_TYPES.ORDER,
        entityId: order._id,
        metadata: { orderId: order._id.toString(), reason: 'PROVIDER_FAILED' },
    });

    const freshOrder = await Order.findById(order._id);
    let refundIssued = false;
    try {
        refundIssued = await refundFailedOrder(freshOrder, {
            source: 'provider_failed',
            reason: 'PROVIDER_FAILED',
            providerRejected: true,
        });
    } catch (e) {
        console.error(`[Fulfillment] Refund error (failed) for ${order._id}:`, e.message);
    }
    notifyOrderFailed(freshOrder, {
        source: 'provider_failed',
        reason: 'PROVIDER_FAILED',
        notifyUser: !(refundIssued || freshOrder?.refunded === true),
    });

    return { action: 'failed' };
};

// ─────────────────────────────────────────────────────────────────────────────
// CRON: POLL ALL PROCESSING ORDERS (batch, grouped by providerCode snapshot)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Escape special regex characters in a string.
 * @private
 */
const _escapeRegex = (str) => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Poll only Canonical placement claims that have no upstream order ID. These
 * orders cannot enter the normal provider-ID batch path, and are deliberately
 * resolved through the current Product -> Provider relationship because their
 * providerCode is allowed to be null or administrator-defined.
 */
const pollUncertainPlacementsByReference = async (providerOverride, stats) => {
    const candidates = await Order.find({
        status: ORDER_STATUS.PROCESSING,
        executionType: ORDER_EXECUTION_TYPES.AUTOMATIC,
        providerStatus: 'PLACEMENT_UNCERTAIN',
        providerOrderId: { $in: [null, ''] },
    }).populate('productId', 'provider').sort({ lastCheckedAt: 1 }).limit(200);

    const processedIds = new Set();
    for (const order of candidates) {
        const providerId = order.productId?.provider;
        if (!(isBrandOneCardPlacement(order) && order.providerCode) && !providerId) {
            if (hasReferencePlacementUncertainty(order)) {
                await moveCanonicalUnavailablePlacementToManualReview(
                    order,
                    'CANONICAL_B2B_PROVIDER_MISSING',
                    'Canonical B2B provider is no longer available for placement recovery.'
                );
                processedIds.add(String(order._id));
                stats.checked++;
                stats.manualReview++;
            }
            continue;
        }

        try {
            const providerDoc = await findReferencePlacementProvider(order);
            if (!providerDoc?.isActive || !supportsReferenceRecovery(providerDoc, order)) {
                if (hasReferencePlacementUncertainty(order)) {
                    const reason = !providerDoc
                        ? 'CANONICAL_B2B_PROVIDER_MISSING'
                        : !providerDoc.isActive
                            ? 'CANONICAL_B2B_PROVIDER_INACTIVE'
                            : 'CANONICAL_B2B_PROVIDER_UNAVAILABLE';
                    const message = !providerDoc
                        ? 'Canonical B2B provider is no longer available for placement recovery.'
                        : !providerDoc.isActive
                            ? `Canonical B2B provider '${providerDoc.name}' is inactive; placement requires manual review.`
                            : 'Canonical B2B provider can no longer be used for placement recovery.';
                    await moveCanonicalUnavailablePlacementToManualReview(order, reason, message);
                    processedIds.add(String(order._id));
                    stats.checked++;
                    stats.manualReview++;
                }
                continue;
            }

            const adapter = providerOverride || getProviderAdapter(providerDoc);
            const recovery = await recoverUncertainPlacementByReference(order, adapter, { countRetry: true });
            processedIds.add(String(order._id));
            stats.checked++;
            if (recovery.action === 'completed') stats.completed++;
            else if (recovery.action === 'failed') stats.failed++;
            else if (recovery.action === 'manualReview') stats.manualReview++;
            else stats.pending++;
        } catch (err) {
            stats.errors.push(`[CANONICAL_UNCERTAIN:${order._id}] ${err.message}`);
            stats.pending++;
        }
    }

    return processedIds;
};

const pollLubanUncertainPlacements = async (providerOverride, stats) => {
    const candidates = await Order.find({
        status: ORDER_STATUS.PROCESSING,
        executionType: ORDER_EXECUTION_TYPES.AUTOMATIC,
        providerStatus: 'PLACEMENT_UNCERTAIN',
        providerOrderId: { $in: [null, ''] },
        providerIdempotencyKey: /^provider:luban-play:/,
    }).populate('productId', 'provider providerProduct').sort({ lastCheckedAt: 1 }).limit(200);

    const processedIds = new Set();
    for (const order of candidates) {
        if (!hasLubanPlacementUncertainty(order)) continue;
        try {
            // The limit is evaluated before contacting Luban again.  A known
            // unresolved placement is escalated locally, never retried.
            if (Number(order.retryCount || 0) >= LUBAN_PLACEMENT_MAX_RECOVERY_ATTEMPTS) {
                const recovery = await deferLubanPlacementRecovery(order, {
                    recovery: 'retry_limit',
                    forceManualReview: true,
                });
                processedIds.add(String(order._id));
                stats.checked++;
                if (recovery.action === 'manualReview') stats.manualReview++;
                else stats.pending++;
                continue;
            }
            const providerDoc = order.productId?.provider
                ? await Provider.findById(order.productId.provider)
                : null;
            if (!providerDoc?.isActive || !isLubanPlayProvider(providerDoc, order)) {
                const reviewOrder = await moveOrderToManualReview(order, {
                    providerOrderId: null,
                    providerStatus: 'PLACEMENT_UNCERTAIN',
                    providerIdempotencyKey: order.providerIdempotencyKey,
                    providerErrorCode: 'LUBAN_PLAY_PLACEMENT_PROVIDER_UNAVAILABLE',
                    providerErrorMessage: 'Luban Play is unavailable for placement reconciliation.',
                    rawResponse: buildLubanUncertaintyRawResponse(order, 'provider_unavailable'),
                }, { reason: 'LUBAN_PLAY_PLACEMENT_PROVIDER_UNAVAILABLE' });
                if (reviewOrder) stats.manualReview++;
                stats.checked++;
                processedIds.add(String(order._id));
                continue;
            }
            const providerProduct = order.productId?.providerProduct
                ? await ProviderProduct.findById(order.productId.providerProduct).select('rawPayload').lean()
                : null;
            const recovery = await recoverLubanUncertainPlacement(
                order,
                providerOverride || getProviderAdapter(providerDoc),
                providerProduct,
                { countRetry: true }
            );
            processedIds.add(String(order._id));
            stats.checked++;
            if (recovery.action === 'completed') stats.completed++;
            else if (recovery.action === 'failed') stats.failed++;
            else if (recovery.action === 'manualReview') stats.manualReview++;
            else stats.pending++;
        } catch (error) {
            stats.errors.push(`[LUBAN_PLAY_UNCERTAIN:${order._id}] ${error.message}`);
            stats.pending++;
        }
    }
    return processedIds;
};

/**
 * pollProcessingOrders(providerOverride?)
 *
 * Called by the cron job every N minutes.
 *
 * Finds all PROCESSING automatic orders with a providerOrderId, then groups
 * them by order.providerCode — the immutable slug snapshotted at order-creation
 * time. This is the race-condition fix: we never traverse product→provider,
 * so an admin changing a product's provider cannot corrupt in-flight orders.
 *
 * Per-group:
 *   1. Resolve the provider doc from DB by slug (not by product)
 *   2. Call adapter.checkOrders(ids) — one HTTP batch call per provider
 *   3. For each result:
 *       Completed / accept    → COMPLETED
 *       Cancelled             → CANCELED + refund (via processOrderStatusResult)
 *       reject / failed       → FAILED + refund   (via processOrderStatusResult)
 *       wait / Pending / 5xx  → leave PROCESSING, increment retryCount
 *
 * @param {Object|null} [providerOverride]  - single mock provider (tests only)
 * @returns {Promise<{ checked, completed, failed, pending, errors }>}
 */
const pollProcessingOrders = async (providerOverride = null) => {
    const stats = { checked: 0, completed: 0, failed: 0, pending: 0, manualReview: 0, errors: [] };

    const referencePolledOrderIds = await pollUncertainPlacementsByReference(providerOverride, stats);
    const lubanReferencePolledOrderIds = await pollLubanUncertainPlacements(providerOverride, stats);

    const xenaOrdersMissingProviderId = await Order.find({
        status: ORDER_STATUS.PROCESSING,
        executionType: ORDER_EXECUTION_TYPES.AUTOMATIC,
        providerCode: 'xena-recharge',
        $or: [
            { providerOrderId: null },
            { providerOrderId: '' },
        ],
    }).populate('productId', 'provider').limit(200);

    // A Xena POST is fenced by a durable provider-wide gate. Its live owner
    // may intentionally be PROCESSING without a recharge id while preflight or
    // dispatch is in progress; only the gate state machine may resolve it.
    const xenaGateProtectedOrderIds = await getXenaOrdersProtectedByPlacementGate(xenaOrdersMissingProviderId);

    for (const order of xenaOrdersMissingProviderId) {
        if (xenaGateProtectedOrderIds.has(String(order._id))) continue;
        try {
            const manualReviewOrder = await moveOrderToManualReview(order, {
                providerOrderId: null,
                providerStatus: 'Unknown',
                providerErrorCode: 'XENA_RECHARGE_ID_MISSING',
                providerErrorMessage: 'Xena recharge id is missing; order requires manual reconciliation.',
                rawResponse: order.providerRawResponse || { errorCode: 'XENA_RECHARGE_ID_MISSING' },
            }, {
                reason: 'XENA_RECHARGE_ID_MISSING',
                filter: {
                    status: ORDER_STATUS.PROCESSING,
                    providerCode: 'xena-recharge',
                    providerOrderId: { $in: [null, ''] },
                },
            });
            if (manualReviewOrder) stats.manualReview++;
        } catch (err) {
            stats.errors.push(`[XENA_MISSING_ID:${order._id}] ${err.message}`);
        }
    }

    // ── 1. Fetch all PROCESSING automatic orders with a provider-side ID ──────
    const normalPollingQuery = {
        status: ORDER_STATUS.PROCESSING,
        executionType: ORDER_EXECUTION_TYPES.AUTOMATIC,
        providerOrderId: { $ne: null },
    };
    // A reference recovery that just found a provider ID already applied this
    // cycle's status; don't immediately count it again in the legacy batch.
    const alreadyReferencePolled = new Set([
        ...referencePolledOrderIds,
        ...lubanReferencePolledOrderIds,
    ]);
    if (alreadyReferencePolled.size) {
        normalPollingQuery._id = { $nin: [...alreadyReferencePolled] };
    }
    const processingOrders = await Order.find(normalPollingQuery)
        .sort({ lastCheckedAt: 1 }).limit(200);  // oldest-checked first, cap 200/run

    if (!processingOrders.length) return stats;

    // ── 2. Dead-Letter Kill-Switch ────────────────────────────────────────────
    // Partition orders into exhausted (retryCount >= MAX_RETRY_COUNT) and healthy.
    // Exhausted orders are moved to MANUAL_REVIEW RIGHT NOW — NO provider API call
    // is made for them. This prevents infinite loops when a provider goes offline.
    const exhausted = [];
    const healthy   = [];

    for (const order of processingOrders) {
        if (order.retryCount >= MAX_RETRY_COUNT) {
            exhausted.push(order);
        } else {
            healthy.push(order);
        }
    }

    if (exhausted.length) {
        const now = new Date();
        console.warn(
            `[FulfillmentCron] Kill-switch: ${exhausted.length} order(s) exceeded ` +
            `MAX_RETRY_COUNT (${MAX_RETRY_COUNT}) — moving to MANUAL_REVIEW.`
        );

        await Promise.all(exhausted.map(async (order) => {
            try {
                const manualReviewOrder = await Order.findByIdAndUpdate(order._id, {
                    $set: {
                        status: ORDER_STATUS.MANUAL_REVIEW,
                        lastCheckedAt: now,
                    },
                }, { new: true });

                createAuditLog({
                    actorId:    order.userId,
                    actorRole:  ACTOR_ROLES.SYSTEM,
                    action:     PROVIDER_ACTIONS.RETRY_LIMIT_EXCEEDED,
                    entityType: ENTITY_TYPES.ORDER,
                    entityId:   order._id,
                    metadata: {
                        orderId:        order._id.toString(),
                        providerOrderId: order.providerOrderId,
                        providerCode:   order.providerCode,
                        retryCount:     order.retryCount,
                        maxRetryCount:  MAX_RETRY_COUNT,
                        reason:         'PROVIDER_OFFLINE_OR_STUCK',
                    },
                });

                notifyOrderManualReview(manualReviewOrder || order, { reason: 'PROVIDER_OFFLINE_OR_STUCK' });

                stats.manualReview++;
                console.warn(
                    `[FulfillmentCron] Order ${order._id} (provider: ${order.providerCode}) ` +
                    `→ MANUAL_REVIEW (retryCount=${order.retryCount})`
                );
            } catch (err) {
                stats.errors.push(`[DLQ:${order._id}] ${err.message}`);
                console.error(
                    `[FulfillmentCron] Failed to move order ${order._id} to MANUAL_REVIEW:`,
                    err.message
                );
            }
        }));
    }

    // Bail early if every order was exhausted
    if (!healthy.length) {
        console.log(
            `[FulfillmentCron] Done (all orders exhausted). ` +
            `manualReview=${stats.manualReview} errors=${stats.errors.length}`
        );
        return stats;
    }

    stats.checked = healthy.length;
    console.log(`[FulfillmentCron] Checking ${healthy.length} healthy PROCESSING order(s)…`);


    // ── Helper: process results from a single provider batch ─────────────────
    const _applyResults = async (orders, statusResults) => {
        const resultMap = new Map(
            statusResults.map((r) => [String(r.providerOrderId), r])
        );

        for (const order of orders) {
            const statusResult = resultMap.get(String(order.providerOrderId));

            if (!statusResult) {
                // Provider didn't include this order  — skip this cycle
                stats.pending++;
                continue;
            }

            try {
                const { action } = await processOrderStatusResult(order, statusResult);
                if (action === 'completed') stats.completed++;
                else if (action === 'failed') stats.failed++;
                else if (action === 'manualReview') stats.manualReview++;
                else stats.pending++;
            } catch (err) {
                stats.errors.push(`[${order._id}] ${err.message}`);
                console.error(`[FulfillmentCron] Error processing order ${order._id}:`, err.message);
                stats.pending++;
            }
        }
    };

    // ── Test / single-provider override ──────────────────────────────────────
    if (providerOverride) {
        const ids = healthy.map((o) => o.providerOrderId);
        let statusResults = [];
        try {
            // Support both method names for test mocks
            const batchFn = providerOverride.checkOrdersBatch ?? providerOverride.checkOrders;
            statusResults = await batchFn.call(providerOverride, ids);
        } catch (err) {
            stats.errors.push(`Batch check failed: ${err.message}`);
            console.error('[FulfillmentCron] checkOrders error (override):', err.message);
            return stats;
        }
        await _applyResults(healthy, statusResults);
        console.log(`[FulfillmentCron] Done (override). completed=${stats.completed} failed=${stats.failed} pending=${stats.pending}`);
        return stats;
    }

    // ── Production: group by order.providerCode (snapshot, race-condition safe) ──
    const groupsByCode = new Map();
    for (const order of healthy) {
        const code = String(order.providerCode || '').toLowerCase().trim() || '_unknown';
        if (!groupsByCode.has(code)) groupsByCode.set(code, []);
        groupsByCode.get(code).push(order);
    }

    for (const [code, orders] of groupsByCode) {
        try {
            // ── Resolve provider doc by slug snapshot (not by product) ────────
            const { Provider } = require('../providers/provider.model');
            const providerDoc = await Provider.findOne({
                $or: [
                    { slug: code },
                    { name: { $regex: `^${_escapeRegex(code)}$`, $options: 'i' } },
                ],
                isActive: true,
            });

            if (!providerDoc) {
                console.warn(
                    `[FulfillmentCron] No active provider for code "${code}" —` +
                    ` skipping ${orders.length} order(s). ` +
                    `(Provider may have been deactivated or renamed.)`
                );
                orders.forEach(() => stats.pending++);
                continue;
            }

            const adapter = getProviderAdapter(providerDoc);
            const ids = orders.map((o) => o.providerOrderId);

            // ── Call the provider batch-check endpoint ────────────────────────
            let statusResults = [];
            try {
                // Adapters expose checkOrders(); base may also alias checkOrdersBatch()
                const batchFn = adapter.checkOrders?.bind(adapter)
                    ?? adapter.checkOrdersBatch?.bind(adapter);

                if (!batchFn) {
                    throw new Error(`Adapter for "${code}" has no checkOrders / checkOrdersBatch method.`);
                }

                statusResults = await batchFn(ids);
            } catch (batchErr) {
                // Classify: transient network / 5xx → leave PROCESSING, do NOT fail orders.
                // Hard error (adapter bug, auth failure) → log as error.
                const isTransient =
                    batchErr.code === 'ECONNABORTED' ||
                    batchErr.code === 'ETIMEDOUT'    ||
                    batchErr.code === 'ECONNRESET'   ||
                    (batchErr.response?.status ?? 0) >= 500 ||
                    String(batchErr.message ?? '').toLowerCase().includes('timeout');

                console[isTransient ? 'warn' : 'error'](
                    `[FulfillmentCron] ${isTransient ? 'Transient error' : 'Error'} ` +
                    `checking batch for "${code}" (${orders.length} orders):`,
                    batchErr.message
                );

                // Leave all orders in this group PROCESSING  — cron will retry.
                orders.forEach(() => stats.pending++);
                stats.errors.push(`[${code}] ${batchErr.message}`);
                continue;   // don't crash the loop for other providers
            }

            await _applyResults(orders, statusResults);

        } catch (groupErr) {
            // Unexpected crash (e.g. DB error) — log but keep going
            console.error(`[FulfillmentCron] Group "${code}" crashed:`, groupErr.message);
            orders.forEach(() => stats.errors.push(`[${code}] ${groupErr.message}`));
        }
    }

    console.log(
        `[FulfillmentCron] Done. ` +
        `checked=${stats.checked} completed=${stats.completed} ` +
        `failed=${stats.failed} pending=${stats.pending} ` +
        `manualReview=${stats.manualReview} errors=${stats.errors.length}`
    );
    return stats;
};

/**
 * Bounded financial reconciliation for terminal failures. This is intentionally
 * callable rather than scheduled independently: the existing fulfillment job or
 * an admin recovery action can invoke it without adding a noisy second scanner.
 */
const reconcileFailedOrderRefunds = async ({ limit = 100 } = {}) => {
    const safeLimit = Math.min(Math.max(Number.parseInt(limit, 10) || 100, 1), 200);
    const orders = await Order.find({ status: ORDER_STATUS.FAILED })
        .sort({ failedAt: 1, createdAt: 1 })
        .limit(safeLimit);
    const stats = { checked: orders.length, refunded: 0, reconciled: 0, skippedNoDebit: 0, errors: [] };

    for (const order of orders) {
        try {
            const hadRefundLedger = await WalletTransaction.exists({
                reference: order._id,
                type: 'REFUND',
                semanticType: LEDGER_TRANSACTION_TYPES.ORDER_REFUND,
            });

            // A completed refund ledger is sufficient evidence that only the
            // order metadata needs repair. For a missing refund, require a
            // matching order-debit ledger before compensating a historical
            // FAILED order. This prevents the periodic recovery pass from
            // crediting legacy/manual failures that were never charged.
            if (!hadRefundLedger) {
                const hadDebitLedger = await WalletTransaction.exists({
                    reference: order._id,
                    type: 'DEBIT',
                    semanticType: {
                        $in: [
                            LEDGER_TRANSACTION_TYPES.ORDER_DEBIT,
                            LEDGER_TRANSACTION_TYPES.DEBIT,
                        ],
                    },
                });
                if (!hadDebitLedger) {
                    stats.skippedNoDebit += 1;
                    continue;
                }
            }

            const refunded = await refundFailedOrder(order, {
                source: 'failed_order_reconciliation',
                reason: 'FAILED_ORDER_REFUND_RECOVERY',
                providerRejected: true,
            });
            if (refunded) stats.refunded += 1;
            else if (hadRefundLedger && (!order.refunded || !order.refundedAt)) stats.reconciled += 1;
        } catch (err) {
            stats.errors.push(`[${order._id}] ${err.message}`);
        }
    }

    return stats;
};

// Recovery never dispatches FazerCards. Its only placement action is to claim
// a bounded local lease and make an unresolved submission visible to operators.
// This is deliberately separate from provider polling: a missing remote id is
// not evidence that the provider did not accept the original POST.
const recoverFazerCardsFinancialSafety = async ({ limit = 25, leaseMs = 300000 } = {}) => {
    const safeLimit = Math.min(Math.max(Number.parseInt(limit, 10) || 25, 1), 200);
    const safeLeaseMs = Math.min(Math.max(Number.parseInt(leaseMs, 10) || 300000, 30000), 30 * 60 * 1000);
    const now = new Date();
    const stats = { scanned: 0, leased: 0, manualReview: 0, skipped: 0, errors: [] };
    const candidates = await Order.find({
        providerCode: { $in: ['fazer_cards', 'fazer-cards', 'fazercards'] },
        status: { $in: [ORDER_STATUS.PROCESSING, ORDER_STATUS.MANUAL_REVIEW] },
        fazerCardsPlacementState: { $in: ['CLAIMED', 'SUBMITTED', 'AMBIGUOUS'] },
        $or: [{ fazerCardsRecoveryLeaseUntil: null }, { fazerCardsRecoveryLeaseUntil: { $lte: now } }],
    }).sort({ fazerCardsPlacementClaimedAt: 1, createdAt: 1 }).limit(safeLimit).lean();
    stats.scanned = candidates.length;
    for (const candidate of candidates) {
        const token = new mongoose.Types.ObjectId().toString();
        const leased = await Order.findOneAndUpdate({
            _id: candidate._id,
            status: { $in: [ORDER_STATUS.PROCESSING, ORDER_STATUS.MANUAL_REVIEW] },
            fazerCardsPlacementState: { $in: ['CLAIMED', 'SUBMITTED', 'AMBIGUOUS'] },
            $or: [{ fazerCardsRecoveryLeaseUntil: null }, { fazerCardsRecoveryLeaseUntil: { $lte: now } }],
        }, { $set: { fazerCardsRecoveryLeaseToken: token, fazerCardsRecoveryLeaseUntil: new Date(now.getTime() + safeLeaseMs), fazerCardsRecoveryLastAt: now }, $inc: { fazerCardsRecoveryAttempts: 1 } }, { new: true });
        if (!leased) { stats.skipped += 1; continue; }
        stats.leased += 1;
        try {
            // A providerOrderId gives the ordinary poller a correlation path;
            // do not change its state here. Without it we require review.
            if (leased.providerOrderId) { stats.skipped += 1; continue; }
            const updated = await Order.findOneAndUpdate({ _id: leased._id, fazerCardsRecoveryLeaseToken: token }, {
                $set: {
                    status: ORDER_STATUS.MANUAL_REVIEW,
                    fazerCardsPlacementState: 'AMBIGUOUS',
                    fazerCardsRecoveryReason: 'FAZERCARDS_PLACEMENT_CORRELATION_REQUIRED',
                    providerErrorCode: 'FAZERCARDS_PLACEMENT_CORRELATION_REQUIRED',
                    providerErrorMessage: 'FazerCards placement has no reliable provider order correlation; manual reconciliation is required.',
                    rejectionReason: 'FazerCards placement outcome remains ambiguous; automatic retry and refund are blocked.',
                    lastCheckedAt: new Date(),
                },
            }, { new: true });
            if (updated) { stats.manualReview += 1; notifyOrderManualReview(updated, { reason: 'FAZERCARDS_PLACEMENT_CORRELATION_REQUIRED', source: 'fazercards_recovery' }); }
        } catch (err) { stats.errors.push(`[${candidate._id}] ${err.message}`); }
    }
    return stats;
};

module.exports = {
    executeOrder,
    refundFailedOrder,
    processOrderStatusResult,
    pollProcessingOrders,
    reconcileFailedOrderRefunds,
    recoverFazerCardsFinancialSafety,
};
