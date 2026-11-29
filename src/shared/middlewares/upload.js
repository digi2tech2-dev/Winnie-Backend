'use strict';

/**
 * upload.js — Centralized Multer middleware factory for file uploads.
 *
 * Creates category-specific upload instances that store files to:
 *   /uploads/<category>/<timestamp>-<random>.<ext>
 *
 * Supported categories: avatars, products, categories, payments, deposits
 *
 * Usage:
 *   const { createUpload } = require('../../shared/middlewares/upload');
 *   const avatarUpload = createUpload('avatars');
 *   router.patch('/me/avatar', avatarUpload.single('avatar'), handler);
 *
 * Legacy default export (backward-compatible for deposits):
 *   const upload = require('../../shared/middlewares/upload');
 *   router.post('/deposits', upload.single('screenshotProof'), handler);
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const multer = require('multer');
const { BusinessRuleError } = require('../errors/AppError');

// ── Constants ─────────────────────────────────────────────────────────────────

const UPLOADS_ROOT = path.join(__dirname, '..', '..', '..', 'uploads');

/** Max file size: 20 MB */
const MAX_FILE_SIZE = 20 * 1024 * 1024;

/**
 * Allowed MIME types for image uploads.
 * Deposits additionally allow PDFs (receipts).
 */
const IMAGE_MIME_TYPES = new Set([
    'image/jpeg',
    'image/png',
    'image/webp',
    'image/gif',
    'image/bmp',
]);

const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp']);
const BLOCKED_MIME_TYPES = new Set(['image/svg+xml']);
const BLOCKED_EXTENSIONS = new Set(['.svg']);

const FILE_SIGNATURE_BYTES = 16;
const FILE_TYPES = Object.freeze({
    jpeg: { mime: 'image/jpeg', extensions: new Set(['.jpg', '.jpeg']) },
    png: { mime: 'image/png', extensions: new Set(['.png']) },
    webp: { mime: 'image/webp', extensions: new Set(['.webp']) },
    gif: { mime: 'image/gif', extensions: new Set(['.gif']) },
    bmp: { mime: 'image/bmp', extensions: new Set(['.bmp']) },
    pdf: { mime: 'application/pdf', extensions: new Set(['.pdf']) },
});

/** Deposits also accept PDFs */
const DEPOSIT_MIME_TYPES = new Set([...IMAGE_MIME_TYPES, 'application/pdf']);
const DEPOSIT_EXTENSIONS = new Set([...IMAGE_EXTENSIONS, '.pdf']);

const getUploadedFiles = (req) => {
    const files = [];
    if (req.file) files.push(req.file);
    if (Array.isArray(req.files)) files.push(...req.files);
    if (req.files && !Array.isArray(req.files) && typeof req.files === 'object') {
        files.push(...Object.values(req.files).flat());
    }

    return [...new Map(files
        .filter((file) => file?.path)
        .map((file) => [file.path, file]))
        .values()];
};

const readFileSignature = async (filePath) => {
    const handle = await fs.promises.open(filePath, 'r');
    try {
        const buffer = Buffer.alloc(FILE_SIGNATURE_BYTES);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        return buffer.subarray(0, bytesRead);
    } finally {
        await handle.close();
    }
};

const isPrefix = (buffer, bytes) => (
    buffer.length >= bytes.length && bytes.every((byte, index) => buffer[index] === byte)
);

const detectFileType = (buffer) => {
    if (isPrefix(buffer, [0xff, 0xd8, 0xff])) return 'jpeg';
    if (isPrefix(buffer, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'png';
    if (buffer.length >= 12
        && buffer.subarray(0, 4).toString('ascii') === 'RIFF'
        && buffer.subarray(8, 12).toString('ascii') === 'WEBP') return 'webp';
    if (buffer.length >= 6 && ['GIF87a', 'GIF89a'].includes(buffer.subarray(0, 6).toString('ascii'))) return 'gif';
    if (isPrefix(buffer, [0x42, 0x4d])) return 'bmp';
    if (buffer.subarray(0, 5).toString('ascii') === '%PDF-') return 'pdf';
    return null;
};

const cleanupUploadedFiles = async (req) => {
    await Promise.all(getUploadedFiles(req).map(async (file) => {
        try {
            await fs.promises.unlink(file.path);
        } catch (error) {
            if (error.code !== 'ENOENT') {
                console.warn('[UPLOAD_CLEANUP_FAILED]', error.code || error.message);
            }
        }
    }));
};

/**
 * Validate bytes after Multer writes the file. Client MIME values and filenames
 * are attacker-controlled, so neither is a safe content-type check by itself.
 */
const validateUploadedFiles = (req, _res, next) => {
    void (async () => {
        const files = getUploadedFiles(req);
        for (const file of files) {
            const signature = await readFileSignature(file.path);
            const detectedType = detectFileType(signature);
            const expectedExtension = path.extname(file.originalname || file.filename).toLowerCase();
            const detectedDefinition = detectedType ? FILE_TYPES[detectedType] : null;

            if (!detectedDefinition
                || detectedDefinition.mime !== file.mimetype
                || !detectedDefinition.extensions.has(expectedExtension)) {
                throw new BusinessRuleError(
                    'Uploaded file content does not match its declared file type.',
                    'UPLOAD_CONTENT_TYPE_MISMATCH'
                );
            }

            // Downstream metadata must describe verified content, not client input.
            file.mimetype = detectedDefinition.mime;
        }
        next();
    })().catch(async (error) => {
        await cleanupUploadedFiles(req);
        next(error);
    });
};

// ── Factory ───────────────────────────────────────────────────────────────────

/**
 * Create a configured multer instance for a specific upload category.
 *
 * @param {'avatars'|'products'|'categories'|'payments'|'deposits'} category
 * @returns {multer.Multer} A multer instance ready to use as middleware
 */
const createUpload = (category, options = {}) => {
    const uploadDir = path.join(UPLOADS_ROOT, category);

    // Ensure directory exists
    fs.mkdirSync(uploadDir, { recursive: true });

    // Storage: disk with collision-proof filenames
    const storage = multer.diskStorage({
        destination: (_req, _file, cb) => cb(null, uploadDir),
        filename: (_req, file, cb) => {
            const timestamp = Date.now();
            const random = crypto.randomBytes(8).toString('hex');
            const ext = path.extname(file.originalname).toLowerCase();
            cb(null, `${timestamp}-${random}${ext}`);
        },
    });

    // File filter: deposits allow PDFs, everything else is images-only
    const isDeposit = category === 'deposits';
    const allowedMimes = options.allowedMimes || (isDeposit ? DEPOSIT_MIME_TYPES : IMAGE_MIME_TYPES);
    const allowedExts = options.allowedExts || (isDeposit ? DEPOSIT_EXTENSIONS : IMAGE_EXTENSIONS);
    const acceptedLabel = options.acceptedLabel || (isDeposit
        ? 'JPG, JPEG, PNG, WebP, GIF, BMP, and PDF'
        : 'JPG, JPEG, PNG, WebP, GIF, and BMP');
    const maxFileSize = options.maxFileSize || MAX_FILE_SIZE;
    const maxFiles = Math.max(parseInt(options.maxFiles, 10) || 1, 1);

    const fileFilter = (_req, file, cb) => {
        const ext = path.extname(file.originalname).toLowerCase();
        if (BLOCKED_MIME_TYPES.has(file.mimetype) || BLOCKED_EXTENSIONS.has(ext)) {
            return cb(
                new BusinessRuleError(
                    'SVG uploads are not accepted. Please upload JPG, JPEG, PNG, WebP, GIF, BMP, or PDF where allowed.',
                    'INVALID_FILE_TYPE'
                )
            );
        }

        const mimeOk = allowedMimes.has(file.mimetype);
        const extOk = allowedExts.has(ext);

        if (!mimeOk || !extOk) {
            return cb(
                new BusinessRuleError(
                    `Only ${acceptedLabel} files are accepted.`,
                    'INVALID_FILE_TYPE'
                )
            );
        }
        cb(null, true);
    };

    return multer({
        storage,
        fileFilter,
        limits: {
            fileSize: maxFileSize,
            files: maxFiles,
        },
    });
};

// ── Exports ───────────────────────────────────────────────────────────────────

// Factory for creating category-specific uploaders
module.exports = createUpload('deposits');   // backward-compatible default
module.exports.createUpload = createUpload;
module.exports.cleanupUploadedFiles = cleanupUploadedFiles;
module.exports.detectFileType = detectFileType;
module.exports.validateUploadedFiles = validateUploadedFiles;
