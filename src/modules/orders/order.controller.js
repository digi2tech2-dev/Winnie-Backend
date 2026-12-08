'use strict';

const orderService = require('./order.service');
const { createTamaraOrderCheckout } = require('../payments/tamara/tamara.orderCheckout.service');
const { getTamaraConfig } = require('../payments/tamara/tamara.client');
const config = require('../../config/config');
const { assertTamaraMarketEligibility } = require('../payments/tamara/tamara.market');
const { sendSuccess, sendCreated, sendPaginated } = require('../../shared/utils/apiResponse');
const catchAsync = require('../../shared/utils/catchAsync');

// ── Customer Endpoints ────────────────────────────────────────────────────────

const createOrder = catchAsync(async (req, res) => {
    const { productId, quantity, quoteId, orderFieldsValues, dynamicData, link, target } = req.body;
    const customerInput = req.validatedDynamicInput || null;

    // Merge top-level link/target into orderFieldsValues so they always
    // reach customerInput (SMM providers need these as provider params).
    const mergedFields = { ...dynamicData, ...orderFieldsValues };
    if (link && !mergedFields.link) mergedFields.link = link;
    if (target && !mergedFields.target) mergedFields.target = target;
    const finalFields = Object.keys(mergedFields).length > 0 ? mergedFields : null;

    // Extract optional idempotency key from header
    const idempotencyKey = req.headers['idempotency-key'] || null;

    const auditContext = {
        actorId: req.user._id,
        actorRole: req.user.role,
        ipAddress: req.ip ?? null,
        userAgent: req.get('User-Agent') ?? null,
    };

    const { order, idempotent } = await orderService.createOrder({
        userId: req.user._id,
        productId,
        quantity: parseInt(quantity, 10),
        idempotencyKey,
        orderFieldsValues: finalFields,
        customerInput,
        quoteId,
        requireQuoteConsent: req.user.role === 'CUSTOMER',
        auditContext,
    });

    if (idempotent) {
        return sendSuccess(res, order, 'Order already exists (idempotent response).');
    }

    sendCreated(res, order, 'Order placed successfully.');
});

const quoteOrder = catchAsync(async (req, res) => {
    const quote = await orderService.quoteOrder({
        userId: req.user._id,
        productId: req.body.productId,
        quantity: parseInt(req.body.quantity, 10),
    });

    sendSuccess(res, quote, 'Order quote calculated successfully.');
});

const quoteTamaraOrder = catchAsync(async (req, res) => {
    // Do not advertise a payment method whose server credentials are absent.

    const countryCode = String(req.body.countryCode || 'AE').trim().toUpperCase();
    const configuredMarket = config.payments.tamara.markets.find((market) => market.countryCode === countryCode);
    const market = assertTamaraMarketEligibility({
        markets: config.payments.tamara.markets,
        countryCode,
        currency: configuredMarket?.currency,
    });
    getTamaraConfig(market.countryCode);
    const quote = await orderService.quoteOrder({
        userId: req.user._id,
        productId: req.body.productId,
        quantity: parseInt(req.body.quantity, 10),
        settlementCurrency: market.currency,
        paymentMethod: 'TAMARA',
    });
    sendSuccess(res, quote, 'Tamara order quote calculated successfully.');
});

const createTamaraCheckout = catchAsync(async (req, res) => {
    const mergedFields = { ...req.body.dynamicData, ...req.body.orderFieldsValues };
    const result = await createTamaraOrderCheckout({
        userId: req.user._id,
        productId: req.body.productId,
        quantity: req.body.quantity,
        quoteId: req.body.quoteId,
        orderFieldsValues: Object.keys(mergedFields).length ? mergedFields : null,
        shippingAddress: req.body.shippingAddress,
        locale: req.body.locale || 'ar_SA',
        isMobile: req.body.isMobile === true,
        idempotencyKey: req.get('Idempotency-Key') || req.body.idempotencyKey || null,
        auditContext: {
            actorId: req.user._id,
            actorRole: req.user.role,
            ipAddress: req.ip ?? null,
            userAgent: req.get('User-Agent') ?? null,
        },
    });

    const respond = result.idempotent ? sendSuccess : sendCreated;
    respond(res, result, result.idempotent ? 'Tamara checkout already exists.' : 'Tamara checkout created.');
});

const getMyOrders = catchAsync(async (req, res) => {
    const page = parseInt(req.query.page, 10) || 1;
    const limit = Math.min(parseInt(req.query.limit, 10) || 20, 100);

    const { orders, pagination } = await orderService.listOrdersForUser(req.user._id, {
        page,
        limit,
    });

    sendPaginated(res, orders, pagination, 'Orders retrieved successfully.');
});

const getMyOrder = catchAsync(async (req, res) => {
    const order = await orderService.getOrderById(req.params.id, req.user._id);
    sendSuccess(res, order);
});

const revealDeliveredCodes = catchAsync(async (req, res) => {
    const auditContext = {
        actorId: req.user._id,
        actorRole: req.user.role,
        ipAddress: req.ip ?? null,
        userAgent: req.get('User-Agent') ?? null,
    };
    const result = await orderService.revealDeliveredCodes(req.params.id, req.user._id, auditContext);
    sendSuccess(res, result, 'Delivered codes revealed successfully.');
});

// ── Admin Endpoints ───────────────────────────────────────────────────────────

const getAllOrders = catchAsync(async (req, res) => {
    const page = parseInt(req.query.page, 10) || 1;
    const limit = Math.min(parseInt(req.query.limit, 10) || 20, 100);
    const { status } = req.query;

    const { orders, pagination } = await orderService.listAllOrders({ page, limit, status });
    sendPaginated(res, orders, pagination, 'Orders retrieved successfully.');
});

const adminGetOrder = catchAsync(async (req, res) => {
    const order = await orderService.getOrderById(req.params.id);
    sendSuccess(res, order);
});

const failOrder = catchAsync(async (req, res) => {
    const order = await orderService.markOrderAsFailed(req.params.id);
    sendSuccess(res, order, 'Order marked as failed and refund issued.');
});

const completeOrder = catchAsync(async (req, res) => {
    const order = await orderService.markOrderAsCompleted(req.params.id);
    sendSuccess(res, order, 'Order marked as completed.');
});

module.exports = {
    createOrder,
    quoteOrder,
    quoteTamaraOrder,
    createTamaraCheckout,
    getMyOrders,
    getMyOrder,
    revealDeliveredCodes,
    getAllOrders,
    adminGetOrder,
    failOrder,
    completeOrder,
};
