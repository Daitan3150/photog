import { NextRequest, NextResponse } from 'next/server';
import { v2 as cloudinary } from 'cloudinary';
import { verifyAdminSession } from '@/lib/server-auth';
import { validateCloudinarySignParams } from '@/lib/server/cloudinary-sign';

cloudinary.config({
    cloud_name: process.env.NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET,
});

export async function POST(req: NextRequest) {
    try {
        const authHeader = req.headers.get('Authorization');
        if (!authHeader?.startsWith('Bearer ')) {
            return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
        }

        const idToken = authHeader.split('Bearer ')[1];
        try {
            await verifyAdminSession(idToken);
        } catch {
            return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
        }

        const { paramsToSign } = await req.json() as { paramsToSign?: unknown };
        const validated = validateCloudinarySignParams(paramsToSign);
        if (!validated.valid || !validated.params) {
            return NextResponse.json({ error: validated.error || 'Invalid signing parameters' }, { status: 400 });
        }

        const signature = cloudinary.utils.api_sign_request(
            validated.params,
            process.env.CLOUDINARY_API_SECRET || ''
        );

        return NextResponse.json({
            signature,
            timestamp: validated.params.timestamp,
            apiKey: process.env.CLOUDINARY_API_KEY,
            cloudName: process.env.NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME
        });
    } catch (error: any) {
        console.error('Error signing upload:', error);
        return NextResponse.json({ error: 'Failed to sign upload' }, { status: 500 });
    }
}
