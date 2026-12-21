import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { Env, PhotoData } from './types';
import { verifyFirebaseToken, isWorkerAdmin } from './auth';
import { batchSavePhotos } from './firestore';
import { syncPhotosToAlgolia } from './algolia';
import { PhotoCounter } from './counter';

export { PhotoCounter };

const app = new Hono<{ Bindings: Env }>();

const ALLOWED_SIGN_KEYS = new Set(['timestamp', 'folder', 'upload_preset', 'auto_tagging', 'public_id']);
const ALLOWED_FOLDERS = new Set(['portfolio', 'portfolio/share-ogp']);
const SAFE_PUBLIC_ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;
const ALLOWED_IMAGE_MIMES = new Set([
	'image/jpeg',
	'image/jpg',
	'image/png',
	'image/webp',
	'image/heic',
	'image/heif',
	'image/gif',
	'image/avif',
]);

function isSafeStorageKey(key: string): boolean {
	if (!key || key.length > 512) return false;
	if (key.startsWith('/') || key.includes('..') || key.includes('\\') || key.includes('\0')) return false;
	return true;
}

function sanitizeDownloadFilename(raw: string): string {
	const name = raw.split('/').pop() || 'file';
	return name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120) || 'file';
}

// CORS
app.use('/*', cors({
	origin: (origin, c) => {
		const allowed = c.env.ALLOWED_ORIGIN || 'https://next-portfolio-lime-one.vercel.app';
		if (!origin) return '';
		return origin === allowed ? allowed : '';
	},
	allowHeaders: ['Content-Type', 'Authorization'],
	allowMethods: ['GET', 'POST', 'OPTIONS'],
	exposeHeaders: ['Content-Length'],
	maxAge: 600,
	credentials: true,
}));

app.get('/', (c) => {
	return c.text('Next Portfolio Worker API is running.');
});

// 🧠 Short-term Memory (KV): Recent Works Cache
app.get('/api/recent-works', async (c) => {
	const cacheKey = 'recent-works';
	const cached = await c.env.PORTFOLIO_CACHE.get(cacheKey);

	if (cached) {
		return c.newResponse(cached, 200, {
			'Content-Type': 'application/json',
			'X-Cache-Status': 'HIT'
		});
	}

	// Cache Miss: Client should fetch from Firestore and call /api/recent-works/update
	return c.json({
		success: false,
		error: 'Cache miss. Client should fetch from Firestore and update cache.'
	}, 404, {
		'X-Cache-Status': 'MISS'
	});
});

app.post('/api/recent-works/update', async (c) => {
	try {
		const authHeader = c.req.header('Authorization');
		if (!authHeader?.startsWith('Bearer ')) return c.json({ error: 'Unauthorized' }, 401);

		const idToken = authHeader.split(' ')[1];
		const decoded = await verifyFirebaseToken(idToken);
		if (!decoded) return c.json({ error: 'Invalid token' }, 401);

		const isAdmin = await isWorkerAdmin(c.env, decoded);
		if (!isAdmin) return c.json({ error: 'Forbidden' }, 403);

		const body = await c.req.json();
		// Update Cache (TTL: 1 hour)
		await c.env.PORTFOLIO_CACHE.put('recent-works', JSON.stringify(body), { expirationTtl: 3600 });
		return c.json({ success: true });
	} catch (e: any) {
		return c.json({ error: e.message }, 500);
	}
});

// 🧠 Long-term Memory (Durable Objects): Like Counter
app.all('/api/photos/:id/like', async (c) => {
	const id = c.req.param('id');
	const doId = c.env.PHOTO_COUNTER.idFromName(id);
	const stub = c.env.PHOTO_COUNTER.get(doId);
	return stub.fetch(c.req.raw);
});

app.all('/api/photos/:id/likes', async (c) => {
	const id = c.req.param('id');
	const doId = c.env.PHOTO_COUNTER.idFromName(id);
	const stub = c.env.PHOTO_COUNTER.get(doId);
	return stub.fetch(c.req.raw);
});

app.post('/api/save-photos', async (c) => {
	try {
		const authHeader = c.req.header('Authorization');
		if (!authHeader?.startsWith('Bearer ')) {
			return c.json({ success: false, error: 'Unauthorized' }, 401);
		}

		const idToken = authHeader.split(' ')[1];
		const decoded = await verifyFirebaseToken(idToken);
		if (!decoded) {
			return c.json({ success: false, error: 'Invalid token' }, 401);
		}

		const isAdmin = await isWorkerAdmin(c.env, decoded);
		if (!isAdmin) {
			return c.json({ success: false, error: 'Forbidden' }, 403);
		}

		const body = await c.req.json<{ photos: PhotoData[] }>();
		const photos = body.photos;

		if (!Array.isArray(photos) || photos.length === 0) {
			return c.json({ success: true, count: 0 });
		}
		if (photos.length > 50) {
			return c.json({ success: false, error: 'Too many photos in one batch' }, 400);
		}
		for (const p of photos) {
			if (!p?.url || typeof p.url !== 'string' || !p.url.startsWith('https://res.cloudinary.com/')) {
				return c.json({ success: false, error: 'Invalid image URL source' }, 400);
			}
			if (!p?.publicId || typeof p.publicId !== 'string') {
				return c.json({ success: false, error: 'Invalid publicId' }, 400);
			}
		}

		const uploaderId = decoded.uid;
		const photoIds = await batchSavePhotos(c.env, uploaderId, null, photos);

		// Sync to Algolia
		const algoliaObjects = photos.map((p, i) => ({
			id: photoIds[i],
			...p,
			objectID: photoIds[i],
			createdAt: new Date().toISOString(),
			_geoloc: (p.latitude && p.longitude) ? { lat: p.latitude, lng: p.longitude } : undefined
		}));

		c.executionCtx.waitUntil(syncPhotosToAlgolia(c.env, algoliaObjects));

		return c.json({ success: true, count: photos.length, ids: photoIds });

	} catch (error: any) {
		console.error('Worker Error:', error);
		return c.json({ success: false, error: error.message }, 500);
	}
});

app.post('/api/sign-upload', async (c) => {
	try {
		const authHeader = c.req.header('Authorization');
		if (!authHeader?.startsWith('Bearer ')) {
			return c.json({ success: false, error: 'Unauthorized' }, 401);
		}

		const idToken = authHeader.split(' ')[1];
		const decoded = await verifyFirebaseToken(idToken);
		if (!decoded) {
			return c.json({ success: false, error: 'Invalid token' }, 401);
		}

		const isAdmin = await isWorkerAdmin(c.env, decoded);
		if (!isAdmin) {
			return c.json({ success: false, error: 'Forbidden' }, 403);
		}

		const body = await c.req.json<{ params: Record<string, any> }>();
		const rawParams = body.params;
		if (!rawParams || typeof rawParams !== 'object' || Array.isArray(rawParams)) {
			return c.json({ success: false, error: 'Invalid params' }, 400);
		}

		const params: Record<string, string | number> = {};
		const nowSec = Math.floor(Date.now() / 1000);
		const expectedPreset = c.env.CLOUDINARY_UPLOAD_PRESET || 'next-portfolio';
		for (const [key, value] of Object.entries(rawParams)) {
			if (!ALLOWED_SIGN_KEYS.has(key)) {
				return c.json({ success: false, error: `Disallowed parameter: ${key}` }, 400);
			}
			if (key === 'timestamp') {
				const ts = Number(value);
				if (!Number.isFinite(ts) || Math.abs(nowSec - ts) > 600) {
					return c.json({ success: false, error: 'Invalid or expired timestamp' }, 400);
				}
				params.timestamp = Math.floor(ts);
			} else if (key === 'folder') {
				if (typeof value !== 'string' || !ALLOWED_FOLDERS.has(value)) {
					return c.json({ success: false, error: 'Disallowed upload folder' }, 400);
				}
				params.folder = value;
			} else if (key === 'upload_preset') {
				if (value !== expectedPreset) {
					return c.json({ success: false, error: 'Disallowed upload preset' }, 400);
				}
				params.upload_preset = String(value);
			} else if (key === 'auto_tagging') {
				const ratio = Number(value);
				if (!Number.isFinite(ratio) || ratio < 0 || ratio > 1) {
					return c.json({ success: false, error: 'Invalid auto_tagging value' }, 400);
				}
				params.auto_tagging = String(value);
			} else if (key === 'public_id') {
				if (typeof value !== 'string' || !SAFE_PUBLIC_ID_REGEX.test(value)) {
					return c.json({ success: false, error: 'Invalid public_id format' }, 400);
				}
				params.public_id = value;
			}
		}
		if (params.timestamp === undefined) {
			return c.json({ success: false, error: 'timestamp is required' }, 400);
		}

		const sortedParams = Object.keys(params)
			.sort()
			.map(key => `${key}=${params[key]}`)
			.join('&');

		const stringToSign = `${sortedParams}${c.env.CLOUDINARY_API_SECRET}`;
		const msgUint8 = new TextEncoder().encode(stringToSign);
		const hashBuffer = await crypto.subtle.digest('SHA-1', msgUint8);
		const hashArray = Array.from(new Uint8Array(hashBuffer));
		const signature = hashArray.map(b => b.toString(16).padStart(2, '0')).join('');

		return c.json({
			success: true,
			signature,
			timestamp: params.timestamp,
			apiKey: c.env.CLOUDINARY_API_KEY
		});

	} catch (error: any) {
		console.error('Sign Error:', error);
		return c.json({ success: false, error: error.message }, 500);
	}
});

// 🗄️ Storage (R2): 元画像バックアップ
app.post('/api/r2/upload', async (c) => {
	try {
		const authHeader = c.req.header('Authorization');
		if (!authHeader?.startsWith('Bearer ')) return c.json({ error: 'Unauthorized' }, 401);

		const idToken = authHeader.split(' ')[1];
		const decoded = await verifyFirebaseToken(idToken);
		if (!decoded) return c.json({ error: 'Invalid token' }, 401);

		const isAdmin = await isWorkerAdmin(c.env, decoded);

		const formData = await c.req.formData();
		const file = formData.get('file') as File | null;
		const key = formData.get('key') as string | null;

		if (!file || !key) return c.json({ error: 'file and key are required' }, 400);
		if (!isSafeStorageKey(key)) return c.json({ error: 'Invalid key' }, 400);

		const contentType = (file.type || 'image/jpeg').toLowerCase();
		if (!ALLOWED_IMAGE_MIMES.has(contentType)) {
			return c.json({ error: 'Unsupported file type' }, 400);
		}

		if (!isAdmin && !key.startsWith(`temp_uploads/${decoded.uid}/`)) {
			return c.json({ error: 'Forbidden' }, 403);
		}
		if (isAdmin && !key.startsWith('originals/') && !key.startsWith('temp_uploads/')) {
			return c.json({ error: 'Invalid key prefix' }, 400);
		}

		const buffer = await file.arrayBuffer();
		await c.env.R2_BUCKET.put(key, buffer, {
			httpMetadata: { contentType },
			customMetadata: { uploaderId: decoded.uid, uploadedAt: new Date().toISOString() }
		});

		return c.json({ success: true, key, size: buffer.byteLength });
	} catch (e: any) {
		console.error('R2 upload error:', e);
		return c.json({ error: e.message }, 500);
	}
});

// 管理者用: R2からオリジナル画像を取得
app.get('/api/r2/download/:key{.+}', async (c) => {
	try {
		const authHeader = c.req.header('Authorization');
		if (!authHeader?.startsWith('Bearer ')) return c.json({ error: 'Unauthorized' }, 401);

		const idToken = authHeader.split(' ')[1];
		const decoded = await verifyFirebaseToken(idToken);
		if (!decoded) return c.json({ error: 'Invalid token' }, 401);

		const key = c.req.param('key');
		if (!isSafeStorageKey(key)) return c.json({ error: 'Invalid key' }, 400);

		const isAdmin = await isWorkerAdmin(c.env, decoded);
		const object = await c.env.R2_BUCKET.get(key);

		if (!object) return c.json({ error: 'Not found' }, 404);
		if (!isAdmin && object.customMetadata?.uploaderId !== decoded.uid) {
			return c.json({ error: 'Forbidden' }, 403);
		}

		const safeFilename = sanitizeDownloadFilename(key);
		return new Response(object.body, {
			headers: {
				'Content-Type': object.httpMetadata?.contentType || 'image/jpeg',
				'Content-Disposition': `attachment; filename="${safeFilename}"`,
				'Cache-Control': 'private, no-cache',
			}
		});
	} catch (e: any) {
		return c.json({ error: e.message }, 500);
	}
});

export default app;
