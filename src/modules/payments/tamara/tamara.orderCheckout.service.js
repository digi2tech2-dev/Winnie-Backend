'use strict';

const crypto = require('crypto');
const { Payment } = require('../payment.model');
const {
    PAYMENT_GATEWAYS,
    PAYMENT_METHODS,
    PAYMENT_PURPOSES,
    PAYMENT_STATUSES,
} = require('../payment.constants');
const { Order, ORDER_STATUS } = require('../../orders/order.model');
const orderService = require('../../orders/order.service');
const { Product } = require('../../products/product.model');
const { User } = require('../../users/user.model');
const config = require('../../../config/config');
const { BusinessRuleError, ConflictError, NotFoundError } = require('../../../shared/errors/AppError');
const { normalizeTamaraAddress } = require('./tamara.address');
const { assertTamaraMarketEligibility, savedTamaraMarket } = require('./tamara.market');
const { buildTamaraCheckoutPayload } = require('./tamara.checkout');
const { loadPurchaseLabel } = require('../../../shared/utils/purchaseLabel');
const { createCheckoutSession, getTamaraConfig } = require('./tamara.client');

const CHECKOUT_IN_PROGRESS_MESSAGE = 'Tamara checkout is being prepared. Please wait a moment and refresh your order.';
const CHECKOUT_RECONCILIATION_MESSAGE = 'Your Tamara checkout needs review. Please contact support before trying again.';

const withOrderReference = (url, orderId) => {
    const parsed = new URL(url);
    parsed.searchParams.set('orderId', String(orderId));
    return parsed.toString();
};

const serializeCheckout = (payment, order) => ({
    orderId: order._id.toString(),
    orderNumber: order.orderNumber,
    orderStatus: order.status,
    paymentId: payment._id.toString(),
    paymentStatus: payment.status,
    checkoutUrl: payment.checkoutUrl || null,
    currency: payment.currency,
    amount: payment.totalAmount,
});

const getOrCreatePayment = async ({ order, shippingAddress, idempotencyKey }) => {
    const paymentIdempotencyKey = `tamara:order:${order._id}`;
    const update = {
        $setOnInsert: {
            userId: order.userId,
            orderId: order._id,
            purpose: PAYMENT_PURPOSES.ORDER_PAYMENT,
            gateway: PAYMENT_GATEWAYS.TAMARA,
            method: PAYMENT_METHODS.ONLINE,
            amount: order.chargedAmount,
            totalAmount: order.chargedAmount,
            currency: order.currency,
            status: PAYMENT_STATUSES.PENDING,
            idempotencyKey: paymentIdempotencyKey,
            shippingAddress,
            metadata: {
                mode: 'tamara_direct_order',
                customerIdempotencyKey: idempotencyKey || null,
                walletDebited: false,
            },
        },
    };
    return Payment.findOneAndUpdate(
        { orderId: order._id },
        update,
        { new: true, upsert: true, setDefaultsOnInsert: true }
    );
};

const saveTamaraProfile = async (userId, address) => {
    const result = await User.updateOne(
        { _id: userId },
        {
            $set: {
                tamaraProfile: {
                    ...address,
                    updatedAt: new Date(),
                },
            },
        }
    );

    if (!result.matchedCount) throw new NotFoundError('User');
};

const markCheckoutAmbiguous = async (paymentId, owner, error) => {
    await Payment.updateOne(
        { _id: paymentId, checkoutCreationState: 'CLAIMED', checkoutCreationOwner: owner },
        {
            $set: {
                checkoutCreationState: 'AMBIGUOUS',
                'metadata.tamaraCheckoutFailure': {
                    code: error?.code || 'TAMARA_CHECKOUT_AMBIGUOUS',
                    at: new Date(),
                },
            },
            $unset: { checkoutCreationOwner: 1 },
        }
    );
};

const markCheckoutRejected = async (paymentId, orderId, owner, error) => {
    await Promise.all([
        Payment.updateOne(
            { _id: paymentId, checkoutCreationState: 'CLAIMED', checkoutCreationOwner: owner },
            {
                $set: {
                    status: PAYMENT_STATUSES.FAILED,
                    failedAt: new Date(),
                    checkoutCreationState: 'CREATED',
                    'metadata.tamaraCheckoutFailure': {
                        code: error?.code || 'TAMARA_CHECKOUT_REJECTED',
                        httpStatus: Number(error?.httpStatus) || null,
                        providerCode: error?.providerCode || null,
                        providerRequestId: error?.providerRequestId || null,
                        providerMessageCategory: error?.providerMessageCategory || null,
                        providerResponseShape: error?.providerResponseShape || null,
                        at: new Date(),
                    },
                },
                $unset: { checkoutCreationOwner: 1 },
            }
        ),
        Order.updateOne(
            { _id: orderId, status: ORDER_STATUS.PENDING_PAYMENT },
            { $set: { status: ORDER_STATUS.CANCELED, failedAt: new Date() } }
        ),
    ]);
};

const createTamaraOrderCheckout = async ({
    userId,
    productId,
    quantity,
    quoteId,
    orderFieldsValues = null,
    shippingAddress,
    locale = 'ar_SA',
    isMobile = false,
    idempotencyKey = null,
    auditContext = null,
    tamaraRuntimeConfig = null,
    createSession = createCheckoutSession,
} = {}) => {
    const address = normalizeTamaraAddress(shippingAddress);
    const market = assertTamaraMarketEligibility({
        markets: config.payments.tamara.markets,
        countryCode: address.countryCode,
        currency: config.payments.tamara.markets.find((item) => item.countryCode === address.countryCode)?.currency,
    });
    await saveTamaraProfile(userId, address);

    const { order, idempotent } = await orderService.createPendingTamaraOrder({
        userId,
        productId,
        quantity,
        quoteId,
        orderFieldsValues,
        tamaraCurrency: market.currency,
        tamaraMarket: market.countryCode,
        idempotencyKey,
        auditContext,
        requireQuoteConsent: true,
    });

    let payment = idempotent ? await Payment.findOne({ orderId: order._id }) : null;
    if (!payment) {
        if (order.tamaraMarket !== market.countryCode || order.currency !== market.currency) {
            throw new BusinessRuleError(CHECKOUT_RECONCILIATION_MESSAGE, 'TAMARA_MARKET_REVIEW_REQUIRED');
        }
        payment = await getOrCreatePayment({ order, shippingAddress: address, idempotencyKey });
    }
    const countryCode = savedTamaraMarket(payment, order);
    if (payment.checkoutCreationState === 'CREATED' && payment.checkoutUrl) {
        return { ...serializeCheckout(payment, order), idempotent: true };
    }
    if (payment.checkoutCreationState === 'AMBIGUOUS') {
        throw new BusinessRuleError(CHECKOUT_RECONCILIATION_MESSAGE, 'TAMARA_CHECKOUT_RECONCILIATION_REQUIRED');
    }

    // Validate and construct the entirely local payload before claiming the
    // one-way remote checkout. Local validation failures must never look like
    // an uncertain Tamara request or block a later safe retry.
    const [product, customer, successfulOrderCount] = await Promise.all([
        Product.findById(order.productId).select('_id name sku category'),
        User.findById(userId).select('_id email createdAt'),
        Order.countDocuments({ userId, status: ORDER_STATUS.COMPLETED }),
    ]);
    if (!product) throw new NotFoundError('Product');
    if (!customer) throw new NotFoundError('User');
    // WEB-013: Tamara sees what was actually bought ("Amazon (AE) - 500 AED"), not just "500 AED".
    const purchaseName = (await loadPurchaseLabel(product)).slice(0, 255);
    const tamaraProduct = { _id: product._id, sku: product.sku, name: purchaseName || product.name };

    const runtime = tamaraRuntimeConfig || getTamaraConfig(countryCode);
    const payload = buildTamaraCheckoutPayload({
        markets: config.payments.tamara.markets,
        order,
        product: tamaraProduct,
        customer,
        shippingAddress: payment.shippingAddress,
        merchantUrls: {
            success: withOrderReference(runtime.returnUrl, order._id),
            cancel: withOrderReference(runtime.cancelUrl, order._id),
            failure: withOrderReference(runtime.cancelUrl, order._id),
        },
        locale,
        isMobile,
        successfulOrderCount,
    });

    const owner = crypto.randomUUID();
    payment = await Payment.findOneAndUpdate(
        { _id: payment._id, checkoutCreationState: 'UNCLAIMED', gatewayCreated: false },
        {
            $set: {
                checkoutCreationState: 'CLAIMED',
                checkoutCreationClaimedAt: new Date(),
                checkoutCreationOwner: owner,
            },
        },
        { new: true }
    );
    if (!payment) {
        const current = await Payment.findOne({ orderId: order._id });
        if (current?.checkoutCreationState === 'CREATED' && current.checkoutUrl) {
            return { ...serializeCheckout(current, order), idempotent: true };
        }
        if (current?.checkoutCreationState === 'AMBIGUOUS') {
            throw new BusinessRuleError(CHECKOUT_RECONCILIATION_MESSAGE, 'TAMARA_CHECKOUT_RECONCILIATION_REQUIRED');
        }
        throw new ConflictError(CHECKOUT_IN_PROGRESS_MESSAGE, 'TAMARA_CHECKOUT_IN_PROGRESS');
    }

    try {
        const checkout = await createSession({ payload });
        // Keep the financial lines used to create checkout. Settlement must
        // never rebuild them from a product whose price/details may change.
        const checkoutSnapshot = {
            totalAmount: payload.total_amount,
            shippingAmount: payload.shipping_amount,
            taxAmount: payload.tax_amount,
            items: payload.items,
        };
        const update = await Payment.findOneAndUpdate(
            { _id: payment._id, checkoutCreationState: 'CLAIMED', checkoutCreationOwner: owner },
            {
                $set: {
                    gatewayPaymentId: checkout.tamaraOrderId,
                    gatewayReference: checkout.checkoutId,
                    checkoutUrl: checkout.checkoutUrl,
                    gatewayCreated: true,
                    gatewayCreatedAt: new Date(),
                    checkoutCreationState: 'CREATED',
                    'metadata.tamara': {
                        orderId: checkout.tamaraOrderId,
                        checkoutId: checkout.checkoutId,
                        providerStatus: checkout.providerStatus,
                        checkoutSnapshot,
                    },
                },
                $unset: { checkoutCreationOwner: 1 },
            },
            { new: true }
        );
        if (!update) {
            await markCheckoutAmbiguous(payment._id, owner, { code: 'TAMARA_CHECKOUT_CLAIM_LOST' });
            throw new BusinessRuleError(CHECKOUT_RECONCILIATION_MESSAGE, 'TAMARA_CHECKOUT_RECONCILIATION_REQUIRED');
        }
        return { ...serializeCheckout(update, order), idempotent: false };
    } catch (error) {
        if (error?.code === 'TAMARA_CHECKOUT_REJECTED') {
            await markCheckoutRejected(payment._id, order._id, owner, error);
        } else {
            await markCheckoutAmbiguous(payment._id, owner, error);
        }
        throw error;
    }
};

module.exports = { createTamaraOrderCheckout };
