'use strict';

const { BrandOneCardAdapter } = require('../modules/providers/adapters/brandOneCard.adapter');
const { AlkasrVipAdapter } = require('../modules/providers/adapters/alkasr.adapter');
const { getAdapter } = require('../modules/providers/adapters/adapter.factory');
const { Provider } = require('../modules/providers/provider.model');
const { ProviderProduct } = require('../modules/providers/providerProduct.model');
const { Product } = require('../modules/products/product.model');
const { Currency } = require('../modules/currency/currency.model');
const { Order, ORDER_STATUS, ORDER_EXECUTION_TYPES } = require('../modules/orders/order.model');
const { syncProviderProducts } = require('../modules/providers/providerProductSync.service');
const { getLivePrice } = require('../modules/providers/providerPriceCache');
const { executeOrder, pollProcessingOrders } = require('../modules/orders/orderFulfillment.service');
const { connectTestDB, disconnectTestDB, clearCollections, createCustomerWithGroup, createProduct } = require('./testHelpers');

const providerConfig = { apiToken: 'fake-brand-token', baseUrl: 'https://api.brand-one-card.com' };
const item = (overrides = {}) => ({
    id: 365, name: 'Credits', price: '0.005', currency: 'EGP', product_type: 'amount',
    qty_values: { min: 1, max: 15000 }, available: true, params: ['account'], ...overrides,
});
const response = data => ({ data });
const adapterFor = get => new BrandOneCardAdapter(providerConfig, { httpClient: { get } });
const egp = overrides => Currency.create({
    code: 'EGP', name: 'Egyptian Pound', symbol: 'EGP', platformRate: 50, marketRate: 49, ...overrides,
});
beforeAll(connectTestDB);
beforeEach(clearCollections);
afterAll(disconnectTestDB);

test('resolves the new aliases and leaves the similarly named provider with Alkasr', () => {
    for (const slug of ['brand-one-card', 'brand one card', 'brandonecard']) {
        expect(getAdapter({ ...providerConfig, slug })).toBeInstanceOf(BrandOneCardAdapter);
    }
    for (const slug of ['brand1-card', 'brand1 card', 'brand1card']) {
        expect(getAdapter({ ...providerConfig, slug })).toBeInstanceOf(AlkasrVipAdapter);
    }
});

test('normalizes mixed currencies and preserves amounts, availability and package quantity', async () => {
    await egp();
    const get = jest.fn().mockResolvedValueOnce(response([
        item({ price: '0.0000000000000000003' }),
        item({ id: 366, currency: 'USD', price: '0.001', qty_values: null, available: false }),
        item({ id: 367, currency: null, product_type: 'package' }),
    ])).mockResolvedValue(response({ balance: '122.3', currency: 'EGP' }));
    const rateLookup = jest.spyOn(Currency, 'find');
    const adapter = adapterFor(get);
    try {
        const rows = await adapter.getProducts();
        expect(rows[0]).toMatchObject({ rawPrice: '0.000000000000000000006', currency: 'USD',
            minQty: 1, maxQty: 15000, rawPayload: { sourceCurrency: 'EGP', sourcePrice: '0.0000000000000000003', params: ['account'] } });
        expect(rows[1]).toMatchObject({ rawPrice: '0.001', maxQty: 1, available: false, isActive: false });
        expect(rows[2]).toMatchObject({ rawPrice: '0.0001', minQty: 1, maxQty: 1 });
        expect(get.mock.calls.map(([path]) => path)).toEqual(['/client/api/products', '/client/api/profile']);
        expect(rateLookup).toHaveBeenCalledTimes(1);
        expect(await adapter.getBalance()).toEqual({ balance: '122.3', currency: 'EGP' });
    } finally { rateLookup.mockRestore(); }
});

test.each(['missing', 'inactive', 'invalid'])('fails safely when a platform rate is %s', async scenario => {
    if (scenario !== 'missing') {
        const record = await egp({ isActive: scenario !== 'inactive' });
        if (scenario === 'invalid') await Currency.collection.updateOne({ _id: record._id }, { $set: { platformRate: 0 } });
    }
    await expect(adapterFor(jest.fn().mockResolvedValue(response([item()]))).getProducts())
        .rejects.toMatchObject({ code: 'BRAND_ONE_CARD_EXCHANGE_RATE_UNAVAILABLE' });
});

test('sync propagates USD prices and failed currency validation preserves the published price', async () => {
    const currency = await egp();
    const provider = await Provider.create({ ...providerConfig, name: 'Brand One Card', slug: 'brand-one-card', isActive: true });
    const get = jest.fn().mockResolvedValue(response([item({ price: '50' })]));
    const options = { httpClient: { get } };
    await syncProviderProducts(provider._id, options);
    const linked = await ProviderProduct.findOne({ provider: provider._id });
    const product = await createProduct({ provider: provider._id, providerProduct: linked._id,
        pricingMode: 'sync', markupType: 'percentage', markupValue: 0 });
    get.mockResolvedValue(response([item({ price: '75' })]));
    await syncProviderProducts(provider._id, options);
    expect((await Product.findById(product._id)).providerPrice).toBe('1.5');
    expect(await getLivePrice(provider._id, '365', adapterFor(get), { forceRefresh: true })).toBe('1.5');
    await Currency.updateOne({ _id: currency._id }, { $set: { isActive: false } });
    await expect(syncProviderProducts(provider._id, options))
        .rejects.toMatchObject({ code: 'BRAND_ONE_CARD_EXCHANGE_RATE_UNAVAILABLE' });
    expect(await ProviderProduct.findById(linked._id)).toMatchObject({ isActive: true, rawPrice: '1.5' });
});

test.each([['accept', 'Completed'], ['wait', 'Pending'], ['reject', 'Cancelled'], ['OK', 'Pending']])(
    'maps the order status %s without treating the envelope as completion', async (status, expected) => {
        const get = jest.fn().mockResolvedValue(response({ status: 'OK', data: { order_id: '42', status } }));
        const params = { externalProductId: '365', quantity: 2, referenceId: 'stable',
            providerProduct: { rawPayload: item() }, params: { account: 'player', walletBalance: 60, qty: 999 } };
        const adapter = adapterFor(get);
        await expect(adapter.placeOrder(params)).resolves.toMatchObject({ providerStatus: expected });
        await adapter.placeOrder(params);
        expect(get.mock.calls).toEqual(Array(2).fill(['/client/api/newOrder/365/params', {
            params: { account: 'player', qty: 2, order_uuid: 'stable' },
        }]));
    });

test('handles supplier errors in HTTP 200 and propagates lookup errors without a terminal status', async () => {
    const adapter = adapterFor(jest.fn().mockResolvedValue(response({ status: 'ERROR', code: 100 })));
    await expect(adapter.placeOrder({ productId: '365', amount: 1, referenceId: 'stable' }))
        .resolves.toMatchObject({ success: false, providerStatus: 'Cancelled', rawResponse: { code: 100 } });
    await expect(adapter.checkOrder('42')).rejects.toMatchObject({ code: 'BRAND_ONE_CARD_API_ERROR' });
});

test('timeout persists an uncertain placement, then the cron recovers it by reference without replacing or refunding', async () => {
    const provider = await Provider.create({ ...providerConfig, name: 'Brand One Card', slug: 'brand-one-card', isActive: true });
    const linked = await ProviderProduct.create({ provider: provider._id, externalProductId: '365',
        rawName: 'Credits', rawPrice: '1', rawPayload: item() });
    const product = await createProduct({ provider: provider._id, providerProduct: linked._id,
        executionType: ORDER_EXECUTION_TYPES.AUTOMATIC, providerMapping: { input_id: 'account' } });
    const { customer } = await createCustomerWithGroup({ walletBalance: 100 });
    const order = await Order.create({ userId: customer._id, productId: product._id, orderNumber: 978001,
        unitPrice: '1', totalPrice: '2', basePriceSnapshot: '1', finalPriceCharged: '1',
        markupPercentageSnapshot: 0, quantity: 2, walletDeducted: 2, creditUsedAmount: '0',
        status: ORDER_STATUS.PROCESSING, executionType: ORDER_EXECUTION_TYPES.AUTOMATIC,
        customerInput: { values: { input_id: 'value' }, fieldsSnapshot: [] } });
    const reference = String(order._id);
    const get = jest.fn()
        .mockRejectedValueOnce(new Error('timeout'))
        .mockResolvedValueOnce(response({ status: 'OK', data: [] }))
        .mockResolvedValueOnce(response({ status: 'OK', data: [{ order_uuid: reference, order_id: '42', status: 'accept' }] }));
    const adapter = new BrandOneCardAdapter(provider, { httpClient: { get } });
    const result = await executeOrder(order._id, adapter);
    expect(result.order.toObject()).toMatchObject({ providerStatus: 'PLACEMENT_UNCERTAIN', status: ORDER_STATUS.PROCESSING, refunded: false });
    await pollProcessingOrders(adapter);
    expect(await Order.findById(order._id).lean()).toMatchObject({ providerOrderId: '42', status: ORDER_STATUS.COMPLETED, refunded: false });
    expect(get.mock.calls).toEqual([
        ['/client/api/newOrder/365/params', { params: { qty: 2, order_uuid: reference, account: 'value' } }],
        ...Array(2).fill(['/client/api/check', { params: { uuid: 1, orders: JSON.stringify([reference]) } }]),
    ]);
});

test('serializes a batch lookup, ignores unrelated rows and leaves conflicting rows pending', async () => {
    const get = jest.fn().mockResolvedValue(response({ status: 'OK', data: [
        { order_id: '42', status: 'accept' }, { order_id: '42', status: 'reject' },
        { order_id: '43', status: 'wait' }, { order_id: 'unexpected', status: 'accept' },
    ] }));
    const adapter = adapterFor(get);
    expect(await adapter.checkOrders(['42', '43'])).toEqual([
        { providerOrderId: '43', providerStatus: 'Pending', rawResponse: { status: 'Pending' } },
    ]);
    expect(get).toHaveBeenCalledWith('/client/api/check', { params: { orders: '["42","43"]' } });
    expect(await adapter.checkOrder('42')).toMatchObject({ providerStatus: 'Pending' });
});

test('does not dispatch a product disabled by catalog synchronization', async () => {
    const get = jest.fn();
    const result = await adapterFor(get).placeOrder({
        productId: '365', amount: 1, referenceId: 'stable',
        providerProduct: { isActive: false, rawPayload: item() },
    });
    expect(result).toMatchObject({ success: false, providerStatus: 'Cancelled' });
    expect(get).not.toHaveBeenCalled();
});
