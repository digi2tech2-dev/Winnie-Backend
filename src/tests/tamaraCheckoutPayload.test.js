'use strict';

const { buildTamaraCheckoutPayload } = require('../modules/payments/tamara/tamara.checkout');

const input = {
    markets: [{ countryCode: 'AE', currency: 'AED' }],
    order: { _id: 'order-123', orderNumber: 10123, quantity: 2, chargedAmount: 20, currency: 'AED' },
    product: { _id: 'product-123', name: 'Digital credits', sku: 'digital-credits' },
    customer: { email: 'customer@example.com', createdAt: '2026-01-02T00:00:00.000Z' },
    shippingAddress: {
        firstName: 'Mona', lastName: 'Ali', line1: '42 King Road', line2: '', city: 'Dubai',
        region: 'Dubai', postalCode: '00000', countryCode: 'AE', phone: '+971500000000',
    },
    merchantUrls: {
        success: 'https://winniehub.ae/payment/tamara/return',
        cancel: 'https://winniehub.ae/payment/tamara/cancel',
        failure: 'https://winniehub.ae/payment/tamara/cancel',
    },
};

describe('Tamara checkout payload', () => {
    it('builds a server-owned AED checkout payload for a UAE digital order', () => {
        const payload = buildTamaraCheckoutPayload(input);

        expect(payload).toMatchObject({
            total_amount: { amount: 20, currency: 'AED' },
            shipping_amount: { amount: 0, currency: 'AED' },
            tax_amount: { amount: 0, currency: 'AED' },
            order_reference_id: 'order-123',
            order_number: '10123',
            country_code: 'AE',
            platform: 'winniehub-web',
            items: [{ type: 'Digital', quantity: 1, unit_price: { amount: 20, currency: 'AED' } }],
            consumer: { email: 'customer@example.com', first_name: 'Mona', last_name: 'Ali' },
        });
        expect(payload.shipping_address).toEqual(expect.objectContaining({
            country_code: 'AE',
            phone_number: '+971500000000',
            postal_code: '00000',
        }));
    });

    it('rejects a currency that is not enabled for the checkout country', () => {
        try {
            buildTamaraCheckoutPayload({
                ...input,
                order: { ...input.order, currency: 'USD' },
            });
            throw new Error('Expected unsupported Tamara currency to reject.');
        } catch (error) {
            expect(error).toMatchObject({ code: 'TAMARA_CURRENCY_NOT_SUPPORTED' });
        }
    });

    it('uses one checkout line when the delivery quantity would create rounding residue', () => {
        const payload = buildTamaraCheckoutPayload({
            ...input,
            order: { ...input.order, quantity: 2500, chargedAmount: 1.05 },
        });

        expect(payload.total_amount).toEqual({ amount: 1.05, currency: 'AED' });
        expect(payload.items).toEqual([expect.objectContaining({
            quantity: 1,
            unit_price: { amount: 1.05, currency: 'AED' },
            total_amount: { amount: 1.05, currency: 'AED' },
        })]);
    });
});
