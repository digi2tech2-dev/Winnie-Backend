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
        process.env.TAMARA_API_TOKEN = 'test-api-token';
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

        await expect(createCheckoutSession({ payload: {}, httpClient })).rejects.toMatchObject({
            code: 'TAMARA_CHECKOUT_REJECTED',
            httpStatus: 401,
            providerCode: 'invalid_credentials',
            providerRequestId: 'tamara-request-123',
            providerMessageCategory: 'EMAIL_INVALID',
            providerResponseShape: 'object:code,message',
        });

        process.env = savedEnvironment;
    });

    it('classifies Tamara error codes from plain-text and nested error responses', () => {
        expect(classifyProviderMessage('total_amount_invalid_limit')).toBe('AMOUNT_LIMIT');
        expect(classifyProviderMessage({ errors: { details: ['consumer_invalid_phone_number'] } })).toBe('PHONE_INVALID');
        expect(classifyProviderMessage({ error: { message: 'payment_type is required' } })).toBe('PAYMENT_TYPE_REQUIRED');
    });
});
