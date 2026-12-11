import { useState, useEffect, useRef, useMemo } from "react";
import { useSearchParams } from "react-router-dom";
import { getAllDevices, approvePendingDevice, registerDevice, updateDevice, deleteDeviceFromCatalog, getAllUsers, getAllOrgs, subscribeToDevice, assignDeviceOwner, getDeviceSubscribers, setDeviceWarranty, seedDeviceWarranties, bulkSetDeviceWarranty, getOrgDevices, transferDeviceToOrg, transferDeviceToUser, setDeviceAccess } from "../../firebase/db";
import { useAuth } from "../../context/AuthContext";
import { sendTestCommand, sendTestCommandAwaitAck, sendRestartCommand, getPendingDevicesRTDB, listenToDeviceLive, listenToDeviceInfo, listenToValveConfig, setAnalyticsEnabled, setDiagnosticsEnabled, setNotifyEnabled, bulkSetConfigFlag, getDevicesInfoMap, getDevicesLiveMap, getDevicesConfigMap, getDeviceInfo, deleteHistoryOlderThan } from "../../firebase/rtdb";
import { QRCodeSVG } from "qrcode.react";
import { extractDeviceCode } from "../../utils/qrDeviceCode";
import { downloadOwnerDeviceCsv } from "../../utils/ownerDeviceCsv";

const DEVICE_CLASS = { 1: "Valve", 2: "Sensor", 3: "Motor", 4: "Pump Panel", "senseflowstandard": "SenseFlow Standard" };
// Which device classes actually have "sensors" (probes/ultrasonic) — used
// to decide whether to show the "N sensors" tail on pending/registered
// rows. Pumps, valves, motors have no sensor count; only Sensor (class 2)
// and SenseFlow Standard (integrated sensor+motor) do.
const HAS_SENSORS = { 2: true, "senseflowstandard": true };
const SENSOR_TYPE = { 0: "None", 1: "DIP", 2: "Ultrasonic" };

export default function AdminDevices() {
  const { user } = useAuth();
  const [searchParams] = useSearchParams();
  const [pending, setPending] = useState([]);
  const [registered, setRegistered] = useState([]);
  const [loading, setLoading] = useState(true);
  // Default tab driven by ?tab= URL param. Lets the AdminDashboard cards
  // open the page already focused on the right list. Falls back to
  // "registered" because that's what 90% of the time the admin wants to see.
  const [tab, setTab] = useState(() => {
    const t = searchParams.get("tab");
    return t === "pending" || t === "registered" ? t : "registered";
  });
  const [registerModal, setRegisterModal] = useState(null);
  const [extraFields, setExtraFields] = useState({ deviceName: "", location: "", notes: "", addToObservation: false });
  const [qrDevice, setQrDevice] = useState(null);
  // Assign-owner modal — non-null when open. Holds the device being
  // reassigned. Used to fix stuck-ownerless devices left behind by
  // the superadmin cleanup or by legacy accidental subscriptions.
  const [assignOwnerFor, setAssignOwnerFor] = useState(null);
  const [assignOwnerPick, setAssignOwnerPick] = useState("");
  // Org-transfer section state (inside the same Assign Owner modal).
  // Lets super-admin move a device from its current org to a different
  // one (or release it entirely). Separate from user-level ownership —
  // a device can be in an org AND have ownerUid null simultaneously
  // (org-owned, no personal owner).
  const [assignOwnerOrgPick, setAssignOwnerOrgPick] = useState("");
  // Unified ownership picker state. The "Ownership" section lets
  // super-admin transfer to an org OR an individual. Whichever is
  // picked wins — they're mutually exclusive. `assignOwnerPickKind`
  // disambiguates: "org" | "user" | "" (nothing picked yet). The
  // existing assignOwnerOrgPick holds org IDs; assignOwnerUserPick
  // holds the uid when kind === "user".
  const [assignOwnerPickKind, setAssignOwnerPickKind] = useState(""); // "" | "org" | "user"
  const [assignOwnerUserPick, setAssignOwnerUserPick] = useState("");
  const [assignOwnerSearch, setAssignOwnerSearch] = useState("");
  const [assignOwnerTransferring, setAssignOwnerTransferring] = useState(false);
  // Access Mode section inside the Owner modal. Super-admin can flip
  // between "invite" (private, owner-gated via invite links), "pin"
  // (private, PIN-gated), or "open" (public — anyone with the QR can
  // subscribe AND removing from org doesn't wipe non-owner subs).
  // See removeDeviceFromOrg in db.js for why "open" is the safety flag.
  const [assignOwnerAccessMode, setAssignOwnerAccessMode] = useState("invite");
  const [assignOwnerAccessPin,  setAssignOwnerAccessPin]  = useState("");
  const [assignOwnerAccessSaving, setAssignOwnerAccessSaving] = useState(false);
  const [showManualAdd, setShowManualAdd] = useState(false);
  const [manualForm, setManualForm] = useState({
    deviceCode: "", deviceClass: 2, sensorType: 1, sensorCount: 4,
    firmwareVersion: "1.0.0", deviceName: "", location: "", notes: "",
  });

  // WebSerial — uses DOM refs for terminal (no React state in read loop)
  const webSerialSupported = typeof navigator !== "undefined" && "serial" in navigator;
  const [serialConnected, setSerialConnected] = useState(false);
  const [serialDeviceCode, setSerialDeviceCode] = useState("");
  const [serialDeviceInfo, setSerialDeviceInfo] = useState(null);
  const serialRef = useRef({ port: null, reader: null, writer: null, active: false, buffer: "" });
  const terminalRef = useRef(null);

  // QR Scanner
  const [showQrScanner, setShowQrScanner] = useState(false);
  const qrScannerRef = useRef(null);

  // Bulk QR print
  const [selectedForPrint, setSelectedForPrint] = useState(new Set());
  const [showBulkPrint, setShowBulkPrint] = useState(false);

  // Warranty edit modal. Opens via the "Warranty" button on each
  // registered-device row (super-admin only). Admin can edit activation
  // date + pick a duration preset (6 / 12 / 24 / 36 months) OR type a
  // custom expiry. Editing activation auto-shifts expiry by the same
  // delta (keeping duration constant). Editing expiry directly stops
  // the auto-shift for that session.
  const [warrantyEdit, setWarrantyEdit] = useState(null);         // the device being edited
  const [warrantyActivatedStr, setWarrantyActivatedStr] = useState("");  // yyyy-mm-dd
  const [warrantyExpiresStr,   setWarrantyExpiresStr]   = useState("");  // yyyy-mm-dd
  const [warrantyDurationMonths, setWarrantyDurationMonths] = useState(12);
  const [warrantyManualExpiry, setWarrantyManualExpiry] = useState(false);
  const [warrantySaving, setWarrantySaving] = useState(false);
  const [warrantyError,  setWarrantyError]  = useState("");

  // Seed-all-warranties modal. Runs seedDeviceWarranties() which is
  // idempotent — only touches devices with no warrantyActivatedAt yet.
  const [seedWarrantyOpen,     setSeedWarrantyOpen]     = useState(false);
  const [seedWarrantyRunning,  setSeedWarrantyRunning]  = useState(false);
  const [seedWarrantyResult,   setSeedWarrantyResult]   = useState(null);

  // Bulk warranty modal — applies the same activation + expiry to every
  // device in selectedForPrint. Overwrites existing values silently per
  // design decision. Shows progress during the write loop and a
  // per-device failure list at the end so admin can retry individually.
  const [bulkWarrantyOpen,     setBulkWarrantyOpen]     = useState(false);
  const [bulkWarrantyActStr,   setBulkWarrantyActStr]   = useState("");
  const [bulkWarrantyExpStr,   setBulkWarrantyExpStr]   = useState("");
  const [bulkWarrantyMonths,   setBulkWarrantyMonths]   = useState(12);
  const [bulkWarrantyManual,   setBulkWarrantyManual]   = useState(false);
  const [bulkWarrantyRunning,  setBulkWarrantyRunning]  = useState(false);
  const [bulkWarrantyProgress, setBulkWarrantyProgress] = useState(null);  // { done, total }
  const [bulkWarrantyResult,   setBulkWarrantyResult]   = useState(null);
  const [bulkWarrantyError,    setBulkWarrantyError]    = useState("");

  // QR sticker print settings. Persisted in localStorage per browser so
  // the admin's chosen sticker size + layout stick across sessions and
  // never round-trip through Firebase. Default 50×30 mm thermal (per
  // Vishal's spec). Settings UI lives inside both single + bulk modals.
  const QR_PRINT_PRESETS = [
    { id: "50x30",  label: "50 × 30 mm (thermal)", widthMm: 50, heightMm: 30 },
    { id: "40x25",  label: "40 × 25 mm",           widthMm: 40, heightMm: 25 },
    { id: "70x40",  label: "70 × 40 mm",           widthMm: 70, heightMm: 40 },
    { id: "100x50", label: "100 × 50 mm",          widthMm: 100, heightMm: 50 },
    { id: "custom", label: "Custom…",              widthMm: 0,  heightMm: 0  },
  ];
  const [qrPrintSettings, setQrPrintSettings] = useState(() => {
    try {
      const saved = localStorage.getItem("qrPrintSettings");
      if (saved) return JSON.parse(saved);
    } catch { /* corrupt — fall through */ }
    return {
      preset:    "50x30",
      widthMm:   50,
      heightMm:  30,
      layout:    "thermal",   // "thermal" = one per page, "grid" = many per A4
      gridCols:  3,
    };
  });
  useEffect(() => {
    try { localStorage.setItem("qrPrintSettings", JSON.stringify(qrPrintSettings)); }
    catch { /* quota / private mode — non-fatal */ }
  }, [qrPrintSettings]);

  // Resolve the effective width/height in mm. Preset wins unless "custom".
  function resolveStickerDims(s = qrPrintSettings) {
    if (s.preset === "custom") {
      return { widthMm: Math.max(15, Number(s.widthMm) || 50), heightMm: Math.max(10, Number(s.heightMm) || 30) };
    }
    const p = QR_PRINT_PRESETS.find((x) => x.id === s.preset);
    return p ? { widthMm: p.widthMm, heightMm: p.heightMm } : { widthMm: 50, heightMm: 30 };
  }

  // Decide which text fits at this sticker size. Q3 = Option C:
  //   small  → code only
  //   large  → code + device name
  // Threshold tuned to 50×30 = small (matches the customer's roll), and
  // 70×40+ = large enough for the name.
  function showNameOnSticker(widthMm, heightMm) {
    return widthMm * heightMm >= 70 * 40;
  }

  // Build the printable HTML document. Returns full <html>…</html> string
  // that we drop into a new window. Stickers data is [{ url, code, name }].
  // Layout "thermal" = @page sized to sticker, one per page. Layout "grid"
  // = A4 portrait, N columns from settings, page-break-inside avoided.
  function buildPrintHtml(stickers, settings) {
    const { widthMm, heightMm } = resolveStickerDims(settings);
    const includeName = showNameOnSticker(widthMm, heightMm);
    // QR fills the height minus a small text strip + padding.
    // Reserve ~6 mm for the code line (and another ~4 mm for name if shown).
    const textStripMm = includeName ? 10 : 6;
    const qrSizeMm = Math.max(10, Math.min(widthMm - 4, heightMm - textStripMm - 2));

    const pageRule = settings.layout === "thermal"
      ? `@page { size: ${widthMm}mm ${heightMm}mm; margin: 0; }`
      : `@page { size: A4; margin: 8mm; }`;

    const stickerCss = settings.layout === "thermal"
      ? `.sticker { width: ${widthMm}mm; height: ${heightMm}mm; padding: 1mm; page-break-after: always; }
         .grid { display: block; }`
      : `.sticker { width: ${widthMm}mm; height: ${heightMm}mm; padding: 1mm; page-break-inside: avoid; }
         .grid { display: grid; grid-template-columns: repeat(${Math.max(1, Number(settings.gridCols) || 3)}, ${widthMm}mm); gap: 3mm; }`;

    const stickersHtml = stickers.map((s) => `
      <div class="sticker">
        <div class="qr-wrap">${s.svg}</div>
        <div class="code">${escapeHtml(s.code)}</div>
        ${includeName && s.name ? `<div class="name">${escapeHtml(s.name)}</div>` : ""}
      </div>
    `).join("");

    return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>QR Stickers</title>
      <style>
        ${pageRule}
        * { box-sizing: border-box; }
        html, body { margin: 0; padding: 0; font-family: 'Segoe UI', Arial, sans-serif; }
        ${stickerCss}
        .sticker { display: flex; flex-direction: column; align-items: center; justify-content: center; text-align: center; overflow: hidden; }
        .qr-wrap { display: flex; align-items: center; justify-content: center; }
        .qr-wrap svg { display: block; width: ${qrSizeMm}mm; height: ${qrSizeMm}mm; }
        .code { font-family: 'Courier New', monospace; font-weight: 700; font-size: ${includeName ? "2.2mm" : "2.6mm"}; margin-top: 0.8mm; letter-spacing: 0.1mm; }
        .name { font-size: 2mm; color: #555; margin-top: 0.4mm; max-width: ${widthMm - 4}mm; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      </style></head>
      <body><div class="grid">${stickersHtml}</div>
      <script>window.addEventListener('load', () => setTimeout(() => window.print(), 150));<\/script>
      </body></html>`;
  }

  function escapeHtml(s) {
    return String(s || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  // Pull the QR SVG markup for a given device from the live React DOM
  // (qrcode.react renders SVG, we just grab its outerHTML). Returns ""
  // if not yet rendered.
  function grabQrSvg(containerId, deviceCode) {
    const root = document.getElementById(containerId);
    if (!root) return "";
    // Each sticker block has a data-code attribute we use to find its SVG.
    const block = root.querySelector(`[data-code="${deviceCode}"]`);
    const svg = block ? block.querySelector("svg") : root.querySelector("svg");
    return svg ? svg.outerHTML : "";
  }

  function printStickers(stickers) {
    if (qrPrintSettings.layout === "bluetooth") {
      printStickersBluetooth(stickers);
      return;
    }
    const html = buildPrintHtml(stickers, qrPrintSettings);
    const w = window.open("", "_blank");
    if (!w) { alert("Pop-up blocked — please allow pop-ups for this site."); return; }
    w.document.write(html);
    w.document.close();
  }

  // ── Bluetooth thermal printer (TSPL over BLE) ──
  // Reused from the working hardware-flash tool (MQTT/index (3).html).
  // TSPL command language works with XPrinter, GAINSCHA and most 58 mm
  // Bluetooth thermal printers. Three GATT service UUIDs cover the common
  // chipsets. Once paired the printer object is cached in a ref so the
  // second sticker in a bulk run reuses the connection without prompting.
  const btPrinterRef = useRef({ device: null, char: null });

  async function sendToBluetoothPrinter(bytes) {
    const SVC_UUIDS = [
      "000018f0-0000-1000-8000-00805f9b34fb",
      "e7810a71-73ae-499d-8c15-faa9aef0c3f2",
      "49535343-fe7d-4ae5-8fa9-9fafd205e455",
    ];
    let ch = btPrinterRef.current.char;
    const dev = btPrinterRef.current.device;
    // Re-use existing connection if still healthy
    if (dev && dev.gatt.connected && ch) {
      try { await ch.writeValue(new Uint8Array([0])); }
      catch { ch = null; btPrinterRef.current = { device: null, char: null }; }
    } else {
      ch = null;
    }
    if (!ch) {
      const device = await navigator.bluetooth.requestDevice({
        filters: SVC_UUIDS.map((u) => ({ services: [u] })),
        optionalServices: SVC_UUIDS,
      });
      const server = await device.gatt.connect();
      let service = null;
      for (const u of SVC_UUIDS) {
        try { service = await server.getPrimaryService(u); break; } catch { /* try next */ }
      }
      if (!service) throw new Error("No compatible printer service found");
      const chars = await service.getCharacteristics();
      ch = chars.find((c) => c.properties.write || c.properties.writeWithoutResponse);
      if (!ch) throw new Error("No writable characteristic on this printer");
      btPrinterRef.current = { device, char: ch };
      try { localStorage.setItem("btPrinterName", device.name || ""); } catch { /* non-fatal */ }
    }
    // BLE MTU is small — chunk to 200 bytes with a small delay so the
    // printer buffer doesn't overrun.
    for (let i = 0; i < bytes.length; i += 200) {
      const chunk = bytes.slice(i, i + 200);
      if (ch.properties.writeWithoutResponse) await ch.writeValueWithoutResponse(chunk);
      else                                    await ch.writeValueWithResponse(chunk);
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  // Option D: rasterise the whole sticker (QR + code + name) as ONE
  // ESC/POS raster block, no intervening ESC/POS text or LF commands.
  // Followed by a single FF (form-feed to next gap).
  //
  // Why: cheap ESC/POS pocket printers (Seznik included) handle "reset
  // buffer + one raster + one form feed" atomically — no fixed-distance
  // pre-feed, no fixed-distance post-feed, printer just paints and
  // advances to the next gap mark. Splitting the job into multiple
  // ESC/POS commands (QR then text then LF) makes the printer treat
  // each block as its own print and pre-feed between them, which is
  // what was leaving a huge top margin.
  //
  // 203 DPI printer → 8 dots/mm. A 50×30 mm sticker = 400×240 dots.
  // Width MUST be a multiple of 8 (byte-aligned) for GS v 0.
  async function renderStickerCanvas(code, name) {
    const { widthMm, heightMm } = resolveStickerDims();
    const includeName = showNameOnSticker(widthMm, heightMm) && name;
    const DPI = 203;
    const DOTS_PER_MM = DPI / 25.4;                     // ≈ 8
    let widthDots  = Math.round(widthMm  * DOTS_PER_MM);
    widthDots      = Math.ceil(widthDots / 8) * 8;      // byte-align
    const heightDots = Math.round(heightMm * DOTS_PER_MM);

    // Stacked layout, everything centered:
    //   [ QR ~20mm square ]  (top)
    //   SF-XXXXXXXX-SN       (bold, below QR)
    //   deviceName           (below code, if fits)
    const pad = Math.max(4, Math.round(1.5 * DOTS_PER_MM));   // ~1.5mm padding
    // QR is 20mm at 203 DPI ≈ 160 dots. Never bigger than sticker allows.
    const qrSize = Math.min(160, heightDots - 2 * pad - (includeName ? 44 : 22));
    const qrX = Math.round((widthDots - qrSize) / 2);
    const qrY = pad;

    const canvas = document.createElement("canvas");
    canvas.width  = widthDots;
    canvas.height = heightDots;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, widthDots, heightDots);

    // Grab the SVG QR that qrcode.react already rendered on-screen.
    const svgEl =
         document.querySelector(`#qr-print-single [data-code="${code}"] svg`)
      || document.querySelector(`#qr-print-bulk   [data-code="${code}"] svg`);
    if (svgEl) {
      const clone = svgEl.cloneNode(true);
      clone.setAttribute("width",  qrSize);
      clone.setAttribute("height", qrSize);
      const xml = new XMLSerializer().serializeToString(clone);
      const svgUrl = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(xml);
      await new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => { ctx.drawImage(img, qrX, qrY, qrSize, qrSize); resolve(); };
        img.onerror = reject;
        img.src = svgUrl;
      });
    }

    // Text under the QR — auto-shrink if too wide.
    ctx.fillStyle = "#000";
    ctx.textBaseline = "middle";
    ctx.textAlign = "center";
    const textMaxW = widthDots - 2 * pad;
    let codeFont = 18;
    while (codeFont > 8) {
      ctx.font = `bold ${codeFont}px monospace`;
      if (ctx.measureText(code).width <= textMaxW) break;
      codeFont -= 1;
    }
    const codeY = qrY + qrSize + 6 + Math.round(codeFont / 2);
    ctx.font = `bold ${codeFont}px monospace`;
    ctx.fillText(code, widthDots / 2, codeY);

    if (includeName) {
      const nameFont = Math.max(10, Math.round(codeFont * 0.75));
      ctx.font = `${nameFont}px sans-serif`;
      let nameStr = String(name);
      while (nameStr.length > 1 && ctx.measureText(nameStr).width > textMaxW) {
        nameStr = nameStr.slice(0, -1);
      }
      const nameY = codeY + Math.round(codeFont * 0.7) + Math.round(nameFont / 2);
      ctx.fillText(nameStr, widthDots / 2, nameY);
    }

    return canvas;
  }

  // Convert a canvas to the packed 1-bpp bitmap format expected by
  // ESC/POS GS v 0. Threshold at 128, MSB-first, 1 = black pixel.
  function canvasToEscposRaster(canvas) {
    const w = canvas.width, h = canvas.height;
    const ctx = canvas.getContext("2d");
    const { data } = ctx.getImageData(0, 0, w, h);
    const widthBytes = w / 8;
    const bitmap = new Uint8Array(widthBytes * h);
    for (let y = 0; y < h; y++) {
      for (let xByte = 0; xByte < widthBytes; xByte++) {
        let byte = 0;
        for (let bit = 0; bit < 8; bit++) {
          const idx = (y * w + xByte * 8 + bit) * 4;
          const r = data[idx], g = data[idx + 1], b = data[idx + 2], a = data[idx + 3];
          const lum = a === 0 ? 255 : (r * 0.299 + g * 0.587 + b * 0.114);
          if (lum < 128) byte |= (1 << (7 - bit));
        }
        bitmap[y * widthBytes + xByte] = byte;
      }
    }
    return { widthBytes, heightDots: h, bitmap };
  }

  async function buildEscPosForSticker(code, name) {
    const canvas = await renderStickerCanvas(code, name);
    const { widthBytes, heightDots, bitmap } = canvasToEscposRaster(canvas);

    const bytes = [];
    const push = (arr) => { for (const b of arr) bytes.push(b); };

    // ESC @ — reset. No alignment command — raster block is already
    // centered inside its own width via canvas.
    push([0x1B, 0x40]);
    // GS v 0 m xL xH yL yH — raster bit image, m=0 normal
    push([0x1D, 0x76, 0x30, 0x00,
          widthBytes & 0xFF, (widthBytes >> 8) & 0xFF,
          heightDots & 0xFF, (heightDots >> 8) & 0xFF]);
    for (const b of bitmap) bytes.push(b);

    // FF — advance to next gap mark. Single command, no LFs before it.
    push([0x0C]);
    return new Uint8Array(bytes);
  }

  async function printStickersBluetooth(stickers) {
    if (!navigator.bluetooth) {
      alert("This browser doesn't support Web Bluetooth. Use Chrome / Edge on desktop or Android.");
      return;
    }
    setBtPrintBusy(true);
    try {
      for (const s of stickers) {
        const bytes = await buildEscPosForSticker(s.code, s.name);
        await sendToBluetoothPrinter(bytes);
      }
    } catch (err) {
      // Reset on any error so the next click re-prompts pairing
      btPrinterRef.current = { device: null, char: null };
      alert(`Bluetooth print failed: ${err.message || err}`);
    } finally {
      setBtPrintBusy(false);
    }
  }

  const [btPrintBusy, setBtPrintBusy] = useState(false);

  // Registered-tab filter bar (same UX as /admin/firmware — admin already
  // knows the pattern there). Lets admin slice the list before bulk-
  // toggling flags, e.g. "all sensor devices on 17.0.9 with diagnostics
  // OFF" → enable in one click.
  const [infoMap, setInfoMap]               = useState({});
  // Batch /live snapshot per device — used ONLY by the online check for
  // pumps (deviceClass=4), which don't write /info/online + /info/lastSeen
  // and would otherwise show as permanently offline in this admin table.
  // Fetched alongside infoMap; not streamed — one-shot per page load.
  const [liveMap, setLiveMap]               = useState({});
  const [configMap, setConfigMap]           = useState({});
  const [usersMap, setUsersMap]             = useState({});       // uid -> user doc (name, orgId, role)
  const [orgsMap, setOrgsMap]               = useState({});       // orgId -> org doc (name)
  // Reverse lookup: deviceCode -> orgId. Populated by iterating every
  // org's orgDevices subcollection at load time. Needed because
  // org-attached devices don't carry orgId on the device doc itself;
  // they're linked via orgDevices/<orgId>/devices/<deviceCode>. Without
  // this, the Organisation filter missed every org-attached device
  // whose ownerUid was null (or whose owner had a different orgId).
  const [deviceOrgMap, setDeviceOrgMap]     = useState({});
  const [filterClass, setFilterClass]       = useState("all");
  const [filterFirmware, setFilterFirmware] = useState("");
  const [filterStatus, setFilterStatus]     = useState("all");    // all/online/offline
  const [filterDiag, setFilterDiag]         = useState("all");    // all/on/off
  const [filterNotify, setFilterNotify]     = useState("all");    // all/on/off
  const [filterAnalytics, setFilterAnalytics] = useState("all");  // all/on/off
  const [filterOwnerType, setFilterOwnerType] = useState("all");  // all/individual/group
  const [filterOrg, setFilterOrg]           = useState("all");    // all / specific orgId
  const [filterOwner, setFilterOwner]       = useState("");       // free-text owner name/email
  const [filterSearch, setFilterSearch]     = useState("");
  const [showFilters, setShowFilters]       = useState(false);    // collapsed by default

  // Bulk config flag toggle (diagnostics / premium notifications / analytics).
  // Each feature has explicit ON / OFF buttons so admin can't pick the wrong
  // verb by accident. Clicking any button confirms the device count before
  // firing — single batched RTDB write under the hood.
  const [bulkBusy, setBulkBusy] = useState(null);   // string key of in-flight op

  // Bulk history cleanup. History is a paid feature — admin (only) can
  // trim long-running devices' /history nodes to keep RTDB lean. Dropdown
  // chooses an age threshold; "custom" reveals a free-text day count.
  // Runs sequentially across the selection so a 32-device sweep is
  // observable rather than freezing the page.
  const HISTORY_CUTOFF_OPTIONS = [
    { value: "7",      label: "Older than 7 days" },
    { value: "15",     label: "Older than 15 days" },
    { value: "30",     label: "Older than 30 days" },
    { value: "60",     label: "Older than 60 days" },
    { value: "90",     label: "Older than 90 days" },
    { value: "custom", label: "Custom (specify days)" },
  ];
  const [historyCutoffPick, setHistoryCutoffPick] = useState("30");
  const [historyCustomDays, setHistoryCustomDays] = useState("");
  const [historyProgress, setHistoryProgress]   = useState(null);   // { done, total } or null

  async function handleBulkDeleteHistory() {
    const codes = Array.from(selectedForPrint);
    if (codes.length === 0) return;

    let days;
    if (historyCutoffPick === "custom") {
      const n = parseInt(historyCustomDays, 10);
      if (!Number.isFinite(n) || n < 1) {
        alert("Enter a valid number of days (must be 1 or more).");
        return;
      }
      days = n;
    } else {
      days = parseInt(historyCutoffPick, 10);
    }
    const cutoffTs = Date.now() - days * 24 * 60 * 60 * 1000;
    if (!confirm(
      `Delete history older than ${days} day${days !== 1 ? "s" : ""} on ${codes.length} device${codes.length !== 1 ? "s" : ""}?\n\n` +
      `This permanently removes /history entries with ts < ${new Date(cutoffTs).toLocaleString()}.\n` +
      `Recent history, live state, and config are NOT touched.\n\n` +
      `This cannot be undone.`
    )) return;

    setHistoryProgress({ done: 0, total: codes.length });
    let totalDeleted = 0;
    let failed = 0;
    // Sequential — keep RTDB calls polite, give admin live progress.
    for (let i = 0; i < codes.length; i++) {
      const code = codes[i];
      try {
        const n = await deleteHistoryOlderThan(code, cutoffTs);
        totalDeleted += n;
      } catch (e) {
        failed++;
        console.error(`History cleanup failed for ${code}:`, e);
      }
      setHistoryProgress({ done: i + 1, total: codes.length });
    }
    setHistoryProgress(null);
    alert(
      `History cleanup complete.\n\n` +
      `Devices processed: ${codes.length}\n` +
      `Total entries deleted: ${totalDeleted}\n` +
      (failed > 0 ? `Failed devices: ${failed} (see browser console)` : "")
    );
  }
  async function applyBulkFlag(flag, enable) {
    const codes = Array.from(selectedForPrint);
    if (codes.length === 0) return;
    const label =
      flag === "diagnosticsOn" ? "Diagnostics" :
      flag === "notifyOn"      ? "Premium notifications" :
      flag === "analyticsOn"   ? "Analytics" : flag;
    const verb = enable ? "Enable" : "Disable";
    if (!confirm(`${verb} ${label} on ${codes.length} device${codes.length !== 1 ? "s" : ""}?`)) return;
    const opKey = `${flag}:${enable ? "on" : "off"}`;
    setBulkBusy(opKey);
    try {
      await bulkSetConfigFlag(codes, flag, enable);
      // Optimistically reflect the change in the local configMap so the
      // filter bar updates without waiting for the next page load.
      setConfigMap((prev) => {
        const next = { ...prev };
        codes.forEach((c) => { next[c] = { ...(next[c] || {}), [flag]: enable }; });
        return next;
      });
      alert(`${label} ${enable ? "enabled" : "disabled"} on ${codes.length} device(s).`);
    } catch (e) {
      alert("Bulk update failed: " + e.message);
    } finally {
      setBulkBusy(null);
    }
  }

  // Device live viewer
  const [viewDevice, setViewDevice] = useState(null);  // device code being viewed
  const [viewLive, setViewLive] = useState(null);
  const [viewInfo, setViewInfo] = useState(null);
  const [viewConfig, setViewConfig] = useState(null);
  const viewUnsubRef = useRef([]);

  // Test LED spinner state, keyed by deviceCode — this list renders many
  // devices at once so each row's button tracks its own state independently.
  // "waiting" = spinner (device hasn't read the command yet), "noresponse"
  // = ack timed out (see sendTestCommandAwaitAck in rtdb.js), absent/idle
  // otherwise. Same map backs both the list-row button and the device-
  // viewer modal's button since they act on the same device/field.
  const [testLedState, setTestLedState] = useState({});
  async function handleTestLed(deviceCode) {
    setTestLedState((s) => ({ ...s, [deviceCode]: "waiting" }));
    const { acked } = await sendTestCommandAwaitAck(deviceCode);
    setTestLedState((s) => ({ ...s, [deviceCode]: acked ? "idle" : "noresponse" }));
    if (!acked) {
      setTimeout(() => {
        setTestLedState((s) => ({ ...s, [deviceCode]: "idle" }));
      }, 4000);
    }
  }

  async function load() {
    const [p, r] = await Promise.all([getPendingDevicesRTDB(), getAllDevices()]);
    // Filter out pending devices that are already registered in catalog
    const registeredCodes = new Set(r.map(d => d.deviceCode));
    setPending(p.filter(d => !registeredCodes.has(d.deviceCode)));
    setRegistered(r);
    setLoading(false);
    // Background-load info + config + users + orgs maps for the filter bar.
    // Don't block initial render on these — filters degrade gracefully if
    // any map is empty (it just won't filter by that dimension until data lands).
    const codes = r.map((d) => d.deviceCode);
    Promise.all([
      getDevicesInfoMap(codes),
      getDevicesLiveMap(codes),
      getDevicesConfigMap(codes),
      getAllUsers(),
      getAllOrgs(),
    ]).then(async ([info, live, cfg, users, orgs]) => {
      setInfoMap(info);
      setLiveMap(live);
      setConfigMap(cfg);
      // Index users + orgs by id for O(1) lookup per device when filtering.
      const uMap = {}; users.forEach((u) => { uMap[u.uid] = u; });
      const oMap = {}; orgs.forEach((o)  => { oMap[o.orgId] = o; });
      setUsersMap(uMap);
      setOrgsMap(oMap);
      // Build the reverse lookup { deviceCode -> orgId } by fanning out
      // one read per org. Device counts per org are small so this is
      // cheap at admin-fleet scale. Done after the users/orgs maps land
      // so the filter can use it immediately.
      try {
        const perOrg = await Promise.all(
          orgs.map(async (o) => ({ orgId: o.orgId, devices: await getOrgDevices(o.orgId) }))
        );
        const dMap = {};
        for (const { orgId, devices } of perOrg) {
          for (const d of (devices || [])) dMap[d.deviceCode] = orgId;
        }
        setDeviceOrgMap(dMap);
      } catch { /* ignore — filter degrades to owner-only path */ }
    }).catch(() => { /* non-fatal, filter just lacks live data */ });
  }

  useEffect(() => { load(); }, []);

  // ── Pending device approval ──
  async function handleApprove(deviceCode) {
    try {
      const pendingDev = pending.find(d => d.deviceCode === deviceCode);
      const extra = {};
      if (extraFields.deviceName) extra.deviceName = extraFields.deviceName;
      if (extraFields.location) extra.location = extraFields.location;
      if (extraFields.notes) extra.notes = extraFields.notes;
      await approvePendingDevice(deviceCode, pendingDev || {}, extra);
      setRegisterModal(null);
      // Optional: also add this device to superadmin's own dashboard
      // as an observer, so it appears alongside their other watched
      // devices without a separate "add" trip. isSuperAdmin=true
      // forces isOwner=false regardless of subscriber order — MV
      // Solutions never owns customer tanks.
      if (extraFields.addToObservation && user?.uid) {
        try {
          const nameForSub = extraFields.deviceName || deviceCode;
          await subscribeToDevice(user.uid, deviceCode, nameForSub, false, true);
        } catch (e) {
          console.warn("observation subscribe failed:", e);
          // Non-fatal — device is registered even if observation add fails.
        }
      }
      setExtraFields({ deviceName: "", location: "", notes: "", addToObservation: false });
      await load();
      setQrDevice(deviceCode);
      setTab("registered");
    } catch (err) { alert(err.message); }
  }

  // Assign-owner tool state — list of current subscribers of the
  // device open in the assign modal. Loaded lazily when the modal
  // opens; empty otherwise. Includes anyone who has ever subscribed
  // (both owner-flagged and observers).
  const [assignOwnerSubs, setAssignOwnerSubs] = useState([]);
  useEffect(() => {
    if (!assignOwnerFor) { setAssignOwnerSubs([]); return; }
    (async () => {
      try {
        const subs = await getDeviceSubscribers(assignOwnerFor.deviceCode);
        setAssignOwnerSubs(subs || []);
        // Preselect the current owner if the device already has one.
        setAssignOwnerPick(assignOwnerFor.ownerUid || "");
        // Preselect the current attachment in the unified picker:
        //   - If attached to an org → pre-pick that org row
        //   - Else if has an individual owner → pre-pick that user row
        //   - Else → nothing picked
        const currentOrg = deviceOrgMap[assignOwnerFor.deviceCode] || null;
        if (currentOrg) {
          setAssignOwnerPickKind("org");
          setAssignOwnerOrgPick(currentOrg);
          setAssignOwnerUserPick("");
        } else if (assignOwnerFor.ownerUid) {
          setAssignOwnerPickKind("user");
          setAssignOwnerUserPick(assignOwnerFor.ownerUid);
          setAssignOwnerOrgPick("");
        } else {
          setAssignOwnerPickKind("");
          setAssignOwnerOrgPick("");
          setAssignOwnerUserPick("");
        }
        setAssignOwnerSearch("");
        // Pre-fill Access Mode section with the device's current
        // accessMode (falls back to "invite" when unset — matches
        // Subscribe.jsx's default).
        setAssignOwnerAccessMode(assignOwnerFor.accessMode || "invite");
        setAssignOwnerAccessPin(assignOwnerFor.accessPin || "");
      } catch (e) {
        console.warn("assign owner subs load failed:", e);
        setAssignOwnerSubs([]);
      }
    })();
  }, [assignOwnerFor, deviceOrgMap]);

  async function handleAssignOwner() {
    if (!assignOwnerFor) return;
    const code = assignOwnerFor.deviceCode;
    const pick = assignOwnerPick || null;
    // pick === null (or empty string treated as null) clears ownership.
    try {
      await assignDeviceOwner(code, pick);
      setAssignOwnerFor(null);
      setAssignOwnerPick("");
      await load();
    } catch (e) {
      alert("Assign failed: " + (e?.message || e));
    }
  }

  // Super-admin-only. Atomically move a device from its current org
  // (if any) to the newly-picked org. Pass "" / null to RELEASE —
  // removes from current org, leaves it unattached (available for
  // individual subscription or a later re-assignment).
  //
  // Prevents the two-orgs-per-device bug: the raw addDeviceToOrg
  // helper is now wrapped by addDeviceToOrgGuarded in the Subscribe
  // flow, but super-admin uses this transferDeviceToOrg here to
  // intentionally override (that's the legitimate "move" path).
  async function handleTransferDeviceOrg() {
    if (!assignOwnerFor) return;
    const code = assignOwnerFor.deviceCode;
    const newOrgId = assignOwnerOrgPick || null;
    const currentOrgId = deviceOrgMap[code] || null;
    if ((currentOrgId || "") === (newOrgId || "")) {
      // No-op — picked org same as current. Avoid Firestore writes.
      setAssignOwnerFor(null);
      return;
    }
    const newOrgName = newOrgId ? (orgsMap[newOrgId]?.name || newOrgId) : "(unattached)";
    const curOrgName = currentOrgId ? (orgsMap[currentOrgId]?.name || currentOrgId) : "(unattached)";
    if (!confirm(`Transfer ${code} from ${curOrgName} → ${newOrgName}?`)) return;
    setAssignOwnerTransferring(true);
    try {
      await transferDeviceToOrg(code, newOrgId, assignOwnerFor.deviceName || code, user.uid);
      setAssignOwnerFor(null);
      await load();
    } catch (e) {
      alert("Transfer failed: " + (e?.message || e));
    } finally {
      setAssignOwnerTransferring(false);
    }
  }

  // Unified ownership transfer — branches on assignOwnerPickKind.
  // "org" → calls transferDeviceToOrg (existing path)
  // "user" → calls transferDeviceToUser (new path)
  // Nothing → acts as "release" (clears both org attachment AND
  // individual ownerUid, matches super-admin's "no owner" intent).
  async function handleUnifiedOwnershipTransfer() {
    if (!assignOwnerFor) return;
    const code = assignOwnerFor.deviceCode;
    const deviceName = assignOwnerFor.deviceName || code;

    const currentOrgId = deviceOrgMap[code] || null;
    const currentOwnerUid = assignOwnerFor.ownerUid || null;

    // Build a human description for the confirm dialog so super-admin
    // sees exactly what's about to change.
    const curLabel = currentOrgId
      ? `${orgsMap[currentOrgId]?.name || currentOrgId} (org)`
      : (currentOwnerUid ? `${usersMap[currentOwnerUid]?.displayName || usersMap[currentOwnerUid]?.email || currentOwnerUid} (individual)` : "(unowned)");

    let newLabel, confirmAction;
    if (assignOwnerPickKind === "org" && assignOwnerOrgPick) {
      const name = orgsMap[assignOwnerOrgPick]?.name || assignOwnerOrgPick;
      newLabel = `${name} (org)`;
      confirmAction = () => transferDeviceToOrg(code, assignOwnerOrgPick, deviceName, user.uid);
    } else if (assignOwnerPickKind === "user" && assignOwnerUserPick) {
      const u = usersMap[assignOwnerUserPick];
      const name = u?.displayName || u?.email || assignOwnerUserPick;
      newLabel = `${name} (individual)`;
      confirmAction = () => transferDeviceToUser(code, assignOwnerUserPick, deviceName, user.uid);
    } else {
      // Nothing picked — interpret as "release from everywhere".
      newLabel = "(unowned)";
      confirmAction = async () => {
        // Clear org attachment via transferDeviceToOrg(null) + clear
        // individual owner via transferDeviceToUser(null). Order:
        // org first, then user, so ownerUid stays null at the end.
        await transferDeviceToOrg(code, null, deviceName, user.uid);
        await transferDeviceToUser(code, null, deviceName, user.uid);
      };
    }

    if (curLabel === newLabel) {
      setAssignOwnerFor(null);
      return;
    }
    if (!confirm(`Transfer ${code}\nfrom ${curLabel}\n  → ${newLabel}?`)) return;

    setAssignOwnerTransferring(true);
    try {
      await confirmAction();
      setAssignOwnerFor(null);
      setAssignOwnerPickKind("");
      setAssignOwnerOrgPick("");
      setAssignOwnerUserPick("");
      setAssignOwnerSearch("");
      await load();
    } catch (e) {
      alert("Transfer failed: " + (e?.message || e));
    } finally {
      setAssignOwnerTransferring(false);
    }
  }

  // Super-admin-only save for the Access Mode section. Flipping to
  // "open" is the explicit opt-out from the "wipe on org detach" rule —
  // the removeDeviceFromOrg helper reads this flag and respects it.
  // Warn before flipping TO open, because any stranger with the QR
  // can then subscribe (not just invited users).
  async function handleAccessModeSave() {
    if (!assignOwnerFor) return;
    const code = assignOwnerFor.deviceCode;
    const newMode = assignOwnerAccessMode;
    const currentMode = assignOwnerFor.accessMode || "invite";
    if (newMode === currentMode && (newMode !== "pin" || assignOwnerAccessPin === (assignOwnerFor.accessPin || ""))) {
      // No change — nothing to save.
      return;
    }
    // PIN validation: when mode is "pin" we need at least 4 chars.
    if (newMode === "pin" && assignOwnerAccessPin.trim().length < 4) {
      alert("PIN must be at least 4 characters.");
      return;
    }
    // Loud warning on "open" since it changes BOTH sharing semantics
    // AND the destructive-detach safety behavior.
    if (newMode === "open" && currentMode !== "open") {
      const msg =
        `Mark ${code} as OPEN?\n\n` +
        `• Anyone with the device code / QR can subscribe directly (no invite needed)\n` +
        `• Removing this device from an org will NOT wipe personal subscribers\n` +
        `• No subscriber cap enforced\n\n` +
        `Only use for community/shared tanks. Proceed?`;
      if (!confirm(msg)) return;
    }
    setAssignOwnerAccessSaving(true);
    try {
      await setDeviceAccess(code, newMode, newMode === "pin" ? assignOwnerAccessPin.trim() : null);
      await load();
    } catch (e) {
      alert("Save access mode failed: " + (e?.message || e));
    } finally {
      setAssignOwnerAccessSaving(false);
    }
  }

  // ── Manual registration ──
  async function handleManualRegister(e) {
    e.preventDefault();
    if (!manualForm.deviceCode.trim()) { alert("Device code required"); return; }
    try {
      const data = {
        deviceClass: parseInt(manualForm.deviceClass),
        sensorType: parseInt(manualForm.sensorType),
        sensorCount: parseInt(manualForm.sensorCount),
        firmwareVersion: manualForm.firmwareVersion,
      };
      if (manualForm.deviceName) data.deviceName = manualForm.deviceName;
      if (manualForm.location) data.location = manualForm.location;
      if (manualForm.notes) data.notes = manualForm.notes;
      await registerDevice(manualForm.deviceCode.trim(), data);
      const code = manualForm.deviceCode.trim();
      setShowManualAdd(false);
      setManualForm({ deviceCode: "", deviceClass: 2, sensorType: 1, sensorCount: 4, firmwareVersion: "1.0.0", deviceName: "", location: "", notes: "" });
      await load();
      setQrDevice(code);
      setTab("registered");
    } catch (err) { alert(err.message); }
  }

  // ── Device activate/deactivate ──
  async function handleToggleDeviceActive(deviceCode, currentActive) {
    const isActive = currentActive !== false;
    await updateDevice(deviceCode, { isActive: !isActive });
    await load();
  }

  async function handleDeleteDevice(deviceCode) {
    if (!confirm("Delete " + deviceCode + " from catalog? This cannot be undone. The device will need to be re-registered.")) return;
    try {
      await deleteDeviceFromCatalog(deviceCode);
      await load();
    } catch (err) { alert(err.message); }
  }

  // Convert Firestore Timestamp or Date or number → "yyyy-mm-dd" string
  // for <input type="date">. Returns "" for nullish inputs.
  function toDateInputValue(v) {
    if (!v) return "";
    const d = v.toDate ? v.toDate() : (v instanceof Date ? v : new Date(v));
    if (isNaN(d.getTime())) return "";
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  }

  // Human-readable "05 Jan 2027" for display.
  function formatWarrantyDate(v) {
    if (!v) return "—";
    const d = v.toDate ? v.toDate() : (v instanceof Date ? v : new Date(v));
    if (isNaN(d.getTime())) return "—";
    return d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
  }

  // Open the warranty edit modal for a device. Pre-fills the three
  // inputs from the device's current catalog values; falls back to
  // today + 12 months if none set yet (operator hasn't run seed).
  function openWarrantyEdit(d) {
    const activated = d.warrantyActivatedAt;
    const expires   = d.warrantyExpiresAt;
    const duration  = Number.isFinite(d.warrantyDurationMonths) ? d.warrantyDurationMonths : 12;
    setWarrantyActivatedStr(toDateInputValue(activated) || toDateInputValue(new Date()));
    setWarrantyExpiresStr  (toDateInputValue(expires)   || toDateInputValue(new Date(Date.now() + 365 * 86400000)));
    setWarrantyDurationMonths(duration);
    setWarrantyManualExpiry(false);
    setWarrantyError("");
    setWarrantyEdit(d);
  }

  // Add N months to a date (preserves day-of-month where possible, clamps
  // to last day of target month for Feb 30 → Feb 28 cases).
  function addMonths(iso, months) {
    const [y, m, d] = iso.split("-").map(Number);
    const base = new Date(Date.UTC(y, m - 1 + months, 1));
    const lastDay = new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth() + 1, 0)).getUTCDate();
    base.setUTCDate(Math.min(d, lastDay));
    const pad = (n) => String(n).padStart(2, "0");
    return `${base.getUTCFullYear()}-${pad(base.getUTCMonth() + 1)}-${pad(base.getUTCDate())}`;
  }

  // Edit activation: if the operator hasn't manually touched expiry,
  // shift expiry by the same delta so duration stays constant.
  function onWarrantyActivatedChange(newIso) {
    if (!warrantyManualExpiry && warrantyActivatedStr && warrantyExpiresStr) {
      const oldAct = new Date(warrantyActivatedStr);
      const newAct = new Date(newIso);
      const delta  = newAct - oldAct;
      if (!isNaN(delta)) {
        const shifted = new Date(new Date(warrantyExpiresStr).getTime() + delta);
        setWarrantyExpiresStr(toDateInputValue(shifted));
      }
    }
    setWarrantyActivatedStr(newIso);
  }

  // Duration preset dropdown → recompute expiry from activation + N months.
  function onWarrantyDurationChange(months) {
    setWarrantyDurationMonths(months);
    if (warrantyActivatedStr) {
      setWarrantyExpiresStr(addMonths(warrantyActivatedStr, months));
    }
    setWarrantyManualExpiry(false);
  }

  // Explicit expiry edit — locks auto-shift for this session.
  function onWarrantyExpiresChange(newIso) {
    setWarrantyExpiresStr(newIso);
    setWarrantyManualExpiry(true);
  }

  async function handleSaveWarranty() {
    const act = warrantyActivatedStr ? new Date(warrantyActivatedStr) : null;
    const exp = warrantyExpiresStr   ? new Date(warrantyExpiresStr)   : null;
    if (!act || isNaN(act.getTime())) { setWarrantyError("Activation date is required."); return; }
    if (!exp || isNaN(exp.getTime())) { setWarrantyError("Expiry date is required."); return; }
    if (exp <= act) { setWarrantyError("Expiry must be after activation."); return; }

    setWarrantySaving(true); setWarrantyError("");
    try {
      await setDeviceWarranty(warrantyEdit.deviceCode, {
        activatedAt:    act,
        expiresAt:      exp,
        durationMonths: warrantyDurationMonths,
      });
      setWarrantyEdit(null);
      await load();
    } catch (e) {
      setWarrantyError(e.message || "Save failed.");
    } finally {
      setWarrantySaving(false);
    }
  }

  // Idempotent bulk seed. Only touches devices with no warrantyActivatedAt
  // — admin-edited devices stay untouched. See seedDeviceWarranties()
  // comment in firebase/db.js for how activation is computed per device.
  async function handleSeedWarranties() {
    setSeedWarrantyRunning(true);
    setSeedWarrantyResult(null);
    try {
      const r = await seedDeviceWarranties();
      setSeedWarrantyResult(r);
      await load();
    } catch (e) {
      setSeedWarrantyResult({ error: e.message || "Seed failed" });
    } finally {
      setSeedWarrantyRunning(false);
    }
  }

  // Open the bulk warranty modal. Pre-fills today + 12 months as a sane
  // default; admin typically picks the real install month.
  function openBulkWarranty() {
    if (selectedForPrint.size === 0) return;
    setBulkWarrantyActStr(toDateInputValue(new Date()));
    setBulkWarrantyExpStr(toDateInputValue(new Date(Date.now() + 365 * 86400000)));
    setBulkWarrantyMonths(12);
    setBulkWarrantyManual(false);
    setBulkWarrantyError("");
    setBulkWarrantyResult(null);
    setBulkWarrantyProgress(null);
    setBulkWarrantyOpen(true);
  }

  // Same auto-shift behavior as single-device warranty: editing activation
  // moves expiry by the same delta unless admin manually edited expiry.
  function onBulkWarrantyActChange(newIso) {
    if (!bulkWarrantyManual && bulkWarrantyActStr && bulkWarrantyExpStr) {
      const oldAct = new Date(bulkWarrantyActStr);
      const newAct = new Date(newIso);
      const delta  = newAct - oldAct;
      if (!isNaN(delta)) {
        const shifted = new Date(new Date(bulkWarrantyExpStr).getTime() + delta);
        setBulkWarrantyExpStr(toDateInputValue(shifted));
      }
    }
    setBulkWarrantyActStr(newIso);
  }

  function onBulkWarrantyDurationChange(months) {
    setBulkWarrantyMonths(months);
    if (bulkWarrantyActStr) setBulkWarrantyExpStr(addMonths(bulkWarrantyActStr, months));
    setBulkWarrantyManual(false);
  }

  function onBulkWarrantyExpChange(newIso) {
    setBulkWarrantyExpStr(newIso);
    setBulkWarrantyManual(true);
  }

  async function handleBulkWarrantySave() {
    const act = bulkWarrantyActStr ? new Date(bulkWarrantyActStr) : null;
    const exp = bulkWarrantyExpStr ? new Date(bulkWarrantyExpStr) : null;
    if (!act || isNaN(act.getTime())) { setBulkWarrantyError("Activation date is required."); return; }
    if (!exp || isNaN(exp.getTime())) { setBulkWarrantyError("Expiry date is required."); return; }
    if (exp <= act) { setBulkWarrantyError("Expiry must be after activation."); return; }

    const codes = [...selectedForPrint];
    setBulkWarrantyRunning(true);
    setBulkWarrantyError("");
    setBulkWarrantyProgress({ done: 0, total: codes.length });
    try {
      const r = await bulkSetDeviceWarranty(
        codes,
        { activatedAt: act, expiresAt: exp, durationMonths: bulkWarrantyMonths },
        (done, total) => setBulkWarrantyProgress({ done, total }),
      );
      setBulkWarrantyResult(r);
      await load();
    } catch (e) {
      setBulkWarrantyError(e.message || "Bulk save failed.");
    } finally {
      setBulkWarrantyRunning(false);
    }
  }

  // Compute "in warranty / expires in N days / expired N days ago" status
  // for display. Returns { label, tone }. Tone drives the chip color.
  function warrantyStatus(d) {
    if (!d.warrantyExpiresAt) return { label: "Not set", tone: "gray" };
    const expMs = (d.warrantyExpiresAt.toDate ? d.warrantyExpiresAt.toDate() : new Date(d.warrantyExpiresAt)).getTime();
    const now   = Date.now();
    const daysLeft = Math.round((expMs - now) / 86400000);
    if (daysLeft < 0)  return { label: `Expired ${-daysLeft}d ago`,   tone: "red"    };
    if (daysLeft < 30) return { label: `Expires in ${daysLeft}d`,     tone: "amber"  };
    return { label: "In warranty", tone: "green" };
  }

  // ══════════════════════════════════════════════
  // WebSerial — same pattern as working admin.html
  // Terminal uses DOM innerHTML, not React state
  // ══════════════════════════════════════════════

  function logTerminal(msg) {
    const el = terminalRef.current;
    if (!el) return;
    const ts = new Date().toLocaleTimeString();
    el.innerHTML += "[" + ts + "] " + msg + "\n";
    el.scrollTop = el.scrollHeight;
  }

  async function connectSerial() {
    try {
      const port = await navigator.serial.requestPort();
      await port.open({ baudRate: 115200 });

      // Prevent ESP32 reset by disabling DTR/RTS
      await port.setSignals({ dataTerminalReady: false, requestToSend: false });

      const reader = port.readable.getReader();

      serialRef.current = { port, reader, writer: null, active: true, buffer: "" };
      setSerialConnected(true);
      setSerialDeviceCode("");
      setSerialDeviceInfo(null);
      if (terminalRef.current) terminalRef.current.innerHTML = "";
      logTerminal("Connected to ESP32");

      // Background read — raw bytes, decode manually
      const textDecoder = new TextDecoder();
      (async function readLoop() {
        const s = serialRef.current;
        try {
          while (s.active && s.reader) {
            const { value, done } = await s.reader.read();
            if (done) break;
            if (!value) continue;
            const text = textDecoder.decode(value, { stream: true });
            s.buffer += text;
            let idx;
            while ((idx = s.buffer.indexOf("\n")) !== -1) {
              const line = s.buffer.substring(0, idx).trim();
              s.buffer = s.buffer.substring(idx + 1);
              if (line.length > 0) {
                logTerminal("ESP32: " + line);
                // Parse — only these few setStates (triggered once per info block)
                const cm = line.match(/SF-[A-Z0-9]{8}-SN/);
                if (cm) setSerialDeviceCode(cm[0]);
                if (line.includes("SENSOR (0x02)")) setSerialDeviceInfo(p => ({ ...p, deviceClass: 2 }));
                if (line.includes("VALVE (0x01)")) setSerialDeviceInfo(p => ({ ...p, deviceClass: 1 }));
                if (line.includes("MOTOR (0x03)")) setSerialDeviceInfo(p => ({ ...p, deviceClass: 3 }));
                if (line.includes("DIP (0x01)")) setSerialDeviceInfo(p => ({ ...p, sensorType: 1 }));
                if (line.includes("ULTRASONIC (0x02)")) setSerialDeviceInfo(p => ({ ...p, sensorType: 2 }));
                const cnt = line.match(/Sensor Count:\s*(\d+)/);
                if (cnt) setSerialDeviceInfo(p => ({ ...p, sensorCount: parseInt(cnt[1]) }));
                const fw = line.match(/Firmware:\s*(\S+)/);
                if (fw) setSerialDeviceInfo(p => ({ ...p, firmwareVersion: fw[1] }));
                const mac = line.match(/MAC:\s*(\S+)/);
                if (mac) setSerialDeviceInfo(p => ({ ...p, macAddress: mac[1] }));
              }
            }
          }
        } catch (err) {
          if (s.active) logTerminal("Read error: " + err.message);
        }
      })();

      // Auto-send ADMIN after boot
      setTimeout(() => sendSerialCmd("ADMIN"), 3000);
    } catch (err) {
      if (err.name !== "NotFoundError") alert("Serial error: " + err.message);
    }
  }

  async function sendSerialCmd(cmd) {
    const s = serialRef.current;
    if (!s.active || !s.port?.writable) return;
    try {
      // Release reader, write raw bytes, re-acquire reader
      if (s.reader) { await s.reader.cancel(); s.reader = null; }
      const writer = s.port.writable.getWriter();
      await writer.write(new TextEncoder().encode(cmd + "\n"));
      writer.releaseLock();
      logTerminal("Sent: " + cmd);
      // Re-start reading
      s.reader = s.port.readable.getReader();
      const td = new TextDecoder();
      (async () => {
        try {
          while (s.active && s.reader) {
            const { value, done } = await s.reader.read();
            if (done) break;
            if (!value) continue;
            const text = td.decode(value, { stream: true });
            s.buffer += text;
            let idx;
            while ((idx = s.buffer.indexOf("\n")) !== -1) {
              const line = s.buffer.substring(0, idx).trim();
              s.buffer = s.buffer.substring(idx + 1);
              if (line.length > 0) {
                logTerminal("ESP32: " + line);
                const cm = line.match(/SF-[A-Z0-9]{8}-SN/);
                if (cm) setSerialDeviceCode(cm[0]);
                if (line.includes("SENSOR (0x02)")) setSerialDeviceInfo(p => ({...p, deviceClass: 2}));
                if (line.includes("VALVE (0x01)")) setSerialDeviceInfo(p => ({...p, deviceClass: 1}));
                if (line.includes("MOTOR (0x03)")) setSerialDeviceInfo(p => ({...p, deviceClass: 3}));
                if (line.includes("DIP (0x01)")) setSerialDeviceInfo(p => ({...p, sensorType: 1}));
                if (line.includes("ULTRASONIC (0x02)")) setSerialDeviceInfo(p => ({...p, sensorType: 2}));
                const cnt = line.match(/Sensor Count:\s*(\d+)/);
                if (cnt) setSerialDeviceInfo(p => ({...p, sensorCount: parseInt(cnt[1])}));
                const fw = line.match(/Firmware:\s*(\S+)/);
                if (fw) setSerialDeviceInfo(p => ({...p, firmwareVersion: fw[1]}));
                const mac = line.match(/MAC:\s*(\S+)/);
                if (mac) setSerialDeviceInfo(p => ({...p, macAddress: mac[1]}));
              }
            }
          }
        } catch (err) {
        }
      })();
    } catch (err) {
      logTerminal("Send error: " + err.message);
    }
  }

  async function disconnectSerial() {
    const s = serialRef.current;
    s.active = false;
    try {
      if (s.reader) { await s.reader.cancel(); s.reader = null; }
      if (s.port) { await s.port.close(); s.port = null; }
    } catch {}
    serialRef.current = { port: null, reader: null, writer: null, active: false, buffer: "" };
    setSerialConnected(false);
    logTerminal("Disconnected");
  }

  async function registerSerialDevice() {
    if (!serialDeviceCode) { alert("No device code detected. Press Get Device Info."); return; }
    try {
      await registerDevice(serialDeviceCode, {
        deviceClass: serialDeviceInfo?.deviceClass || 2,
        sensorType: serialDeviceInfo?.sensorType || 1,
        sensorCount: serialDeviceInfo?.sensorCount || 4,
        firmwareVersion: serialDeviceInfo?.firmwareVersion || "1.0.0",
        macAddress: serialDeviceInfo?.macAddress || "",
      });
      await load();
      setQrDevice(serialDeviceCode);
      setTab("registered");
      logTerminal("Registered: " + serialDeviceCode);
    } catch (err) { alert(err.message); }
  }

  // ── QR Scanner ──
  async function startQrScanner() {
    setShowQrScanner(true);
    try {
      const { Html5Qrcode } = await import("html5-qrcode");
      const scanner = new Html5Qrcode("admin-qr-reader");
      qrScannerRef.current = scanner;
      await scanner.start({ facingMode: "environment" }, { fps: 10, qrbox: 250 }, (text) => {
        // Handles WiFi-QR (new factory stickers with D: field), deep-link
        // URLs, and bare device codes (legacy stickers). Returns null on
        // anything unrecognised so we alert instead of silently feeding
        // the manual-add form with garbage (e.g. the SSID string).
        const code = extractDeviceCode(text);
        stopQrScanner();
        if (!code) {
          alert("Unrecognised QR. Expected a SenseFlow device sticker.");
          return;
        }
        setManualForm((prev) => ({ ...prev, deviceCode: code }));
        setShowManualAdd(true);
      });
    } catch (err) { alert("Camera error: " + err.message); setShowQrScanner(false); }
  }

  async function stopQrScanner() {
    if (qrScannerRef.current) { try { await qrScannerRef.current.stop(); } catch {} qrScannerRef.current = null; }
    setShowQrScanner(false);
  }

  // ── Bulk QR ──
  function togglePrintSelect(code) {
    setSelectedForPrint((prev) => { const next = new Set(prev); if (next.has(code)) next.delete(code); else next.add(code); return next; });
  }
  function selectAllForPrint() {
    setSelectedForPrint(selectedForPrint.size === filteredRegistered.length ? new Set() : new Set(filteredRegistered.map((d) => d.deviceCode)));
  }

  // Helper — pull owner info for a device. Devices store ownerUid; we look
  // up the user, then their org if any. Returns null for unowned/orphan devices.
  function ownerInfoFor(device) {
    const owner = usersMap[device.ownerUid];
    if (!owner) return null;
    const org = owner.orgId ? orgsMap[owner.orgId] : null;
    return {
      uid:      owner.uid,
      name:     owner.displayName || owner.email || owner.uid,
      email:    owner.email || "",
      orgId:    owner.orgId || null,
      orgName:  org ? (org.name || org.orgId) : null,
      // Treat anyone with an orgId as "group", everyone else as "individual".
      // Matches your existing user model: registerWithEmail sets role:individual
      // when there's no org and orgId:null.
      type:     owner.orgId ? "group" : "individual",
    };
  }

  // Device-class-aware online check — matches Dashboard/Kiosk logic so
  // the admin "Online" filter and OTA queue gate agree with what the
  // customer sees on their tile. Two branches:
  //   • Pumps (deviceClass=4) never write /info/online + /info/lastSeen;
  //     they only push /live on state change plus a periodic heartbeat
  //     (5 min in v117.0.1+). Derive online from /live.ts freshness with
  //     a 10-min window — catches one missed heartbeat while still
  //     flagging real WiFi loss within an hour.
  //   • Everything else keeps the classic /info/online + lastSeen check.
  //     Sensor/valve/motor firmware writes those on every heartbeat.
  const STALE_MS      = 15 * 60 * 1000;
  const PUMP_STALE_MS = 10 * 60 * 1000;
  function isDeviceOnline(info, live) {
    if ((info?.deviceClass ?? 0) === 4) {
      const ts = live?.ts;
      return ts ? (Date.now() - ts) <= PUMP_STALE_MS : false;
    }
    if (!info?.online) return false;
    const lastSeen = info.lastSeen;
    if (!lastSeen) return false;
    return Date.now() - lastSeen <= STALE_MS;
  }

  // Apply the filter bar to the registered list. Each filter is independent
  // and skipped when set to "all" / empty.
  const filteredRegistered = useMemo(() => {
    return registered.filter((d) => {
      const info  = infoMap[d.deviceCode] || {};
      const live  = liveMap[d.deviceCode] || null;
      const cfg   = configMap[d.deviceCode] || {};
      const owner = ownerInfoFor(d);
      const online = isDeviceOnline(info, live);

      if (filterClass !== "all" && String(d.deviceClass) !== filterClass) return false;
      if (filterFirmware && !String(info.firmwareVersion || "").toLowerCase().includes(filterFirmware.toLowerCase())) return false;
      if (filterStatus === "online"  && !online) return false;
      if (filterStatus === "offline" &&  online) return false;
      if (filterDiag      === "on"  && !cfg.diagnosticsOn) return false;
      if (filterDiag      === "off" &&  cfg.diagnosticsOn) return false;
      if (filterNotify    === "on"  && !cfg.notifyOn)      return false;
      if (filterNotify    === "off" &&  cfg.notifyOn)      return false;
      if (filterAnalytics === "on"  && !cfg.analyticsOn)   return false;
      if (filterAnalytics === "off" &&  cfg.analyticsOn)   return false;

      // Owner-type filter — group customers vs individual buyers.
      if (filterOwnerType === "individual" && (!owner || owner.type !== "individual")) return false;
      if (filterOwnerType === "group"      && (!owner || owner.type !== "group"))      return false;

      // Specific org filter — matches EITHER:
      //   (a) device's owner user belongs to filterOrg, OR
      //   (b) device is attached directly to filterOrg via
      //       orgDevices/<filterOrg>/devices/<deviceCode>
      // The old check only handled (a), which missed every org-attached
      // device whose ownerUid was null (common for devices registered
      // by a super-admin before being assigned to a user).
      if (filterOrg !== "all") {
        const ownerOrg    = owner?.orgId || null;
        const attachedOrg = deviceOrgMap[d.deviceCode] || null;
        if (ownerOrg !== filterOrg && attachedOrg !== filterOrg) return false;
      }

      // Free-text owner search — matches user name, email, or org name.
      if (filterOwner) {
        const t = filterOwner.toLowerCase();
        const blob = owner
          ? `${owner.name} ${owner.email} ${owner.orgName || ""}`.toLowerCase()
          : "";
        if (!blob.includes(t)) return false;
      }

      if (filterSearch) {
        const t = filterSearch.toLowerCase();
        const blob = `${d.deviceCode} ${d.deviceName || ""} ${d.location || ""}`.toLowerCase();
        if (!blob.includes(t)) return false;
      }
      return true;
    });
  }, [registered, infoMap, liveMap, configMap, usersMap, orgsMap, deviceOrgMap, filterClass, filterFirmware, filterStatus, filterDiag, filterNotify, filterAnalytics, filterOwnerType, filterOrg, filterOwner, filterSearch]);

  // Drop selections that no longer match the active filter so the bulk
  // "Apply to N" count stays honest. Without this, admin could narrow the
  // filter and still have stale codes hidden from view but counted.
  useEffect(() => {
    setSelectedForPrint((prev) => {
      const visible = new Set(filteredRegistered.map((d) => d.deviceCode));
      const next = new Set();
      prev.forEach((c) => { if (visible.has(c)) next.add(c); });
      return next.size === prev.size ? prev : next;
    });
  }, [filteredRegistered]);

  // Distinct firmware versions seen across the fleet (for the datalist).
  const firmwareVersionOptions = useMemo(() => {
    const set = new Set();
    Object.values(infoMap).forEach((info) => { if (info?.firmwareVersion) set.add(info.firmwareVersion); });
    return Array.from(set).sort();
  }, [infoMap]);

  const activeFilterCount =
    (filterClass     !== "all" ? 1 : 0) +
    (filterStatus    !== "all" ? 1 : 0) +
    (filterDiag      !== "all" ? 1 : 0) +
    (filterNotify    !== "all" ? 1 : 0) +
    (filterAnalytics !== "all" ? 1 : 0) +
    (filterOwnerType !== "all" ? 1 : 0) +
    (filterOrg       !== "all" ? 1 : 0) +
    (filterFirmware ? 1 : 0) +
    (filterOwner    ? 1 : 0) +
    (filterSearch   ? 1 : 0);

  function clearAllFilters() {
    setFilterClass("all");
    setFilterFirmware("");
    setFilterStatus("all");
    setFilterDiag("all");
    setFilterNotify("all");
    setFilterAnalytics("all");
    setFilterOwnerType("all");
    setFilterOrg("all");
    setFilterOwner("");
    setFilterSearch("");
  }

  function openDeviceViewer(code) {
    // Clean up previous listeners
    viewUnsubRef.current.forEach(u => u());
    viewUnsubRef.current = [];
    setViewLive(null);
    setViewInfo(null);
    setViewConfig(null);
    setViewDevice(code);
    // Attach live listeners
    const unLive = listenToDeviceLive(code, (data) => setViewLive(data));
    const unInfo = listenToDeviceInfo(code, (data) => setViewInfo(data));
    const unConfig = listenToValveConfig(code, (data) => setViewConfig(data));
    viewUnsubRef.current = [unLive, unInfo, unConfig];
  }

  function closeDeviceViewer() {
    viewUnsubRef.current.forEach(u => u());
    viewUnsubRef.current = [];
    setViewDevice(null);
    setViewLive(null);
    setViewInfo(null);
    setViewConfig(null);
  }

  const subscribeUrl = (code) => `${window.location.origin}/subscribe?code=${code}`;

  // Sticker preset + layout chooser shared between the single QR modal
  // and the bulk print modal. Reads/writes the parent qrPrintSettings
  // state — defined inline (not extracted) so the localStorage-persisted
  // settings stay in one place and the panel re-renders with current
  // values whenever either modal opens.
  function StickerSettingsPanel() {
    const dims = resolveStickerDims(qrPrintSettings);
    return (
      <div className="bg-gray-50 border border-gray-200 rounded-lg p-3 mb-4 text-left">
        <div className="text-xs font-semibold text-gray-700 mb-2">Sticker settings (saved on this browser)</div>
        <div className="grid grid-cols-2 gap-2 text-xs">
          <label className="flex flex-col">
            <span className="text-gray-500 mb-0.5">Size</span>
            <select
              value={qrPrintSettings.preset}
              onChange={(e) => setQrPrintSettings({ ...qrPrintSettings, preset: e.target.value })}
              className="border rounded px-2 py-1 bg-white"
            >
              {QR_PRINT_PRESETS.map((p) => (<option key={p.id} value={p.id}>{p.label}</option>))}
            </select>
          </label>
          <label className="flex flex-col">
            <span className="text-gray-500 mb-0.5">Layout</span>
            <select
              value={qrPrintSettings.layout}
              onChange={(e) => setQrPrintSettings({ ...qrPrintSettings, layout: e.target.value })}
              className="border rounded px-2 py-1 bg-white"
            >
              <option value="thermal">Thermal roll (one per page)</option>
              <option value="grid">A4 grid (many per sheet)</option>
              <option value="bluetooth">Bluetooth thermal printer</option>
            </select>
          </label>
          {qrPrintSettings.preset === "custom" && (
            <>
              <label className="flex flex-col">
                <span className="text-gray-500 mb-0.5">Width (mm)</span>
                <input type="number" min="15" max="200" value={qrPrintSettings.widthMm}
                  onChange={(e) => setQrPrintSettings({ ...qrPrintSettings, widthMm: Number(e.target.value) })}
                  className="border rounded px-2 py-1" />
              </label>
              <label className="flex flex-col">
                <span className="text-gray-500 mb-0.5">Height (mm)</span>
                <input type="number" min="10" max="200" value={qrPrintSettings.heightMm}
                  onChange={(e) => setQrPrintSettings({ ...qrPrintSettings, heightMm: Number(e.target.value) })}
                  className="border rounded px-2 py-1" />
              </label>
            </>
          )}
          {qrPrintSettings.layout === "grid" && (
            <label className="flex flex-col">
              <span className="text-gray-500 mb-0.5">Columns on A4</span>
              <input type="number" min="1" max="8" value={qrPrintSettings.gridCols}
                onChange={(e) => setQrPrintSettings({ ...qrPrintSettings, gridCols: Number(e.target.value) })}
                className="border rounded px-2 py-1" />
            </label>
          )}
        </div>
        <div className="text-[10px] text-gray-500 mt-2">
          Effective sticker: <strong>{dims.widthMm} × {dims.heightMm} mm</strong> ·
          {" "}{showNameOnSticker(dims.widthMm, dims.heightMm) ? "code + name" : "code only (size too small for name)"} ·
          {" "}{qrPrintSettings.layout === "thermal"
                ? "one sticker per page"
                : qrPrintSettings.layout === "grid"
                  ? "A4 grid"
                  : "sends directly to a paired Bluetooth thermal printer (TSPL)"}
        </div>
        {qrPrintSettings.layout === "bluetooth" && !navigator.bluetooth && (
          <div className="text-[10px] text-red-600 mt-1">
            This browser doesn't support Web Bluetooth. Use Chrome / Edge on desktop or Android.
          </div>
        )}
      </div>
    );
  }

  if (loading) {
    return <div className="flex justify-center py-10"><div className="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600"></div></div>;
  }

  return (
    <div>
      <div className="flex items-center justify-between mb-6">
        <h1 className="text-2xl font-bold text-gray-900">Devices</h1>
        <div className="flex flex-wrap gap-2">
          {webSerialSupported && !serialConnected && (
            <button onClick={connectSerial} className="px-4 py-2 rounded-lg text-sm font-medium bg-gray-900 text-white hover:bg-gray-800">
              Connect Serial
            </button>
          )}
          {serialConnected && (
            <button onClick={disconnectSerial} className="px-4 py-2 rounded-lg text-sm font-medium bg-red-100 text-red-700">
              Disconnect Serial
            </button>
          )}
          <button onClick={showQrScanner ? stopQrScanner : startQrScanner}
            className={`px-4 py-2 rounded-lg text-sm font-medium ${showQrScanner ? "bg-red-100 text-red-700" : "bg-purple-600 text-white hover:bg-purple-700"}`}>
            {showQrScanner ? "Stop Scanner" : "Scan QR"}
          </button>
          <button onClick={() => { setSeedWarrantyResult(null); setSeedWarrantyOpen(true); }}
            className="bg-emerald-600 text-white px-4 py-2 rounded-lg text-sm font-medium hover:bg-emerald-700">
            🛡️ Seed Warranty
          </button>
          {/* Owner-device snapshot CSV. All data comes from maps
              AdminDevices already has loaded (orgs, users, registered,
              deviceOrgMap) — zero Firebase cost. Intended use:
              super-admin pulls a "before" snapshot pre-deploying any
              ownership-model change, "after" post-deploy, diffs in
              Excel. Also useful for routine fleet reconciliation. */}
          <button
            onClick={() => downloadOwnerDeviceCsv({
              registered,
              orgs: Object.values(orgsMap),
              users: Object.values(usersMap),
              deviceOrgMap,
            })}
            disabled={loading || Object.keys(orgsMap).length === 0}
            className="bg-slate-700 text-white px-4 py-2 rounded-lg text-sm font-medium hover:bg-slate-800 disabled:opacity-50"
            title="Download current owner → devices mapping as CSV"
          >
            📥 Export CSV
          </button>
          <button onClick={() => setShowManualAdd(!showManualAdd)}
            className="bg-blue-600 text-white px-4 py-2 rounded-lg text-sm font-medium hover:bg-blue-700">
            + Add Manually
          </button>
        </div>
      </div>

      {/* WebSerial Panel */}
      {serialConnected && (
        <div className="bg-gray-900 rounded-xl p-4 mb-4">
          <div className="flex items-center justify-between mb-3">
            <p className="text-green-400 text-sm font-mono">Serial Monitor Connected</p>
            <div className="flex gap-2">
              <button onClick={() => sendSerialCmd("ADMIN")} className="px-3 py-1 bg-blue-600 text-white rounded text-xs">Get Device Info</button>
              <button onClick={() => sendSerialCmd("STATUS")} className="px-3 py-1 bg-gray-700 text-white rounded text-xs">Status</button>
            </div>
          </div>
          <pre ref={terminalRef} className="bg-black rounded-lg p-3 h-40 overflow-y-auto font-mono text-xs text-green-300 whitespace-pre-wrap" />
          {serialDeviceCode && (
            <div className="bg-gray-800 rounded-lg p-3 mt-3 flex items-center justify-between">
              <div>
                <p className="text-white font-mono text-sm font-bold">{serialDeviceCode}</p>
                <p className="text-gray-400 text-xs">
                  {DEVICE_CLASS[serialDeviceInfo?.deviceClass] || "Sensor"}
                  {HAS_SENSORS[serialDeviceInfo?.deviceClass] && <>
                    {" | "}{SENSOR_TYPE[serialDeviceInfo?.sensorType] || "DIP"}
                    {" | "}{serialDeviceInfo?.sensorCount || "?"} sensors
                  </>}
                </p>
              </div>
              <button onClick={registerSerialDevice} className="bg-green-600 text-white px-4 py-2 rounded-lg text-sm font-medium hover:bg-green-700">
                Add to Catalog
              </button>
            </div>
          )}
          {/* WiFi Config via Serial */}
          <div className="bg-gray-800 rounded-lg p-3 mt-3">
            <p className="text-gray-400 text-xs font-semibold mb-2">WiFi Setup via Serial</p>
            <div className="flex gap-2">
              <input type="text" id="serial-wifi-ssid" placeholder="SSID"
                className="flex-1 px-3 py-1.5 bg-gray-700 text-white border border-gray-600 rounded text-xs font-mono" />
              <input type="password" id="serial-wifi-pass" placeholder="Password"
                className="flex-1 px-3 py-1.5 bg-gray-700 text-white border border-gray-600 rounded text-xs font-mono" />
              <button onClick={() => {
                const ssid = document.getElementById("serial-wifi-ssid").value.trim();
                const pass = document.getElementById("serial-wifi-pass").value;
                if (!ssid) { alert("SSID required"); return; }
                sendSerialCmd("WIFI " + ssid + (pass ? " " + pass : ""));
              }} className="px-4 py-1.5 bg-blue-600 text-white rounded text-xs font-medium hover:bg-blue-700 whitespace-nowrap">
                Send WiFi
              </button>
            </div>
            <p className="text-gray-500 text-[10px] mt-1">Device will save credentials and restart automatically</p>
          </div>
        </div>
      )}

      {/* QR Scanner */}
      {showQrScanner && (
        <div className="bg-white rounded-xl border border-purple-200 p-4 mb-4">
          <p className="text-sm font-semibold text-gray-700 mb-3">Scan device QR code to register</p>
          <div id="admin-qr-reader" className="mb-3" />
          <button onClick={stopQrScanner} className="w-full bg-red-500 text-white py-2 rounded-lg text-sm font-medium">Cancel</button>
        </div>
      )}

      {/* Manual add form */}
      {showManualAdd && (
        <form onSubmit={handleManualRegister} className="bg-white rounded-xl border border-blue-200 p-4 mb-4 space-y-3">
          <p className="text-sm font-semibold text-gray-700">Manual Device Registration</p>
          <input type="text" placeholder="Device Code (e.g. SF-XXXXXXXX-SN)" value={manualForm.deviceCode}
            onChange={(e) => setManualForm({ ...manualForm, deviceCode: e.target.value.toUpperCase() })}
            className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm font-mono" required />
          <p className="text-xs text-gray-400">Device config is auto-detected when it connects. Optional overrides below:</p>
          <details className="mt-1">
            <summary className="text-xs text-blue-600 cursor-pointer">Advanced config (optional)</summary>
            <div className="grid grid-cols-3 gap-2 mt-2">
              <select value={manualForm.deviceClass} onChange={(e) => setManualForm({ ...manualForm, deviceClass: e.target.value })}
                className="px-3 py-2 border border-gray-300 rounded-lg text-sm">
                <option value={1}>Valve</option><option value={2}>Sensor</option><option value={3}>Motor</option>
              </select>
              <select value={manualForm.sensorType} onChange={(e) => setManualForm({ ...manualForm, sensorType: e.target.value })}
                className="px-3 py-2 border border-gray-300 rounded-lg text-sm">
                <option value={0}>No Sensor</option><option value={1}>DIP</option><option value={2}>Ultrasonic</option>
              </select>
              <input type="number" min="0" max="6" placeholder="Count" value={manualForm.sensorCount}
                onChange={(e) => setManualForm({ ...manualForm, sensorCount: e.target.value })}
                className="px-3 py-2 border border-gray-300 rounded-lg text-sm" />
            </div>
          </details>
          <input type="text" placeholder="Device Name (optional)" value={manualForm.deviceName}
            onChange={(e) => setManualForm({ ...manualForm, deviceName: e.target.value })}
            className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm" />
          <input type="text" placeholder="Location (optional)" value={manualForm.location}
            onChange={(e) => setManualForm({ ...manualForm, location: e.target.value })}
            className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm" />
          <div className="flex gap-2">
            <button type="submit" className="bg-green-600 text-white px-4 py-2 rounded-lg text-sm font-medium">Register</button>
            <button type="button" onClick={() => setShowManualAdd(false)} className="bg-gray-100 text-gray-600 px-4 py-2 rounded-lg text-sm">Cancel</button>
          </div>
        </form>
      )}

      {/* Tabs */}
      <div className="flex gap-2 mb-4">
        <button onClick={() => setTab("pending")} className={`px-4 py-2 rounded-lg text-sm font-medium ${tab === "pending" ? "bg-yellow-100 text-yellow-800" : "bg-gray-100 text-gray-600"}`}>
          Pending ({pending.length})
        </button>
        <button onClick={() => setTab("registered")} className={`px-4 py-2 rounded-lg text-sm font-medium ${tab === "registered" ? "bg-blue-100 text-blue-800" : "bg-gray-100 text-gray-600"}`}>
          Registered ({registered.length})
        </button>
      </div>

      {/* Pending devices */}
      {tab === "pending" && (
        <div className="space-y-3">
          {pending.length === 0 ? (
            <p className="text-gray-500 text-sm py-10 text-center">No pending devices</p>
          ) : pending.map((d) => (
            <div key={d.deviceCode} className="bg-white rounded-xl border border-yellow-200 p-4">
              <div className="flex items-center justify-between">
                <div>
                  <p className="font-mono font-semibold text-sm">{d.deviceCode}</p>
                  <p className="text-xs text-gray-500">
                    {DEVICE_CLASS[d.deviceClass] || "?"}
                    {HAS_SENSORS[d.deviceClass] && <>
                      {" | "}{SENSOR_TYPE[d.sensorType] || "?"}
                      {" | "}{d.sensorCount || 0} sensors
                    </>}
                  </p>
                  {d.macAddress && <p className="text-xs text-gray-400">MAC: {d.macAddress}</p>}
                </div>
                <button onClick={async () => {
                  // Pre-fill the Device Name input with the installer's
                  // user-assigned label (typed on the device AP page and
                  // mirrored to /devices/<code>/info/userAssignedName).
                  // If the installer didn't type one, or the fetch fails,
                  // the input stays blank and admin types their own.
                  let installerName = "";
                  try {
                    const info = await getDeviceInfo(d.deviceCode);
                    installerName = (info?.userAssignedName || "").trim();
                  } catch { /* offline / permissions → blank */ }
                  setExtraFields({ deviceName: installerName, location: "", notes: "", addToObservation: false });
                  setRegisterModal({ ...d, installerName });
                }} className="bg-green-600 text-white px-4 py-2 rounded-lg text-sm font-medium hover:bg-green-700">Register</button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Registered devices */}
      {tab === "registered" && (
        <div>
          {/* Filter bar — collapsed by default, same UX as /admin/firmware.
              Lets admin narrow the list before bulk-toggling Diagnostics or
              Premium for a batch (e.g. "all sensor devices on 17.0.9 with
              diagnostics OFF" → 1 click). */}
          {registered.length > 0 && (
            <div className="bg-white rounded-xl shadow-sm border border-gray-200 mb-3">
              <button
                onClick={() => setShowFilters(!showFilters)}
                className="w-full flex items-center justify-between px-4 py-3 text-left"
              >
                <div className="flex items-center gap-2">
                  <span className="text-sm font-semibold text-gray-700">Filters</span>
                  {activeFilterCount > 0 && (
                    <span className="text-[10px] bg-blue-100 text-blue-700 px-2 py-0.5 rounded-full font-medium">
                      {activeFilterCount} active
                    </span>
                  )}
                  <span className="text-xs text-gray-500">
                    {filteredRegistered.length} of {registered.length} device{registered.length !== 1 ? "s" : ""}
                  </span>
                </div>
                <span className="text-xs text-gray-400">{showFilters ? "Hide ▲" : "Show ▼"}</span>
              </button>
              {showFilters && (
                <div className="px-4 pb-4 border-t border-gray-100">
                  <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-3 text-sm mt-3">
                    <label className="flex flex-col">
                      <span className="text-xs text-gray-500 mb-1">Class</span>
                      <select value={filterClass} onChange={(e) => setFilterClass(e.target.value)} className="border rounded px-2 py-1 text-sm">
                        <option value="all">All</option>
                        <option value="1">Valve</option>
                        <option value="2">Sensor</option>
                        <option value="3">Motor</option>
                      </select>
                    </label>
                    <label className="flex flex-col">
                      <span className="text-xs text-gray-500 mb-1">Online status</span>
                      <select value={filterStatus} onChange={(e) => setFilterStatus(e.target.value)} className="border rounded px-2 py-1 text-sm">
                        <option value="all">All</option>
                        <option value="online">Online</option>
                        <option value="offline">Offline</option>
                      </select>
                    </label>
                    <label className="flex flex-col">
                      <span className="text-xs text-gray-500 mb-1">Diagnostics</span>
                      <select value={filterDiag} onChange={(e) => setFilterDiag(e.target.value)} className="border rounded px-2 py-1 text-sm">
                        <option value="all">All</option>
                        <option value="on">ON</option>
                        <option value="off">OFF</option>
                      </select>
                    </label>
                    <label className="flex flex-col">
                      <span className="text-xs text-gray-500 mb-1">Premium notifications</span>
                      <select value={filterNotify} onChange={(e) => setFilterNotify(e.target.value)} className="border rounded px-2 py-1 text-sm">
                        <option value="all">All</option>
                        <option value="on">ON</option>
                        <option value="off">OFF</option>
                      </select>
                    </label>
                    <label className="flex flex-col">
                      <span className="text-xs text-gray-500 mb-1">Analytics (history)</span>
                      <select value={filterAnalytics} onChange={(e) => setFilterAnalytics(e.target.value)} className="border rounded px-2 py-1 text-sm">
                        <option value="all">All</option>
                        <option value="on">ON</option>
                        <option value="off">OFF</option>
                      </select>
                    </label>
                    <label className="flex flex-col">
                      <span className="text-xs text-gray-500 mb-1">Firmware version</span>
                      <input
                        list="reg-fw-versions"
                        value={filterFirmware}
                        onChange={(e) => setFilterFirmware(e.target.value)}
                        placeholder="e.g. 17.0.9"
                        className="border rounded px-2 py-1 text-sm"
                      />
                      <datalist id="reg-fw-versions">
                        {firmwareVersionOptions.map((v) => (<option key={v} value={v} />))}
                      </datalist>
                    </label>
                    <label className="flex flex-col">
                      <span className="text-xs text-gray-500 mb-1">Owner type</span>
                      <select value={filterOwnerType} onChange={(e) => setFilterOwnerType(e.target.value)} className="border rounded px-2 py-1 text-sm">
                        <option value="all">All</option>
                        <option value="individual">Individual</option>
                        <option value="group">Group / Org</option>
                      </select>
                    </label>
                    <label className="flex flex-col">
                      <span className="text-xs text-gray-500 mb-1">Organisation</span>
                      <select value={filterOrg} onChange={(e) => setFilterOrg(e.target.value)} className="border rounded px-2 py-1 text-sm">
                        <option value="all">All</option>
                        {Object.values(orgsMap).sort((a, b) => (a.name || a.orgId).localeCompare(b.name || b.orgId)).map((o) => (
                          <option key={o.orgId} value={o.orgId}>{o.name || o.orgId}</option>
                        ))}
                      </select>
                    </label>
                    <label className="flex flex-col">
                      <span className="text-xs text-gray-500 mb-1">Owner name / email</span>
                      <input
                        value={filterOwner}
                        onChange={(e) => setFilterOwner(e.target.value)}
                        placeholder="customer name or email"
                        className="border rounded px-2 py-1 text-sm"
                      />
                    </label>
                    <label className="flex flex-col md:col-span-2 lg:col-span-2">
                      <span className="text-xs text-gray-500 mb-1">Search (code, device name, location)</span>
                      <input
                        value={filterSearch}
                        onChange={(e) => setFilterSearch(e.target.value)}
                        placeholder="SF-… or location"
                        className="border rounded px-2 py-1 text-sm"
                      />
                    </label>
                  </div>
                  {activeFilterCount > 0 && (
                    <button onClick={clearAllFilters} className="mt-3 text-xs text-blue-600 hover:underline">
                      Clear all filters
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          {registered.length > 0 && (
            <div className="mb-3">
              <div className="flex items-center gap-3 mb-2 flex-wrap">
                <label className="flex items-center gap-1.5 text-xs text-gray-500 cursor-pointer">
                  <input type="checkbox" checked={filteredRegistered.length > 0 && selectedForPrint.size === filteredRegistered.length} onChange={selectAllForPrint} className="rounded" />
                  Select all {activeFilterCount > 0 ? "filtered" : ""}
                </label>
                {selectedForPrint.size > 0 && (
                  <button onClick={() => setShowBulkPrint(true)} className="px-3 py-1.5 bg-indigo-600 text-white rounded-lg text-xs font-medium hover:bg-indigo-700">
                    Print {selectedForPrint.size} QR Sticker{selectedForPrint.size !== 1 ? "s" : ""}
                  </button>
                )}
              </div>

              {/* Bulk actions panel — appears once at least one device is
                  selected. Three feature rows × ON/OFF buttons. Each click
                  confirms the count before firing. Same selection drives
                  any number of actions back-to-back. */}
              {selectedForPrint.size > 0 && (
                <div className="bg-blue-50 border border-blue-200 rounded-xl p-3">
                  <div className="text-xs font-semibold text-blue-900 mb-2">
                    Bulk actions on {selectedForPrint.size} selected device{selectedForPrint.size !== 1 ? "s" : ""}
                  </div>
                  <div className="space-y-2">
                    {[
                      { flag: "diagnosticsOn", label: "Diagnostics",            hint: "Boot log + restart reasons. Admin-only." },
                      { flag: "notifyOn",      label: "Premium notifications",  hint: "Fires Cloud Function for paying customers." },
                      { flag: "analyticsOn",   label: "Analytics (history)",    hint: "Records change-driven history rows." },
                    ].map(({ flag, label, hint }) => (
                      <div key={flag} className="flex items-center justify-between bg-white rounded-lg px-3 py-2">
                        <div className="min-w-0 mr-3">
                          <div className="text-sm font-medium text-gray-900">{label}</div>
                          <div className="text-[10px] text-gray-500 truncate">{hint}</div>
                        </div>
                        <div className="flex gap-2 flex-shrink-0">
                          <button
                            onClick={() => applyBulkFlag(flag, true)}
                            disabled={bulkBusy !== null}
                            className="px-3 py-1 text-xs font-semibold rounded-lg bg-green-600 text-white hover:bg-green-700 disabled:opacity-40"
                          >
                            {bulkBusy === `${flag}:on` ? "…" : "Enable"}
                          </button>
                          <button
                            onClick={() => applyBulkFlag(flag, false)}
                            disabled={bulkBusy !== null}
                            className="px-3 py-1 text-xs font-semibold rounded-lg bg-gray-500 text-white hover:bg-gray-600 disabled:opacity-40"
                          >
                            {bulkBusy === `${flag}:off` ? "…" : "Disable"}
                          </button>
                        </div>
                      </div>
                    ))}

                    {/* Warranty — admin-managed per-device business record.
                        Bulk variant applies the same activation + expiry
                        to every selected device. Overwrites existing values
                        silently (admin is intentionally doing bulk). Modal
                        has the same auto-shift / preset logic as the
                        per-device Warranty button. */}
                    <div className="bg-white rounded-lg px-3 py-2">
                      <div className="flex items-start justify-between gap-3 flex-wrap">
                        <div className="min-w-0 flex-1">
                          <div className="text-sm font-medium text-gray-900">Set warranty</div>
                          <div className="text-[10px] text-gray-500">
                            Apply the same activation + expiry date to every selected device.
                          </div>
                        </div>
                        <button
                          onClick={openBulkWarranty}
                          disabled={bulkBusy !== null}
                          className="px-3 py-1 text-xs font-semibold rounded-lg bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-40"
                        >
                          🛡️ Set warranty ({selectedForPrint.size})
                        </button>
                      </div>
                    </div>

                    {/* History cleanup — destructive, kept visually distinct
                        from the on/off rows. Sequential delete with live
                        progress so admin sees activity rather than a frozen
                        screen during a large sweep. */}
                    <div className="bg-white rounded-lg px-3 py-2 border-t border-red-100">
                      <div className="flex items-start justify-between gap-3 flex-wrap">
                        <div className="min-w-0 flex-1">
                          <div className="text-sm font-medium text-gray-900">History cleanup</div>
                          <div className="text-[10px] text-gray-500">
                            Permanently delete old /history entries. Keeps recent data, live state, and config.
                          </div>
                        </div>
                        <div className="flex items-center gap-2 flex-wrap">
                          <select
                            value={historyCutoffPick}
                            onChange={(e) => setHistoryCutoffPick(e.target.value)}
                            disabled={historyProgress !== null}
                            className="text-xs border rounded px-2 py-1 bg-white"
                          >
                            {HISTORY_CUTOFF_OPTIONS.map((o) => (
                              <option key={o.value} value={o.value}>{o.label}</option>
                            ))}
                          </select>
                          {historyCutoffPick === "custom" && (
                            <input
                              type="number"
                              min="1"
                              value={historyCustomDays}
                              onChange={(e) => setHistoryCustomDays(e.target.value)}
                              placeholder="days"
                              disabled={historyProgress !== null}
                              className="text-xs border rounded px-2 py-1 w-20"
                            />
                          )}
                          <button
                            onClick={handleBulkDeleteHistory}
                            disabled={historyProgress !== null}
                            className="px-3 py-1 text-xs font-semibold rounded-lg bg-red-600 text-white hover:bg-red-700 disabled:opacity-40"
                          >
                            {historyProgress
                              ? `Cleaning ${historyProgress.done}/${historyProgress.total}…`
                              : "Delete"}
                          </button>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}
          <div className="space-y-3">
            {registered.length === 0 ? (
              <p className="text-gray-500 text-sm py-10 text-center">No registered devices</p>
            ) : filteredRegistered.length === 0 ? (
              <p className="text-gray-500 text-sm py-10 text-center">
                No devices match the current filters. <button onClick={clearAllFilters} className="text-blue-600 hover:underline">Clear filters</button>
              </p>
            ) : filteredRegistered.map((d) => {
              const devActive = d.isActive !== false;
              return (
                <div key={d.deviceCode} className={`bg-white rounded-xl border p-4 ${devActive ? "border-gray-200" : "border-red-200 bg-red-50"}`}>
                  <div className="flex items-center gap-3">
                    <input type="checkbox" checked={selectedForPrint.has(d.deviceCode)} onChange={() => togglePrintSelect(d.deviceCode)} className="rounded" />
                    <div className="flex-1">
                      <div className="flex items-center gap-2">
                        <p className="font-semibold text-sm">{d.deviceName || d.deviceCode}</p>
                        {!devActive && <span className="text-xs bg-red-100 text-red-600 px-2 py-0.5 rounded-full">Inactive</span>}
                      </div>
                      <p className="font-mono text-xs text-gray-400">{d.deviceCode}</p>
                      <p className="text-xs text-gray-500">
                        {DEVICE_CLASS[d.deviceClass] || "?"}
                        {HAS_SENSORS[d.deviceClass] && <>
                          {" | "}{SENSOR_TYPE[d.sensorType] || "?"}
                          {" | "}{d.sensorCount || 0} sensors
                        </>}
                      </p>
                      {(() => {
                        const s = warrantyStatus(d);
                        const toneMap = {
                          gray:  "bg-gray-100 text-gray-600",
                          green: "bg-emerald-100 text-emerald-700",
                          amber: "bg-amber-100 text-amber-800",
                          red:   "bg-red-100 text-red-700",
                        };
                        return (
                          <p className="text-xs text-gray-500 mt-1 flex items-center gap-1.5 flex-wrap">
                            <span className={`text-[10px] px-1.5 py-0.5 rounded-full font-medium ${toneMap[s.tone]}`}>
                              🛡️ {s.label}
                            </span>
                            {d.warrantyActivatedAt && (
                              <span className="text-[11px] text-gray-500">
                                Activated {formatWarrantyDate(d.warrantyActivatedAt)} · Expires {formatWarrantyDate(d.warrantyExpiresAt)}
                              </span>
                            )}
                          </p>
                        );
                      })()}
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      <button onClick={() => openDeviceViewer(d.deviceCode)} className="px-3 py-1.5 bg-cyan-50 text-cyan-700 rounded-lg text-xs hover:bg-cyan-100">View</button>
                      <button
                        disabled={testLedState[d.deviceCode] === "waiting"}
                        onClick={() => handleTestLed(d.deviceCode)}
                        className="px-3 py-1.5 bg-green-50 text-green-600 rounded-lg text-xs hover:bg-green-100 disabled:opacity-60 disabled:cursor-not-allowed inline-flex items-center gap-1.5">
                        {testLedState[d.deviceCode] === "waiting" && (
                          <svg className="w-3 h-3 animate-spin" viewBox="0 0 24 24" fill="none">
                            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                          </svg>
                        )}
                        {testLedState[d.deviceCode] === "waiting" ? "Waiting…" : testLedState[d.deviceCode] === "noresponse" ? "No response" : "Test"}
                      </button>
                      <button onClick={() => sendRestartCommand(d.deviceCode)} className="px-3 py-1.5 bg-yellow-50 text-yellow-600 rounded-lg text-xs hover:bg-yellow-100">Restart</button>
                      <button onClick={() => setQrDevice(d.deviceCode)} className="px-3 py-1.5 bg-blue-50 text-blue-600 rounded-lg text-xs hover:bg-blue-100">QR</button>
                      <button onClick={() => setAssignOwnerFor(d)} className="px-3 py-1.5 bg-indigo-50 text-indigo-700 rounded-lg text-xs hover:bg-indigo-100">
                        Owner
                      </button>
                      <button onClick={() => openWarrantyEdit(d)} className="px-3 py-1.5 bg-emerald-50 text-emerald-700 rounded-lg text-xs hover:bg-emerald-100">
                        Warranty
                      </button>
                      <button onClick={() => handleToggleDeviceActive(d.deviceCode, d.isActive)}
                        className={`px-3 py-1.5 rounded-lg text-xs ${devActive ? "bg-red-50 text-red-600 hover:bg-red-100" : "bg-green-50 text-green-600 hover:bg-green-100"}`}>
                        {devActive ? "Deactivate" : "Activate"}
                      </button>
                      <button onClick={() => handleDeleteDevice(d.deviceCode)}
                        className="px-3 py-1.5 bg-red-50 text-red-600 rounded-lg text-xs hover:bg-red-100">
                        Delete
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Register Modal */}
      {registerModal && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-xl p-6 w-full max-w-md">
            <h3 className="font-bold text-lg mb-4">Register Device</h3>
            <div className="text-sm text-gray-600 mb-4">
              <p className="font-mono font-semibold">{registerModal.deviceCode}</p>
              <p>
                {DEVICE_CLASS[registerModal.deviceClass]}
                {HAS_SENSORS[registerModal.deviceClass] && <>
                  {" | "}{SENSOR_TYPE[registerModal.sensorType]}
                  {" | "}{registerModal.sensorCount} sensors
                </>}
              </p>
              {registerModal.installerName && (
                <p className="mt-2 px-2 py-1.5 bg-blue-50 border border-blue-200 rounded text-xs text-blue-900">
                  <span className="font-semibold">Installer set name:</span> {registerModal.installerName}
                </p>
              )}
            </div>
            <div className="space-y-3 mb-4">
              <p className="text-xs text-gray-500 font-medium">Optional details</p>
              <input type="text" placeholder="Device Name" value={extraFields.deviceName} onChange={(e) => setExtraFields({ ...extraFields, deviceName: e.target.value })}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm" />
              <input type="text" placeholder="Location" value={extraFields.location} onChange={(e) => setExtraFields({ ...extraFields, location: e.target.value })}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm" />
              <textarea placeholder="Notes" value={extraFields.notes} onChange={(e) => setExtraFields({ ...extraFields, notes: e.target.value })}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm" rows={2} />
              {/* Observation shortcut — one-click register-and-watch.
                  Auto-subscribes superadmin (isOwner forced false) so
                  the device shows on their dashboard for immediate
                  diagnostics without a second trip through Subscribe. */}
              <label className="flex items-start gap-2 text-sm text-gray-700 cursor-pointer bg-blue-50 border border-blue-200 rounded-lg px-3 py-2">
                <input
                  type="checkbox"
                  checked={extraFields.addToObservation}
                  onChange={(e) => setExtraFields({ ...extraFields, addToObservation: e.target.checked })}
                  className="mt-0.5"
                />
                <span>
                  <span className="font-medium">Also add to my dashboard</span>
                  <span className="block text-[11px] text-gray-500">Watch this device from your dashboard for diagnostics. You will not be recorded as owner.</span>
                </span>
              </label>
            </div>
            <div className="flex gap-2">
              <button onClick={() => handleApprove(registerModal.deviceCode)} className="flex-1 bg-green-600 text-white py-2 rounded-lg text-sm font-medium">Approve & Register</button>
              <button onClick={() => setRegisterModal(null)} className="px-4 py-2 bg-gray-100 text-gray-600 rounded-lg text-sm">Cancel</button>
            </div>
          </div>
        </div>
      )}

      {/* Assign Owner / Attachment Modal — superadmin has TWO orthogonal
          ownership levers here:
            1. User-level ownership (deviceCatalog.ownerUid) — who is the
               primary subscriber. Used for individual-owner tanks.
            2. Org-level attachment (orgDevices/<orgId>/devices/<code>) —
               which org (if any) this device belongs to. A device can be
               in an org AND have ownerUid null (common for org tanks
               added by super-admin before any user subscribes).
          Both sections are shown in the same modal because they relate
          to "who has this device". */}
      {assignOwnerFor && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4"
             onClick={() => !assignOwnerTransferring && setAssignOwnerFor(null)}>
          {/* Three-region layout: pinned header, scrolling body, pinned
              footer. max-h-[90vh] keeps the modal inside the viewport on
              short laptop screens (previously the modal grew taller than
              the window and sections at top/bottom got clipped). Only
              the body scrolls — header title + device code and footer
              Close button are always visible. */}
          <div
            className="bg-white rounded-xl w-full max-w-md max-h-[90vh] flex flex-col"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Pinned header */}
            <div className="p-6 pb-3 border-b border-gray-100">
              <h3 className="font-bold text-lg mb-1">Ownership & attachment</h3>
              <p className="text-xs text-gray-500">{assignOwnerFor.deviceName || assignOwnerFor.deviceCode}</p>
              <p className="font-mono text-[11px] text-gray-400">{assignOwnerFor.deviceCode}</p>
            </div>

            {/* Scrolling body — all three sections live here */}
            <div className="flex-1 overflow-y-auto p-6 pt-4">

            {/* Current state block — ONE unified ownership line so super-admin
                doesn't read "Current owner: unassigned" + "Attached to org: X"
                as two conflicting signals. Org-owned and user-owned are the
                same slot in the mental model: "who owns this device right now".
                A conflict (both set) is called out explicitly so drift is
                visible rather than silent. */}
            {(() => {
              const cur = ownerInfoFor(assignOwnerFor);
              const curOrgId = deviceOrgMap[assignOwnerFor.deviceCode] || null;
              const curOrgName = curOrgId ? (orgsMap[curOrgId]?.name || curOrgId) : null;
              const hasOrg = !!curOrgId;
              const hasUser = !!cur;
              const conflict = hasOrg && hasUser;
              return (
                <div className={`mb-4 text-xs px-3 py-2 rounded-lg border ${
                  conflict ? "bg-amber-50 border-amber-200" : "bg-gray-50 border-gray-200"
                }`}>
                  <span className="text-gray-500">Owned by: </span>
                  {conflict ? (
                    <span className="font-medium text-amber-900">
                      ⚠️ Conflict — org <strong>{curOrgName}</strong> AND individual <strong>{cur.name}</strong>. Pick one below to resolve.
                    </span>
                  ) : hasOrg ? (
                    <span className="font-medium text-gray-900">
                      🏢 <strong>{curOrgName}</strong> <span className="text-gray-500">(organisation)</span>
                    </span>
                  ) : hasUser ? (
                    <span className="font-medium text-gray-900">
                      👤 <strong>{cur.name}</strong>{cur.email ? <span className="text-gray-500"> ({cur.email})</span> : null} <span className="text-gray-500">(individual)</span>
                    </span>
                  ) : (
                    <span className="font-medium text-gray-500 italic">No owner — unassigned</span>
                  )}
                </div>
              );
            })()}

            {/* ── Section 1: user-level owner ──────────────────────
                Hidden when device is org-attached. Picking an owner here
                only makes sense when the device isn't owned by an org —
                otherwise the "owner" is the org itself, and this section
                would read as a second ownership slot that doesn't exist. */}
            {!deviceOrgMap[assignOwnerFor.deviceCode] && (
              <div className="mb-5">
                <h4 className="text-xs font-semibold text-gray-700 mb-1 uppercase tracking-wide">User owner</h4>
                <label className="block text-xs text-gray-500 mb-1">Pick a new owner from current subscribers</label>
                {assignOwnerSubs.length === 0 ? (
                  <p className="text-xs text-gray-400 italic mb-2">
                    No subscribers yet. Share the QR with someone first, or assign an organisation below.
                  </p>
                ) : (
                  <select
                    value={assignOwnerPick}
                    onChange={(e) => setAssignOwnerPick(e.target.value)}
                    className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm mb-2"
                  >
                    <option value="">— Unassigned (clear owner) —</option>
                    {assignOwnerSubs.map((s) => {
                      const u = usersMap[s.uid];
                      const label = u
                        ? `${u.displayName || u.email || s.uid.substring(0, 12)}${u.email ? ` — ${u.email}` : ""}`
                        : s.uid.substring(0, 24) + "…";
                      return (
                        <option key={s.uid} value={s.uid}>
                          {label}{s.isOwner ? " (current owner)" : ""}
                        </option>
                      );
                    })}
                  </select>
                )}
                <button
                  onClick={handleAssignOwner}
                  disabled={assignOwnerTransferring}
                  className="w-full bg-indigo-600 text-white py-1.5 rounded-lg text-sm font-medium hover:bg-indigo-700 disabled:opacity-50"
                >
                  {assignOwnerPick ? "Set user owner" : "Clear user owner"}
                </button>
              </div>
            )}

            {/* ── Section 2: unified ownership picker (org or individual) ──
                A device can belong to EITHER an org OR an individual user,
                not both. Picker shows two labelled sections with a shared
                search box so super-admin can quickly type a name/email.
                Picking "" (nothing) = release from all ownership. */}
            <div className="mb-4 pt-4 border-t border-gray-100">
              <h4 className="text-xs font-semibold text-gray-700 mb-1 uppercase tracking-wide">Ownership</h4>
              <p className="text-[11px] text-gray-500 mb-2">
                Pick an organisation OR an individual user. Transfer is atomic — any existing attachment is cleared automatically. Leave nothing picked to release the device entirely.
              </p>

              <input
                type="text"
                value={assignOwnerSearch}
                onChange={(e) => setAssignOwnerSearch(e.target.value)}
                placeholder="Search org, user name, or email…"
                disabled={assignOwnerTransferring}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm mb-3 disabled:opacity-50"
              />

              <div className="max-h-56 overflow-y-auto border border-gray-200 rounded-lg mb-3 divide-y divide-gray-100 text-sm">
                {/* Unpicked / release option */}
                <label className="flex items-center gap-2 px-3 py-2 cursor-pointer hover:bg-gray-50">
                  <input
                    type="radio"
                    name="ownership-pick"
                    checked={!assignOwnerPickKind}
                    onChange={() => { setAssignOwnerPickKind(""); setAssignOwnerOrgPick(""); setAssignOwnerUserPick(""); }}
                    disabled={assignOwnerTransferring}
                  />
                  <span className="text-gray-700 italic">— Unowned (release from everyone) —</span>
                </label>

                {/* Organisations section */}
                {(() => {
                  const q = assignOwnerSearch.trim().toLowerCase();
                  const orgs = Object.values(orgsMap)
                    .filter((o) => !q || (o.name || o.orgId).toLowerCase().includes(q))
                    .sort((a, b) => (a.name || a.orgId).localeCompare(b.name || b.orgId));
                  if (orgs.length === 0) return null;
                  return (
                    <>
                      <div className="px-3 py-1 bg-slate-50 text-[10px] font-semibold uppercase tracking-wide text-slate-600">
                        🏢 Organisations
                      </div>
                      {orgs.map((o) => {
                        const isPicked = assignOwnerPickKind === "org" && assignOwnerOrgPick === o.orgId;
                        return (
                          <label key={`org-${o.orgId}`} className={`flex items-center gap-2 px-3 py-2 cursor-pointer hover:bg-gray-50 ${isPicked ? "bg-emerald-50" : ""}`}>
                            <input
                              type="radio"
                              name="ownership-pick"
                              checked={isPicked}
                              onChange={() => { setAssignOwnerPickKind("org"); setAssignOwnerOrgPick(o.orgId); setAssignOwnerUserPick(""); }}
                              disabled={assignOwnerTransferring}
                            />
                            <span className="font-medium text-gray-900">{o.name || o.orgId}</span>
                            <span className="text-[10px] text-gray-500 ml-auto">org</span>
                          </label>
                        );
                      })}
                    </>
                  );
                })()}

                {/* Individuals section — only users with role "individual"
                    appear here. Org members / orgAdmins are managed via
                    the org path, not personal. */}
                {(() => {
                  const q = assignOwnerSearch.trim().toLowerCase();
                  const indiv = Object.values(usersMap)
                    .filter((u) => u.role === "individual")
                    .filter((u) => !q ||
                      (u.displayName || "").toLowerCase().includes(q) ||
                      (u.email       || "").toLowerCase().includes(q)
                    )
                    .sort((a, b) => (a.displayName || a.email || "").localeCompare(b.displayName || b.email || ""));
                  if (indiv.length === 0 && !q) {
                    return (
                      <>
                        <div className="px-3 py-1 bg-slate-50 text-[10px] font-semibold uppercase tracking-wide text-slate-600">
                          👤 Individuals
                        </div>
                        <div className="px-3 py-2 text-[11px] text-gray-400 italic">No individual users registered yet.</div>
                      </>
                    );
                  }
                  if (indiv.length === 0) return null;
                  return (
                    <>
                      <div className="px-3 py-1 bg-slate-50 text-[10px] font-semibold uppercase tracking-wide text-slate-600">
                        👤 Individuals
                      </div>
                      {indiv.map((u) => {
                        const isPicked = assignOwnerPickKind === "user" && assignOwnerUserPick === u.uid;
                        return (
                          <label key={`usr-${u.uid}`} className={`flex items-center gap-2 px-3 py-2 cursor-pointer hover:bg-gray-50 ${isPicked ? "bg-emerald-50" : ""}`}>
                            <input
                              type="radio"
                              name="ownership-pick"
                              checked={isPicked}
                              onChange={() => { setAssignOwnerPickKind("user"); setAssignOwnerUserPick(u.uid); setAssignOwnerOrgPick(""); }}
                              disabled={assignOwnerTransferring}
                            />
                            <div className="flex-1 min-w-0">
                              <div className="font-medium text-gray-900 truncate">{u.displayName || u.email || u.uid.substring(0, 12)}</div>
                              {u.email && <div className="text-[11px] text-gray-500 truncate">{u.email}</div>}
                            </div>
                            <span className="text-[10px] text-gray-500 ml-auto">individual</span>
                          </label>
                        );
                      })}
                    </>
                  );
                })()}
              </div>

              <button
                onClick={handleUnifiedOwnershipTransfer}
                disabled={assignOwnerTransferring}
                className="w-full bg-emerald-600 text-white py-1.5 rounded-lg text-sm font-medium hover:bg-emerald-700 disabled:opacity-50 flex items-center justify-center gap-1.5"
              >
                {assignOwnerTransferring && (
                  <svg className="animate-spin h-3 w-3" viewBox="0 0 24 24" fill="none">
                    <circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" className="opacity-25" />
                    <path d="M4 12a8 8 0 018-8" stroke="currentColor" strokeWidth="4" fill="none" className="opacity-75" />
                  </svg>
                )}
                {assignOwnerTransferring
                  ? "Transferring…"
                  : assignOwnerPickKind === "org" && assignOwnerOrgPick
                      ? `Transfer to ${orgsMap[assignOwnerOrgPick]?.name || assignOwnerOrgPick}`
                      : assignOwnerPickKind === "user" && assignOwnerUserPick
                        ? `Transfer to ${usersMap[assignOwnerUserPick]?.displayName || usersMap[assignOwnerUserPick]?.email || "user"}`
                        : "Release ownership"}
              </button>
            </div>

            {/* ── Section 3: Access mode (how new subscribers get in) ──
                This is also the safety flag for the "wipe on org detach"
                rule. See removeDeviceFromOrg in db.js — when accessMode
                is "open", detaching from org DOES NOT wipe personal subs.
                Super-admin uses this to mark community/shared tanks as
                exempt from the ownership-takeover cleanup. */}
            <div className="mb-4 pt-4 border-t border-gray-100">
              <h4 className="text-xs font-semibold text-gray-700 mb-1 uppercase tracking-wide">Access mode</h4>
              <p className="text-[11px] text-gray-500 mb-2">
                Controls how new subscribers join the device. "Open" also exempts the device from the subscriber-wipe that happens when it's removed from an org.
              </p>
              <div className="space-y-1 mb-3">
                {[
                  { value: "invite", label: "Invite-only",     hint: "Default. Requires owner-generated invite link to subscribe." },
                  { value: "pin",    label: "PIN-protected",   hint: "Requires a numeric PIN (4+ chars) alongside the device code." },
                  { value: "open",   label: "Open to all",     hint: "Anyone with the QR / code can subscribe. Detaching from org will NOT wipe subscribers." },
                ].map((opt) => (
                  <label
                    key={opt.value}
                    className={`flex items-start gap-2 p-2 rounded cursor-pointer hover:bg-gray-50 ${
                      assignOwnerAccessMode === opt.value ? "bg-emerald-50" : ""
                    }`}
                  >
                    <input
                      type="radio"
                      name="access-mode"
                      value={opt.value}
                      checked={assignOwnerAccessMode === opt.value}
                      onChange={(e) => setAssignOwnerAccessMode(e.target.value)}
                      disabled={assignOwnerAccessSaving}
                      className="mt-0.5"
                    />
                    <div className="flex-1 min-w-0">
                      <div className="text-sm font-medium text-gray-900">{opt.label}</div>
                      <div className="text-[11px] text-gray-500">{opt.hint}</div>
                    </div>
                  </label>
                ))}
              </div>
              {assignOwnerAccessMode === "pin" && (
                <input
                  type="text"
                  value={assignOwnerAccessPin}
                  onChange={(e) => setAssignOwnerAccessPin(e.target.value)}
                  placeholder="Set PIN (min 4 characters)"
                  disabled={assignOwnerAccessSaving}
                  className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm font-mono mb-2 disabled:opacity-50"
                />
              )}
              <button
                onClick={handleAccessModeSave}
                disabled={assignOwnerAccessSaving}
                className="w-full bg-indigo-600 text-white py-1.5 rounded-lg text-sm font-medium hover:bg-indigo-700 disabled:opacity-50 flex items-center justify-center gap-1.5"
              >
                {assignOwnerAccessSaving && (
                  <svg className="animate-spin h-3 w-3" viewBox="0 0 24 24" fill="none">
                    <circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" className="opacity-25" />
                    <path d="M4 12a8 8 0 018-8" stroke="currentColor" strokeWidth="4" fill="none" className="opacity-75" />
                  </svg>
                )}
                {assignOwnerAccessSaving ? "Saving…" : "Save access mode"}
              </button>
            </div>
            </div>
            {/* End scrolling body — pinned footer follows */}

            {/* Pinned footer */}
            <div className="p-4 border-t border-gray-100">
              <button
                onClick={() => setAssignOwnerFor(null)}
                disabled={assignOwnerTransferring || assignOwnerAccessSaving}
                className="w-full px-4 py-2 bg-gray-100 text-gray-600 rounded-lg text-sm disabled:opacity-50"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* QR Modal */}
      {qrDevice && (() => {
        const d = registered.find((x) => x.deviceCode === qrDevice);
        return (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4" onClick={() => setQrDevice(null)}>
          <div className="bg-white rounded-xl p-6 text-center w-full max-w-sm" onClick={(e) => e.stopPropagation()}>
            <h3 className="font-bold text-lg mb-1">Device QR Code</h3>
            {d?.deviceName ? <p className="text-sm text-gray-600 mb-1">{d.deviceName}</p> : null}
            <p className="font-mono text-sm text-gray-500 mb-4">{qrDevice}</p>
            <div id="qr-print-single" className="inline-block bg-white p-4 border border-gray-200 rounded-lg mb-4">
              <div data-code={qrDevice}>
                <QRCodeSVG value={subscribeUrl(qrDevice)} size={180} />
              </div>
              <p className="font-mono text-xs mt-2 text-gray-700">{qrDevice}</p>
              {d?.deviceName ? <p className="text-xs text-gray-500">{d.deviceName}</p> : null}
            </div>
            <StickerSettingsPanel />
            <div className="flex gap-2">
              <button onClick={() => {
                const svg = grabQrSvg("qr-print-single", qrDevice);
                if (!svg && qrPrintSettings.layout !== "bluetooth") { alert("QR not rendered yet — try again."); return; }
                printStickers([{ svg, code: qrDevice, name: d?.deviceName }]);
              }} disabled={btPrintBusy}
                className="flex-1 bg-blue-600 text-white py-2 rounded-lg text-sm font-medium disabled:opacity-60">
                {btPrintBusy ? "Printing…" : (qrPrintSettings.layout === "bluetooth" ? "Connect & Print" : "Print Sticker")}
              </button>
              <button onClick={() => setQrDevice(null)} className="px-4 py-2 bg-gray-100 text-gray-600 rounded-lg text-sm">Close</button>
            </div>
          </div>
        </div>
        );
      })()}

      {/* Device Live Viewer Modal */}
      {viewDevice && (() => {
        const cat = registered.find(d => d.deviceCode === viewDevice) || {};
        // v118.0.12: pump-aware online check. Pumps (deviceClass=4) never
        // write info.online / info.lastSeen — they publish via /live.ts
        // heartbeat only. Previously this modal always showed pumps as
        // Offline because it checked info.online which is always undefined
        // for pumps. Match the pump-aware isDeviceOnline() used in the
        // main list and Kiosk / Dashboard.
        const isPump = (viewInfo?.deviceClass ?? 0) === 4;
        let isOnline;
        if (isPump) {
          const liveTs = viewLive?.ts;
          isOnline = liveTs ? (Date.now() - liveTs) <= 600000 : false;   // 10 min
        } else {
          const lastSeen = viewInfo?.lastSeen;
          const isStale = lastSeen ? (Date.now() - lastSeen) > 900000 : true;
          isOnline = viewInfo?.online === true && !isStale;
        }
        const VALVE_STATES = ["Recovery", "Opening", "Open", "Closing", "Closed", "Fault", "LS Error"];
        const valveState = viewLive?.valveState;
        const flags = viewLive?.flags ?? 0;
        const autoMode = !!(flags & 0x10);
        const sensorError = !!(flags & 0x01);
        const faultRetrying = !!(flags & 0x02);
        const ts = viewLive?.timestamp ? new Date(viewLive.timestamp).toLocaleString() : "No data";

        return (
          <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4" onClick={closeDeviceViewer}>
            <div className="bg-white rounded-xl p-6 w-full max-w-md max-h-[90vh] overflow-y-auto" onClick={(e) => e.stopPropagation()}>
              <div className="flex items-center justify-between mb-4">
                <div>
                  <h3 className="font-bold text-lg">{cat.deviceName || viewDevice}</h3>
                  <p className="font-mono text-xs text-gray-400">{viewDevice}</p>
                </div>
                <span className={`flex items-center gap-1.5 text-xs ${isOnline ? "text-green-600" : "text-gray-400"}`}>
                  <span className={`w-2 h-2 rounded-full ${isOnline ? "bg-green-500" : "bg-gray-300"}`} />
                  {isOnline ? "Online" : "Offline"}
                </span>
              </div>

              {!viewLive ? (
                <p className="text-gray-400 text-sm text-center py-6">Waiting for live data...</p>
              ) : (
                <div className="space-y-3">
                  {/* Device Info */}
                  <div className="bg-gray-50 rounded-lg p-3">
                    <p className="text-xs text-gray-500 font-semibold mb-2">Device Info</p>
                    <div className="grid grid-cols-2 gap-1 text-xs">
                      <span className="text-gray-500">User-Assigned Name</span>
                      <span className="text-gray-900">{viewInfo?.userAssignedName || "—"}</span>
                      <span className="text-gray-500">Class</span>
                      <span className="text-gray-900">{DEVICE_CLASS[cat.deviceClass] || "?"}</span>
                      <span className="text-gray-500">Sensor</span>
                      <span className="text-gray-900">
                        {(() => {
                          // v118.0.12: pump panels publish sensor info via
                          // info.terraceSensorType ("dip" / "ultrasonic"),
                          // not via catalog.sensorType — which only
                          // sensor-class devices (deviceClass=2) populate on
                          // registration. Prefer the firmware-published
                          // field; fall back to catalog for other devices.
                          const live = viewInfo?.terraceSensorType;
                          if (live === "ultrasonic") return "Ultrasonic";
                          if (live === "dip")        return "DIP";
                          const t = SENSOR_TYPE[cat.sensorType];
                          const c = cat.sensorCount;
                          if (t && c) return `${t} (${c})`;
                          if (t)      return t;
                          return "—";
                        })()}
                      </span>
                      <span className="text-gray-500">Firmware</span>
                      <span className="text-gray-900">{viewInfo?.firmwareVersion || cat.firmwareVersion || "?"}</span>
                      <span className="text-gray-500">RSSI</span>
                      <span className="text-gray-900">{viewLive.rssi ? `${viewLive.rssi} dBm` : "N/A"}</span>
                      <span className="text-gray-500">Last Update</span>
                      <span className="text-gray-900">{ts}</span>
                    </div>
                  </div>

                  {/* Tank Level — for sensor/valve with sensors */}
                  {(cat.sensorCount > 0 || cat.sensorType > 0) && (
                    <div className="bg-blue-50 rounded-lg p-3 text-center">
                      <p className="text-xs text-blue-600 font-semibold mb-1">Water Level</p>
                      <p className="text-3xl font-bold text-blue-700">
                        {sensorError ? "ERR" : cat.sensorCount === 1 ? (viewLive.confirmedPct > 0 ? "Present" : "Empty") : `${viewLive.confirmedPct}%`}
                      </p>
                      {sensorError && <p className="text-xs text-purple-600 mt-1">Sensor Error</p>}
                      <div className="flex justify-center gap-1 mt-2">
                        {Array.from({ length: cat.sensorCount || 0 }, (_, i) => (
                          <div key={i} className={`w-3 h-3 rounded-full ${(viewLive.sensorBits >> i) & 1 ? "bg-blue-500" : "bg-gray-200"}`} />
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Valve State — for valve devices */}
                  {cat.deviceClass === 1 && valveState != null && (
                    <div className={`rounded-lg p-3 text-center ${valveState === 5 || valveState === 6 ? "bg-red-50" : valveState === 2 ? "bg-green-50" : valveState === 4 ? "bg-gray-50" : "bg-blue-50"}`}>
                      <p className="text-xs text-gray-600 font-semibold mb-1">Valve</p>
                      <p className={`text-2xl font-bold ${
                        valveState === 2 ? "text-green-600" :
                        valveState === 4 ? "text-red-600" :
                        valveState === 5 ? "text-red-700" :
                        valveState === 6 ? "text-purple-600" :
                        "text-blue-600"
                      }`}>
                        {VALVE_STATES[valveState] || "Unknown"}
                      </p>
                      {autoMode && <p className="text-xs text-blue-600 mt-1">Auto Mode ON</p>}
                      {valveState === 5 && <p className="text-xs text-red-600 mt-1">{faultRetrying ? "Retrying..." : "Waiting for retry"}</p>}
                    </div>
                  )}

                  {/* Flags */}
                  <div className="bg-gray-50 rounded-lg p-3">
                    <p className="text-xs text-gray-500 font-semibold mb-1">Flags: 0x{flags.toString(16).toUpperCase().padStart(2, "0")}</p>
                    <div className="flex flex-wrap gap-1">
                      {sensorError && <span className="text-[10px] bg-purple-100 text-purple-700 px-1.5 py-0.5 rounded">Sensor Error</span>}
                      {faultRetrying && <span className="text-[10px] bg-yellow-100 text-yellow-700 px-1.5 py-0.5 rounded">Fault Retrying</span>}
                      {!!(flags & 0x04) && <span className="text-[10px] bg-green-100 text-green-700 px-1.5 py-0.5 rounded">Relay FWD</span>}
                      {!!(flags & 0x08) && <span className="text-[10px] bg-red-100 text-red-700 px-1.5 py-0.5 rounded">Relay REV</span>}
                      {autoMode && <span className="text-[10px] bg-blue-100 text-blue-700 px-1.5 py-0.5 rounded">Auto Mode</span>}
                      {flags === 0 && <span className="text-[10px] text-gray-400">None</span>}
                    </div>
                  </div>
                </div>
              )}

              {/* Device config toggles */}
              <div className="space-y-2 mt-3">
                {/* Analytics — history tracking */}
                <div className="flex items-center justify-between bg-gray-50 rounded-lg px-3 py-2">
                  <div>
                    <div className="text-sm text-gray-700">Analytics</div>
                    <div className="text-[10px] text-gray-500">History/chart data writes to RTDB.</div>
                  </div>
                  <button
                    onClick={async () => {
                      await setAnalyticsEnabled(viewDevice, !viewConfig?.analyticsOn);
                    }}
                    className={`px-4 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
                      viewConfig?.analyticsOn
                        ? "bg-green-500 text-white"
                        : "bg-gray-200 text-gray-600"
                    }`}
                  >
                    {viewConfig?.analyticsOn ? "ON" : "OFF"}
                  </button>
                </div>

                {/* Diagnostics — boot log (admin remote-debug, 17.0.9+) */}
                <div className="flex items-center justify-between bg-gray-50 rounded-lg px-3 py-2">
                  <div>
                    <div className="text-sm text-gray-700">Diagnostics</div>
                    <div className="text-[10px] text-gray-500">Boot log + restart reasons. Admin-only.</div>
                  </div>
                  <button
                    onClick={async () => {
                      await setDiagnosticsEnabled(viewDevice, !viewConfig?.diagnosticsOn);
                    }}
                    className={`px-4 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
                      viewConfig?.diagnosticsOn
                        ? "bg-blue-500 text-white"
                        : "bg-gray-200 text-gray-600"
                    }`}
                  >
                    {viewConfig?.diagnosticsOn ? "ON" : "OFF"}
                  </button>
                </div>

                {/* Premium / Notifications gate (17.0.9+) */}
                <div className="flex items-center justify-between bg-gray-50 rounded-lg px-3 py-2">
                  <div>
                    <div className="text-sm text-gray-700">Premium notifications</div>
                    <div className="text-[10px] text-gray-500">Fires Cloud Function on changes. Paid feature.</div>
                  </div>
                  <button
                    onClick={async () => {
                      await setNotifyEnabled(viewDevice, !viewConfig?.notifyOn);
                    }}
                    className={`px-4 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
                      viewConfig?.notifyOn
                        ? "bg-purple-500 text-white"
                        : "bg-gray-200 text-gray-600"
                    }`}
                  >
                    {viewConfig?.notifyOn ? "ON" : "OFF"}
                  </button>
                </div>
              </div>

              <div className="flex gap-2 mt-4">
                <button
                  disabled={testLedState[viewDevice] === "waiting"}
                  onClick={() => handleTestLed(viewDevice)}
                  className="flex-1 bg-green-50 text-green-600 py-2 rounded-lg text-sm hover:bg-green-100 disabled:opacity-60 disabled:cursor-not-allowed inline-flex items-center justify-center gap-1.5">
                  {testLedState[viewDevice] === "waiting" && (
                    <svg className="w-3.5 h-3.5 animate-spin" viewBox="0 0 24 24" fill="none">
                      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                    </svg>
                  )}
                  {testLedState[viewDevice] === "waiting" ? "Waiting…" : testLedState[viewDevice] === "noresponse" ? "No response" : "Test LED"}
                </button>
                <button onClick={() => { sendRestartCommand(viewDevice); }} className="flex-1 bg-yellow-50 text-yellow-600 py-2 rounded-lg text-sm hover:bg-yellow-100">Restart</button>
                <button onClick={closeDeviceViewer} className="flex-1 bg-gray-100 text-gray-600 py-2 rounded-lg text-sm">Close</button>
              </div>
            </div>
          </div>
        );
      })()}

      {/* Bulk QR Print */}
      {showBulkPrint && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4" onClick={() => setShowBulkPrint(false)}>
          <div className="bg-white rounded-xl p-6 w-full max-w-3xl max-h-[90vh] overflow-y-auto" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between mb-4">
              <h3 className="font-bold text-lg">Print QR Stickers ({selectedForPrint.size})</h3>
              <div className="flex gap-2">
                <button onClick={() => {
                  const list = registered.filter((d) => selectedForPrint.has(d.deviceCode));
                  const stickers = list.map((d) => ({
                    svg: grabQrSvg("qr-print-bulk", d.deviceCode),
                    code: d.deviceCode,
                    name: d.deviceName,
                  }));
                  // Bluetooth path doesn't need pre-rendered SVGs; other paths do.
                  const usable = qrPrintSettings.layout === "bluetooth" ? stickers : stickers.filter((s) => s.svg);
                  if (usable.length === 0) { alert("QRs not rendered yet — try again."); return; }
                  printStickers(usable);
                }} disabled={btPrintBusy}
                  className="bg-blue-600 text-white px-4 py-2 rounded-lg text-sm font-medium disabled:opacity-60">
                  {btPrintBusy ? "Printing…" : (qrPrintSettings.layout === "bluetooth" ? "Connect & Print All" : "Print All")}
                </button>
                <button onClick={() => setShowBulkPrint(false)} className="px-4 py-2 bg-gray-100 text-gray-600 rounded-lg text-sm">Close</button>
              </div>
            </div>
            <StickerSettingsPanel />
            <div id="qr-print-bulk" className="grid grid-cols-3 gap-4">
              {registered.filter((d) => selectedForPrint.has(d.deviceCode)).map((d) => (
                <div key={d.deviceCode} data-code={d.deviceCode} className="border border-gray-200 rounded-lg p-3 text-center">
                  <QRCodeSVG value={subscribeUrl(d.deviceCode)} size={120} />
                  <p className="font-mono text-xs font-bold mt-2">{d.deviceCode}</p>
                  {d.deviceName && <p className="text-xs text-gray-500">{d.deviceName}</p>}
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* ─── Warranty Edit modal (single device) ───────────────────── */}
      {warrantyEdit && (
        <div
          className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4"
          onClick={() => !warrantySaving && setWarrantyEdit(null)}
        >
          <div className="bg-white rounded-xl p-5 w-full max-w-md" onClick={(e) => e.stopPropagation()}>
            <h3 className="font-bold text-lg mb-1">Device Warranty</h3>
            <p className="text-xs text-gray-500 font-mono mb-3">{warrantyEdit.deviceCode}</p>

            <div className="space-y-3">
              <div>
                <label className="block text-xs font-medium text-gray-700 mb-1">Activation date</label>
                <input
                  type="date"
                  value={warrantyActivatedStr}
                  onChange={(e) => onWarrantyActivatedChange(e.target.value)}
                  className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm"
                />
                <p className="text-[11px] text-gray-500 mt-0.5">When the warranty clock started (install / first-boot date).</p>
              </div>

              <div>
                <label className="block text-xs font-medium text-gray-700 mb-1">Duration</label>
                <select
                  value={warrantyDurationMonths}
                  onChange={(e) => onWarrantyDurationChange(Number(e.target.value))}
                  className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm"
                >
                  <option value={6}>6 months</option>
                  <option value={12}>1 year (default)</option>
                  <option value={18}>18 months</option>
                  <option value={24}>2 years</option>
                  <option value={36}>3 years</option>
                  <option value={60}>5 years</option>
                </select>
                <p className="text-[11px] text-gray-500 mt-0.5">Picks a preset. Recomputes expiry from activation + duration.</p>
              </div>

              <div>
                <label className="block text-xs font-medium text-gray-700 mb-1">Expiry date</label>
                <input
                  type="date"
                  value={warrantyExpiresStr}
                  onChange={(e) => onWarrantyExpiresChange(e.target.value)}
                  className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm"
                />
                <p className="text-[11px] text-gray-500 mt-0.5">
                  {warrantyManualExpiry
                    ? "Manual override — editing activation above won't shift this date anymore for this session."
                    : "Auto-shifts if you edit activation. Type here to set an exact date."}
                </p>
              </div>

              {warrantyError && (
                <p className="text-xs text-red-600 bg-red-50 border border-red-200 rounded px-2 py-1">{warrantyError}</p>
              )}
            </div>

            <div className="flex gap-2 mt-4">
              <button
                onClick={() => setWarrantyEdit(null)}
                disabled={warrantySaving}
                className="flex-1 py-2 bg-gray-100 text-gray-700 rounded text-sm hover:bg-gray-200 disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                onClick={handleSaveWarranty}
                disabled={warrantySaving}
                className="flex-1 py-2 bg-emerald-600 text-white rounded text-sm font-medium hover:bg-emerald-700 disabled:opacity-50 flex items-center justify-center gap-1.5"
              >
                {warrantySaving && (
                  <svg className="animate-spin h-3 w-3" viewBox="0 0 24 24" fill="none">
                    <circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" className="opacity-25" />
                    <path d="M4 12a8 8 0 018-8" stroke="currentColor" strokeWidth="4" fill="none" className="opacity-75" />
                  </svg>
                )}
                {warrantySaving ? "Saving…" : "Save warranty"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ─── Bulk Set Warranty modal (N selected) ─────────────────── */}
      {bulkWarrantyOpen && (
        <div
          className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4"
          onClick={() => !bulkWarrantyRunning && setBulkWarrantyOpen(false)}
        >
          <div className="bg-white rounded-xl p-5 w-full max-w-md" onClick={(e) => e.stopPropagation()}>
            <h3 className="font-bold text-lg mb-1">Set Warranty — Bulk</h3>
            <p className="text-sm text-gray-600 mb-3">
              Apply the same activation + expiry date to
              {" "}<span className="font-semibold">{selectedForPrint.size}</span>{" "}
              selected device{selectedForPrint.size !== 1 ? "s" : ""}.
              Any existing warranty data on these devices will be overwritten.
            </p>

            {!bulkWarrantyResult ? (
              <div className="space-y-3">
                <div>
                  <label className="block text-xs font-medium text-gray-700 mb-1">Activation date</label>
                  <input
                    type="date"
                    value={bulkWarrantyActStr}
                    onChange={(e) => onBulkWarrantyActChange(e.target.value)}
                    disabled={bulkWarrantyRunning}
                    className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm disabled:opacity-60"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-gray-700 mb-1">Duration</label>
                  <select
                    value={bulkWarrantyMonths}
                    onChange={(e) => onBulkWarrantyDurationChange(Number(e.target.value))}
                    disabled={bulkWarrantyRunning}
                    className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm disabled:opacity-60"
                  >
                    <option value={6}>6 months</option>
                    <option value={12}>1 year (default)</option>
                    <option value={18}>18 months</option>
                    <option value={24}>2 years</option>
                    <option value={36}>3 years</option>
                    <option value={60}>5 years</option>
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-medium text-gray-700 mb-1">Expiry date</label>
                  <input
                    type="date"
                    value={bulkWarrantyExpStr}
                    onChange={(e) => onBulkWarrantyExpChange(e.target.value)}
                    disabled={bulkWarrantyRunning}
                    className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm disabled:opacity-60"
                  />
                  <p className="text-[11px] text-gray-500 mt-0.5">
                    {bulkWarrantyManual
                      ? "Manual override — activation edits won't shift this for the rest of this session."
                      : "Auto-shifts if you edit activation above."}
                  </p>
                </div>

                {bulkWarrantyError && (
                  <p className="text-xs text-red-600 bg-red-50 border border-red-200 rounded px-2 py-1">{bulkWarrantyError}</p>
                )}

                {bulkWarrantyProgress && bulkWarrantyRunning && (
                  <div className="text-xs text-blue-900 bg-blue-50 border border-blue-200 rounded px-2 py-1">
                    Writing warranty to device {bulkWarrantyProgress.done} of {bulkWarrantyProgress.total}…
                  </div>
                )}
              </div>
            ) : (
              <div className="text-sm bg-emerald-50 border border-emerald-200 text-emerald-900 rounded p-2">
                ✓ Applied to <span className="font-semibold">{bulkWarrantyResult.applied}</span> device{bulkWarrantyResult.applied === 1 ? "" : "s"}.
                {bulkWarrantyResult.failed?.length > 0 && (
                  <div className="mt-2 text-xs text-red-700">
                    Failed on {bulkWarrantyResult.failed.length} device{bulkWarrantyResult.failed.length === 1 ? "" : "s"} — retry individually via the Warranty button:
                    <ul className="list-disc list-inside mt-1 max-h-24 overflow-y-auto">
                      {bulkWarrantyResult.failed.slice(0, 10).map((f) => (
                        <li key={f.code} className="font-mono text-[11px]">{f.code} — {f.reason}</li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            )}

            <div className="flex gap-2 mt-4">
              <button
                onClick={() => setBulkWarrantyOpen(false)}
                disabled={bulkWarrantyRunning}
                className="flex-1 py-2 bg-gray-100 text-gray-700 rounded text-sm hover:bg-gray-200 disabled:opacity-50"
              >
                {bulkWarrantyResult ? "Close" : "Cancel"}
              </button>
              {!bulkWarrantyResult && (
                <button
                  onClick={handleBulkWarrantySave}
                  disabled={bulkWarrantyRunning}
                  className="flex-1 py-2 bg-emerald-600 text-white rounded text-sm font-medium hover:bg-emerald-700 disabled:opacity-50 flex items-center justify-center gap-1.5"
                >
                  {bulkWarrantyRunning && (
                    <svg className="animate-spin h-3 w-3" viewBox="0 0 24 24" fill="none">
                      <circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" className="opacity-25" />
                      <path d="M4 12a8 8 0 018-8" stroke="currentColor" strokeWidth="4" fill="none" className="opacity-75" />
                    </svg>
                  )}
                  {bulkWarrantyRunning
                    ? "Saving…"
                    : `Apply to ${selectedForPrint.size} device${selectedForPrint.size !== 1 ? "s" : ""}`}
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ─── Seed Warranty Data modal ─────────────────────────────── */}
      {seedWarrantyOpen && (
        <div
          className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4"
          onClick={() => !seedWarrantyRunning && setSeedWarrantyOpen(false)}
        >
          <div className="bg-white rounded-xl p-5 w-full max-w-md" onClick={(e) => e.stopPropagation()}>
            <h3 className="font-bold text-lg mb-1">Seed Warranty Data</h3>
            <p className="text-sm text-gray-600 mb-3">
              Sets warranty activation + expiry on every device that doesn't have it yet. Idempotent —
              devices you've already edited manually won't be touched.
            </p>
            <div className="text-xs text-gray-600 bg-gray-50 border border-gray-200 rounded p-2 mb-3 space-y-1">
              <div>Activation date source (first match wins):</div>
              <div className="pl-3">1. Firmware's <span className="font-mono">firstBootAt</span> (real device first-boot)</div>
              <div className="pl-3">2. Firebase <span className="font-mono">firstSeenAt</span> (first push timestamp)</div>
              <div className="pl-3">3. Catalog <span className="font-mono">createdAt</span> (registered-in-cloud date)</div>
              <div>Expiry: activation + 365 days. Duration: 12 months.</div>
            </div>

            {seedWarrantyResult && !seedWarrantyResult.error && (
              <div className="text-sm bg-emerald-50 border border-emerald-200 text-emerald-900 rounded p-2 mb-3">
                ✓ Seeded <span className="font-semibold">{seedWarrantyResult.seeded}</span> device{seedWarrantyResult.seeded === 1 ? "" : "s"}.{" "}
                Skipped <span className="font-semibold">{seedWarrantyResult.skipped}</span> (already had warranty data).
                {seedWarrantyResult.failed?.length > 0 && (
                  <div className="mt-2 text-xs text-red-700">
                    Failed on {seedWarrantyResult.failed.length} device{seedWarrantyResult.failed.length === 1 ? "" : "s"}:
                    <ul className="list-disc list-inside mt-1 max-h-24 overflow-y-auto">
                      {seedWarrantyResult.failed.slice(0, 10).map((f) => (
                        <li key={f.code} className="font-mono text-[11px]">{f.code} — {f.reason}</li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            )}
            {seedWarrantyResult?.error && (
              <div className="text-sm bg-red-50 border border-red-200 text-red-800 rounded p-2 mb-3">
                Error: {seedWarrantyResult.error}
              </div>
            )}

            <div className="flex gap-2">
              <button
                onClick={() => setSeedWarrantyOpen(false)}
                disabled={seedWarrantyRunning}
                className="flex-1 py-2 bg-gray-100 text-gray-700 rounded text-sm hover:bg-gray-200 disabled:opacity-50"
              >
                {seedWarrantyResult ? "Close" : "Cancel"}
              </button>
              {!seedWarrantyResult && (
                <button
                  onClick={handleSeedWarranties}
                  disabled={seedWarrantyRunning}
                  className="flex-1 py-2 bg-emerald-600 text-white rounded text-sm font-medium hover:bg-emerald-700 disabled:opacity-50 flex items-center justify-center gap-1.5"
                >
                  {seedWarrantyRunning && (
                    <svg className="animate-spin h-3 w-3" viewBox="0 0 24 24" fill="none">
                      <circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" className="opacity-25" />
                      <path d="M4 12a8 8 0 018-8" stroke="currentColor" strokeWidth="4" fill="none" className="opacity-75" />
                    </svg>
                  )}
                  {seedWarrantyRunning ? "Seeding…" : "Seed now"}
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
