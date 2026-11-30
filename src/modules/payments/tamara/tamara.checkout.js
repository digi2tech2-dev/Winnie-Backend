'use strict';

const { ValidationError } = require('../../../shared/errors/AppError');
const { assertTamaraMarketEligibility } = require('./tamara.market');

const MAX_PRODUCT_NAME_LENGTH = 255;
const MAX_SKU_LENGTH = 128;
const THREE_DECIMAL_CURRENCIES = new Set(['BHD', 'KWD']);

const asText = (value) => String(value ?? '').trim();

const requiredText = (value, field) => {
    const normalized = asText(value);
    if (!normalized) throw new ValidationError(`${field} is required for Tamara checkout.`);
    return normalized;
};

const boundedText = (value, field, maxLength) => {
    const normalized = requiredText(value, field);
    if (normalized.length > maxLength) {
        throw new ValidationError(`${field} cannot exceed ${maxLength} characters.`);
    }
    return normalized;
};

const currencyPrecision = (currency) => (THREE_DECIMAL_CURRENCIES.has(currency) ? 3 : 2);

const roundMoney = (amount, currency) => {
    const precision = currencyPrecision(currency);
    const factor = 10 ** precision;
    return Math.round((Number(amount) + Number.EPSILON) * factor) / factor;
};

const money = (amount, currency, field) => {
    const normalizedCurrency = requiredText(currency, `${field}.currency`).toUpperCase();
    if (!/^[A-Z]{3}$/.test(normalizedCurrency)) {
        throw new ValidationError(`${field}.currency must be a 3-letter ISO currency code.`);
    }

    const numericAmount = Number(amount);
    if (!Number.isFinite(numericAmount) || numericAmount < 0) {
        throw new ValidationError(`${field}.amount must be a non-negative number.`);
    }

    return {
        amount: roundMoney(numericAmount, normalizedCurrency),
        currency: normalizedCurrency,
    };
};

const toTamaraAddress = (address) => ({
    first_name: requiredText(address?.firstName, 'shippingAddress.firstName'),
    last_name: requiredText(address?.lastName, 'shippingAddress.lastName'),
    line1: requiredText(address?.line1, 'shippingAddress.line1'),
    line2: asText(address?.line2) || undefined,
    city: requiredText(address?.city, 'shippingAddress.city'),
    region: requiredText(address?.region, 'shippingAddress.region'),
    postal_code: asText(address?.postalCode) || undefined,
    country_code: requiredText(address?.countryCode, 'shippingAddress.countryCode').toUpperCase(),
    phone_number: requiredText(address?.phone, 'shippingAddress.phone'),
});

const formatDate = (value, field) => {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) throw new ValidationError(`${field} must be a valid date.`);
    const pad = (number) => String(number).padStart(2, '0');
    return `${pad(date.getUTCDate())}-${pad(date.getUTCMonth() + 1)}-${date.getUTCFullYear()}`;
};

const buildTamaraCheckoutPayload = ({
    markets,
    order,
    product,
    customer,
    shippingAddress,
    merchantUrls,
    locale = 'ar_SA',
    isMobile = false,
    successfulOrderCount = 0,
} = {}) => {
    const countryCode = requiredText(shippingAddress?.countryCode, 'shippingAddress.countryCode').toUpperCase();
    const total = money(order?.chargedAmount, order?.currency, 'totalAmount');
    assertTamaraMarketEligibility({ markets, countryCode, currency: total.currency });

    if (!Number.isInteger(order?.quantity) || order.quantity < 1) {
        throw new ValidationError('order.quantity must be a positive integer.');
    }

    const address = toTamaraAddress(shippingAddress);
    // `order.quantity` is the customer-facing delivery amount (for example,
    // 2,500 game credits), not a cart line count. Splitting a monetary total
    // across it creates rounding residue (AED 1.05 / 2,500), which makes the
    // Tamara item total disagree with the checkout total. Represent the
    // digital fulfilment as one paid line while keeping the original quantity
    // on our immutable Order for the provider fulfilment step.
    const checkoutLineQuantity = 1;
    const unitAmount = total.amount;

    const accountCreatedAt = customer?.createdAt || new Date();
    const merchantUrl = merchantUrls || {};

    return {
        total_amount: total,
        shipping_amount: money(0, total.currency, 'shippingAmount'),
        tax_amount: money(0, total.currency, 'taxAmount'),
        order_reference_id: requiredText(order?._id, 'order.id'),
        order_number: requiredText(order?.orderNumber, 'order.orderNumber'),
        items: [{
            name: boundedText(product?.name, 'product.name', MAX_PRODUCT_NAME_LENGTH),
            quantity: checkoutLineQuantity,
            reference_id: requiredText(product?._id, 'product.id'),
            type: 'Digital',
            sku: boundedText(product?.sku || product?._id, 'product.sku', MAX_SKU_LENGTH),
            unit_price: money(unitAmount, total.currency, 'item.unitPrice'),
            tax_amount: money(0, total.currency, 'item.taxAmount'),
            total_amount: money(total.amount, total.currency, 'item.totalAmount'),
        }],
        consumer: {
            email: requiredText(customer?.email, 'customer.email'),
            first_name: address.first_name,
            last_name: address.last_name,
            phone_number: address.phone_number,
        },
        country_code: countryCode,
        description: boundedText(product?.name, 'product.name', MAX_PRODUCT_NAME_LENGTH),
        merchant_url: {
            success: requiredText(merchantUrl.success, 'merchantUrl.success'),
            cancel: requiredText(merchantUrl.cancel, 'merchantUrl.cancel'),
            failure: requiredText(merchantUrl.failure, 'merchantUrl.failure'),
        },
        billing_address: address,
        shipping_address: address,
        platform: 'winniehub-web',
        is_mobile: Boolean(isMobile),
        locale: locale === 'en_US' ? 'en_US' : 'ar_SA',
        risk_assessment: {
            is_premium_customer: false,
            account_creation_date: formatDate(accountCreatedAt, 'customer.createdAt'),
            total_order_count: Math.max(0, Math.trunc(Number(successfulOrderCount) || 0)),
            risk_score: 0,
        },
    };
};

module.exports = {
    buildTamaraCheckoutPayload,
    toTamaraAddress,
    currencyPrecision,
};
