'use strict';

const { ValidationError } = require('../../../shared/errors/AppError');

const MAX_LENGTHS = Object.freeze({
    firstName: 80,
    lastName: 80,
    line1: 160,
    line2: 160,
    city: 100,
    region: 100,
    postalCode: 32,
    phone: 30,
});

const text = (value) => String(value ?? '').trim();

const requiredText = (value, field) => {
    const normalized = text(value);
    if (!normalized) throw new ValidationError(`${field} is required for Tamara checkout.`);
    return normalized;
};

const boundedText = (value, field, maxLength, { required = true } = {}) => {
    const normalized = required ? requiredText(value, field) : text(value);
    if (normalized && normalized.length > maxLength) {
        throw new ValidationError(`${field} cannot exceed ${maxLength} characters.`);
    }
    return normalized || null;
};

const normalizeCountryCode = (value) => {
    const normalized = text(value).toUpperCase();
    if (!/^[A-Z]{2}$/.test(normalized)) {
        throw new ValidationError('countryCode must be a two-letter ISO country code.');
    }
    return normalized;
};

// The checkout service can persist this explicit customer submission for later
// Tamara checkouts; the payment always keeps its own immutable snapshot.
const normalizeTamaraAddress = (address = {}) => {
    if (!address || typeof address !== 'object' || Array.isArray(address)) {
        throw new ValidationError('shippingAddress must be an object.');
    }

    return {
        firstName: boundedText(address.firstName, 'shippingAddress.firstName', MAX_LENGTHS.firstName),
        lastName: boundedText(address.lastName, 'shippingAddress.lastName', MAX_LENGTHS.lastName),
        line1: boundedText(address.line1, 'shippingAddress.line1', MAX_LENGTHS.line1),
        line2: boundedText(address.line2, 'shippingAddress.line2', MAX_LENGTHS.line2, { required: false }),
        city: boundedText(address.city, 'shippingAddress.city', MAX_LENGTHS.city),
        region: boundedText(address.region, 'shippingAddress.region', MAX_LENGTHS.region),
        postalCode: boundedText(address.postalCode, 'shippingAddress.postalCode', MAX_LENGTHS.postalCode, { required: false }),
        countryCode: normalizeCountryCode(address.countryCode),
        phone: boundedText(address.phone, 'shippingAddress.phone', MAX_LENGTHS.phone),
    };
};

module.exports = { normalizeTamaraAddress };
