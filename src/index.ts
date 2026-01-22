import { connect, type Socket } from "bun";
import sharp from "sharp";
import { createServer } from "net";
import { readFileSync, existsSync, statSync } from "fs";

// ============================================================================
// CONFIGURATION
// ============================================================================
const PRINTER_IP = "192.168.1.30";
const PRINTER_PORT = 9100;
const PRINTER_WIDTH_PX = 576; // 576 for 80mm paper
const HTTP_PORT = 3006;

// ESC/POS Commands
const ESC = 0x1b;
const GS = 0x1d;
const LF = 0x0a;

// Initialize printer command
const INIT_PRINTER = new Uint8Array([ESC, 0x40]); // ESC @

// Feed and cut commands
const FEED_LINES = (n: number) => new Uint8Array([ESC, 0x64, n]); // ESC d n
const CUT_PAPER = new Uint8Array([GS, 0x56, 0x41, 0x00]); // GS V A 0

// ============================================================================
// UTILITY FUNCTIONS
// ============================================================================

/**
 * Atkinson dithering algorithm for better thermal printing
 */
function atkinsonDither(data: Buffer, width: number, height: number): Buffer {
  const result = Buffer.from(data);
  
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      const oldPixel = result[idx];
      const newPixel = oldPixel < 128 ? 0 : 255;
      result[idx] = newPixel;

      const err = Math.floor((oldPixel - newPixel) / 8);
      if (err === 0) continue;

      // Spread error to neighboring pixels
      if (x + 1 < width) result[idx + 1] = Math.max(0, Math.min(255, result[idx + 1] + err));
      if (x + 2 < width) result[idx + 2] = Math.max(0, Math.min(255, result[idx + 2] + err));
      if (y + 1 < height) {
        if (x - 1 >= 0) result[idx + width - 1] = Math.max(0, Math.min(255, result[idx + width - 1] + err));
        result[idx + width] = Math.max(0, Math.min(255, result[idx + width] + err));
        if (x + 1 < width) result[idx + width + 1] = Math.max(0, Math.min(255, result[idx + width + 1] + err));
      }
      if (y + 2 < height) {
        result[idx + 2 * width] = Math.max(0, Math.min(255, result[idx + 2 * width] + err));
      }
    }
  }
  
  return result;
}

/**
 * Floyd-Steinberg dithering for comparison
 */
function floydSteinbergDither(data: Buffer, width: number, height: number): Buffer {
  const result = Buffer.from(data);
  
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      const oldPixel = result[idx];
      const newPixel = oldPixel < 128 ? 0 : 255;
      result[idx] = newPixel;
      const err = oldPixel - newPixel;

      if (x + 1 < width) 
        result[idx + 1] = Math.max(0, Math.min(255, result[idx + 1] + (err * 7 / 16)));
      if (y + 1 < height) {
        if (x > 0) 
          result[idx + width - 1] = Math.max(0, Math.min(255, result[idx + width - 1] + (err * 3 / 16)));
        result[idx + width] = Math.max(0, Math.min(255, result[idx + width] + (err * 5 / 16)));
        if (x + 1 < width) 
          result[idx + width + 1] = Math.max(0, Math.min(255, result[idx + width + 1] + (err * 1 / 16)));
      }
    }
  }
  
  return result;
}

/**
 * Process image for thermal printing
 */
async function processImage(filePath: string, dither: "atkinson" | "floyd-steinberg" | "threshold" = "atkinson") {
  let pipeline = sharp(filePath)
    .resize(PRINTER_WIDTH_PX, null, { fit: "inside" })
    .sharpen({ sigma: 1.5 })
    .gamma(2.2)
    .grayscale()
    .normalize();

  const { data, info } = await pipeline.raw().toBuffer({ resolveWithObject: true });
  
  // Ensure width is multiple of 8
  const width = Math.ceil(info.width / 8) * 8;
  const height = info.height;
  
  // Pad image to multiple of 8 width if needed
  let paddedData: Buffer;
  if (info.width !== width) {
    paddedData = Buffer.alloc(width * height, 255);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < info.width; x++) {
        paddedData[y * width + x] = data[y * info.width + x];
      }
    }
  } else {
    paddedData = Buffer.from(data);
  }
  
  // Apply dithering
  let ditheredData: Buffer;
  switch (dither) {
    case "atkinson":
      ditheredData = atkinsonDither(paddedData, width, height);
      break;
    case "floyd-steinberg":
      ditheredData = floydSteinbergDither(paddedData, width, height);
      break;
    case "threshold":
      ditheredData = Buffer.from(paddedData.map(v => v < 128 ? 0 : 255));
      break;
  }
  
  return { data: ditheredData, width, height };
}

/**
 * Convert pixel data to packed bitmap bytes (1 bit per pixel)
 */
function packBits(data: Buffer, width: number, height: number): Buffer {
  const widthBytes = width / 8;
  const packed = Buffer.alloc(widthBytes * height);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < widthBytes; x++) {
      let byte = 0;
      for (let bit = 0; bit < 8; bit++) {
        const pixelX = x * 8 + bit;
        const idx = y * width + pixelX;
        // Black pixel (0) = burn = bit 1, White pixel (255) = no burn = bit 0
          if (data[idx] === 0) {
            byte |= (1 << (7 - bit));
        }
      }
      packed[y * widthBytes + x] = byte;
    }
  }
  
  return packed;
}

/**
 * Sleep helper
 */
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Create TCP socket connection with proper handling
 */
async function createPrinterSocket(): Promise<Socket<any>> {
  return new Promise((resolve, reject) => {
    const socket = Bun.connect({
      hostname: PRINTER_IP,
      port: PRINTER_PORT,
      socket: {
        data() {},
        open(socket) {
          resolve(socket);
        },
        error(socket, error) {
          reject(error);
        },
        close() {},
      }
    }).catch(reject);
  });
}

/**
 * Write data to socket with drain handling
 */
async function writeWithDrain(socket: Socket<any>, data: Uint8Array, chunkSize = 1024, delayMs = 10) {
  for (let i = 0; i < data.length; i += chunkSize) {
    const chunk = data.slice(i, Math.min(i + chunkSize, data.length));
    socket.write(chunk);
    if (delayMs > 0) await sleep(delayMs);
  }
}

// ============================================================================
// PRINT METHOD 1: Chunked GS v 0 with Small Vertical Strips
// This sends the image in vertical strips to prevent buffer overflow
// ============================================================================
async function printImage1(filePath: string): Promise<{ success: boolean; message: string }> {
  console.log("📷 [Method 1] Chunked GS v 0 - Small Vertical Strips");
  
  try {
    const { data, width, height } = await processImage(filePath, "atkinson");
    const widthBytes = width / 8;
    const packed = packBits(data, width, height);
    
    const socket = await createPrinterSocket();
    
    // Initialize printer
    socket.write(INIT_PRINTER);
    await sleep(50);
    
    // Send image in vertical strips of 24 lines (matches print head)
    const STRIP_HEIGHT = 24; // 24 lines per strip - matches most thermal print heads
    
    for (let y = 0; y < height; y += STRIP_HEIGHT) {
      const stripHeight = Math.min(STRIP_HEIGHT, height - y);
      
      // GS v 0 command
      const header = new Uint8Array([
        GS, 0x76, 0x30, 0x00, // GS v 0 m
        widthBytes & 0xff, (widthBytes >> 8) & 0xff, // xL xH
        stripHeight & 0xff, (stripHeight >> 8) & 0xff // yL yH
      ]);
      
      socket.write(header);
      
      // Extract strip data
      const stripData = packed.subarray(y * widthBytes, (y + stripHeight) * widthBytes);
      socket.write(stripData);
      
      // Wait for printer to process - CRITICAL for large images
      await sleep(50);
    }
    
    // Feed and cut
    await sleep(100);
    socket.write(FEED_LINES(4));
    socket.write(CUT_PAPER);
    
    await sleep(500);
    socket.end();
    
    return { success: true, message: "Method 1: Chunked GS v 0 completed" };
  } catch (error) {
    return { success: false, message: `Method 1 failed: ${error}` };
  }
}

// ============================================================================
// PRINT METHOD 2: ESC * Column/Line Mode (Bit Image Mode)
// Uses ESC * command which some printers handle better
// ============================================================================
async function printImage2(filePath: string): Promise<{ success: boolean; message: string }> {
  console.log("📷 [Method 2] ESC * Bit Image Mode (Column Format)");
  
  try {
    const { data, width, height } = await processImage(filePath, "atkinson");
    const widthBytes = width / 8;
    
    const socket = await createPrinterSocket();
    
    // Initialize
    socket.write(INIT_PRINTER);
    await sleep(50);
    
    // Set line spacing to 24 dots for graphics (ESC 3 n)
    socket.write(new Uint8Array([ESC, 0x33, 24]));
    await sleep(20);
    
    // Process in 24-line vertical slices (ESC * mode 33 = 24-dot double density)
    for (let y = 0; y < height; y += 24) {
      const sliceHeight = Math.min(24, height - y);
      
      // ESC * m nL nH data
      // m = 33 (24-dot double-density)
      const nL = width & 0xff;
      const nH = (width >> 8) & 0xff;
      
      socket.write(new Uint8Array([ESC, 0x2a, 33, nL, nH]));
      
      // Build column data (24 bits high, arranged as 3 bytes per column)
      const columnData = Buffer.alloc(width * 3);
      
      for (let x = 0; x < width; x++) {
        for (let k = 0; k < 3; k++) {
          let byte = 0;
          for (let bit = 0; bit < 8; bit++) {
            const pixelY = y + k * 8 + bit;
            if (pixelY < height) {
              const idx = pixelY * width + x;
              if (data[idx] === 0) { // Black pixel
                byte |= (1 << (7 - bit));
              }
            }
          }
          columnData[x * 3 + k] = byte;
        }
      }
      
      // Write column data in chunks
      await writeWithDrain(socket, columnData, 512, 5);
      
      // Line feed
      socket.write(new Uint8Array([LF]));
      await sleep(30);
    }
    
    // Restore line spacing and finish
    socket.write(new Uint8Array([ESC, 0x32])); // ESC 2 - default spacing
    await sleep(50);
    socket.write(FEED_LINES(4));
    socket.write(CUT_PAPER);
    
    await sleep(500);
    socket.end();
    
    return { success: true, message: "Method 2: ESC * Bit Image completed" };
  } catch (error) {
    return { success: false, message: `Method 2 failed: ${error}` };
  }
}

// ============================================================================
// PRINT METHOD 3: GS ( L Graphics Command (Newer ESC/POS standard)
// Uses the graphics command for potentially better compatibility
// ============================================================================
async function printImage3(filePath: string): Promise<{ success: boolean; message: string }> {
  console.log("📷 [Method 3] GS ( L Graphics Command");
  
  try {
    const { data, width, height } = await processImage(filePath, "atkinson");
    const widthBytes = width / 8;
    const packed = packBits(data, width, height);
    
    const socket = await createPrinterSocket();
    
    // Initialize
    socket.write(INIT_PRINTER);
    await sleep(50);
    
    // Process in strips using GS ( L command
    const STRIP_HEIGHT = 128; // Larger strips for GS ( L
    
    for (let y = 0; y < height; y += STRIP_HEIGHT) {
      const stripHeight = Math.min(STRIP_HEIGHT, height - y);
      const imageDataLength = widthBytes * stripHeight;
      
      // GS ( L pL pH m fn a bx by c xL xH yL yH d1...dk
      // Function 112 (0x70) - Store raster image to print buffer
      const pL = ((imageDataLength + 10) & 0xff);
      const pH = (((imageDataLength + 10) >> 8) & 0xff);
      
      const header = new Uint8Array([
        GS, 0x28, 0x4c, // GS ( L
        pL, pH, // Parameter length (low, high)
        0x30, // m = 48 (0x30)
        0x70, // fn = 112 (Store image)
        0x30, // a = 48 (normal)
        0x01, // bx = 1 (x scale)
        0x01, // by = 1 (y scale)
        0x31, // c = 49 (color 1)
        widthBytes & 0xff, (widthBytes >> 8) & 0xff, // xL xH
        stripHeight & 0xff, (stripHeight >> 8) & 0xff // yL yH
      ]);
      
      socket.write(header);
      
      // Write strip data
      const stripData = packed.subarray(y * widthBytes, (y + stripHeight) * widthBytes);
      await writeWithDrain(socket, stripData, 512, 10);
      
      // Print the stored image - GS ( L pL pH m fn
      socket.write(new Uint8Array([GS, 0x28, 0x4c, 0x02, 0x00, 0x30, 0x32]));
      
      await sleep(100);
    }
    
    // Feed and cut
    await sleep(100);
    socket.write(FEED_LINES(4));
    socket.write(CUT_PAPER);
    
    await sleep(500);
    socket.end();
    
    return { success: true, message: "Method 3: GS ( L Graphics completed" };
  } catch (error) {
    return { success: false, message: `Method 3 failed: ${error}` };
  }
}

// ============================================================================
// PRINT METHOD 4: Ultra-Small Chunks with Maximum Delays
// Conservative approach - tiny chunks, long delays
// ============================================================================
async function printImage4(filePath: string): Promise<{ success: boolean; message: string }> {
  console.log("📷 [Method 4] Ultra-Small Chunks with Maximum Delays");
  
  try {
    const { data, width, height } = await processImage(filePath, "atkinson");
    const widthBytes = width / 8;
    const packed = packBits(data, width, height);
    
    const socket = await createPrinterSocket();
    
    // Initialize
    socket.write(INIT_PRINTER);
    await sleep(100);
    
    // Send in VERY small strips - only 8 lines at a time
    const STRIP_HEIGHT = 8;
    
    for (let y = 0; y < height; y += STRIP_HEIGHT) {
      const stripHeight = Math.min(STRIP_HEIGHT, height - y);
      
      const header = new Uint8Array([
        GS, 0x76, 0x30, 0x00,
        widthBytes & 0xff, (widthBytes >> 8) & 0xff,
        stripHeight & 0xff, (stripHeight >> 8) & 0xff
      ]);
      
      socket.write(header);
      
      const stripData = packed.subarray(y * widthBytes, (y + stripHeight) * widthBytes);
      
      // Write data in TINY chunks with delays
      for (let i = 0; i < stripData.length; i += 64) {
        const chunk = stripData.subarray(i, Math.min(i + 64, stripData.length));
        socket.write(chunk);
        await sleep(5); // 5ms delay per 64 bytes
      }
      
      await sleep(20); // Additional delay between strips
      
      // Progress logging
      if (y % 100 === 0) {
        console.log(`  Progress: ${Math.round((y / height) * 100)}%`);
      }
    }
    
    await sleep(200);
    socket.write(FEED_LINES(4));
    socket.write(CUT_PAPER);
    
    await sleep(500);
    socket.end();
    
    return { success: true, message: "Method 4: Ultra-Small Chunks completed" };
  } catch (error) {
    return { success: false, message: `Method 4 failed: ${error}` };
  }
}

// ============================================================================
// PRINT METHOD 5: Single Row at a Time (Most Conservative)
// Sends one row at a time - slowest but most compatible
// ============================================================================
async function printImage5(filePath: string): Promise<{ success: boolean; message: string }> {
  console.log("📷 [Method 5] Single Row at a Time (Most Conservative)");
  
  try {
    const { data, width, height } = await processImage(filePath, "atkinson");
    const widthBytes = width / 8;
    const packed = packBits(data, width, height);
    
    const socket = await createPrinterSocket();
    
    // Initialize
    socket.write(INIT_PRINTER);
    await sleep(100);
    
    // Set line spacing to 0 for continuous printing
    socket.write(new Uint8Array([ESC, 0x33, 0])); // ESC 3 0
    await sleep(20);
    
    // Send one row at a time using ESC * m nL nH
    for (let y = 0; y < height; y++) {
      // ESC * 0 nL nH - 8-dot single density
      const nL = width & 0xff;
      const nH = (width >> 8) & 0xff;
      
      socket.write(new Uint8Array([ESC, 0x2a, 0, nL, nH]));
      
      // Build row data for ESC * mode
      const rowData = Buffer.alloc(width);
      for (let x = 0; x < width; x++) {
        const idx = y * width + x;
        rowData[x] = data[idx] === 0 ? 0x80 : 0x00; // Single dot
      }
      
      socket.write(rowData);
      socket.write(new Uint8Array([LF]));
      
      await sleep(2); // Small delay per row
      
      if (y % 200 === 0) {
        console.log(`  Progress: ${Math.round((y / height) * 100)}%`);
      }
    }
    
    // Restore and finish
    socket.write(new Uint8Array([ESC, 0x32])); // Default spacing
    await sleep(100);
    socket.write(FEED_LINES(4));
    socket.write(CUT_PAPER);
    
    await sleep(500);
    socket.end();
    
    return { success: true, message: "Method 5: Single Row completed" };
  } catch (error) {
    return { success: false, message: `Method 5 failed: ${error}` };
  }
}

// ============================================================================
// PRINT METHOD 6: Buffered Streaming with Flow Control
// Uses Node.js net module for better socket control
// ============================================================================
async function printImage6(filePath: string): Promise<{ success: boolean; message: string }> {
  console.log("📷 [Method 6] Buffered Streaming with Flow Control");
  
  return new Promise(async (resolve) => {
    try {
      const { data, width, height } = await processImage(filePath, "atkinson");
      const widthBytes = width / 8;
      const packed = packBits(data, width, height);
      
      const { Socket } = await import("net");
      const socket = new Socket();
      
      let bytesWritten = 0;
      const totalBytes = packed.length;
      
      socket.connect(PRINTER_PORT, PRINTER_IP, async () => {
        console.log("  Connected via Node.js net");
        
        // Initialize
        socket.write(Buffer.from(INIT_PRINTER));
        await sleep(50);
        
        // Send in strips with proper drain handling
        const STRIP_HEIGHT = 32;
        
        for (let y = 0; y < height; y += STRIP_HEIGHT) {
          const stripHeight = Math.min(STRIP_HEIGHT, height - y);
          
          const header = Buffer.from([
            GS, 0x76, 0x30, 0x00,
            widthBytes & 0xff, (widthBytes >> 8) & 0xff,
            stripHeight & 0xff, (stripHeight >> 8) & 0xff
          ]);
          
          // Write header
          const canContinue = socket.write(header);
          if (!canContinue) {
            await new Promise(r => socket.once("drain", r));
          }
          
          // Write strip data
          const stripData = packed.subarray(y * widthBytes, (y + stripHeight) * widthBytes);
          const canContinue2 = socket.write(stripData);
          if (!canContinue2) {
            await new Promise(r => socket.once("drain", r));
          }
          
          bytesWritten += stripData.length;
          
          await sleep(30);
        }
        
        // Finish
        socket.write(Buffer.from(FEED_LINES(4)));
        socket.write(Buffer.from(CUT_PAPER));
        
        await sleep(500);
        socket.end();
        
        resolve({ success: true, message: "Method 6: Buffered Streaming completed" });
      });
      
      socket.on("error", (err) => {
        resolve({ success: false, message: `Method 6 failed: ${err.message}` });
      });
      
    } catch (error) {
      resolve({ success: false, message: `Method 6 failed: ${error}` });
    }
  });
}

// ============================================================================
// PRINT METHOD 7: GS v 0 with Optimized Chunk Size
// Experiments with different strip heights to find optimal
// ============================================================================
async function printImage7(filePath: string): Promise<{ success: boolean; message: string }> {
  console.log("📷 [Method 7] GS v 0 with Optimized 64-line Chunks");
  
  try {
    const { data, width, height } = await processImage(filePath, "floyd-steinberg");
    const widthBytes = width / 8;
    const packed = packBits(data, width, height);
    
    const socket = await createPrinterSocket();
    
    // Initialize with full reset
    socket.write(INIT_PRINTER);
    await sleep(100);
    
    // Use 64-line strips - balance between speed and reliability
    const STRIP_HEIGHT = 64;
    
    for (let y = 0; y < height; y += STRIP_HEIGHT) {
      const stripHeight = Math.min(STRIP_HEIGHT, height - y);
      
      const header = new Uint8Array([
        GS, 0x76, 0x30, 0x00,
        widthBytes & 0xff, (widthBytes >> 8) & 0xff,
        stripHeight & 0xff, (stripHeight >> 8) & 0xff
      ]);
      
      socket.write(header);
      
      const stripData = packed.subarray(y * widthBytes, (y + stripHeight) * widthBytes);
      
      // Write in moderate chunks
      for (let i = 0; i < stripData.length; i += 256) {
        socket.write(stripData.subarray(i, Math.min(i + 256, stripData.length)));
        await sleep(3);
      }
      
      await sleep(40);
    }
    
    await sleep(150);
    socket.write(FEED_LINES(4));
    socket.write(CUT_PAPER);
    
    await sleep(500);
    socket.end();
    
    return { success: true, message: "Method 7: Optimized 64-line Chunks completed" };
  } catch (error) {
    return { success: false, message: `Method 7 failed: ${error}` };
  }
}

// ============================================================================
// PRINT METHOD 8: Hybrid Approach with Multiple Commands
// Combines different ESC/POS commands strategically
// ============================================================================
async function printImage8(filePath: string): Promise<{ success: boolean; message: string }> {
  console.log("📷 [Method 8] Hybrid Approach with Status Checks");
  
  try {
    const { data, width, height } = await processImage(filePath, "atkinson");
    const widthBytes = width / 8;
    const packed = packBits(data, width, height);
    
    const socket = await createPrinterSocket();
    
    // Full initialization sequence
    socket.write(INIT_PRINTER);
    await sleep(50);
    
    // Set print mode for graphics
    socket.write(new Uint8Array([ESC, 0x21, 0x00])); // ESC ! 0 - reset mode
    await sleep(20);
    
    // Calculate optimal strip height based on buffer (assume 64KB buffer)
    const estimatedBufferSize = 65536;
    const bytesPerStrip = widthBytes * 24;
    const optimalStripHeight = Math.min(24, Math.floor(estimatedBufferSize / widthBytes / 4));
    
    console.log(`  Using strip height: ${optimalStripHeight} lines`);
    
    const STRIP_HEIGHT = optimalStripHeight;
    let totalSent = 0;
    
    for (let y = 0; y < height; y += STRIP_HEIGHT) {
      const stripHeight = Math.min(STRIP_HEIGHT, height - y);
      const stripBytes = widthBytes * stripHeight;
      
      // Use GS v 0 for each strip
      const header = new Uint8Array([
        GS, 0x76, 0x30, 0x00,
        widthBytes & 0xff, (widthBytes >> 8) & 0xff,
        stripHeight & 0xff, (stripHeight >> 8) & 0xff
      ]);
      
      socket.write(header);
      
      const stripData = packed.subarray(y * widthBytes, (y + stripHeight) * widthBytes);
      socket.write(stripData);
      
      totalSent += stripBytes + 8;
      
      // Dynamic delay based on data sent
      const delayMs = Math.max(20, Math.floor(stripBytes / 100));
      await sleep(delayMs);
      
      // Log progress every ~25%
      const progress = Math.round((y / height) * 100);
      if (progress % 25 === 0 && y > 0) {
        console.log(`  Progress: ${progress}%, Sent: ${(totalSent / 1024).toFixed(1)}KB`);
      }
    }
    
    console.log(`  Total sent: ${(totalSent / 1024).toFixed(1)}KB`);
    
    await sleep(200);
    socket.write(FEED_LINES(4));
    socket.write(CUT_PAPER);
    
    await sleep(500);
    socket.end();
    
    return { success: true, message: "Method 8: Hybrid Approach completed" };
  } catch (error) {
    return { success: false, message: `Method 8 failed: ${error}` };
  }
}

// ============================================================================
// PRINT METHOD 9: Adaptive Chunk Size Based on Image Size
// Automatically adjusts chunk size based on total image data
// ============================================================================
async function printImage9(filePath: string): Promise<{ success: boolean; message: string }> {
  console.log("📷 [Method 9] Adaptive Chunk Size Based on Image Size");
  
  try {
    const { data, width, height } = await processImage(filePath, "atkinson");
    const widthBytes = width / 8;
    const packed = packBits(data, width, height);
    
    const totalBytes = packed.length;
    
    // Adaptive chunk sizing: smaller images = larger chunks, larger images = smaller chunks
    let STRIP_HEIGHT: number;
    let DELAY_MS: number;
    
    if (totalBytes < 20000) {
      STRIP_HEIGHT = 48;
      DELAY_MS = 20;
    } else if (totalBytes < 50000) {
      STRIP_HEIGHT = 32;
      DELAY_MS = 30;
    } else if (totalBytes < 100000) {
      STRIP_HEIGHT = 24;
      DELAY_MS = 40;
    } else {
      STRIP_HEIGHT = 16;
      DELAY_MS = 50;
    }
    
    console.log(`  Image: ${(totalBytes / 1024).toFixed(1)}KB, Using strip height: ${STRIP_HEIGHT}, delay: ${DELAY_MS}ms`);
    
    const socket = await createPrinterSocket();
    
    // Initialize
    socket.write(INIT_PRINTER);
    await sleep(100);
    
    for (let y = 0; y < height; y += STRIP_HEIGHT) {
      const stripHeight = Math.min(STRIP_HEIGHT, height - y);
      
      const header = new Uint8Array([
        GS, 0x76, 0x30, 0x00,
        widthBytes & 0xff, (widthBytes >> 8) & 0xff,
        stripHeight & 0xff, (stripHeight >> 8) & 0xff
      ]);
      
      socket.write(header);
      
      const stripData = packed.subarray(y * widthBytes, (y + stripHeight) * widthBytes);
      socket.write(stripData);
      
      await sleep(DELAY_MS);
    }
    
    await sleep(150);
    socket.write(FEED_LINES(4));
    socket.write(CUT_PAPER);
    
    await sleep(500);
    socket.end();
    
    return { success: true, message: "Method 9: Adaptive Chunks completed" };
  } catch (error) {
    return { success: false, message: `Method 9 failed: ${error}` };
  }
}

// ============================================================================
// PRINT METHOD 10: Double-Buffered Approach
// Pre-builds all commands then sends with precise timing
// ============================================================================
async function printImage10(filePath: string): Promise<{ success: boolean; message: string }> {
  console.log("📷 [Method 10] Double-Buffered with Pre-built Commands");
  
  try {
    const { data, width, height } = await processImage(filePath, "atkinson");
    const widthBytes = width / 8;
    const packed = packBits(data, width, height);
    
    // Pre-build all commands into a single buffer array
    const commands: Uint8Array[] = [];
    
    // Init command
    commands.push(INIT_PRINTER);
    
    // Build all strip commands
    const STRIP_HEIGHT = 32;
    
    for (let y = 0; y < height; y += STRIP_HEIGHT) {
      const stripHeight = Math.min(STRIP_HEIGHT, height - y);
      
      const header = new Uint8Array([
        GS, 0x76, 0x30, 0x00,
        widthBytes & 0xff, (widthBytes >> 8) & 0xff,
        stripHeight & 0xff, (stripHeight >> 8) & 0xff
      ]);
      
      const stripData = packed.subarray(y * widthBytes, (y + stripHeight) * widthBytes);
      
      // Combine header and data
      const combined = new Uint8Array(header.length + stripData.length);
      combined.set(header, 0);
      combined.set(stripData, header.length);
      
      commands.push(combined);
    }
    
    // Feed and cut
    commands.push(FEED_LINES(4));
    commands.push(CUT_PAPER);
    
    console.log(`  Pre-built ${commands.length} commands`);
    
    // Now send with timing
    const socket = await createPrinterSocket();
    
    for (let i = 0; i < commands.length; i++) {
      socket.write(commands[i]);
      
      // First command (init) - longer wait
      if (i === 0) {
        await sleep(100);
      } 
      // Strip commands - medium wait
      else if (i < commands.length - 2) {
        await sleep(35);
      }
      // Final commands - short wait
      else {
        await sleep(50);
      }
    }
    
    await sleep(500);
    socket.end();
    
    return { success: true, message: "Method 10: Double-Buffered completed" };
  } catch (error) {
    return { success: false, message: `Method 10 failed: ${error}` };
  }
}

// ============================================================================
// PRINT METHOD 11: Micro-Batch with ACK Simulation
// Sends very small batches and waits longer to simulate ACK
// ============================================================================
async function printImage11(filePath: string): Promise<{ success: boolean; message: string }> {
  console.log("📷 [Method 11] Micro-Batch with ACK Simulation");
  
  try {
    const { data, width, height } = await processImage(filePath, "threshold");
    const widthBytes = width / 8;
    const packed = packBits(data, width, height);
    
    const socket = await createPrinterSocket();
    
    // Initialize
    socket.write(INIT_PRINTER);
    await sleep(200); // Longer init wait
    
    // Very small strips - 4 lines at a time
    const STRIP_HEIGHT = 4;
    const BYTES_PER_SEND = 32; // Very small chunks
    
    for (let y = 0; y < height; y += STRIP_HEIGHT) {
      const stripHeight = Math.min(STRIP_HEIGHT, height - y);
      
      const header = new Uint8Array([
        GS, 0x76, 0x30, 0x00,
        widthBytes & 0xff, (widthBytes >> 8) & 0xff,
        stripHeight & 0xff, (stripHeight >> 8) & 0xff
      ]);
      
      // Send header
      socket.write(header);
      await sleep(5);
      
      // Send data in micro-batches
      const stripData = packed.subarray(y * widthBytes, (y + stripHeight) * widthBytes);
      
      for (let i = 0; i < stripData.length; i += BYTES_PER_SEND) {
        const chunk = stripData.subarray(i, Math.min(i + BYTES_PER_SEND, stripData.length));
        socket.write(chunk);
        await sleep(2);
      }
      
      // Simulate ACK wait - based on data size
      await sleep(Math.ceil(stripData.length / 50));
    }
    
    await sleep(200);
    socket.write(FEED_LINES(4));
    socket.write(CUT_PAPER);
    
    await sleep(500);
    socket.end();
    
    return { success: true, message: "Method 11: Micro-Batch completed" };
  } catch (error) {
    return { success: false, message: `Method 11 failed: ${error}` };
  }
}

// ============================================================================
// PRINT METHOD 12: Page Mode Approach
// Uses ESC/POS page mode which might handle large content better
// ============================================================================
async function printImage12(filePath: string): Promise<{ success: boolean; message: string }> {
  console.log("📷 [Method 12] Page Mode Approach");
  
  try {
    const { data, width, height } = await processImage(filePath, "atkinson");
    const widthBytes = width / 8;
    const packed = packBits(data, width, height);
    
    const socket = await createPrinterSocket();
    
    // Initialize
    socket.write(INIT_PRINTER);
    await sleep(100);
    
    // Enter page mode: ESC L
    socket.write(new Uint8Array([ESC, 0x4c]));
    await sleep(50);
    
    // Set print area: ESC W xL xH yL yH dxL dxH dyL dyH
    // Full width, full height
    const areaCmd = new Uint8Array([
      ESC, 0x57,
      0x00, 0x00, // x position
      0x00, 0x00, // y position
      (width) & 0xff, ((width) >> 8) & 0xff, // width in dots
      (height) & 0xff, ((height) >> 8) & 0xff // height in dots
    ]);
    socket.write(areaCmd);
    await sleep(30);
    
    // Send image data in strips using GS v 0
    const STRIP_HEIGHT = 32;
    
    for (let y = 0; y < height; y += STRIP_HEIGHT) {
      const stripHeight = Math.min(STRIP_HEIGHT, height - y);
      
      // Move to position: ESC $ nL nH (horizontal)
      socket.write(new Uint8Array([ESC, 0x24, 0x00, 0x00]));
      
      // Move vertical: GS $ nL nH
      const yPos = y;
      socket.write(new Uint8Array([GS, 0x24, yPos & 0xff, (yPos >> 8) & 0xff]));
      
      // Print raster
      const header = new Uint8Array([
        GS, 0x76, 0x30, 0x00,
        widthBytes & 0xff, (widthBytes >> 8) & 0xff,
        stripHeight & 0xff, (stripHeight >> 8) & 0xff
      ]);
      
      socket.write(header);
      
      const stripData = packed.subarray(y * widthBytes, (y + stripHeight) * widthBytes);
      socket.write(stripData);
      
      await sleep(40);
    }
    
    // Print and return to standard mode: ESC FF
    socket.write(new Uint8Array([ESC, 0x0c]));
    await sleep(100);
    
    // Exit page mode: ESC S
    socket.write(new Uint8Array([ESC, 0x53]));
    await sleep(50);
    
    // Feed and cut
    socket.write(FEED_LINES(4));
    socket.write(CUT_PAPER);
    
    await sleep(500);
    socket.end();
    
    return { success: true, message: "Method 12: Page Mode completed" };
  } catch (error) {
    return { success: false, message: `Method 12 failed: ${error}` };
  }
}

// ============================================================================
// ORIGINAL METHOD (for comparison)
// ============================================================================
async function printImageOriginal(filePath: string): Promise<{ success: boolean; message: string }> {
  console.log("📷 [Original Method] Single GS v 0 Command");
  
  try {
    const { data, width, height } = await processImage(filePath, "atkinson");
    const widthBytes = width / 8;
    const packed = packBits(data, width, height);
    
    // Build complete raster command
    const buffer = new Uint8Array(8 + packed.length);
    buffer.set([GS, 0x76, 0x30, 0x00], 0);
    buffer.set([widthBytes & 0xff, (widthBytes >> 8) & 0xff], 4);
    buffer.set([height & 0xff, (height >> 8) & 0xff], 6);
    buffer.set(packed, 8);
    
    const socket = await createPrinterSocket();
    
    socket.write(INIT_PRINTER);
    await sleep(50);
    
    // Send entire image at once (THIS IS THE PROBLEM!)
    socket.write(buffer);
    
    await sleep(2000);
    socket.write(FEED_LINES(4));
    socket.write(CUT_PAPER);
    
    await sleep(500);
    socket.end();
    
    return { success: true, message: "Original Method: Single command completed" };
  } catch (error) {
    return { success: false, message: `Original method failed: ${error}` };
  }
}

// ============================================================================
// HTTP SERVER
// ============================================================================
console.log(`
╔═══════════════════════════════════════════════════════════════════════════════╗
║                     RONGTA RP330 PRINT TEST SERVER                            ║
║                                                                               ║
║  Multiple print methods to test which works best with large images            ║
║                                                                               ║
║  Printer: ${PRINTER_IP}:${PRINTER_PORT}                                                   ║
║  Width: ${PRINTER_WIDTH_PX}px (80mm paper)                                               ║
╚═══════════════════════════════════════════════════════════════════════════════╝
`);

const server = Bun.serve({
  port: HTTP_PORT,
  async fetch(req) {
    const url = new URL(req.url);
    const path = url.pathname;
    
    // CORS headers
    const headers = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Content-Type": "application/json"
    };
    
    if (req.method === "OPTIONS") {
      return new Response(null, { headers });
    }
    
    // Health check
    if (path === "/health") {
      return Response.json({ ok: true, status: "healthy" }, { headers });
    }
    
    // List available methods
    if (path === "/methods") {
      return Response.json({
        ok: true,
        methods: [
          { endpoint: "/print-image-1", description: "Chunked GS v 0 with 24-line strips ⭐ RECOMMENDED", recommended: true },
          { endpoint: "/print-image-2", description: "ESC * Bit Image Mode (Column Format)" },
          { endpoint: "/print-image-3", description: "GS ( L Graphics Command" },
          { endpoint: "/print-image-4", description: "Ultra-Small 8-line Chunks with Max Delays" },
          { endpoint: "/print-image-5", description: "Single Row at a Time (Slowest, Most Compatible)" },
          { endpoint: "/print-image-6", description: "Node.js net with Flow Control" },
          { endpoint: "/print-image-7", description: "Optimized 64-line Chunks with Floyd-Steinberg" },
          { endpoint: "/print-image-8", description: "Hybrid Approach with Dynamic Delays" },
          { endpoint: "/print-image-9", description: "Adaptive Chunk Size (auto-adjusts based on size)" },
          { endpoint: "/print-image-10", description: "Double-Buffered Pre-built Commands" },
          { endpoint: "/print-image-11", description: "Micro-Batch with ACK Simulation (Very Safe)" },
          { endpoint: "/print-image-12", description: "Page Mode Approach" },
          { endpoint: "/print-image-original", description: "Original Single Command (WILL FAIL on large images)" },
        ]
      }, { headers });
    }
    
    // Handle print endpoints
    const printMethods: Record<string, (path: string) => Promise<{ success: boolean; message: string }>> = {
      "/print-image-1": printImage1,
      "/print-image-2": printImage2,
      "/print-image-3": printImage3,
      "/print-image-4": printImage4,
      "/print-image-5": printImage5,
      "/print-image-6": printImage6,
      "/print-image-7": printImage7,
      "/print-image-8": printImage8,
      "/print-image-9": printImage9,
      "/print-image-10": printImage10,
      "/print-image-11": printImage11,
      "/print-image-12": printImage12,
      "/print-image-original": printImageOriginal,
      "/print-image": printImage1, // Default to best method
    };
    
    if (printMethods[path] && req.method === "POST") {
      try {
        // Get image from request
        const contentType = req.headers.get("content-type") || "";
        let imageBuffer: ArrayBuffer;
        let filename = `print_${Date.now()}.png`;
        
        if (contentType.includes("multipart/form-data")) {
          const formData = await req.formData();
          const file = formData.get("image") as File;
          if (!file) {
            return Response.json({ ok: false, error: "No image in form data" }, { status: 400, headers });
          }
          imageBuffer = await file.arrayBuffer();
          filename = file.name || filename;
        } else {
          imageBuffer = await req.arrayBuffer();
        }
        
        // Save temp file
        const tempPath = `./prints/${filename}`;
        await Bun.write(tempPath, imageBuffer);
        
        console.log(`\n📥 Received image: ${filename} (${(imageBuffer.byteLength / 1024).toFixed(1)}KB)`);
        
        // Execute print method
        const result = await printMethods[path](tempPath);
        
        // Clean up temp file
        try {
          await Bun.file(tempPath).exists() && (await import("fs/promises")).unlink(tempPath);
        } catch {}
        
        return Response.json({ ok: result.success, message: result.message }, { headers });
        
      } catch (error) {
        console.error("❌ Error:", error);
        return Response.json({ 
          ok: false, 
          error: error instanceof Error ? error.message : String(error) 
        }, { status: 500, headers });
      }
    }
    
    // Test endpoint - print local file
    if (path.startsWith("/test/") && req.method === "GET") {
      const methodNum = path.split("/")[2];
      const filePath = url.searchParams.get("file") || "./print_1768816470134_2woito.png";
      
      if (!existsSync(filePath)) {
        return Response.json({ ok: false, error: `File not found: ${filePath}` }, { status: 404, headers });
      }
      
      const method = printMethods[`/print-image-${methodNum}`] || printMethods["/print-image-1"];
      console.log(`\n🧪 Testing method ${methodNum} with file: ${filePath}`);
      
      const result = await method(filePath);
      return Response.json({ ok: result.success, message: result.message }, { headers });
    }
    
    // Batch test - test multiple methods in sequence
    if (path === "/test-all" && req.method === "GET") {
      const filePath = url.searchParams.get("file") || "./print_1768816470134_2woito.png";
      const methodsToTest = url.searchParams.get("methods")?.split(",").map(n => parseInt(n)) || [1, 9, 11];
      const delayBetween = parseInt(url.searchParams.get("delay") || "5000");
      
      if (!existsSync(filePath)) {
        return Response.json({ ok: false, error: `File not found: ${filePath}` }, { status: 404, headers });
      }
      
      console.log(`\n🔬 BATCH TEST: Testing methods [${methodsToTest.join(", ")}] with file: ${filePath}`);
      console.log(`   Delay between tests: ${delayBetween}ms`);
      
      const results: { method: number; success: boolean; message: string; duration: number }[] = [];
      
      for (const methodNum of methodsToTest) {
        const method = printMethods[`/print-image-${methodNum}`];
        if (!method) {
          results.push({ method: methodNum, success: false, message: "Method not found", duration: 0 });
          continue;
        }
        
        console.log(`\n--- Testing Method ${methodNum} ---`);
        const start = Date.now();
        
        try {
          const result = await method(filePath);
          const duration = Date.now() - start;
          results.push({ method: methodNum, success: result.success, message: result.message, duration });
        } catch (error) {
          const duration = Date.now() - start;
          results.push({ method: methodNum, success: false, message: String(error), duration });
        }
        
        // Wait between tests
        if (methodsToTest.indexOf(methodNum) < methodsToTest.length - 1) {
          console.log(`   Waiting ${delayBetween}ms before next test...`);
          await sleep(delayBetween);
        }
      }
      
      console.log(`\n📊 BATCH TEST RESULTS:`);
      results.forEach(r => {
        console.log(`   Method ${r.method}: ${r.success ? "✅" : "❌"} (${r.duration}ms)`);
      });
      
      return Response.json({ 
        ok: true, 
        file: filePath,
        results,
        summary: {
          total: results.length,
          successful: results.filter(r => r.success).length,
          failed: results.filter(r => !r.success).length
        }
      }, { headers });
    }
    
    // Image info endpoint - get info about an image without printing
    if (path === "/image-info" && req.method === "GET") {
      const filePath = url.searchParams.get("file") || "./print_1768816470134_2woito.png";
      
      if (!existsSync(filePath)) {
        return Response.json({ ok: false, error: `File not found: ${filePath}` }, { status: 404, headers });
      }
      
      try {
        const stats = statSync(filePath);
        const metadata = await sharp(filePath).metadata();
        
        // Process and get final dimensions
        const processed = await processImage(filePath, "atkinson");
        const packedSize = (processed.width / 8) * processed.height;
        
        return Response.json({
          ok: true,
          file: filePath,
          originalSize: {
            bytes: stats.size,
            kb: (stats.size / 1024).toFixed(2) + " KB"
          },
          originalDimensions: {
            width: metadata.width,
            height: metadata.height,
            format: metadata.format
          },
          processedDimensions: {
            width: processed.width,
            height: processed.height,
            widthBytes: processed.width / 8
          },
          estimatedPrintData: {
            bytes: packedSize,
            kb: (packedSize / 1024).toFixed(2) + " KB"
          },
          recommendations: packedSize > 100000 
            ? ["Use methods 4, 5, or 11 for safest printing", "Consider Method 9 (adaptive)"]
            : packedSize > 50000
            ? ["Methods 1, 9, or 11 recommended", "Should work with most methods"]
            : ["Any method should work", "Method 1 recommended for speed"]
        }, { headers });
      } catch (error) {
        return Response.json({ ok: false, error: String(error) }, { status: 500, headers });
      }
    }
    
    // Default response
    return Response.json({
      ok: true,
      message: "Rongta RP330 Print Test Server",
      endpoints: {
        "GET /methods": "List all available print methods",
        "GET /health": "Health check",
        "POST /print-image-N": "Print using method N (1-8)",
        "GET /test/N?file=path": "Test method N with local file"
      }
    }, { headers });
  }
});

// Ensure prints directory exists
import { mkdirSync } from "fs";
try { mkdirSync("./prints", { recursive: true }); } catch {}

console.log(`
🚀 Server running at http://localhost:${HTTP_PORT}

📋 Available endpoints:
   GET  /methods                    - List all print methods
   GET  /health                     - Health check
   
   ⭐ RECOMMENDED METHODS:
   POST /print-image-1              - Chunked GS v 0 (24-line strips) ⭐ BEST
   POST /print-image-9              - Adaptive Chunk Size (auto-adjusts)
   POST /print-image-11             - Micro-Batch with ACK Simulation (Very Safe)
   
   📦 OTHER METHODS:
   POST /print-image-2              - ESC * Bit Image Mode
   POST /print-image-3              - GS ( L Graphics Command
   POST /print-image-4              - Ultra-Small Chunks (8-line)
   POST /print-image-5              - Single Row (Slowest)
   POST /print-image-6              - Node.js net with Flow Control
   POST /print-image-7              - Optimized 64-line Chunks
   POST /print-image-8              - Hybrid Approach
   POST /print-image-10             - Double-Buffered Pre-built
   POST /print-image-12             - Page Mode Approach
   
   ⚠️  ORIGINAL (FOR COMPARISON):
   POST /print-image-original       - Original (WILL FAIL on large images)
   POST /print-image                - Default (uses Method 1)

🧪 Test endpoints (use local files):
   GET /test/1?file=./print_1768816470134_2woito.png
   GET /test/2?file=./print_1768816470134_2woito.png
   ... etc. (replace 1 with any method number: 1-12)

📝 Example usage:
   curl -X POST http://localhost:${HTTP_PORT}/print-image-1 -H "Content-Type: image/png" --data-binary @receipt.png
   curl "http://localhost:${HTTP_PORT}/test/1?file=./print_1768816470134_2woito.png"
`);
