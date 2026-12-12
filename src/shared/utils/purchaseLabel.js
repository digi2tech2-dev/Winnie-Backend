'use strict';

/**
 * WEB-013 — a clear, honest name for what the customer bought.
 *
 * Many products are named only by their value ("500 AED", "(EU) - 50 EUR"),
 * which on its own does not say what was sold. Wherever the purchase is shown
 * outside the catalogue (Tamara checkout, wallet ledger, order history) we put
 * the category name in front, e.g. "Amazon (AE) - 500 AED". Product names
 * themselves are never changed. This module never throws: on any problem it
 * falls back to the plain product name.
 */

const mongoose = require('mongoose');

const normalize = (value) => String(value ?? '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

const buildPurchaseLabel = (productName, categoryName) => {
    const name = String(productName ?? '').trim();
    const category = String(categoryName ?? '').trim();
    if (!category) return name;
    if (!name) return category;
    const normalizedName = normalize(name);
    const normalizedCategory = normalize(category);
    // The product name already says what it is ("App Store & iTunes (AE) - 100 AED").
    if (!normalizedCategory || normalizedName.includes(normalizedCategory)) return name;
    // ...or carries the category's brand word ("PUBG Mobile (Auto) - 1800 UC" in "PUBG").
    const brand = normalizedCategory.split(' ')[0];
    if (brand.length >= 3 && normalizedName.split(' ').includes(brand)) return name;
    // "Fortnite (EU)" + "(EU) - 50 EUR" -> "Fortnite (EU) - 50 EUR", not "(EU)" twice.
    const region = name.match(/^\(([^)]+)\)\s*-?\s*/);
    if (region && category.toLowerCase().includes(`(${region[1].toLowerCase()})`)) {
        const rest = name.slice(region[0].length).trim();
        if (rest) return `${category} - ${rest}`;
    }
    return `${category} - ${name}`;
};

const categoryIdOf = (product) => {
    const raw = product?.category;
    if (!raw) return null;
    const id = typeof raw === 'object' && raw._id ? raw._id : raw;
    return mongoose.Types.ObjectId.isValid(String(id)) ? String(id) : null;
};

/**
 * Returns Map(productId -> label) for the given products, using one category lookup.
 */
const loadPurchaseLabels = async (products = [], { session = null } = {}) => {
    const list = (Array.isArray(products) ? products : []).filter((product) => product && product._id);
    const labels = new Map(list.map((product) => [String(product._id), String(product.name ?? '').trim()]));
    try {
        const ids = [...new Set(list.map(categoryIdOf).filter(Boolean))];
        if (!ids.length) return labels;
        // Required lazily so this helper stays usable in isolation.
        const { Category } = require('../../modules/categories/category.model');
        let query = Category.find({ _id: { $in: ids } }).select('name').lean();
        if (session) query = query.session(session);
        const categories = await query;
        const names = new Map(categories.map((category) => [String(category._id), category.name]));
        for (const product of list) {
            const categoryName = names.get(categoryIdOf(product));
            labels.set(String(product._id), buildPurchaseLabel(product.name, categoryName));
        }
    } catch (error) {
        console.warn('[PurchaseLabel] Falling back to product names:', error.message);
    }
    return labels;
};

const loadPurchaseLabel = async (product, options) => {
    if (!product?._id) return String(product?.name ?? '').trim();
    const labels = await loadPurchaseLabels([product], options);
    return labels.get(String(product._id)) || String(product.name ?? '').trim();
};

/**
 * Adds `purchaseLabel` next to `name` on populated `productId` objects (plain orders).
 */
const attachPurchaseLabels = async (orders = []) => {
    const list = Array.isArray(orders) ? orders : [orders];
    const products = list.map((order) => order?.productId).filter((product) => product && typeof product === 'object' && product._id);
    if (!products.length) return orders;
    const labels = await loadPurchaseLabels(products);
    for (const product of products) {
        const label = labels.get(String(product._id));
        if (label) product.purchaseLabel = label;
    }
    return orders;
};

module.exports = { buildPurchaseLabel, loadPurchaseLabels, loadPurchaseLabel, attachPurchaseLabels };
