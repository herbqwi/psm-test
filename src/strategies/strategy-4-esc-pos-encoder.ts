/**
 * Strategy 4: esc-pos-encoder Library
 * 
 * Uses the esc-pos-encoder library which provides a clean API
 * for generating ESC/POS commands. We then send the raw bytes ourselves.
 * 
 * Key features:
 * - Clean encoder API with built-in dithering options
 * - Generates commands that we control the transmission of
 * - Good for custom flow control
 */

import sharp from "sharp";
import { connect } from "bun";
import { PRINTER_WIDTH_PX } from "../utils/image-processing";
import { DEFAULT_CONFIG, ESC_POS, type PrinterConfig } from "../utils/printer-connection";

// We'll implement our own encoder since the library might have issues
// This gives us full control

export interface Strategy4Options {
  ditheringMethod?: "threshold" | "bayer" | "floydsteinberg" | "atkinson";
  chunkSize?: number;
  delayBetweenChunks?: number;
  printerConfig?: Partial<PrinterConfig>;
}

const DEFAULT_OPTIONS: Required<Strategy4Options> = {
  ditheringMethod: "atkinson",
  chunkSize: 2048,
  delayBetweenChunks: 15,
  printerConfig: {},
};

/**
 * Bayer dithering matrix (8x8)
 */
const BAYER_MATRIX_8x8 = [
  [0, 32, 8, 40, 2, 34, 10, 42],
  [48, 16, 56, 24, 50, 18, 58, 26],
  [12, 44, 4, 36, 14, 46, 6, 38],
  [60, 28, 52, 20, 62, 30, 54, 22],
  [3, 35, 11, 43, 1, 33, 9, 41],
  [51, 19, 59, 27, 49, 17, 57, 25],
  [15, 47, 7, 39, 13, 45, 5, 37],
  [63, 31, 55, 23, 61, 29, 53, 21],
];

/**
 * Apply Bayer ordered dithering
 */
function applyBayerDithering(data: Uint8Array, width: number, height: number): Uint8Array {
  const result = new Uint8Array(data.length);
  
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      const threshold = (BAYER_MATRIX_8x8[y % 8][x % 8] / 64) * 255;
      result[idx] = data[idx] > threshold ? 255 : 0;
    }
  }
  
  return result;
}

/**
 * Apply Atkinson dithering
 */
function applyAtkinsonDithering(data: Uint8Array, width: number, height: number): Uint8Array {
  const result = new Uint8Array(data);
  
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      const oldPixel = result[idx];
      const newPixel = oldPixel < 128 ? 0 : 255;
      result[idx] = newPixel;
      
      const err = Math.floor((oldPixel - newPixel) / 8);
      if (err === 0) continue;
      
      const clamp = (v: number) => Math.max(0, Math.min(255, v));
      
      if (x + 1 < width) result[idx + 1] = clamp(result[idx + 1] + err);
      if (x + 2 < width) result[idx + 2] = clamp(result[idx + 2] + err);
      if (x - 1 >= 0 && y + 1 < height) result[idx + width - 1] = clamp(result[idx + width - 1] + err);
      if (y + 1 < height) result[idx + width] = clamp(result[idx + width] + err);
      if (x + 1 < width && y + 1 < height) result[idx + width + 1] = clamp(result[idx + width + 1] + err);
      if (y + 2 < height) result[idx + 2 * width] = clamp(result[idx + 2 * width] + err);
    }
  }
  
  return result;
}

/**
 * Apply Floyd-Steinberg dithering
 */
function applyFloydSteinbergDithering(data: Uint8Array, width: number, height: number): Uint8Array {
  const result = new Uint8Array(data);
  
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      const oldPixel = result[idx];
      const newPixel = oldPixel < 128 ? 0 : 255;
      result[idx] = newPixel;
      
      const err = oldPixel - newPixel;
      if (err === 0) continue;
      
      const clamp = (v: number) => Math.max(0, Math.min(255, v));
      
      if (x + 1 < width) result[idx + 1] = clamp(result[idx + 1] + (err * 7) / 16);
      if (x - 1 >= 0 && y + 1 < height) result[idx + width - 1] = clamp(result[idx + width - 1] + (err * 3) / 16);
      if (y + 1 < height) result[idx + width] = clamp(result[idx + width] + (err * 5) / 16);
      if (x + 1 < width && y + 1 < height) result[idx + width + 1] = clamp(result[idx + width + 1] + err / 16);
    }
  }
  
  return result;
}

/**
 * Simple threshold
 */
function applyThreshold(data: Uint8Array, threshold: number = 128): Uint8Array {
  const result = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i++) {
    result[i] = data[i] < threshold ? 0 : 255;
  }
  return result;
}

/**
 * Encode image as ESC/POS raster command (GS v 0)
 */
function encodeImageAsRaster(
  ditheredData: Uint8Array,
  width: number,
  height: number
): Uint8Array {
  const widthBytes = Math.ceil(width / 8);
  
  // Calculate total size: header (8 bytes) + pixel data
  const totalSize = 8 + widthBytes * height;
  const buffer = new Uint8Array(totalSize);
  
  let offset = 0;
  
  // GS v 0 header
  buffer[offset++] = 0x1d; // GS
  buffer[offset++] = 0x76; // v
  buffer[offset++] = 0x30; // 0
  buffer[offset++] = 0x00; // m (normal mode)
  buffer[offset++] = widthBytes & 0xff; // xL
  buffer[offset++] = (widthBytes >> 8) & 0xff; // xH
  buffer[offset++] = height & 0xff; // yL
  buffer[offset++] = (height >> 8) & 0xff; // yH
  
  // Pack pixels
  for (let y = 0; y < height; y++) {
    for (let byteX = 0; byteX < widthBytes; byteX++) {
      let byte = 0;
      for (let bit = 0; bit < 8; bit++) {
        const pixelX = byteX * 8 + bit;
        if (pixelX < width) {
          const idx = y * width + pixelX;
          // Black (0) = bit set, White (255) = bit clear
          if (ditheredData[idx] === 0) {
            byte |= 1 << (7 - bit);
          }
        }
      }
      buffer[offset++] = byte;
    }
  }
  
  return buffer;
}

/**
 * Print using our custom encoder with chunked transmission
 */
export async function printStrategy4(
  imagePath: string,
  options: Strategy4Options = {}
): Promise<{ success: boolean; totalBytes: number }> {
  const opts = { ...DEFAULT_OPTIONS, ...options };
  const config = { ...DEFAULT_CONFIG, ...opts.printerConfig };

  console.log("📸 Strategy 4: Custom ESC/POS Encoder");
  console.log(`   Dithering: ${opts.ditheringMethod}`);
  console.log(`   Chunk size: ${opts.chunkSize} bytes`);

  // Process image
  console.log("🖼️  Processing image...");
  const { data, info } = await sharp(imagePath)
    .resize(PRINTER_WIDTH_PX, null, { withoutEnlargement: false })
    .sharpen({ sigma: 1.5 })
    .gamma(2.2)
    .grayscale()
    .normalize()
    .raw()
    .toBuffer({ resolveWithObject: true });

  console.log(`   Image size: ${info.width}x${info.height} pixels`);

  // Apply dithering
  console.log("🎨 Applying dithering...");
  let ditheredData: Uint8Array;
  switch (opts.ditheringMethod) {
    case "bayer":
      ditheredData = applyBayerDithering(data, info.width, info.height);
      break;
    case "floydsteinberg":
      ditheredData = applyFloydSteinbergDithering(data, info.width, info.height);
      break;
    case "threshold":
      ditheredData = applyThreshold(data);
      break;
    default:
      ditheredData = applyAtkinsonDithering(data, info.width, info.height);
  }

  // Encode as raster command
  console.log("📝 Encoding as ESC/POS commands...");
  const rasterData = encodeImageAsRaster(ditheredData, info.width, info.height);
  console.log(`   Encoded data: ${rasterData.length} bytes`);

  // Create end commands
  const endCommands = new Uint8Array([
    0x1b, 0x64, 0x04, // Feed 4 lines
    0x1d, 0x56, 0x41, 0x00, // Cut with feed
  ]);

  // Connect and send
  console.log(`🔌 Connecting to ${config.ip}:${config.port}...`);
  
  return new Promise(async (resolve, reject) => {
    try {
      const socket = await connect({
        hostname: config.ip,
        port: config.port,
        socket: {
          data() {},
          error(_, error) {
            console.error("❌ Socket error:", error);
            reject(error);
          },
        },
      });

      console.log("✅ Connected");

      // Send initialization
      socket.write(ESC_POS.INIT);
      await new Promise((r) => setTimeout(r, 50));

      // Send image data in chunks
      console.log(`🖨️  Sending data in ${opts.chunkSize}-byte chunks...`);
      let bytesSent = 0;
      
      for (let i = 0; i < rasterData.length; i += opts.chunkSize) {
        const chunk = rasterData.subarray(i, Math.min(i + opts.chunkSize, rasterData.length));
        socket.write(chunk);
        bytesSent += chunk.length;
        
        // Progress
        if (bytesSent % (opts.chunkSize * 10) === 0 || i + opts.chunkSize >= rasterData.length) {
          const progress = Math.round((bytesSent / rasterData.length) * 100);
          console.log(`   Progress: ${progress}% (${bytesSent}/${rasterData.length} bytes)`);
        }
        
        // Delay between chunks
        if (i + opts.chunkSize < rasterData.length) {
          await new Promise((r) => setTimeout(r, opts.delayBetweenChunks));
        }
      }

      // Send end commands
      console.log("📄 Sending feed and cut commands...");
      socket.write(endCommands);

      // Wait for printing to complete
      const waitTime = Math.max(2000, Math.floor(rasterData.length / 500));
      console.log(`⏳ Waiting ${waitTime}ms for print to complete...`);
      await new Promise((r) => setTimeout(r, waitTime));

      socket.end();
      console.log("✅ Print completed");

      resolve({
        success: true,
        totalBytes: rasterData.length + endCommands.length + ESC_POS.INIT.length,
      });
    } catch (error) {
      console.error("❌ Error:", error);
      reject(error);
    }
  });
}

export default printStrategy4;
