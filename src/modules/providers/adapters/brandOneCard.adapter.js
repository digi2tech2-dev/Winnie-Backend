'use strict';

const axios = require('axios');
const { BaseProviderAdapter } = require('./base.adapter');
const { Currency } = require('../../currency/currency.model');
const { BusinessRuleError } = require('../../../shared/errors/AppError');
const { Decimal, divide, toStr } = require('../../../shared/utils/decimalPrecision');

const BASE_URL = 'https://api.brand-one-card.com';
const API = '/client/api';
const text = value => String(value ?? '').trim();
const orderIdOf = row => (typeof row?.order_id === 'number' || typeof row?.order_id === 'string') ? text(row.order_id) : '';
const statuses = new Map([['accept', 'Completed'], ['wait', 'Pending'], ['reject', 'Cancelled']]);
const providerStatus = status => statuses.get(text(status).toLowerCase()) || 'Pending';
const errorCode = body => /^\d{1,5}$/.test(text(body?.code)) ? Number(body.code) : null;
const orderResult = row => ({
    providerOrderId: orderIdOf(row),
    providerStatus: providerStatus(row.status),
    rawResponse: { status: providerStatus(row.status) },
});
const failure = (providerStatus, errorMessage, code = null) => ({
    success: false, providerOrderId: null, providerStatus, rawResponse: { code }, errorMessage,
});
const invalidCatalog = message => new BusinessRuleError(message, 'BRAND_ONE_CARD_INVALID_CATALOG');

class BrandOneCardAdapter extends BaseProviderAdapter {
    constructor(provider, options = {}) {
        super(provider, options);
        const token = this._resolveToken();
        if (!token) throw new BusinessRuleError('Brand One Card API token is required.', 'BRAND_ONE_CARD_TOKEN_REQUIRED');
        this.client = options.httpClient || axios.create({
            baseURL: provider.baseUrl || BASE_URL, timeout: options.timeoutMs || 15000, maxRedirects: 0,
            headers: { 'api-token': token, Accept: 'application/json' },
        });
    }

    async request(path, params) {
        let body;
        try {
            ({ data: body } = await this.client.get(API + path, { params }));
        } catch (_) {
            // Axios errors can include credentials and order query parameters.
            throw new BusinessRuleError('Brand One Card request could not be confirmed.', 'BRAND_ONE_CARD_TRANSPORT_ERROR');
        }
        return body;
    }

    assertResponse(body) {
        if (!body || (body.status && body.status !== 'OK')) {
            const code = errorCode(body);
            throw new BusinessRuleError(code ? `Brand One Card rejected the request (code ${code}).` : 'Invalid Brand One Card response.',
                'BRAND_ONE_CARD_API_ERROR');
        }
        return body;
    }

    async getBalance() {
        const profile = this.assertResponse(await this.request('/profile'));
        const currency = text(profile.currency).toUpperCase();
        if (!/^[A-Z]{3}$/.test(currency) || !text(profile.balance) || !Number.isFinite(Number(profile.balance))) {
            throw new BusinessRuleError('Brand One Card profile has no valid balance or currency.', 'BRAND_ONE_CARD_INVALID_PROFILE');
        }
        return { balance: profile.balance, currency };
    }

    async getContent(categoryId = 0) {
        return this.assertResponse(await this.request(`/content/${encodeURIComponent(categoryId)}`));
    }

    async getProducts() {
        const products = this.assertResponse(await this.request('/products'));
        if (!Array.isArray(products) || products.some(item => !item || typeof item !== 'object')) {
            throw invalidCatalog('Brand One Card did not return a complete product catalog.');
        }
        const accountCurrency = products.some(item => !text(item.currency)) ? (await this.getBalance()).currency : null;
        const codes = products.map(item => text(item.currency).toUpperCase() || accountCurrency);
        const currencies = [...new Set(codes.filter(code => code !== 'USD'))];
        const rates = new Map([['USD', 1]]);
        if (currencies.length) {
            const records = await Currency.find({ code: { $in: currencies }, isActive: true })
                .select('code platformRate').lean();
            for (const code of currencies) {
                const rate = records.find(record => record.code === code)?.platformRate;
                if (!Number.isFinite(rate) || rate <= 0) {
                    throw new BusinessRuleError(`Brand One Card requires an active currency with a valid platformRate for ${code}.`,
                        'BRAND_ONE_CARD_EXCHANGE_RATE_UNAVAILABLE');
                }
                rates.set(code, rate);
            }
        }

        const seen = new Set();
        return products.map((item, index) => {
            const id = text(item.id);
            let price;
            try { price = new Decimal(item.price); } catch (_) { price = null; }
            const min = item.qty_values == null ? 1 : Number(item.qty_values.min);
            const max = item.qty_values == null ? 1 : Number(item.qty_values.max);
            if (!id || seen.has(id) || !text(item.name) || !price?.isFinite() || price.isNegative()
                || !Number.isSafeInteger(min) || !Number.isSafeInteger(max) || min < 1 || max < min
                || !['amount', 'package'].includes(item.product_type) || typeof item.available !== 'boolean'
                || !/^[A-Z]{3}$/.test(codes[index])) {
                throw invalidCatalog('Brand One Card returned invalid or duplicate product data.');
            }
            seen.add(id);
            // Winnie multiplies price by quantity. A fixed-price package is
            // sellable only as one package under that pricing model.
            const fixed = item.product_type === 'package';
            const available = item.available && (!fixed || min === 1);
            return this._validateDTO({
                externalProductId: id, rawName: text(item.name),
                rawPrice: codes[index] === 'USD' ? toStr(price) : divide(price, rates.get(codes[index])),
                minQty: fixed ? 1 : min, maxQty: fixed ? 1 : max,
                isActive: available, available, currency: 'USD',
                category: item.parent_id, categoryName: item.category_name,
                rawPayload: { ...item, sourcePrice: item.price, sourceCurrency: codes[index] },
            });
        });
    }

    async placeOrder({ productId, externalProductId, amount, quantity, referenceId, params = {}, providerProduct } = {}) {
        const id = text(productId ?? externalProductId);
        const qty = Number(amount ?? quantity);
        const reference = text(referenceId);
        const raw = providerProduct?.rawPayload;
        if (!id || !reference || !Number.isSafeInteger(qty) || qty < 1 || (raw?.product_type === 'package' && qty !== 1)) {
            return failure('Cancelled', 'Brand One Card placement requires a product, valid quantity and stable reference.');
        }
        if (providerProduct?.isActive === false || providerProduct?.available === false || raw?.available === false) {
            return failure('Cancelled', 'Brand One Card product is unavailable.');
        }
        if (providerProduct && (qty < (providerProduct.minQty ?? 1) || qty > (providerProduct.maxQty ?? Infinity))) {
            return failure('Cancelled', 'Brand One Card quantity is outside the catalog limits.');
        }
        const allowed = new Set([...(Array.isArray(raw?.params) ? raw.params : []),
            ...(Array.isArray(raw?.params_info) ? raw.params_info.map(field => field?.key) : [])]);
        const fields = Object.fromEntries(Object.entries(params || {}).filter(([key, value]) =>
            allowed.has(key) && key !== 'qty' && key !== 'order_uuid' && ['string', 'number', 'boolean'].includes(typeof value)));
        try {
            const body = await this.request(`/newOrder/${encodeURIComponent(id)}/params`, { ...fields, qty, order_uuid: reference });
            if (body?.status === 'ERROR') {
                const code = errorCode(body);
                return failure('Cancelled', code ? `Brand One Card rejected the order (code ${code}).` : 'Brand One Card rejected the order.', code);
            }
            if (body?.status === 'OK' && orderIdOf(body.data)) {
                return { success: true, ...orderResult(body.data) };
            }
        } catch (_) {
            // Fulfillment has a durable claim and immediately checks this
            // reference, then keeps polling if the outcome is still unknown.
        }
        return failure('PLACEMENT_UNCERTAIN', 'Brand One Card placement needs confirmation by reference.');
    }

    async checkRows(ids, byReference = false) {
        const body = this.assertResponse(await this.request('/check', {
            orders: JSON.stringify(ids), ...(byReference ? { uuid: 1 } : {}),
        }));
        if (body.status !== 'OK' || !Array.isArray(body.data)) {
            throw new BusinessRuleError('Brand One Card order lookup returned an invalid response.', 'BRAND_ONE_CARD_INVALID_ORDER_STATUS');
        }
        return body.data;
    }

    async checkOrders(ids) {
        if (!ids?.length) return [];
        const requested = new Set(ids.map(String));
        const results = new Map();
        for (const row of await this.checkRows(ids)) {
            const id = orderIdOf(row);
            if (requested.has(id)) results.set(id, results.has(id) ? null : orderResult(row));
        }
        return [...results.values()].filter(Boolean);
    }

    async checkOrder(id) {
        const [result] = await this.checkOrders([id]);
        return result || { providerOrderId: String(id), providerStatus: 'Pending', rawResponse: { found: false } };
    }

    async checkOrderByReference(referenceId) {
        const reference = text(referenceId);
        const rows = (await this.checkRows([reference], true))
            .filter(row => text(row?.order_uuid) === reference && orderIdOf(row));
        if (rows.length !== 1) return { found: false };
        return { found: true, ...orderResult(rows[0]) };
    }
}

module.exports = { BrandOneCardAdapter };
