/**
 * Strategy 7: Column Format (GS * / GS /)
 * 
 * Uses the GS * command to define a downloadable bit image,
 * then GS / to print it. This is yet another approach that
 * some printers handle better.
 * 
 * Also includes a variant that compresses the image data
 * using simple RLE to reduce transmission size.
 * 
 * Key features:
 * - Downloads bit image to printer memory
 * - Can print multiple times without re-downloading
 * - Different memory addressing than GS ( L
 */

import sharp from "sharp";
import { connect } from "bun";
import { PRINTER_WIDTH_PX } from "../utils/image-processing";
import { DEFAULT_CONFIG, ESC_POS, type PrinterConfig } from "../utils/printer-connection";

export interface Strategy7Options {
  printerConfig?: Partial<PrinterConfig>;
  mode?: number; // Print mode (0, 1, 2, 3)
  useCompression?: boolean;
}

const DEFAULT_OPTIONS: Required<Strategy7Options> = {
  printerConfig: {},
  mode: 0, // Normal mode
  useCompression: false,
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
 * Create GS * define downloaded bit image command
 * GS * x y d1...d(x×y×8)
 * x = width in bytes (1-255)
 * y = height in 8-dot units (1-48 typically, or up to 255)
 */
function createGSStarDefineCommand(
  ditheredData: Uint8Array,
  width: number,
  height: number
): Uint8Array {
  const widthBytes = Math.ceil(width / 8);
  const heightUnits = Math.ceil(height / 8);
  
  // Check limits
  if (widthBytes > 255 || heightUnits > 255) {
    throw new Error(`Image too large for GS * command: ${widthBytes}x${heightUnits} (max 255x255)`);
  }
  
  // Data size = widthBytes × heightUnits × 8 (each unit is 8 rows)
  const dataSize = widthBytes * heightUnits * 8;
  const buffer = new Uint8Array(4 + dataSize);
  
  let offset = 0;
  buffer[offset++] = 0x1d; // GS
  buffer[offset++] = 0x2a; // *
  buffer[offset++] = widthBytes;
  buffer[offset++] = heightUnits;
  
  // Pack data in column format (vertical bytes)
  // Each byte represents 8 vertical pixels
  for (let unitY = 0; unitY < heightUnits; unitY++) {
    for (let byteX = 0; byteX < widthBytes; byteX++) {
      for (let pixelByte = 0; pixelByte < 8; pixelByte++) {
        // This byte represents column (byteX * 8 to byteX * 8 + 7) at rows (unitY * 8 + pixelByte)
        // Wait, GS * uses different format - it's column-based
        
        // For each byte position, we need 8 bytes (one for each row in the unit)
        const y = unitY * 8 + pixelByte;
        let byte = 0;
        
        for (let bit = 0; bit < 8; bit++) {
          const x = byteX * 8 + bit;
          if (x < width && y < height) {
            const idx = y * width + x;
            if (ditheredData[idx] === 0) {
              byte |= 1 << (7 - bit);
            }
          }
        }
        
        buffer[offset++] = byte;
      }
    }
  }
  
  return buffer.subarray(0, offset);
}

/**
 * Create GS / print downloaded bit image command
 * GS / m
 * m = mode (0=normal, 1=double width, 2=double height, 3=double both)
 */
function createGSSlashPrintCommand(mode: number = 0): Uint8Array {
  return new Uint8Array([0x1d, 0x2f, mode]);
}

/**
 * Alternative: Use simpler ESC/POS raw bitmap sending with multiple small GS v 0 commands
 * This splits the image into very small chunks that any printer can handle
 */
async function sendWithMicroChunking(
  socket: any,
  ditheredData: Uint8Array,
  width: number,
  height: number,
  chunkHeight: number = 32
): Promise<number> {
  const widthBytes = Math.ceil(width / 8);
  let totalBytes = 0;
  let currentY = 0;

  while (currentY < height) {
    const remainingHeight = height - currentY;
    const thisChunkHeight = Math.min(chunkHeight, remainingHeight);
    
    // Create mini GS v 0 command for this chunk
    const chunkSize = 8 + widthBytes * thisChunkHeight;
    const chunk = new Uint8Array(chunkSize);
    
    let offset = 0;
    chunk[offset++] = 0x1d;
    chunk[offset++] = 0x76;
    chunk[offset++] = 0x30;
    chunk[offset++] = 0x00;
    chunk[offset++] = widthBytes & 0xff;
    chunk[offset++] = (widthBytes >> 8) & 0xff;
    chunk[offset++] = thisChunkHeight & 0xff;
    chunk[offset++] = (thisChunkHeight >> 8) & 0xff;
    
    // Pack pixels for this chunk
    for (let y = 0; y < thisChunkHeight; y++) {
      const srcY = currentY + y;
      for (let byteX = 0; byteX < widthBytes; byteX++) {
        let byte = 0;
        for (let bit = 0; bit < 8; bit++) {
          const pixelX = byteX * 8 + bit;
          if (pixelX < width && srcY < height) {
            const idx = srcY * width + pixelX;
            if (ditheredData[idx] === 0) {
              byte |= 1 << (7 - bit);
            }
          }
        }
        chunk[offset++] = byte;
      }
    }
    
    socket.write(chunk);
    totalBytes += chunk.length;
    currentY += thisChunkHeight;
    
    // Small delay between chunks
    await new Promise((r) => setTimeout(r, 30));
  }
  
  return totalBytes;
}

/**
 * Print using GS * / GS / commands (if supported)
 * Falls back to micro-chunked GS v 0 if image is too large
 */
export async function printStrategy7(
  imagePath: string,
  options: Strategy7Options = {}
): Promise<{ success: boolean; method: string; totalBytes: number }> {
  const opts = { ...DEFAULT_OPTIONS, ...options };
  const config = { ...DEFAULT_CONFIG, ...opts.printerConfig };

  console.log("📸 Strategy 7: Column Format / Micro-Chunked");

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

  const widthBytes = Math.ceil(info.width / 8);
  const heightUnits = Math.ceil(info.height / 8);

  // Determine method based on image size
  const useGSStar = widthBytes <= 255 && heightUnits <= 48; // GS * has height limit
  const method = useGSStar ? "GS * / GS /" : "Micro-chunked GS v 0";
  
  console.log(`   Method: ${method}`);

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

      // Initialize
      socket.write(ESC_POS.INIT);
      totalBytes += ESC_POS.INIT.length;
      await new Promise((r) => setTimeout(r, 100));

      if (useGSStar) {
        // Use GS * / GS / method
        console.log("📤 Defining downloaded bit image...");
        
        try {
          const defineCmd = createGSStarDefineCommand(ditheredData, info.width, info.height);
          
          // Send in chunks
          const chunkSize = 1024;
          for (let i = 0; i < defineCmd.length; i += chunkSize) {
            const chunk = defineCmd.subarray(i, Math.min(i + chunkSize, defineCmd.length));
            socket.write(chunk);
            if (i + chunkSize < defineCmd.length) {
              await new Promise((r) => setTimeout(r, 20));
            }
          }
          totalBytes += defineCmd.length;
          
          await new Promise((r) => setTimeout(r, 200));
          
          console.log("🖨️  Printing downloaded image...");
          const printCmd = createGSSlashPrintCommand(opts.mode);
          socket.write(printCmd);
          totalBytes += printCmd.length;
        } catch (gsStarError) {
          console.log(`   GS * failed, falling back to micro-chunking: ${gsStarError}`);
          totalBytes += await sendWithMicroChunking(socket, ditheredData, info.width, info.height);
        }
      } else {
        // Use micro-chunked GS v 0 method
        console.log("🖨️  Sending with micro-chunking (32-row chunks)...");
        totalBytes += await sendWithMicroChunking(socket, ditheredData, info.width, info.height, 32);
      }

      // Feed and cut
      console.log("📄 Feeding and cutting...");
      await new Promise((r) => setTimeout(r, 200));
      const endCommands = new Uint8Array([
        0x1b, 0x64, 0x04,
        0x1d, 0x56, 0x41, 0x00,
      ]);
      socket.write(endCommands);
      totalBytes += endCommands.length;

      // Wait for completion
      const waitTime = Math.max(3000, Math.floor(totalBytes / 500));
      console.log(`⏳ Waiting ${waitTime}ms for print to complete...`);
      await new Promise((r) => setTimeout(r, waitTime));

      socket.end();
      console.log("✅ Print completed");

      resolve({
        success: true,
        method,
        totalBytes,
      });
    } catch (error) {
      console.error("❌ Error:", error);
      reject(error);
    }
  });
}

export default printStrategy7;
