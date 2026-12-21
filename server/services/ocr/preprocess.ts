/**
 * Image quality analysis and preprocessing for OCR.
 *
 * The original upload is never modified: preprocessing produces a derived
 * buffer that is handed to the OCR engine only. Everything here is local and
 * uses the bundled @napi-rs/canvas binary.
 *
 * What is real here:
 *  - resolution measurement
 *  - brightness and contrast measurement
 *  - grayscale conversion with percentile contrast stretching
 *  - upscaling of small photographs
 *
 * What is intentionally not claimed: automatic page-boundary/perspective
 * correction and deskew. No such transform is applied, and the reports say so.
 */

export interface ImageQuality {
  width: number;
  height: number;
  /** Mean luminance, 0–255. */
  brightness: number;
  /** Standard deviation of luminance, a simple contrast measure. */
  contrast: number;
  warnings: string[];
}

export interface PreprocessResult {
  buffer: Buffer;
  mimeType: string;
  quality: ImageQuality;
  applied: string[];
  warnings: string[];
}

export async function analyzeImageQuality(buffer: Buffer): Promise<ImageQuality> {
  const { loadImage, createCanvas } = await import('@napi-rs/canvas');
  const image = await loadImage(buffer);
  const canvas = createCanvas(image.width, image.height);
  const context = canvas.getContext('2d');
  context.drawImage(image, 0, 0);
  const { data } = context.getImageData(0, 0, image.width, image.height);
  let sum = 0;
  let sumSquares = 0;
  const pixels = data.length / 4;
  for (let index = 0; index < data.length; index += 4) {
    const luminance = (data[index]! * 77 + data[index + 1]! * 150 + data[index + 2]! * 29) >> 8;
    sum += luminance;
    sumSquares += luminance * luminance;
  }
  const brightness = sum / Math.max(pixels, 1);
  const variance = Math.max(sumSquares / Math.max(pixels, 1) - brightness * brightness, 0);
  const contrast = Math.sqrt(variance);
  const warnings: string[] = [];
  // A4 at 150 DPI is about 1240×1750. The shorter side is the useful measure: a
  // wide 1600×746 page is not "small".
  if (Math.min(image.width, image.height) < 700) {
    warnings.push(`The image is small (${image.width}×${image.height}); scan or photograph at a higher resolution for better accuracy`);
  }
  if (contrast < 22) warnings.push('The image has low contrast; text may be hard to read');
  if (brightness < 45) warnings.push('The image is very dark');
  // A white page has high mean brightness by design, so only flag clipping.
  if (brightness > 248) warnings.push('The image is overexposed; light text may be lost');
  return { width: image.width, height: image.height, brightness: Math.round(brightness), contrast: Math.round(contrast * 10) / 10, warnings };
}

/**
 * Produces an OCR-friendly copy of an image: grayscale, 2–98 percentile
 * contrast stretch and upscaling when the source is small. Returns the original
 * bytes when no transform is needed so the engine sees the real file.
 */
export async function preprocessForOcr(buffer: Buffer): Promise<PreprocessResult> {
  const { loadImage, createCanvas } = await import('@napi-rs/canvas');
  const image = await loadImage(buffer);
  const quality = await analyzeImageQuality(buffer);
  const applied: string[] = [];
  if (quality.width >= 1200 && quality.contrast >= 28 && quality.brightness > 60 && quality.brightness < 210) {
    return { buffer, mimeType: 'image/png', quality, applied, warnings: quality.warnings };
  }

  const scale = quality.width < 1200 ? Math.min(2, 1600 / Math.max(quality.width, 1)) : 1;
  const width = Math.max(1, Math.round(quality.width * scale));
  const height = Math.max(1, Math.round(quality.height * scale));
  const canvas = createCanvas(width, height);
  const context = canvas.getContext('2d');
  context.drawImage(image, 0, 0, width, height);
  if (scale > 1) applied.push(`upscaled ${scale.toFixed(2)}×`);

  const frame = context.getImageData(0, 0, width, height);
  const data = frame.data;
  const histogram = new Uint32Array(256);
  for (let index = 0; index < data.length; index += 4) {
    const luminance = (data[index]! * 77 + data[index + 1]! * 150 + data[index + 2]! * 29) >> 8;
    histogram[luminance]! += 1;
  }
  const total = Math.max(1, data.length / 4);
  const lowTarget = total * 0.02;
  const highTarget = total * 0.98;
  let cumulative = 0;
  let low = 0;
  let high = 255;
  for (let value = 0; value < 256; value += 1) {
    cumulative += histogram[value]!;
    if (cumulative >= lowTarget) {
      low = value;
      break;
    }
  }
  cumulative = 0;
  for (let value = 0; value < 256; value += 1) {
    cumulative += histogram[value]!;
    if (cumulative >= highTarget) {
      high = value;
      break;
    }
  }
  const range = Math.max(1, high - low);
  for (let index = 0; index < data.length; index += 4) {
    const luminance = (data[index]! * 77 + data[index + 1]! * 150 + data[index + 2]! * 29) >> 8;
    const stretched = Math.min(255, Math.max(0, Math.round(((luminance - low) / range) * 255)));
    data[index] = stretched;
    data[index + 1] = stretched;
    data[index + 2] = stretched;
  }
  context.putImageData(frame, 0, 0);
  applied.push('grayscale', 'contrast stretch');
  return {
    buffer: canvas.toBuffer('image/png'),
    mimeType: 'image/png',
    quality,
    applied,
    warnings: quality.warnings,
  };
}
