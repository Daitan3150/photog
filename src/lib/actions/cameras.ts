'use server';

import { Camera, CameraFormData } from '@/types/camera';
import { revalidatePath, unstable_noStore } from 'next/cache';
import { serializeData } from '../utils/serialization';
import { inferCameraType } from '../photos/inferCameraType';
import { getCachedData, setCachedData, clearCachedData } from '@/lib/worker-cache';

/**
 * すべてのカメラデータを取得する（未登録のものも含む）
 */
export async function getCameras(): Promise<Camera[]> {
    try {
        unstable_noStore();
        const cacheKey = 'cameras_list';
        const cached = await getCachedData<Camera[]>(cacheKey);
        if (cached) {
            return cached;
        }

        const { getAdminFirestore } = await import('@/lib/firebaseAdmin');
        const db = getAdminFirestore();

        // 登録日の新しい順、または名前順でソート
        const snapshot = await db.collection('cameras').orderBy('name', 'asc').get();

        const cameras = snapshot.docs.map(doc => ({
            id: doc.id,
            ...doc.data(),
            createdAt: doc.data().createdAt?.toDate() || null,
            updatedAt: doc.data().updatedAt?.toDate() || null,
        })) as Camera[];

        await setCachedData('cameras_list', cameras, 3600);
        return serializeData(cameras);
    } catch (error) {
        console.error('Error getting cameras:', error);
        return [];
    }
}

/**
 * カメラを新規登録する
 */
export async function saveCamera(data: CameraFormData, idToken: string): Promise<{ success: boolean; id?: string; error?: string }> {
    try {
        const { verifyAdminSession } = await import('@/lib/server-auth');
        await verifyAdminSession(idToken);

        const { getAdminFirestore } = await import('@/lib/firebaseAdmin');
        const db = getAdminFirestore();
        const cameraRef = db.collection('cameras').doc();

        const newCamera = {
            ...data,
            createdAt: new Date(),
            updatedAt: new Date(),
        };

        await cameraRef.set(newCamera);
        await clearCachedData('cameras_list');

        revalidatePath('/admin/cameras');
        revalidatePath('/admin/photos/new');
        revalidatePath('/admin/photos/[id]');
        return { success: true, id: cameraRef.id };
    } catch (error: any) {
        console.error('Error saving camera:', error);
        return { success: false, error: error.message };
    }
}

/**
 * カメラ情報を更新する（登録完了時は isRegistered = true にする）
 */
export async function updateCamera(id: string, data: Partial<CameraFormData>, idToken: string): Promise<{ success: boolean; error?: string }> {
    try {
        const { verifyAdminSession } = await import('@/lib/server-auth');
        await verifyAdminSession(idToken);

        const { getAdminFirestore } = await import('@/lib/firebaseAdmin');
        const db = getAdminFirestore();
        const cameraRef = db.collection('cameras').doc(id);

        await cameraRef.update({
            ...data,
            updatedAt: new Date(),
        });
        await clearCachedData('cameras_list');

        revalidatePath('/admin/cameras');
        revalidatePath('/admin/photos/new');
        revalidatePath('/admin/photos/[id]');
        revalidatePath('/portfolio');
        return { success: true };
    } catch (error: any) {
        console.error('Error updating camera:', error);
        return { success: false, error: error.message };
    }
}

/**
 * カメラを削除する
 */
export async function deleteCamera(id: string, idToken: string): Promise<{ success: boolean; error?: string }> {
    try {
        const { verifyAdminSession } = await import('@/lib/server-auth');
        await verifyAdminSession(idToken);

        const { getAdminFirestore } = await import('@/lib/firebaseAdmin');
        const db = getAdminFirestore();
        await db.collection('cameras').doc(id).delete();
        await clearCachedData('cameras_list');

        revalidatePath('/admin/cameras');
        revalidatePath('/admin/photos/new');
        revalidatePath('/admin/photos/[id]');
        revalidatePath('/portfolio');
        return { success: true };
    } catch (error: any) {
        console.error('Error deleting camera:', error);
        return { success: false, error: error.message };
    }
}

/**
 * 🔀 未登録カメラを既存の正式登録済みカメラに統合する
 * @param sourceCameraId 統合元（未登録）カメラのID
 * @param targetCameraId 統合先（正式登録済み）カメラのID
 * @param idToken 管理者トークン
 */
export async function mergeCameras(
    sourceCameraId: string,
    targetCameraId: string,
    idToken: string
): Promise<{ success: boolean; updatedCount?: number; error?: string }> {
    try {
        if (!sourceCameraId || !targetCameraId || sourceCameraId === targetCameraId) {
            return { success: false, error: 'Invalid camera IDs' };
        }

        const { verifyAdminSession } = await import('@/lib/server-auth');
        await verifyAdminSession(idToken);

        const { getAdminFirestore } = await import('@/lib/firebaseAdmin');
        const db = getAdminFirestore();

        // 統合先カメラの存在確認
        const targetDoc = await db.collection('cameras').doc(targetCameraId).get();
        if (!targetDoc.exists) {
            return { success: false, error: 'Target camera not found' };
        }
        const targetCamera = targetDoc.data();

        // 統合元の写真を取得
        const photosSnapshot = await db.collection('photos').where('cameraId', '==', sourceCameraId).get();

        const batch = db.batch();
        let count = 0;

        photosSnapshot.docs.forEach((doc) => {
            batch.update(doc.ref, {
                cameraId: targetCameraId,
                cameraType: targetCamera?.type || null,
                updatedAt: new Date(),
            });
            count++;
        });

        // 統合元の未登録カメラデータを削除
        const sourceRef = db.collection('cameras').doc(sourceCameraId);
        batch.delete(sourceRef);

        await batch.commit();
        await clearCachedData('cameras_list');

        revalidatePath('/admin/cameras');
        revalidatePath('/admin/photos/new');
        revalidatePath('/admin/photos/[id]');
        revalidatePath('/portfolio');

        return { success: true, updatedCount: count };
    } catch (error: any) {
        console.error('Error merging cameras:', error);
        return { success: false, error: error.message };
    }
}

