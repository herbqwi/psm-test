/**
 * Strategy 1: Chunked GS v 0 with Flow Control
 * 
 * This approach sends the image using GS v 0 raster bitmap command
 * but breaks it into horizontal strips to avoid buffer overflow.
 * 
 * Key improvements over original:
 * - Sends image in manageable strips (default 256 rows per strip)
 * - Adds delays between strips to let printer buffer drain
 * - Proper initialization and finalization
 * - Chunked data transmission within each strip
 */

import {
  processImageForPrinting,
  sliceBitmap,
  PRINTER_WIDTH_PX,
  type PackedBitmap,
} from "../utils/image-processing";
import {
  PrinterConnection,
  createGSv0Header,
  withPrinter,
  type PrinterConfig,
} from "../utils/printer-connection";

export interface Strategy1Options {
  stripHeight?: number; // Height of each strip in pixels (default: 256)
  delayBetweenStrips?: number; // Delay in ms between strips (default: 100)
  chunkSize?: number; // Size of data chunks within each strip (default: 4096)
  ditheringMethod?: "atkinson" | "floyd-steinberg" | "threshold";
  printerConfig?: Partial<PrinterConfig>;
}

const DEFAULT_OPTIONS: Required<Strategy1Options> = {
  stripHeight: 256,
  delayBetweenStrips: 100,
  chunkSize: 4096,
  ditheringMethod: "atkinson",
  printerConfig: {},
};

/**
 * Print image using chunked GS v 0 command
 */
export async function printStrategy1(
  imagePath: string,
  options: Strategy1Options = {}
): Promise<{ success: boolean; stripCount: number; totalBytes: number }> {
  const opts = { ...DEFAULT_OPTIONS, ...options };

  console.log("📸 Strategy 1: Chunked GS v 0 with Flow Control");
  console.log(`   Strip height: ${opts.stripHeight}px`);
  console.log(`   Delay between strips: ${opts.delayBetweenStrips}ms`);

  // Process the image
  console.log("🖼️  Processing image...");
  const bitmap = await processImageForPrinting(imagePath, {
    targetWidth: PRINTER_WIDTH_PX,
    ditheringMethod: opts.ditheringMethod,
  });

  console.log(`   Image size: ${bitmap.width}x${bitmap.height} pixels`);
  console.log(`   Data size: ${bitmap.data.length} bytes`);

  // Slice into strips
  const strips = sliceBitmap(bitmap, opts.stripHeight);
  console.log(`   Split into ${strips.length} strips`);

  let totalBytes = 0;

  await withPrinter(async (printer) => {
    for (let i = 0; i < strips.length; i++) {
      const strip = strips[i];
      console.log(
        `   Printing strip ${i + 1}/${strips.length} (${strip.height} rows)...`
      );

      // Create GS v 0 header for this strip
      const header = createGSv0Header(strip.widthBytes, strip.height, 0);

      // Combine header and data
      const stripData = new Uint8Array(header.length + strip.data.length);
      stripData.set(header, 0);
      stripData.set(strip.data, header.length);

      // Send in chunks
      await printer.writeChunked(stripData, opts.chunkSize, 5);
      totalBytes += stripData.length;

      // Wait between strips to let buffer drain
      if (i < strips.length - 1 && opts.delayBetweenStrips > 0) {
        await printer.flush(opts.delayBetweenStrips);
      }
    }
  }, opts.printerConfig);

  return {
    success: true,
    stripCount: strips.length,
    totalBytes,
  };
}

/**
 * Alternative: Single GS v 0 with chunked transmission
 * Sends the full image as one GS v 0 command but chunks the data transmission
 */
export async function printStrategy1Alt(
  imagePath: string,
  options: Strategy1Options = {}
): Promise<{ success: boolean; totalBytes: number }> {
  const opts = { ...DEFAULT_OPTIONS, ...options };

  console.log("📸 Strategy 1-Alt: Single GS v 0 with Chunked Transmission");

  const bitmap = await processImageForPrinting(imagePath, {
    targetWidth: PRINTER_WIDTH_PX,
    ditheringMethod: opts.ditheringMethod,
  });

  console.log(`   Image size: ${bitmap.width}x${bitmap.height} pixels`);
  console.log(`   Data size: ${bitmap.data.length} bytes`);

  await withPrinter(async (printer) => {
    // Create header for full image
    const header = createGSv0Header(bitmap.widthBytes, bitmap.height, 0);

    // Send header first
    await printer.write(header, 20);

    // Send data in small chunks with delays
    console.log(`   Sending ${bitmap.data.length} bytes in ${opts.chunkSize}-byte chunks...`);
    await printer.writeChunked(bitmap.data, opts.chunkSize, 10);
    
    // Extra flush time for large images
    const flushTime = Math.max(500, Math.floor(bitmap.data.length / 1000));
    console.log(`   Flushing for ${flushTime}ms...`);
    await printer.flush(flushTime);
  }, opts.printerConfig);

  return {
    success: true,
    totalBytes: bitmap.data.length + 8, // 8 bytes for header
  };
}

export default printStrategy1;
