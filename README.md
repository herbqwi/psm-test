# Bun Print Server for Raspberry Pi

A high-performance print server that runs on a Raspberry Pi to handle print jobs from multiple tablet devices over the local network. The server receives images via HTTP, converts them to ESC/POS raster format, and sends them to thermal printers via TCP.

## Features

- **Automatic Printer Discovery**: Scans network on startup to find thermal printers
- **MAC Address Tracking**: Printers are identified by MAC address, so IP changes are handled automatically
- **Name-Based Access**: Reference printers by friendly names (e.g., `kitchen`, `printer_1`) instead of IPs
- **Fast Image Processing**: Uses `sharp` for efficient image manipulation
- **Persistent Queue**: SQLite-based job queue survives server restarts
- **Retry Logic**: Failed jobs retry up to 3 times with exponential backoff
- **CORS Enabled**: Works with tablet apps and web clients

## Tech Stack

- **Runtime**: [Bun](https://bun.sh) (latest)
- **Image Processing**: [sharp](https://sharp.pixelplumbing.com/)
- **Database**: SQLite via `bun:sqlite`
- **Printer Communication**: TCP sockets via `Bun.connect()` (port 9100)

## Installation

### Prerequisites

- Raspberry Pi with Raspbian/Raspberry Pi OS
- Network-connected thermal printer(s) supporting ESC/POS over TCP port 9100

### Install Bun

```bash
curl -fsSL https://bun.sh/install | bash
source ~/.bashrc
```

### Setup Project

```bash
# Clone or copy the project
cd print-server

# Install dependencies
bun install

# Run the server
bun run src/index.ts
```

On startup, the server will:
1. Scan the network (192.168.1.0/24) for devices on port 9100
2. Get MAC addresses via ARP lookup
3. Register new printers with auto-generated names (`printer_1`, `printer_2`, etc.)
4. Display a table of discovered printers

## API Endpoints

### Printer Management

#### GET /printers

List all registered printers.

**Response:**
```json
{
  "ok": true,
  "count": 2,
  "printers": [
    {
      "name": "printer_1",
      "ip": "192.168.1.50",
      "mac": "AA:BB:CC:DD:EE:01",
      "port": 9100,
      "width": 384,
      "status": "online",
      "lastSeen": 1234567890
    }
  ]
}
```

#### GET /printers/{name}

Get details for a specific printer.

**Example:**
```bash
curl "http://localhost:3006/printers/printer_1"
```

#### PUT /printers/{name}

Rename a printer.

**Request Body:**
```json
{ "name": "kitchen" }
```

**Example:**
```bash
curl -X PUT "http://localhost:3006/printers/printer_1" \
  -H "Content-Type: application/json" \
  -d '{"name": "kitchen"}'
```

#### GET /scan-printers

Trigger a network scan to discover new printers or update IPs.

**Response:**
```json
{
  "ok": true,
  "totalScanned": 254,
  "devicesFound": 2,
  "newPrinters": 1,
  "updatedPrinters": 0,
  "scanTimeMs": 15234,
  "printers": [...]
}
```

### Print Operations

#### POST /print-image

Queue an image for printing.

**Request:**
- Method: `POST`
- Content-Type: `image/png`, `image/jpeg`, or `multipart/form-data`
- Query param: `printer` - Printer name (e.g., `printer_1`, `kitchen`)
- Body: Image data (binary or FormData with `image` field)

**Response:**
```json
{ "ok": true, "jobId": "uuid-string" }
```

**Examples:**
```bash
# Binary body (recommended)
curl -X POST "http://localhost:3006/print-image?printer=printer_1" \
  -H "Content-Type: image/png" \
  --data-binary @receipt.png

# Form data
curl -X POST "http://localhost:3006/print-image?printer=kitchen" \
  -F "image=@receipt.png"
```

### Printer Commands

All commands use the `printer` query parameter with the printer's **name** (not IP).

#### GET /beep

Make the printer beep.

**Query params:**
- `printer` (required): Printer name
- `count` (optional): Number of beeps (1-9, default: 1)
- `duration` (optional): Beep duration in 100ms units (1-9, default: 3)

**Example:**
```bash
curl "http://localhost:3006/beep?printer=printer_1&count=3&duration=3"
```

#### GET /feed

Feed paper.

**Query params:**
- `printer` (required): Printer name
- `lines` (optional): Number of lines to feed (default: 3)

**Example:**
```bash
curl "http://localhost:3006/feed?printer=kitchen&lines=5"
```

#### GET /cut

Cut the paper.

**Example:**
```bash
curl "http://localhost:3006/cut?printer=printer_1"
```

#### GET /drawer

Open the cash drawer.

**Example:**
```bash
curl "http://localhost:3006/drawer?printer=printer_1"
```

### Status

#### GET /status

Get server and queue status.

**Response:**
```json
{
  "ok": true,
  "status": "running",
  "queueLength": 5,
  "processingCount": 1,
  "printers": [
    { "name": "printer_1", "ip": "192.168.1.50", "mac": "AA:BB:CC:DD:EE:01", "status": "online" }
  ]
}
```

#### GET /health

Health check endpoint.

**Response:**
```json
{ "ok": true, "status": "healthy" }
```

## Configuration

### Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `3006` | HTTP server port |
| `NETWORK_BASE` | `192.168.1` | Network base for printer discovery |

### Printer Width

The default print width is 384 pixels (58mm paper). Printer width is stored per-printer in the database.

- 58mm paper: 384 pixels
- 80mm paper: 576 pixels
- 80mm HD: 640 pixels

## How Printer Discovery Works

1. **Network Scan**: On startup, the server scans all IPs in the configured network range (default: 192.168.1.1-254) on port 9100.

2. **MAC Address Lookup**: For each responding device, the server retrieves the MAC address via ARP lookup.

3. **Database Registration**: 
   - New MAC addresses get a new printer entry with auto-generated name
   - Known MAC addresses with changed IPs get their IP updated
   - All found printers are marked as "online"

4. **Persistent Identification**: Since printers are tracked by MAC address, they keep their assigned names even if their IP changes (e.g., after DHCP renewal).

## Mobile App Integration

Example code for React Native / Expo:

```javascript
const printImage = async (fileUri, printerName) => {
  const form = new FormData();
  const file = {
    uri: fileUri,
    type: 'image/png',
    name: 'receipt.png'
  };
  form.append('image', file);

  const response = await fetch(
    `http://192.168.1.50:3006/print-image?printer=${encodeURIComponent(printerName)}`,
    { method: 'POST', body: form }
  );
  
  return response.json();
};

// Usage with printer name
await printImage(receiptUri, 'kitchen');
```

## Running as a Service

Create a systemd service file:

```bash
sudo nano /etc/systemd/system/print-server.service
```

```ini
[Unit]
Description=Bun Print Server
After=network.target

[Service]
Type=simple
User=pi
WorkingDirectory=/home/pi/print-server
ExecStart=/home/pi/.bun/bin/bun run src/index.ts
Restart=on-failure
RestartSec=10
Environment=NETWORK_BASE=192.168.1

[Install]
WantedBy=multi-user.target
```

Enable and start:

```bash
sudo systemctl enable print-server
sudo systemctl start print-server
sudo systemctl status print-server
```

View logs:

```bash
journalctl -u print-server -f
```

## Project Structure

```
print-server/
├── src/
│   ├── index.ts           # Main server entry point
│   ├── routes/
│   │   ├── print.ts       # /print-image handler
│   │   └── commands.ts    # Command and printer management handlers
│   ├── services/
│   │   ├── queue.ts       # Job queue management
│   │   ├── printer.ts     # TCP communication with printers
│   │   ├── escpos.ts      # ESC/POS command generation
│   │   ├── scanner.ts     # Network port scanner
│   │   ├── arp.ts         # ARP/MAC address lookup
│   │   └── discovery.ts   # Printer discovery orchestration
│   ├── utils/
│   │   └── image.ts       # Image to raster conversion
│   └── db/
│       └── index.ts       # SQLite database setup
├── prints/                # Temporary image storage
├── data/                  # SQLite database
├── package.json
├── tsconfig.json
└── README.md
```

## Troubleshooting

### No printers discovered

1. Ensure printers are on the same network (192.168.1.x by default)
2. Check that printers are powered on and connected
3. Verify port 9100 is accessible:
   ```bash
   nc -zv 192.168.1.100 9100
   ```
4. Try manual scan:
   ```bash
   curl "http://localhost:3006/scan-printers"
   ```

### Printer not found error

The printer name doesn't exist in the database. Check available printers:
```bash
curl "http://localhost:3006/printers"
```

### MAC address not detected

The ARP cache may not have the printer's MAC. The server will ping devices to populate the ARP cache, but this may fail on some networks. Ensure the printer has been recently communicated with.

### Images printing inverted

Adjust the threshold in `src/utils/image.ts`. Lower values make images darker:
```typescript
await imageToEscPosRaster(buffer, 384, 100); // threshold = 100
```

### Queue jobs not processing

Check server logs and ensure the queue processor is running. Restart the server if needed.

## License

MIT
