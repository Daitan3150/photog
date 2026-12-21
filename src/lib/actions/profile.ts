'use server';

import { getCachedData, setCachedData, clearCachedData } from '@/lib/worker-cache';
// Removed top-level imports to prevent client-side leak
// Removed redundant types or top-level leaks
import { Profile } from '../firebase/profile';

interface SaveProfileResult {
    success: boolean;
    error?: string;
}

export async function updateProfile(data: Profile, idToken: string): Promise<SaveProfileResult> {
    try {
        const { getAdminFirestore } = await import('@/lib/firebaseAdmin');
        const { verifySuperAdminSession } = await import('@/lib/server-auth');
        await verifySuperAdminSession(idToken);

        const db = getAdminFirestore();
        const profileRef = db.collection('settings').doc('profile');

        await profileRef.set({
            ...data,
            updatedAt: new Date().toISOString(),
        }, { merge: true });

        await Promise.all([
            clearCachedData('site_profile'),
            clearCachedData('exif_suggestions'),
        ]);

        const { revalidatePath } = await import('next/cache');
        revalidatePath('/about');
        revalidatePath('/admin/profile');
        revalidatePath('/admin/lenses');
        revalidatePath('/portfolio');

        return { success: true };
    } catch (error: any) {
        console.error('Error updating profile:', error);
        return { success: false, error: error.message };
    }
}

export async function getProfileServer() {
    try {
        const cached = await getCachedData<Profile>('site_profile');
        if (cached) {
            return { success: true, data: cached };
        }

        const { getAdminFirestore } = await import('@/lib/firebaseAdmin');
        const db = getAdminFirestore();
        const profileDoc = await db.collection('settings').doc('profile').get();

        if (!profileDoc.exists) {
            return { success: false, error: 'Profile not found', data: null };
        }

        const data = profileDoc.data() as Profile;
        await setCachedData('site_profile', data, 3600);
        return { success: true, data };
    } catch (error: any) {
        console.error('Error fetching profile:', error);
        return { success: false, error: error.message, data: null };
    }
}
