import 'server-only';

import { revalidatePath } from 'next/cache';
import { Camera } from '@/types/camera';
import { LocationFormData } from '@/types/location';
import { StudioFormData } from '@/types/studio';
import { inferCameraType } from '@/lib/photos/inferCameraType';
import { serializeData } from '@/lib/utils/serialization';
import { getCachedData, setCachedData, clearCachedData } from '@/lib/worker-cache';

export async function ensureCameraExists(
    modelName: string,
    makeName: string = ''
): Promise<{ success: boolean; camera?: Camera; error?: string }> {
    try {
        const trimmedName = modelName?.trim();
        if (!trimmedName || trimmedName.length < 2 || trimmedName.length > 80) {
            return { success: false, error: 'Invalid camera model name length' };
        }

        const junkPatterns = ['undefined', 'null', '[object object]', 'unknown'];
        if (junkPatterns.includes(trimmedName.toLowerCase())) {
            return { success: false, error: 'Invalid camera model name string' };
        }

        const { getAdminFirestore } = await import('@/lib/firebaseAdmin');
        const db = getAdminFirestore();
        const normalizedName = trimmedName.toLowerCase();

        const snapshot = await db.collection('cameras').get();
        const existingDoc = snapshot.docs.find(
            (doc) => String(doc.data().name || '').trim().toLowerCase() === normalizedName
        );

        if (existingDoc) {
            const camera = {
                id: existingDoc.id,
                ...existingDoc.data(),
                createdAt: existingDoc.data().createdAt?.toDate() || null,
                updatedAt: existingDoc.data().updatedAt?.toDate() || null,
            } as Camera;
            return { success: true, camera: serializeData(camera) };
        }

        const inferredType = inferCameraType(trimmedName, makeName);
        const newCamera = {
            make: makeName.trim() || 'Generic',
            name: trimmedName,
            type: inferredType,
            sensorSize: '未設定',
            releasedYear: null,
            isRegistered: false,
            createdAt: new Date(),
            updatedAt: new Date(),
        };

        const ref = await db.collection('cameras').add(newCamera);
        await clearCachedData('cameras_list');
        revalidatePath('/admin/cameras');

        return {
            success: true,
            camera: serializeData({ id: ref.id, ...newCamera } as Camera),
        };
    } catch (error: any) {
        console.error('Error ensuring camera exists:', error);
        return { success: false, error: error.message };
    }
}

export async function ensureLocationExists(locationName: string, data: Partial<LocationFormData> = {}) {
    try {
        const trimmedName = locationName?.trim();
        if (!trimmedName) {
            return { success: true, exists: true };
        }

        const { getAdminFirestore } = await import('@/lib/firebaseAdmin');
        const db = getAdminFirestore();

        const querySnapshot = await db.collection('locations').where('name', '==', trimmedName).limit(1).get();
        const existingDoc = !querySnapshot.empty ? querySnapshot.docs[0] : null;

        if (existingDoc) {
            return { success: true, exists: true, id: existingDoc.id };
        }

        const newLocation = {
            name: trimmedName,
            type: data.type || 'other',
            note: data.note || '',
            address: data.address || '',
            addressZip: data.addressZip || '',
            addressPref: data.addressPref || '',
            addressCity: data.addressCity || '',
            latitude: data.latitude ?? null,
            longitude: data.longitude ?? null,
            createdAt: new Date(),
            updatedAt: new Date(),
        };

        const ref = await db.collection('locations').add(newLocation);
        await clearCachedData('locations_list');
        revalidatePath('/admin/locations');
        revalidatePath('/admin/studios');
        revalidatePath('/admin/photos/new');
        return { success: true, exists: false, id: ref.id };
    } catch (error: any) {
        console.error('Error ensuring location exists:', error);
        return { success: false, error: error.message };
    }
}

export async function ensureStudioExists(studioName: string, data: Partial<StudioFormData> = {}) {
    try {
        const trimmedName = studioName?.trim();
        if (!trimmedName) {
            return { success: true, exists: true };
        }

        const { getAdminFirestore } = await import('@/lib/firebaseAdmin');
        const db = getAdminFirestore();

        const normalizedName = trimmedName.toLowerCase();
        const snapshot = await db.collection('studios').get();
        const existingDoc = snapshot.docs.find(
            (doc) => String(doc.data().name || '').trim().toLowerCase() === normalizedName
        );

        if (existingDoc) {
            return { success: true, exists: true, id: existingDoc.id };
        }

        const newStudio = {
            name: trimmedName,
            url: data.url || '',
            addressZip: data.addressZip || '',
            addressPref: data.addressPref || '',
            addressCity: data.addressCity || '',
            address: data.address || '',
            latitude: data.latitude ?? null,
            longitude: data.longitude ?? null,
            createdAt: new Date(),
            updatedAt: new Date(),
        };

        const ref = await db.collection('studios').add(newStudio);
        await clearCachedData('studios_list');
        revalidatePath('/admin/studios');
        return { success: true, exists: false, id: ref.id };
    } catch (error: any) {
        console.error('Error ensuring studio exists:', error);
        return { success: false, error: error.message };
    }
}

export async function fetchAllSubjectsInternal() {
    const cacheKey = 'subjects_list';
    const cached = await getCachedData<any[]>(cacheKey);
    if (cached) {
        return cached;
    }

    const { getAdminFirestore } = await import('@/lib/firebaseAdmin');
    const db = getAdminFirestore();
    const snapshot = await db.collection('subjects').orderBy('name', 'asc').get();

    const subjects = snapshot.docs.map((doc) => {
        const d = doc.data();
        return {
            id: doc.id,
            name: d.name || '',
            snsUrl: d.snsUrl || '',
            notes: d.notes || '',
            realName: d.realName || '',
            showRealName: d.showRealName === true,
            birthday: d.birthday || '',
            birthYear: d.birthYear || '',
            birthMonth: d.birthMonth || '',
            birthDay: d.birthDay || '',
            modelId: d.modelId || '',
            approximateAge: d.approximateAge || '',
            showBirthYear: d.showBirthYear === true,
            showAge: d.showAge !== false,
            ageDisplayMode: d.ageDisplayMode || 'blurred',
            deceasedDate: d.deceasedDate || '',
            deceasedYear: d.deceasedYear || '',
            deceasedMonth: d.deceasedMonth || '',
            deceasedDay: d.deceasedDay || '',
            createdAt: d.createdAt?.toDate?.()?.toISOString() ?? d.createdAt ?? '',
            updatedAt: d.updatedAt?.toDate?.()?.toISOString() ?? d.updatedAt ?? '',
        };
    });

    await setCachedData(cacheKey, subjects, 3600);
    return subjects;
}
