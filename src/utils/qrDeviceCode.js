// Shared parser for anything a SenseFlow QR scanner can read. Three
// known payload shapes exist in the field, all handled here so the
// Subscribe + Admin scanners stay in sync:
//
//   1. WiFi-QR with a custom D: field (current factory format)
//        WIFI:T:WPA;S:Panel-12B6D8E0_mvstech;P:mvstech9867;H:false;D:SF-PMP-12B6D8E0;;
//      The D: field is a non-standard WiFi-QR extension carrying the
//      cloud device ID. A phone camera shows the "Join network?" prompt
//      and ignores D: entirely; the cloud scanner needs to extract it.
//
//   2. Deep-link URL (older marketing material, invite flows)
//        https://app.senseflow.in/subscribe?code=SF-SN-A4CFD8E0
//      Parsed via the standard URL constructor's ?code=... param.
//
//   3. Bare device code (legacy stickers flashed before the WiFi scheme)
//        SF-PMP-56K8
//      No wrapping — the whole scanned text IS the code.
//
// Returns the device code as a string if any shape matches AND the
// extracted value passes basic SF-<type>-<id> validation. Returns null
// if the scanned text doesn't look like a SenseFlow QR at all, so the
// caller can show "unrecognised code" instead of propagating garbage.

const DEVICE_CODE_RE = /^SF-[A-Z0-9]+-[A-Z0-9]+$/i;

export function extractDeviceCode(scannedText) {
  if (!scannedText || typeof scannedText !== "string") return null;
  const text = scannedText.trim();
  if (!text) return null;

  // Shape 1 — WiFi-QR with D: field. Strict library parsers may bail
  // on the non-standard D: extension, so we regex the raw text directly.
  // Trailing ;; is per WiFi-QR spec but we accept a single ; too for
  // robustness against hand-crafted stickers.
  if (text.startsWith("WIFI:")) {
    const m = text.match(/D:([A-Z0-9-]+)(?:;|$)/i);
    if (m && DEVICE_CODE_RE.test(m[1])) return m[1].toUpperCase();
    return null; // WiFi QR without a valid D: field — don't trust the SSID
  }

  // Shape 2 — URL with ?code= param.
  if (/^https?:\/\//i.test(text)) {
    try {
      const url = new URL(text);
      const code = url.searchParams.get("code");
      if (code && DEVICE_CODE_RE.test(code)) return code.toUpperCase();
    } catch { /* fall through */ }
    return null;
  }

  // Shape 3 — bare device code.
  if (DEVICE_CODE_RE.test(text)) return text.toUpperCase();
  return null;
}
