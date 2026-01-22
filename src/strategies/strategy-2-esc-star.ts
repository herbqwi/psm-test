/**
 * Strategy 2: ESC * Bit Image Mode (Line by Line)
 * 
 * Uses ESC * command to print image line by line (or in small bands).
 * This is the classic bit-image command that's widely supported.
 * 
 * ESC * m nL nH d1...dk
 * m = mode (0: 8-dot single, 1: 8-dot double, 32: 24-dot single, 33: 24-dot double)
 * nL nH = number of dots (horizontal)
 * d1...dk = image data
 * 
 * Key features:
 * - Sends image in 8 or 24-dot high bands
 * - Very compatible with all ESC/POS printers
 * - Built-in flow control through small data chunks
 */

import {
  processImageForPrinting,
  loadAndPreprocess,
  applyAtkinsonDithering,
  PRINTER_WIDTH_PX,
  type ProcessedImage,
} from "../utils/image-processing";
import {
  PrinterConnection,
  createESCStarHeader,
  ESC_POS,
  withPrinter,
  type PrinterConfig,
} from "../utils/printer-connection";

export interface Strategy2Options {
  mode?: "8-dot-single" | "8-dot-double" | "24-dot-single" | "24-dot-double";
  delayPerBand?: number;
  printerConfig?: Partial<PrinterConfig>;
  ditheringMethod?: "atkinson" | "floyd-steinberg" | "threshold";
}

// ESC * mode values
const ESC_STAR_MODES = {
  "8-dot-single": 0,
  "8-dot-double": 1,
  "24-dot-single": 32,
  "24-dot-double": 33,
};

// Dot height for each mode
const MODE_DOT_HEIGHT: Record<string, number> = {
  "8-dot-single": 8,
  "8-dot-double": 8,
  "24-dot-single": 24,
  "24-dot-double": 24,
};

const DEFAULT_OPTIONS: Required<Strategy2Options> = {
  mode: "24-dot-single",
  delayPerBand: 20,
  printerConfig: {},
  ditheringMethod: "atkinson",
};

/**
 * Pack pixels for ESC * command
 * For 8-dot modes: each byte is 8 vertical pixels
 * For 24-dot modes: each column is 3 bytes (24 vertical pixels)
 */
function packForESCStar(
  ditheredData: Uint8Array,
  width: number,
  height: number,
  startRow: number,
  bandHeight: number
): Uint8Array {
  const actualBandHeight = Math.min(bandHeight, height - startRow);

  if (bandHeight === 8) {
    // 8-dot mode: 1 byte per column
    const data = new Uint8Array(width);
    for (let col = 0; col < width; col++) {
      let byte = 0;
      for (let row = 0; row < actualBandHeight; row++) {
        const y = startRow + row;
        if (y < height) {
          const idx = y * width + col;
          // Black pixel (0) = bit set
          if (ditheredData[idx] === 0) {
            byte |= 1 << (7 - row);
          }
        }
      }
      data[col] = byte;
    }
    return data;
  } else {
    // 24-dot mode: 3 bytes per column
    const data = new Uint8Array(width * 3);
    for (let col = 0; col < width; col++) {
      for (let byteNum = 0; byteNum < 3; byteNum++) {
        let byte = 0;
        for (let bit = 0; bit < 8; bit++) {
          const row = byteNum * 8 + bit;
          const y = startRow + row;
          if (y < height && row < actualBandHeight) {
            const idx = y * width + col;
            if (ditheredData[idx] === 0) {
              byte |= 1 << (7 - bit);
            }
          }
        }
        data[col * 3 + byteNum] = byte;
      }
    }
    return data;
  }
}

/**
 * Print image using ESC * command
 */
export async function printStrategy2(
  imagePath: string,
  options: Strategy2Options = {}
): Promise<{ success: boolean; bandCount: number; totalBytes: number }> {
  const opts = { ...DEFAULT_OPTIONS, ...options };
  const modeValue = ESC_STAR_MODES[opts.mode];
  const bandHeight = MODE_DOT_HEIGHT[opts.mode];

  console.log("📸 Strategy 2: ESC * Bit Image Mode");
  console.log(`   Mode: ${opts.mode} (m=${modeValue})`);
  console.log(`   Band height: ${bandHeight} dots`);

  // Load and process image
  console.log("🖼️  Processing image...");
  const processed = await loadAndPreprocess(imagePath, PRINTER_WIDTH_PX);
  const ditheredData = applyAtkinsonDithering(processed);

  console.log(`   Image size: ${processed.width}x${processed.height} pixels`);

  const bandCount = Math.ceil(processed.height / bandHeight);
  console.log(`   Will print ${bandCount} bands`);

  let totalBytes = 0;

  await withPrinter(async (printer) => {
    // Set line spacing to 24 dots for 24-dot mode or 8 dots for 8-dot mode
    await printer.write(ESC_POS.LINE_SPACING(bandHeight), 10);

    for (let band = 0; band < bandCount; band++) {
      const startRow = band * bandHeight;
      const remainingRows = Math.min(bandHeight, processed.height - startRow);

      // Pack data for this band
      const bandData = packForESCStar(
        ditheredData,
        processed.width,
        processed.height,
        startRow,
        bandHeight
      );

      // Create ESC * command header
      const header = createESCStarHeader(modeValue, processed.width);

      // Combine header and data
      const command = new Uint8Array(header.length + bandData.length + 1);
      command.set(header, 0);
      command.set(bandData, header.length);
      command[command.length - 1] = 0x0a; // Line feed after each band

      // Send band
      await printer.write(command, opts.delayPerBand);
      totalBytes += command.length;

      // Progress indicator for large images
      if (band > 0 && band % 50 === 0) {
        console.log(`   Progress: ${band}/${bandCount} bands...`);
      }
    }

    // Restore default line spacing
    await printer.write(ESC_POS.DEFAULT_LINE_SPACING, 50);
  }, opts.printerConfig);

  console.log(`   Total bands: ${bandCount}`);
  console.log(`   Total bytes sent: ${totalBytes}`);

  return {
    success: true,
    bandCount,
    totalBytes,
  };
}

export default printStrategy2;
