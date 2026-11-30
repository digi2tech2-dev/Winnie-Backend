'use strict';

const orderService = require('../modules/orders/order.service');
const { createTamaraOrderCheckout } = require('../modules/payments/tamara/tamara.orderCheckout.service');
const { Payment } = require('../modules/payments/payment.model');
const { Currency } = require('../modules/currency/currency.model');
const { ORDER_PAYMENT_METHODS, ORDER_STATUS } = require('../modules/orders/order.model');
const { BusinessRuleError } = require('../shared/errors/AppError');
const { invalidateCurrencyCache } = require('../services/currencyConverter.service');
const {
    connectTestDB,
    disconnectTestDB,
    clearCollections,
    createCustomer,
    createGroup,
    createProduct,
    freshUser,
    countTransactions,
} = require('./testHelpers');

describe('Tamara pending order snapshot', () => {
    let group;

    beforeAll(async () => {
        await connectTestDB();
    });

    afterAll(async () => {
        await disconnectTestDB();
    });

    beforeEach(async () => {
        await clearCollections();
        group = await createGroup({ name: 'Tamara group', percentage: 0 });
        await Currency.create({
            code: 'AED',
            name: 'UAE Dirham',
            symbol: 'AED',
            platformRate: 3.67,
            purchaseRate: 3.67,
            isActive: true,
        });
        invalidateCurrencyCache('AED');
    });

    it('creates an AED pending-payment order without debiting the wallet or executing a supplier', async () => {
        const customer = await createCustomer({ groupId: group._id, walletBalance: 0, currency: 'USD' });
        const product = await createProduct({ basePrice: 10, finalPrice: 10 });
        const quote = await orderService.quoteOrder({
            userId: customer._id, productId: product._id, quantity: 1,
            settlementCurrency: 'AED', paymentMethod: 'TAMARA',
        });

        const result = await orderService.createPendingTamaraOrder({
            userId: customer._id,
            productId: product._id,
            quantity: 1,
            quoteId: quote.quoteId,
            tamaraCurrency: 'AED',
            idempotencyKey: 'tamara-pending-order',
        });

        expect(result.idempotent).toBe(false);
        expect(result.order.status).toBe(ORDER_STATUS.PENDING_PAYMENT);
        expect(result.order.paymentMethod).toBe(ORDER_PAYMENT_METHODS.TAMARA);
        expect(result.order.currency).toBe('AED');
        expect(result.order.chargedAmount).toBe(36.7);
        expect(result.order.walletDeducted).toBe(0);
        expect(String(result.order.creditUsedAmount)).toBe('0');

        expect((await freshUser(customer._id)).walletBalance).toBe(0);
        expect(await countTransactions(customer._id)).toBe(0);

        const repeated = await orderService.createPendingTamaraOrder({
            userId: customer._id,
            productId: product._id,
            quantity: 1,
            quoteId: quote.quoteId,
            tamaraCurrency: 'AED',
            idempotencyKey: 'tamara-pending-order',
        });
        expect(repeated.idempotent).toBe(true);
        expect(repeated.order._id.toString()).toBe(result.order._id.toString());

        await expect(orderService.markOrderAsFailed(result.order._id)).rejects.toMatchObject({
            code: 'EXTERNAL_PAYMENT_REFUND_REQUIRED',
        });
    });

    it('creates exactly one hosted Tamara checkout for repeated customer submission', async () => {
        const customer = await createCustomer({ groupId: group._id, walletBalance: 0, currency: 'USD' });
        const product = await createProduct({ basePrice: 10, finalPrice: 10 });
        const quote = await orderService.quoteOrder({
            userId: customer._id, productId: product._id, quantity: 1,
            settlementCurrency: 'AED', paymentMethod: 'TAMARA',
        });
        const createSession = jest.fn().mockResolvedValue({
            tamaraOrderId: 'tamara-order-1',
            checkoutId: 'tamara-checkout-1',
            checkoutUrl: 'https://checkout.tamara.co/session/tamara-checkout-1',
            providerStatus: 'new',
        });
        const input = {
            userId: customer._id,
            productId: product._id,
            quantity: 1,
            quoteId: quote.quoteId,
            idempotencyKey: 'tamara-hosted-checkout',
            shippingAddress: {
                firstName: 'Mona', lastName: 'Ali', line1: '42 King Road', city: 'Dubai',
                region: 'Dubai', countryCode: 'AE', phone: '+971500000000',
            },
            tamaraRuntimeConfig: {
                returnUrl: 'https://winniehub.ae/payment/tamara/return',
                cancelUrl: 'https://winniehub.ae/payment/tamara/cancel',
            },
            createSession,
        };

        const first = await createTamaraOrderCheckout(input);
        const second = await createTamaraOrderCheckout(input);

        expect(first.orderStatus).toBe(ORDER_STATUS.PENDING_PAYMENT);
        expect(first.currency).toBe('AED');
        expect(first.checkoutUrl).toBe('https://checkout.tamara.co/session/tamara-checkout-1');
        expect(second.idempotent).toBe(true);
        expect(second.paymentId).toBe(first.paymentId);
        expect(createSession).toHaveBeenCalledTimes(1);
        expect(await countTransactions(customer._id)).toBe(0);

        const payment = await Payment.findById(first.paymentId);
        expect(payment.gatewayPaymentId).toBe('tamara-order-1');
        expect(payment.checkoutCreationState).toBe('CREATED');
        expect(payment.walletTransactionId).toBeNull();

        const savedCustomer = await freshUser(customer._id);
        expect(savedCustomer.tamaraProfile).toMatchObject({
            firstName: 'Mona',
            lastName: 'Ali',
            line1: '42 King Road',
            city: 'Dubai',
            region: 'Dubai',
            countryCode: 'AE',
            phone: '+971500000000',
        });
    });

    it('stores only safe diagnostics when Tamara rejects checkout creation', async () => {
        const customer = await createCustomer({ groupId: group._id, walletBalance: 0, currency: 'USD' });
        const product = await createProduct({ basePrice: 10, finalPrice: 10 });
        const quote = await orderService.quoteOrder({
            userId: customer._id, productId: product._id, quantity: 1,
            settlementCurrency: 'AED', paymentMethod: 'TAMARA',
        });
        const rejection = new BusinessRuleError('Customer-safe failure', 'TAMARA_CHECKOUT_REJECTED');
        rejection.httpStatus = 403;
        rejection.providerCode = 'merchant_not_enabled';
        rejection.providerRequestId = 'tamara-request-123';
        rejection.providerMessageCategory = 'MERCHANT_CONFIGURATION';
        rejection.providerResponseShape = 'object:message';
        const createSession = jest.fn().mockRejectedValue(rejection);

        await expect(createTamaraOrderCheckout({
            userId: customer._id,
            productId: product._id,
            quantity: 1,
            quoteId: quote.quoteId,
            idempotencyKey: 'tamara-rejected-checkout',
            shippingAddress: {
                firstName: 'Mona', lastName: 'Ali', line1: '42 King Road', city: 'Dubai',
                region: 'Dubai', countryCode: 'AE', phone: '+971500000000',
            },
            tamaraRuntimeConfig: {
                returnUrl: 'https://winniehub.ae/payment/tamara/return',
                cancelUrl: 'https://winniehub.ae/payment/tamara/cancel',
            },
            createSession,
        })).rejects.toMatchObject({ code: 'TAMARA_CHECKOUT_REJECTED' });

        const payment = await Payment.findOne({ gateway: 'TAMARA' });
        expect(payment.status).toBe('FAILED');
        expect(payment.metadata.tamaraCheckoutFailure).toMatchObject({
            code: 'TAMARA_CHECKOUT_REJECTED',
            httpStatus: 403,
            providerCode: 'merchant_not_enabled',
            providerRequestId: 'tamara-request-123',
            providerMessageCategory: 'MERCHANT_CONFIGURATION',
            providerResponseShape: 'object:message',
        });
        expect(await countTransactions(customer._id)).toBe(0);
    });
});
