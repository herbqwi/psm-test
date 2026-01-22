/**
 * Strategy 3: escpos NPM Library
 * 
 * Uses the popular escpos npm library (node-escpos) for printing.
 * This library handles many ESC/POS printer quirks internally.
 * 
 * Key features:
 * - Mature library with good community support
 * - Built-in image handling with raster/bit-image modes
 * - Handles multiple connection types (USB, Serial, Network)
 */

import sharp from "sharp";
import { PRINTER_WIDTH_PX } from "../utils/image-processing";
import { DEFAULT_CONFIG, type PrinterConfig } from "../utils/printer-connection";

// Dynamic import for escpos since it might have module compatibility issues
let escposLib: any = null;
let escposNetwork: any = null;

async function loadEscpos() {
  if (!escposLib) {
    try {
      escposLib = await import("escpos");
      escposNetwork = await import("escpos-network");
    } catch (error) {
      console.error("Failed to load escpos library:", error);
      throw new Error("escpos library not available. Install with: bun add escpos escpos-network");
    }
  }
  return { escpos: escposLib, Network: escposNetwork.default };
}

export interface Strategy3Options {
  density?: "s8" | "d8" | "s24" | "d24"; // Image density mode
  printerConfig?: Partial<PrinterConfig>;
}

const DEFAULT_OPTIONS: Required<Strategy3Options> = {
  density: "d24",
  printerConfig: {},
};

/**
 * Print using escpos library with custom image processing
 */
export async function printStrategy3(
  imagePath: string,
  options: Strategy3Options = {}
): Promise<{ success: boolean }> {
  const opts = { ...DEFAULT_OPTIONS, ...options };
  const config = { ...DEFAULT_CONFIG, ...opts.printerConfig };

  console.log("📸 Strategy 3: escpos NPM Library");
  console.log(`   Density: ${opts.density}`);

  const { escpos, Network } = await loadEscpos();

  // Pre-process image with sharp for better control
  console.log("🖼️  Pre-processing image with sharp...");
  const processedBuffer = await sharp(imagePath)
    .resize(PRINTER_WIDTH_PX, null, { withoutEnlargement: false })
    .sharpen({ sigma: 1.5 })
    .gamma(2.2)
    .normalize()
    .png()
    .toBuffer();

  return new Promise(async (resolve, reject) => {
    try {
      console.log(`🔌 Connecting via escpos to ${config.ip}:${config.port}...`);
      
      const device = new Network(config.ip, config.port);
      const printer = new escpos.Printer(device);

      device.open(async (error: Error | null) => {
        if (error) {
          console.error("❌ Connection error:", error);
          reject(error);
          return;
        }

        console.log("✅ Connected via escpos");

        try {
          // Load the image using escpos's Image class
          console.log("🖼️  Loading image into escpos...");
          const image = await escpos.Image.load(processedBuffer);

          console.log(`   Image loaded: ${image.width}x${image.height}`);
          console.log("🖨️  Printing...");

          // Print with selected density
          printer
            .raster(image, opts.density)
            .feed(4)
            .cut()
            .close();

          // Wait for completion
          await new Promise((r) => setTimeout(r, 3000));

          console.log("✅ Print completed via escpos");
          resolve({ success: true });
        } catch (printError) {
          console.error("❌ Print error:", printError);
          reject(printError);
        }
      });
    } catch (error) {
      reject(error);
    }
  });
}

/**
 * Alternative: Using escpos with manual bitmap conversion
 */
export async function printStrategy3Alt(
  imagePath: string,
  options: Strategy3Options = {}
): Promise<{ success: boolean }> {
  const opts = { ...DEFAULT_OPTIONS, ...options };
  const config = { ...DEFAULT_CONFIG, ...opts.printerConfig };

  console.log("📸 Strategy 3-Alt: escpos with Manual Bitmap");

  const { escpos, Network } = await loadEscpos();

  // Process to raw bitmap
  const { data, info } = await sharp(imagePath)
    .resize(PRINTER_WIDTH_PX, null)
    .threshold(128)
    .raw()
    .toBuffer({ resolveWithObject: true });

  return new Promise((resolve, reject) => {
    const device = new Network(config.ip, config.port);
    const printer = new escpos.Printer(device);

    device.open((error: Error | null) => {
      if (error) {
        reject(error);
        return;
      }

      try {
        // Create a custom raster buffer
        const widthBytes = Math.ceil(info.width / 8);
        const rasterData = Buffer.alloc(widthBytes * info.height);

        for (let y = 0; y < info.height; y++) {
          for (let x = 0; x < widthBytes; x++) {
            let byte = 0;
            for (let bit = 0; bit < 8; bit++) {
              const pixelX = x * 8 + bit;
              if (pixelX < info.width) {
                const idx = y * info.width + pixelX;
                if (data[idx] === 0) {
                  byte |= 1 << (7 - bit);
                }
              }
            }
            rasterData[y * widthBytes + x] = byte;
          }
        }

        // Use raw command for more control
        const header = Buffer.from([
          0x1d, 0x76, 0x30, 0x00,
          widthBytes & 0xff, (widthBytes >> 8) & 0xff,
          info.height & 0xff, (info.height >> 8) & 0xff,
        ]);

        printer.raw(header);
        printer.raw(rasterData);
        printer.feed(4);
        printer.cut();
        printer.close();

        setTimeout(() => resolve({ success: true }), 3000);
      } catch (err) {
        reject(err);
      }
    });
  });
}

export default printStrategy3;
