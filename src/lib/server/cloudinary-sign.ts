import 'server-only';

const ALLOWED_SIGN_KEYS = new Set(['timestamp', 'folder', 'upload_preset', 'auto_tagging', 'public_id']);
const ALLOWED_FOLDERS = new Set(['portfolio', 'portfolio/share-ogp']);
const SAFE_PUBLIC_ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;

export function validateCloudinarySignParams(raw: unknown): {
    valid: boolean;
    params?: Record<string, string | number>;
    error?: string;
} {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return { valid: false, error: 'Invalid paramsToSign' };
    }

    const input = raw as Record<string, unknown>;
    const sanitized: Record<string, string | number> = {};

    for (const [key, value] of Object.entries(input)) {
        if (!ALLOWED_SIGN_KEYS.has(key)) {
            return { valid: false, error: `Disallowed parameter: ${key}` };
        }

        if (key === 'timestamp') {
            const ts = Number(value);
            const nowSec = Math.floor(Date.now() / 1000);
            if (!Number.isFinite(ts) || Math.abs(nowSec - ts) > 600) {
                return { valid: false, error: 'Invalid or expired timestamp' };
            }
            sanitized.timestamp = Math.floor(ts);
            continue;
        }

        if (typeof value !== 'string') {
            return { valid: false, error: `Invalid value for ${key}` };
        }

        if (key === 'folder') {
            if (!ALLOWED_FOLDERS.has(value)) {
                return { valid: false, error: 'Disallowed upload folder' };
            }
            sanitized.folder = value;
            continue;
        }

        if (key === 'upload_preset') {
            const expectedPreset = process.env.NEXT_PUBLIC_CLOUDINARY_UPLOAD_PRESET || 'next-portfolio';
            if (value !== expectedPreset) {
                return { valid: false, error: 'Disallowed upload preset' };
            }
            sanitized.upload_preset = value;
            continue;
        }

        if (key === 'auto_tagging') {
            const ratio = Number(value);
            if (!Number.isFinite(ratio) || ratio < 0 || ratio > 1) {
                return { valid: false, error: 'Invalid auto_tagging value' };
            }
            sanitized.auto_tagging = value;
            continue;
        }

        if (key === 'public_id') {
            if (!SAFE_PUBLIC_ID_REGEX.test(value)) {
                return { valid: false, error: 'Invalid public_id format' };
            }
            sanitized.public_id = value;
        }
    }

    if (sanitized.timestamp === undefined) {
        return { valid: false, error: 'timestamp is required' };
    }

    return { valid: true, params: sanitized };
}

export function sanitizeUploadFileName(fileName: string): string {
    const base = fileName.replace(/\\/g, '/').split('/').pop() || 'upload.jpg';
    const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
    return cleaned || 'upload.jpg';
}

export function isAllowedImageMime(mime?: string | null): boolean {
    if (!mime) return false;
    return [
        'image/jpeg',
        'image/jpg',
        'image/png',
        'image/webp',
        'image/heic',
        'image/heif',
        'image/gif',
        'image/avif',
    ].includes(mime.toLowerCase());
}
