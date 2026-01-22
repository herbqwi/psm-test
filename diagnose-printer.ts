#!/usr/bin/env bun
/**
 * Printer Diagnostic Tool for Rongta RP330
 * 
 * This tool performs various tests to understand printer capabilities
 * and find the optimal settings for printing large images.
 * 
 * Usage:
 *   bun diagnose-printer.ts [test-name]
 * 
 * Tests:
 *   connection  - Test basic TCP connection
 *   status      - Query printer status
 *   buffer      - Test buffer limits
 *   timing      - Find optimal timing between chunks
 *   all         - Run all diagnostic tests
 */

import { connect, type Socket } from "bun";
import sharp from "sharp";

const PRINTER_IP = "192.168.1.30";
const PRINTER_PORT = 9100;
const PRINTER_WIDTH_PX = 576;

const ESC = 0x1b;
const GS = 0x1d;
const DLE = 0x10;

interface DiagnosticResult {
  test: string;
  passed: boolean;
  details: string;
  data?: any;
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function connectPrinter(): Promise<{
  socket: Socket<undefined>;
  write: (data: Uint8Array) => void;
  close: () => void;
  readWithTimeout: (timeout: number) => Promise<Uint8Array | null>;
}> {
  return new Promise((resolve, reject) => {
    let receivedData: number[] = [];
    let dataResolve: ((data: Uint8Array | null) => void) | null = null;
    
    connect({
      hostname: PRINTER_IP,
      port: PRINTER_PORT,
      socket: {
        open(socket) {
          resolve({
            socket,
            write: (data: Uint8Array) => socket.write(data),
            close: () => socket.end(),
            readWithTimeout: (timeout: number) => new Promise((res) => {
              dataResolve = res;
              setTimeout(() => {
                if (dataResolve) {
                  dataResolve(receivedData.length > 0 ? new Uint8Array(receivedData) : null);
                  dataResolve = null;
                  receivedData = [];
                }
              }, timeout);
            })
          });
        },
        data(socket, data) {
          for (const byte of new Uint8Array(data)) {
            receivedData.push(byte);
          }
          if (dataResolve && receivedData.length > 0) {
            setTimeout(() => {
              if (dataResolve) {
                dataResolve(new Uint8Array(receivedData));
                dataResolve = null;
                receivedData = [];
              }
            }, 100); // Small delay to collect more data
          }
        },
        error(socket, error) {
          reject(error);
        },
        close() {}
      }
    }).catch(reject);
    
    setTimeout(() => reject(new Error("Connection timeout")), 5000);
  });
}

// ═══════════════════════════════════════════════════════════════════════════════
// DIAGNOSTIC TESTS
// ═══════════════════════════════════════════════════════════════════════════════

async function testConnection(): Promise<DiagnosticResult> {
  console.log("\n📡 Testing connection...");
  
  try {
    const startTime = Date.now();
    const conn = await connectPrinter();
    const connectTime = Date.now() - startTime;
    
    // Send init command
    conn.write(new Uint8Array([ESC, 0x40]));
    await sleep(100);
    
    conn.close();
    
    return {
      test: "connection",
      passed: true,
      details: `Connected to ${PRINTER_IP}:${PRINTER_PORT} in ${connectTime}ms`,
      data: { connectTime }
    };
  } catch (error) {
    return {
      test: "connection",
      passed: false,
      details: `Failed to connect: ${error instanceof Error ? error.message : error}`
    };
  }
}

async function testStatus(): Promise<DiagnosticResult> {
  console.log("\n📊 Querying printer status...");
  
  try {
    const conn = await connectPrinter();
    
    // DLE EOT n - Transmit real-time status
    // n=1: printer status, n=2: offline status, n=3: error status, n=4: paper sensor status
    const results: Record<string, number | null> = {};
    
    for (const [name, n] of [["printer", 1], ["offline", 2], ["error", 3], ["paper", 4]] as const) {
      conn.write(new Uint8Array([DLE, 0x04, n]));
      const response = await conn.readWithTimeout(500);
      results[name] = response ? response[0] : null;
    }
    
    // Try GS a n - Enable/disable Automatic Status Back (ASB)
    conn.write(new Uint8Array([GS, 0x61, 0xff])); // Enable all status
    await sleep(100);
    
    // GS r n - Transmit status
    conn.write(new Uint8Array([GS, 0x72, 1])); // Paper sensor status
    const paperStatus = await conn.readWithTimeout(500);
    
    conn.close();
    
    // Parse status bits
    const statusInfo: string[] = [];
    if (results.printer !== null) {
      const s = results.printer;
      if (s & 0x08) statusInfo.push("⚠️ Drawer open");
      if (s & 0x20) statusInfo.push("⚠️ Offline");
    }
    if (results.error !== null) {
      const s = results.error;
      if (s & 0x08) statusInfo.push("❌ Auto-cutter error");
      if (s & 0x20) statusInfo.push("❌ Unrecoverable error");
      if (s & 0x40) statusInfo.push("❌ Auto-recoverable error");
    }
    if (results.paper !== null) {
      const s = results.paper;
      if (s & 0x0c) statusInfo.push("⚠️ Paper near end");
      if (s & 0x60) statusInfo.push("❌ Paper end");
    }
    
    if (statusInfo.length === 0) {
      statusInfo.push("✅ All OK");
    }
    
    return {
      test: "status",
      passed: true,
      details: statusInfo.join(", "),
      data: { ...results, paperStatus: paperStatus ? paperStatus[0] : null }
    };
  } catch (error) {
    return {
      test: "status",
      passed: false,
      details: `Status query failed: ${error instanceof Error ? error.message : error}`
    };
  }
}

async function testBufferLimits(): Promise<DiagnosticResult> {
  console.log("\n📦 Testing buffer limits...");
  console.log("This test sends increasingly large data chunks to find the limit.");
  
  try {
    // Create a simple test pattern (horizontal line)
    const testSizes = [1000, 5000, 10000, 25000, 50000, 100000, 200000];
    const results: { size: number; success: boolean; time: number }[] = [];
    
    for (const size of testSizes) {
      console.log(`  Testing ${size} bytes...`);
      
      const conn = await connectPrinter();
      
      // Initialize
      conn.write(new Uint8Array([ESC, 0x40]));
      await sleep(100);
      
      // Calculate dimensions for this data size
      const widthBytes = Math.ceil(PRINTER_WIDTH_PX / 8);
      const height = Math.floor(size / widthBytes);
      const actualSize = widthBytes * height;
      
      // Create test pattern (checkerboard for visibility)
      const data = new Uint8Array(actualSize);
      for (let i = 0; i < actualSize; i++) {
        data[i] = (Math.floor(i / widthBytes) % 16 < 8) ? 0xaa : 0x55;
      }
      
      // Send as single GS v 0 command
      const header = new Uint8Array([
        GS, 0x76, 0x30, 0x00,
        widthBytes & 0xff,
        (widthBytes >> 8) & 0xff,
        height & 0xff,
        (height >> 8) & 0xff
      ]);
      
      const startTime = Date.now();
      
      conn.write(header);
      conn.write(data);
      
      // Wait for printing to complete
      await sleep(Math.max(500, size / 10)); // Rough estimate
      
      // Try to get status
      conn.write(new Uint8Array([DLE, 0x04, 1]));
      const status = await conn.readWithTimeout(500);
      
      const elapsed = Date.now() - startTime;
      const success = status !== null && (status[0] & 0x20) === 0; // Not offline
      
      results.push({ size: actualSize, success, time: elapsed });
      
      // Feed and cut to separate tests
      conn.write(new Uint8Array([ESC, 0x64, 3])); // Feed 3 lines
      conn.write(new Uint8Array([GS, 0x56, 0x41, 0x00])); // Cut
      
      await sleep(500);
      conn.close();
      
      if (!success) {
        console.log(`  ❌ Failed at ${actualSize} bytes`);
        break;
      } else {
        console.log(`  ✅ ${actualSize} bytes OK (${elapsed}ms)`);
      }
    }
    
    const maxSuccessful = results.filter(r => r.success).pop();
    const firstFailed = results.find(r => !r.success);
    
    return {
      test: "buffer",
      passed: maxSuccessful !== undefined,
      details: maxSuccessful 
        ? `Max successful: ${maxSuccessful.size} bytes (~${(maxSuccessful.size / 1024).toFixed(1)} KB)${firstFailed ? `, failed at ${firstFailed.size} bytes` : ''}`
        : "All tests failed",
      data: { results, recommended: maxSuccessful?.size }
    };
  } catch (error) {
    return {
      test: "buffer",
      passed: false,
      details: `Buffer test failed: ${error instanceof Error ? error.message : error}`
    };
  }
}

async function testTiming(): Promise<DiagnosticResult> {
  console.log("\n⏱️ Testing optimal timing between chunks...");
  
  try {
    // Create a test image pattern
    const widthBytes = Math.ceil(PRINTER_WIDTH_PX / 8);
    const chunkHeight = 64;
    const totalChunks = 10;
    
    const delays = [0, 10, 25, 50, 100, 200];
    const timingResults: { delay: number; totalTime: number; success: boolean }[] = [];
    
    for (const delay of delays) {
      console.log(`  Testing delay=${delay}ms...`);
      
      const conn = await connectPrinter();
      
      conn.write(new Uint8Array([ESC, 0x40]));
      await sleep(100);
      
      const startTime = Date.now();
      let success = true;
      
      for (let chunk = 0; chunk < totalChunks; chunk++) {
        // Simple alternating pattern
        const data = new Uint8Array(widthBytes * chunkHeight);
        for (let i = 0; i < data.length; i++) {
          data[i] = (chunk % 2) ? 0xaa : 0x55;
        }
        
        const header = new Uint8Array([
          GS, 0x76, 0x30, 0x00,
          widthBytes & 0xff, 0,
          chunkHeight & 0xff, 0
        ]);
        
        conn.write(header);
        conn.write(data);
        
        if (delay > 0) {
          await sleep(delay);
        }
      }
      
      const totalTime = Date.now() - startTime;
      
      // Check status
      conn.write(new Uint8Array([DLE, 0x04, 1]));
      const status = await conn.readWithTimeout(500);
      
      if (status && (status[0] & 0x20)) {
        success = false;
      }
      
      // Clean up
      conn.write(new Uint8Array([ESC, 0x64, 2]));
      conn.write(new Uint8Array([GS, 0x56, 0x41, 0x00]));
      await sleep(300);
      
      conn.close();
      
      timingResults.push({ delay, totalTime, success });
      console.log(`  ${success ? '✅' : '❌'} delay=${delay}ms, total=${totalTime}ms`);
      
      await sleep(500); // Between tests
    }
    
    const successfulDelays = timingResults.filter(r => r.success);
    const optimal = successfulDelays.length > 0 
      ? successfulDelays.sort((a, b) => a.totalTime - b.totalTime)[0]
      : null;
    
    return {
      test: "timing",
      passed: optimal !== null,
      details: optimal 
        ? `Optimal delay: ${optimal.delay}ms (${optimal.totalTime}ms total for ${totalChunks} chunks)`
        : "No successful delays found",
      data: { results: timingResults, optimal: optimal?.delay }
    };
  } catch (error) {
    return {
      test: "timing",
      passed: false,
      details: `Timing test failed: ${error instanceof Error ? error.message : error}`
    };
  }
}

async function testImageProcessing(): Promise<DiagnosticResult> {
  console.log("\n🖼️ Testing image processing capabilities...");
  
  try {
    // Check if test image exists
    const testImagePath = "print_1768816470134_2woito.png";
    const testFile = Bun.file(testImagePath);
    
    if (!await testFile.exists()) {
      return {
        test: "image",
        passed: true,
        details: "Test image not found, skipping (this is OK)"
      };
    }
    
    const imageBuffer = await testFile.arrayBuffer();
    
    // Process with sharp
    const startTime = Date.now();
    
    const { data, info } = await sharp(imageBuffer)
      .resize(PRINTER_WIDTH_PX, null)
      .grayscale()
      .raw()
      .toBuffer({ resolveWithObject: true });
    
    const processTime = Date.now() - startTime;
    
    // Calculate expected data size
    const widthBytes = Math.ceil(info.width / 8);
    const expectedRasterSize = widthBytes * info.height;
    const originalSize = Buffer.byteLength(Buffer.from(imageBuffer));
    
    return {
      test: "image",
      passed: true,
      details: `Original: ${(originalSize/1024).toFixed(1)}KB → Raster: ${(expectedRasterSize/1024).toFixed(1)}KB (${info.width}x${info.height}) in ${processTime}ms`,
      data: {
        originalSize,
        processedSize: data.length,
        expectedRasterSize,
        dimensions: { width: info.width, height: info.height },
        processTime
      }
    };
  } catch (error) {
    return {
      test: "image",
      passed: false,
      details: `Image processing failed: ${error instanceof Error ? error.message : error}`
    };
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// MAIN
// ═══════════════════════════════════════════════════════════════════════════════

async function runDiagnostics(tests?: string[]) {
  console.log(`
╔══════════════════════════════════════════════════════════════════════════════╗
║                    RONGTA RP330 DIAGNOSTICS                                  ║
║                    Printer: ${PRINTER_IP}:${PRINTER_PORT}                                     ║
╚══════════════════════════════════════════════════════════════════════════════╝
`);

  const allTests = ["connection", "status", "image", "buffer", "timing"];
  const testsToRun = tests && tests.length > 0 ? tests : allTests;
  
  const results: DiagnosticResult[] = [];
  
  for (const test of testsToRun) {
    let result: DiagnosticResult;
    
    switch (test) {
      case "connection":
        result = await testConnection();
        break;
      case "status":
        result = await testStatus();
        break;
      case "buffer":
        result = await testBufferLimits();
        break;
      case "timing":
        result = await testTiming();
        break;
      case "image":
        result = await testImageProcessing();
        break;
      default:
        console.log(`Unknown test: ${test}`);
        continue;
    }
    
    results.push(result);
    console.log(`\n${result.passed ? '✅' : '❌'} ${result.test.toUpperCase()}: ${result.details}`);
    
    if (result.data) {
      console.log("   Data:", JSON.stringify(result.data, null, 2).split('\n').map(l => '   ' + l).join('\n'));
    }
  }
  
  // Summary
  console.log(`
╔══════════════════════════════════════════════════════════════════════════════╗
║                           DIAGNOSTIC SUMMARY                                 ║
╚══════════════════════════════════════════════════════════════════════════════╝
`);
  
  const passed = results.filter(r => r.passed).length;
  const total = results.length;
  
  console.log(`Tests passed: ${passed}/${total}`);
  console.log("");
  
  for (const r of results) {
    console.log(`  ${r.passed ? '✅' : '❌'} ${r.test.padEnd(12)} ${r.details}`);
  }
  
  // Recommendations based on results
  console.log("\n📋 RECOMMENDATIONS:");
  
  const bufferResult = results.find(r => r.test === "buffer");
  const timingResult = results.find(r => r.test === "timing");
  
  if (bufferResult?.data?.recommended) {
    const chunkSize = bufferResult.data.recommended;
    const chunkHeight = Math.floor(chunkSize / Math.ceil(PRINTER_WIDTH_PX / 8));
    console.log(`  • Max chunk size: ~${(chunkSize/1024).toFixed(1)}KB (${chunkHeight} lines at ${PRINTER_WIDTH_PX}px width)`);
  }
  
  if (timingResult?.data?.optimal !== undefined) {
    console.log(`  • Optimal delay between chunks: ${timingResult.data.optimal}ms`);
  }
  
  console.log(`
  • For large images (>50KB), use chunked methods: /print-image-1, /print-image-5, /print-image-6
  • If images cut off, try:
    - Reduce chunkHeight (e.g., ?chunkHeight=32)
    - Increase delay (e.g., ?delay=100)
    - Use method 5 with lower bps (e.g., ?bps=2048)
  • If quality is poor, try method 7 with Floyd-Steinberg dithering
`);
}

// Parse args and run
const args = process.argv.slice(2);
const tests = args.length > 0 ? (args[0] === "all" ? undefined : args) : undefined;

runDiagnostics(tests).catch(console.error);
