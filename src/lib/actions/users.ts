'use server';

import { getCachedData, setCachedData, clearCachedData } from '@/lib/worker-cache';

// Removed top-level import to prevent client-side leak
// Removed top-level firebase-admin imports to fix client-side leaks

export type SnsLink = {
    type: 'X' | 'Instagram' | 'TikTok' | 'YouTube' | 'Threads' | 'Other';
    value: string; // Can be URL or ID
};

export type UserData = {
    uid: string;
    email: string;
    displayName: string;
    modelId?: string;
    photoURL?: string;
    description?: string; // Profile description
    snsLinks?: SnsLink[];
    photoCount: number;
    createdAt: string;
    lastLoginAt?: string;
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
};

async function fetchAllUsersInternal(): Promise<{ success: boolean; users?: UserData[]; error?: string }> {
    const cacheKey = 'users_list';
    const cached = await getCachedData<UserData[]>(cacheKey);
    if (cached) {
        return { success: true, users: cached };
    }

    try {
        const { getAdminAuth, getAdminFirestore } = await import('@/lib/firebaseAdmin');
        const adminAuth = getAdminAuth();
        const adminDb = getAdminFirestore();

        // 1. List all users from Firebase Auth
        const listUsersResult = await adminAuth.listUsers(100); // Limit to 100 for now
        const authUsers = listUsersResult.users;

        // 2. Fetch additional data from Firestore 'users' collection
        const usersRef = adminDb.collection('users');
        const snapshot = await usersRef.get();
        const firestoreDataMap = new Map();

        snapshot.docs.forEach((doc: any) => {
            firestoreDataMap.set(doc.id, doc.data());
        });

        // 3. Avoid scanning the entire photos collection.
        //    If photoCount is tracked on the user document, use it; otherwise default to 0.
        const photoCounts = new Map<string, number>();

        // 4. Merge data
        const users: UserData[] = authUsers.map((user: any) => {
            const firestoreData = firestoreDataMap.get(user.uid) || {};

            return {
                uid: user.uid,
                email: user.email || '',
                displayName: firestoreData.displayName || user.displayName || 'No Name',
                modelId: firestoreData.modelId || '',
                photoURL: firestoreData.photoURL || user.photoURL || '',
                description: firestoreData.description || '',
                snsLinks: firestoreData.snsLinks || [],
                photoCount: Number(firestoreData.photoCount || photoCounts.get(user.uid) || 0),
                createdAt: user.metadata.creationTime,
                lastLoginAt: user.metadata.lastSignInTime,
                realName: firestoreData.realName || '',
                showRealName: firestoreData.showRealName === true,
                birthday: firestoreData.birthday || '',
                birthYear: firestoreData.birthYear || '',
                birthMonth: firestoreData.birthMonth || '',
                birthDay: firestoreData.birthDay || '',
                approximateAge: firestoreData.approximateAge || '',
                showBirthYear: firestoreData.showBirthYear === true,
                showAge: firestoreData.showAge !== false,
                ageDisplayMode: firestoreData.ageDisplayMode || 'blurred',
                deceasedDate: firestoreData.deceasedDate || '',
                deceasedYear: firestoreData.deceasedYear || '',
                deceasedMonth: firestoreData.deceasedMonth || '',
                deceasedDay: firestoreData.deceasedDay || '',
            };
        });

        await setCachedData(cacheKey, users, 900);
        return { success: true, users };
    } catch (error) {
        console.error('Error fetching users:', error);
        return { success: false, error: 'Failed to fetch users' };
    }
}

export async function getUsers(idToken: string): Promise<{ success: boolean; users?: UserData[]; error?: string }> {
    try {
        const { verifyAdminSession } = await import('@/lib/server-auth');
        await verifyAdminSession(idToken);
        return await fetchAllUsersInternal();
    } catch (error: any) {
        console.error('Unauthorized getUsers attempt:', error);
        return { success: false, error: error?.message || '管理者権限が必要です。' };
    }
}

export async function getMyProfile(idToken: string): Promise<{ success: boolean; data?: any; error?: string }> {
    try {
        const { getAdminAuth, getAdminFirestore } = await import('@/lib/firebaseAdmin');
        const auth = getAdminAuth();
        const decodedToken = await auth.verifyIdToken(idToken);
        const cacheKey = `my_profile_${decodedToken.uid}`;
        const cached = await getCachedData<any>(cacheKey);
        if (cached) {
            return { success: true, data: cached };
        }

        const db = getAdminFirestore();

        const userDoc = await db.collection('users').doc(decodedToken.uid).get();
        if (!userDoc.exists) {
            return { success: false, error: 'User not found' };
        }

        const data = userDoc.data();
        await setCachedData(cacheKey, data, 300);
        return { success: true, data };
    } catch (error: any) {
        console.error('Error fetching my profile:', error);
        return { success: false, error: error.message };
    }
}

export async function updateMySnsLinks(snsLinks: SnsLink[], idToken: string): Promise<{ success: boolean; error?: string }> {
    try {
        const { getAdminAuth, getAdminFirestore } = await import('@/lib/firebaseAdmin');
        const auth = getAdminAuth();
        const decodedToken = await auth.verifyIdToken(idToken);
        const db = getAdminFirestore();

        await db.collection('users').doc(decodedToken.uid).update({
            snsLinks,
            updatedAt: new Date().toISOString()
        });
        await Promise.all([
            clearCachedData(`my_profile_${decodedToken.uid}`),
            clearCachedData('users_list'),
            clearCachedData('public_models'),
        ]);

        return { success: true };
    } catch (error: any) {
        console.error('Error updating SNS links:', error);
        return { success: false, error: error.message };
    }
}

export async function getAllSnsCandidates(): Promise<{ success: boolean; candidates: string[] }> {
    const cacheKey = 'sns_candidates';
    const cached = await getCachedData<string[]>(cacheKey);
    if (cached) {
        return { success: true, candidates: cached };
    }

    try {
        const cachedUsers = await getCachedData<UserData[]>('users_list');
        const users = cachedUsers ?? (await fetchAllUsersInternal()).users ?? [];

        const candidates = new Set<string>();
        users.forEach((user: any) => {
            if (user.snsLinks && Array.isArray(user.snsLinks)) {
                user.snsLinks.forEach((link: SnsLink) => {
                    if (link.value) candidates.add(link.value);
                });
            }
        });

        const candidateList = Array.from(candidates);
        await setCachedData(cacheKey, candidateList, 3600);
        return { success: true, candidates: candidateList };
    } catch (error) {
        console.error('Error fetching SNS candidates:', error);
        return { success: false, candidates: [] };
    }
}

export async function updateMyProfile(data: { displayName?: string; photoURL?: string }, idToken: string): Promise<{ success: boolean; error?: string }> {
    try {
        const { getAdminAuth, getAdminFirestore } = await import('@/lib/firebaseAdmin');
        const auth = getAdminAuth();
        const decodedToken = await auth.verifyIdToken(idToken);
        const db = getAdminFirestore();

        await db.collection('users').doc(decodedToken.uid).update({
            ...(data.displayName ? { displayName: data.displayName } : {}),
            ...(data.photoURL ? { photoURL: data.photoURL } : {}),
            updatedAt: new Date().toISOString()
        });
        await Promise.all([
            clearCachedData(`my_profile_${decodedToken.uid}`),
            clearCachedData('users_list'),
            clearCachedData('public_models'),
        ]);

        // Also update Firebase Auth profile for consistency
        await auth.updateUser(decodedToken.uid, {
            ...(data.displayName ? { displayName: data.displayName } : {}),
            ...(data.photoURL ? { photoURL: data.photoURL } : {})
        });

        return { success: true };
    } catch (error: any) {
        console.error('Error updating my profile:', error);
        return { success: false, error: error.message };
    }
}

/**
 * 管理者が指定したユーザーのパスワードを強制変更するためのサーバーアクション。
 * 管理者セッショントークン (idToken) による認可チェックが必須です。
 */
export async function adminResetUserPassword(uid: string, newPassword: string, idToken: string) {
    try {
        const { verifyAdminSession } = await import('@/lib/server-auth');
        await verifyAdminSession(idToken);

        const { getAdminAuth } = await import('@/lib/firebaseAdmin');
        const auth = getAdminAuth();

        if (!uid || !newPassword || newPassword.length < 8) {
            return {
                success: false,
                error: '無効なリクエストです(パスワードは8文字以上必須)。'
            };
        }

        // Firebase Admin SDKによるパスワードの直接更新
        await auth.updateUser(uid, {
            password: newPassword
        });

        console.log(`[Admin Action] Password updated for user ${uid}`);

        return {
            success: true,
            error: null
        };
    } catch (e: any) {
        console.error('Admin password reset error:', e);
        return {
            success: false,
            error: e.message || 'パスワード変更処理中にエラーが発生しました。'
        };
    }
}

/**
 * 管理者が指定したユーザーのプロフィール（本名、生年月日、没年月日、表示名）を更新するためのサーバーアクション。
 * 管理者セッショントークン (idToken) による認可チェックが必須です。
 */
export async function adminUpdateUserProfile(
    uid: string,
    data: {
        displayName?: string;
        modelId?: string;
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
    },
    idToken: string
): Promise<{ success: boolean; error?: string }> {
    try {
        const { verifyAdminSession } = await import('@/lib/server-auth');
        await verifyAdminSession(idToken);

        const { getAdminAuth, getAdminFirestore } = await import('@/lib/firebaseAdmin');
        const auth = getAdminAuth();
        const db = getAdminFirestore();

        const updateData: any = {};
        if (data.displayName !== undefined) updateData.displayName = data.displayName;
        if (data.realName !== undefined) updateData.realName = data.realName;
        if (data.modelId !== undefined) updateData.modelId = data.modelId || null;
        if (data.showRealName !== undefined) updateData.showRealName = data.showRealName;
        if (data.birthday !== undefined) updateData.birthday = data.birthday;
        if (data.birthYear !== undefined) updateData.birthYear = data.birthYear;
        if (data.birthMonth !== undefined) updateData.birthMonth = data.birthMonth;
        if (data.birthDay !== undefined) updateData.birthDay = data.birthDay;
        if (data.approximateAge !== undefined) updateData.approximateAge = data.approximateAge;
        if (data.showBirthYear !== undefined) updateData.showBirthYear = data.showBirthYear;
        if (data.showAge !== undefined) updateData.showAge = data.showAge;
        if (data.ageDisplayMode !== undefined) updateData.ageDisplayMode = data.ageDisplayMode;
        if (data.deceasedDate !== undefined) updateData.deceasedDate = data.deceasedDate;
        if (data.deceasedYear !== undefined) updateData.deceasedYear = data.deceasedYear;
        if (data.deceasedMonth !== undefined) updateData.deceasedMonth = data.deceasedMonth;
        if (data.deceasedDay !== undefined) updateData.deceasedDay = data.deceasedDay;
        updateData.updatedAt = new Date().toISOString();

        await db.collection('users').doc(uid).set(updateData, { merge: true });
        await Promise.all([
            clearCachedData('users_list'),
            clearCachedData('public_models'),
        ]);

        // 表示名が更新された場合、Auth側も同期する
        if (data.displayName) {
            await auth.updateUser(uid, {
                displayName: data.displayName
            });
        }

        return { success: true };
    } catch (error: any) {
        console.error('Admin user profile update error:', error);
        return {
            success: false,
            error: error.message || 'ユーザー情報の更新中にエラーが発生しました。'
        };
    }
}

/**
 * 一般公開ページでモデルの生没年情報を取得するためのサーバーアクション。
 * 個人情報（本名、メールアドレス、UID等）は含めず、安全に取得します。
 */
export async function getPublicModels(): Promise<{ 
    success: boolean; 
    models?: { 
        displayName: string; 
        name?: string;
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
    }[]; 
    error?: string 
}> {
    const cacheKey = 'public_models';
    const cached = await getCachedData<{ displayName: string; name?: string; showRealName?: boolean;
        birthday?: string; birthYear?: string; birthMonth?: string; birthDay?: string; approximateAge?: string;
        showBirthYear?: boolean; showAge?: boolean; ageDisplayMode?: 'blurred' | 'formal'; deceasedDate?: string;
        deceasedYear?: string; deceasedMonth?: string; deceasedDay?: string; }[]>(cacheKey);
    if (cached) {
        return { success: true, models: cached };
    }

    try {
        const cachedUsers = await getCachedData<UserData[]>('users_list');
        const cachedSubjects = await getCachedData<any[]>('subjects_list');

        let usersData: UserData[] = cachedUsers ?? [];
        let subjectsData: any[] = cachedSubjects ?? [];

        if (usersData.length === 0) {
            const usersResult = await fetchAllUsersInternal();
            usersData = usersResult.users || [];
        }

        if (subjectsData.length === 0) {
            const { fetchAllSubjectsInternal } = await import('@/lib/server/ensure-master');
            subjectsData = await fetchAllSubjectsInternal();
        }

        const userModels = usersData.map((data: any) => ({
            displayName: data.displayName || 'No Name',
            name: data.showRealName === true ? (data.realName || '') : '',
            showRealName: data.showRealName === true,
            birthday: data.birthday || '',
            birthYear: data.birthYear || '',
            birthMonth: data.birthMonth || '',
            birthDay: data.birthDay || '',
            approximateAge: data.approximateAge || '',
            showBirthYear: data.showBirthYear === true,
            showAge: data.showAge !== false,
            ageDisplayMode: data.ageDisplayMode || 'blurred',
            deceasedDate: data.deceasedDate || '',
            deceasedYear: data.deceasedYear || '',
            deceasedMonth: data.deceasedMonth || '',
            deceasedDay: data.deceasedDay || '',
        }));

        const subjectModels = subjectsData.map((data: any) => ({
            displayName: data.name || 'No Name',
            name: data.showRealName === true ? (data.realName || '') : '',
            showRealName: data.showRealName === true,
            birthday: data.birthday || '',
            birthYear: data.birthYear || '',
            birthMonth: data.birthMonth || '',
            birthDay: data.birthDay || '',
            approximateAge: data.approximateAge || '',
            showBirthYear: data.showBirthYear === true,
            showAge: data.showAge !== false,
            ageDisplayMode: data.ageDisplayMode || 'blurred',
            deceasedDate: data.deceasedDate || '',
            deceasedYear: data.deceasedYear || '',
            deceasedMonth: data.deceasedMonth || '',
            deceasedDay: data.deceasedDay || '',
        }));

        const models = [...userModels, ...subjectModels];
        await setCachedData(cacheKey, models, 3600);
        return { success: true, models };
    } catch (error: any) {
        console.error('Error fetching public models:', error);
        return { 
            success: false, 
            error: error.message || 'モデル情報の取得中にエラーが発生しました。' 
        };
    }
}
