'use strict';

const { normalizeTamaraAddress } = require('../modules/payments/tamara/tamara.address');

const validAddress = {
    firstName: 'Mona',
    lastName: 'Ali',
    line1: '42 King Road',
    line2: 'Apartment 4',
    city: 'Riyadh',
    region: 'Riyadh',
    postalCode: '12345',
    countryCode: 'sa',
    phone: '+966500000000',
};

describe('Tamara checkout address', () => {
    it('normalizes an address before it is used for a checkout or saved profile', () => {
        expect(normalizeTamaraAddress(validAddress)).toEqual({
            ...validAddress,
            countryCode: 'SA',
        });
    });

    it.each([
        [{ ...validAddress, firstName: '' }, 'shippingAddress.firstName is required'],
        [{ ...validAddress, countryCode: 'SAU' }, 'countryCode must be a two-letter ISO country code'],
        [{ ...validAddress, line1: 'a'.repeat(161) }, 'shippingAddress.line1 cannot exceed 160 characters'],
    ])('rejects invalid address input', (address, message) => {
        expect(() => normalizeTamaraAddress(address)).toThrow(message);
    });
});
