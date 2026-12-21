import 'server-only';
import { getAdminAuth, getAdminFirestore } from '@/lib/firebaseAdmin';

const DEFAULT_SUPER_ADMIN_EMAILS = [
    'daitan10618@icloud.com',
    'daitan10618@gmail.com',
    'new.sasuke.sakura@gmail.com',
];

export const SUPER_ADMIN_EMAILS: string[] = process.env.SUPER_ADMIN_EMAILS
    ? process.env.SUPER_ADMIN_EMAILS.split(',').map((e) => e.trim().toLowerCase()).filter(Boolean)
    : DEFAULT_SUPER_ADMIN_EMAILS;

export function isSuperAdminEmail(email?: string | null): boolean {
    if (!email) return false;
    return SUPER_ADMIN_EMAILS.includes(email.toLowerCase());
}

export interface VerifiedUser {
    uid: string;
    email: string;
}

export interface VerifiedAdminUser extends VerifiedUser {
    isSuperAdmin: boolean;
}

/**
 * 渡された Firebase ID トークンを検証し、ログイン済みユーザー情報を返します。
 */
export async function verifyAuthenticatedUser(idToken?: string | null): Promise<VerifiedUser> {
    if (!idToken || typeof idToken !== 'string') {
        throw new Error('認証トークンが指定されていないか無効です。');
    }

    const auth = getAdminAuth();
    const decodedToken = await auth.verifyIdToken(idToken);
    return {
        uid: decodedToken.uid,
        email: decodedToken.email || '',
    };
}

/**
 * 指定ユーザーが管理者かどうかを確認します。
 */
export async function isAdminUser(uid: string, email?: string | null): Promise<{ isAdmin: boolean; isSuperAdmin: boolean }> {
    const isSuperAdmin = isSuperAdminEmail(email);
    if (isSuperAdmin) {
        return { isAdmin: true, isSuperAdmin: true };
    }

    const db = getAdminFirestore();
    const userDoc = await db.collection('users').doc(uid).get();
    return {
        isAdmin: userDoc.exists && userDoc.data()?.role === 'admin',
        isSuperAdmin: false,
    };
}

/**
 * 渡された Firebase ID トークンを検証し、リクエスト元が管理者であることを確認します。
 */
export async function verifyAdminSession(idToken?: string | null): Promise<VerifiedAdminUser> {
    const { uid, email } = await verifyAuthenticatedUser(idToken);
    const { isAdmin, isSuperAdmin } = await isAdminUser(uid, email);
    if (!isAdmin) {
        throw new Error('管理者権限が必要です。');
    }

    return { uid, email, isSuperAdmin };
}

/**
 * 渡された Firebase ID トークンを検証し、リクエスト元が最上位管理者であることを確認します。
 */
export async function verifySuperAdminSession(idToken?: string | null): Promise<VerifiedAdminUser> {
    const { uid, email } = await verifyAuthenticatedUser(idToken);
    if (!isSuperAdminEmail(email)) {
        throw new Error('権限がありません。最上位管理者のみ実行可能です。');
    }
    return { uid, email, isSuperAdmin: true };
}
