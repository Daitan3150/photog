'use server';

import { revalidatePath } from 'next/cache';
import { getCachedData, setCachedData, clearCachedData } from '@/lib/worker-cache';

export interface Subject {
    id: string;
    name: string;
    modelId?: string;
    snsUrl?: string;
    notes?: string;
    realName?: string;
    showRealName?: boolean;
    birthday?: string;
    birthYear?: string;
    birthMonth?: string;
    birthDay?: string;
    approximateAge?: string;
    showBirthYear?: boolean;
    showAge?: boolean;
    ageDisplayMode?: 'blurred' | 'formal';
    deceasedDate?: string;
    deceasedYear?: string;
    deceasedMonth?: string;
    deceasedDay?: string;
    createdAt?: string;
}

export interface SubjectFormData {
    name: string;
    modelId?: string;
    snsUrl?: string;
    notes?: string;
    realName?: string;
    showRealName?: boolean;
    birthday?: string;
    birthYear?: string;
    birthMonth?: string;
    birthDay?: string;
    approximateAge?: string;
    showBirthYear?: boolean;
    showAge?: boolean;
    ageDisplayMode?: 'blurred' | 'formal';
    deceasedDate?: string;
    deceasedYear?: string;
    deceasedMonth?: string;
    deceasedDay?: string;
}

const COLLECTION_NAME = 'subjects';

export async function getSubjects(idToken: string) {
    try {
        const { verifyAuthenticatedUser } = await import('@/lib/server-auth');
        await verifyAuthenticatedUser(idToken);

        const { fetchAllSubjectsInternal } = await import('@/lib/server/ensure-master');
        const subjects = await fetchAllSubjectsInternal() as Subject[];
        return { success: true, data: subjects };
    } catch (error: any) {
        console.error('Error fetching subjects:', error);
        return { success: false, data: [] as Subject[], error: error.message };
    }
}

export async function saveSubject(data: SubjectFormData, idToken: string) {
    try {
        const { verifyAdminSession } = await import('@/lib/server-auth');
        await verifyAdminSession(idToken);

        const { getAdminFirestore } = await import('@/lib/firebaseAdmin');
        const db = getAdminFirestore();

        const trimmedName = String(data.name || '').trim();
        if (!trimmedName || trimmedName.length > 100) {
            return { success: false, error: 'モデル名が無効です。' };
        }

        // Check if name already exists (optional, but good for consistency)
        const existing = await db.collection(COLLECTION_NAME).where('name', '==', trimmedName).get();
        if (!existing.empty) {
            // If exists, we could return error or just update. Let's return error for explicit management.
            return { success: false, error: 'この名前のモデルは既に登録されています。' };
        }

        const docRef = await db.collection(COLLECTION_NAME).add({
            ...data,
            name: trimmedName,
            modelId: data.modelId || null,
            createdAt: new Date(),
        });

        await Promise.all([
            clearCachedData('subjects_list'),
            clearCachedData('public_models'),
        ]);
        revalidatePath('/admin/subjects');
        return { success: true, id: docRef.id };
    } catch (error: any) {
        console.error('Error saving subject:', error);
        return { success: false, error: error.message };
    }
}

export async function updateSubject(id: string, data: Partial<SubjectFormData>, idToken: string) {
    try {
        const { verifyAdminSession } = await import('@/lib/server-auth');
        await verifyAdminSession(idToken);

        const { getAdminFirestore } = await import('@/lib/firebaseAdmin');
        const db = getAdminFirestore();

        await db.collection(COLLECTION_NAME).doc(id).update({
            ...data,
            ...(data.modelId !== undefined ? { modelId: data.modelId || null } : {}),
            updatedAt: new Date(),
        });

        await Promise.all([
            clearCachedData('subjects_list'),
            clearCachedData('public_models'),
        ]);
        revalidatePath('/admin/subjects');
        return { success: true };
    } catch (error: any) {
        console.error('Error updating subject:', error);
        return { success: false, error: error.message };
    }
}

export async function deleteSubject(id: string, idToken: string) {
    try {
        const { verifyAdminSession } = await import('@/lib/server-auth');
        await verifyAdminSession(idToken);

        const { getAdminFirestore } = await import('@/lib/firebaseAdmin');
        const db = getAdminFirestore();

        await db.collection(COLLECTION_NAME).doc(id).delete();

        await Promise.all([
            clearCachedData('subjects_list'),
            clearCachedData('public_models'),
        ]);
        revalidatePath('/admin/subjects');
        return { success: true };
    } catch (error: any) {
        console.error('Error deleting subject:', error);
        return { success: false, error: error.message };
    }
}
