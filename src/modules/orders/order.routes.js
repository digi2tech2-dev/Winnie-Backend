'use strict';

const { Router } = require('express');
const orderController = require('./order.controller');
const {
    createOrderValidation,
    quoteOrderValidation,
    tamaraCheckoutValidation,
    orderIdParamValidation,
} = require('./order.validation');
const validate = require('../../shared/middlewares/validate');
const authenticate = require('../../shared/middlewares/authenticate');
const authorize = require('../../shared/middlewares/authorize');
const { authorizeRoles } = authorize;
const requireActiveUser = require('../../shared/middlewares/requireActiveUser');
const validateOrderDynamicFields = require('./validateOrderDynamicFields.middleware');

const router = Router();

// All order routes require authentication
router.use(authenticate);

// ── Customer Routes ───────────────────────────────────────────────────────────

/**
 * @route  POST /api/orders
 * @desc   Place a new order
 * @access Active Customer only
 */
router.post(
    '/quote',
    requireActiveUser,
    authorizeRoles('CUSTOMER', 'ADMIN'),
    quoteOrderValidation,
    validate,
    orderController.quoteOrder
);

router.post(
    '/tamara-quote',
    requireActiveUser,
    authorizeRoles('CUSTOMER', 'ADMIN'),
    quoteOrderValidation,
    validate,
    orderController.quoteTamaraOrder
);

router.post(
    '/',
    requireActiveUser,
    authorizeRoles('CUSTOMER', 'ADMIN'),
    createOrderValidation,
    validate,
    validateOrderDynamicFields,
    orderController.createOrder
);

router.post(
    '/tamara-checkout',
    requireActiveUser,
    authorizeRoles('CUSTOMER', 'ADMIN'),
    tamaraCheckoutValidation,
    validate,
    validateOrderDynamicFields,
    orderController.createTamaraCheckout
);

/**
 * @route  GET /api/orders/my
 * @desc   Get current user's orders
 * @access Active Customer only
 */
router.get('/my', requireActiveUser, authorizeRoles('CUSTOMER', 'ADMIN'), orderController.getMyOrders);

/**
 * @route  GET /api/orders/my/:id
 * @desc   Get a specific order belonging to the current user
 * @access Active Customer only
 */
router.get('/my/:id', requireActiveUser, authorizeRoles('CUSTOMER', 'ADMIN'), orderIdParamValidation, validate, orderController.getMyOrder);

/**
 * @route  GET /api/orders/my/:id/delivered-codes
 * @desc   Reveal encrypted delivered codes for a completed owned order
 * @access Active Customer only
 */
router.get(
    '/my/:id/delivered-codes',
    requireActiveUser,
    authorizeRoles('CUSTOMER', 'ADMIN'),
    orderIdParamValidation,
    validate,
    orderController.revealDeliveredCodes
);

router.get(
    '/:id/delivered-codes',
    requireActiveUser,
    authorizeRoles('CUSTOMER', 'ADMIN'),
    orderIdParamValidation,
    validate,
    orderController.revealDeliveredCodes
);

// ── Admin Routes ──────────────────────────────────────────────────────────────

/**
 * @route  GET /api/orders
 * @desc   List all orders (with optional status filter)
 * @access Admin
 */
router.get('/', authorize('ADMIN'), orderController.getAllOrders);

/**
 * @route  GET /api/orders/:id
 * @desc   Get any order by ID
 * @access Admin
 */
router.get('/:id', authorize('ADMIN'), orderIdParamValidation, validate, orderController.adminGetOrder);

/**
 * @route  PATCH /api/orders/:id/fail
 * @desc   Mark order as failed and issue refund
 * @access Admin
 */
router.patch('/:id/fail', authorize('ADMIN'), orderIdParamValidation, validate, orderController.failOrder);

/**
 * @route  PATCH /api/orders/:id/complete
 * @desc   Mark order as completed
 * @access Admin
 */
router.patch('/:id/complete', authorize('ADMIN'), orderIdParamValidation, validate, orderController.completeOrder);

module.exports = router;
