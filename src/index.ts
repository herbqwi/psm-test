import { serve, connect, type Socket } from "bun";
import sharp from "sharp";

// ═══════════════════════════════════════════════════════════════════════════════
// CONFIGURATION
// ═══════════════════════════════════════════════════════════════════════════════
const PRINTER_IP = "192.168.1.30";
const PRINTER_PORT = 9100;
const PRINTER_WIDTH_PX = 576; // 576 for 80mm, 384 for 58mm
const HTTP_PORT = 3006;

// Chunking configuration - CRITICAL for large images
const DEFAULT_CHUNK_HEIGHT = 64;    // Lines per chunk (lower = safer, 32-128 range)
const DEFAULT_CHUNK_DELAY_MS = 50;  // Delay between chunks (50-200ms recommended)
const MAX_CHUNK_BYTES = 8192;       // Max bytes per chunk (8KB safe for most printers)

// ═══════════════════════════════════════════════════════════════════════════════
// ESC/POS COMMANDS
// ═══════════════════════════════════════════════════════════════════════════════
const ESC = 0x1b;
const GS = 0x1d;
const COMMANDS = {
  INIT: new Uint8Array([ESC, 0x40]),                           // Initialize printer
  FEED_LINES: (n: number) => new Uint8Array([ESC, 0x64, n]),   // Feed n lines
  CUT: new Uint8Array([GS, 0x56, 0x41, 0x00]),                  // Partial cut
  FULL_CUT: new Uint8Array([GS, 0x56, 0x00]),                   // Full cut
  BEEP: (n: number, t: number) => new Uint8Array([ESC, 0x42, n, t]),
  
  // Page mode commands
  PAGE_MODE_START: new Uint8Array([ESC, 0x4c]),                // Enter page mode
  PAGE_MODE_PRINT: new Uint8Array([ESC, 0x0c]),                // Print page in page mode
  STANDARD_MODE: new Uint8Array([ESC, 0x53]),                  // Return to standard mode
  
  // Set print area in page mode: ESC W xL xH yL yH dxL dxH dyL dyH
  SET_PRINT_AREA: (x: number, y: number, dx: number, dy: number) => new Uint8Array([
    ESC, 0x57,
    x & 0xff, (x >> 8) & 0xff,
    y & 0xff, (y >> 8) & 0xff,
    dx & 0xff, (dx >> 8) & 0xff,
    dy & 0xff, (dy >> 8) & 0xff
  ]),
  
  // Set absolute print position: ESC $ nL nH
  SET_POSITION: (n: number) => new Uint8Array([ESC, 0x24, n & 0xff, (n >> 8) & 0xff]),
};

// ═══════════════════════════════════════════════════════════════════════════════
// UTILITY FUNCTIONS
// ═══════════════════════════════════════════════════════════════════════════════
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function log(endpoint: string, message: string, data?: any) {
  const timestamp = new Date().toISOString();
  console.log(`[${timestamp}] [${endpoint}] ${message}`, data ?? '');
}

// ═══════════════════════════════════════════════════════════════════════════════
// IMAGE PROCESSING
// ═══════════════════════════════════════════════════════════════════════════════

interface ProcessedImage {
  data: Uint8Array;      // Raw grayscale pixels (0-255)
  width: number;
  height: number;
  widthBytes: number;    // ceil(width / 8)
}

/**
 * Process image for thermal printing
 * - Resize to printer width
 * - Convert to grayscale
 * - Apply preprocessing (sharpen, gamma, normalize)
 */
async function processImage(input: Buffer | string, width: number = PRINTER_WIDTH_PX): Promise<ProcessedImage> {
  const pipeline = sharp(input)
    .resize(width, null, { 
      fit: 'contain',
      withoutEnlargement: false 
    })
    .sharpen({ sigma: 1.5 })
    .gamma(2.0)
    .grayscale()
    .normalize();

  const { data, info } = await pipeline.raw().toBuffer({ resolveWithObject: true });
  
  return {
    data: new Uint8Array(data),
    width: info.width,
    height: info.height,
    widthBytes: Math.ceil(info.width / 8)
  };
}

/**
 * Atkinson dithering - great for thermal printers
 * Modifies the data buffer in place
 */
function applyAtkinsonDithering(data: Uint8Array, width: number, height: number): void {
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      const oldPixel = data[idx];
      const newPixel = oldPixel < 128 ? 0 : 255;
      data[idx] = newPixel;

      const err = Math.floor((oldPixel - newPixel) / 8);
      if (err === 0) continue;

      // Atkinson diffusion pattern
      if (x + 1 < width) data[idx + 1] = Math.max(0, Math.min(255, data[idx + 1] + err));
      if (x + 2 < width) data[idx + 2] = Math.max(0, Math.min(255, data[idx + 2] + err));
      if (y + 1 < height) {
        if (x - 1 >= 0) data[idx + width - 1] = Math.max(0, Math.min(255, data[idx + width - 1] + err));
        data[idx + width] = Math.max(0, Math.min(255, data[idx + width] + err));
        if (x + 1 < width) data[idx + width + 1] = Math.max(0, Math.min(255, data[idx + width + 1] + err));
      }
      if (y + 2 < height) data[idx + 2 * width] = Math.max(0, Math.min(255, data[idx + 2 * width] + err));
    }
  }
}

/**
 * Floyd-Steinberg dithering - alternative to Atkinson
 */
function applyFloydSteinbergDithering(data: Uint8Array, width: number, height: number): void {
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      const oldPixel = data[idx];
      const newPixel = oldPixel < 128 ? 0 : 255;
      data[idx] = newPixel;
      
      const err = oldPixel - newPixel;
      
      // Floyd-Steinberg diffusion: 7/16, 3/16, 5/16, 1/16
      if (x + 1 < width) 
        data[idx + 1] = Math.max(0, Math.min(255, data[idx + 1] + (err * 7) / 16));
      if (y + 1 < height) {
        if (x > 0) 
          data[idx + width - 1] = Math.max(0, Math.min(255, data[idx + width - 1] + (err * 3) / 16));
        data[idx + width] = Math.max(0, Math.min(255, data[idx + width] + (err * 5) / 16));
        if (x + 1 < width) 
          data[idx + width + 1] = Math.max(0, Math.min(255, data[idx + width + 1] + (err * 1) / 16));
      }
    }
  }
}

/**
 * Simple threshold (no dithering) - fastest but lowest quality
 */
function applyThreshold(data: Uint8Array, threshold: number = 128): void {
  for (let i = 0; i < data.length; i++) {
    data[i] = data[i] < threshold ? 0 : 255;
  }
}

/**
 * Pack grayscale pixels (0 or 255) into 1-bit packed bytes
 * Black (0) = bit 1 (burn), White (255) = bit 0 (no burn)
 */
function packBits(data: Uint8Array, width: number, height: number, startY: number = 0, endY?: number): Uint8Array {
  endY = endY ?? height;
  const chunkHeight = endY - startY;
  const widthBytes = Math.ceil(width / 8);
  const packed = new Uint8Array(widthBytes * chunkHeight);
  
  let offset = 0;
  for (let y = startY; y < endY; y++) {
    for (let xByte = 0; xByte < widthBytes; xByte++) {
      let byte = 0;
      for (let bit = 0; bit < 8; bit++) {
        const x = xByte * 8 + bit;
        if (x < width) {
          const idx = y * width + x;
          // Black pixel (0) = set bit (1), White pixel (255) = clear bit (0)
          if (data[idx] === 0) {
            byte |= (1 << (7 - bit));
          }
        }
      }
      packed[offset++] = byte;
    }
  }
  
  return packed;
}

// ═══════════════════════════════════════════════════════════════════════════════
// PRINTER CONNECTION
// ═══════════════════════════════════════════════════════════════════════════════

interface PrinterConnection {
  socket: Socket<undefined>;
  write: (data: Uint8Array | Buffer) => void;
  close: () => void;
}

async function connectPrinter(): Promise<PrinterConnection> {
  return new Promise((resolve, reject) => {
    let resolved = false;
    
    connect({
      hostname: PRINTER_IP,
      port: PRINTER_PORT,
      socket: {
        open(socket) {
          if (!resolved) {
            resolved = true;
            resolve({
              socket,
              write: (data: Uint8Array | Buffer) => socket.write(data),
              close: () => socket.end()
            });
          }
        },
        data() {},
        error(socket, error) {
          if (!resolved) {
            resolved = true;
            reject(error);
          }
        },
        close() {}
      }
    }).catch(reject);
    
    // Timeout after 5 seconds
    setTimeout(() => {
      if (!resolved) {
        resolved = true;
        reject(new Error("Connection timeout"));
      }
    }, 5000);
  });
}

// ═══════════════════════════════════════════════════════════════════════════════
// PRINT METHOD 1: Chunked GS v 0 with Delays
// ═══════════════════════════════════════════════════════════════════════════════
/**
 * HYPOTHESIS 1: The printer buffer overflows when receiving large data at once.
 * SOLUTION: Split the image into vertical chunks and send with delays between.
 * 
 * This method sends multiple GS v 0 commands, each containing only a portion
 * of the image (e.g., 64 lines). Delays between chunks allow the printer
 * to process and print before receiving more data.
 */
async function printMethod1_ChunkedGSv0(
  imageBuffer: Buffer,
  chunkHeight: number = DEFAULT_CHUNK_HEIGHT,
  delayMs: number = DEFAULT_CHUNK_DELAY_MS
): Promise<{ success: boolean; chunksProcessed: number; totalHeight: number }> {
  const endpoint = "print-image-1";
  log(endpoint, `Starting chunked print (chunkHeight=${chunkHeight}, delay=${delayMs}ms)`);
  
  // Process image
  const img = await processImage(imageBuffer);
  applyAtkinsonDithering(img.data, img.width, img.height);
  
  log(endpoint, `Image processed: ${img.width}x${img.height}, ${img.widthBytes} bytes/row`);
  
  const conn = await connectPrinter();
  let chunksProcessed = 0;
  
  try {
    // Initialize printer
    conn.write(COMMANDS.INIT);
    await sleep(100);
    
    // Send chunks
    for (let y = 0; y < img.height; y += chunkHeight) {
      const currentChunkHeight = Math.min(chunkHeight, img.height - y);
      const packedData = packBits(img.data, img.width, img.height, y, y + currentChunkHeight);
      
      // Build GS v 0 command for this chunk
      const header = new Uint8Array([
        GS, 0x76, 0x30, 0x00,  // GS v 0 m (m=0 normal mode)
        img.widthBytes & 0xff,
        (img.widthBytes >> 8) & 0xff,
        currentChunkHeight & 0xff,
        (currentChunkHeight >> 8) & 0xff
      ]);
      
      // Combine header + data
      const chunk = new Uint8Array(header.length + packedData.length);
      chunk.set(header, 0);
      chunk.set(packedData, header.length);
      
      conn.write(chunk);
      chunksProcessed++;
      
      // Delay between chunks (critical for large images)
      if (y + chunkHeight < img.height) {
        await sleep(delayMs);
      }
      
      log(endpoint, `Chunk ${chunksProcessed}: rows ${y}-${y + currentChunkHeight - 1} (${packedData.length} bytes)`);
    }
    
    // Finalize
    await sleep(200);
    conn.write(COMMANDS.FEED_LINES(4));
    conn.write(COMMANDS.CUT);
    await sleep(500);
    
    log(endpoint, `✅ Print complete: ${chunksProcessed} chunks`);
    return { success: true, chunksProcessed, totalHeight: img.height };
    
  } finally {
    conn.close();
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// PRINT METHOD 2: Line-by-Line ESC * (Bit Image Column Mode)
// ═══════════════════════════════════════════════════════════════════════════════
/**
 * HYPOTHESIS 2: GS v 0 raster mode has buffer issues with large images.
 * SOLUTION: Use ESC * column-based bit image mode which processes line-by-line.
 * 
 * ESC * m nL nH d1...dk sends a single line of dots.
 * Mode m=0: 8-dot single density (90 dpi)
 * Mode m=1: 8-dot double density (180 dpi) 
 * Mode m=32: 24-dot single density
 * Mode m=33: 24-dot double density (best quality)
 */
async function printMethod2_LineByLine_ESC_Star(
  imageBuffer: Buffer,
  mode: number = 33,  // 24-dot double density (best)
  delayMs: number = 10
): Promise<{ success: boolean; linesProcessed: number }> {
  const endpoint = "print-image-2";
  log(endpoint, `Starting line-by-line ESC * print (mode=${mode})`);
  
  const dotsPerColumn = (mode === 0 || mode === 1) ? 8 : 24;
  
  const img = await processImage(imageBuffer);
  applyAtkinsonDithering(img.data, img.width, img.height);
  
  log(endpoint, `Image: ${img.width}x${img.height}, using ${dotsPerColumn}-dot mode`);
  
  const conn = await connectPrinter();
  let linesProcessed = 0;
  
  try {
    conn.write(COMMANDS.INIT);
    await sleep(100);
    
    // Set line spacing to match dot height
    conn.write(new Uint8Array([ESC, 0x33, dotsPerColumn])); // ESC 3 n - set line spacing to n/180 inch
    
    // Process image in strips of dotsPerColumn rows
    for (let y = 0; y < img.height; y += dotsPerColumn) {
      const stripHeight = Math.min(dotsPerColumn, img.height - y);
      
      // Build column data for this strip
      // Each column is dotsPerColumn/8 bytes (1 byte for 8-dot, 3 bytes for 24-dot)
      const bytesPerColumn = dotsPerColumn / 8;
      const columnData = new Uint8Array(img.width * bytesPerColumn);
      
      for (let x = 0; x < img.width; x++) {
        for (let byteIndex = 0; byteIndex < bytesPerColumn; byteIndex++) {
          let byte = 0;
          for (let bit = 0; bit < 8; bit++) {
            const rowOffset = byteIndex * 8 + bit;
            const row = y + rowOffset;
            if (row < img.height && row < y + stripHeight) {
              const pixelIdx = row * img.width + x;
              if (img.data[pixelIdx] === 0) { // Black pixel
                byte |= (1 << (7 - bit));
              }
            }
          }
          columnData[x * bytesPerColumn + byteIndex] = byte;
        }
      }
      
      // ESC * m nL nH d1...dk
      const nL = img.width & 0xff;
      const nH = (img.width >> 8) & 0xff;
      
      const command = new Uint8Array(4 + columnData.length);
      command[0] = ESC;
      command[1] = 0x2a;  // *
      command[2] = mode;
      command[3] = nL;
      // Note: Some printers need nH, some don't depending on mode
      // For modes 32/33, we typically use the standard format
      
      // Actually, proper ESC * format is: ESC * m nL nH data
      const fullCommand = new Uint8Array(5 + columnData.length);
      fullCommand[0] = ESC;
      fullCommand[1] = 0x2a;
      fullCommand[2] = mode;
      fullCommand[3] = nL;
      fullCommand[4] = nH;
      fullCommand.set(columnData, 5);
      
      conn.write(fullCommand);
      conn.write(new Uint8Array([0x0a])); // Line feed after each strip
      
      linesProcessed++;
      
      if (delayMs > 0 && y + dotsPerColumn < img.height) {
        await sleep(delayMs);
      }
    }
    
    // Reset line spacing and finalize
    conn.write(new Uint8Array([ESC, 0x32])); // ESC 2 - reset line spacing
    await sleep(200);
    conn.write(COMMANDS.FEED_LINES(4));
    conn.write(COMMANDS.CUT);
    await sleep(500);
    
    log(endpoint, `✅ Print complete: ${linesProcessed} line strips`);
    return { success: true, linesProcessed };
    
  } finally {
    conn.close();
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// PRINT METHOD 3: Page Mode Printing
// ═══════════════════════════════════════════════════════════════════════════════
/**
 * HYPOTHESIS 3: Standard mode has limited buffer; page mode has 1MB buffer.
 * SOLUTION: Use ESC L to enter page mode, define print area, send image, 
 * then print with FF.
 * 
 * The RP330 reportedly has a 1MB page mode buffer which should handle
 * large images better.
 */
async function printMethod3_PageMode(
  imageBuffer: Buffer,
  chunkHeight: number = 256
): Promise<{ success: boolean; totalHeight: number }> {
  const endpoint = "print-image-3";
  log(endpoint, `Starting page mode print (chunkHeight=${chunkHeight})`);
  
  const img = await processImage(imageBuffer);
  applyAtkinsonDithering(img.data, img.width, img.height);
  
  log(endpoint, `Image: ${img.width}x${img.height}`);
  
  const conn = await connectPrinter();
  
  try {
    conn.write(COMMANDS.INIT);
    await sleep(100);
    
    // Process in vertical chunks (page mode still benefits from chunking)
    for (let y = 0; y < img.height; y += chunkHeight) {
      const currentChunkHeight = Math.min(chunkHeight, img.height - y);
      
      // Enter page mode
      conn.write(COMMANDS.PAGE_MODE_START);
      await sleep(50);
      
      // Set print area (x=0, y=0, width=printer width, height=chunk height)
      // Note: dimensions are in dots (1/203 inch)
      conn.write(COMMANDS.SET_PRINT_AREA(0, 0, img.width, currentChunkHeight));
      await sleep(20);
      
      // Set position to start
      conn.write(COMMANDS.SET_POSITION(0));
      
      // Send raster data for this chunk using GS v 0
      const packedData = packBits(img.data, img.width, img.height, y, y + currentChunkHeight);
      
      const header = new Uint8Array([
        GS, 0x76, 0x30, 0x00,
        img.widthBytes & 0xff,
        (img.widthBytes >> 8) & 0xff,
        currentChunkHeight & 0xff,
        (currentChunkHeight >> 8) & 0xff
      ]);
      
      conn.write(header);
      conn.write(packedData);
      
      // Print the page (execute page mode buffer)
      await sleep(50);
      conn.write(COMMANDS.PAGE_MODE_PRINT);  // FF in page mode
      
      // Return to standard mode for next chunk
      await sleep(100);
      
      log(endpoint, `Page chunk: rows ${y}-${y + currentChunkHeight - 1}`);
    }
    
    // Return to standard mode and finalize
    conn.write(COMMANDS.STANDARD_MODE);
    await sleep(200);
    conn.write(COMMANDS.FEED_LINES(4));
    conn.write(COMMANDS.CUT);
    await sleep(500);
    
    log(endpoint, `✅ Print complete`);
    return { success: true, totalHeight: img.height };
    
  } finally {
    conn.close();
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// PRINT METHOD 4: GS ( L Graphics Command (Modern ESC/POS)
// ═══════════════════════════════════════════════════════════════════════════════
/**
 * HYPOTHESIS 4: GS ( L graphics command is more modern and handles large 
 * images better with built-in buffering support.
 * SOLUTION: Use GS ( L fn=112 to store graphics in print buffer, then print.
 * 
 * Format: GS ( L pL pH m fn a bx by c xL xH yL yH d1...dk
 * This allows storing and printing graphics with better buffer management.
 */
async function printMethod4_GS_Graphics(
  imageBuffer: Buffer,
  chunkHeight: number = 128
): Promise<{ success: boolean; chunksProcessed: number }> {
  const endpoint = "print-image-4";
  log(endpoint, `Starting GS ( L graphics print (chunkHeight=${chunkHeight})`);
  
  const img = await processImage(imageBuffer);
  applyAtkinsonDithering(img.data, img.width, img.height);
  
  log(endpoint, `Image: ${img.width}x${img.height}`);
  
  const conn = await connectPrinter();
  let chunksProcessed = 0;
  
  try {
    conn.write(COMMANDS.INIT);
    await sleep(100);
    
    for (let y = 0; y < img.height; y += chunkHeight) {
      const currentChunkHeight = Math.min(chunkHeight, img.height - y);
      const packedData = packBits(img.data, img.width, img.height, y, y + currentChunkHeight);
      
      // GS ( L pL pH m fn a bx by c xL xH yL yH [data]
      // m = 48 (store in print buffer and print)
      // fn = 112 (print raster bit image)
      // a = 48 (normal mode)
      // bx = 1, by = 1 (scale)
      // c = 49 (monochrome)
      
      const dataLen = 10 + packedData.length; // 10 bytes of parameters + image data
      const pL = dataLen & 0xff;
      const pH = (dataLen >> 8) & 0xff;
      
      const header = new Uint8Array([
        GS, 0x28, 0x4c,  // GS ( L
        pL, pH,          // Parameter length
        0x30,            // m = 48 (store and print)
        0x70,            // fn = 112 (print raster bit image)
        0x30,            // a = 48 (normal mode)
        0x01, 0x01,      // bx, by (horizontal/vertical scale)
        0x31,            // c = 49 (monochrome)
        img.widthBytes & 0xff,         // xL
        (img.widthBytes >> 8) & 0xff,  // xH
        currentChunkHeight & 0xff,     // yL
        (currentChunkHeight >> 8) & 0xff  // yH
      ]);
      
      const chunk = new Uint8Array(header.length + packedData.length);
      chunk.set(header, 0);
      chunk.set(packedData, header.length);
      
      conn.write(chunk);
      chunksProcessed++;
      
      await sleep(DEFAULT_CHUNK_DELAY_MS);
      
      log(endpoint, `GS(L chunk ${chunksProcessed}: rows ${y}-${y + currentChunkHeight - 1}`);
    }
    
    await sleep(200);
    conn.write(COMMANDS.FEED_LINES(4));
    conn.write(COMMANDS.CUT);
    await sleep(500);
    
    log(endpoint, `✅ Print complete: ${chunksProcessed} chunks`);
    return { success: true, chunksProcessed };
    
  } finally {
    conn.close();
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// PRINT METHOD 5: Ultra-Safe Streaming with Status Simulation
// ═══════════════════════════════════════════════════════════════════════════════
/**
 * HYPOTHESIS 5: Even with chunking, data may arrive too fast.
 * SOLUTION: Implement very small chunks with adaptive delays and 
 * flow control simulation.
 * 
 * This method uses tiny chunks (8-16 lines) with longer delays,
 * simulating what flow control would do.
 */
async function printMethod5_UltraSafeStreaming(
  imageBuffer: Buffer,
  bytesPerSecond: number = 4096  // Throttle to ~4KB/s (very conservative)
): Promise<{ success: boolean; totalBytes: number; elapsedMs: number }> {
  const endpoint = "print-image-5";
  log(endpoint, `Starting ultra-safe streaming (${bytesPerSecond} bytes/sec)`);
  
  const img = await processImage(imageBuffer);
  applyAtkinsonDithering(img.data, img.width, img.height);
  
  log(endpoint, `Image: ${img.width}x${img.height}`);
  
  const conn = await connectPrinter();
  let totalBytes = 0;
  const startTime = Date.now();
  
  try {
    conn.write(COMMANDS.INIT);
    await sleep(200);
    
    // Calculate optimal chunk size based on bytes per second
    // We want chunks small enough that they print in ~50ms
    const bytesPerChunk = Math.floor(bytesPerSecond * 0.05); // 50ms worth of data
    const rowsPerChunk = Math.max(1, Math.floor(bytesPerChunk / img.widthBytes));
    const chunkHeight = Math.min(16, rowsPerChunk); // Cap at 16 rows per chunk
    
    log(endpoint, `Chunk size: ${chunkHeight} rows, ~${chunkHeight * img.widthBytes} bytes`);
    
    for (let y = 0; y < img.height; y += chunkHeight) {
      const currentChunkHeight = Math.min(chunkHeight, img.height - y);
      const packedData = packBits(img.data, img.width, img.height, y, y + currentChunkHeight);
      
      const header = new Uint8Array([
        GS, 0x76, 0x30, 0x00,
        img.widthBytes & 0xff,
        (img.widthBytes >> 8) & 0xff,
        currentChunkHeight & 0xff,
        (currentChunkHeight >> 8) & 0xff
      ]);
      
      const chunk = new Uint8Array(header.length + packedData.length);
      chunk.set(header, 0);
      chunk.set(packedData, header.length);
      
      conn.write(chunk);
      totalBytes += chunk.length;
      
      // Calculate delay to achieve target bytes per second
      const expectedElapsed = (totalBytes / bytesPerSecond) * 1000;
      const actualElapsed = Date.now() - startTime;
      const delay = Math.max(10, expectedElapsed - actualElapsed);
      
      await sleep(delay);
    }
    
    const elapsedMs = Date.now() - startTime;
    
    await sleep(300);
    conn.write(COMMANDS.FEED_LINES(4));
    conn.write(COMMANDS.CUT);
    await sleep(500);
    
    log(endpoint, `✅ Print complete: ${totalBytes} bytes in ${elapsedMs}ms`);
    return { success: true, totalBytes, elapsedMs };
    
  } finally {
    conn.close();
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// PRINT METHOD 6: Micro-Chunking with ACK Simulation
// ═══════════════════════════════════════════════════════════════════════════════
/**
 * HYPOTHESIS 6: Very small chunks (1-4 rows) with fixed timing works best.
 * SOLUTION: Send just a few rows at a time with consistent delays,
 * treating each micro-chunk as a separate print operation.
 */
async function printMethod6_MicroChunking(
  imageBuffer: Buffer,
  rowsPerMicroChunk: number = 4,
  microDelayMs: number = 20
): Promise<{ success: boolean; microChunks: number }> {
  const endpoint = "print-image-6";
  log(endpoint, `Starting micro-chunking (${rowsPerMicroChunk} rows per chunk)`);
  
  const img = await processImage(imageBuffer);
  applyAtkinsonDithering(img.data, img.width, img.height);
  
  log(endpoint, `Image: ${img.width}x${img.height}`);
  
  const conn = await connectPrinter();
  let microChunks = 0;
  
  try {
    conn.write(COMMANDS.INIT);
    await sleep(100);
    
    for (let y = 0; y < img.height; y += rowsPerMicroChunk) {
      const currentHeight = Math.min(rowsPerMicroChunk, img.height - y);
      const packedData = packBits(img.data, img.width, img.height, y, y + currentHeight);
      
      const header = new Uint8Array([
        GS, 0x76, 0x30, 0x00,
        img.widthBytes & 0xff,
        (img.widthBytes >> 8) & 0xff,
        currentHeight & 0xff,
        (currentHeight >> 8) & 0xff
      ]);
      
      conn.write(header);
      conn.write(packedData);
      microChunks++;
      
      await sleep(microDelayMs);
    }
    
    await sleep(200);
    conn.write(COMMANDS.FEED_LINES(4));
    conn.write(COMMANDS.CUT);
    await sleep(500);
    
    log(endpoint, `✅ Print complete: ${microChunks} micro-chunks`);
    return { success: true, microChunks };
    
  } finally {
    conn.close();
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// PRINT METHOD 7: Different Dithering + Optimized Settings
// ═══════════════════════════════════════════════════════════════════════════════
/**
 * HYPOTHESIS 7: Image quality affects data density; better dithering = 
 * more balanced print load.
 * SOLUTION: Use Floyd-Steinberg with lower resolution and optimized
 * chunk settings.
 */
async function printMethod7_FloydSteinberg_Optimized(
  imageBuffer: Buffer,
  targetWidth: number = 512,  // Slightly reduced width
  chunkHeight: number = 48
): Promise<{ success: boolean; totalHeight: number }> {
  const endpoint = "print-image-7";
  log(endpoint, `Starting Floyd-Steinberg optimized print (width=${targetWidth})`);
  
  const img = await processImage(imageBuffer, targetWidth);
  applyFloydSteinbergDithering(img.data, img.width, img.height);
  
  log(endpoint, `Image: ${img.width}x${img.height}`);
  
  const conn = await connectPrinter();
  
  try {
    conn.write(COMMANDS.INIT);
    await sleep(100);
    
    // Center the image if narrower than full width
    if (img.width < PRINTER_WIDTH_PX) {
      const offset = Math.floor((PRINTER_WIDTH_PX - img.width) / 2);
      conn.write(COMMANDS.SET_POSITION(offset));
    }
    
    for (let y = 0; y < img.height; y += chunkHeight) {
      const currentChunkHeight = Math.min(chunkHeight, img.height - y);
      const packedData = packBits(img.data, img.width, img.height, y, y + currentChunkHeight);
      
      const header = new Uint8Array([
        GS, 0x76, 0x30, 0x00,
        img.widthBytes & 0xff,
        (img.widthBytes >> 8) & 0xff,
        currentChunkHeight & 0xff,
        (currentChunkHeight >> 8) & 0xff
      ]);
      
      conn.write(header);
      conn.write(packedData);
      
      await sleep(40);
    }
    
    await sleep(200);
    conn.write(COMMANDS.FEED_LINES(4));
    conn.write(COMMANDS.CUT);
    await sleep(500);
    
    log(endpoint, `✅ Print complete`);
    return { success: true, totalHeight: img.height };
    
  } finally {
    conn.close();
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// PRINT METHOD 8: Dual-Pass with Byte-Level Control
// ═══════════════════════════════════════════════════════════════════════════════
/**
 * HYPOTHESIS 8: Breaking data at arbitrary points causes issues.
 * SOLUTION: Send data in network-packet-sized chunks (1024 or 512 bytes)
 * with proper framing and timing.
 */
async function printMethod8_PacketSized(
  imageBuffer: Buffer,
  packetSize: number = 1024,
  packetDelayMs: number = 5
): Promise<{ success: boolean; packetsProcessed: number }> {
  const endpoint = "print-image-8";
  log(endpoint, `Starting packet-sized print (${packetSize} bytes/packet)`);
  
  const img = await processImage(imageBuffer);
  applyAtkinsonDithering(img.data, img.width, img.height);
  
  // Build the full raster command
  const packedData = packBits(img.data, img.width, img.height);
  
  const header = new Uint8Array([
    GS, 0x76, 0x30, 0x00,
    img.widthBytes & 0xff,
    (img.widthBytes >> 8) & 0xff,
    img.height & 0xff,
    (img.height >> 8) & 0xff
  ]);
  
  const fullData = new Uint8Array(header.length + packedData.length);
  fullData.set(header, 0);
  fullData.set(packedData, header.length);
  
  log(endpoint, `Total data: ${fullData.length} bytes, splitting into ${packetSize}-byte packets`);
  
  const conn = await connectPrinter();
  let packetsProcessed = 0;
  
  try {
    conn.write(COMMANDS.INIT);
    await sleep(100);
    
    // Send in packet-sized chunks
    for (let offset = 0; offset < fullData.length; offset += packetSize) {
      const end = Math.min(offset + packetSize, fullData.length);
      const packet = fullData.slice(offset, end);
      
      conn.write(packet);
      packetsProcessed++;
      
      // Small delay between packets
      await sleep(packetDelayMs);
      
      // Longer pause every 10 packets to let printer catch up
      if (packetsProcessed % 10 === 0) {
        await sleep(50);
      }
    }
    
    await sleep(300);
    conn.write(COMMANDS.FEED_LINES(4));
    conn.write(COMMANDS.CUT);
    await sleep(500);
    
    log(endpoint, `✅ Print complete: ${packetsProcessed} packets`);
    return { success: true, packetsProcessed };
    
  } finally {
    conn.close();
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// HTTP SERVER
// ═══════════════════════════════════════════════════════════════════════════════

async function extractImage(req: Request): Promise<Buffer> {
  const contentType = req.headers.get("content-type") || "";
  
  if (contentType.includes("multipart/form-data")) {
    const formData = await req.formData();
    const file = formData.get("image") as File | null;
    if (!file) throw new Error("No 'image' field in form data");
    return Buffer.from(await file.arrayBuffer());
  }
  
  return Buffer.from(await req.arrayBuffer());
}

function jsonResponse(data: any, status: number = 200): Response {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type"
    }
  });
}

const server = serve({
  port: HTTP_PORT,
  async fetch(req) {
    const url = new URL(req.url);
    const path = url.pathname;
    
    // CORS preflight
    if (req.method === "OPTIONS") {
      return jsonResponse({ ok: true });
    }
    
    // Health check
    if (path === "/health" || path === "/") {
      return jsonResponse({
        ok: true,
        status: "running",
        printer: { ip: PRINTER_IP, port: PRINTER_PORT, width: PRINTER_WIDTH_PX },
        endpoints: [
          "POST /print-image-1 - Chunked GS v 0 with delays (RECOMMENDED)",
          "POST /print-image-2 - Line-by-line ESC * column mode",
          "POST /print-image-3 - Page mode printing",
          "POST /print-image-4 - GS ( L graphics command",
          "POST /print-image-5 - Ultra-safe streaming with throttling",
          "POST /print-image-6 - Micro-chunking (1-4 rows per chunk)",
          "POST /print-image-7 - Floyd-Steinberg with reduced width",
          "POST /print-image-8 - Packet-sized data transmission"
        ]
      });
    }
    
    // Print endpoints
    if (req.method === "POST" && path.startsWith("/print-image-")) {
      try {
        const imageBuffer = await extractImage(req);
        const endpoint = path.slice(1); // Remove leading /
        
        // Parse query parameters
        const chunkHeight = parseInt(url.searchParams.get("chunkHeight") || String(DEFAULT_CHUNK_HEIGHT));
        const delay = parseInt(url.searchParams.get("delay") || String(DEFAULT_CHUNK_DELAY_MS));
        const width = parseInt(url.searchParams.get("width") || String(PRINTER_WIDTH_PX));
        
        log(endpoint, `Received image: ${imageBuffer.length} bytes`);
        
        let result: any;
        
        switch (path) {
          case "/print-image-1":
            // Chunked GS v 0 - Most likely to work for large images
            result = await printMethod1_ChunkedGSv0(imageBuffer, chunkHeight, delay);
            break;
            
          case "/print-image-2":
            // Line-by-line ESC *
            result = await printMethod2_LineByLine_ESC_Star(imageBuffer, 33, delay);
            break;
            
          case "/print-image-3":
            // Page mode
            result = await printMethod3_PageMode(imageBuffer, chunkHeight);
            break;
            
          case "/print-image-4":
            // GS ( L graphics
            result = await printMethod4_GS_Graphics(imageBuffer, chunkHeight);
            break;
            
          case "/print-image-5":
            // Ultra-safe streaming
            const bytesPerSec = parseInt(url.searchParams.get("bps") || "4096");
            result = await printMethod5_UltraSafeStreaming(imageBuffer, bytesPerSec);
            break;
            
          case "/print-image-6":
            // Micro-chunking
            const rows = parseInt(url.searchParams.get("rows") || "4");
            result = await printMethod6_MicroChunking(imageBuffer, rows, delay);
            break;
            
          case "/print-image-7":
            // Floyd-Steinberg optimized
            result = await printMethod7_FloydSteinberg_Optimized(imageBuffer, width, chunkHeight);
            break;
            
          case "/print-image-8":
            // Packet-sized
            const packetSize = parseInt(url.searchParams.get("packetSize") || "1024");
            result = await printMethod8_PacketSized(imageBuffer, packetSize, delay);
            break;
            
          default:
            return jsonResponse({ ok: false, error: "Unknown endpoint" }, 404);
        }
        
        return jsonResponse({ ok: true, endpoint, ...result });
        
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log(path, `❌ Error: ${message}`);
        return jsonResponse({ ok: false, error: message }, 500);
      }
    }
    
    // Legacy endpoint - redirect to method 1
    if (req.method === "POST" && path === "/print-image") {
      try {
        const imageBuffer = await extractImage(req);
        const result = await printMethod1_ChunkedGSv0(imageBuffer);
        return jsonResponse({ ok: true, endpoint: "print-image (legacy -> method 1)", ...result });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return jsonResponse({ ok: false, error: message }, 500);
      }
    }
    
    return jsonResponse({ ok: false, error: "Not found" }, 404);
  }
});

console.log(`
╔══════════════════════════════════════════════════════════════════════════════╗
║                    RONGTA RP330 PRINT SERVER                                 ║
╠══════════════════════════════════════════════════════════════════════════════╣
║  Server running on http://localhost:${HTTP_PORT}                                    ║
║  Printer: ${PRINTER_IP}:${PRINTER_PORT} (${PRINTER_WIDTH_PX}px width)                                  ║
╠══════════════════════════════════════════════════════════════════════════════╣
║  PRINT ENDPOINTS (all accept POST with image body):                          ║
║                                                                              ║
║  /print-image-1  │ Chunked GS v 0 with delays (RECOMMENDED START)           ║
║                  │ ?chunkHeight=64&delay=50                                  ║
║                                                                              ║
║  /print-image-2  │ Line-by-line ESC * column mode                           ║
║                  │ ?delay=10                                                 ║
║                                                                              ║
║  /print-image-3  │ Page mode (1MB buffer)                                   ║
║                  │ ?chunkHeight=256                                          ║
║                                                                              ║
║  /print-image-4  │ GS ( L modern graphics command                           ║
║                  │ ?chunkHeight=128                                          ║
║                                                                              ║
║  /print-image-5  │ Ultra-safe streaming with throttling                     ║
║                  │ ?bps=4096 (bytes per second)                              ║
║                                                                              ║
║  /print-image-6  │ Micro-chunking (very small chunks)                       ║
║                  │ ?rows=4&delay=20                                          ║
║                                                                              ║
║  /print-image-7  │ Floyd-Steinberg dithering + reduced width                ║
║                  │ ?width=512&chunkHeight=48                                 ║
║                                                                              ║
║  /print-image-8  │ Packet-sized transmission                                ║
║                  │ ?packetSize=1024&delay=5                                  ║
╠══════════════════════════════════════════════════════════════════════════════╣
║  TEST:                                                                       ║
║  curl -X POST http://localhost:${HTTP_PORT}/print-image-1 \\                        ║
║       -H "Content-Type: image/png" --data-binary @receipt.png                ║
╚══════════════════════════════════════════════════════════════════════════════╝
`);

// CLI support - print file directly if provided as argument
const fileArg = process.argv[2];
if (fileArg) {
  const method = process.argv[3] || "1";
  console.log(`\nPrinting file: ${fileArg} using method ${method}\n`);
  
  const file = Bun.file(fileArg);
  const buffer = Buffer.from(await file.arrayBuffer());
  
  switch (method) {
    case "1": await printMethod1_ChunkedGSv0(buffer); break;
    case "2": await printMethod2_LineByLine_ESC_Star(buffer); break;
    case "3": await printMethod3_PageMode(buffer); break;
    case "4": await printMethod4_GS_Graphics(buffer); break;
    case "5": await printMethod5_UltraSafeStreaming(buffer); break;
    case "6": await printMethod6_MicroChunking(buffer); break;
    case "7": await printMethod7_FloydSteinberg_Optimized(buffer); break;
    case "8": await printMethod8_PacketSized(buffer); break;
    default: console.log("Unknown method. Use 1-8");
  }
}
