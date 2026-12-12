'use strict';

const { Router } = require('express');
const controller = require('./announcement.controller');
const {
    listPublicValidation,
    listAdminValidation,
    createValidation,
    updateValidation,
    idValidation,
} = require('./announcement.validation');
const validate = require('../../shared/middlewares/validate');
const authenticate = require('../../shared/middlewares/authenticate');
const authorize = require('../../shared/middlewares/authorize');

const publicRouter = Router();
const adminRouter = Router();

// GET /api/public/announcements?type=offer|news
publicRouter.get('/announcements', listPublicValidation, validate, controller.listPublic);

// /api/admin/announcements — ADMIN only, like the other admin content routes.
adminRouter.use('/announcements', authenticate, authorize('ADMIN'));
adminRouter.get('/announcements', listAdminValidation, validate, controller.listAdmin);
adminRouter.post('/announcements', createValidation, validate, controller.create);
adminRouter.patch('/announcements/:id', updateValidation, validate, controller.update);
adminRouter.delete('/announcements/:id', idValidation, validate, controller.remove);

module.exports = { publicRouter, adminRouter };
