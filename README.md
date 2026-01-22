# ESC/POS Print Server - Multiple Strategies for Rongta RP-330

This server provides **7 different printing strategies** for testing and finding the best approach to print large images on ESC/POS thermal printers like the **Rongta RP-330**.

## The Problem

When printing large receipt images (>100KB) to ESC/POS printers, common issues include:
- **Buffer overflow**: Printer can't keep up with data transmission
- **Partial prints**: Image cuts off partway through
- **Corrupted output**: Garbled or missing sections
- **Timing issues**: Connection closes before print completes

## The Solution

We've implemented **7 different strategies**, each using a different approach to handle these issues. Test each one to find what works best for your printer.

## Printer Specifications (Rongta RP-330)

| Specification | Value |
|--------------|-------|
| Print width | 72mm (576 dots at 203 DPI) |
| Resolution | 203 DPI (8 dots/mm) |
| Buffer size | 1MB (page mode) |
| Connection | USB, Serial, Ethernet |
| Dot density | 576 or 384 dots/line |

## Quick Start

```bash
# Install dependencies
bun install

# Start the HTTP server
bun run start

# Or test a specific strategy directly
bun run src/test-print.ts 1 ./print_1768816470134_2woito.png
```

## Strategies Overview

| # | Strategy | Description | Best For |
|---|----------|-------------|----------|
| **1** | Chunked GS v 0 | Splits image into horizontal strips | Large images, reliable |
| **1a** | Chunked GS v 0 (Alt) | Single command, chunked transmission | Moderate images |
| **2** | ESC * Bit Image | Line-by-line printing (24-dot bands) | Maximum compatibility |
| **3** | escpos Library | Uses mature npm library | Easy integration |
| **3a** | escpos Manual | Library with manual bitmap | More control |
| **4** | Custom Encoder | Custom encoder with dithering options | Fine-tuned control |
| **5** | Row-by-Row | Aggressive flow control (64-row batches) | Large images |
| **5u** | Ultra Conservative | Single row at a time | Problem printers |
| **6** | Downloaded Graphics | GS ( L - stores in printer memory | Advanced printers |
| **7** | Micro-Chunked | Very small chunks (32 rows) | Troublesome connections |

## HTTP API

### Endpoints

```
POST /print-image-1   - Chunked GS v 0 (strips)
POST /print-image-1a  - Chunked GS v 0 (single command)
POST /print-image-2   - ESC * bit image (line by line)
POST /print-image-3   - escpos npm library
POST /print-image-3a  - escpos with manual bitmap
POST /print-image-4   - Custom encoder with dithering
POST /print-image-5   - Row-by-row (64-row batches)
POST /print-image-5u  - Ultra-conservative (single row)
POST /print-image-6   - Downloaded graphics (GS ( L)
POST /print-image-7   - Column format / Micro-chunked

GET  /health          - Server health check
GET  /info/:filename  - Get image info
```

### Usage

```bash
# With JSON body
curl -X POST http://localhost:3000/print-image-1 \
  -H "Content-Type: application/json" \
  -d '{"imagePath": "./print_1768816470134_2woito.png"}'

# With form data
curl -X POST http://localhost:3000/print-image-1 \
  -F "imagePath=./print_1768816470134_2woito.png"

# Health check
curl http://localhost:3000/health
```

### Response

```json
{
  "success": true,
  "strategy": "1-chunked-gsv0",
  "duration": 3542,
  "imageInfo": {
    "width": 576,
    "height": 1200,
    "fileSize": 125000
  },
  "stripCount": 5,
  "totalBytes": 87264
}
```

## Command Line Testing

```bash
# Test strategy 1
bun run src/test-print.ts 1

# Test strategy 5 with custom image
bun run src/test-print.ts 5 ./my-receipt.png

# Test ALL strategies sequentially
bun run src/test-print.ts all ./print_1768816470134_2woito.png

# Show help
bun run src/test-print.ts --help
```

## Configuration

### Environment Variables

```bash
PRINTER_IP=192.168.1.30    # Printer IP address (default: 192.168.1.30)
PRINTER_PORT=9100          # Printer port (default: 9100)
```

### Example

```bash
PRINTER_IP=192.168.1.100 bun run start
PRINTER_IP=192.168.1.100 bun run src/test-print.ts 1
```

## Strategy Details

### Strategy 1: Chunked GS v 0 (Recommended Start)

Splits the image into horizontal strips (default 256 rows) and sends each with its own GS v 0 command. Adds delays between strips to prevent buffer overflow.

**Parameters:**
- `stripHeight`: 256 (rows per strip)
- `delayBetweenStrips`: 100ms
- `chunkSize`: 4096 bytes

### Strategy 2: ESC * Bit Image

Uses the classic ESC * command to print in 24-dot high bands. Very compatible but slower.

**Parameters:**
- `mode`: "24-dot-single" (or "8-dot-single", "8-dot-double", "24-dot-double")
- `delayPerBand`: 20ms

### Strategy 3: escpos Library

Uses the popular `escpos` npm library which handles many printer quirks internally.

**Parameters:**
- `density`: "d24" (or "s8", "d8", "s24")

### Strategy 4: Custom Encoder

Full control over encoding with multiple dithering options.

**Parameters:**
- `ditheringMethod`: "atkinson" (or "floyd-steinberg", "bayer", "threshold")
- `chunkSize`: 2048 bytes
- `delayBetweenChunks`: 15ms

### Strategy 5: Row-by-Row

Sends image in batches of rows with configurable delays.

**Parameters:**
- `rowBatchSize`: 64 rows (or 1 for ultra-conservative)
- `delayPerBatch`: 50ms

### Strategy 6: Downloaded Graphics

Uses GS ( L to store graphics in printer memory before printing. Separates data transfer from printing.

**Note:** May not be supported on all printers.

### Strategy 7: Micro-Chunked

Sends very small chunks (32 rows) for maximum compatibility with problematic connections.

## Troubleshooting

### Image cuts off partway

1. Try **Strategy 5** (row-by-row) with increased delays
2. Try **Strategy 5u** (ultra-conservative)
3. Reduce `stripHeight` in Strategy 1

### Garbled output

1. Check image width is exactly 576 pixels
2. Try different dithering methods in Strategy 4
3. Ensure printer is initialized (ESC @)

### Connection issues

1. Verify printer IP and port
2. Check network connectivity: `ping 192.168.1.30`
3. Try longer timeout values

### Slow printing

1. Use Strategy 1 or 4 with larger chunk sizes
2. Reduce delays if printer can handle it
3. Check network speed

## Technical Details

### ESC/POS Commands Used

| Command | Description |
|---------|-------------|
| `ESC @` | Initialize printer |
| `GS v 0` | Print raster bit image |
| `ESC *` | Print bit image (column format) |
| `GS ( L` | Define/print downloaded graphics |
| `GS * / GS /` | Define/print downloadable bit image |
| `ESC d` | Feed n lines |
| `GS V` | Cut paper |

### Image Processing

1. **Resize**: Scale to 576 pixels wide (72mm at 203 DPI)
2. **Grayscale**: Convert to grayscale
3. **Sharpen**: Apply sharpening for clarity
4. **Gamma correction**: Adjust for thermal printing
5. **Dithering**: Convert to 1-bit using Atkinson/Floyd-Steinberg
6. **Bit packing**: Pack 8 pixels per byte

## Files Structure

```
src/
├── index.ts                          # HTTP server
├── test-print.ts                     # Command-line test script
├── utils/
│   ├── image-processing.ts           # Image processing utilities
│   └── printer-connection.ts         # Printer connection utilities
└── strategies/
    ├── strategy-1-chunked-gsv0.ts    # Chunked GS v 0
    ├── strategy-2-esc-star.ts        # ESC * bit image
    ├── strategy-3-escpos-lib.ts      # escpos library
    ├── strategy-4-esc-pos-encoder.ts # Custom encoder
    ├── strategy-5-row-by-row.ts      # Row-by-row
    ├── strategy-6-downloaded-graphics.ts # Downloaded graphics
    └── strategy-7-column-format.ts   # Column format
```

## Dependencies

- `sharp`: Image processing
- `escpos` + `escpos-network`: ESC/POS library
- `bun`: Runtime

## License

MIT
