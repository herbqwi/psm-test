import { connect } from "bun";
import sharp from "sharp";

// --- Configuration ---
const PRINTER_IP = "192.168.1.30";
const PRINTER_PORT = 9100;
const PRINTER_WIDTH_PX = 576; // 576 for standard 80mm

// FIX: Set this to FALSE. 
// We want White (255) -> Printer 0 (No Burn)
// We want Black (0)   -> Printer 1 (Burn)
const INVERT_COLORS = false; 

async function encodeImage(filePath: string): Promise<Uint8Array> {
  // 1. Pre-processing pipeline
  let pipeline = sharp(filePath)
    .resize(PRINTER_WIDTH_PX, null)
    .sharpen({ sigma: 2 })
    .gamma(2.2) 
    .grayscale()
    .normalize();

  // Only run this if you actually want a negative image (e.g., white text on black box)
  if (INVERT_COLORS) {
    pipeline = pipeline.negate();
  }

  const { data, info } = await pipeline
    .raw()
    .toBuffer({ resolveWithObject: true });

  const width = info.width;
  const height = info.height;

  // 2. Atkinson Dithering (Standard)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width) + x;
      const oldPixel = data[idx];
      
      // Threshold: Closer to black (0) or white (255)?
      const newPixel = oldPixel < 128 ? 0 : 255;
      data[idx] = newPixel;

      const err = Math.floor((oldPixel - newPixel) / 8);

      if (err === 0) continue;

      if (x + 1 < width)           data[idx + 1]         += err;
      if (x + 2 < width)           data[idx + 2]         += err;
      if (x - 1 >= 0 && y + 1 < height) data[idx + width - 1] += err;
      if (y + 1 < height)          data[idx + width]     += err;
      if (x + 1 < width && y + 1 < height) data[idx + width + 1] += err;
      if (y + 2 < height)          data[idx + 2 * width] += err;
    }
  }

  // 3. Pack Bits
  const widthBytes = Math.ceil(width / 8);
  const buffer = new Uint8Array(8 + widthBytes * height);
  
  let offset = 0;
  // Header: GS v 0 m xL xH yL yH
  buffer.set([0x1d, 0x76, 0x30, 0x00], offset); offset += 4;
  buffer.set([widthBytes % 256, Math.floor(widthBytes / 256)], offset); offset += 2;
  buffer.set([height % 256, Math.floor(height / 256)], offset); offset += 2;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < widthBytes; x++) {
      let byte = 0;
      for (let bit = 0; bit < 8; bit++) {
        const pixelX = x * 8 + bit;
        if (pixelX < width) {
          const idx = (y * width) + pixelX;
          
          // CRITICAL FIX LOGIC:
          // If the pixel is BLACK (0), we set the bit to 1 (Burn).
          // If the pixel is WHITE (255), we leave the bit as 0 (Skip).
          if (data[idx] === 0) {
            byte |= (1 << (7 - bit));
          }
        }
      }
      buffer[offset++] = byte;
    }
  }

  return buffer;
}

async function printSystem(filePath: string) {
  try {
    console.log(`Processing ${filePath}...`);
    const rasterData = await encodeImage(filePath);
    const endCommand = new Uint8Array([0x1b, 0x64, 0x04, 0x1d, 0x56, 0x41, 0x00]);

    console.log(`🔌 Connecting to ${PRINTER_IP}...`);
    const socket = await connect({
      hostname: PRINTER_IP,
      port: PRINTER_PORT,
      socket: {
        data() {},
        error(s, e) { console.error("❌ Socket error:", e); s.end(); },
      }
    });

    socket.write(rasterData);
    socket.write(endCommand);
    
    await new Promise(r => setTimeout(r, 2000));
    socket.end();
    console.log("✅ Printed.");

  } catch (error) {
    console.error("❌ Error:", error instanceof Error ? error.message : error);
  }
}

const fileArg = process.argv[2];
if (fileArg) await printSystem(fileArg);
else console.log("Usage: bun run src/index.ts <image>");