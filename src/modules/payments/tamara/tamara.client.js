'use strict';

const axios = require('axios');
const config = require('../../../config/config');
const { savedTamaraMarket, assertTamaraMarketEligibility } = require('./tamara.market');
const { BusinessRuleError } = require('../../../shared/errors/AppError');

const CUSTOMER_UNAVAILABLE_MESSAGE = 'Tamara checkout is temporarily unavailable. Please use another payment method or try again later.';

const trim = (value) => String(value || '').trim();
const normalizeBaseUrl = (value) => trim(value).replace(/\/+$/, '');
const getRuntimeEnvironment = () => (process.env.NODE_ENV || config.env || 'development').toLowerCase();

// A Tamara rejection can be diagnosed by its HTTP status and opaque provider
// identifiers. Never retain the response message/body here: it can contain
// customer or merchant information that does not belong in application logs.
const safeDiagnosticValue = (value, maxLength = 160) => {
    const normalized = trim(value);
    return /^[A-Za-z0-9._:-]+$/.test(normalized) && normalized.length <= maxLength
        ? normalized
        : null;
};

const responseHeader = (headers, names) => {
    if (!headers) return null;
    for (const name of names) {
        const value = typeof headers.get === 'function'
            ? headers.get(name)
            : headers[name] ?? headers[name.toLowerCase()];
        const safeValue = safeDiagnosticValue(value);
        if (safeValue) return safeValue;
    }
    return null;
};

// A provider error may have a plain-text body, a message, or nested `errors`.
// Inspect all text values only in memory, then retain just a coarse category.
// Never persist or log the original provider response: it can contain customer
// or merchant data.
const collectDiagnosticText = (value, collected = [], depth = 0) => {
    if (depth > 6 || collected.length >= 25 || value == null) return collected;
    if (typeof value === 'string') {
        if (value.trim()) collected.push(value.slice(0, 1000));
        return collected;
    }
    if (Array.isArray(value)) {
        value.forEach((item) => collectDiagnosticText(item, collected, depth + 1));
        return collected;
    }
    if (typeof value === 'object') {
        Object.values(value).forEach((item) => collectDiagnosticText(item, collected, depth + 1));
    }
    return collected;
};

const getResponseShape = (data) => {
    if (Array.isArray(data)) return 'array';
    if (data && typeof data === 'object') {
        const keys = Object.keys(data)
            .filter((key) => /^[A-Za-z0-9_.-]{1,40}$/.test(key))
            .sort()
            .slice(0, 10);
        return keys.length ? `object:${keys.join(',')}` : 'object';
    }
    return typeof data;
};

const classifyProviderMessage = (data) => {
    const normalized = collectDiagnosticText(data).join(' ').toLowerCase();
    if (!normalized) return null;

    if (/(payment[_\s-]?type|instal+ment)/.test(normalized)) return 'PAYMENT_TYPE_REQUIRED';
    if (/(total[_\s-]?amount[_\s-]?invalid[_\s-]?limit|amount).*(limit|minimum|maximum)|\b(minimum|maximum)\b.*\bamount\b/.test(normalized)) {
        return 'AMOUNT_LIMIT';
    }
    if (/(consumer[_\s-]?invalid[_\s-]?phone|phone)/.test(normalized)) return 'PHONE_INVALID';
    if (/(consumer[_\s-]?(invalid|empty)[_\s-]?email|email)/.test(normalized)) return 'EMAIL_INVALID';
    if (/(unsupported[_\s-]?(country|currency)|not[_\s-]?supported[_\s-]?delivery[_\s-]?country|country|currency)/.test(normalized)) {
        return 'COUNTRY_OR_CURRENCY';
    }
    if (/(shipping|billing|address|region|city|postal)/.test(normalized)) return 'ADDRESS_INVALID';
    if (/(invalid[_\s-]?credential|unauthori[sz]ed|authentication)/.test(normalized)) return 'AUTHENTICATION';
    if (/(merchant|store|account).*(not|disable|enable|allow|access)|not[_\s-]?(allowed|enabled|supported)/.test(normalized)) {
        return 'MERCHANT_CONFIGURATION';
    }
    if (/(not[_\s-]?eligible|ineligible|declined)/.test(normalized)) return 'CUSTOMER_NOT_ELIGIBLE';
    if (/(missing|required|empty)/.test(normalized)) return 'REQUIRED_FIELD';
    return 'PROVIDER_VALIDATION_UNCLASSIFIED';
};

const getCheckoutRejectionDiagnostics = (error) => {
    const data = error?.response?.data;
    const providerCode = [
        data?.code,
        data?.error_code,
        data?.error?.code,
        data?.errors?.[0]?.code,
        data?.type,
    ].map((value) => safeDiagnosticValue(value)).find(Boolean) || null;

    return {
        httpStatus: Number(error?.response?.status || 0) || null,
        providerCode,
        providerRequestId: responseHeader(error?.response?.headers, [
            'x-request-id',
            'x-correlation-id',
            'request-id',
        ]),
        providerMessageCategory: classifyProviderMessage(data),
        providerResponseShape: getResponseShape(data),
    };
};

const assertHttpUrl = (value, code, { requireHttpsInProduction = false } = {}) => {
    try {
        const parsed = new URL(value);
        if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('unsupported protocol');
        if (requireHttpsInProduction && getRuntimeEnvironment() === 'production' && parsed.protocol !== 'https:') {
            throw new Error('HTTPS is required');
        }
        return parsed.toString();
    } catch (_) {
        throw new BusinessRuleError(CUSTOMER_UNAVAILABLE_MESSAGE, code);
    }
};

const getTamaraConfig = (countryCode) => {
    const configured = config.payments.tamara || {};
    const environment = trim(process.env.TAMARA_ENV || configured.env || 'sandbox').toLowerCase();
    const apiBaseUrl = normalizeBaseUrl(
        process.env.TAMARA_API_BASE_URL || configured.apiBaseUrl ||
        (environment === 'production' ? 'https://api.tamara.co' : 'https://api-sandbox.tamara.co')
    );
    const runtime = {
        enabled: String(process.env.TAMARA_ENABLED ?? configured.enabled ?? false).toLowerCase() === 'true',
        environment,
        apiBaseUrl,
        apiToken: ['AE', 'SA'].includes(countryCode) ? trim(configured.apiTokens[countryCode]) : '',
        returnUrl: trim(process.env.TAMARA_RETURN_URL || configured.returnUrl),
        cancelUrl: trim(process.env.TAMARA_CANCEL_URL || configured.cancelUrl),
        timeoutMs: Math.min(30000, Math.max(1000, Number(process.env.TAMARA_TIMEOUT_MS || configured.timeoutMs || 10000))),
    };

    if (runtime.enabled && !runtime.apiToken) {
        throw new BusinessRuleError(`Tamara API key is missing for market ${countryCode}.`, 'TAMARA_MARKET_KEY_MISSING');
    }
    if (!runtime.enabled) {
        throw new BusinessRuleError(CUSTOMER_UNAVAILABLE_MESSAGE, 'TAMARA_CONFIGURATION_ERROR');
    }
    assertHttpUrl(runtime.apiBaseUrl, 'TAMARA_CONFIGURATION_ERROR', { requireHttpsInProduction: true });
    assertHttpUrl(runtime.returnUrl, 'TAMARA_CONFIGURATION_ERROR', { requireHttpsInProduction: true });
    assertHttpUrl(runtime.cancelUrl, 'TAMARA_CONFIGURATION_ERROR', { requireHttpsInProduction: true });
    return runtime;
};

const normalizeCheckoutResponse = (data) => {
    const checkoutUrl = trim(data?.checkout_url);
    const tamaraOrderId = trim(data?.order_id);
    const checkoutId = trim(data?.checkout_id);
    if (!checkoutUrl || !tamaraOrderId || !checkoutId) {
        throw new BusinessRuleError(CUSTOMER_UNAVAILABLE_MESSAGE, 'TAMARA_INVALID_CHECKOUT_RESPONSE');
    }

    try {
        const parsed = new URL(checkoutUrl);
        if (parsed.protocol !== 'https:') throw new Error('non-HTTPS checkout URL');
    } catch (_) {
        throw new BusinessRuleError(CUSTOMER_UNAVAILABLE_MESSAGE, 'TAMARA_INVALID_CHECKOUT_RESPONSE');
    }

    return {
        tamaraOrderId,
        checkoutId,
        checkoutUrl,
        providerStatus: trim(data?.status) || null,
    };
};

const createCheckoutSession = async ({ payload, httpClient = null } = {}) => {
    const market = assertTamaraMarketEligibility({ markets: config.payments.tamara.markets,
        countryCode: payload?.country_code, currency: payload?.total_amount?.currency });
    const runtime = getTamaraConfig(market.countryCode);
    const client = httpClient || axios.create({
        baseURL: runtime.apiBaseUrl,
        timeout: runtime.timeoutMs,
        headers: {
            Authorization: `Bearer ${runtime.apiToken}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
        },
    });

    try {
        const response = await client.post('/checkout', payload);
        return normalizeCheckoutResponse(response?.data);
    } catch (error) {
        if (error instanceof BusinessRuleError) throw error;

        const diagnostics = getCheckoutRejectionDiagnostics(error);
        const { httpStatus } = diagnostics;
        const definitiveRejection = httpStatus >= 400 && httpStatus < 500;
        const wrapped = new BusinessRuleError(
            definitiveRejection
                ? 'Tamara could not approve this checkout session. Please use another payment method.'
                : CUSTOMER_UNAVAILABLE_MESSAGE,
            definitiveRejection ? 'TAMARA_CHECKOUT_REJECTED' : 'TAMARA_CHECKOUT_AMBIGUOUS'
        );
        wrapped.httpStatus = httpStatus || null;
        wrapped.providerCode = diagnostics.providerCode;
        wrapped.providerRequestId = diagnostics.providerRequestId;
        wrapped.providerMessageCategory = diagnostics.providerMessageCategory;
        wrapped.providerResponseShape = diagnostics.providerResponseShape;
        wrapped.retryUnsafe = !definitiveRejection;
        // Deliberately structured and sanitized: no auth header, request body,
        // response body, customer data, or provider message is logged.
        console.warn('[Tamara] Checkout session rejected', {
            httpStatus: wrapped.httpStatus,
            providerCode: wrapped.providerCode,
            providerRequestId: wrapped.providerRequestId,
            providerMessageCategory: wrapped.providerMessageCategory,
            providerResponseShape: wrapped.providerResponseShape,
        });
        throw wrapped;
    }
};

const authoriseOrder = async ({ payment, order, httpClient = null } = {}) => {
    const runtime = getTamaraConfig(savedTamaraMarket(payment, order));
    const orderId = trim(payment.gatewayPaymentId);
    if (!orderId) throw new BusinessRuleError(CUSTOMER_UNAVAILABLE_MESSAGE, 'TAMARA_ORDER_ID_REQUIRED');
    const client = httpClient || axios.create({
        baseURL: runtime.apiBaseUrl,
        timeout: runtime.timeoutMs,
        headers: { Authorization: `Bearer ${runtime.apiToken}`, Accept: 'application/json' },
    });
    try {
        const response = await client.post(`/orders/${encodeURIComponent(orderId)}/authorise`);
        return { providerStatus: trim(response?.data?.status) || 'authorised', data: response?.data || {} };
    } catch (error) {
        if (error instanceof BusinessRuleError) throw error;
        throw new BusinessRuleError(CUSTOMER_UNAVAILABLE_MESSAGE, 'TAMARA_AUTHORISATION_FAILED');
    }
};

const tamaraApiPost = async ({ payment, order, path, payload, httpClient = null, failureCode }) => {
    const runtime = getTamaraConfig(savedTamaraMarket(payment, order));
    const client = httpClient || axios.create({
        baseURL: runtime.apiBaseUrl,
        timeout: runtime.timeoutMs,
        headers: { Authorization: `Bearer ${runtime.apiToken}`, 'Content-Type': 'application/json', Accept: 'application/json' },
    });
    try {
        const response = await client.post(path, payload);
        return response?.data || {};
    } catch (error) {
        throw new BusinessRuleError(CUSTOMER_UNAVAILABLE_MESSAGE, failureCode);
    }
};

const cancelOrder = ({ payment, order, payload, httpClient = null } = {}) =>
    tamaraApiPost({ payment, order, path: `/orders/${encodeURIComponent(trim(payment.gatewayPaymentId))}/cancel`, payload, httpClient, failureCode: 'TAMARA_CANCEL_FAILED' });

const captureOrder = ({ payment, order, payload, httpClient = null } = {}) =>
    tamaraApiPost({ payment, order, path: '/payments/capture', payload, httpClient, failureCode: 'TAMARA_CAPTURE_FAILED' });

const refundOrder = ({ payment, order, payload, httpClient = null } = {}) =>
    tamaraApiPost({ payment, order, path: `/payments/simplified-refund/${encodeURIComponent(trim(payment.gatewayPaymentId))}`, payload, httpClient, failureCode: 'TAMARA_REFUND_FAILED' });

module.exports = {
    getTamaraConfig,
    normalizeCheckoutResponse,
    classifyProviderMessage,
    createCheckoutSession,
    authoriseOrder,
    cancelOrder,
    captureOrder,
    refundOrder,
};
