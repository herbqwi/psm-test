# Rongta RP330 Print Server

A high-performance print server with **12 different printing methods** designed to reliably print large images on Rongta RP330 (and similar ESC/POS) thermal printers.

## The Problem

Thermal printers like the Rongta RP330 have limited buffers (~64KB-256KB). When sending large images (100KB+) in a single command, the buffer overflows and:
- Only the first part of the image prints
- The printer may hang or produce garbage output
- Printing becomes unreliable

## The Solution

This server implements **12 different printing strategies**, each using different ESC/POS commands, chunk sizes, and timing to find what works best for your specific printer and network setup.

## Quick Start

```bash
# Install dependencies
bun install

# Start the server
bun run start

# Test with the sample image
curl "http://localhost:3006/test/1?file=./print_1768816470134_2woito.png"
```

## Printing Methods

| Method | Endpoint | Description | Best For |
|--------|----------|-------------|----------|
| **1** ⭐ | `/print-image-1` | Chunked GS v 0 with 24-line strips | **Recommended default** |
| 2 | `/print-image-2` | ESC * Bit Image Mode (Column Format) | Alternative protocol |
| 3 | `/print-image-3` | GS ( L Graphics Command | Newer printers |
| 4 | `/print-image-4` | Ultra-Small 8-line Chunks | Very large images |
| 5 | `/print-image-5` | Single Row at a Time | Maximum compatibility |
| 6 | `/print-image-6` | Node.js net with Flow Control | Network issues |
| 7 | `/print-image-7` | Optimized 64-line Chunks | Fast printing |
| 8 | `/print-image-8` | Hybrid Approach | Auto-tuned delays |
| **9** ⭐ | `/print-image-9` | Adaptive Chunk Size | **Auto-adjusts to image size** |
| 10 | `/print-image-10` | Double-Buffered Pre-built | Consistent timing |
| **11** ⭐ | `/print-image-11` | Micro-Batch with ACK Simulation | **Safest for large images** |
| 12 | `/print-image-12` | Page Mode Approach | Memory-based printing |

### Recommended Testing Order

1. **Method 1** - Try this first (best balance of speed and reliability)
2. **Method 9** - Auto-adjusts chunk size based on image size
3. **Method 11** - Most conservative, very safe for large images
4. **Method 4** - If above fail, try ultra-small chunks
5. **Method 5** - Last resort, single row at a time

## API Endpoints

### Print Image

```bash
# Using specific method
curl -X POST http://localhost:3006/print-image-1 \
  -H "Content-Type: image/png" \
  --data-binary @receipt.png

# Default method (uses Method 1)
curl -X POST http://localhost:3006/print-image \
  -H "Content-Type: image/png" \
  --data-binary @receipt.png

# With form data
curl -X POST http://localhost:3006/print-image-1 \
  -F "image=@receipt.png"
```

### Test with Local File

```bash
# Test specific method
curl "http://localhost:3006/test/1?file=./print_1768816470134_2woito.png"
curl "http://localhost:3006/test/9?file=./receipt.png"

# Get image info without printing
curl "http://localhost:3006/image-info?file=./print_1768816470134_2woito.png"
```

### Batch Test Multiple Methods

```bash
# Test methods 1, 9, and 11 in sequence (5 second delay between)
curl "http://localhost:3006/test-all?methods=1,9,11&file=./receipt.png&delay=5000"
```

### List Available Methods

```bash
curl http://localhost:3006/methods
```

### Health Check

```bash
curl http://localhost:3006/health
```

## Configuration

Edit the constants in `src/index.ts`:

```typescript
const PRINTER_IP = "192.168.1.30";    // Your printer's IP
const PRINTER_PORT = 9100;             // Standard ESC/POS port
const PRINTER_WIDTH_PX = 576;          // 576 for 80mm, 384 for 58mm
const HTTP_PORT = 3006;                // Server port
```

## Image Processing

All methods include:

1. **Resize** to printer width (576px for 80mm paper)
2. **Sharpen** for better thermal output
3. **Gamma correction** for proper contrast
4. **Dithering** options:
   - Atkinson (default) - better gradients
   - Floyd-Steinberg - classic dithering
   - Threshold - simple black/white

## Technical Details

### ESC/POS Commands Used

| Command | Hex | Description |
|---------|-----|-------------|
| ESC @ | `1B 40` | Initialize printer |
| GS v 0 | `1D 76 30` | Raster bit image |
| ESC * | `1B 2A` | Bit image column mode |
| GS ( L | `1D 28 4C` | Graphics command |
| ESC L | `1B 4C` | Enter page mode |
| ESC d | `1B 64` | Feed lines |
| GS V | `1D 56` | Cut paper |

### Buffer Management

The key to reliable printing is **not overwhelming the buffer**:

- Small chunks (8-64 lines) prevent overflow
- Delays between chunks let buffer drain
- Adaptive sizing adjusts to image size

### Rongta RP330 Specs

- Print width: 72mm (576 dots at 203 DPI)
- Buffer: ~64KB-1MB depending on mode
- Protocol: ESC/POS compatible
- Connection: TCP port 9100

## Troubleshooting

### Only first part prints

Your image is too large for the buffer. Try:
1. Method 4 (8-line chunks)
2. Method 11 (micro-batch)
3. Method 5 (single row)

### Image prints inverted

The dithering threshold may need adjustment. Check that black pixels are being burned (bit = 1) and white pixels are not (bit = 0).

### Printer hangs

The connection may be timing out. Try:
1. Method 6 (Node.js net with drain handling)
2. Increase delays in other methods
3. Check network stability

### Poor quality

Try different dithering:
- Method 7 uses Floyd-Steinberg
- Method 11 uses simple threshold

## License

MIT
