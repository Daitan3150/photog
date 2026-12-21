'use server';

import { Studio, StudioFormData } from '@/types/studio';
import { revalidatePath } from 'next/cache';
import { serializeData } from '../utils/serialization';
import { getCachedData, setCachedData, clearCachedData } from '@/lib/worker-cache';

/**
 * スタジオ一覧を取得する
 */
export async function getStudios(idToken?: string): Promise<Studio[]> {
    try {
        const cacheKey = 'studios_list';
        const cached = await getCachedData<Studio[]>(cacheKey);
        if (cached) {
            return cached;
        }

        const { getAdminFirestore } = await import('@/lib/firebaseAdmin');
        const db = getAdminFirestore();

        const snapshot = await db.collection('studios').orderBy('name', 'asc').get();

        const studios = snapshot.docs.map(doc => ({
            id: doc.id,
            ...doc.data(),
            createdAt: doc.data().createdAt?.toDate() || null,
            updatedAt: doc.data().updatedAt?.toDate() || null,
        })) as Studio[];

        await setCachedData('studios_list', studios, 3600);
        return serializeData(studios);
    } catch (error) {
        console.error('Error getting studios:', error);
        return [];
    }
}

/**
 * スタジオを保存（新規作成）する
 */
export async function saveStudio(data: StudioFormData, idToken: string): Promise<{ success: boolean; id?: string; error?: string }> {
    try {
        const { verifyAdminSession } = await import('@/lib/server-auth');
        await verifyAdminSession(idToken);

        const { getAdminFirestore } = await import('@/lib/firebaseAdmin');
        const db = getAdminFirestore();
        const studioRef = db.collection('studios').doc();

        const newStudio = {
            ...data,
            createdAt: new Date(),
            updatedAt: new Date(),
        };

        await studioRef.set(newStudio);
        await clearCachedData('studios_list');

        revalidatePath('/admin/studios');
        return { success: true, id: studioRef.id };
    } catch (error: any) {
        console.error('Error saving studio:', error);
        return { success: false, error: error.message };
    }
}

/**
 * スタジオを更新する
 */
export async function updateStudio(id: string, data: Partial<StudioFormData>, idToken: string): Promise<{ success: boolean; error?: string }> {
    try {
        const { verifyAdminSession } = await import('@/lib/server-auth');
        await verifyAdminSession(idToken);

        const { getAdminFirestore } = await import('@/lib/firebaseAdmin');
        const db = getAdminFirestore();
        const studioRef = db.collection('studios').doc(id);

        await studioRef.update({
            ...data,
            updatedAt: new Date(),
        });
        await clearCachedData('studios_list');

        revalidatePath('/admin/studios');
        return { success: true };
    } catch (error: any) {
        console.error('Error updating studio:', error);
        return { success: false, error: error.message };
    }
}

/**
 * 削除する
 */
export async function deleteStudio(id: string, idToken: string): Promise<{ success: boolean; error?: string }> {
    try {
        const { verifyAdminSession } = await import('@/lib/server-auth');
        await verifyAdminSession(idToken);

        const { getAdminFirestore } = await import('@/lib/firebaseAdmin');
        const db = getAdminFirestore();
        await db.collection('studios').doc(id).delete();
        await clearCachedData('studios_list');

        revalidatePath('/admin/studios');
        return { success: true };
    } catch (error: any) {
        console.error('Error deleting studio:', error);
        return { success: false, error: error.message };
    }
}

/**
 * 郵便番号から住所を取得する (Server Action to avoid CORS)
 */
export async function getZipAddressAction(zipCode: string) {
    try {
        const zip = zipCode.replace(/[^0-9]/g, '');
        const res = await fetch(`https://zipcloud.ibsnet.co.jp/api/search?zipcode=${zip}`);
        const data = await res.json();
        return data;
    } catch (error) {
        console.error('Zip lookup failed:', error);
        return { status: 500, message: 'Internal Server Error' };
    }
}
