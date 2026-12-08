'use strict';

const { Payment } = require('../modules/payments/payment.model');
const { Order, ORDER_STATUS, ORDER_PAYMENT_METHODS } = require('../modules/orders/order.model');
const { PAYMENT_GATEWAYS, PAYMENT_METHODS, PAYMENT_PURPOSES, PAYMENT_STATUSES } = require('../modules/payments/payment.constants');
const { reconcileTamaraSettlements } = require('../modules/payments/tamara/tamara.settlement.service');
const { connectTestDB, disconnectTestDB, clearCollections, createCustomer, createGroup, createProduct } = require('./testHelpers');

describe('Tamara settlement reconciliation', () => {
    beforeAll(connectTestDB);
    afterAll(disconnectTestDB);
    beforeEach(clearCollections);

    const fixture = async (status) => {
        const group = await createGroup({ percentage: 0 });
        const user = await createCustomer({ groupId: group._id });
        const product = await createProduct();
        const order = await Order.create({
            userId: user._id, productId: product._id, orderNumber: 90001, quantity: 1,
            unitPrice: '10', totalPrice: '36.7', basePriceSnapshot: '10', markupPercentageSnapshot: 0,
            finalPriceCharged: '10', profitUsd: '0', walletDeducted: 0, creditUsedAmount: '0',
            paymentMethod: ORDER_PAYMENT_METHODS.TAMARA, currency: 'AED', usdAmount: '10', chargedAmount: 36.7,
            status,
        });
        const payment = await Payment.create({
            userId: user._id, orderId: order._id, purpose: PAYMENT_PURPOSES.ORDER_PAYMENT,
            shippingAddress: { countryCode: 'AE' },
            gateway: PAYMENT_GATEWAYS.TAMARA, method: PAYMENT_METHODS.ONLINE, amount: 36.7, totalAmount: 36.7,
            currency: 'AED', status: PAYMENT_STATUSES.SUCCEEDED, gatewayPaymentId: 'tamara-order-1', gatewayCreated: true,
            metadata: {
                tamara: {
                    checkoutSnapshot: {
                        totalAmount: { amount: 36.7, currency: 'AED' },
                        shippingAmount: { amount: 0, currency: 'AED' },
                        taxAmount: { amount: 0, currency: 'AED' },
                        items: [{ name: 'Test product', quantity: 1, reference_id: String(product._id), type: 'Digital', sku: 'test', unit_price: { amount: 36.7, currency: 'AED' }, tax_amount: { amount: 0, currency: 'AED' }, total_amount: { amount: 36.7, currency: 'AED' } }],
                    },
                },
            },
        });
        return { order, payment };
    };

    it('captures a completed Tamara order exactly once', async () => {
        const { payment } = await fixture(ORDER_STATUS.COMPLETED);
        const capture = jest.fn().mockResolvedValue({ status: 'fully_captured' });
        await reconcileTamaraSettlements({ capture, cancel: jest.fn() });
        await reconcileTamaraSettlements({ capture, cancel: jest.fn() });
        expect(capture).toHaveBeenCalledTimes(1);
        expect((await Payment.findById(payment._id)).settlementState).toBe('CAPTURED');
    });

    it('marks a failed external settlement ambiguous instead of retrying or touching a wallet', async () => {
        const { payment } = await fixture(ORDER_STATUS.FAILED);
        const cancel = jest.fn().mockRejectedValue(new Error('timeout'));
        const result = await reconcileTamaraSettlements({ capture: jest.fn(), cancel });
        expect(result.ambiguous).toBe(1);
        expect((await Payment.findById(payment._id)).settlementState).toBe('AMBIGUOUS');
    });
});
