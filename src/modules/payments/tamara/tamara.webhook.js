'use strict';

const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const config = require('../../../config/config');
const { AppError, ValidationError } = require('../../../shared/errors/AppError');

const ALLOWED_EVENTS = new Set([
    'order_approved', 'order_authorised', 'order_canceled', 'order_captured',
    'order_refunded', 'order_expired', 'order_declined', 'order_updated',
]);

const trim = (value) => String(Array.isArray(value) ? value[0] : value || '').trim();
const timingSafeEqual = (left, right) => {
    const leftBuffer = Buffer.from(String(left || ''), 'utf8');
    const rightBuffer = Buffer.from(String(right || ''), 'utf8');
    return leftBuffer.length === rightBuffer.length && crypto.timingSafeEqual(leftBuffer, rightBuffer);
};

const getBearer = (authorization) => {
    const value = trim(authorization);
    const match = value.match(/^Bearer\s+(.+)$/i);
    return match ? match[1].trim() : '';
};

const verifyTamaraNotification = ({ query = {}, headers = {} } = {}) => {
    const tokens = config.payments.tamara.notificationTokens;
    const secrets = ['AE', 'SA'].map(country => [country, trim(tokens[country])])
        .filter(([, secret]) => secret);
    if (!secrets.length || (secrets.length === 2 && secrets[0][1] === secrets[1][1])) {
        throw new AppError('Tamara webhook credentials require distinct keys per market.', 503, 'TAMARA_WEBHOOK_CONFIGURATION_ERROR');
    }

    const queryToken = trim(query.tamaraToken);
    const headerToken = getBearer(headers.authorization);
    if (!queryToken || !headerToken || !timingSafeEqual(queryToken, headerToken)) {
        throw new AppError('Invalid Tamara notification token.', 401, 'TAMARA_WEBHOOK_INVALID_TOKEN');
    }

    for (const [country, secret] of secrets) {
        try {
            const claims = jwt.verify(queryToken, secret, { algorithms: ['HS256'], issuer: 'Tamara' });
            return { claims, verifiedMarket: country };
        } catch (_) {
            // Try the other merchant account's signing secret.
        }
    }
    throw new AppError('Invalid Tamara notification token.', 401, 'TAMARA_WEBHOOK_INVALID_TOKEN');
};

const normalizeTamaraWebhook = (payload = {}) => {
    const eventType = trim(payload.event_type).toLowerCase();
    const tamaraOrderId = trim(payload.order_id);
    const orderReferenceId = trim(payload.order_reference_id);
    if (!ALLOWED_EVENTS.has(eventType) || !tamaraOrderId || !orderReferenceId) {
        throw new ValidationError('Invalid Tamara webhook payload.');
    }
    return {
        eventType,
        tamaraOrderId,
        orderReferenceId,
        orderNumber: trim(payload.order_number) || null,
        data: payload.data && typeof payload.data === 'object' ? payload.data : {},
    };
};

module.exports = { verifyTamaraNotification, normalizeTamaraWebhook, ALLOWED_EVENTS };
