#!/usr/bin/env bun
/**
 * Test Script for Rongta RP330 Print Methods
 * 
 * Usage:
 *   bun test-print.ts <image-file> [method]
 *   bun test-print.ts <image-file> all       # Test all methods
 *   bun test-print.ts <image-file> 1         # Test method 1
 *   bun test-print.ts <image-file> 1-4       # Test methods 1 through 4
 * 
 * Examples:
 *   bun test-print.ts print_1768816470134_2woito.png all
 *   bun test-print.ts receipt.png 1
 *   bun test-print.ts receipt.png 5 --bps=8192
 */

const SERVER_URL = "http://localhost:3006";

interface TestResult {
  method: number;
  success: boolean;
  duration: number;
  response?: any;
  error?: string;
}

async function testMethod(imageBuffer: Buffer, method: number, options: Record<string, string> = {}): Promise<TestResult> {
  const startTime = Date.now();
  const queryParams = new URLSearchParams(options).toString();
  const url = `${SERVER_URL}/print-image-${method}${queryParams ? '?' + queryParams : ''}`;
  
  console.log(`\n${'═'.repeat(60)}`);
  console.log(`Testing Method ${method}: ${getMethodDescription(method)}`);
  console.log(`${'═'.repeat(60)}`);
  console.log(`URL: ${url}`);
  console.log(`Image size: ${imageBuffer.length} bytes (${(imageBuffer.length / 1024).toFixed(2)} KB)`);
  
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "image/png" },
      body: imageBuffer
    });
    
    const result = await response.json();
    const duration = Date.now() - startTime;
    
    if (result.ok) {
      console.log(`✅ SUCCESS in ${duration}ms`);
      console.log(`Response:`, JSON.stringify(result, null, 2));
      return { method, success: true, duration, response: result };
    } else {
      console.log(`❌ FAILED: ${result.error}`);
      return { method, success: false, duration, response: result, error: result.error };
    }
  } catch (error) {
    const duration = Date.now() - startTime;
    const message = error instanceof Error ? error.message : String(error);
    console.log(`❌ ERROR: ${message}`);
    return { method, success: false, duration, error: message };
  }
}

function getMethodDescription(method: number): string {
  const descriptions: Record<number, string> = {
    1: "Chunked GS v 0 with delays (RECOMMENDED)",
    2: "Line-by-line ESC * column mode",
    3: "Page mode (1MB buffer)",
    4: "GS ( L modern graphics command",
    5: "Ultra-safe streaming with throttling",
    6: "Micro-chunking (very small chunks)",
    7: "Floyd-Steinberg + reduced width",
    8: "Packet-sized transmission"
  };
  return descriptions[method] || "Unknown";
}

async function checkServer(): Promise<boolean> {
  try {
    const response = await fetch(`${SERVER_URL}/health`);
    return response.ok;
  } catch {
    return false;
  }
}

async function main() {
  const args = process.argv.slice(2);
  
  if (args.length < 1) {
    console.log(`
Usage: bun test-print.ts <image-file> [method|all] [options]

Methods:
  1  - Chunked GS v 0 with delays (RECOMMENDED START)
  2  - Line-by-line ESC * column mode
  3  - Page mode (1MB buffer)
  4  - GS ( L modern graphics command
  5  - Ultra-safe streaming with throttling
  6  - Micro-chunking (very small chunks)
  7  - Floyd-Steinberg + reduced width
  8  - Packet-sized transmission
  all - Test all methods sequentially

Options (method-specific):
  --chunkHeight=64  (methods 1,3,4,7)
  --delay=50        (methods 1,2,6,8)
  --bps=4096        (method 5 - bytes per second)
  --rows=4          (method 6)
  --width=512       (method 7)
  --packetSize=1024 (method 8)

Examples:
  bun test-print.ts receipt.png 1
  bun test-print.ts receipt.png all
  bun test-print.ts receipt.png 5 --bps=8192
  bun test-print.ts receipt.png 1 --chunkHeight=32 --delay=100
`);
    process.exit(1);
  }
  
  const imagePath = args[0];
  const methodArg = args[1] || "1";
  
  // Parse options
  const options: Record<string, string> = {};
  for (const arg of args.slice(2)) {
    if (arg.startsWith("--")) {
      const [key, value] = arg.slice(2).split("=");
      options[key] = value;
    }
  }
  
  // Check if server is running
  console.log("Checking server...");
  if (!await checkServer()) {
    console.log(`
❌ Server not running!

Start the server first:
  bun run src/index.ts

Or run in another terminal.
`);
    process.exit(1);
  }
  console.log("✅ Server is running\n");
  
  // Load image
  const file = Bun.file(imagePath);
  if (!await file.exists()) {
    console.log(`❌ File not found: ${imagePath}`);
    process.exit(1);
  }
  
  const imageBuffer = Buffer.from(await file.arrayBuffer());
  console.log(`Loaded image: ${imagePath} (${(imageBuffer.length / 1024).toFixed(2)} KB)`);
  
  // Determine which methods to test
  let methodsToTest: number[] = [];
  
  if (methodArg === "all") {
    methodsToTest = [1, 2, 3, 4, 5, 6, 7, 8];
  } else if (methodArg.includes("-")) {
    const [start, end] = methodArg.split("-").map(Number);
    for (let i = start; i <= end; i++) {
      methodsToTest.push(i);
    }
  } else {
    methodsToTest = [parseInt(methodArg)];
  }
  
  // Run tests
  const results: TestResult[] = [];
  
  for (const method of methodsToTest) {
    if (method < 1 || method > 8) {
      console.log(`⚠️ Skipping invalid method: ${method}`);
      continue;
    }
    
    const result = await testMethod(imageBuffer, method, options);
    results.push(result);
    
    // Wait between methods if testing multiple
    if (methodsToTest.length > 1) {
      console.log("\n⏳ Waiting 3 seconds before next test...");
      await new Promise(r => setTimeout(r, 3000));
    }
  }
  
  // Print summary
  console.log(`\n${'═'.repeat(60)}`);
  console.log("TEST SUMMARY");
  console.log(`${'═'.repeat(60)}`);
  
  const successful = results.filter(r => r.success);
  const failed = results.filter(r => !r.success);
  
  console.log(`Total: ${results.length} | Passed: ${successful.length} | Failed: ${failed.length}\n`);
  
  console.log("Results:");
  console.log("┌────────┬─────────────┬──────────────┬─────────────────────────────────────────┐");
  console.log("│ Method │ Status      │ Duration     │ Notes                                   │");
  console.log("├────────┼─────────────┼──────────────┼─────────────────────────────────────────┤");
  
  for (const r of results) {
    const status = r.success ? "✅ SUCCESS" : "❌ FAILED ";
    const duration = `${r.duration}ms`.padEnd(12);
    const notes = (r.error || "OK").slice(0, 39).padEnd(39);
    console.log(`│   ${r.method}    │ ${status} │ ${duration} │ ${notes} │`);
  }
  
  console.log("└────────┴─────────────┴──────────────┴─────────────────────────────────────────┘");
  
  if (successful.length > 0) {
    console.log(`\n🏆 Recommended method(s) for your image:`);
    const fastest = successful.sort((a, b) => a.duration - b.duration)[0];
    console.log(`   Method ${fastest.method} (${getMethodDescription(fastest.method)}) - ${fastest.duration}ms`);
  }
}

main().catch(console.error);
