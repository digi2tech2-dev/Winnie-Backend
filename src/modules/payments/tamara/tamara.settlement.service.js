'use strict';

const crypto = require('crypto');
const { Payment } = require('../payment.model');
const { Order, ORDER_STATUS, ORDER_PAYMENT_METHODS } = require('../../orders/order.model');
const { PAYMENT_GATEWAYS } = require('../payment.constants');
const { savedTamaraMarket } = require('./tamara.market');
const { captureOrder, cancelOrder } = require('./tamara.client');

const settlementSnapshot = (payment, order) => {
    const snapshot = payment?.metadata?.tamara?.checkoutSnapshot;
    if (!snapshot?.totalAmount || !snapshot?.shippingAmount || !snapshot?.taxAmount || !Array.isArray(snapshot?.items) || !snapshot.items.length) {
        throw new Error(`Tamara payment ${payment?._id} is missing its immutable checkout settlement snapshot.`);
    }
    const currency = String(order.currency || '').toUpperCase();
    if (
        String(snapshot.totalAmount.currency || '').toUpperCase() !== currency
        || String(snapshot.shippingAmount.currency || '').toUpperCase() !== currency
        || String(snapshot.taxAmount.currency || '').toUpperCase() !== currency
    ) {
        throw new Error(`Tamara payment ${payment._id} settlement snapshot currency does not match its order.`);
    }
    return snapshot;
};

const reconcileTamaraSettlements = async ({ limit = 50, capture = captureOrder, cancel = cancelOrder } = {}) => {
    const orders = await Order.find({
        paymentMethod: ORDER_PAYMENT_METHODS.TAMARA,
        status: { $in: [ORDER_STATUS.COMPLETED, ORDER_STATUS.FAILED, ORDER_STATUS.CANCELED] },
    }).sort({ updatedAt: 1 }).limit(limit);
    const stats = { scanned: orders.length, captured: 0, canceled: 0, skipped: 0, ambiguous: 0 };

    for (const order of orders) {
        const payment = await Payment.findOne({ orderId: order._id, gateway: PAYMENT_GATEWAYS.TAMARA });
        if (!payment || !payment.gatewayPaymentId || payment.settlementState !== 'UNCLAIMED') { stats.skipped += 1; continue; }
        const owner = crypto.randomUUID();
        const claimed = await Payment.findOneAndUpdate(
            { _id: payment._id, settlementState: 'UNCLAIMED' },
            { $set: { settlementState: 'CLAIMED', settlementOwner: owner, settlementClaimedAt: new Date() } },
            { new: true }
        );
        if (!claimed) { stats.skipped += 1; continue; }

        try {
            savedTamaraMarket(claimed, order);
            const snapshot = settlementSnapshot(claimed, order);
            if (order.status === ORDER_STATUS.COMPLETED) {
                await capture({
                    payment: claimed, order,
                    payload: {
                        order_id: claimed.gatewayPaymentId,
                        total_amount: snapshot.totalAmount,
                        shipping_amount: snapshot.shippingAmount,
                        tax_amount: snapshot.taxAmount,
                        items: snapshot.items,
                        shipping_info: {
                            shipped_at: new Date().toISOString(),
                            shipping_company: 'Digital delivery',
                            tracking_number: String(order._id),
                        },
                    },
                });
                await Payment.updateOne({ _id: claimed._id, settlementOwner: owner }, { $set: { settlementState: 'CAPTURED', settledAt: new Date() }, $unset: { settlementOwner: 1 } });
                stats.captured += 1;
            } else {
                await cancel({
                    payment: claimed, order,
                    payload: {
                        total_amount: snapshot.totalAmount,
                        shipping_amount: snapshot.shippingAmount,
                        tax_amount: snapshot.taxAmount,
                        items: snapshot.items,
                    },
                });
                await Payment.updateOne({ _id: claimed._id, settlementOwner: owner }, { $set: { settlementState: 'CANCELED', settledAt: new Date() }, $unset: { settlementOwner: 1 } });
                stats.canceled += 1;
            }
        } catch (error) {
            await Payment.updateOne({ _id: claimed._id, settlementOwner: owner }, { $set: { settlementState: 'AMBIGUOUS', 'metadata.tamaraSettlementFailure': error.code || 'TAMARA_SETTLEMENT_FAILED' }, $unset: { settlementOwner: 1 } });
            stats.ambiguous += 1;
        }
    }
    return stats;
};

module.exports = { reconcileTamaraSettlements };
