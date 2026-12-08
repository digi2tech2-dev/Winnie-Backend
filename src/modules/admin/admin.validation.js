'use strict';

/**
 * admin.validation.js
 *
 * Joi schemas + reusable validate() middleware for all admin API inputs.
 *
 * Usage in routes:
 *   router.patch('/users/:id', validateBody(schemas.updateUser), controller.updateUser);
 *
 * Validation strategy:
 *   - Body validation: validateBody()
 *   - Query validation: validateQuery()
 *   - Params are validated inline using Mongoose ObjectId casting (throws 404 on bad id)
 */

const Joi = require('joi');
const { BusinessRuleError } = require('../../shared/errors/AppError');

const isDevelopment = () => (process.env.NODE_ENV || 'development') === 'development';

const isAdminProductRequest = (req) => (
    req?.method === 'PATCH' &&
    /\/admin\/products\/[^/]+$/.test(String(req.originalUrl || req.url || ''))
);

const buildJoiValidationDetails = (error) => error.details.map((detail) => ({
    field: detail.path.join('.'),
    message: detail.message,
    type: detail.type,
}));

const buildValidationError = (req, message, error) => {
    const appError = new BusinessRuleError(message, 'VALIDATION_ERROR');
    if (isDevelopment()) {
        const details = buildJoiValidationDetails(error);
        appError.details = details;
        appError.errors = details;

        if (isAdminProductRequest(req)) {
            console.warn('[admin.products.validation.failed]', {
                method: req.method,
                originalUrl: req.originalUrl,
                body: req.body,
                errors: details,
            });
        }
    }
    return appError;
};

// ─── Reusable field definitions ───────────────────────────────────────────────

const objectId = () => Joi.string().hex().length(24).messages({
    'string.length': '{{#label}} must be a valid 24-character ObjectId',
    'string.hex': '{{#label}} must be a valid ObjectId (hex characters only)',
});

const pagination = {
    page: Joi.number().integer().min(1).default(1),
    limit: Joi.number().integer().min(1).max(100).default(20),
};

const role = Joi.string().trim().uppercase().valid('ADMIN', 'SUPERVISOR', 'CUSTOMER');
const permission = Joi.string()
    .trim()
    .pattern(/^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)+$/)
    .messages({
        'string.pattern.base': 'Permissions must use dot notation, for example orders.view',
    });
const permissions = Joi.array().items(permission).unique();

// ─── Middleware factory ───────────────────────────────────────────────────────

/**
 * Returns an Express middleware that validates req.body against `schema`.
 * Strips unknown fields (allowUnknown: false by default).
 */
const validateBody = (schema) => (req, res, next) => {
    const { error, value } = schema.validate(req.body, {
        abortEarly: false,
        stripUnknown: true,
        convert: true,
    });
    if (error) {
        const message = error.details.map((d) => d.message).join('; ');
        return next(buildValidationError(req, message, error));
    }
    req.body = value;
    next();
};

/**
 * Returns an Express middleware that validates req.query against `schema`.
 */
const validateQuery = (schema) => (req, res, next) => {
    const { error, value } = schema.validate(req.query, {
        abortEarly: false,
        stripUnknown: true,
        convert: true,
    });
    if (error) {
        const message = error.details.map((d) => d.message).join('; ');
        return next(buildValidationError(req, message, error));
    }
    req.query = value;
    next();
};

// ─── User schemas ─────────────────────────────────────────────────────────────

const updateUserSchema = Joi.object({
    name: Joi.string().trim().min(2).max(64),
    email: Joi.string().email(),
    groupId: objectId().allow(null),
    status: Joi.string().valid('PENDING', 'ACTIVE', 'REJECTED'),
    verified: Joi.boolean(),
    isApiEnabled: Joi.boolean(),
    apiAccessEnabled: Joi.boolean(),
    permissions,
    creditLimit: Joi.number().min(0).messages({
        'number.min': 'Credit limit cannot be negative',
    }),
}).min(1).messages({ 'object.min': 'At least one field must be provided for update' });

const listUsersQuery = Joi.object({
    ...pagination,
    status: Joi.string().valid('PENDING', 'ACTIVE', 'REJECTED', 'active', 'blocked', 'deleted', 'all'),
    verified: Joi.boolean(),
    email: Joi.string().max(128),
    search: Joi.string().trim().max(128).allow('', null),
    role,
    includeDeleted: Joi.boolean(),
    includeBlocked: Joi.boolean(),
    from: Joi.date().iso(),
    to: Joi.date().iso().min(Joi.ref('from')),
    sortBy: Joi.string().valid('createdAt', 'email', 'name', 'status', 'walletBalance').default('createdAt'),
    sortOrder: Joi.string().valid('asc', 'desc').default('desc'),
});

const updateUserRoleSchema = Joi.object({
    role: role.required().messages({
        'any.required': 'Role is required',
        'any.only': 'Role must be ADMIN, SUPERVISOR, or CUSTOMER',
    }),
    permissions,
});

const updateUserCurrencySchema = Joi.object({
    currency: Joi.string().trim().uppercase().pattern(/^[A-Z]{3}$/).required().messages({
        'any.required': 'Currency code is required',
        'string.pattern.base': 'Currency must be a 3-letter ISO 4217 code (e.g. USD, SAR)',
    }),
    reason: Joi.string().trim().max(255).optional().allow('', null),
});

const updateIdentityVerificationSchema = Joi.object({
    required: Joi.boolean().required().messages({
        'any.required': 'required must be provided',
        'boolean.base': 'required must be a boolean',
    }),
    reason: Joi.string().trim().max(500).optional().allow('', null).messages({
        'string.max': 'reason cannot exceed 500 characters',
    }),
});

const updateCreditLimitSchema = Joi.object({
    creditLimit: Joi.number().min(0).required().messages({
        'number.min': 'Credit limit cannot be negative',
        'any.required': 'creditLimit is required',
    }),
    reason: Joi.string().trim().min(3).max(255).required().messages({
        'any.required': 'Reason is required',
        'string.min': 'Reason must be at least 3 characters',
    }),
});

const updateUserGroupSchema = Joi.object({
    groupId: objectId().required().messages({
        'any.required': 'groupId is required',
    }),
    reason: Joi.string().trim().min(3).max(255).required().messages({
        'any.required': 'Reason is required',
        'string.min': 'Reason must be at least 3 characters',
    }),
});

const passwordRule = Joi.string()
    .min(8)
    .max(128)
    .pattern(/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)/)
    .messages({
        'string.min': 'Password must be at least 8 characters',
        'string.pattern.base': 'Password must contain at least one uppercase letter, one lowercase letter, and one number',
    });

const resetUserPasswordSchema = Joi.object({
    newPassword: passwordRule,
    password: passwordRule,
}).or('newPassword', 'password').messages({
    'object.missing': 'New password is required',
});

const userReasonSchema = Joi.object({
    reason: Joi.string().trim().max(500).optional().allow('', null),
});

const createSupervisorSchema = Joi.object({
    userId: objectId().required().messages({
        'any.required': 'userId is required',
    }),
    permissions: permissions.default([]),
});

const listSupervisorLogsQuery = Joi.object({
    ...pagination,
});

const listEligibleSupervisorUsersQuery = Joi.object({
    ...pagination,
    search: Joi.string().trim().max(128).allow('', null),
});

const updateUserAvatarSchema = Joi.object({
    avatar: Joi.string().uri({ allowRelative: true }).allow('', null).required().messages({
        'any.required': 'Avatar URL is required (use null to remove)',
    }),
});

const updateSupervisorPermissionsSchema = Joi.object({
    permissions: permissions.required().messages({
        'any.required': 'permissions is required',
    }),
});

// ─── Provider schemas ─────────────────────────────────────────────────────────

const createProviderSchema = Joi.object({
    name: Joi.string().trim().min(2).max(64).required(),
    code: Joi.string().trim().lowercase().pattern(/^[a-z0-9-]+$/).max(64),
    slug: Joi.string().trim().lowercase().pattern(/^[a-z0-9-]+$/).max(64),
    adapterType: Joi.string().trim().lowercase().valid('canonical-b2b', 'luban-play', 'brand-one-card').allow('', null),
    providerCode: Joi.string().trim().uppercase().valid('FAZER_CARDS', 'LUBAN_PLAY'),
    baseUrl: Joi.string().uri({ scheme: ['https'] }).required(),
    integrationType: Joi.string().trim().uppercase().valid('API').default('API'),
    providerType: Joi.string().trim().uppercase().valid('API'),
    authType: Joi.string().trim().uppercase().valid('NONE', 'API_KEY', 'BEARER_TOKEN', 'USERNAME_PASSWORD').default('NONE'),
    apiToken: Joi.string().trim().max(4096).allow('', null),
    apiKey: Joi.string().trim().max(4096).allow('', null),
    bearerToken: Joi.string().trim().max(4096).allow('', null),
    username: Joi.string().trim().max(4096).allow('', null),
    password: Joi.string().trim().max(4096).allow('', null),
    isActive: Joi.boolean().default(true),
    syncInterval: Joi.number().integer().min(0).default(60),
    supportedFeatures: Joi.array().items(Joi.string()).default([]),
});

const updateProviderSchema = Joi.object({
    name: Joi.string().trim().min(2).max(64),
    code: Joi.string().trim().lowercase().pattern(/^[a-z0-9-]+$/).max(64),
    slug: Joi.string().trim().lowercase().pattern(/^[a-z0-9-]+$/).max(64),
    adapterType: Joi.string().trim().lowercase().valid('canonical-b2b', 'luban-play', 'brand-one-card').allow('', null),
    providerCode: Joi.string().trim().uppercase().valid('FAZER_CARDS', 'LUBAN_PLAY'),
    baseUrl: Joi.string().uri({ scheme: ['https'] }),
    integrationType: Joi.string().trim().uppercase().valid('API'),
    providerType: Joi.string().trim().uppercase().valid('API'),
    authType: Joi.string().trim().uppercase().valid('NONE', 'API_KEY', 'BEARER_TOKEN', 'USERNAME_PASSWORD'),
    apiToken: Joi.string().trim().max(4096).allow('', null),
    apiKey: Joi.string().trim().max(4096).allow('', null),
    bearerToken: Joi.string().trim().max(4096).allow('', null),
    username: Joi.string().trim().max(4096).allow('', null),
    password: Joi.string().trim().max(4096).allow('', null),
    isActive: Joi.boolean(),
    syncInterval: Joi.number().integer().min(0),
    supportedFeatures: Joi.array().items(Joi.string()),
}).min(1);

// ─── Order schemas ────────────────────────────────────────────────────────────

const listOrdersQuery = Joi.object({
    ...pagination,
    status: Joi.string().valid('PENDING', 'PROCESSING', 'COMPLETED', 'FAILED', 'CANCELED', 'PARTIAL', 'MANUAL_REVIEW'),
    userId: objectId(),
    providerId: objectId(),
    search: Joi.string().allow('', null).optional(), // <--- البطل اللي هينقذ الموقف
    from: Joi.date().iso(),
    to: Joi.date().iso().min(Joi.ref('from')),
});

const updateOrderStatusSchema = Joi.object({
    status: Joi.string()
        .valid('completed', 'approved', 'failed', 'rejected', 'denied', 'refunded', 'cancelled', 'canceled', 'processing', 'retry', 'pending',
               'COMPLETED', 'APPROVED', 'FAILED', 'REJECTED', 'DENIED', 'REFUNDED', 'CANCELLED', 'CANCELED', 'PROCESSING', 'RETRY', 'PENDING')
        .required()
        .messages({
            'any.required': 'status is required',
            'any.only': 'Invalid target status. Use: completed, rejected, failed, processing.',
        }),
    rejectionReason: Joi.string().trim().max(500).optional().allow('', null),
});

// ─── Wallet schemas ───────────────────────────────────────────────────────────

const walletAdjustmentSchema = Joi.object({
    amount: Joi.number().positive().max(100_000).required().messages({
        'number.max': 'Maximum single adjustment is 100,000',
        'number.positive': 'Amount must be a positive number',
        'any.required': 'Amount is required',
    }),
    reason: Joi.string().trim().min(1).max(500).optional().messages({
        'string.empty': 'Reason is required',
        'string.min': 'Reason is required',
        'string.max': 'Reason cannot exceed 500 characters',
    }),
    note: Joi.string().trim().min(1).max(500).optional().messages({
        'string.empty': 'Reason is required',
        'string.min': 'Reason is required',
        'string.max': 'Reason cannot exceed 500 characters',
    }),
    description: Joi.string().trim().min(1).max(500).optional().messages({
        'string.empty': 'Reason is required',
        'string.min': 'Reason is required',
        'string.max': 'Reason cannot exceed 500 characters',
    }),
}).custom((value, helpers) => {
    const reason = [value.reason, value.note, value.description]
        .map((item) => String(item || '').trim())
        .find(Boolean);
    if (!reason) {
        return helpers.error('any.custom', { message: 'Reason is required' });
    }
    return { ...value, reason };
}).messages({
    'any.custom': '{{#message}}',
});

const listAdminWalletAdjustmentsQuery = Joi.object({
    ...pagination,
    search: Joi.string().trim().max(200).allow('', null),
    type: Joi.string().trim().lowercase().valid('all', 'add', 'deduct', 'credit', 'debit').default('all'),
    currency: Joi.string().trim().uppercase().pattern(/^[A-Z]{3}$/).allow('', null).messages({
        'string.pattern.base': 'Please choose a valid 3-letter currency code such as USD or EGP',
    }),
    userId: objectId().allow('', null),
    adminId: objectId().allow('', null),
    actorId: objectId().allow('', null),
    dateFrom: Joi.date().iso(),
    dateTo: Joi.date().iso().min(Joi.ref('dateFrom')),
    minAmount: Joi.number().min(0),
    maxAmount: Joi.number().min(0),
    sort: Joi.string().trim().lowercase().valid('newest', 'oldest', 'amount_desc', 'amount_asc').default('newest'),
}).custom((value, helpers) => {
    if (
        value.minAmount !== undefined &&
        value.maxAmount !== undefined &&
        Number(value.minAmount) > Number(value.maxAmount)
    ) {
        return helpers.error('any.custom', { message: 'minAmount cannot be greater than maxAmount' });
    }
    return value;
}).messages({
    'any.custom': '{{#message}}',
});

const walletSetBalanceSchema = Joi.object({
    targetBalance: Joi.number().required().messages({
        'any.required': 'Target balance is required',
    }),
    reason: Joi.string().trim().min(3).max(255).optional().messages({
        'string.min': 'Reason must be at least 3 characters',
    }),
    description: Joi.string().trim().min(3).max(255).optional().messages({
        'string.min': 'Description must be at least 3 characters',
    }),
});

// ─── Group schemas ────────────────────────────────────────────────────────────

const createGroupSchema = Joi.object({
    name: Joi.string().trim().min(2).max(64).required(),
    percentage: Joi.number().min(0).max(1000).required(),
    isActive: Joi.boolean().default(true),
});

const updateGroupSchema = Joi.object({
    name: Joi.string().trim().min(2).max(64),
    percentage: Joi.number().min(0).max(1000),
    isActive: Joi.boolean(),
    applyDebtAdjustment: Joi.boolean().default(false),
}).min(1);

// ─── Currency schemas ─────────────────────────────────────────────────────────

const updateCurrencySchema = Joi.object({
    name: Joi.string().trim().min(1).max(64),
    symbol: Joi.string().trim().min(1).max(8),
    marketRate: Joi.number().positive().allow(null),
    platformRate: Joi.number().positive(),
    depositRate: Joi.number().positive(),
    purchaseRate: Joi.number().positive(),
    markupPercentage: Joi.number().min(0).max(100),
    isActive: Joi.boolean(),
    applyDebtAdjustment: Joi.boolean().default(false),
}).min(1);

const xenaConnectionChallengeSchema = Joi.object({
    displayName: Joi.string().trim().min(1).max(120).required().messages({
        'any.required': 'displayName is required',
    }),
    username: Joi.string().trim().email().max(180).required().messages({
        'any.required': 'username is required',
        'string.email': 'username must be a valid email address',
    }),
    password: Joi.string().min(1).max(4096).required().messages({
        'any.required': 'password is required',
        'string.empty': 'password is required',
    }),
});

const xenaConnectionVerifySchema = Joi.object({
    code: Joi.string().trim().min(1).max(32).required().messages({
        'any.required': 'code is required',
        'string.empty': 'code is required',
    }),
});

const positiveSafeInteger = (field) => Joi.number()
    .integer()
    .min(1)
    .max(Number.MAX_SAFE_INTEGER)
    .messages({
        'number.base': `${field} must be a positive safe integer`,
        'number.integer': `${field} must be a positive safe integer`,
        'number.min': `${field} must be at least 1`,
        'number.max': `${field} must be a safe integer`,
    });

const xenaProductConfigSchema = Joi.object({
    name: Joi.string().trim().min(1).max(180),
    minAmount: positiveSafeInteger('minAmount'),
    maxAmount: positiveSafeInteger('maxAmount'),
    providerUnitPrice: Joi.string().trim().pattern(/^\d+(\.\d+)?$/).messages({
        'string.pattern.base': 'providerUnitPrice must be a positive decimal string',
    }),
    isActive: Joi.boolean(),
}).min(1);

const xenaTargetVerificationSchema = Joi.object({
    targetUid: Joi.string().strict().min(1).max(100).pattern(/^\s*\d{1,50}\s*$/).required().messages({
        'any.required': 'targetUid is required',
        'string.empty': 'targetUid is required',
        'string.pattern.base': 'targetUid must contain 1 to 50 digits only',
    }),
});

const fazerCardsCatalogSyncSchema = Joi.object({
    limit: Joi.number().integer().min(1).max(500).default(100),
    cursor: Joi.string().trim().max(2048).allow('', null),
    category: Joi.string().trim().max(120).allow('', null),
});

const fazerCardsCatalogSyncFamilySchema = Joi.object({
    family: Joi.string().trim().uppercase().valid(
        'TOPUPS',
        'GIFTCARDS',
        'GAME_KEYS',
        'STEAM_TOPUP',
        'STEAM_GIFTS',
        'TELEGRAM',
        'MANUAL_SERVICES'
    ).required(),
    limit: Joi.number().integer().min(1).max(100).default(20),
    cursor: Joi.string().trim().max(2048).allow('', null),
    appid: Joi.alternatives().try(
        Joi.string().trim().max(64),
        Joi.number().integer().positive()
    ).allow('', null),
    gameName: Joi.string().trim().max(200).allow('', null),
});

const fazerCardsCatalogSyncAllSchema = Joi.object({
    families: Joi.array().items(Joi.string().trim().uppercase().valid(
        'TOPUPS',
        'GIFTCARDS',
        'GAME_KEYS',
        'STEAM_TOPUP',
        'STEAM_GIFTS',
        'TELEGRAM',
        'MANUAL_SERVICES'
    )).unique().default([]),
    limit: Joi.number().integer().min(1).max(100).default(20),
    cursor: Joi.string().trim().max(2048).allow('', null),
    cursors: Joi.object().pattern(
        Joi.string().trim().uppercase(),
        Joi.string().trim().max(2048).allow('', null)
    ).default({}),
    limits: Joi.object().pattern(
        Joi.string().trim().uppercase(),
        Joi.number().integer().min(1).max(100)
    ).default({}),
    familyOptions: Joi.object().pattern(
        Joi.string().trim().uppercase(),
        Joi.object({
            limit: Joi.number().integer().min(1).max(100),
            cursor: Joi.string().trim().max(2048).allow('', null),
        })
    ).default({}),
    includeSteamGifts: Joi.boolean().default(false),
});

const fazerCardsCatalogJobStartSchema = Joi.object({
    family: Joi.string().trim().uppercase().valid(
        'TOPUPS', 'GIFTCARDS', 'GAME_KEYS', 'STEAM_TOPUP', 'TELEGRAM', 'MANUAL_SERVICES'
    ).optional(),
    families: Joi.array().items(Joi.string().trim().uppercase().valid(
        'TOPUPS', 'GIFTCARDS', 'GAME_KEYS', 'STEAM_TOPUP', 'TELEGRAM', 'MANUAL_SERVICES'
    )).unique().min(1).optional(),
    limit: Joi.number().integer().min(1).max(100).default(100),
}).xor('family', 'families');

const fazerCardsSteamGiftIndexSearchSchema = Joi.object({
    q: Joi.string().trim().max(120).allow('', null),
    limit: Joi.number().integer().min(1).max(50).default(20),
});

const fazerCardsTopupDryRunSchema = Joi.object({
    productId: objectId().required().messages({
        'any.required': 'productId is required',
    }),
    fields: Joi.object().unknown(true).default({}),
    orderId: Joi.string().trim().max(128).allow('', null),
});

const fazerCardsUnifiedDryRunSchema = Joi.object({
    fields: Joi.object().unknown(true).default({}),
    quantity: Joi.number().integer().min(1).max(1000).default(1),
    orderId: Joi.string().trim().max(128).allow('', null),
});

const fazerCardsCodeDeliveryDryRunSchema = Joi.object({
    productId: objectId().required().messages({
        'any.required': 'productId is required',
    }),
    quantity: Joi.number().integer().min(1).max(1000).default(1),
});

const fazerCardsCodeDeliveryLivePilotSchema = Joi.object({
    productId: objectId().required().messages({
        'any.required': 'productId is required',
    }),
    quantity: Joi.number().integer().min(1).max(1000).default(1),
    confirmRealOrder: Joi.boolean().valid(true).required().messages({
        'any.only': 'confirmRealOrder must be true',
        'any.required': 'confirmRealOrder is required',
    }),
    operatorNote: Joi.string().trim().max(500).allow('', null),
});

const fazerCardsManualDeliveredCodeSchema = Joi.object({
    code: Joi.string().trim().max(4096).allow('', null),
    pin: Joi.string().trim().max(4096).allow('', null),
    serial: Joi.string().trim().max(4096).allow('', null),
    metadata: Joi.object().unknown(true).default({}),
}).or('code', 'pin', 'serial').messages({
    'object.missing': 'code, pin, or serial is required',
});

const fazerCardsManualOrdersQuerySchema = Joi.object({
    ...pagination,
    familyKey: Joi.string().trim().uppercase().valid(
        'TOPUPS',
        'GIFTCARDS',
        'GAME_KEYS',
        'STEAM_TOPUP',
        'TELEGRAM',
        'MANUAL_SERVICES'
    ).allow('', null),
    fulfillmentMode: Joi.string().trim().uppercase().valid(
        'TOPUP_WITH_FIELDS',
        'CODE_DELIVERY',
        'STEAM_TOPUP_WITH_LOGIN',
        'TELEGRAM_STARS_TOPUP',
        'TELEGRAM_PREMIUM',
        'MANUAL_SERVICE',
        'UNKNOWN'
    ).allow('', null),
    status: Joi.string().trim().uppercase().valid(
        'PENDING',
        'PROCESSING',
        'MANUAL_REVIEW',
        'PENDING_MANUAL',
        'PROCESSING_MANUAL',
        'FAILED',
        'COMPLETED'
    ).allow('', null),
    productId: objectId().allow('', null),
    userId: objectId().allow('', null),
    from: Joi.date().iso().allow('', null),
    to: Joi.date().iso().allow('', null),
});

const fazerCardsManualCompleteSchema = Joi.object({
    adminNote: Joi.string().trim().max(1000).allow('', null),
    proof: Joi.string().trim().max(2000).allow('', null),
    deliveredCodes: Joi.array().items(Joi.object({
        code: Joi.string().trim().max(4096).allow('', null),
        pin: Joi.string().trim().max(4096).allow('', null),
        serial: Joi.string().trim().max(4096).allow('', null),
        metadata: Joi.object().unknown(true).default({}),
    }).or('code', 'pin', 'serial')).default([]),
});

const fazerCardsManualFailSchema = Joi.object({
    reason: Joi.string().trim().min(1).max(1000).required(),
    refund: Joi.boolean().default(false),
});

const fazerCardsManualNoteSchema = Joi.object({
    adminNote: Joi.string().trim().max(1000).allow('', null),
    proof: Joi.string().trim().max(2000).allow('', null),
}).or('adminNote', 'proof').messages({
    'object.missing': 'adminNote or proof is required',
});

const fazerCardsBulkLaunchSchema = Joi.object({
    productIds: Joi.array().items(objectId()).min(1).max(500).unique().required(),
    customerPurchaseEnabled: Joi.boolean(),
    isActive: Joi.boolean(),
    visibleInStore: Joi.boolean(),
    status: Joi.string().trim().lowercase().valid('available', 'unavailable'),
    providerExecutionMode: Joi.string().trim().uppercase().valid('AUTO_PROVIDER', 'MANUAL_FULFILLMENT', 'DISABLED'),
    providerExecutionEnabled: Joi.boolean(),
    providerExecutionBlocked: Joi.boolean(),
    providerBlockReason: Joi.string().trim().max(200).allow('', null),
    dryRun: Joi.boolean().default(false),
}).min(2);

const fazerCardsPublishEligibleLaunchSchema = Joi.object({
    familyKey: Joi.string().trim().uppercase().valid(
        'ALL',
        'TOPUPS',
        'GIFTCARDS',
        'GAME_KEYS',
        'TELEGRAM',
        'STEAM_TOPUP',
        'MANUAL_SERVICES',
        'STEAM_GIFTS'
    ).allow('', null),
    providerExecutionMode: Joi.string().trim().uppercase().valid('AUTO_PROVIDER', 'MANUAL_FULFILLMENT').required(),
    dryRun: Joi.boolean().default(false),
    limit: Joi.number().integer().min(1).max(1000).default(500),
});

const fazerCardsProductLaunchSchema = Joi.object({
    customerPurchaseEnabled: Joi.boolean(),
    isActive: Joi.boolean(),
    visibleInStore: Joi.boolean(),
    status: Joi.string().trim().lowercase().valid('available', 'unavailable'),
    providerExecutionMode: Joi.string().trim().uppercase().valid('AUTO_PROVIDER', 'MANUAL_FULFILLMENT', 'DISABLED'),
    providerExecutionEnabled: Joi.boolean(),
    providerExecutionBlocked: Joi.boolean(),
    providerBlockReason: Joi.string().trim().max(200).allow('', null),
}).min(1);

const listFazerCardsProviderProductsQuery = Joi.object({
    ...pagination,
    search: Joi.string().trim().max(200).allow('', null),
    q: Joi.string().trim().max(200).allow('', null),
    query: Joi.string().trim().max(200).allow('', null),
    category: Joi.string().trim().max(120).allow('', null),
    region: Joi.string().trim().max(120).allow('', null),
    available: Joi.boolean(),
    supported: Joi.boolean(),
    blocked: Joi.boolean(),
    imported: Joi.boolean(),
    fulfillmentMode: Joi.string().trim().uppercase().valid(
        'TOPUP_WITH_FIELDS',
        'CODE_DELIVERY',
        'STEAM_GIFT_INVITE',
        'STEAM_TOPUP_WITH_LOGIN',
        'TELEGRAM_STARS_TOPUP',
        'TELEGRAM_PREMIUM',
        'MANUAL_SERVICE',
        'UNKNOWN'
    ),
    familyKey: Joi.string().trim().uppercase().max(80),
    familyKeyExplicit: Joi.boolean(),
    explicitFamily: Joi.boolean(),
    supportLevel: Joi.string().trim().uppercase().max(80),
    blockReason: Joi.string().trim().uppercase().max(120),
});

const fazerCardsProviderProductImportSchema = Joi.object({
    name: Joi.string().trim().min(2).max(200).allow('', null),
    categoryId: Joi.string().trim().max(200).allow('', null),
    category: Joi.string().trim().max(200).allow('', null),
    description: Joi.string().trim().max(5000).allow('', null),
    sellPrice: Joi.number().positive(),
    currency: Joi.string().trim().uppercase().length(3).default('USD'),
    image: Joi.string().trim().max(2048).allow('', null),
    markupType: Joi.string().trim().lowercase().valid('percentage', 'fixed'),
    markupValue: Joi.number().min(0),
    syncPriceFromProvider: Joi.boolean().default(true),
    syncNameFromProvider: Joi.boolean().default(false),
    syncAvailabilityFromProvider: Joi.boolean().default(true),
    updateExisting: Joi.boolean().default(false),
});

const createCurrencySchema = Joi.object({
    code: Joi.string().trim().uppercase().length(3).pattern(/^[A-Z]{3}$/).required().messages({
        'any.required': 'Currency code is required',
        'string.length': 'Currency code must be exactly 3 letters (e.g. USD, SAR)',
        'string.pattern.base': 'Currency code must be a 3-letter ISO 4217 code',
    }),
    name: Joi.string().trim().min(1).max(64).required().messages({
        'any.required': 'Currency name is required',
    }),
    symbol: Joi.string().trim().min(1).max(8).required().messages({
        'any.required': 'Currency symbol is required',
    }),
    platformRate: Joi.number().positive().required().messages({
        'any.required': 'platformRate is required',
    }),
    depositRate: Joi.number().positive(),
    purchaseRate: Joi.number().positive(),
    marketRate: Joi.number().positive().allow(null),
    markupPercentage: Joi.number().min(0).default(0),
    isActive: Joi.boolean().default(true),
});

// ─── Deposit schemas ──────────────────────────────────────────────────────────

const updateDepositSchema = Joi.object({
    requestedAmount: Joi.number().positive(),
}).min(1).messages({
    'object.min': 'At least one field must be provided for update',
});

const reviewDepositSchema = Joi.object({
    status: Joi.string().valid('APPROVED', 'REJECTED').required().messages({
        'any.required': 'status is required',
        'any.only': 'status must be APPROVED or REJECTED',
    }),
    adminNotes: Joi.string().trim().max(500).optional().allow('', null).messages({
        'string.max': 'adminNotes cannot exceed 500 characters',
    }),
});

// ─── Settings schema ──────────────────────────────────────────────────────────

const updateSettingSchema = Joi.object({
    value: Joi.alternatives().try(
        Joi.string(),
        Joi.number(),
        Joi.boolean(),
        Joi.array(),
        Joi.object()
    ).required().messages({ 'any.required': 'Setting value is required' }),
});

// ─── Deposit admin schema ─────────────────────────────────────────────────────

const approveDepositSchema = Joi.object({
    amount: Joi.number().positive().max(1_000_000).optional(),
    currency: Joi.string().trim().uppercase().pattern(/^[A-Z]{3}$/).optional(),
    adminNotes: Joi.string().trim().max(500).optional().allow('', null),
});

// ─── Debt Adjustment schema ──────────────────────────────────────────────────

const debtAdjustmentSchema = Joi.object({
    percentage: Joi.number().positive().max(100).required().messages({
        'number.positive': 'Percentage must be a positive number',
        'number.max': 'Percentage cannot exceed 100',
        'any.required': 'Percentage is required',
    }),
    reason: Joi.string().trim().min(3).max(255).optional().messages({
        'string.min': 'Reason must be at least 3 characters',
    }),
});

// ─── Exports ──────────────────────────────────────────────────────────────────

module.exports = {
    validateBody,
    validateQuery,
    schemas: {
        // Users
        updateUser: updateUserSchema,
        listUsersQuery,
        createSupervisor: createSupervisorSchema,
        listSupervisorLogsQuery,
        listEligibleSupervisorUsersQuery,
        updateUserRole: updateUserRoleSchema,
        updateSupervisorPermissions: updateSupervisorPermissionsSchema,
        updateUserCurrency: updateUserCurrencySchema,
        updateIdentityVerification: updateIdentityVerificationSchema,
        updateCreditLimit: updateCreditLimitSchema,
        updateUserGroup: updateUserGroupSchema,
        resetUserPassword: resetUserPasswordSchema,
        userReason: userReasonSchema,
        updateUserAvatar: updateUserAvatarSchema,
        // Providers
        createProvider: createProviderSchema,
        updateProvider: updateProviderSchema,
        xenaConnectionChallenge: xenaConnectionChallengeSchema,
        xenaConnectionVerify: xenaConnectionVerifySchema,
        xenaProductConfig: xenaProductConfigSchema,
        xenaTargetVerification: xenaTargetVerificationSchema,
        fazerCardsCatalogSync: fazerCardsCatalogSyncSchema,
        fazerCardsCatalogSyncFamily: fazerCardsCatalogSyncFamilySchema,
        fazerCardsCatalogSyncAll: fazerCardsCatalogSyncAllSchema,
        fazerCardsCatalogJobStart: fazerCardsCatalogJobStartSchema,
        fazerCardsSteamGiftIndexSearch: fazerCardsSteamGiftIndexSearchSchema,
        fazerCardsTopupDryRun: fazerCardsTopupDryRunSchema,
        fazerCardsUnifiedDryRun: fazerCardsUnifiedDryRunSchema,
        fazerCardsCodeDeliveryDryRun: fazerCardsCodeDeliveryDryRunSchema,
        fazerCardsCodeDeliveryLivePilot: fazerCardsCodeDeliveryLivePilotSchema,
        fazerCardsManualDeliveredCode: fazerCardsManualDeliveredCodeSchema,
        fazerCardsManualOrdersQuery: fazerCardsManualOrdersQuerySchema,
        fazerCardsManualComplete: fazerCardsManualCompleteSchema,
        fazerCardsManualFail: fazerCardsManualFailSchema,
        fazerCardsManualNote: fazerCardsManualNoteSchema,
        fazerCardsBulkLaunch: fazerCardsBulkLaunchSchema,
        fazerCardsPublishEligibleLaunch: fazerCardsPublishEligibleLaunchSchema,
        fazerCardsProductLaunch: fazerCardsProductLaunchSchema,
        fazerCardsProviderProductImport: fazerCardsProviderProductImportSchema,
        fazerCardsCatalogIdentity: Joi.object({
            category: Joi.string().trim().max(120).required(),
            familyKey: Joi.string().trim().uppercase().max(80).required(),
        }),
        fazerCardsCatalogProduct: fazerCardsProviderProductImportSchema.fork(['updateExisting'], s => s.forbidden()).keys({
            currency: Joi.string().trim().uppercase().length(3),
            productId: objectId(), minQty: Joi.number().integer().min(1).required(),
            maxQty: Joi.number().integer().min(Joi.ref('minQty')).required(),
            displayOrder: Joi.number().integer().min(0).default(0),
            isActive: Joi.boolean().required(), visibleInStore: Joi.boolean().required(), isPaused: Joi.boolean().required(),
            customerPurchaseEnabled: Joi.boolean().required(), providerExecutionEnabled: Joi.boolean().required(),
            providerExecutionMode: Joi.when('providerExecutionEnabled', {
                is: true, then: Joi.string().valid('AUTO_PROVIDER').required(),
                otherwise: Joi.string().valid('DISABLED', 'MANUAL_FULFILLMENT').required(),
            }),
            orderFields: Joi.array().max(100).unique('key').items(Joi.object({
                id: Joi.string().max(150), key: Joi.string().pattern(/^[a-z][a-z0-9_]*$/).max(100).required(),
                label: Joi.string().max(200).required(), isActive: Joi.boolean(), required: Joi.boolean(),
                type: Joi.string().required(), options: Joi.array().items(Joi.string().max(500)).max(200),
                min: Joi.number().allow(null), max: Joi.number().allow(null), sortOrder: Joi.number(),
                placeholder: Joi.string().max(500).allow('', null),
            })),
        }),
        listFazerCardsProviderProductsQuery,
        // Orders
        listOrdersQuery,
        updateOrderStatus: updateOrderStatusSchema,
        // Wallet
        walletAdjustment: walletAdjustmentSchema,
        listAdminWalletAdjustmentsQuery,
        walletSetBalance: walletSetBalanceSchema,
        // Groups
        createGroup: createGroupSchema,
        updateGroup: updateGroupSchema,
        // Currency
        updateCurrency: updateCurrencySchema,
        createCurrency: createCurrencySchema,
        // Deposits
        updateDeposit: updateDepositSchema,
        reviewDeposit: reviewDepositSchema,
        // Settings
        updateSetting: updateSettingSchema,
        // Deposits approval
        approveDeposit: approveDepositSchema,
        // Debt Adjustment
        debtAdjustment: debtAdjustmentSchema,
    },
};
