'use strict';

const {
    normalizeCheckoutResponse,
    createCheckoutSession,
    classifyProviderMessage,
} = require('../modules/payments/tamara/tamara.client');

describe('Tamara checkout client response validation', () => {
    it('accepts a complete HTTPS hosted-checkout response', () => {
        expect(normalizeCheckoutResponse({
            order_id: 'tamara-order-1',
            checkout_id: 'checkout-1',
            checkout_url: 'https://checkout.tamara.co/session/checkout-1',
            status: 'new',
        })).toEqual({
            tamaraOrderId: 'tamara-order-1',
            checkoutId: 'checkout-1',
            checkoutUrl: 'https://checkout.tamara.co/session/checkout-1',
            providerStatus: 'new',
        });
    });

    it.each([
        {},
        { order_id: 'order-1', checkout_id: 'checkout-1', checkout_url: 'http://example.test/checkout' },
        { order_id: 'order-1', checkout_url: 'https://checkout.tamara.co/session/checkout-1' },
    ])('rejects malformed checkout responses', (response) => {
        try {
            normalizeCheckoutResponse(response);
            throw new Error('Expected malformed Tamara response to reject.');
        } catch (error) {
            expect(error).toMatchObject({ code: 'TAMARA_INVALID_CHECKOUT_RESPONSE' });
        }
    });

    it('keeps only safe provider diagnostics on a rejected checkout', async () => {
        const savedEnvironment = { ...process.env };
        process.env.TAMARA_ENABLED = 'true';
        process.env.TAMARA_ENV = 'production';
        process.env.TAMARA_API_BASE_URL = 'https://api.tamara.co';
        const settings = require('../config/config').payments.tamara;
        const previousKeys = settings.apiTokens;
        settings.apiTokens = { AE: 'test-api-token' };
        process.env.TAMARA_RETURN_URL = 'https://winniehub.ae/payment/tamara/return';
        process.env.TAMARA_CANCEL_URL = 'https://winniehub.ae/payment/tamara/cancel';

        const httpClient = {
            post: jest.fn().mockRejectedValue({
                response: {
                    status: 401,
                    data: { code: 'invalid_credentials', message: 'Email is invalid: customer@example.test' },
                    headers: { 'x-request-id': 'tamara-request-123' },
                },
            }),
        };

        await expect(createCheckoutSession({ payload: { country_code: 'AE', total_amount: { currency: 'AED' } }, httpClient })).rejects.toMatchObject({
            code: 'TAMARA_CHECKOUT_REJECTED',
            httpStatus: 401,
            providerCode: 'invalid_credentials',
            providerRequestId: 'tamara-request-123',
            providerMessageCategory: 'EMAIL_INVALID',
            providerResponseShape: 'object:code,message',
        });

        settings.apiTokens = previousKeys;
        process.env = savedEnvironment;
    });

    it('classifies Tamara error codes from plain-text and nested error responses', () => {
        expect(classifyProviderMessage('total_amount_invalid_limit')).toBe('AMOUNT_LIMIT');
        expect(classifyProviderMessage({ errors: { details: ['consumer_invalid_phone_number'] } })).toBe('PHONE_INVALID');
        expect(classifyProviderMessage({ error: { message: 'payment_type is required' } })).toBe('PAYMENT_TYPE_REQUIRED');
    });
});

describe('regional merchant credentials', () => {
    const axios = require('axios');
    const settings = require('../config/config').payments.tamara;
    const { authoriseOrder, captureOrder, cancelOrder, refundOrder } = require('../modules/payments/tamara/tamara.client');
    const previous = { ...settings };
    const env = { ...process.env };
    let transport;
    beforeEach(() => {
        process.env.TAMARA_ENABLED = 'true';
        process.env.TAMARA_API_TOKEN = 'unused-legacy-test-key';
        settings.apiTokens = { AE: 'test-ae', SA: 'test-sa' };
        settings.markets = [{ countryCode: 'AE', currency: 'AED' }, { countryCode: 'SA', currency: 'SAR' }];
        transport = jest.spyOn(axios, 'create').mockReturnValue({
            post: jest.fn().mockResolvedValue({ data: { order_id: 'test-order', checkout_id: 'test-checkout', checkout_url: 'https://example.test/pay' } }),
        });
    });
    afterEach(() => {
        Object.assign(settings, previous);
        process.env = { ...env };
        jest.restoreAllMocks();
    });
    it.each([['AE', 'AED', 'test-ae'], ['SA', 'SAR', 'test-sa']])('uses the %s key for every operation', async (country, currency, key) => {
        const order = { tamaraMarket: country, currency };
        const payment = { gatewayPaymentId: 'test-order', shippingAddress: { countryCode: country }, currency };
        const payload = { country_code: country, total_amount: { currency } };
        await createCheckoutSession({ payload });
        for (const action of [authoriseOrder, captureOrder, cancelOrder, refundOrder]) await action({ order, payment, payload });
        expect(transport).toHaveBeenCalledTimes(5);
        for (const [options] of transport.mock.calls) expect(options.headers.Authorization).toBe(`Bearer ${key}`);
    });
    it('never borrows the AE or legacy credential for a Saudi order', async () => {
        delete settings.apiTokens.SA;
        const order = { currency: 'SAR' };
        const payment = { currency: 'SAR', shippingAddress: { countryCode: 'SA' } };
        await expect(authoriseOrder({ payment, order })).rejects.toMatchObject({ code: 'TAMARA_MARKET_KEY_MISSING' });
        await expect(createCheckoutSession({ payload: { country_code: 'SA', total_amount: { currency: 'SAR' } } }))
            .rejects.toMatchObject({ code: 'TAMARA_MARKET_KEY_MISSING' });
        expect(transport).not.toHaveBeenCalled();
    });
    it('holds a historical Saudi address charged in AED and an unidentifiable old payment for review', async () => {
        for (const shippingAddress of [{ countryCode: 'SA' }, {}]) {
            await expect(refundOrder({ payment: { currency: 'AED', shippingAddress }, order: { currency: 'AED' } }))
                .rejects.toMatchObject({ code: 'TAMARA_MARKET_REVIEW_REQUIRED' });
        }
        expect(transport).not.toHaveBeenCalled();
    });
});
