/**
 * Test Script for Print Strategies
 * 
 * Usage:
 *   bun run src/test-print.ts <strategy> [imagePath]
 * 
 * Examples:
 *   bun run src/test-print.ts 1
 *   bun run src/test-print.ts 1 ./my-receipt.png
 *   bun run src/test-print.ts all ./print_1768816470134_2woito.png
 */

import { printStrategy1, printStrategy1Alt } from "./strategies/strategy-1-chunked-gsv0";
import { printStrategy2 } from "./strategies/strategy-2-esc-star";
import { printStrategy3, printStrategy3Alt } from "./strategies/strategy-3-escpos-lib";
import { printStrategy4 } from "./strategies/strategy-4-esc-pos-encoder";
import { printStrategy5, printStrategy5Ultra } from "./strategies/strategy-5-row-by-row";
import { printStrategy6 } from "./strategies/strategy-6-downloaded-graphics";
import { printStrategy7 } from "./strategies/strategy-7-column-format";
import { getImageInfo } from "./utils/image-processing";
import { DEFAULT_CONFIG } from "./utils/printer-connection";

// Configuration
const PRINTER_IP = process.env.PRINTER_IP || DEFAULT_CONFIG.ip;
const PRINTER_PORT = parseInt(process.env.PRINTER_PORT || String(DEFAULT_CONFIG.port));

const printerConfig = {
  ip: PRINTER_IP,
  port: PRINTER_PORT,
};

// Default test image
const DEFAULT_IMAGE = "./print_1768816470134_2woito.png";

const strategies: Record<string, { name: string; fn: (path: string) => Promise<any> }> = {
  "1": {
    name: "Chunked GS v 0 (strips)",
    fn: (p) => printStrategy1(p, { printerConfig }),
  },
  "1a": {
    name: "Chunked GS v 0 (single command)",
    fn: (p) => printStrategy1Alt(p, { printerConfig }),
  },
  "2": {
    name: "ESC * bit image (line by line)",
    fn: (p) => printStrategy2(p, { printerConfig }),
  },
  "3": {
    name: "escpos npm library",
    fn: (p) => printStrategy3(p, { printerConfig }),
  },
  "3a": {
    name: "escpos with manual bitmap",
    fn: (p) => printStrategy3Alt(p, { printerConfig }),
  },
  "4": {
    name: "Custom encoder with dithering",
    fn: (p) => printStrategy4(p, { printerConfig }),
  },
  "5": {
    name: "Row-by-row with flow control",
    fn: (p) => printStrategy5(p, { printerConfig }),
  },
  "5u": {
    name: "Ultra-conservative (single row)",
    fn: (p) => printStrategy5Ultra(p, { printerConfig }),
  },
  "6": {
    name: "Downloaded graphics (GS ( L)",
    fn: (p) => printStrategy6(p, { printerConfig }),
  },
  "7": {
    name: "Column format / Micro-chunked",
    fn: (p) => printStrategy7(p, { printerConfig }),
  },
};

async function runTest(strategyKey: string, imagePath: string): Promise<void> {
  const strategy = strategies[strategyKey];
  
  if (!strategy) {
    console.error(`❌ Unknown strategy: ${strategyKey}`);
    console.log("\nAvailable strategies:");
    for (const [key, val] of Object.entries(strategies)) {
      console.log(`  ${key.padEnd(3)} - ${val.name}`);
    }
    process.exit(1);
  }
  
  console.log("═".repeat(60));
  console.log(`Testing Strategy ${strategyKey}: ${strategy.name}`);
  console.log("═".repeat(60));
  console.log(`Printer: ${PRINTER_IP}:${PRINTER_PORT}`);
  console.log(`Image: ${imagePath}`);
  
  try {
    // Get image info
    const imageInfo = await getImageInfo(imagePath);
    console.log(`Image size: ${imageInfo.width}x${imageInfo.height} pixels`);
    console.log(`File size: ${Math.round(imageInfo.fileSize / 1024)}KB`);
    console.log("");
    
    const startTime = Date.now();
    const result = await strategy.fn(imagePath);
    const duration = Date.now() - startTime;
    
    console.log("");
    console.log("═".repeat(60));
    console.log(`✅ SUCCESS - Completed in ${duration}ms`);
    console.log("Result:", JSON.stringify(result, null, 2));
    console.log("═".repeat(60));
  } catch (error) {
    console.log("");
    console.log("═".repeat(60));
    console.error(`❌ FAILED: ${error instanceof Error ? error.message : error}`);
    console.log("═".repeat(60));
    process.exit(1);
  }
}

async function runAllTests(imagePath: string): Promise<void> {
  console.log("🧪 Running ALL strategies sequentially");
  console.log(`   Image: ${imagePath}`);
  console.log("");
  
  const results: { strategy: string; name: string; success: boolean; duration?: number; error?: string }[] = [];
  
  for (const [key, strategy] of Object.entries(strategies)) {
    console.log(`\n${"─".repeat(60)}`);
    console.log(`Testing ${key}: ${strategy.name}...`);
    
    try {
      const startTime = Date.now();
      await strategy.fn(imagePath);
      const duration = Date.now() - startTime;
      
      results.push({
        strategy: key,
        name: strategy.name,
        success: true,
        duration,
      });
      
      console.log(`✅ Passed (${duration}ms)`);
      
      // Wait between tests to let printer reset
      console.log("   Waiting 5s before next test...");
      await new Promise((r) => setTimeout(r, 5000));
    } catch (error) {
      results.push({
        strategy: key,
        name: strategy.name,
        success: false,
        error: error instanceof Error ? error.message : String(error),
      });
      
      console.log(`❌ Failed: ${error instanceof Error ? error.message : error}`);
      
      // Wait a bit before next test
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  
  // Summary
  console.log("\n" + "═".repeat(60));
  console.log("SUMMARY");
  console.log("═".repeat(60));
  
  const passed = results.filter((r) => r.success);
  const failed = results.filter((r) => !r.success);
  
  console.log(`\nPassed: ${passed.length}/${results.length}`);
  for (const r of passed) {
    console.log(`  ✅ ${r.strategy}: ${r.name} (${r.duration}ms)`);
  }
  
  if (failed.length > 0) {
    console.log(`\nFailed: ${failed.length}/${results.length}`);
    for (const r of failed) {
      console.log(`  ❌ ${r.strategy}: ${r.name}`);
      console.log(`     Error: ${r.error}`);
    }
  }
  
  console.log("═".repeat(60));
}

// Main
const args = process.argv.slice(2);
const strategyArg = args[0] || "1";
const imageArg = args[1] || DEFAULT_IMAGE;

if (strategyArg === "help" || strategyArg === "-h" || strategyArg === "--help") {
  console.log("ESC/POS Print Strategy Tester");
  console.log("");
  console.log("Usage:");
  console.log("  bun run src/test-print.ts <strategy> [imagePath]");
  console.log("");
  console.log("Strategies:");
  for (const [key, val] of Object.entries(strategies)) {
    console.log(`  ${key.padEnd(3)} - ${val.name}`);
  }
  console.log("  all - Run all strategies");
  console.log("");
  console.log("Environment Variables:");
  console.log("  PRINTER_IP   - Printer IP address (default: 192.168.1.30)");
  console.log("  PRINTER_PORT - Printer port (default: 9100)");
  console.log("");
  console.log("Examples:");
  console.log("  bun run src/test-print.ts 1");
  console.log("  bun run src/test-print.ts 5 ./receipt.png");
  console.log("  PRINTER_IP=192.168.1.100 bun run src/test-print.ts 4");
  console.log("  bun run src/test-print.ts all ./large-receipt.png");
  process.exit(0);
}

// Check if image exists
const imageFile = Bun.file(imageArg);
if (!(await imageFile.exists())) {
  console.error(`❌ Image file not found: ${imageArg}`);
  process.exit(1);
}

if (strategyArg === "all") {
  await runAllTests(imageArg);
} else {
  await runTest(strategyArg, imageArg);
}
