'use strict';

/**
 * auth.routes.js
 *
 * Public authentication routes:
 *   POST  /api/auth/register
 *   POST  /api/auth/login
 *   GET   /api/auth/verify-email?token=…
 *   POST  /api/auth/resend-verification
 *   GET   /api/auth/google                  → Passport redirect to Google
 *   GET   /api/auth/google/callback         → Passport OAuth callback
 */

const { Router } = require('express');
const passport = require('../../config/google.strategy');
const authController = require('./auth.controller');
const {
    registerValidation,
    loginValidation,
    enable2FAValidation,
    disable2FAValidation,
    verify2FAValidation,
    googleCompleteProfileValidation,
} = require('./auth.validation');
const validate = require('../../shared/middlewares/validate');
const authenticate = require('../../shared/middlewares/authenticate');
const { body } = require('express-validator');
const config = require('../../config/config');
const { authLimiter } = require('../../shared/middlewares/rateLimiter');

const passwordReset = require('./passwordReset.service');
const catchAsync = require('../../shared/utils/catchAsync');
const { sendSuccess } = require('../../shared/utils/apiResponse');

const router = Router();

// ── Guard middleware: return 503 when Google credentials are not configured ───
const requireGoogleConfig = (req, res, next) => {
    if (!config.google.clientId || !config.google.clientSecret) {
        return res.status(503).json({
            success: false,
            message: 'Google OAuth is not configured on this server. ' +
                'Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in your .env.',
        });
    }
    next();
};

// ─── Email / Password ─────────────────────────────────────────────────────────

/**
 * @route  POST /api/auth/register
 * @desc   Create a new customer account + send verification email
 * @access Public
 */
router.post('/register', authLimiter, registerValidation, validate, authController.register);

/**
 * @route  POST /api/auth/login
 * @desc   Authenticate user and get JWT
 * @access Public
 */
router.post('/login', authLimiter, loginValidation, validate, authController.login);
const resetEmail = () => body('email').isString().bail().trim().isEmail().normalizeEmail();
router.post('/forgot-password', authLimiter, resetEmail(), validate, catchAsync(async (req, res) => {
    await passwordReset.requestCode(req.body.email);
    sendSuccess(res, null, 'If the account is eligible, a recovery code will be sent.');
}));
router.post('/reset-password', authLimiter, resetEmail(),
    body('recoveryToken').isString().bail().matches(/^\d{6}$/),
    body('password').isString().bail().isLength({ min: 8 }).matches(/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)/)
        .custom(value => Buffer.byteLength(value, 'utf8') <= 72),
    validate, catchAsync(async (req, res) => {
        await passwordReset.resetPassword(req.body.email, req.body.recoveryToken, req.body.password);
        sendSuccess(res, null, 'Password updated.');
    }));
router.post('/2fa/generate', authLimiter, authenticate, authController.generate2FASecret);
router.post('/2fa/enable', authenticate, enable2FAValidation, validate, authController.enable2FA);
router.post('/2fa/disable', authenticate, disable2FAValidation, validate, authController.disable2FA);
router.post('/verify-2fa', authLimiter, verify2FAValidation, validate, authController.verify2FA);
router.patch(
    '/google/complete-profile',
    authenticate,
    googleCompleteProfileValidation,
    validate,
    authController.completeGoogleProfile
);

router.post(
    '/google/exchange-code',
    authLimiter,
    [
        body('code')
            .trim()
            .notEmpty().withMessage('code is required')
            .matches(/^[a-f0-9]{64}$/i).withMessage('code is invalid'),
    ],
    validate,
    authController.exchangeGoogleCode
);

// ─── Email Verification ───────────────────────────────────────────────────────

/**
 * @route  GET /api/auth/verify-email?token=RAW_TOKEN
 * @desc   Verify email address via link in email
 * @access Public (token-gated)
 */
router.get('/verify-email', authController.verifyEmail);

/**
 * @route  POST /api/auth/resend-verification
 * @desc   Re-send verification email
 * @access Public
 * @note   Apply express-rate-limit in production (e.g. 3 requests / hour)
 */
router.post(
    '/resend-verification',
    authLimiter,
    [
        body('email')
            .isEmail().withMessage('A valid email address is required.')
            .normalizeEmail(),
    ],
    validate,
    authController.resendVerification
);

// ─── Google OAuth ─────────────────────────────────────────────────────────────

/**
 * @route  GET /api/auth/google
 * @desc   Redirect user to Google consent screen
 * @access Public
 */
router.get(
    '/google',
    requireGoogleConfig,
    passport.authenticate('google', {
        scope: ['profile', 'email'],
        session: false,
    })
);

/**
 * @route  GET /api/auth/google/callback
 * @desc   Google calls this after authentication
 * @access Public (OAuth callback)
 */
router.get(
    '/google/callback',
    requireGoogleConfig,
    passport.authenticate('google', {
        session: false,
        failureRedirect: '/api/auth/google/failure',
    }),
    authController.googleCallback
);

/**
 * @route  GET /api/auth/google/failure
 * @desc   Generic fallback when Google OAuth fails
 * @access Public
 */
router.get('/google/failure', (req, res) => {
    res.status(401).json({
        success: false,
        message: 'Google authentication failed. Please try again.',
    });
});

module.exports = router;
