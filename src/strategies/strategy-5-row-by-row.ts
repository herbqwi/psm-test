/**
 * Strategy 5: Row-by-Row with Aggressive Flow Control
 * 
 * Sends image data row by row with delays to ensure
 * the printer can keep up. This is the most conservative
 * approach and should work with any printer.
 * 
 * Key features:
 * - Sends each row individually
 * - Configurable delays between rows
 * - Batch rows for better performance while maintaining stability
 * - Status checks (if supported)
 */

import sharp from "sharp";
import { connect, type Socket } from "bun";
import { PRINTER_WIDTH_PX } from "../utils/image-processing";
import { DEFAULT_CONFIG, ESC_POS, type PrinterConfig } from "../utils/printer-connection";

export interface Strategy5Options {
  rowBatchSize?: number; // Send N rows at a time
  delayPerBatch?: number; // Delay after each batch in ms
  useGSv0PerBatch?: boolean; // Use GS v 0 for each batch (recommended)
  printerConfig?: Partial<PrinterConfig>;
}

const DEFAULT_OPTIONS: Required<Strategy5Options> = {
  rowBatchSize: 64, // 64 rows per batch (good balance)
  delayPerBatch: 50, // 50ms delay
  useGSv0PerBatch: true,
  printerConfig: {},
};

/**
 * Apply Atkinson dithering
 */
function applyDithering(data: Uint8Array, width: number, height: number): Uint8Array {
  const result = new Uint8Array(data);
  
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      const oldPixel = result[idx];
      const newPixel = oldPixel < 128 ? 0 : 255;
      result[idx] = newPixel;
      
      const err = Math.floor((oldPixel - newPixel) / 8);
      if (err === 0) continue;
      
      const clamp = (v: number) => Math.max(0, Math.min(255, Math.round(v)));
      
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
 * Create GS v 0 command for a batch of rows
 */
function createBatchCommand(
  ditheredData: Uint8Array,
  width: number,
  totalHeight: number,
  startRow: number,
  batchHeight: number
): Uint8Array {
  const actualHeight = Math.min(batchHeight, totalHeight - startRow);
  const widthBytes = Math.ceil(width / 8);
  
  // GS v 0 header + pixel data
  const dataSize = widthBytes * actualHeight;
  const buffer = new Uint8Array(8 + dataSize);
  
  // Header
  buffer[0] = 0x1d; // GS
  buffer[1] = 0x76; // v
  buffer[2] = 0x30; // 0
  buffer[3] = 0x00; // m
  buffer[4] = widthBytes & 0xff;
  buffer[5] = (widthBytes >> 8) & 0xff;
  buffer[6] = actualHeight & 0xff;
  buffer[7] = (actualHeight >> 8) & 0xff;
  
  // Pack pixels for this batch
  let offset = 8;
  for (let y = 0; y < actualHeight; y++) {
    const srcY = startRow + y;
    for (let byteX = 0; byteX < widthBytes; byteX++) {
      let byte = 0;
      for (let bit = 0; bit < 8; bit++) {
        const pixelX = byteX * 8 + bit;
        if (pixelX < width) {
          const idx = srcY * width + pixelX;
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
 * Print using row-by-row batching with delays
 */
export async function printStrategy5(
  imagePath: string,
  options: Strategy5Options = {}
): Promise<{ success: boolean; batchCount: number; totalBytes: number }> {
  const opts = { ...DEFAULT_OPTIONS, ...options };
  const config = { ...DEFAULT_CONFIG, ...opts.printerConfig };

  console.log("📸 Strategy 5: Row-by-Row with Aggressive Flow Control");
  console.log(`   Batch size: ${opts.rowBatchSize} rows`);
  console.log(`   Delay per batch: ${opts.delayPerBatch}ms`);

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
  const ditheredData = applyDithering(data, info.width, info.height);

  const batchCount = Math.ceil(info.height / opts.rowBatchSize);
  console.log(`   Will send ${batchCount} batches`);

  // Connect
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

      // Initialize
      socket.write(ESC_POS.INIT);
      await new Promise((r) => setTimeout(r, 100));

      let totalBytes = ESC_POS.INIT.length;

      // Send batches
      console.log("🖨️  Sending row batches...");
      
      for (let batch = 0; batch < batchCount; batch++) {
        const startRow = batch * opts.rowBatchSize;
        const batchData = createBatchCommand(
          ditheredData,
          info.width,
          info.height,
          startRow,
          opts.rowBatchSize
        );

        socket.write(batchData);
        totalBytes += batchData.length;

        // Progress
        const progress = Math.round(((batch + 1) / batchCount) * 100);
        if (batch % 10 === 0 || batch === batchCount - 1) {
          console.log(`   Progress: ${progress}% (batch ${batch + 1}/${batchCount})`);
        }

        // Delay between batches
        if (batch < batchCount - 1 && opts.delayPerBatch > 0) {
          await new Promise((r) => setTimeout(r, opts.delayPerBatch));
        }
      }

      // Send end commands
      console.log("📄 Sending feed and cut commands...");
      const endCommands = new Uint8Array([
        0x1b, 0x64, 0x04, // Feed 4 lines
        0x1d, 0x56, 0x41, 0x00, // Cut
      ]);
      socket.write(endCommands);
      totalBytes += endCommands.length;

      // Wait for completion
      const waitTime = Math.max(2000, batchCount * 20);
      console.log(`⏳ Waiting ${waitTime}ms for print to complete...`);
      await new Promise((r) => setTimeout(r, waitTime));

      socket.end();
      console.log("✅ Print completed");

      resolve({
        success: true,
        batchCount,
        totalBytes,
      });
    } catch (error) {
      console.error("❌ Error:", error);
      reject(error);
    }
  });
}

/**
 * Ultra-conservative: single row at a time
 */
export async function printStrategy5Ultra(
  imagePath: string,
  options: Omit<Strategy5Options, "rowBatchSize"> = {}
): Promise<{ success: boolean; rowCount: number; totalBytes: number }> {
  console.log("📸 Strategy 5-Ultra: Single Row at a Time (Maximum Compatibility)");
  
  return printStrategy5(imagePath, {
    ...options,
    rowBatchSize: 1,
    delayPerBatch: 5,
  }) as Promise<{ success: boolean; rowCount: number; totalBytes: number }>;
}

export default printStrategy5;
