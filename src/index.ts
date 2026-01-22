/**
 * ESC/POS Print Server with Multiple Printing Strategies
 * 
 * This server provides multiple endpoints for testing different
 * printing approaches with the Rongta RP-330 (and other ESC/POS) printers.
 * 
 * Each strategy uses a different method to handle large images,
 * addressing common issues like buffer overflow, timing, and
 * flow control.
 */

import { serve, file } from "bun";
import { printStrategy1, printStrategy1Alt } from "./strategies/strategy-1-chunked-gsv0";
import { printStrategy2 } from "./strategies/strategy-2-esc-star";
import { printStrategy3, printStrategy3Alt } from "./strategies/strategy-3-escpos-lib";
import { printStrategy4 } from "./strategies/strategy-4-esc-pos-encoder";
import { printStrategy5, printStrategy5Ultra } from "./strategies/strategy-5-row-by-row";
import { printStrategy6 } from "./strategies/strategy-6-downloaded-graphics";
import { printStrategy7 } from "./strategies/strategy-7-column-format";
import { getImageInfo, PRINTER_WIDTH_PX } from "./utils/image-processing";
import { DEFAULT_CONFIG } from "./utils/printer-connection";

// Configuration
const PORT = 3000;
const PRINTER_IP = process.env.PRINTER_IP || DEFAULT_CONFIG.ip;
const PRINTER_PORT = parseInt(process.env.PRINTER_PORT || String(DEFAULT_CONFIG.port));

const printerConfig = {
  ip: PRINTER_IP,
  port: PRINTER_PORT,
};

console.log("🖨️  ESC/POS Print Server with Multiple Strategies");
console.log("================================================");
console.log(`Printer: ${PRINTER_IP}:${PRINTER_PORT}`);
console.log(`Server: http://localhost:${PORT}`);
console.log("");
console.log("Available endpoints:");
console.log("  POST /print-image-1  - Chunked GS v 0 (strips)");
console.log("  POST /print-image-1a - Chunked GS v 0 (single command, chunked transmission)");
console.log("  POST /print-image-2  - ESC * bit image (line by line)");
console.log("  POST /print-image-3  - escpos npm library");
console.log("  POST /print-image-3a - escpos with manual bitmap");
console.log("  POST /print-image-4  - Custom encoder with dithering options");
console.log("  POST /print-image-5  - Row-by-row with aggressive flow control");
console.log("  POST /print-image-5u - Ultra-conservative (single row at a time)");
console.log("  POST /print-image-6  - Downloaded graphics (GS ( L)");
console.log("  POST /print-image-7  - Column format / Micro-chunked");
console.log("");
console.log("  GET  /health         - Server health check");
console.log("  GET  /info/:filename - Get image info");
console.log("================================================");
console.log("");

interface PrintResult {
  success: boolean;
  strategy: string;
  duration: number;
  [key: string]: any;
}

async function handlePrintRequest(
  req: Request,
  strategy: string,
  printFn: (imagePath: string) => Promise<any>
): Promise<Response> {
  const startTime = Date.now();
  
  try {
    // Get image path from body
    let imagePath: string;
    
    const contentType = req.headers.get("content-type") || "";
    
    if (contentType.includes("application/json")) {
      const body = await req.json() as { imagePath?: string };
      imagePath = body.imagePath || "";
    } else if (contentType.includes("multipart/form-data")) {
      const formData = await req.formData();
      const imageFile = formData.get("image") as File | null;
      
      if (imageFile) {
        // Save to temp file
        imagePath = `/tmp/print_${Date.now()}.png`;
        await Bun.write(imagePath, imageFile);
      } else {
        imagePath = formData.get("imagePath") as string || "";
      }
    } else {
      // Try to read as text (path)
      imagePath = await req.text();
    }
    
    if (!imagePath) {
      return Response.json({
        success: false,
        error: "No image path provided. Send JSON with {imagePath: '...'} or form data with 'image' or 'imagePath'"
      }, { status: 400 });
    }
    
    // Check if file exists
    const imageFile = file(imagePath);
    if (!(await imageFile.exists())) {
      return Response.json({
        success: false,
        error: `File not found: ${imagePath}`
      }, { status: 404 });
    }
    
    console.log(`\n📨 Received print request for strategy: ${strategy}`);
    console.log(`   Image: ${imagePath}`);
    
    // Get image info
    const imageInfo = await getImageInfo(imagePath);
    console.log(`   Size: ${imageInfo.width}x${imageInfo.height} pixels, ${Math.round(imageInfo.fileSize / 1024)}KB`);
    
    // Execute print
    const result = await printFn(imagePath);
    const duration = Date.now() - startTime;
    
    const response: PrintResult = {
      success: true,
      strategy,
      duration,
      imageInfo,
      ...result,
    };
    
    console.log(`✅ Print completed in ${duration}ms`);
    
    return Response.json(response);
  } catch (error) {
    const duration = Date.now() - startTime;
    const errorMessage = error instanceof Error ? error.message : String(error);
    
    console.error(`❌ Print failed: ${errorMessage}`);
    
    return Response.json({
      success: false,
      strategy,
      duration,
      error: errorMessage,
    }, { status: 500 });
  }
}

// Create server
serve({
  port: PORT,
  
  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;
    const method = req.method;
    
    // Health check
    if (path === "/health" && method === "GET") {
      return Response.json({
        status: "ok",
        printer: { ip: PRINTER_IP, port: PRINTER_PORT },
        printerWidth: PRINTER_WIDTH_PX,
      });
    }
    
    // Image info
    if (path.startsWith("/info/") && method === "GET") {
      const filename = path.slice(6);
      try {
        const info = await getImageInfo(filename);
        return Response.json({ success: true, ...info });
      } catch (error) {
        return Response.json({
          success: false,
          error: error instanceof Error ? error.message : String(error)
        }, { status: 404 });
      }
    }
    
    // Print endpoints (POST only)
    if (method !== "POST") {
      return Response.json({
        error: "Method not allowed. Use POST for print endpoints."
      }, { status: 405 });
    }
    
    switch (path) {
      case "/print-image-1":
        return handlePrintRequest(req, "1-chunked-gsv0", (p) =>
          printStrategy1(p, { printerConfig })
        );
      
      case "/print-image-1a":
        return handlePrintRequest(req, "1a-chunked-gsv0-alt", (p) =>
          printStrategy1Alt(p, { printerConfig })
        );
      
      case "/print-image-2":
        return handlePrintRequest(req, "2-esc-star", (p) =>
          printStrategy2(p, { printerConfig })
        );
      
      case "/print-image-3":
        return handlePrintRequest(req, "3-escpos-lib", (p) =>
          printStrategy3(p, { printerConfig })
        );
      
      case "/print-image-3a":
        return handlePrintRequest(req, "3a-escpos-manual", (p) =>
          printStrategy3Alt(p, { printerConfig })
        );
      
      case "/print-image-4":
        return handlePrintRequest(req, "4-custom-encoder", (p) =>
          printStrategy4(p, { printerConfig })
        );
      
      case "/print-image-5":
        return handlePrintRequest(req, "5-row-by-row", (p) =>
          printStrategy5(p, { printerConfig })
        );
      
      case "/print-image-5u":
        return handlePrintRequest(req, "5u-ultra-conservative", (p) =>
          printStrategy5Ultra(p, { printerConfig })
        );
      
      case "/print-image-6":
        return handlePrintRequest(req, "6-downloaded-graphics", (p) =>
          printStrategy6(p, { printerConfig })
        );
      
      case "/print-image-7":
        return handlePrintRequest(req, "7-column-format", (p) =>
          printStrategy7(p, { printerConfig })
        );
      
      default:
        return Response.json({
          error: `Unknown endpoint: ${path}`,
          availableEndpoints: [
            "/print-image-1", "/print-image-1a",
            "/print-image-2",
            "/print-image-3", "/print-image-3a",
            "/print-image-4",
            "/print-image-5", "/print-image-5u",
            "/print-image-6",
            "/print-image-7",
            "/health",
            "/info/:filename",
          ]
        }, { status: 404 });
    }
  },
});

console.log(`🚀 Server running on http://localhost:${PORT}`);
