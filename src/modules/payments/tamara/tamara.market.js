'use strict';

const { BusinessRuleError } = require('../../../shared/errors/AppError');

const DEFAULT_TAMARA_MARKETS = Object.freeze([
    Object.freeze({ countryCode: 'AE', currency: 'AED' }),
]);

const MARKET_PATTERN = /^([A-Z]{2}):([A-Z]{3})$/;

const parseTamaraMarkets = (value) => {
    const rawValue = String(value ?? '').trim();
    if (!rawValue) return DEFAULT_TAMARA_MARKETS;

    const seenCountries = new Set();
    const markets = rawValue.split(',').map((entry) => {
        const normalized = String(entry || '').trim().toUpperCase();
        const match = normalized.match(MARKET_PATTERN);
        if (!match) {
            throw new Error(
                'TAMARA_MARKETS must be a comma-separated list in COUNTRY:CURRENCY format, e.g. AE:AED,SA:SAR.'
            );
        }

        const [, countryCode, currency] = match;
        if (seenCountries.has(countryCode)) {
            throw new Error(`TAMARA_MARKETS contains a duplicate country: ${countryCode}.`);
        }
        seenCountries.add(countryCode);
        return Object.freeze({ countryCode, currency });
    });

    return Object.freeze(markets);
};

const getTamaraMarketForCountry = (markets, countryCode) => {
    const normalizedCountry = String(countryCode || '').trim().toUpperCase();
    return (markets || []).find((market) => market.countryCode === normalizedCountry) || null;
};

const assertTamaraMarketEligibility = ({ markets, countryCode, currency } = {}) => {
    const normalizedCountry = String(countryCode || '').trim().toUpperCase();
    const normalizedCurrency = String(currency || '').trim().toUpperCase();
    const market = getTamaraMarketForCountry(markets, normalizedCountry);

    if (!market) {
        throw new BusinessRuleError(
            'Tamara is not currently available for this checkout country.',
            'TAMARA_COUNTRY_NOT_SUPPORTED'
        );
    }

    if (market.currency !== normalizedCurrency) {
        throw new BusinessRuleError(
            `Tamara checkout currency must be ${market.currency} for ${market.countryCode}.`,
            'TAMARA_CURRENCY_NOT_SUPPORTED'
        );
    }

    return market;
};

module.exports = {
    DEFAULT_TAMARA_MARKETS,
    parseTamaraMarkets,
    getTamaraMarketForCountry,
    assertTamaraMarketEligibility,
};
