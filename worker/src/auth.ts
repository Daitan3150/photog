import { createRemoteJWKSet, jwtVerify } from 'jose';
import { Env } from './types';
import { getAccessToken } from './firestore';

const FIREBASE_PROJECT_ID = 'daitan-portfolio';
const JWKS_URL = `https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com`;

const JWKS = createRemoteJWKSet(new URL(JWKS_URL));

const DEFAULT_SUPER_ADMIN_EMAILS = [
    'daitan10618@icloud.com',
    'daitan10618@gmail.com',
    'new.sasuke.sakura@gmail.com',
];

export function isSuperAdminEmail(env: Env, email?: string): boolean {
    if (!email) return false;
    const allowList = env.SUPER_ADMIN_EMAILS
        ? env.SUPER_ADMIN_EMAILS.split(',').map((e) => e.trim().toLowerCase()).filter(Boolean)
        : DEFAULT_SUPER_ADMIN_EMAILS;
    return allowList.includes(email.toLowerCase());
}

export async function verifyFirebaseToken(token: string): Promise<{ uid: string; email?: string } | null> {
    try {
        const { payload } = await jwtVerify(token, JWKS, {
            issuer: `https://securetoken.google.com/${FIREBASE_PROJECT_ID}`,
            audience: FIREBASE_PROJECT_ID,
            algorithms: ['RS256'],
        });

        if (!payload.sub) return null;

        return {
            uid: payload.sub,
            email: payload.email as string | undefined,
        };
    } catch (error) {
        console.error('Token verification failed:', error);
        return null;
    }
}

export async function isWorkerAdmin(env: Env, user: { uid: string; email?: string }): Promise<boolean> {
    if (isSuperAdminEmail(env, user.email)) {
        return true;
    }

    try {
        const accessToken = await getAccessToken(env);
        const url = `https://firestore.googleapis.com/v1/projects/${env.FIREBASE_PROJECT_ID}/databases/(default)/documents/users/${encodeURIComponent(user.uid)}`;
        const res = await fetch(url, {
            headers: {
                Authorization: `Bearer ${accessToken}`,
            },
        });
        if (!res.ok) return false;
        const doc = await res.json<{ fields?: { role?: { stringValue?: string } } }>();
        return doc.fields?.role?.stringValue === 'admin';
    } catch (error) {
        console.error('Admin role lookup failed:', error);
        return false;
    }
}
