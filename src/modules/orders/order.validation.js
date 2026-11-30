'use strict';

const { body, param } = require('express-validator');

const createOrderValidation = [
    body('productId')
        .notEmpty().withMessage('Product ID is required')
        .isMongoId().withMessage('Invalid product ID format'),

    body('quantity')
        .notEmpty().withMessage('Quantity is required')
        .isInt({ min: 1 }).withMessage('Quantity must be a positive integer'),

    body('quoteId')
        .optional()
        .isMongoId().withMessage('Invalid checkout quote'),

    // orderFieldsValues is optional at the HTTP layer.
    // Deep field-by-field validation happens inside orderFields.validator.js
    // using the product's own orderFields definition.
    body('orderFieldsValues')
        .optional({ nullable: true })
        .isObject().withMessage('orderFieldsValues must be an object'),

    body('dynamicData')
        .optional({ nullable: true })
        .isObject().withMessage('dynamicData must be an object'),
];

const quoteOrderValidation = [
    body('productId')
        .notEmpty().withMessage('Product ID is required')
        .isMongoId().withMessage('Invalid product ID format'),

    body('quantity')
        .notEmpty().withMessage('Quantity is required')
        .isInt({ min: 1 }).withMessage('Quantity must be a positive integer'),

    body('values')
        .optional({ nullable: true })
        .isObject().withMessage('values must be an object'),

    body('orderFieldsValues')
        .optional({ nullable: true })
        .isObject().withMessage('orderFieldsValues must be an object'),

    body('countryCode')
        .optional({ nullable: true })
        .isString().trim().isLength({ min: 2, max: 2 }).withMessage('countryCode must be a two-letter country code'),
];

const tamaraCheckoutValidation = [
    body('productId')
        .notEmpty().withMessage('Product ID is required')
        .isMongoId().withMessage('Invalid product ID format'),
    body('quantity')
        .notEmpty().withMessage('Quantity is required')
        .isInt({ min: 1 }).withMessage('Quantity must be a positive integer')
        .toInt(),
    body('quoteId')
        .notEmpty().withMessage('A current checkout quote is required')
        .isMongoId().withMessage('Invalid checkout quote'),
    body('shippingAddress').isObject().withMessage('shippingAddress must be an object'),
    body('shippingAddress.firstName').isString().trim().notEmpty().withMessage('shippingAddress.firstName is required'),
    body('shippingAddress.lastName').isString().trim().notEmpty().withMessage('shippingAddress.lastName is required'),
    body('shippingAddress.line1').isString().trim().notEmpty().withMessage('shippingAddress.line1 is required'),
    body('shippingAddress.city').isString().trim().notEmpty().withMessage('shippingAddress.city is required'),
    body('shippingAddress.region').isString().trim().notEmpty().withMessage('shippingAddress.region is required'),
    body('shippingAddress.countryCode').isString().trim().isLength({ min: 2, max: 2 }).withMessage('shippingAddress.countryCode must be a two-letter country code'),
    body('shippingAddress.phone').isString().trim().notEmpty().withMessage('shippingAddress.phone is required'),
    body('shippingAddress.line2').optional({ nullable: true }).isString().trim(),
    body('shippingAddress.postalCode').optional({ nullable: true }).isString().trim(),
    body('locale').optional().isIn(['ar_SA', 'en_US']).withMessage('locale must be ar_SA or en_US'),
    body('isMobile').optional().isBoolean().withMessage('isMobile must be true or false').toBoolean(),
    body('orderFieldsValues').optional({ nullable: true }).isObject().withMessage('orderFieldsValues must be an object'),
    body('dynamicData').optional({ nullable: true }).isObject().withMessage('dynamicData must be an object'),
];

const orderIdParamValidation = [
    param('id')
        .isMongoId().withMessage('Invalid order ID format'),
];

module.exports = {
    createOrderValidation,
    quoteOrderValidation,
    tamaraCheckoutValidation,
    orderIdParamValidation,
};

