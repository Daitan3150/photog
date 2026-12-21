'use server';

import { revalidatePath } from 'next/cache';
import * as crypto from 'crypto';

// Removed top-level imports to prevent client-side leak
// Removed top-level admin import to prevent client-side leak

interface RegisterUserResult {
    success: boolean;
    error?: string;
}

function generateModelId(): string {
    return `M-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
}

export async function registerWithInvitation(formData: FormData): Promise<RegisterUserResult> {
    const email = String(formData.get('email') || '').trim();
    const password = String(formData.get('password') || '');
    const displayName = String(formData.get('displayName') || '').trim();
    const code = String(formData.get('code') || '').trim().toUpperCase();
    const snsLinksJson = formData.get('snsLinks') as string;

    if (!email || !password || !displayName || !code) {
        return { success: false, error: 'All fields are required.' };
    }
    if (password.length < 8) {
        return { success: false, error: 'Password must be at least 8 characters.' };
    }

    const { getAdminFirestore, getAdminAuth } = await import('@/lib/firebaseAdmin');
    const db = getAdminFirestore();
    const auth = getAdminAuth();

    try {
        // 1. Verify Invitation Code
        const codesSnapshot = await db.collection('invitation_codes')
            .where('code', '==', code)
            .where('isUsed', '==', false)
            .limit(1)
            .get();

        if (codesSnapshot.empty) {
            return { success: false, error: 'Invalid or already used invitation code.' };
        }

        const codeDoc = codesSnapshot.docs[0];

        // 2. Create Firebase Auth User
        const userRecord = await auth.createUser({
            email,
            password,
            displayName,
        });

        // 3. Atomically verify code is still unused, mark it used, and create profile
        try {
            await db.runTransaction(async (transaction) => {
                const freshCodeSnap = await transaction.get(codeDoc.ref);
                if (!freshCodeSnap.exists || freshCodeSnap.data()?.isUsed === true) {
                    throw new Error('INVITATION_ALREADY_USED');
                }

                // Mark code used
                transaction.update(codeDoc.ref, {
                    isUsed: true,
                    usedBy: userRecord.uid,
                    usedAt: new Date().toISOString(),
                });

                const userRef = db.collection('users').doc(userRecord.uid);
                transaction.set(userRef, {
                    uid: userRecord.uid,
                    email,
                    displayName,
                    role: 'model', // Default role for invited users
                    modelId: generateModelId(),
                    snsLinks: snsLinksJson ? JSON.parse(snsLinksJson) : [],
                    createdAt: new Date().toISOString(),
                    invitedByCode: codeDoc.id,
                });
            });
        } catch (txError) {
            // Roll back auth user if invitation was concurrently consumed
            await auth.deleteUser(userRecord.uid).catch(() => {});
            throw txError;
        }

        revalidatePath('/admin/users');
        return { success: true };

    } catch (error: any) {
        if (error?.message === 'INVITATION_ALREADY_USED') {
            return { success: false, error: 'Invalid or already used invitation code.' };
        }
        console.error('Registration failed:', error);
        return { success: false, error: error.message || 'Registration failed.' };
    }
}

export async function checkInvitationCode(code: string): Promise<{ success: boolean; error?: string }> {
    const normalized = String(code || '').trim().toUpperCase();
    if (!normalized) return { success: false, error: 'Code is required.' };
    try {
        const { getAdminFirestore } = await import('@/lib/firebaseAdmin');
        const db = getAdminFirestore();

        const codesSnapshot = await db.collection('invitation_codes')
            .where('code', '==', normalized)
            .where('isUsed', '==', false)
            .limit(1)
            .get();

        if (codesSnapshot.empty) {
            return { success: false, error: 'Invalid or already used invitation code.' };
        }

        return { success: true };
    } catch (e: any) {
        return { success: false, error: e.message || 'Error checking code.' };
    }
}

export async function registerSocialUser(data: {
    idToken: string;
    displayName: string;
    code: string;
    snsLinksJson?: string;
}): Promise<RegisterUserResult> {
    const { idToken, displayName, code, snsLinksJson } = data;
    const normalizedCode = String(code || '').trim().toUpperCase();

    if (!idToken || !normalizedCode) {
        return { success: false, error: 'Authentication token and code are required.' };
    }

    try {
        const { verifyAuthenticatedUser } = await import('@/lib/server-auth');
        const verified = await verifyAuthenticatedUser(idToken);
        const uid = verified.uid;
        const email = verified.email;

        const { getAdminFirestore } = await import('@/lib/firebaseAdmin');
        const db = getAdminFirestore();

        // 1. Verify Invitation Code
        const codesSnapshot = await db.collection('invitation_codes')
            .where('code', '==', normalizedCode)
            .where('isUsed', '==', false)
            .limit(1)
            .get();

        if (codesSnapshot.empty) {
            return { success: false, error: 'Invalid or already used invitation code.' };
        }

        const codeDoc = codesSnapshot.docs[0];

        // 2. Atomically re-check code, mark used & create user profile
        await db.runTransaction(async (transaction) => {
            const freshCodeSnap = await transaction.get(codeDoc.ref);
            if (!freshCodeSnap.exists || freshCodeSnap.data()?.isUsed === true) {
                throw new Error('INVITATION_ALREADY_USED');
            }

            const userRef = db.collection('users').doc(uid);
            const userDoc = await transaction.get(userRef);

            if (!userDoc.exists) {
                transaction.set(userRef, {
                    uid,
                    email: email || '',
                    displayName: String(displayName || '').trim() || 'Social User',
                    role: 'model',
                    modelId: generateModelId(),
                    snsLinks: snsLinksJson ? JSON.parse(snsLinksJson) : [],
                    createdAt: new Date().toISOString(),
                    invitedByCode: codeDoc.id,
                });
            }

            transaction.update(codeDoc.ref, {
                isUsed: true,
                usedBy: uid,
                usedAt: new Date().toISOString(),
            });
        });

        revalidatePath('/admin/users');
        return { success: true };

    } catch (error: any) {
        if (error?.message === 'INVITATION_ALREADY_USED') {
            return { success: false, error: 'Invalid or already used invitation code.' };
        }
        console.error('Social registration failed:', error);
        return { success: false, error: error.message || 'Social registration failed.' };
    }
}
