/**
 * Image Processing Utilities for ESC/POS Thermal Printing
 * Handles image preprocessing, dithering, and bit packing
 */

import sharp from "sharp";

export const PRINTER_WIDTH_PX = 576; // 72mm * 8 dots/mm for 203 DPI
export const PRINTER_WIDTH_NARROW = 384; // 48mm * 8 dots/mm

export interface ProcessedImage {
  data: Uint8Array; // Raw grayscale or monochrome pixel data
  width: number;
  height: number;
  widthBytes: number; // Width in bytes (width / 8)
}

export interface PackedBitmap {
  data: Uint8Array; // Packed 1-bit data
  width: number;
  height: number;
  widthBytes: number;
}

/**
 * Load and preprocess image for thermal printing
 * Resizes to printer width, converts to grayscale
 */
export async function loadAndPreprocess(
  filePath: string,
  targetWidth: number = PRINTER_WIDTH_PX
): Promise<ProcessedImage> {
  // Ensure width is multiple of 8
  targetWidth = Math.floor(targetWidth / 8) * 8;

  const { data, info } = await sharp(filePath)
    .resize(targetWidth, null, { withoutEnlargement: false })
    .sharpen({ sigma: 1.5 })
    .gamma(2.2)
    .grayscale()
    .normalize()
    .raw()
    .toBuffer({ resolveWithObject: true });

  return {
    data: new Uint8Array(data),
    width: info.width,
    height: info.height,
    widthBytes: Math.ceil(info.width / 8),
  };
}

/**
 * Apply Atkinson dithering to grayscale image
 * Converts to 1-bit (black/white) with error diffusion
 */
export function applyAtkinsonDithering(img: ProcessedImage): Uint8Array {
  const data = new Uint8Array(img.data); // Clone to avoid mutation
  const { width, height } = img;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      const oldPixel = data[idx];
      const newPixel = oldPixel < 128 ? 0 : 255;
      data[idx] = newPixel;

      const err = Math.floor((oldPixel - newPixel) / 8);
      if (err === 0) continue;

      // Atkinson error diffusion pattern
      if (x + 1 < width) data[idx + 1] = clamp(data[idx + 1] + err);
      if (x + 2 < width) data[idx + 2] = clamp(data[idx + 2] + err);
      if (x - 1 >= 0 && y + 1 < height)
        data[idx + width - 1] = clamp(data[idx + width - 1] + err);
      if (y + 1 < height) data[idx + width] = clamp(data[idx + width] + err);
      if (x + 1 < width && y + 1 < height)
        data[idx + width + 1] = clamp(data[idx + width + 1] + err);
      if (y + 2 < height)
        data[idx + 2 * width] = clamp(data[idx + 2 * width] + err);
    }
  }

  return data;
}

/**
 * Apply Floyd-Steinberg dithering
 * Alternative dithering algorithm
 */
export function applyFloydSteinbergDithering(img: ProcessedImage): Uint8Array {
  const data = new Uint8Array(img.data);
  const { width, height } = img;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      const oldPixel = data[idx];
      const newPixel = oldPixel < 128 ? 0 : 255;
      data[idx] = newPixel;

      const err = oldPixel - newPixel;
      if (err === 0) continue;

      // Floyd-Steinberg error diffusion
      if (x + 1 < width) 
        data[idx + 1] = clamp(data[idx + 1] + Math.floor(err * 7 / 16));
      if (x - 1 >= 0 && y + 1 < height)
        data[idx + width - 1] = clamp(data[idx + width - 1] + Math.floor(err * 3 / 16));
      if (y + 1 < height)
        data[idx + width] = clamp(data[idx + width] + Math.floor(err * 5 / 16));
      if (x + 1 < width && y + 1 < height)
        data[idx + width + 1] = clamp(data[idx + width + 1] + Math.floor(err * 1 / 16));
    }
  }

  return data;
}

/**
 * Simple threshold without dithering
 */
export function applyThreshold(img: ProcessedImage, threshold: number = 128): Uint8Array {
  const data = new Uint8Array(img.data.length);
  for (let i = 0; i < img.data.length; i++) {
    data[i] = img.data[i] < threshold ? 0 : 255;
  }
  return data;
}

/**
 * Pack 8 grayscale pixels into 1 byte (for ESC/POS bitmap commands)
 * Black pixels (0) become 1, white pixels (255) become 0
 */
export function packBits(ditheredData: Uint8Array, width: number, height: number): PackedBitmap {
  const widthBytes = Math.ceil(width / 8);
  const packedData = new Uint8Array(widthBytes * height);

  for (let y = 0; y < height; y++) {
    for (let byteX = 0; byteX < widthBytes; byteX++) {
      let byte = 0;
      for (let bit = 0; bit < 8; bit++) {
        const pixelX = byteX * 8 + bit;
        if (pixelX < width) {
          const idx = y * width + pixelX;
          // Black (0) -> bit set to 1, White (255) -> bit set to 0
          if (ditheredData[idx] === 0) {
            byte |= 1 << (7 - bit);
          }
        }
      }
      packedData[y * widthBytes + byteX] = byte;
    }
  }

  return {
    data: packedData,
    width,
    height,
    widthBytes,
  };
}

/**
 * Full processing pipeline: load -> preprocess -> dither -> pack
 */
export async function processImageForPrinting(
  filePath: string,
  options: {
    targetWidth?: number;
    ditheringMethod?: "atkinson" | "floyd-steinberg" | "threshold";
  } = {}
): Promise<PackedBitmap> {
  const targetWidth = options.targetWidth || PRINTER_WIDTH_PX;
  const ditheringMethod = options.ditheringMethod || "atkinson";

  const processed = await loadAndPreprocess(filePath, targetWidth);

  let ditheredData: Uint8Array;
  switch (ditheringMethod) {
    case "floyd-steinberg":
      ditheredData = applyFloydSteinbergDithering(processed);
      break;
    case "threshold":
      ditheredData = applyThreshold(processed);
      break;
    default:
      ditheredData = applyAtkinsonDithering(processed);
  }

  return packBits(ditheredData, processed.width, processed.height);
}

/**
 * Slice a packed bitmap into horizontal strips
 * Useful for chunked printing to avoid buffer overflow
 */
export function sliceBitmap(
  bitmap: PackedBitmap,
  stripHeight: number
): PackedBitmap[] {
  const strips: PackedBitmap[] = [];
  const { data, width, height, widthBytes } = bitmap;

  for (let y = 0; y < height; y += stripHeight) {
    const actualHeight = Math.min(stripHeight, height - y);
    const stripData = new Uint8Array(widthBytes * actualHeight);

    for (let row = 0; row < actualHeight; row++) {
      const srcOffset = (y + row) * widthBytes;
      const destOffset = row * widthBytes;
      stripData.set(data.subarray(srcOffset, srcOffset + widthBytes), destOffset);
    }

    strips.push({
      data: stripData,
      width,
      height: actualHeight,
      widthBytes,
    });
  }

  return strips;
}

// Utility function to clamp values between 0 and 255
function clamp(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value)));
}

/**
 * Get image info without full processing
 */
export async function getImageInfo(filePath: string): Promise<{
  width: number;
  height: number;
  fileSize: number;
}> {
  const metadata = await sharp(filePath).metadata();
  const stats = await Bun.file(filePath).stat();
  
  return {
    width: metadata.width || 0,
    height: metadata.height || 0,
    fileSize: stats?.size || 0,
  };
}
