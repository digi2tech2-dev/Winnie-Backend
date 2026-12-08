'use strict';

const mongoose = require('mongoose');

const schema = new mongoose.Schema({
    _id: String,
    category: { type: String, required: true },
    familyKey: { type: String, required: true },
    name: { type: String, required: true },
    offerCount: { type: Number, required: true },
}, { timestamps: true, versionKey: false });

module.exports = mongoose.model('FazerCardsRetrievedCatalog', schema);
