/**
 * Strategy 6: Downloaded Graphics (GS ( L) 
 * 
 * Uses the GS ( L command to download graphics to printer memory
 * before printing. This can be more reliable for large images.
 * 
 * The printer stores the image in its buffer, then prints on command.
 * This separates data transfer from printing, which can help with
 * timing-sensitive operations.
 * 
 * Key features:
 * - Downloads image to printer's NV memory or RAM
 * - Prints on separate command
 * - Can be more reliable for large images
 * - May not be supported on all printers
 */

import sharp from "sharp";
import { connect } from "bun";
import { PRINTER_WIDTH_PX } from "../utils/image-processing";
import { DEFAULT_CONFIG, ESC_POS, type PrinterConfig } from "../utils/printer-connection";

export interface Strategy6Options {
  printerConfig?: Partial<PrinterConfig>;
  storageArea?: "ram" | "flash"; // Where to store (flash = non-volatile)
}

const DEFAULT_OPTIONS: Required<Strategy6Options> = {
  printerConfig: {},
  storageArea: "ram",
};

/**
 * Apply dithering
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
 * Create GS ( L define raster format graphics command
 * This stores the graphics data in the printer
 */
function createGSLDefineCommand(
  ditheredData: Uint8Array,
  width: number,
  height: number,
  keyCode: number[] = [0x20, 0x20] // Default key code (space space)
): Uint8Array {
  const widthBytes = Math.ceil(width / 8);
  const pixelDataSize = widthBytes * height;
  
  // Function 112: Define raster format graphics data
  // GS ( L pL pH m fn a kc1 kc2 b x y [d1...dk]
  //
  // pL pH = total bytes after pH: (m + fn + a + kc1 + kc2 + b + x1 + x2 + y1 + y2 + data)
  //       = 1 + 1 + 1 + 1 + 1 + 1 + 2 + 2 + pixelDataSize = 10 + pixelDataSize
  
  const paramBytes = 10 + pixelDataSize;
  const pL = paramBytes & 0xff;
  const pH = (paramBytes >> 8) & 0xff;
  
  // Header: GS ( L pL pH m fn a kc1 kc2 b x1 x2 y1 y2
  const headerSize = 14;
  const buffer = new Uint8Array(headerSize + pixelDataSize);
  
  let offset = 0;
  buffer[offset++] = 0x1d; // GS
  buffer[offset++] = 0x28; // (
  buffer[offset++] = 0x4c; // L
  buffer[offset++] = pL;
  buffer[offset++] = pH;
  buffer[offset++] = 0x30; // m = 48
  buffer[offset++] = 0x70; // fn = 112 (Define raster format)
  buffer[offset++] = 0x30; // a = 48 (normal mode)
  buffer[offset++] = keyCode[0]; // kc1
  buffer[offset++] = keyCode[1]; // kc2
  buffer[offset++] = 0x01; // b = 1 (dots per byte width)
  buffer[offset++] = widthBytes & 0xff; // x1
  buffer[offset++] = (widthBytes >> 8) & 0xff; // x2
  buffer[offset++] = height & 0xff; // y1
  buffer[offset++] = (height >> 8) & 0xff; // y2
  
  // Pack and add pixel data
  for (let y = 0; y < height; y++) {
    for (let byteX = 0; byteX < widthBytes; byteX++) {
      let byte = 0;
      for (let bit = 0; bit < 8; bit++) {
        const pixelX = byteX * 8 + bit;
        if (pixelX < width) {
          const idx = y * width + pixelX;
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
 * Create GS ( L print stored graphics command
 */
function createGSLPrintCommand(keyCode: number[] = [0x20, 0x20]): Uint8Array {
  // Function 50: Print raster format graphics
  // GS ( L pL pH m fn kc1 kc2
  return new Uint8Array([
    0x1d, // GS
    0x28, // (
    0x4c, // L
    0x04, 0x00, // pL pH = 4
    0x30, // m = 48
    0x32, // fn = 50 (Print)
    keyCode[0], // kc1
    keyCode[1], // kc2
  ]);
}

/**
 * Create GS ( L delete stored graphics command
 */
function createGSLDeleteCommand(keyCode: number[] = [0x20, 0x20]): Uint8Array {
  // Function 51: Delete graphics data
  return new Uint8Array([
    0x1d, // GS
    0x28, // (
    0x4c, // L
    0x04, 0x00, // pL pH = 4
    0x30, // m = 48
    0x41, // fn = 65 (Delete specified)
    keyCode[0],
    keyCode[1],
  ]);
}

/**
 * Print using downloaded graphics approach
 */
export async function printStrategy6(
  imagePath: string,
  options: Strategy6Options = {}
): Promise<{ success: boolean; totalBytes: number }> {
  const opts = { ...DEFAULT_OPTIONS, ...options };
  const config = { ...DEFAULT_CONFIG, ...opts.printerConfig };

  console.log("📸 Strategy 6: Downloaded Graphics (GS ( L)");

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

  // Create commands
  const keyCode = [0x41, 0x41]; // "AA" as key code
  const defineCommand = createGSLDefineCommand(ditheredData, info.width, info.height, keyCode);
  const printCommand = createGSLPrintCommand(keyCode);
  const deleteCommand = createGSLDeleteCommand(keyCode);

  console.log(`   Define command: ${defineCommand.length} bytes`);
  console.log(`   Print command: ${printCommand.length} bytes`);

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

      let totalBytes = 0;

      // Initialize printer
      console.log("🔧 Initializing printer...");
      socket.write(ESC_POS.INIT);
      totalBytes += ESC_POS.INIT.length;
      await new Promise((r) => setTimeout(r, 100));

      // Delete any existing graphics with same key
      console.log("🗑️  Clearing previous graphics...");
      socket.write(deleteCommand);
      totalBytes += deleteCommand.length;
      await new Promise((r) => setTimeout(r, 100));

      // Upload graphics data in chunks
      console.log("📤 Uploading graphics to printer memory...");
      const chunkSize = 2048;
      
      for (let i = 0; i < defineCommand.length; i += chunkSize) {
        const chunk = defineCommand.subarray(i, Math.min(i + chunkSize, defineCommand.length));
        socket.write(chunk);
        
        // Progress
        const progress = Math.round((i / defineCommand.length) * 100);
        if (i % (chunkSize * 10) === 0 || i + chunkSize >= defineCommand.length) {
          console.log(`   Upload progress: ${progress}%`);
        }
        
        // Small delay between chunks
        if (i + chunkSize < defineCommand.length) {
          await new Promise((r) => setTimeout(r, 20));
        }
      }
      totalBytes += defineCommand.length;

      // Wait for graphics to be stored
      console.log("⏳ Waiting for graphics to be stored...");
      await new Promise((r) => setTimeout(r, 500));

      // Print the stored graphics
      console.log("🖨️  Printing stored graphics...");
      socket.write(printCommand);
      totalBytes += printCommand.length;

      // Feed and cut
      console.log("📄 Feeding and cutting...");
      await new Promise((r) => setTimeout(r, 200));
      const endCommands = new Uint8Array([
        0x1b, 0x64, 0x04, // Feed 4 lines
        0x1d, 0x56, 0x41, 0x00, // Cut
      ]);
      socket.write(endCommands);
      totalBytes += endCommands.length;

      // Wait for print completion
      const waitTime = Math.max(3000, Math.floor(defineCommand.length / 500));
      console.log(`⏳ Waiting ${waitTime}ms for print to complete...`);
      await new Promise((r) => setTimeout(r, waitTime));

      // Delete graphics from memory
      console.log("🗑️  Cleaning up graphics memory...");
      socket.write(deleteCommand);
      totalBytes += deleteCommand.length;
      await new Promise((r) => setTimeout(r, 100));

      socket.end();
      console.log("✅ Print completed");

      resolve({
        success: true,
        totalBytes,
      });
    } catch (error) {
      console.error("❌ Error:", error);
      reject(error);
    }
  });
}

export default printStrategy6;
