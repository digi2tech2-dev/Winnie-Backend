'use strict';

const announcementService = require('./announcement.service');
const catchAsync = require('../../shared/utils/catchAsync');
const { sendSuccess, sendCreated } = require('../../shared/utils/apiResponse');

const listPublic = catchAsync(async (req, res) => {
    const result = await announcementService.listPublic({ type: req.query.type, limit: req.query.limit });
    sendSuccess(res, result, 'Offers and news retrieved.');
});

const listAdmin = catchAsync(async (req, res) => {
    const result = await announcementService.listAdmin({ type: req.query.type });
    sendSuccess(res, result, 'Offers and news retrieved.');
});

const create = catchAsync(async (req, res) => {
    const announcement = await announcementService.create(req.body, req.user?._id);
    sendCreated(res, { announcement }, 'Announcement created.');
});

const update = catchAsync(async (req, res) => {
    const announcement = await announcementService.update(req.params.id, req.body, req.user?._id);
    sendSuccess(res, { announcement }, 'Announcement updated.');
});

const remove = catchAsync(async (req, res) => {
    await announcementService.remove(req.params.id, req.user?._id);
    sendSuccess(res, null, 'Announcement deleted.');
});

module.exports = { listPublic, listAdmin, create, update, remove };
