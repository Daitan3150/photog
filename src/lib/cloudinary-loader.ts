'use client';

import { ImageLoaderProps } from 'next/image';

const CLOUDINARY_UPLOAD_SEGMENT = '/upload/';
const TRANSFORMATION_BUCKETS = [64, 160, 320, 640, 960, 1200, 1600, 2000];
const EXISTING_TRANSFORM_PATTERN = /^(?:(?:f|q|w|h|c|e|g|dpr|ar|fl|b|r|t)_[^/]+)(?:,(?:f|q|w|h|c|e|g|dpr|ar|fl|b|r|t)_[^/]+)*\//;

function injectCloudinaryParams(src: string, paramsString: string): string {
    if (!src || typeof src !== 'string' || !src.includes('res.cloudinary.com')) {
        return src || '';
    }

    const uploadIndex = src.indexOf(CLOUDINARY_UPLOAD_SEGMENT);
    if (uploadIndex === -1) {
        return src;
    }

    const prefix = src.slice(0, uploadIndex + CLOUDINARY_UPLOAD_SEGMENT.length);
    const rest = src.slice(uploadIndex + CLOUDINARY_UPLOAD_SEGMENT.length);

    // Avoid duplicating transformations if the URL already begins with transform flags
    if (EXISTING_TRANSFORM_PATTERN.test(rest) && !/^v\d+\//.test(rest)) {
        return src;
    }

    return `${prefix}${paramsString}/${rest}`;
}

export function getCloudinaryBlurUrl(src: string): string {
    return injectCloudinaryParams(src, 'f_auto,q_auto:low,c_limit,w_32,e_blur:800');
}

export default function cloudinaryLoader({ src, width, quality }: ImageLoaderProps) {
    if (!src || typeof src !== 'string' || !src.includes('res.cloudinary.com')) {
        return src || '';
    }

    // 🎯 画像変換クレジット削減 & 軽量化: 指定幅を標準ブレイクポイントに丸めてCDNキャッシュヒット率を向上
    const targetWidth = TRANSFORMATION_BUCKETS.find(b => b >= width) || TRANSFORMATION_BUCKETS[TRANSFORMATION_BUCKETS.length - 1];

    // quality が明示指定された場合は q_auto と重複させずに上書きする
    const qualityParam = quality ? `q_${quality}` : 'q_auto';
    const paramsString = ['f_auto', qualityParam, 'c_limit', `w_${targetWidth}`].join(',');

    return injectCloudinaryParams(src, paramsString);
}
