'use strict';

const {
    DEFAULT_TAMARA_MARKETS,
    parseTamaraMarkets,
    getTamaraMarketForCountry,
    assertTamaraMarketEligibility,
} = require('../modules/payments/tamara/tamara.market');

describe('Tamara markets', () => {
    it('defaults to the currently enabled UAE/AED market only', () => {
        expect(parseTamaraMarkets()).toEqual(DEFAULT_TAMARA_MARKETS);
    });

    it('parses future enabled markets without changing checkout logic', () => {
        expect(parseTamaraMarkets('ae:aed, SA:sar,kw:kwd')).toEqual([
            { countryCode: 'AE', currency: 'AED' },
            { countryCode: 'SA', currency: 'SAR' },
            { countryCode: 'KW', currency: 'KWD' },
        ]);
    });

    it.each([
        ['AE-AED', 'COUNTRY:CURRENCY format'],
        ['AE:AED,AE:AED', 'duplicate country: AE'],
        ['AE:AED,SA:SA', 'COUNTRY:CURRENCY format'],
    ])('rejects an unsafe market configuration: %s', (value, message) => {
        expect(() => parseTamaraMarkets(value)).toThrow(message);
    });

    it('allows only the exact country/currency pair configured for Tamara', () => {
        const markets = parseTamaraMarkets('AE:AED,SA:SAR');
        expect(getTamaraMarketForCountry(markets, 'ae')).toEqual({ countryCode: 'AE', currency: 'AED' });
        expect(assertTamaraMarketEligibility({ markets, countryCode: 'AE', currency: 'AED' }))
            .toEqual({ countryCode: 'AE', currency: 'AED' });
        expect(assertTamaraMarketEligibility({ markets, countryCode: 'SA', currency: 'SAR' }))
            .toEqual({ countryCode: 'SA', currency: 'SAR' });
    });

    it.each([
        [{ countryCode: 'SA', currency: 'SAR' }, 'TAMARA_COUNTRY_NOT_SUPPORTED'],
        [{ countryCode: 'AE', currency: 'USD' }, 'TAMARA_CURRENCY_NOT_SUPPORTED'],
    ])('rejects unsupported Tamara checkout eligibility', (input, code) => {
        try {
            assertTamaraMarketEligibility({
                markets: DEFAULT_TAMARA_MARKETS,
                ...input,
            });
            throw new Error('Expected Tamara market eligibility to reject.');
        } catch (error) {
            expect(error).toMatchObject({ code });
        }
    });
});
