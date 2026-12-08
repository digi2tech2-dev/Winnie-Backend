'use strict';

const crypto = require('crypto');
const { isObjectIdOrHexString } = require('mongoose');
const { Payment } = require('../payment.model');
const { PaymentWebhookEvent, PAYMENT_WEBHOOK_EVENT_STATUSES } = require('../paymentWebhookEvent.model');
const { PAYMENT_GATEWAYS, PAYMENT_STATUSES } = require('../payment.constants');
const { Order, ORDER_STATUS, ORDER_PAYMENT_METHODS } = require('../../orders/order.model');
const { verifyTamaraNotification, normalizeTamaraWebhook } = require('./tamara.webhook');
const { AppError } = require('../../../shared/errors/AppError');
const { savedTamaraMarket } = require('./tamara.market');
const { authoriseOrder } = require('./tamara.client');
const { executeOrder } = require('../../orders/orderFulfillment.service');

const hash = (value) => crypto.createHash('sha256').update(value || '').digest('hex');

const processTamaraWebhook = async ({
    payload = {}, headers = {}, query = {}, rawBody = null,
    authorise = authoriseOrder, execute = executeOrder,
} = {}) => {
    const { claims, verifiedMarket } = verifyTamaraNotification({ headers, query });
    const eventData = normalizeTamaraWebhook(payload);
    const payment = isObjectIdOrHexString(eventData.orderReferenceId) ? await Payment.findOne({
        orderId: eventData.orderReferenceId,
        gateway: PAYMENT_GATEWAYS.TAMARA,
        gatewayPaymentId: eventData.tamaraOrderId,
    }) : null;
    const savedOrder = payment ? await Order.findById(payment.orderId).select('tamaraMarket currency') : null;
    let marketReviewError;
    if (payment) {
        let originalMarket;
        try {
            originalMarket = savedTamaraMarket(payment, savedOrder);
        } catch (error) {
            if (error.code !== 'TAMARA_MARKET_REVIEW_REQUIRED') throw error;
            marketReviewError = error;
        }
        if (originalMarket && originalMarket !== verifiedMarket) {
            throw new AppError('Tamara notification does not match the order market.', 401, 'TAMARA_WEBHOOK_MARKET_MISMATCH');
        }
    }
    const payloadHash = hash(rawBody?.toString('utf8') || JSON.stringify(payload));
    const dedupeKey = `tamara:${eventData.tamaraOrderId}:${eventData.eventType}:${payloadHash}`;
    const now = new Date();

    let event;
    try {
        event = await PaymentWebhookEvent.create({
            provider: PAYMENT_GATEWAYS.TAMARA,
            eventId: null,
            dedupeKey,
            gatewayPaymentId: eventData.tamaraOrderId,
            orderReference: eventData.orderReferenceId,
            eventType: eventData.eventType,
            providerStatus: eventData.eventType.replace(/^order_/, ''),
            status: PAYMENT_WEBHOOK_EVENT_STATUSES.RECEIVED,
            processingStatus: 'RECEIVED',
            payloadHash,
            payloadSummary: { orderNumber: eventData.orderNumber, eventType: eventData.eventType },
            attempts: 1,
            receivedAt: now,
        });
    } catch (error) {
        if (error?.code !== 11000) throw error;
        const duplicate = await PaymentWebhookEvent.findOneAndUpdate(
            { dedupeKey },
            { $inc: { attempts: 1 }, $set: { lastReceivedAt: now, processingStatus: 'DUPLICATE' } },
            { new: true }
        );
        // A previous attempt that failed before acknowledgement is safe to
        // replay. Other duplicate notifications are deliberately no-ops.
        if (duplicate?.status === PAYMENT_WEBHOOK_EVENT_STATUSES.FAILED) {
            event = await PaymentWebhookEvent.findOneAndUpdate(
                { _id: duplicate._id, status: PAYMENT_WEBHOOK_EVENT_STATUSES.FAILED },
                {
                    $set: {
                        status: PAYMENT_WEBHOOK_EVENT_STATUSES.RECEIVED,
                        processingStatus: 'RETRYING',
                        errorCode: null,
                        errorMessage: null,
                    },
                },
                { new: true }
            );
            if (!event) return { accepted: true, duplicate: true, event: duplicate, verification: { issuer: claims.iss } };
        } else {
            return { accepted: true, duplicate: true, event: duplicate, verification: { issuer: claims.iss } };
        }
    }

    if (!payment) {
        event.status = PAYMENT_WEBHOOK_EVENT_STATUSES.UNMATCHED;
        event.processingStatus = 'UNMATCHED';
        event.processedAt = new Date();
        await event.save();
        return { accepted: true, duplicate: false, unmatched: true, event, verification: { issuer: claims.iss } };
    }

    try {
        event.paymentId = payment._id;
        if (marketReviewError) throw marketReviewError;
        const tamaraMetadata = payment.metadata?.tamara || {};

        if (eventData.eventType === 'order_approved') {
            const authorised = await authorise({ payment, order: savedOrder });
            payment.metadata = {
                ...(payment.metadata || {}),
                tamara: { ...tamaraMetadata, approvedAt: now, authorisationRequestedAt: now, providerStatus: authorised.providerStatus },
            };
            await payment.save();
        } else if (eventData.eventType === 'order_authorised') {
            // The transition itself is the idempotent fulfillment claim. Only
            // its winner may start the supplier; a duplicate webhook cannot.
            const order = await Order.findOneAndUpdate(
                {
                    _id: payment.orderId,
                    paymentMethod: ORDER_PAYMENT_METHODS.TAMARA,
                    status: ORDER_STATUS.PENDING_PAYMENT,
                },
                {
                    $set: {
                        status: ORDER_STATUS.PROCESSING,
                        providerStatus: 'TAMARA_AUTHORISED',
                        lastCheckedAt: now,
                    },
                },
                { new: true }
            );
            payment.status = PAYMENT_STATUSES.SUCCEEDED;
            payment.succeededAt = payment.succeededAt || now;
            payment.metadata = {
                ...(payment.metadata || {}),
                tamara: { ...tamaraMetadata, authorisedAt: now, providerStatus: 'authorised' },
            };
            await payment.save();
            if (order) await execute(order._id);
        } else if (['order_canceled', 'order_declined', 'order_expired'].includes(eventData.eventType)) {
            const paymentStatus = eventData.eventType === 'order_expired'
                ? PAYMENT_STATUSES.EXPIRED
                : eventData.eventType === 'order_declined' ? PAYMENT_STATUSES.FAILED : PAYMENT_STATUSES.CANCELED;
            payment.status = paymentStatus;
            payment.canceledAt = paymentStatus === PAYMENT_STATUSES.CANCELED ? now : payment.canceledAt;
            payment.failedAt = paymentStatus === PAYMENT_STATUSES.FAILED ? now : payment.failedAt;
            // Tamara has already made the external decision, so the local
            // reconciliation worker must not issue a second cancel request.
            payment.settlementState = 'CANCELED';
            payment.settledAt = payment.settledAt || now;
            payment.metadata = {
                ...(payment.metadata || {}),
                tamara: { ...tamaraMetadata, latestWebhookEvent: eventData.eventType, latestWebhookAt: now },
            };
            await payment.save();
            const canceledPendingOrder = await Order.findOneAndUpdate(
                { _id: payment.orderId, paymentMethod: ORDER_PAYMENT_METHODS.TAMARA, status: ORDER_STATUS.PENDING_PAYMENT },
                { $set: { status: ORDER_STATUS.CANCELED, failedAt: now } },
                { new: true }
            );
            if (!canceledPendingOrder) {
                // If supplier execution already started, the payment decision
                // and the delivery could diverge. Stop automation and require
                // a human to reconcile rather than silently delivering unpaid.
                await Order.updateOne(
                    { _id: payment.orderId, paymentMethod: ORDER_PAYMENT_METHODS.TAMARA, status: ORDER_STATUS.PROCESSING },
                    {
                        $set: {
                            status: ORDER_STATUS.MANUAL_REVIEW,
                            rejectionReason: 'Tamara canceled the payment after supplier fulfillment started.',
                            lastCheckedAt: now,
                        },
                    }
                );
            }
        } else if (eventData.eventType === 'order_captured') {
            payment.status = PAYMENT_STATUSES.SUCCEEDED;
            payment.succeededAt = payment.succeededAt || now;
            payment.settlementState = 'CAPTURED';
            payment.settledAt = payment.settledAt || now;
            payment.metadata = {
                ...(payment.metadata || {}),
                tamara: { ...tamaraMetadata, latestWebhookEvent: eventData.eventType, latestWebhookAt: now },
            };
            await payment.save();
        } else if (eventData.eventType === 'order_refunded') {
            payment.settlementState = 'REFUNDED';
            payment.settledAt = payment.settledAt || now;
            payment.metadata = {
                ...(payment.metadata || {}),
                tamara: { ...tamaraMetadata, latestWebhookEvent: eventData.eventType, latestWebhookAt: now },
            };
            await payment.save();
        } else {
            payment.metadata = {
                ...(payment.metadata || {}),
                tamara: { ...tamaraMetadata, latestWebhookEvent: eventData.eventType, latestWebhookAt: now },
            };
            await payment.save();
        }

        event.status = PAYMENT_WEBHOOK_EVENT_STATUSES.PROCESSED;
        event.processingStatus = 'PROCESSED';
        event.processedAt = new Date();
        await event.save();
        return { accepted: true, duplicate: false, event, payment, verification: { issuer: claims.iss }, eventData };
    } catch (error) {
        if (error.code === 'TAMARA_MARKET_REVIEW_REQUIRED') {
            await Order.updateOne({ _id: payment.orderId, status: ORDER_STATUS.PENDING_PAYMENT },
                { $set: { status: ORDER_STATUS.MANUAL_REVIEW, rejectionReason: error.message } });
            event.status = PAYMENT_WEBHOOK_EVENT_STATUSES.IGNORED;
            event.processingStatus = 'MARKET_REVIEW_REQUIRED';
            event.errorCode = error.code;
            event.processedAt = new Date();
            await event.save();
            return { accepted: true, duplicate: false, event, payment, verification: { issuer: claims.iss }, eventData };
        }
        event.status = PAYMENT_WEBHOOK_EVENT_STATUSES.FAILED;
        event.processingStatus = 'FAILED';
        event.errorCode = error?.code || 'TAMARA_WEBHOOK_PROCESSING_FAILED';
        event.errorMessage = String(error?.message || 'Tamara webhook processing failed.').slice(0, 500);
        await event.save();
        throw error;
    }
};

module.exports = { processTamaraWebhook };
