'use strict';

const jwt = require('jsonwebtoken');
const tokens = require('../config/config').payments.tamara.notificationTokens;
const { verifyTamaraNotification, normalizeTamaraWebhook } = require('../modules/payments/tamara/tamara.webhook');
const { processTamaraWebhook } = require('../modules/payments/tamara/tamara.webhook.service');
const { Payment } = require('../modules/payments/payment.model');
const { Order, ORDER_STATUS, ORDER_PAYMENT_METHODS } = require('../modules/orders/order.model');
const { PAYMENT_GATEWAYS, PAYMENT_METHODS, PAYMENT_PURPOSES, PAYMENT_STATUSES } = require('../modules/payments/payment.constants');
const { refundFailedOrder } = require('../modules/orders/orderFulfillment.service');
const { connectTestDB, disconnectTestDB, clearCollections, createCustomer, createGroup, createProduct, freshUser } = require('./testHelpers');

describe('Tamara webhook verification', () => {
    const secret = 'tamara-test-notification-secret';
    const signedToken = () => jwt.sign({ scope: 'webhook' }, secret, {
        algorithm: 'HS256', issuer: 'Tamara', expiresIn: '5m',
    });

    beforeEach(() => { tokens.AE = secret; });
    afterEach(() => { delete tokens.AE; });

    it('requires matching query and bearer JWT tokens signed by Tamara', () => {
        const token = signedToken();
        expect(verifyTamaraNotification({
            query: { tamaraToken: token }, headers: { authorization: `Bearer ${token}` },
        })).toMatchObject({ verifiedMarket: 'AE', claims: { iss: 'Tamara', scope: 'webhook' } });
    });

    it.each([
        [{}, 'TAMARA_WEBHOOK_INVALID_TOKEN'],
        [{ query: { tamaraToken: signedToken() }, headers: { authorization: 'Bearer other' } }, 'TAMARA_WEBHOOK_INVALID_TOKEN'],
    ])('rejects an untrusted notification', (input, code) => {
        try { verifyTamaraNotification(input); throw new Error('Expected rejection.'); }
        catch (error) { expect(error).toMatchObject({ code }); }
    });

    it('normalizes only known order lifecycle events', () => {
        expect(normalizeTamaraWebhook({
            order_id: 'tamara-1', order_reference_id: 'local-1', order_number: '10001', event_type: 'order_authorised', data: [],
        })).toMatchObject({ eventType: 'order_authorised', tamaraOrderId: 'tamara-1', orderReferenceId: 'local-1' });
        expect(() => normalizeTamaraWebhook({ event_type: 'forged' })).toThrow('Invalid Tamara webhook payload');
    });
});

describe('Tamara webhook fulfillment boundary', () => {
    const secret = 'tamara-test-notification-secret';
    const signedToken = () => jwt.sign({ scope: 'webhook' }, secret, {
        algorithm: 'HS256', issuer: 'Tamara', expiresIn: '5m',
    });

    beforeAll(connectTestDB);
    afterAll(disconnectTestDB);
    beforeEach(async () => {
        tokens.AE = secret;
        await clearCollections();
    });
    afterAll(() => { delete tokens.AE; });

    it('starts a Tamara-authorised order once and never credits its wallet on failure', async () => {
        const group = await createGroup({ percentage: 0 });
        const user = await createCustomer({ groupId: group._id, walletBalance: 12, currency: 'AED' });
        const product = await createProduct();
        const order = await Order.create({
            userId: user._id, productId: product._id, orderNumber: 97001, quantity: 1,
            unitPrice: '10', totalPrice: '36.7', basePriceSnapshot: '10', markupPercentageSnapshot: 0,
            finalPriceCharged: '10', profitUsd: '0', walletDeducted: 0, creditUsedAmount: '0',
            paymentMethod: ORDER_PAYMENT_METHODS.TAMARA, currency: 'AED', usdAmount: '10', chargedAmount: 36.7,
            status: ORDER_STATUS.PENDING_PAYMENT,
        });
        const payment = await Payment.create({
            userId: user._id, orderId: order._id, purpose: PAYMENT_PURPOSES.ORDER_PAYMENT,
            shippingAddress: { countryCode: 'AE' },
            gateway: PAYMENT_GATEWAYS.TAMARA, method: PAYMENT_METHODS.ONLINE,
            amount: 36.7, totalAmount: 36.7, currency: 'AED', status: PAYMENT_STATUSES.PENDING,
            gatewayPaymentId: 'tamara-authorised-1', gatewayCreated: true,
        });
        const token = signedToken();
        const input = {
            payload: {
                order_id: 'tamara-authorised-1', order_reference_id: String(order._id),
                order_number: String(order.orderNumber), event_type: 'order_authorised',
            },
            query: { tamaraToken: token }, headers: { authorization: `Bearer ${token}` },
            rawBody: Buffer.from('tamara-authorised-1'),
            execute: jest.fn().mockResolvedValue({ placed: true }),
        };

        await processTamaraWebhook(input);
        await processTamaraWebhook(input);

        expect(input.execute).toHaveBeenCalledTimes(1);
        expect((await Order.findById(order._id)).status).toBe(ORDER_STATUS.PROCESSING);
        expect((await Payment.findById(payment._id)).status).toBe(PAYMENT_STATUSES.SUCCEEDED);
        expect(await refundFailedOrder(await Order.findById(order._id))).toBe(false);
        expect((await freshUser(user._id)).walletBalance).toBe(12);
    });

    it('does not schedule a second cancellation when Tamara already canceled a pending order', async () => {
        const group = await createGroup({ percentage: 0 });
        const user = await createCustomer({ groupId: group._id, currency: 'AED' });
        const product = await createProduct();
        const order = await Order.create({
            userId: user._id, productId: product._id, orderNumber: 97002, quantity: 1,
            unitPrice: '10', totalPrice: '36.7', basePriceSnapshot: '10', markupPercentageSnapshot: 0,
            finalPriceCharged: '10', profitUsd: '0', walletDeducted: 0, creditUsedAmount: '0',
            paymentMethod: ORDER_PAYMENT_METHODS.TAMARA, currency: 'AED', usdAmount: '10', chargedAmount: 36.7,
            status: ORDER_STATUS.PENDING_PAYMENT,
        });
        const payment = await Payment.create({
            userId: user._id, orderId: order._id, purpose: PAYMENT_PURPOSES.ORDER_PAYMENT,
            shippingAddress: { countryCode: 'AE' },
            gateway: PAYMENT_GATEWAYS.TAMARA, method: PAYMENT_METHODS.ONLINE,
            amount: 36.7, totalAmount: 36.7, currency: 'AED', status: PAYMENT_STATUSES.PENDING,
            gatewayPaymentId: 'tamara-canceled-1', gatewayCreated: true,
        });
        const token = signedToken();
        await processTamaraWebhook({
            payload: { order_id: 'tamara-canceled-1', order_reference_id: String(order._id), event_type: 'order_canceled' },
            query: { tamaraToken: token }, headers: { authorization: `Bearer ${token}` }, rawBody: Buffer.from('tamara-canceled-1'),
        });

        expect((await Order.findById(order._id)).status).toBe(ORDER_STATUS.CANCELED);
        expect((await Payment.findById(payment._id)).settlementState).toBe('CANCELED');
    });
});
