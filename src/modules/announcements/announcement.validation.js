'use strict';

const { body, param, query } = require('express-validator');
const { ANNOUNCEMENT_TYPES } = require('./announcement.model');

const TYPES = Object.values(ANNOUNCEMENT_TYPES);

const optionalText = (field, max) => body(field)
    .optional({ nullable: true })
    .isString().withMessage(`${field} must be text`)
    .trim()
    .isLength({ max }).withMessage(`${field} must be up to ${max} characters`);

const optionalDate = (field) => body(field)
    .optional({ nullable: true })
    .custom((value) => value === null || value === '' || !Number.isNaN(Date.parse(value)))
    .withMessage(`${field} must be a date`)
    .customSanitizer((value) => (value === '' || value === null ? null : new Date(value)));

const sharedFields = [
    optionalText('titleEn', 160),
    optionalText('body', 4000),
    optionalText('bodyEn', 4000),
    optionalText('image', 500),
    optionalText('link', 500),
    optionalText('linkLabel', 60),
    body('isPublished').optional().isBoolean().withMessage('isPublished must be true or false').toBoolean(),
    body('isPinned').optional().isBoolean().withMessage('isPinned must be true or false').toBoolean(),
    optionalDate('publishedAt'),
    optionalDate('expiresAt'),
];

const listPublicValidation = [
    query('type').optional().isIn(TYPES).withMessage(`type must be one of: ${TYPES.join(', ')}`),
    query('limit').optional().isInt({ min: 1, max: 50 }).withMessage('limit must be 1-50'),
];

const listAdminValidation = [
    query('type').optional().isIn(TYPES).withMessage(`type must be one of: ${TYPES.join(', ')}`),
];

const createValidation = [
    body('type').isIn(TYPES).withMessage(`type must be one of: ${TYPES.join(', ')}`),
    body('title').isString().trim().notEmpty().withMessage('title is required')
        .isLength({ max: 160 }).withMessage('title must be up to 160 characters'),
    ...sharedFields,
];

const updateValidation = [
    param('id').isMongoId().withMessage('Invalid announcement ID'),
    body('type').optional().isIn(TYPES).withMessage(`type must be one of: ${TYPES.join(', ')}`),
    body('title').optional().isString().trim().notEmpty().withMessage('title cannot be empty')
        .isLength({ max: 160 }).withMessage('title must be up to 160 characters'),
    ...sharedFields,
];

const idValidation = [param('id').isMongoId().withMessage('Invalid announcement ID')];

module.exports = {
    listPublicValidation,
    listAdminValidation,
    createValidation,
    updateValidation,
    idValidation,
};
