# Rongta RP330 Print Server

A high-performance ESC/POS print server optimized for the **Rongta RP330** thermal printer. This server provides **8 different printing methods** to handle large images that would otherwise fail due to buffer overflow issues.

## The Problem

Thermal printers like the RP330 have limited input buffers. When printing large images (>50KB), the standard approach of sending all data at once causes:
- Partial prints (image cuts off mid-way)
- Printer hangs
- Buffer overflow errors
- Corrupted output

## The Solution

This server implements multiple printing strategies, each designed to work around different printer limitations:

| Method | Approach | Best For |
|--------|----------|----------|
| **1** | Chunked GS v 0 with delays | **RECOMMENDED** - Works for most large images |
| **2** | Line-by-line ESC * column mode | Alternative approach, line-by-line |
| **3** | Page mode (1MB buffer) | Very large images using printer's page buffer |
| **4** | GS ( L graphics command | Modern printers with updated firmware |
| **5** | Ultra-safe streaming | Very conservative, for problematic printers |
| **6** | Micro-chunking (1-4 rows) | Most reliable but slowest |
| **7** | Floyd-Steinberg + reduced width | Better quality with smaller data |
| **8** | Packet-sized transmission | Network-optimized chunk sizes |

## Quick Start

```bash
# Install dependencies
bun install

# Start the server
bun run start

# Test printing (in another terminal)
bun run test-print.ts receipt.png 1
```

## API Endpoints

### Health Check
```bash
GET /health
```

### Print Methods

All print endpoints accept POST requests with image data:

```bash
# Method 1: Chunked GS v 0 (RECOMMENDED)
POST /print-image-1?chunkHeight=64&delay=50

# Method 2: Line-by-line ESC *
POST /print-image-2?delay=10

# Method 3: Page mode
POST /print-image-3?chunkHeight=256

# Method 4: GS ( L graphics
POST /print-image-4?chunkHeight=128

# Method 5: Ultra-safe streaming
POST /print-image-5?bps=4096

# Method 6: Micro-chunking
POST /print-image-6?rows=4&delay=20

# Method 7: Floyd-Steinberg optimized
POST /print-image-7?width=512&chunkHeight=48

# Method 8: Packet-sized
POST /print-image-8?packetSize=1024&delay=5
```

### Example Usage

```bash
# Using curl
curl -X POST http://localhost:3006/print-image-1 \
  -H "Content-Type: image/png" \
  --data-binary @receipt.png

# With custom parameters
curl -X POST "http://localhost:3006/print-image-1?chunkHeight=32&delay=100" \
  -H "Content-Type: image/png" \
  --data-binary @large-receipt.png

# Using form data
curl -X POST http://localhost:3006/print-image-1 \
  -F "image=@receipt.png"
```

## Configuration

Edit `src/index.ts` to change printer settings:

```typescript
const PRINTER_IP = "192.168.1.30";    // Your printer's IP
const PRINTER_PORT = 9100;             // ESC/POS port (usually 9100)
const PRINTER_WIDTH_PX = 576;          // 576 for 80mm, 384 for 58mm
```

### Query Parameters

| Parameter | Methods | Default | Description |
|-----------|---------|---------|-------------|
| `chunkHeight` | 1,3,4,7 | 64 | Lines per chunk |
| `delay` | 1,2,6,8 | 50 | Delay between chunks (ms) |
| `bps` | 5 | 4096 | Bytes per second throttle |
| `rows` | 6 | 4 | Rows per micro-chunk |
| `width` | 7 | 512 | Target image width |
| `packetSize` | 8 | 1024 | Network packet size |

## Testing & Diagnostics

### Test All Methods
```bash
# Test a specific method
bun run test-print.ts receipt.png 1

# Test all methods
bun run test-print.ts receipt.png all

# Test methods 1-4
bun run test-print.ts receipt.png 1-4

# With custom options
bun run test-print.ts receipt.png 1 --chunkHeight=32 --delay=100
```

### Run Diagnostics
```bash
# Run all diagnostics
bun run diagnose

# Test specific aspects
bun run diagnose-printer.ts connection
bun run diagnose-printer.ts buffer
bun run diagnose-printer.ts timing
```

The diagnostic tool will:
1. Test connection to printer
2. Query printer status
3. Find maximum buffer size
4. Determine optimal timing between chunks
5. Provide specific recommendations

## CLI Usage

Print directly from command line:

```bash
# Print using method 1
bun run src/index.ts receipt.png 1

# Print using method 5
bun run src/index.ts receipt.png 5
```

## Troubleshooting

### Image cuts off partway through
- **Try**: Lower `chunkHeight` (e.g., `?chunkHeight=32`)
- **Try**: Increase `delay` (e.g., `?delay=100`)
- **Try**: Method 5 with lower `bps` (e.g., `?bps=2048`)
- **Try**: Method 6 (micro-chunking)

### Printer doesn't respond
- Check IP address and port in config
- Ensure printer is on the same network
- Try: `bun run diagnose-printer.ts connection`

### Poor print quality
- **Try**: Method 7 with Floyd-Steinberg dithering
- **Try**: Reduce image width (e.g., `?width=512`)
- Check printer paper and head

### Very slow printing
- **Try**: Increase `chunkHeight` (if stable)
- **Try**: Reduce `delay`
- **Try**: Method 8 with larger `packetSize`

## Technical Details

### Rongta RP330 Specifications
- **Paper width**: 80mm (576 dots) or 58mm (384 dots)
- **Resolution**: 203 DPI
- **Page mode buffer**: ~1MB
- **Interface**: USB, Serial, Ethernet (port 9100)
- **ESC/POS compatible**

### ESC/POS Commands Used

| Command | Description |
|---------|-------------|
| `ESC @` | Initialize printer |
| `GS v 0` | Print raster bit image |
| `ESC *` | Bit image column mode |
| `ESC L` | Enter page mode |
| `GS ( L` | Graphics command (modern) |
| `ESC d n` | Feed n lines |
| `GS V` | Cut paper |

### Image Processing Pipeline

1. **Resize**: Scale to printer width (576px for 80mm)
2. **Sharpen**: Enhance edges for thermal printing
3. **Gamma correction**: Adjust for thermal response
4. **Grayscale**: Convert to single channel
5. **Normalize**: Stretch contrast
6. **Dithering**: Convert to 1-bit (Atkinson or Floyd-Steinberg)
7. **Pack bits**: Convert to ESC/POS format (8 pixels per byte)

### Buffer Management

The key to printing large images is proper chunking:

```
Image Height: 1000 lines
Chunk Height: 64 lines
Total Chunks: 16

For each chunk:
  1. Build GS v 0 header (8 bytes)
  2. Pack chunk data (width_bytes × chunk_height)
  3. Send to printer
  4. Wait (delay_ms)
  5. Repeat
```

## Project Structure

```
anh/
├── src/
│   └── index.ts           # Main server with all print methods
├── test-print.ts          # Test script for all methods
├── diagnose-printer.ts    # Diagnostic tool
├── package.json
├── tsconfig.json
└── README.md
```

## License

MIT
