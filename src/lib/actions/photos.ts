'use server';

export async function getCoordinatesAction(locationName: string) {
    const { getCoordinates } = await import('../utils/location');
    return await getCoordinates(locationName);
}

export async function searchCoordinatesAction(locationName: string) {
    const { searchCoordinates } = await import('../utils/location');
    return await searchCoordinates(locationName);
}

// Removed top-level admin/firebaseAdmin imports to prevent client-side leak
import { PhotoFormData, Photo as PhotoType } from '@/types/photo';
import { serializeData, flattenExifForFirestore } from '../utils/serialization';
import { buildLensDatalistOptions } from '../utils/lensSuggestions';
import { getCoordinates } from '../utils/location';
import { getCachedData, setCachedData, clearCachedData } from '../worker-cache';
import { syncPhotoToAlgolia } from '../algolia';
import { appendToMetadataRegistry } from './metadata';
import { ensureLocationExists, ensureStudioExists, ensureCameraExists } from '../server/ensure-master';
import { isSuperAdminEmail } from '../server-auth';
import { revalidatePath } from 'next/cache';
import { buildFullAddress } from '../utils/address';
import { parseExifDate } from '../utils/exif';
import { type CameraType } from '../photos/inferCameraType';

export async function reconcilePhotoCameraMetadata(photoIds: string[], idToken: string): Promise<{ success: boolean; count?: number; error?: string }> {
    if (photoIds.length === 0) return { success: true, count: 0 };

    try {
        const { getAdminAuth, getAdminFirestore } = await import('@/lib/firebaseAdmin');
        const auth = getAdminAuth();
        const decodedToken = await auth.verifyIdToken(idToken);
        const uid = decodedToken.uid;
        const db = getAdminFirestore();

        const userDoc = await db.collection('users').doc(uid).get();
        const userData = userDoc.data();
        const isAdmin = userData?.role === 'admin';
        if (!isAdmin) {
            return { success: false, error: 'Authorization required' };
        }

        const batch = db.batch();
        let updatedCount = 0;

        for (const photoId of photoIds) {
            const ref = db.collection('photos').doc(photoId);
            const photoSnapshot = await ref.get();
            const photoData = photoSnapshot.data();
            const modelName = String(photoData?.exif?.Model || '').trim();
            if (!modelName) continue;

            const cameraRes = await ensureCameraExists(modelName, String(photoData?.exif?.Make || ''));
            if (!cameraRes.success || !cameraRes.camera) continue;

            const updates: any = {
                cameraId: cameraRes.camera.id || null,
                cameraType: cameraRes.camera.type || null,
                updatedAt: new Date()
            };

            batch.update(ref, updates);
            updatedCount += 1;
        }

        if (updatedCount > 0) {
            await batch.commit();
        }

        revalidatePath('/');
        revalidatePath('/portfolio');
        revalidatePath('/search');
        await purgePublicCache();

        return { success: true, count: updatedCount };
    } catch (error: any) {
        console.error('Error reconciling photo camera metadata:', error);
        return { success: false, error: error.message };
    }
}

const CATEGORIES = ['all', 'portrait', 'snapshot', 'cosplay', 'landscape', 'animal', 'other', 'archived'];
const RECENT_PHOTO_LIMITS = [6, 100];

async function purgePublicCache(photoIds: string[] = [], extraCategories: string[] = []) {
    try {
        const categoriesToClear = Array.from(new Set([
            ...CATEGORIES,
            ...extraCategories.flatMap(cat => {
                const trimmed = String(cat || '').trim();
                return trimmed ? [trimmed, trimmed.toLowerCase()] : [];
            }),
        ]));

        const keysToClear = [
            'public_photos',
            'public_photos_for_search',
            ...categoriesToClear.map(cat => `public_photos_v2_${cat}`),
            ...RECENT_PHOTO_LIMITS.map(limit => `recent_photos_${limit}`),
            ...photoIds.map(id => `photo_public_${id}`),
        ];

        await Promise.all(keysToClear.map(key => clearCachedData(key)));

        console.log('[Cache Purge] All public photo caches cleared.');

        revalidatePath('/');
        revalidatePath('/portfolio');
        revalidatePath('/search');
        revalidatePath('/sitemap.xml');
        for (const id of photoIds) {
            revalidatePath(`/photo/${id}`);
        }
    } catch (e) {
        console.error('[Cache Purge Error]', e);
    }
}

function sanitizePublicPhoto(photo: Record<string, any>) {
    const safe = { ...photo };
    delete safe.uploaderEmail;
    delete safe.uploaderId;
    return safe;
}

const SUPER_ADMIN_EMAIL = process.env.SUPER_ADMIN_EMAIL || 'daitan10618@icloud.com';

interface SavePhotoResult {
    success: boolean;
    error?: string;
}

// Input validation function
import { SubjectFormData } from './subjects';
function validatePhotoData(data: PhotoFormData): string | null {
    // URL validation
    if (!data.url || !data.url.startsWith('https://res.cloudinary.com/')) {
        return 'Invalid image URL source';
    }

    // [MODIFIED] Relaxing metadata requirements for initial upload.
    // Title and Category are only required for PUBLIC display, not for saving.

    // Length validation
    if (data.title && data.title.length > 200) {
        return 'Title must be less than 200 characters';
    }
    if (data.subjectName && data.subjectName.length > 100) {
        return 'Subject name must be less than 100 characters';
    }
    if (data.location && data.location.length > 100) {
        return 'Location must be less than 100 characters';
    }

    // XSS prevention: detect HTML tags
    const htmlPattern = /<[^>]*>/g;
    const fields = [data.title, data.subjectName, data.location, data.snsUrl, data.characterName];
    for (const field of fields) {
        if (field && htmlPattern.test(field)) {
            return 'HTML tags are not allowed';
        }
    }

    // URL validation for SNS URL (Relaxed to allow IDs)
    if (data.snsUrl && data.snsUrl.length > 500) {
        return 'SNS ID or URL is too long';
    }

    return null;
}

async function ensureSubjectExists(db: FirebaseFirestore.Firestore, subjectName: string, snsUrl?: string | null) {
    const trimmedName = subjectName?.toString().trim();
    if (!trimmedName) return;

    const subjectsRef = db.collection('subjects');
    const existing = await subjectsRef.where('name', '==', trimmedName).limit(1).get();
    if (existing.empty) {
        await subjectsRef.add({
            name: trimmedName,
            snsUrl: snsUrl || null,
            createdAt: new Date(),
            autoRegistered: true,
        });
    }
}

export async function savePhoto(data: PhotoFormData, idToken: string): Promise<SavePhotoResult> {
    // Input validation
    const validationError = validatePhotoData(data);
    if (validationError) {
        return { success: false, error: validationError };
    }

    if (!process.env.FIREBASE_PRIVATE_KEY) {
        console.error('Critical Error: FIREBASE_PRIVATE_KEY is missing in server environment.');
    }

    try {
        const { getAdminAuth, getAdminFirestore } = await import('@/lib/firebaseAdmin');
        const auth = getAdminAuth();
        const decodedToken = await auth.verifyIdToken(idToken);
        const uploaderId = decodedToken.uid;

        const db = getAdminFirestore();

        await ensureSubjectExists(db, data.subjectName ?? '', data.snsUrl ?? null);

        // Get user profile to include modelId
        const userDoc = await db.collection('users').doc(uploaderId).get();
        const userData = userDoc.data();

        // [AUTO-GRANT ADMIN] for specific email in server action
        const isSuperAdminByEmail = isSuperAdminEmail(decodedToken.email) || decodedToken.email === SUPER_ADMIN_EMAIL;

        const modelId = userData?.modelId || null;
        const role = userData?.role || (isSuperAdminByEmail ? 'admin' : null);

        // [GEOCODING] Fetch coordinates
        let latitude = data.latitude ?? null;
        let longitude = data.longitude ?? null;

        const geocodeQuery = data.address || data.location;

        if (geocodeQuery && latitude === null && longitude === null) {
            const coords = await getCoordinates(geocodeQuery);
            if (coords) {
                latitude = coords.lat;
                longitude = coords.lng;
                // Store formal address only if no manual address was provided
                if (!data.address && coords.displayName) {
                    (data as any).address = coords.displayName;
                }
            }
        }

        const locationNameToRegister = data.location?.toString().trim();
        let shootLocationId: string | null | undefined = data.shootLocationId ?? null;
        const shootLocationType = data.shootLocationType || 'location';

        if (locationNameToRegister && !shootLocationId) {
            if (shootLocationType === 'studio') {
                const studioResult = await ensureStudioExists(locationNameToRegister, {
                    url: data.snsUrl || '',
                    address: (data as any).address || '',
                    addressZip: data.addressZip || '',
                    addressPref: data.addressPref || '',
                    addressCity: data.addressCity || '',
                    latitude: data.latitude ?? null,
                    longitude: data.longitude ?? null,
                });
                if (studioResult.success) {
                    shootLocationId = studioResult.id || null;
                } else {
                    console.error('Failed to auto-register studio during photo save:', studioResult.error);
                }
            } else {
                const locationResult = await ensureLocationExists(locationNameToRegister, {
                    address: (data as any).address || '',
                    addressZip: data.addressZip || '',
                    addressPref: data.addressPref || '',
                    addressCity: data.addressCity || '',
                    latitude: data.latitude ?? null,
                    longitude: data.longitude ?? null,
                    type: data.shootLocationType === 'other' ? 'other' : 'outdoor',
                });
                if (locationResult.success) {
                    shootLocationId = locationResult.id || null;
                } else {
                    console.error('Failed to auto-register location during photo save:', locationResult.error);
                }
            }
        }

        let cameraId: string | null = null;
        let cameraType = data.cameraType || null;
        if (data.exif && data.exif.Model) {
            const model = String(data.exif.Model);
            const make = String(data.exif.Make || '');
            const cameraRes = await ensureCameraExists(model, make);
            if (cameraRes.success && cameraRes.camera) {
                cameraId = cameraRes.camera.id || null;
                cameraType = cameraRes.camera.type;
            }
        }

        const photoRef = db.collection('photos').doc();
        const photoId = photoRef.id;
        const photoDataToSave = {
            uploaderId,
            uploaderEmail: decodedToken.email || null,
            uploaderName: userData?.displayName || decodedToken.name || null,
            modelId, // Link photo to Model ID
            url: data.url,
            publicId: data.publicId,
            title: data.title || null,
            subjectName: data.subjectName || null,
            characterName: data.characterName || null,
            seriesName: data.seriesName || null,
            event: data.event || null,
            location: data.location || null,
            address: buildFullAddress({
                address: (data as any).address,
                addressZip: data.addressZip,
                addressPref: data.addressPref,
                addressCity: data.addressCity,
            }) || null,
            addressZip: data.addressZip || null,
            addressPref: data.addressPref || null,
            addressCity: data.addressCity || null,
            latitude,
            longitude,
            shotAt: parseExifDate(data.shotAt),
            snsUrl: data.snsUrl || null,
            categoryId: data.categoryId || null,
            displayMode: data.displayMode || 'title',
            focalPoint: data.focalPoint || null,
            shareOgImageUrl: data.shareOgImageUrl || null,
            ...(flattenExifForFirestore(data.exif) ? { exif: flattenExifForFirestore(data.exif) } : {}),
            tags: data.tags || [],
            shootLocationType: data.shootLocationType || 'location',
            shootLocationId,
            cameraId,
            cameraType,
            createdAt: new Date(),
            updatedAt: new Date(),
        };

        await photoRef.set(photoDataToSave);



        revalidatePath('/');
        revalidatePath('/portfolio');
        // --- 🧠 記憶 (Memory): キャッシュ完全破棄 ---
        await purgePublicCache();

        // --- 💪 筋肉 (Muscle): 検索インデックス同期 (Algolia) ---
        await syncPhotoToAlgolia({
            id: photoRef.id,
            ...data,
            category: data.categoryId,
            createdAt: new Date(),
            shotAt: data.shotAt ? new Date(data.shotAt) : null
        });

        return { success: true };
    } catch (error: any) {
        console.error('Error saving photo:', error);
        return { success: false, error: error.message };
    }
}

export async function savePhotosBulk(dataList: PhotoFormData[], idToken: string): Promise<SavePhotoResult> {
    if (dataList.length === 0) return { success: true };

    // Validate all data first
    for (const data of dataList) {
        const validationError = validatePhotoData(data);
        if (validationError) {
            return { success: false, error: `Validation error: ${validationError}` };
        }
    }

    try {
        const { getAdminAuth, getAdminFirestore } = await import('@/lib/firebaseAdmin');
        const auth = getAdminAuth();
        const decodedToken = await auth.verifyIdToken(idToken);
        const uploaderId = decodedToken.uid;

        const db = getAdminFirestore();
        const batch = db.batch();

        // [AUTO-REGISTER MODELS] extract unique names and register if missing
        const uniqueSubjectNames = Array.from(new Set(dataList.map(d => d.subjectName).filter(Boolean)));
        for (const name of uniqueSubjectNames) {
            const firstOccur = dataList.find(d => d.subjectName === name);
            await ensureSubjectExists(db, name ?? '', firstOccur?.snsUrl ?? null);
        }

        // Get user profile to include modelId
        const userDoc = await db.collection('users').doc(uploaderId).get();
        const userData = userDoc.data();
        const modelId = userData?.modelId || null;

        const photoIds: string[] = [];
        for (const data of dataList) {
            // [GEOCODING] Fetch coordinates
            let latitude = data.latitude ?? null;
            let longitude = data.longitude ?? null;

            const geocodeQuery = data.address || data.location;

            if (geocodeQuery && latitude === null && longitude === null) {
                const coords = await getCoordinates(geocodeQuery);
                if (coords) {
                    latitude = coords.lat;
                    longitude = coords.lng;
                    // Store formal address only if no manual address was provided
                    if (!data.address && coords.displayName) {
                        (data as any).address = coords.displayName;
                    }
                }
            }

            const locationNameToRegister = data.location?.toString().trim();
            let shootLocationId: string | null | undefined = data.shootLocationId ?? null;
            const shootLocationType = data.shootLocationType || 'location';

            if (locationNameToRegister && !shootLocationId) {
                if (shootLocationType === 'studio') {
                    const studioResult = await ensureStudioExists(locationNameToRegister, {
                        url: data.snsUrl || '',
                        address: (data as any).address || '',
                        addressZip: data.addressZip || '',
                        addressPref: data.addressPref || '',
                        addressCity: data.addressCity || '',
                        latitude: data.latitude ?? null,
                        longitude: data.longitude ?? null,
                    });
                    if (studioResult.success) {
                        shootLocationId = studioResult.id || null;
                    } else {
                        console.error('Failed to auto-register studio during bulk save:', studioResult.error);
                    }
                } else {
                    const locationResult = await ensureLocationExists(locationNameToRegister, {
                        address: (data as any).address || '',
                        addressZip: data.addressZip || '',
                        addressPref: data.addressPref || '',
                        addressCity: data.addressCity || '',
                        latitude: data.latitude ?? null,
                        longitude: data.longitude ?? null,
                        type: data.shootLocationType === 'other' ? 'other' : 'outdoor',
                    });
                    if (locationResult.success) {
                        shootLocationId = locationResult.id || null;
                    } else {
                        console.error('Failed to auto-register location during bulk save:', locationResult.error);
                    }
                }
            }

            let cameraId: string | null = null;
            let cameraType = data.cameraType || null;
            if (data.exif && data.exif.Model) {
                const model = String(data.exif.Model);
                const make = String(data.exif.Make || '');
                const cameraRes = await ensureCameraExists(model, make);
                if (cameraRes.success && cameraRes.camera) {
                    cameraId = cameraRes.camera.id || null;
                    cameraType = cameraRes.camera.type;
                }
            }

            const photoRef = db.collection('photos').doc();
            photoIds.push(photoRef.id);
            const shotAtDate = parseExifDate(data.shotAt);

            batch.set(photoRef, {
                uploaderId,
                modelId, // Link photo to Model ID
                url: data.url,
                publicId: data.publicId,
                title: data.title || null,
                subjectName: data.subjectName || null,
                characterName: data.characterName || null,
                seriesName: data.seriesName || null,
                event: data.event || null,
                location: data.location || null,
                address: (data as any).address || null,
                addressZip: data.addressZip || null,
                addressPref: data.addressPref || null,
                addressCity: data.addressCity || null,
                latitude,
                longitude,
                shotAt: shotAtDate,
                snsUrl: data.snsUrl || null,
                categoryId: data.categoryId || null,
                displayMode: data.displayMode || 'title',
                focalPoint: data.focalPoint || null,
                shareOgImageUrl: data.shareOgImageUrl || null,
                ...(flattenExifForFirestore(data.exif) ? { exif: flattenExifForFirestore(data.exif) } : {}),
                tags: data.tags || [],
                shootLocationType,
                shootLocationId,
                cameraId,
                cameraType,
                createdAt: new Date(),
                updatedAt: new Date(),
            });
        }

        await batch.commit();

        revalidatePath('/');
        revalidatePath('/portfolio');
        revalidatePath('/search');
        // --- 🧠 記憶 (Memory): キャッシュ完全破棄 ---
        await purgePublicCache();



        // --- 💾 記録: ローカル管理ファイルへの書き出し ---
        await appendToMetadataRegistry(dataList);

        return { success: true };
    } catch (error: any) {
        console.error('Error saving photos in bulk:', error);
        return { success: false, error: error.message };
    }
}

export async function getPhotos(idToken: string, options: { limit?: number; cursor?: string } = {}) {
    try {
        const { getAdminAuth, getAdminFirestore } = await import('@/lib/firebaseAdmin');
        const auth = getAdminAuth();
        const decodedToken = await auth.verifyIdToken(idToken);
        const uid = decodedToken.uid;

        let db;
        try {
            db = getAdminFirestore();
        } catch (initError: any) {
            console.error('[getPhotos] Firestore initialization failed:', initError.message);
            return { photos: [], nextCursor: null };
        }

        // Get user role from Firestore
        const userDoc = await db.collection('users').doc(uid).get();
        const userData = userDoc.data();
        const email = decodedToken.email;
        const isSuperAdmin = isSuperAdminEmail(email) || email === SUPER_ADMIN_EMAIL;
        const isAdmin = userData?.role === 'admin' || isSuperAdmin;

        console.log(`[getPhotos] Starting fetch for UID: ${uid} (Admin: ${isAdmin})`);

        // 🛠️ 安全策: インデックスエラーを避けるため orderBy を外し、まず where だけ、あるいは全件で取得
        let query: any = db.collection('photos');

        if (!isAdmin) {
            query = query.where('uploaderId', '==', uid);
        }

        // Limit を少し多めに取り、メモリ上でソート・ページングする
        const pageSize = Math.max(1, options.limit || 50);
        const fetchLimit = Math.max(pageSize * 10, 200);
        const snapshot = await query.limit(fetchLimit).get();
        console.log(`[getPhotos] Firestore returned ${snapshot.size} docs.`);

        let photos = snapshot.docs.map((doc: any) => {
            const data = doc.data();
            const safeExif = serializeData(data.exif);
            const catId = String(data.categoryId || '');

            return {
                id: doc.id,
                uploaderId: data.uploaderId || '',
                uploaderEmail: data.uploaderEmail || '',
                uploaderName: data.uploaderName || '',
                url: data.url || '',
                title: data.title || '',
                subjectName: data.subjectName || '',
                characterName: data.characterName || '',
                location: data.location || '',
                address: data.address || '',
                categoryId: data.categoryId || null,
                category: CATEGORY_MAP[catId] || catId.toUpperCase() || 'OTHER',
                snsUrl: data.snsUrl || '',
                displayMode: data.displayMode || 'title',
                focalPoint: data.focalPoint || null,
                aspectRatio: data.aspectRatio || 1.5,
                tags: data.tags || [],
                latitude: data.latitude || null,
                longitude: data.longitude || null,
                cameraId: data.cameraId || null,
                cameraType: data.cameraType || null,
                exif: safeExif,
                shotAt: serializeData(data.shotAt),
                createdAt: serializeData(data.createdAt) || new Date().toISOString(),
                updatedAt: serializeData(data.updatedAt) || new Date().toISOString(),
            };
        });

        // 🛠️ メモリ上でソート (降順)
        photos.sort((a: any, b: any) => {
            const dateA = a.createdAt ? new Date(a.createdAt).getTime() : 0;
            const dateB = b.createdAt ? new Date(b.createdAt).getTime() : 0;
            return dateB - dateA;
        });

        // 🔄 Enrich with uploader profiles
        let photosWithUploader = photos;
        try {
            photosWithUploader = await enrichPhotosWithUploader(photos, db);
        } catch (enrichError: any) {
            console.error('[getPhotos] Uploader enrichment failed:', enrichError);
            photosWithUploader = photos;
        }

        const cursorValue = options.cursor ? String(options.cursor) : null;
        let startIndex = 0;
        if (cursorValue) {
            const cursorIndex = photosWithUploader.findIndex((photo: any) => String(photo.id) === cursorValue);
            if (cursorIndex !== -1) {
                startIndex = cursorIndex + 1;
            }
        }

        const finalPhotos = photosWithUploader.slice(startIndex, startIndex + pageSize);
        const nextCursor = startIndex + finalPhotos.length < photosWithUploader.length
            ? String(photosWithUploader[startIndex + finalPhotos.length - 1]?.id ?? '')
            : null;

        console.log(`[getPhotos] Returning ${finalPhotos.length} photos (startIndex=${startIndex}, total=${photosWithUploader.length}).`);

        const result = {
            photos: finalPhotos,
            nextCursor: nextCursor
        };

        // Nuclear serialization sweep to ensure only plain objects are passed
        return serializeData(result);

    } catch (error: any) {
        console.error('[getPhotos] Fatal error:', error.message);
        return { photos: [], nextCursor: null, error: String(error.message) };
    }
}

export async function deletePhoto(photoId: string, idToken: string) {
    try {
        const { getAdminAuth, getAdminFirestore } = await import('@/lib/firebaseAdmin');
        const auth = getAdminAuth();
        const decodedToken = await auth.verifyIdToken(idToken);
        const uid = decodedToken.uid;
        const email = decodedToken.email;
        const db = getAdminFirestore();

        // Get user role from Firestore
        const userDoc = await db.collection('users').doc(uid).get();
        const userData = userDoc.data();
        const isAdmin = userData?.role === 'admin' || isSuperAdminEmail(email);

        const photoRef = db.collection('photos').doc(photoId);
        const photoDoc = await photoRef.get();

        if (!photoDoc.exists) {
            return { success: false, error: 'Photo not found' };
        }

        const photoData = photoDoc.data();

        // Permission Check
        if (!isAdmin && photoData?.uploaderId !== uid) {
            return { success: false, error: 'Unauthorized to delete this photo' };
        }

        // 1. Delete from Cloudinary
        if (photoData?.publicId) {
            // Import dynamically to avoid build issues if it was client-side (though this is server action)
            const { v2: cloudinary } = require('cloudinary');
            cloudinary.config({
                cloud_name: process.env.NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME,
                api_key: process.env.CLOUDINARY_API_KEY,
                api_secret: process.env.CLOUDINARY_API_SECRET,
            });
            await cloudinary.uploader.destroy(photoData.publicId);
        }

        // 2. Delete from Firestore
        await photoRef.delete();

        // --- 🧠 記憶 (Memory): キャッシュ完全破棄 ---
        const deletedCategories = photoData?.categoryId ? [String(photoData.categoryId)] : [];
        await purgePublicCache([photoId], deletedCategories);

        // --- 💪 筋肉 (Muscle): 検索インデックス同期 (Algolia) ---
        await syncPhotoToAlgolia({ id: photoId }, 'delete');

        return { success: true };
    } catch (error: any) {
        console.error('Error deleting photo:', error);
        return { success: false, error: error.message };
    }
}

// [NEW] 一括カテゴリー更新
export async function bulkUpdateCategory(
    photoIds: string[],
    categoryId: string,
    idToken: string
): Promise<{ success: boolean; count?: number; error?: string }> {
    if (photoIds.length === 0) return { success: true, count: 0 };

    try {
        const { getAdminAuth, getAdminFirestore } = await import('@/lib/firebaseAdmin');
        const auth = getAdminAuth();
        const decodedToken = await auth.verifyIdToken(idToken);
        const uid = decodedToken.uid;
        const db = getAdminFirestore();

        // 権限確認
        const userDoc = await db.collection('users').doc(uid).get();
        const userData = userDoc.data();
        const isAdmin = userData?.role === 'admin' || isSuperAdminEmail(decodedToken.email);

        const batch = db.batch();
        const updatedIds: string[] = [];
        for (const photoId of photoIds) {
            const ref = db.collection('photos').doc(photoId);
            const photoSnap = await ref.get();
            if (!photoSnap.exists) continue;
            const photoData = photoSnap.data();
            if (!isAdmin && photoData?.uploaderId !== uid) {
                return { success: false, error: 'Unauthorized to update one or more photos' };
            }
            batch.update(ref, {
                categoryId: categoryId || null,
                updatedAt: new Date()
            });
            updatedIds.push(photoId);
        }
        if (updatedIds.length > 0) {
            await batch.commit();
        }

        revalidatePath('/');
        revalidatePath('/portfolio');
        revalidatePath('/search');
        await purgePublicCache();

        // Algolia同期
        for (const photoId of updatedIds) {
            const ref = db.collection('photos').doc(photoId);
            const updatedDoc = await ref.get();
            const updatedData = updatedDoc.data();
            if (updatedData) {
                await syncPhotoToAlgolia({
                    id: photoId,
                    ...updatedData,
                    category: updatedData.categoryId
                });
            }
        }

        return { success: true, count: updatedIds.length };
    } catch (error: any) {
        console.error('Error bulk updating category:', error);
        return { success: false, error: error.message };
    }
}

// [NEW] 一括写真データ更新 (Bulk Edit)
export async function bulkUpdatePhotos(
    photoIds: string[],
    data: {
        location?: string;
        subjectName?: string; // Model
        tags?: string[];
        shotAt?: string; // ISO string
        title?: string;
        event?: string;
        seriesName?: string;
        characterName?: string;
        displayMode?: 'title' | 'character';
        address?: string;
        latitude?: number | null;
        longitude?: number | null;
        zipCode?: string;
        prefecture?: string;
        cameraType?: CameraType | null;
        exif?: {
            Model?: string;
            LensModel?: string;
            FNumber?: number | null;
            ExposureTime?: string | null;
            ISO?: number | null;
            FocalLength?: number | null;
        };
    },
    idToken: string
): Promise<{ success: boolean; count?: number; error?: string }> {
    if (photoIds.length === 0) return { success: true, count: 0 };

    try {
        const { getAdminAuth, getAdminFirestore } = await import('@/lib/firebaseAdmin');
        const auth = getAdminAuth();
        const decodedToken = await auth.verifyIdToken(idToken);
        const uid = decodedToken.uid;
        const db = getAdminFirestore();

        // 権限確認
        const userDoc = await db.collection('users').doc(uid).get();
        const userData = userDoc.data();
        const isAdmin = userData?.role === 'admin';

        if (!isAdmin) {
            // Non-admins can only update their own, but for bulk simplicity check permission first
            // Real implementation should check each photo's ownership or filter query
            return { success: false, error: 'Authorization required' };
        }

        const batch = db.batch();
        const updateData: any = {
            updatedAt: new Date()
        };

        if (data.location !== undefined) updateData.location = data.location;
        if (data.subjectName !== undefined) updateData.subjectName = data.subjectName;
        if (data.tags !== undefined) updateData.tags = data.tags;
        if (data.shotAt !== undefined) {
            if (data.shotAt && data.shotAt.length > 0) {
                // YYYY-MM-DD 形式を正しく解析 (タイムゾーン問題を避けるため正午UTCとして扱う)
                const date = new Date(`${data.shotAt}T12:00:00.000Z`);
                updateData.shotAt = !isNaN(date.getTime()) ? date : null;
            } else {
                updateData.shotAt = null;
            }
        }
        // Explicitly NOT updating title in bulk for now unless requested, as strictly unique titles might be desired? 
        // Actually user requirement said "exif update, model bulk setting". 
        // Let's safe-guard title to not be wiped if passed as empty string unintentionally, 
        // but if valid string is passed, apply it (e.g. setting same series title).
        if (data.title) updateData.title = data.title;
        if (data.event !== undefined) updateData.event = data.event;
        if (data.seriesName !== undefined) updateData.seriesName = data.seriesName;
        if (data.characterName !== undefined) updateData.characterName = data.characterName;
        if (data.displayMode !== undefined) updateData.displayMode = data.displayMode;
        if (data.address !== undefined) updateData.address = data.address;
        if (data.latitude !== undefined) updateData.latitude = data.latitude;
        if (data.longitude !== undefined) updateData.longitude = data.longitude;
        if (data.zipCode !== undefined) updateData.zipCode = data.zipCode;
        if (data.prefecture !== undefined) updateData.prefecture = data.prefecture;
        if (data.cameraType !== undefined) updateData.cameraType = data.cameraType;
        if (data.exif) {
            if (data.exif.Model !== undefined) updateData['exif.Model'] = data.exif.Model;
            if (data.exif.LensModel !== undefined) updateData['exif.LensModel'] = data.exif.LensModel;
            if (data.exif.FNumber !== undefined) updateData['exif.FNumber'] = data.exif.FNumber;
            if (data.exif.ExposureTime !== undefined) updateData['exif.ExposureTime'] = data.exif.ExposureTime;
            if (data.exif.ISO !== undefined) updateData['exif.ISO'] = data.exif.ISO;
            if (data.exif.FocalLength !== undefined) updateData['exif.FocalLength'] = data.exif.FocalLength;
        }

        for (const photoId of photoIds) {
            const ref = db.collection('photos').doc(photoId);
            const photoSnapshot = await ref.get();
            const photoData = photoSnapshot.data();
            const modelName = data.exif?.Model?.trim();
            if (modelName) {
                const cameraRes = await ensureCameraExists(modelName, String(photoData?.exif?.Make || ''));
                if (cameraRes.success && cameraRes.camera) {
                    updateData.cameraId = cameraRes.camera.id || null;
                    updateData.cameraType = data.cameraType ?? cameraRes.camera.type ?? null;
                }
            }
            batch.update(ref, updateData);
        }
        await batch.commit();

        revalidatePath('/');
        revalidatePath('/portfolio');
        revalidatePath('/search');
        await purgePublicCache();

        // Algolia Sync
        for (const photoId of photoIds) {
            const ref = db.collection('photos').doc(photoId);
            const updatedDoc = await ref.get();
            const updatedData = updatedDoc.data();
            if (updatedData) {
                await syncPhotoToAlgolia({
                    id: photoId,
                    ...updatedData,
                    category: updatedData.categoryId // Ensure category is present
                });
            }
        }

        return { success: true, count: photoIds.length };
    } catch (error: any) {
        console.error('Error bulk updating photos:', error);
        return { success: false, error: error.message };
    }
}

// [NEW] EXIF情報をCloudinaryから再取得
export async function refreshPhotoMetadata(photoId: string, idToken: string): Promise<{ success: boolean; error?: string; debug?: any }> {
    try {
        const { getAdminAuth, getAdminFirestore } = await import('@/lib/firebaseAdmin');
        const auth = getAdminAuth();
        const decodedToken = await auth.verifyIdToken(idToken);
        const uid = decodedToken.uid;
        const db = getAdminFirestore();

        // 権限確認
        const userDoc = await db.collection('users').doc(uid).get();
        const userData = userDoc.data();
        const isAdmin = userData?.role === 'admin';

        if (!isAdmin) {
            return { success: false, error: 'Authorization required' };
        }

        const photoRef = db.collection('photos').doc(photoId);
        const photoDoc = await photoRef.get();
        if (!photoDoc.exists) return { success: false, error: 'Photo not found' };

        const photoData = photoDoc.data();
        if (!photoData?.publicId) return { success: false, error: 'No Public ID' };

        // Cloudinaryから情報を取得
        const { v2: cloudinaryClient } = require('cloudinary');
        cloudinaryClient.config({
            cloud_name: process.env.NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME,
            api_key: process.env.CLOUDINARY_API_KEY,
            api_secret: process.env.CLOUDINARY_API_SECRET,
        });

        const resource = await cloudinaryClient.api.resource(photoData.publicId, {
            image_metadata: true,
            context: true // Contextも念のため取得
        });

        if (!resource || !resource.image_metadata) {
            return { success: false, error: 'No metadata found details from Cloudinary' };
        }

        const metadata = resource.image_metadata;

        // Helper to parse fractions (e.g. "1/160" -> 0.00625)
        const parseFraction = (val: any): number | null => {
            if (typeof val === 'number') return val;
            if (typeof val === 'string') {
                if (val.includes('/')) {
                    const [num, den] = val.split('/').map(Number);
                    if (den !== 0) return num / den;
                }
                const parsed = parseFloat(val);
                return isNaN(parsed) ? null : parsed;
            }
            return null;
        };

        const parseExifNumber = (val: any) => {
            if (val === undefined || val === null) return null;
            if (Array.isArray(val)) val = val[0];
            if (typeof val === 'string') {
                if (val.includes('/')) {
                    const [num, den] = val.split('/').map(Number);
                    return den !== 0 ? num / den : null;
                }
                const parsed = parseFloat(val);
                return isNaN(parsed) ? null : parsed;
            }
            return typeof val === 'number' ? val : null;
        };

        const exifUpdates: any = {
            Model: metadata.Model || metadata.Make || null,
            LensModel: metadata.LensModel || metadata.Lens || metadata.LensInfo || null,
            FNumber: parseExifNumber(metadata.FNumber || metadata.ApertureValue),
            ExposureTime: parseFraction(metadata.ExposureTime || metadata.ShutterSpeedValue),
            ISO: metadata.ISO ? parseInt(String(Array.isArray(metadata.ISO) ? metadata.ISO[0] : metadata.ISO)) : (metadata.ISOSpeedRatings ? parseInt(String(Array.isArray(metadata.ISOSpeedRatings) ? metadata.ISOSpeedRatings[0] : metadata.ISOSpeedRatings)) : null),
            FocalLength: parseExifNumber(metadata.FocalLength),
        };

        console.log(`[EXIF REFRESH] Updates for ${photoId}: `, exifUpdates);

        // 撮影日時
        let shotAt = photoData.shotAt; // Keep existing if parse failed
        if (metadata.DateTimeOriginal || metadata.DateTimeDigitized || metadata.DateTime) {
            const rawDate = metadata.DateTimeOriginal || metadata.DateTimeDigitized || metadata.DateTime;
            if (rawDate) {
                const parsedDate = parseExifDate(rawDate);
                if (parsedDate) shotAt = parsedDate;
            }
        }

        const flattenedExif = flattenExifForFirestore(exifUpdates);
        const updateObj: Record<string, any> = {
            shotAt: shotAt,
            updatedAt: new Date()
        };
        if (flattenedExif) {
            updateObj.exif = flattenedExif;
        }

        await photoRef.update(updateObj);

        revalidatePath('/');
        revalidatePath('/portfolio');
        revalidatePath('/search');
        await purgePublicCache();

        // Algolia同期
        const updatedDoc = await photoRef.get();
        const updatedData = updatedDoc.data();
        if (updatedData) {
            await syncPhotoToAlgolia({
                id: photoId,
                ...updatedData,
                category: updatedData.categoryId
            });
        }

        return {
            success: true,
            debug: {
                publicId: photoData.publicId,
                foundModel: exifUpdates.Model,
                foundLens: exifUpdates.LensModel
            }
        };

    } catch (error: any) {
        console.error('Error refreshing photo metadata:', error);
        return { success: false, error: error.message };
    }
}

// 🔄 Helper to map Category ID (slug) to Display Name
const CATEGORY_MAP: Record<string, string> = {
    'cosplay': 'COSPLAY',
    'portrait': 'PORTRAIT',
    'snapshot': 'SNAPSHOT',
    'snap': 'SNAPSHOT', // Handle legacy
    'landscape': 'LANDSCAPE',
    'animal': 'ANIMAL',
    'archived': 'ARCHIVED',
    'works': 'WORKS',
};

// 🏛️ Cache for user profiles to avoid N+1 queries during photo fetch
const userProfileCache = new Map<string, { displayName: string, photoURL: string }>();

/**
 * 🔄 Helper function to enrich photos with uploader profile info and admin overrides.
 * This ensures consistent branding and uploader icons across the entire app.
 */
async function enrichPhotosWithUploader(photos: any[], db: any) {
    if (!photos || photos.length === 0) return photos;

    // 1. Fetch Admin Profile for override (Daitan's custom name and icon)
    let adminName = 'Daitan';
    let adminPhotoURL = '/images/portrait.png';
    try {
        const cachedProfile = await getCachedData<any>('site_profile');
        if (cachedProfile) {
            adminName = cachedProfile.name || adminName;
            adminPhotoURL = cachedProfile.imageUrl || adminPhotoURL;
        } else {
            const profileDoc = await db.collection('settings').doc('profile').get();
            if (profileDoc.exists) {
                const pData = profileDoc.data();
                adminName = pData?.name || 'Daitan';
                adminPhotoURL = pData?.imageUrl || '/images/portrait.png';
                await setCachedData('site_profile', pData, 3600);
            }
        }
    } catch (e) {
        console.error('[enrichPhotos] Admin profile fetch error:', e);
    }

    // 2. Map uploader attribution without extra Firestore reads
    return photos.map(photo => {
        const uploaderEmail = photo.uploaderEmail || '';
        const is_admin = isSuperAdminEmail(uploaderEmail);

        const finalName = is_admin
            ? adminName
            : photo.uploaderName || uploaderEmail?.split('@')[0] || 'Anonymous';

        const finalPhotoURL = is_admin
            ? adminPhotoURL
            : (photo.uploaderPhotoURL || '');

        return {
            ...photo,
            uploaderName: finalName,
            uploaderPhotoURL: finalPhotoURL
        };
    });
}

async function enrichPhotosWithCameraMaster(photos: any[], db: any) {
    if (!photos || photos.length === 0) return photos;
    const cameraIds = Array.from(new Set(
        photos
            .map(p => p.cameraId)
            .filter((id: any) => id && typeof id === 'string')
    ));

    if (cameraIds.length === 0) return photos;

    const cameraDocs = await Promise.all(
        cameraIds.map((id: string) => db.collection('cameras').doc(id).get())
    );

    const cameraMap = new Map<string, any>();
    cameraDocs.forEach(doc => {
        if (!doc.exists) return;
        const data = doc.data();
        if (!data) return;
        cameraMap.set(doc.id, {
            sensorSize: String(data.sensorSize || '').trim(),
            name: String(data.name || '').trim(),
            type: String(data.type || '').trim(),
        });
    });

    return photos.map(photo => {
        if (!photo.cameraId) return photo;
        const camera = cameraMap.get(photo.cameraId);
        if (!camera) return photo;
        return {
            ...photo,
            cameraSensorSize: camera.sensorSize || null,
            cameraMasterName: camera.name || null,
        };
    });
}

export async function searchPhotos(query: string, options: { category?: string; limit?: number } = {}) {
    const { category, limit = 50 } = options;
    try {
        const { getAdminFirestore } = await import('@/lib/firebaseAdmin');
        const db = getAdminFirestore();

        // Safety check for DB connection
        if (!db) throw new Error('Failed to initialize Firestore');

        if (!query) {
            // キャッシュキーを更新して古い（空の）キャッシュを無視する
            const cacheKey = `public_photos_v2_${category || 'all'}`;
            const cachedPublic = await getCachedData<any[]>(cacheKey);
            if (cachedPublic) return cachedPublic;

            let photos: any[] = [];
            const targetCat = category?.toLowerCase();

            if (!targetCat || targetCat === 'all') {
                // 通常の全件取得（インデックス不要）
                const snapshot = await db.collection('photos')
                    .orderBy('createdAt', 'desc')
                    .limit(limit)
                    .get();
                photos = snapshot.docs.map((doc: any) => ({ id: doc.id, ...doc.data() }));
            } else {
                // 🛠️ 特定カテゴリの取得
                let queryRef = db.collection('photos').where('categoryId', '==', targetCat);

                // カテゴリ名の揺れを吸収
                if (targetCat === 'snapshot') {
                    queryRef = db.collection('photos').where('categoryId', 'in', ['snapshot', 'snap', 'SNAPSHOT', 'SNAP']);
                } else if (targetCat === 'landscape') {
                    queryRef = db.collection('photos').where('categoryId', 'in', ['landscape', 'LANDSCAPE']);
                }

                const snapshot = await queryRef.limit(200).get();
                photos = snapshot.docs.map((doc: any) => ({ id: doc.id, ...doc.data() }));

                // メモリ上でソート
                photos.sort((a: any, b: any) => {
                    let dateA = 0;
                    let dateB = 0;
                    const getT = (v: any) => v?.toDate ? v.toDate().getTime() : (v ? new Date(v).getTime() : 0);
                    dateA = getT(a.createdAt);
                    dateB = getT(b.createdAt);
                    if (isNaN(dateA)) dateA = 0;
                    if (isNaN(dateB)) dateB = 0;
                    return dateB - dateA;
                });

                if (photos.length > limit) photos = photos.slice(0, limit);
            }

            // 🔄 Enrich with uploader profiles
            const results_raw = await enrichPhotosWithUploader(photos, db);

            const results_data = results_raw.map((data: any) => {
                const catId = String(data.categoryId || '');
                return {
                    ...data,
                    categoryId: catId,
                    category: CATEGORY_MAP[catId] || catId.toUpperCase() || 'OTHER',
                    latitude: data.latitude || null,
                    longitude: data.longitude || null,
                };
            }).filter((p: any) =>
                p.categoryId &&
                String(p.categoryId).trim() !== '' &&
                p.categoryId !== 'archived' &&
                p.status !== 'delete_requested' &&
                p.status !== 'deleted' &&
                p.url &&
                String(p.url).trim() !== ''
            );

            const enrichedResults = await enrichPhotosWithCameraMaster(results_data, db);
            const serialized = serializeData(enrichedResults.map(sanitizePublicPhoto));
            await setCachedData(cacheKey, serialized, 3600);
            return serialized;
        }

        // --- 💪 筋肉 (Muscle): Algolia Search ---
        const { getSearchClient } = await import('../algolia');
        const searchClient = getSearchClient();

        const searchParams: any = {
            indexName: 'photos',
            query: query,
            hitsPerPage: limit,
        };

        if (category && category !== 'all') {
            searchParams.filters = `category:${category}`;
        }

        const { results } = await searchClient.search({
            requests: [searchParams]
        });

        const hits = (results[0] as any).hits || [];
        const photoIds = hits.map((hit: any) => hit.objectID);

        if (photoIds.length === 0) return [];

        // Fetch docs from Firestore via SDK
        const photoDocs = await Promise.all(
            photoIds.map(async (id: string) => {
                const doc = await db.collection('photos').doc(id).get();
                return doc.exists ? { id: doc.id, ...doc.data() } : null;
            })
        );

        // 🔄 Enrich with uploader profiles
        const results_raw = await enrichPhotosWithUploader(photoDocs.filter(Boolean), db);

        let results_data = results_raw
            .map((data: any) => {
                const catId = String(data.categoryId || '');
                return {
                    ...data,
                    latitude: data.latitude || null,
                    longitude: data.longitude || null,
                    category: CATEGORY_MAP[catId] || CATEGORY_MAP[catId.toLowerCase()] || catId.toUpperCase() || 'LANDSCAPE',
                };
            });

        results_data = await enrichPhotosWithCameraMaster(results_data, db);
        return serializeData(
            results_data
                .filter((p: any) => p.categoryId !== 'archived' && p.status !== 'delete_requested' && p.status !== 'deleted')
                .map(sanitizePublicPhoto)
        );

    } catch (error) {
        console.error('Error searching photos:', error);
        return [];
    }
}


export async function bulkDeletePhotos(photoIds: string[], idToken: string) {
    try {
        const { verifySuperAdminSession } = await import('@/lib/server-auth');
        const { getAdminFirestore } = await import('@/lib/firebaseAdmin');
        const verified = await verifySuperAdminSession(idToken).catch(() => null);

        if (!verified) {
            return { success: false, error: 'Unauthorized: Admin access required' };
        }

        const db = getAdminFirestore();
        const { v2: cloudinary } = require('cloudinary');
        cloudinary.config({
            cloud_name: process.env.NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME,
            api_key: process.env.CLOUDINARY_API_KEY,
            api_secret: process.env.CLOUDINARY_API_SECRET,
        });

        const results = {
            success: 0,
            failed: 0,
            errors: [] as string[]
        };
        const deletedIds: string[] = [];
        const deletedCategories: string[] = [];

        for (const photoId of photoIds) {
            try {
                const photoRef = db.collection('photos').doc(photoId);
                const photoDoc = await photoRef.get();

                if (photoDoc.exists) {
                    const photoData = photoDoc.data();
                    if (photoData?.publicId) {
                        await cloudinary.uploader.destroy(photoData.publicId);
                    }
                    await photoRef.delete();
                    await syncPhotoToAlgolia({ id: photoId }, 'delete');
                    deletedIds.push(photoId);
                    if (photoData?.categoryId) {
                        deletedCategories.push(String(photoData.categoryId));
                    }
                    results.success++;
                } else {
                    results.failed++;
                    results.errors.push(`Photo ${photoId} not found`);
                }
            } catch (err: any) {
                results.failed++;
                results.errors.push(`Error deleting ${photoId}: ${err.message} `);
            }
        }

        await purgePublicCache(deletedIds, deletedCategories);
        return { ...results };
    } catch (error: any) {
        console.error('Error in bulk delete:', error);
        return { success: false, error: error.message };
    }
}

export async function bulkRequestDeletion(photoIds: string[], idToken: string) {
    try {
        const { getAdminAuth, getAdminFirestore } = await import('@/lib/firebaseAdmin');
        const auth = getAdminAuth();
        const decodedToken = await auth.verifyIdToken(idToken);
        const uid = decodedToken.uid;

        const db = getAdminFirestore();
        const batch = db.batch();
        const timestamp = new Date().toISOString();
        const requestedIds: string[] = [];
        const requestedCategories: string[] = [];

        for (const photoId of photoIds) {
            const photoRef = db.collection('photos').doc(photoId);
            const photoDoc = await photoRef.get();

            if (photoDoc.exists) {
                const photoData = photoDoc.data();
                if (photoData?.uploaderId === uid) {
                    batch.update(photoRef, {
                        status: 'delete_requested',
                        deleteRequestedAt: timestamp,
                        updatedAt: new Date()
                    });
                    requestedIds.push(photoId);
                    if (photoData?.categoryId) {
                        requestedCategories.push(String(photoData.categoryId));
                    }
                }
            }
        }

        if (requestedIds.length > 0) {
            await batch.commit();
            await purgePublicCache(requestedIds, requestedCategories);
        }

        // --- 💪 筋肉 (Muscle): 検索インデックス同期 (Algolia) ---
        for (const photoId of requestedIds) {
            await syncPhotoToAlgolia({ id: photoId }, 'delete');
        }

        return { success: true };
    } catch (error: any) {
        console.error('Error in bulk request delete:', error);
        return { success: false, error: error.message };
    }
}

export async function updatePhoto(photoId: string, data: Partial<PhotoFormData>, idToken: string): Promise<{ success: boolean; error?: string }> {
    try {
        const { getAdminAuth, getAdminFirestore } = await import('@/lib/firebaseAdmin');
        const auth = getAdminAuth();
        const decodedToken = await auth.verifyIdToken(idToken);
        const uid = decodedToken.uid;
        const email = decodedToken.email;
        const db = getAdminFirestore();

        // Get user role from Firestore
        const userDoc = await db.collection('users').doc(uid).get();
        const userData = userDoc.data();
        const isAdmin = userData?.role === 'admin' || isSuperAdminEmail(email);

        const photoRef = db.collection('photos').doc(photoId);
        const photoDoc = await photoRef.get();

        if (!photoDoc.exists) {
            return { success: false, error: 'Photo not found' };
        }

        const photoData = photoDoc.data();
        if (!isAdmin && photoData?.uploaderId !== uid) {
            return { success: false, error: 'Unauthorized to update this photo' };
        }

        if (data.subjectName) {
            await ensureSubjectExists(db, data.subjectName, data.snsUrl ?? photoData?.snsUrl ?? null);
        }

        const locationNameToRegister = (data.location !== undefined ? data.location : photoData?.location)?.toString().trim();
        const shootLocationType = data.shootLocationType ?? photoData?.shootLocationType ?? 'location';
        let resolvedShootLocationId: string | null | undefined = data.shootLocationId ?? photoData?.shootLocationId ?? null;

        if (locationNameToRegister) {
            if (shootLocationType === 'studio') {
                const studioResult = await ensureStudioExists(locationNameToRegister, {
                    url: data.snsUrl || (photoData?.snsUrl || ''),
                    address: (data.address ?? photoData?.address ?? '').toString(),
                    addressZip: (data as any).addressZip ?? (photoData as any)?.addressZip ?? '',
                    addressPref: (data as any).addressPref ?? (photoData as any)?.addressPref ?? '',
                    addressCity: (data as any).addressCity ?? (photoData as any)?.addressCity ?? '',
                    latitude: data.latitude ?? photoData?.latitude ?? null,
                    longitude: data.longitude ?? photoData?.longitude ?? null,
                });
                if (studioResult.success) {
                    resolvedShootLocationId = studioResult.id || null;
                } else {
                    console.error('Failed to auto-register studio during photo update:', studioResult.error);
                }
            } else {
                const locationResult = await ensureLocationExists(locationNameToRegister, {
                    address: (data.address ?? photoData?.address ?? '').toString(),
                    addressZip: (data as any).addressZip ?? (photoData as any)?.addressZip ?? '',
                    addressPref: (data as any).addressPref ?? (photoData as any)?.addressPref ?? '',
                    addressCity: (data as any).addressCity ?? (photoData as any)?.addressCity ?? '',
                    latitude: data.latitude ?? photoData?.latitude ?? null,
                    longitude: data.longitude ?? photoData?.longitude ?? null,
                    type: (data.latitude !== undefined || data.longitude !== undefined || photoData?.latitude || photoData?.longitude) ? 'outdoor' : 'other',
                });

                if (locationResult.success) {
                    resolvedShootLocationId = locationResult.id || null;
                } else {
                    console.error('Failed to auto-register location during photo update:', locationResult.error);
                }
            }
        }

        // Prepare updates
        const updates: any = {
            updatedAt: new Date(),
        };

        if (data.title !== undefined) updates.title = data.title;
        if (data.subjectName !== undefined) updates.subjectName = data.subjectName;
        if (data.characterName !== undefined) updates.characterName = data.characterName;
        if (data.seriesName !== undefined) updates.seriesName = data.seriesName;
        if (data.location !== undefined) updates.location = data.location;
        if (data.snsUrl !== undefined) updates.snsUrl = data.snsUrl;
        if (data.categoryId !== undefined) updates.categoryId = data.categoryId;
        if (data.displayMode !== undefined) updates.displayMode = data.displayMode;
        if (data.event !== undefined) updates.event = data.event;
        if (data.address !== undefined || (data as any).addressZip !== undefined || (data as any).addressPref !== undefined || (data as any).addressCity !== undefined) {
            updates.address = buildFullAddress({
                address: data.address,
                addressZip: (data as any).addressZip,
                addressPref: (data as any).addressPref,
                addressCity: (data as any).addressCity,
            });
        }
        if (data.shotAt !== undefined) {
            updates.shotAt = parseExifDate(data.shotAt);
        }
        if (data.exif !== undefined) {
            const flattened = flattenExifForFirestore(data.exif);
            if (flattened) {
                updates.exif = flattened;
            }
        }
        if (data.exifRequest !== undefined) updates.exifRequest = data.exifRequest;
        if (data.tags !== undefined) updates.tags = data.tags;
        if (data.focalPoint !== undefined) updates.focalPoint = data.focalPoint;
        if (data.shareOgImageUrl !== undefined) updates.shareOgImageUrl = data.shareOgImageUrl || null;

        if ((data as any).addressZip !== undefined) updates.addressZip = (data as any).addressZip;
        if ((data as any).addressPref !== undefined) updates.addressPref = (data as any).addressPref;
        if ((data as any).addressCity !== undefined) updates.addressCity = (data as any).addressCity;
        if (data.latitude !== undefined) updates.latitude = data.latitude;
        if (data.longitude !== undefined) updates.longitude = data.longitude;
        if (data.shootLocationType !== undefined) updates.shootLocationType = data.shootLocationType;
        if (data.shootLocationId !== undefined) updates.shootLocationId = data.shootLocationId;
        if (resolvedShootLocationId !== undefined && resolvedShootLocationId !== null) updates.shootLocationId = resolvedShootLocationId;
        if (shootLocationType !== undefined) updates.shootLocationType = shootLocationType;

        if (data.cameraType !== undefined) {
            updates.cameraType = data.cameraType;
        } else if (data.exif !== undefined && data.exif.Model) {
            const cameraRes = await ensureCameraExists(data.exif.Model, data.exif.Make || '');
            if (cameraRes.success && cameraRes.camera) {
                updates.cameraId = cameraRes.camera.id || null;
                updates.cameraType = cameraRes.camera.type;
            }
        }

        if (data.exif !== undefined && data.exif.Model) {
            const cameraRes = await ensureCameraExists(data.exif.Model, data.exif.Make || '');
            if (cameraRes.success && cameraRes.camera) {
                updates.cameraId = cameraRes.camera.id || null;
                updates.cameraType = cameraRes.camera.type;
            }
        }

        // [GEOCODING] re-fetch if location changed AND manual coordinates not provided
        if (data.location !== undefined && data.location !== photoData?.location &&
            data.latitude === undefined && data.longitude === undefined) {
            const coords = await getCoordinates(data.location || '');
            updates.latitude = coords ? coords.lat : null;
            updates.longitude = coords ? coords.lng : null;
            if (coords?.displayName) {
                updates.address = coords.displayName;
            }
        }

        // Handle image replacement
        if (data.url && data.url !== photoData?.url) {
            updates.url = data.url;
            updates.publicId = data.publicId;

            // Delete old image from Cloudinary
            if (photoData?.publicId) {
                const { v2: cloudinary } = require('cloudinary');
                cloudinary.config({
                    cloud_name: process.env.NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME,
                    api_key: process.env.CLOUDINARY_API_KEY,
                    api_secret: process.env.CLOUDINARY_API_SECRET,
                });
                try {
                    await cloudinary.uploader.destroy(photoData.publicId);
                    console.log(`Deleted old image from Cloudinary: ${photoData.publicId} `);
                } catch (err) {
                    console.error('Error deleting old image from Cloudinary:', err);
                    // Continue anyway, we don't want to block the update
                }
            }
        }

        // Prevent modification of critical fields
        delete updates.uploaderId;
        delete updates.createdAt;

        // 🔥 CRITICAL FIX: Actually update the document in Firestore
        await photoRef.update(updates);

        revalidatePath('/');
        revalidatePath('/portfolio');
        revalidatePath('/search');
        await purgePublicCache();

        // --- 💪 筋肉 (Muscle): 検索インデックス同期 (Algolia) ---
        const updatedDoc = await photoRef.get();
        const updatedData = updatedDoc.data();
        if (updatedData) {
            await syncPhotoToAlgolia({
                id: photoId,
                ...updatedData,
                category: updatedData.categoryId
            });
        }

        return { success: true };
    } catch (error: any) {
        console.error('Error updating photo:', error);
        return { success: false, error: error.message };
    }
}

export async function getPhotoById(photoId: string, idToken: string): Promise<any> {
    try {
        const { getAdminAuth, getAdminFirestore } = await import('@/lib/firebaseAdmin');
        const auth = getAdminAuth();
        const decodedToken = await auth.verifyIdToken(idToken);
        const uid = decodedToken.uid;
        const isSuperAdmin = isSuperAdminEmail(decodedToken.email);

        const db = getAdminFirestore();
        const photoDoc = await db.collection('photos').doc(photoId).get();

        if (!photoDoc.exists) return null;

        const data = photoDoc.data();
        const catId = data?.categoryId || '';
        // Permission check
        if (!isSuperAdmin && data?.uploaderId !== uid) {
            return null;
        }

        const safeExif = serializeData(data?.exif);

        return serializeData({
            id: photoDoc.id,
            ...data,
            address: data?.address || '',
            latitude: data?.latitude || null,
            longitude: data?.longitude || null,
            exif: safeExif,
            category: CATEGORY_MAP[String(catId)] || String(catId).toUpperCase() || 'OTHER',
            shotAt: data?.shotAt,
            createdAt: data?.createdAt || new Date().toISOString(),
            updatedAt: data?.updatedAt || new Date().toISOString(),
        });
    } catch (error) {
        console.error('Error fetching photo by ID:', error);
        return null;
    }
}

export async function getPublicPhotoById(photoId: string): Promise<any> {
    const cacheKey = `photo_public_${photoId}`;
    const cached = await getCachedData<any>(cacheKey);
    if (cached !== null) {
        return cached;
    }

    try {
        const { getAdminFirestore } = await import('@/lib/firebaseAdmin');
        const db = getAdminFirestore();

        const doc = await db.collection('photos').doc(photoId).get();
        if (!doc.exists) return null;

        const data = doc.data();
        if (!data || data.categoryId === 'archived' || data.status === 'delete_requested' || data.status === 'deleted') {
            return null;
        }
        const catId = String(data?.categoryId || '');

        const photo = sanitizePublicPhoto({
            id: photoId,
            ...data,
            address: data?.address || '',
            latitude: data?.latitude || null,
            longitude: data?.longitude || null,
            category: CATEGORY_MAP[catId] || catId.toUpperCase() || 'OTHER',
            shotAt: serializeData(data?.shotAt),
            createdAt: serializeData(data?.createdAt),
            updatedAt: serializeData(data?.updatedAt),
        });

        const serializedPhoto = serializeData(photo);
        await setCachedData(cacheKey, serializedPhoto, 600);
        return serializedPhoto;
    } catch (error) {
        console.error('Error fetching public photo by ID:', error);
        return null;
    }
}

export async function getRecentPhotos(limit: number = 6) {
    const cacheKey = `recent_photos_${limit}`;
    const cachedRecent = await getCachedData<any[]>(cacheKey);
    if (cachedRecent !== null) {
        return cachedRecent;
    }

    try {
        const { getAdminFirestore } = await import('@/lib/firebaseAdmin');
        const db = getAdminFirestore();

        const snapshot = await db.collection('photos')
            .orderBy('createdAt', 'desc')
            .limit(limit + 10)
            .get();

        const photosRaw = snapshot.docs.map((doc: any) => ({
            id: doc.id,
            ...doc.data()
        }));

        // 🔄 Enrich with uploader profiles
        const enriched = await enrichPhotosWithUploader(photosRaw, db);

        const photos = enriched
            .map((data: any) => {
                const catId = data.categoryId || '';
                return {
                    ...data,
                    address: data.address || '',
                    latitude: data.latitude || null,
                    longitude: data.longitude || null,
                    category: CATEGORY_MAP[String(catId)] || String(catId).toUpperCase() || 'OTHER',
                    shotAt: serializeData(data.shotAt),
                    createdAt: serializeData(data.createdAt),
                    updatedAt: serializeData(data.updatedAt),
                };
            })
            .filter((p: any) =>
                p.categoryId &&
                String(p.categoryId).trim() !== '' &&
                p.categoryId !== 'archived' &&
                p.status !== 'delete_requested' &&
                p.status !== 'deleted'
            );

        // Apply featured genres sort
        const featuredGenres = ['portrait', 'snapshot'];
        photos.sort((a: any, b: any) => {
            const aCat = String(a.categoryId).toLowerCase();
            const bCat = String(b.categoryId).toLowerCase();
            const aIsFeatured = featuredGenres.includes(aCat);
            const bIsFeatured = featuredGenres.includes(bCat);

            if (aIsFeatured && !bIsFeatured) return -1;
            if (!aIsFeatured && bIsFeatured) return 1;
            return 0;
        });

        const serialized = serializeData(photos.slice(0, limit).map(sanitizePublicPhoto));
        await setCachedData(cacheKey, serialized, 600);
        return serialized;
    } catch (error) {
        console.error('Error fetching recent photos:', error);
        return [];
    }
}

export async function getPhotoPublic(photoId: string): Promise<any> {
    const cacheKey = `photo_public_${photoId}`;
    const cachedPhoto = await getCachedData<any>(cacheKey);
    if (cachedPhoto !== null) {
        return cachedPhoto;
    }

    try {
        const { getAdminFirestore } = await import('@/lib/firebaseAdmin');
        const db = getAdminFirestore();
        const photoDoc = await db.collection('photos').doc(photoId).get();

        if (!photoDoc.exists) return null;

        const data = photoDoc.data();

        // Reverted to simpler check: Must have categoryId and not be archived/deleted.
        const hasCategory = data?.categoryId && String(data.categoryId).trim() !== '';

        if (!hasCategory || data?.categoryId === 'archived' || data?.status === 'delete_requested' || data?.status === 'deleted') {
            return null;
        }

        const catId = String(data?.categoryId || '');

        const safeExif = serializeData(data.exif);

        const result = serializeData(sanitizePublicPhoto({
            id: photoDoc.id,
            ...data,
            exif: safeExif,
            category: CATEGORY_MAP[catId] || catId.toUpperCase() || 'OTHER',
            shotAt: serializeData(data.shotAt),
            createdAt: serializeData(data.createdAt) || new Date().toISOString(),
            updatedAt: serializeData(data.updatedAt) || new Date().toISOString(),
        }));
        await setCachedData(cacheKey, result, 3600);
        return result;
    } catch (error) {
        console.error('Error fetching public photo by ID:', error);
        return null;
    }
}

export async function requestExifData(photoId: string, idToken: string) {
    try {
        const { getAdminAuth, getAdminFirestore } = await import('@/lib/firebaseAdmin');
        const auth = getAdminAuth();
        const decodedToken = await auth.verifyIdToken(idToken);
        const uid = decodedToken.uid;

        const db = getAdminFirestore();
        const photoRef = db.collection('photos').doc(photoId);
        const photoDoc = await photoRef.get();

        if (!photoDoc.exists) {
            return { success: false, error: 'Photo not found' };
        }

        const photoData = photoDoc.data();
        if (photoData?.uploaderId !== uid) {
            return { success: false, error: 'Unauthorized: Only the uploader can request EXIF' };
        }

        await photoRef.update({
            exifRequest: true,
            updatedAt: new Date()
        });

        return { success: true };
    } catch (error: any) {
        console.error('Error requesting EXIF:', error);
        return { success: false, error: error.message };
    }
}

export async function getExifSuggestions() {
    const cacheKey = 'exif_suggestions';
    const cached = await getCachedData<{ models: string[]; lensModels: string[] }>(cacheKey);
    if (cached) {
        return { success: true, data: cached };
    }

    try {
        const { getAdminFirestore } = await import('@/lib/firebaseAdmin');
        const db = getAdminFirestore();

        // 1. プロフィールから「正解リスト」を取得
        const profileResult = await import('./profile').then(mod => mod.getProfileServer()).catch(() => null);
        const profileData = profileResult?.success ? profileResult.data : null;
        const masterLenses: string[] = [];

        if (profileData?.lenses && Array.isArray(profileData.lenses)) {
            profileData.lenses.forEach((item: unknown) => {
                let line = '';
                if (typeof item === 'string') {
                    line = item;
                } else if (item && typeof item === 'object') {
                    const gear = item as { manufacturer?: string; modelName?: string };
                    line = [gear.manufacturer?.trim(), gear.modelName?.trim()].filter(Boolean).join(' ');
                }
                const clean = line.replace(/^[•\-\*\s]+/, '').trim();
                if (clean && !clean.startsWith('---') && !clean.includes('Lenses')) {
                    masterLenses.push(clean);
                }
            });
        }

        // 2. 既存の写真から実績リストを取得
        const snapshot = await db.collection('photos').select('exif').get();
        const models = new Set<string>();

        const TARGET_LENS_PATTERN = /voigtlander|nokton|40mm/i;
        const CORRECT_LENS_NAME = 'voigtlander NOKTON classic 40mm F1.4 SC';

        snapshot.docs.forEach((doc: any) => {
            const exif = doc.data().exif;
            if (exif) {
                if (exif.Model && typeof exif.Model === 'string') {
                    models.add(exif.Model.trim());
                }
                if (exif.LensModel && typeof exif.LensModel === 'string') {
                    let lens = exif.LensModel.trim();
                    if (TARGET_LENS_PATTERN.test(lens) && lens.includes('40mm')) {
                        lens = CORRECT_LENS_NAME;
                    }
                    if (lens) {
                        masterLenses.push(lens);
                    }
                }
            }
        });

        // レンズ候補はレンズ管理の登録済みリストのみを候補とする
        const lensModels = buildLensDatalistOptions(masterLenses, [], []);
        const responseData = { models: Array.from(models).sort(), lensModels };
        await setCachedData(cacheKey, responseData, 3600);

        return { success: true, data: responseData };
    } catch (error: any) {
        console.error('Error fetching EXIF suggestions:', error);
        return { success: false, error: error.message, data: { models: [], lensModels: [] } };
    }
}
