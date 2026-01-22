/**
 * Printer Connection Utilities
 * Handles TCP/IP connection to ESC/POS printers with proper flow control
 */

import { connect, type Socket } from "bun";

export interface PrinterConfig {
  ip: string;
  port: number;
  timeout?: number;
}

export const DEFAULT_CONFIG: PrinterConfig = {
  ip: "192.168.1.30",
  port: 9100,
  timeout: 30000, // 30 seconds timeout for large prints
};

// ESC/POS Command Constants
export const ESC_POS = {
  // Initialize printer
  INIT: new Uint8Array([0x1b, 0x40]), // ESC @
  
  // Line feeds
  LF: new Uint8Array([0x0a]), // Line Feed
  FEED_LINES: (n: number) => new Uint8Array([0x1b, 0x64, n]), // ESC d n
  
  // Cut paper
  CUT_FULL: new Uint8Array([0x1d, 0x56, 0x00]), // GS V 0 (full cut)
  CUT_PARTIAL: new Uint8Array([0x1d, 0x56, 0x01]), // GS V 1 (partial cut)
  CUT_WITH_FEED: (n: number) => new Uint8Array([0x1d, 0x56, 0x41, n]), // GS V A n
  
  // Print and feed
  PRINT_FEED: new Uint8Array([0x1b, 0x4a, 0x00]), // ESC J 0
  
  // Status commands
  STATUS_TRANSMIT: new Uint8Array([0x10, 0x04, 0x01]), // DLE EOT 1
  
  // Select print mode
  PRINT_MODE: (mode: number) => new Uint8Array([0x1b, 0x21, mode]), // ESC ! n
  
  // Set line spacing
  LINE_SPACING: (n: number) => new Uint8Array([0x1b, 0x33, n]), // ESC 3 n
  DEFAULT_LINE_SPACING: new Uint8Array([0x1b, 0x32]), // ESC 2
};

/**
 * Create GS v 0 raster bit image command header
 * Used for printing bitmaps
 */
export function createGSv0Header(
  widthBytes: number,
  height: number,
  mode: number = 0
): Uint8Array {
  return new Uint8Array([
    0x1d, 0x76, 0x30, mode, // GS v 0 m
    widthBytes & 0xff,
    (widthBytes >> 8) & 0xff, // xL xH (width in bytes)
    height & 0xff,
    (height >> 8) & 0xff, // yL yH (height in dots)
  ]);
}

/**
 * Create ESC * bit image command header
 * Alternative command for printing bitmaps line by line
 */
export function createESCStarHeader(
  mode: number,
  dotsPerLine: number
): Uint8Array {
  return new Uint8Array([
    0x1b, 0x2a, mode, // ESC * m
    dotsPerLine & 0xff,
    (dotsPerLine >> 8) & 0xff, // nL nH
  ]);
}

/**
 * Create GS ( L graphics command for storing graphics
 * More advanced command with better large image support
 */
export function createGSLStoreHeader(
  widthBytes: number,
  height: number
): Uint8Array {
  // Calculate data length
  const dataLen = widthBytes * height + 10;
  return new Uint8Array([
    0x1d, 0x28, 0x4c, // GS ( L
    dataLen & 0xff,
    (dataLen >> 8) & 0xff, // pL pH
    0x30, // m (fn = 48)
    0x70, // fn
    0x30, // a
    0x01, // bx
    0x01, // by
    0x31, // c (color)
    widthBytes & 0xff,
    (widthBytes >> 8) & 0xff, // xL xH
    height & 0xff,
    (height >> 8) & 0xff, // yL yH
  ]);
}

/**
 * Create GS ( L print stored graphics command
 */
export function createGSLPrintCommand(): Uint8Array {
  return new Uint8Array([
    0x1d, 0x28, 0x4c,
    0x02, 0x00, // pL pH
    0x30, // m
    0x32, // fn (print)
  ]);
}

export class PrinterConnection {
  private socket: Socket<undefined> | null = null;
  private config: PrinterConfig;
  private writeQueue: Uint8Array[] = [];
  private isWriting = false;

  constructor(config: Partial<PrinterConfig> = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  /**
   * Connect to the printer
   */
  async connect(): Promise<void> {
    return new Promise(async (resolve, reject) => {
      const timeoutId = setTimeout(() => {
        reject(new Error(`Connection timeout after ${this.config.timeout}ms`));
      }, this.config.timeout);

      try {
        this.socket = await connect({
          hostname: this.config.ip,
          port: this.config.port,
          socket: {
            data: () => {},
            error: (_, error) => {
              clearTimeout(timeoutId);
              reject(error);
            },
            close: () => {},
            open: () => {
              clearTimeout(timeoutId);
              resolve();
            },
          },
        });
      } catch (error) {
        clearTimeout(timeoutId);
        reject(error);
      }
    });
  }

  /**
   * Write data to printer with optional delay after
   */
  async write(data: Uint8Array, delayAfter: number = 0): Promise<void> {
    if (!this.socket) {
      throw new Error("Not connected to printer");
    }

    this.socket.write(data);

    if (delayAfter > 0) {
      await this.delay(delayAfter);
    }
  }

  /**
   * Write data in chunks with delay between chunks
   * Critical for large data to avoid buffer overflow
   */
  async writeChunked(
    data: Uint8Array,
    chunkSize: number = 4096,
    delayBetweenChunks: number = 10
  ): Promise<void> {
    for (let i = 0; i < data.length; i += chunkSize) {
      const chunk = data.subarray(i, Math.min(i + chunkSize, data.length));
      await this.write(chunk);
      
      if (i + chunkSize < data.length && delayBetweenChunks > 0) {
        await this.delay(delayBetweenChunks);
      }
    }
  }

  /**
   * Send initialization command
   */
  async initialize(): Promise<void> {
    await this.write(ESC_POS.INIT, 50);
  }

  /**
   * Send feed and cut commands
   */
  async feedAndCut(feedLines: number = 4): Promise<void> {
    await this.write(ESC_POS.FEED_LINES(feedLines));
    await this.delay(100);
    await this.write(ESC_POS.CUT_WITH_FEED(0));
  }

  /**
   * Close connection with optional drain wait
   */
  async close(drainTime: number = 2000): Promise<void> {
    if (drainTime > 0) {
      await this.delay(drainTime);
    }
    
    if (this.socket) {
      this.socket.end();
      this.socket = null;
    }
  }

  /**
   * Flush any pending data (wait for buffer to empty)
   */
  async flush(waitTime: number = 500): Promise<void> {
    await this.delay(waitTime);
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Check if connected
   */
  isConnected(): boolean {
    return this.socket !== null;
  }
}

/**
 * Execute a print job with automatic connection management
 */
export async function withPrinter<T>(
  printFn: (printer: PrinterConnection) => Promise<T>,
  config?: Partial<PrinterConfig>
): Promise<T> {
  const printer = new PrinterConnection(config);
  
  try {
    console.log(`🔌 Connecting to printer at ${config?.ip || DEFAULT_CONFIG.ip}...`);
    await printer.connect();
    console.log("✅ Connected");
    
    await printer.initialize();
    
    const result = await printFn(printer);
    
    await printer.feedAndCut();
    await printer.close();
    
    console.log("✅ Print job completed");
    return result;
  } catch (error) {
    console.error("❌ Print error:", error);
    try {
      await printer.close(0);
    } catch {}
    throw error;
  }
}
