/** QR code scanner — decodes QR codes from image buffers to extract payment URLs from receipts */
import type { Image } from 'qr';
import decodeQR, { type DecodeOpts, type FinderPoints } from 'qr/decode.js';
import sharp, { type Sharp } from 'sharp';
import { getErrorMessage } from '../../utils/error';
import { createLogger } from '../../utils/logger.ts';

const logger = createLogger('qr-scanner');

interface ImageVariant {
  name: string;
  process: (img: Sharp) => Sharp;
}

// Image processing variants tried in order; QR detection is sensitive to size and contrast.
const IMAGE_VARIANTS: ImageVariant[] = [
  // 1. Small with high contrast and sharpening
  {
    name: '500px+sharp+contrast',
    process: (img: Sharp) =>
      img
        .resize(500, 500, { fit: 'inside', withoutEnlargement: true })
        .sharpen()
        .normalize()
        .grayscale(),
  },
  // 2. Medium with sharpening
  {
    name: '800px+sharp',
    process: (img: Sharp) =>
      img.resize(800, 800, { fit: 'inside', withoutEnlargement: true }).sharpen().normalize(),
  },
  // 3. Original with sharpening
  {
    name: 'original+sharp',
    process: (img: Sharp) => img.sharpen().normalize(),
  },
  // 4. Medium size basic
  {
    name: '800px',
    process: (img: Sharp) => img.resize(800, 800, { fit: 'inside', withoutEnlargement: true }),
  },
  // 5. Small size basic
  {
    name: '500px',
    process: (img: Sharp) => img.resize(500, 500, { fit: 'inside', withoutEnlargement: true }),
  },
  // 6. Extreme contrast
  {
    name: 'extreme-contrast',
    process: (img: Sharp) =>
      img
        .resize(800, 800, { fit: 'inside', withoutEnlargement: true })
        .grayscale()
        .normalize()
        .linear(1.5, -(128 * 0.5)), // Increase contrast
  },
  // 7. Original size
  {
    name: 'original',
    process: (img: Sharp) => img,
  },
];

/** Report decode metadata while the caller retains the private receipt payload. */
function logQRFound(source: string, qrData: string): void {
  logger.info(
    { event: 'receipt.qr_decoded', source, payloadLength: qrData.length },
    'QR code decoded',
  );
}

/** Run one image variant through sharp + the qr decoder; null when no QR could be decoded. */
async function decodeVariant(imageBuffer: Buffer, variant: ImageVariant): Promise<string | null> {
  logger.info(`[QR_SCANNER] Trying variant: ${variant.name}`);

  // Process image
  const { data, info } = await variant
    .process(sharp(imageBuffer))
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  logger.info(
    `[QR_SCANNER] Image converted: ${info.width}x${info.height}, ${info.channels} channels`,
  );

  // Create Uint8ClampedArray for qr library
  const imageData = new Uint8ClampedArray(data.buffer);

  // Scan for QR code with debug callbacks
  let patternsDetected = false;
  let qrExtracted = false;

  const opts: DecodeOpts = {
    pointsOnDetect: (points: FinderPoints) => {
      patternsDetected = true;
      logger.info(
        `[QR_SCANNER] 🎯 Patterns detected at: ${points.map((p) => `(${p.x},${p.y})`).join(', ')}`,
      );
    },
    imageOnDetect: (img: Image) => {
      qrExtracted = true;
      logger.info(`[QR_SCANNER] 📦 QR image extracted: ${img.width}x${img.height}`);
    },
  };

  const qrData = decodeQR({ width: info.width, height: info.height, data: imageData }, opts);

  if (qrData) {
    logQRFound(`variant: ${variant.name}`, qrData);
    return qrData;
  }

  // Enhanced error reporting
  if (patternsDetected) {
    logger.info(`[QR_SCANNER] ⚠️ Patterns detected but decoding failed (${variant.name})`);
  } else {
    logger.info(`[QR_SCANNER] ❌ No QR patterns found (${variant.name})`);
  }

  if (qrExtracted) {
    logger.info(`[QR_SCANNER] ⚠️ QR image extracted but data decoding failed (${variant.name})`);
  }
  return null;
}

/**
 * Scan QR code from image buffer
 * @param imageBuffer - Image buffer (from Telegram file download)
 * @returns QR code data or null if no QR found
 */
export async function scanQRFromImage(imageBuffer: Buffer): Promise<string | null> {
  logger.info(`[QR_SCANNER] Processing image buffer: ${imageBuffer.length} bytes`);

  for (const variant of IMAGE_VARIANTS) {
    try {
      const qrData = await decodeVariant(imageBuffer, variant);
      if (qrData) return qrData;
    } catch (error) {
      const errorMsg = getErrorMessage(error);
      logger.info(`[QR_SCANNER] Variant ${variant.name} failed: ${errorMsg}`);
      // Continue to next variant
    }
  }

  logger.info(`[QR_SCANNER] ❌ All local variants failed, trying external API...`);

  // Try external API as last resort
  try {
    const apiResult = await scanQRWithExternalAPI(imageBuffer);
    if (apiResult) {
      logQRFound('external API', apiResult);
      return apiResult;
    }
  } catch (error) {
    const errorMsg = getErrorMessage(error);
    logger.info(`[QR_SCANNER] External API failed: ${errorMsg}`);
  }

  logger.info(
    `[QR_SCANNER] ❌ No QR code found after trying all ${IMAGE_VARIANTS.length} local variants + external API`,
  );
  return null;
}

/**
 * Scan QR code using external API (goqr.me)
 */
async function scanQRWithExternalAPI(imageBuffer: Buffer): Promise<string | null> {
  logger.info(`[QR_SCANNER] Sending ${imageBuffer.length} bytes to external API...`);

  // Use File constructor instead of Blob for better compatibility
  const file = new File([imageBuffer], 'qr.jpg', { type: 'image/jpeg' });

  const formData = new FormData();
  formData.append('file', file);

  const response = await fetch('https://api.qrserver.com/v1/read-qr-code/', {
    method: 'POST',
    body: formData,
  });

  logger.info(`[QR_SCANNER] API response status: ${response.status} ${response.statusText}`);

  if (!response.ok) {
    throw new Error(`API request failed: ${response.statusText}`);
  }

  const result = (await response.json()) as Array<{
    type: string;
    symbol: Array<{ data: string | null; error: string | null }>;
  }>;

  logger.info(
    { event: 'receipt.qr_provider_response', resultCount: result?.length ?? 0 },
    'QR provider response',
  );

  if (!result || result.length === 0) {
    logger.info(`[QR_SCANNER] API returned empty result array`);
    return null;
  }

  const firstResult = result[0];
  if (!firstResult?.symbol || firstResult.symbol.length === 0) {
    logger.info(`[QR_SCANNER] API result has no symbols`);
    return null;
  }

  const symbolData = firstResult.symbol[0];
  if (!symbolData || symbolData.error) {
    logger.info(
      {
        event: 'receipt.qr_decode_failed',
        source: 'external_api',
        hasError: Boolean(symbolData?.error),
      },
      'QR provider could not decode a symbol',
    );
    return null;
  }

  return symbolData.data || null;
}

/**
 * Check if string is a URL
 */
export function isURL(str: string): boolean {
  try {
    new URL(str);
    return true;
  } catch {
    return false;
  }
}
