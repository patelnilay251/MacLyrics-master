/**
 * LyricsForMac - Cloudflare Worker
 * 
 * Endpoints:
 * - POST /process-artwork: Blur image and extract dominant color using Photon WASM
 * - GET /lyrics: Proxy LRCLIB with edge caching
 */

import { PhotonImage, gaussian_blur, resize } from '@cf-wasm/photon';

export interface Env {
    CACHE: KVNamespace;
    APP_NAME: string;
}

interface ProcessArtworkRequest {
    imageUrl: string;
}

interface ProcessArtworkResponse {
    blurredImage: string; // base64 encoded JPEG
    dominantColor: string; // hex color
    cached: boolean;
}

interface LRCLIBResponse {
    trackName?: string;
    artistName?: string;
    albumName?: string;
    duration?: number;
    instrumental?: boolean;
    syncedLyrics?: string;
    plainLyrics?: string;
}

// Cache TTLs
const ARTWORK_CACHE_TTL = 60 * 60 * 24 * 30; // 30 days
const LYRICS_CACHE_TTL = 60 * 60 * 24 * 7;   // 7 days

// Max cache size for blurred images (25KB base64 ≈ 18KB image)
const MAX_BLUR_CACHE_SIZE = 50 * 1024; // 50KB

export default {
    async fetch(request: Request, env: Env): Promise<Response> {
        const url = new URL(request.url);

        // CORS headers for macOS app
        const corsHeaders = {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type',
        };

        // Handle preflight
        if (request.method === 'OPTIONS') {
            return new Response(null, { headers: corsHeaders });
        }

        try {
            if (url.pathname === '/process-artwork' && request.method === 'POST') {
                return await handleProcessArtwork(request, env, corsHeaders);
            }

            if (url.pathname === '/lyrics' && request.method === 'GET') {
                return await handleLyrics(url, env, corsHeaders);
            }

            if (url.pathname === '/health') {
                return new Response(JSON.stringify({ status: 'ok', app: env.APP_NAME, blur: 'photon-wasm' }), {
                    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
                });
            }

            return new Response('Not Found', { status: 404, headers: corsHeaders });
        } catch (error) {
            console.error('Worker error:', error);
            return new Response(JSON.stringify({ error: 'Internal Server Error' }), {
                status: 500,
                headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            });
        }
    },
};

/**
 * Process artwork: download, blur with Photon WASM, extract dominant color
 */
async function handleProcessArtwork(
    request: Request,
    env: Env,
    corsHeaders: Record<string, string>
): Promise<Response> {
    const body = await request.json() as ProcessArtworkRequest;
    const { imageUrl } = body;

    if (!imageUrl) {
        return new Response(JSON.stringify({ error: 'imageUrl required' }), {
            status: 400,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
    }

    // Create cache key from URL
    const cacheKey = `artwork-blur:${await hashString(imageUrl)}`;

    // Check cache first
    const cached = await env.CACHE.get(cacheKey);
    if (cached) {
        const parsed = JSON.parse(cached) as ProcessArtworkResponse;
        parsed.cached = true;
        return new Response(JSON.stringify(parsed), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
    }

    // Fetch the image
    const imageResponse = await fetch(imageUrl);
    if (!imageResponse.ok) {
        return new Response(JSON.stringify({ error: 'Failed to fetch image' }), {
            status: 502,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
    }

    const imageBuffer = await imageResponse.arrayBuffer();
    const imageBytes = new Uint8Array(imageBuffer);

    let blurredBase64: string;
    let dominantColor: string;

    try {
        // Create PhotonImage from bytes
        const photonImage = PhotonImage.new_from_byteslice(imageBytes);

        // Get dimensions for color extraction before blur
        const width = photonImage.get_width();
        const height = photonImage.get_height();

        // Extract raw pixels for color extraction
        const rawPixels = photonImage.get_raw_pixels();
        dominantColor = extractDominantColorFromRGBA(rawPixels, width, height);

        // Resize to smaller dimensions before blur for performance
        // Spotify artwork is typically 640x640, we'll resize to 200x200
        const targetSize = 200;
        if (width > targetSize || height > targetSize) {
            resize(photonImage, targetSize, targetSize, 1); // 1 = Lanczos3
        }

        // Apply Gaussian blur (radius 15 for nice backdrop effect)
        gaussian_blur(photonImage, 15);

        // Encode back to JPEG
        const blurredBytes = photonImage.get_bytes_jpeg(75); // 75% quality
        blurredBase64 = uint8ArrayToBase64(blurredBytes);

        // Free WASM memory
        photonImage.free();
    } catch (error) {
        console.error('Photon processing error:', error);
        // Fallback: return original image and extracted color
        dominantColor = extractDominantColorFromBytes(imageBytes);
        blurredBase64 = uint8ArrayToBase64(imageBytes);
    }

    const result: ProcessArtworkResponse = {
        blurredImage: blurredBase64,
        dominantColor: dominantColor,
        cached: false,
    };

    // Cache the result if not too large
    const resultJson = JSON.stringify(result);
    if (resultJson.length < MAX_BLUR_CACHE_SIZE) {
        await env.CACHE.put(cacheKey, resultJson, {
            expirationTtl: ARTWORK_CACHE_TTL,
        });
    }

    return new Response(resultJson, {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
}

/**
 * Proxy lyrics requests to LRCLIB with KV caching
 */
async function handleLyrics(
    url: URL,
    env: Env,
    corsHeaders: Record<string, string>
): Promise<Response> {
    const artist = url.searchParams.get('artist') || '';
    const track = url.searchParams.get('track') || '';
    const duration = url.searchParams.get('duration') || '';

    if (!artist || !track) {
        return new Response(JSON.stringify({ error: 'artist and track required' }), {
            status: 400,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
    }

    // Create cache key
    const cacheKey = `lyrics:${await hashString(`${artist}|${track}|${duration}`)}`;

    // Check cache first
    const cached = await env.CACHE.get(cacheKey);
    if (cached) {
        return new Response(cached, {
            headers: {
                ...corsHeaders,
                'Content-Type': 'application/json',
                'X-Cache': 'HIT',
            },
        });
    }

    // Build LRCLIB request
    const lrclibUrl = new URL('https://lrclib.net/api/get');
    lrclibUrl.searchParams.set('artist_name', artist);
    lrclibUrl.searchParams.set('track_name', track);
    if (duration) {
        lrclibUrl.searchParams.set('duration', duration);
    }

    const lrclibResponse = await fetch(lrclibUrl.toString(), {
        headers: {
            'User-Agent': 'LyricsForMac/1.0 (Cloudflare Worker)',
        },
    });

    // Pass through 404s without caching
    if (lrclibResponse.status === 404) {
        return new Response(await lrclibResponse.text(), {
            status: 404,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
    }

    if (!lrclibResponse.ok) {
        return new Response(JSON.stringify({ error: 'LRCLIB request failed' }), {
            status: lrclibResponse.status,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
    }

    const lyricsData = await lrclibResponse.text();

    // Cache the successful response
    await env.CACHE.put(cacheKey, lyricsData, {
        expirationTtl: LYRICS_CACHE_TTL,
    });

    return new Response(lyricsData, {
        headers: {
            ...corsHeaders,
            'Content-Type': 'application/json',
            'X-Cache': 'MISS',
        },
    });
}

/**
 * Simple hash function for cache keys
 */
async function hashString(str: string): Promise<string> {
    const encoder = new TextEncoder();
    const data = encoder.encode(str);
    const hashBuffer = await crypto.subtle.digest('SHA-256', data);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    return hashArray.map(b => b.toString(16).padStart(2, '0')).join('').substring(0, 32);
}

/**
 * Convert Uint8Array to base64
 */
function uint8ArrayToBase64(bytes: Uint8Array): string {
    let binary = '';
    for (let i = 0; i < bytes.length; i++) {
        binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary);
}

/**
 * Extract dominant color from RGBA pixel data (from Photon)
 */
function extractDominantColorFromRGBA(pixels: Uint8Array, width: number, height: number): string {
    const sampleSize = 500;
    const totalPixels = width * height;
    const step = Math.max(1, Math.floor(totalPixels / sampleSize));

    let r = 0, g = 0, b = 0, count = 0;

    for (let i = 0; i < totalPixels && count < sampleSize; i += step) {
        const offset = i * 4; // RGBA
        const red = pixels[offset];
        const green = pixels[offset + 1];
        const blue = pixels[offset + 2];

        // Skip very dark or very light pixels
        const brightness = (red + green + blue) / 3;
        if (brightness > 25 && brightness < 230) {
            r += red;
            g += green;
            b += blue;
            count++;
        }
    }

    if (count === 0) {
        return '#808080';
    }

    r = Math.round(r / count);
    g = Math.round(g / count);
    b = Math.round(b / count);

    // Boost saturation
    const avg = (r + g + b) / 3;
    const boost = 1.15;
    r = Math.min(255, Math.round(avg + (r - avg) * boost));
    g = Math.min(255, Math.round(avg + (g - avg) * boost));
    b = Math.min(255, Math.round(avg + (b - avg) * boost));

    return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`;
}

/**
 * Fallback: Extract dominant color from raw JPEG/PNG bytes
 */
function extractDominantColorFromBytes(bytes: Uint8Array): string {
    const sampleSize = 1000;
    const startOffset = Math.min(1000, Math.floor(bytes.length * 0.1));
    const step = Math.max(1, Math.floor((bytes.length - startOffset) / (sampleSize * 3)));

    let r = 0, g = 0, b = 0, count = 0;

    for (let i = startOffset; i < bytes.length - 2 && count < sampleSize; i += step * 3) {
        const red = bytes[i];
        const green = bytes[i + 1];
        const blue = bytes[i + 2];

        const brightness = (red + green + blue) / 3;
        if (brightness > 25 && brightness < 230) {
            r += red;
            g += green;
            b += blue;
            count++;
        }
    }

    if (count === 0) {
        return '#808080';
    }

    r = Math.round(r / count);
    g = Math.round(g / count);
    b = Math.round(b / count);

    const avg = (r + g + b) / 3;
    const boost = 1.15;
    r = Math.min(255, Math.round(avg + (r - avg) * boost));
    g = Math.min(255, Math.round(avg + (g - avg) * boost));
    b = Math.min(255, Math.round(avg + (b - avg) * boost));

    return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`;
}
