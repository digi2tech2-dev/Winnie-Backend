'use strict';

// WEB-013 (clear purchase names) and WEB-014 (traceable FazerCards check failures).

const jwt = require('jsonwebtoken');
const app = require('../app');
const config = require('../config/config');
const orderService = require('../modules/orders/order.service');
const { createTamaraOrderCheckout } = require('../modules/payments/tamara/tamara.orderCheckout.service');
const { Category } = require('../modules/categories/category.model');
const { Currency } = require('../modules/currency/currency.model');
const { invalidateCurrencyCache } = require('../services/currencyConverter.service');
const { buildPurchaseLabel, loadPurchaseLabel } = require('../shared/utils/purchaseLabel');
const { describeCheckFailure } = require('../modules/providers/fazercards/fazercardsLinkedAvailability.job');
const {
    connectTestDB,
    disconnectTestDB,
    clearCollections,
    createCustomer,
    createGroup,
    createProduct,
    getTransactions,
} = require('./testHelpers');

let server;
let baseUrl;

beforeAll(async () => {
    await connectTestDB();
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}/api`;
});

afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    await disconnectTestDB();
});

beforeEach(async () => {
    await clearCollections();
    await Category.deleteMany({});
});

describe('buildPurchaseLabel', () => {
    it('puts the category in front of value-only names', () => {
        expect(buildPurchaseLabel('500 AED', 'Amazon (AE)')).toBe('Amazon (AE) - 500 AED');
        expect(buildPurchaseLabel('Hiya Chat', 'Social Media Apps')).toBe('Social Media Apps - Hiya Chat');
    });

    it('does not repeat what the name already says', () => {
        expect(buildPurchaseLabel('App Store & iTunes (AE) - 100 AED', 'App Store & iTunes (AE)')).toBe('App Store & iTunes (AE) - 100 AED');
        expect(buildPurchaseLabel('PUBG Mobile (Auto) - 1800 UC', 'PUBG')).toBe('PUBG Mobile (Auto) - 1800 UC');
        expect(buildPurchaseLabel('(EU) - 50 EUR', 'Fortnite (EU)')).toBe('Fortnite (EU) - 50 EUR');
    });

    it('falls back to the product name without a category', () => {
        expect(buildPurchaseLabel('15 USD', null)).toBe('15 USD');
        expect(buildPurchaseLabel('15 USD', '')).toBe('15 USD');
    });

    it('keeps the plain name when the category id is unknown or invalid', async () => {
        const product = await createProduct({ name: '500 AED', category: 'not-an-id' });
        expect(await loadPurchaseLabel(product)).toBe('500 AED');
        const orphan = await createProduct({ name: '300 AED', category: '6ad29c2f8fcbe760153de8ef' });
        expect(await loadPurchaseLabel(orphan)).toBe('300 AED');
    });
});

describe('purchase names outside the catalogue', () => {
    let group;
    let product;

    beforeEach(async () => {
        group = await createGroup({ name: 'Default', percentage: 0 });
        const category = await Category.create({ name: 'Amazon (AE)', slug: 'amazon-ae' });
        product = await createProduct({ name: '500 AED', basePrice: 10, category: String(category._id) });
    });

    it('names the purchase in the wallet ledger and the customer order history', async () => {
        const customer = await createCustomer({ groupId: group._id, walletBalance: 100 });
        await orderService.createOrder({ userId: customer._id, productId: product._id, quantity: 1 });

        const [debit] = await getTransactions(customer._id);
        expect(debit.description).toBe('Payment for: Amazon (AE) - 500 AED x1');

        const token = jwt.sign({ id: customer._id, role: customer.role, v: customer.authVersion ?? 0 }, config.jwt.secret, { expiresIn: '1h' });
        const response = await fetch(`${baseUrl}/me/orders`, { headers: { authorization: `Bearer ${token}` } });
        const body = await response.json();
        expect(response.status).toBe(200);
        const [order] = body.data;
        expect(order.productId.name).toBe('500 AED');
        expect(order.productId.purchaseLabel).toBe('Amazon (AE) - 500 AED');
        expect(order.productId.category).toBeUndefined();

        const detail = await orderService.getOrderById(order._id, customer._id);
        expect(detail.productId.purchaseLabel).toBe('Amazon (AE) - 500 AED');
        expect(detail.productId.category).toBeUndefined();
    });

    it('sends the clear name to Tamara', async () => {
        await Currency.create({ code: 'AED', name: 'UAE Dirham', symbol: 'AED', platformRate: 3.67, purchaseRate: 3.67, isActive: true });
        invalidateCurrencyCache('AED');
        const customer = await createCustomer({ groupId: group._id, walletBalance: 0, currency: 'USD' });
        const quote = await orderService.quoteOrder({
            userId: customer._id, productId: product._id, quantity: 1,
            settlementCurrency: 'AED', paymentMethod: 'TAMARA',
        });
        const createSession = jest.fn().mockResolvedValue({
            tamaraOrderId: 'tamara-order-label',
            checkoutId: 'checkout-label',
            checkoutUrl: 'https://checkout.tamara.co/session/checkout-label',
            providerStatus: 'new',
        });

        await createTamaraOrderCheckout({
            userId: customer._id,
            productId: product._id,
            quantity: 1,
            quoteId: quote.quoteId,
            idempotencyKey: 'tamara-label',
            shippingAddress: {
                firstName: 'Mona', lastName: 'Ali', line1: '42 King Road', city: 'Dubai',
                region: 'Dubai', countryCode: 'AE', phone: '+971500000000',
            },
            tamaraRuntimeConfig: {
                returnUrl: 'https://winniehub.ae/payment/tamara/return',
                cancelUrl: 'https://winniehub.ae/payment/tamara/cancel',
            },
            createSession,
        });

        const { payload } = createSession.mock.calls[0][0];
        expect(payload.items[0].name).toBe('Amazon (AE) - 500 AED');
        expect(payload.description).toBe('Amazon (AE) - 500 AED');
        expect(payload.items[0].reference_id).toBe(String(product._id));
    });
});

describe('FazerCards availability failure details', () => {
    it('says which catalog failed and how, without secrets', () => {
        const error = Object.assign(new Error('FazerCards returned HTTP 404.'), {
            code: 'FAZERCARDS_HTTP_ERROR',
            httpStatus: 404,
            requestId: 'req-1',
            safeUpstreamMessage: 'Category not found',
            config: { headers: { 'X-API-Key': 'secret-key' } },
        });
        const detail = JSON.parse(describeCheckFailure({ family: 'GIFTCARDS', parent: 'cat-9', offers: [{}, {}] }, error));
        expect(detail).toEqual({
            family: 'GIFTCARDS', path: '/giftcards/cards', parent: 'cat-9', offers: 2,
            httpStatus: 404, requestId: 'req-1', message: 'Category not found',
        });
        expect(describeCheckFailure({}, error)).not.toContain('secret-key');
    });
});
