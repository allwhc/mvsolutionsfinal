import { useState, useRef, useEffect } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { useAuth } from "../context/AuthContext";
import {
  getDevice, isSubscribed, subscribeToDevice, getDeviceSubscribers,
  getOrgGroups, updateOrgGroup, validateDeviceInvite,
  addDeviceToOrg, addDeviceToOrgGuarded, isDeviceInOrg,
  findDeviceOrgAttachment,
} from "../firebase/db";
import { extractDeviceCode } from "../utils/qrDeviceCode";
import { httpsCallable } from "firebase/functions";
import { functions } from "../firebase/config";

export default function Subscribe() {
  const [searchParams] = useSearchParams();
  const [code, setCode] = useState(searchParams.get("code") || "");
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const [loading, setLoading] = useState(false);
  const [deviceInfo, setDeviceInfo] = useState(null);
  const [subscribers, setSubscribers] = useState([]);
  const [subType, setSubType] = useState("personal");
  const [selectedGroup, setSelectedGroup] = useState("");
  const [groups, setGroups] = useState([]);
  const [pin, setPin] = useState("");
  const [needsPin, setNeedsPin] = useState(false);
  const [needsInvite, setNeedsInvite] = useState(false);
  const scannerRef = useRef(null);
  const { user, userData, isSuperAdmin, isOrgAdmin, isOrgMember } = useAuth();
  const navigate = useNavigate();

  const isOrg = isOrgAdmin || isOrgMember;
  const orgId = userData?.orgId;
  const inviteToken = searchParams.get("token");

  useEffect(() => {
    if (isOrg && orgId) getOrgGroups(orgId).then(setGroups);
  }, [isOrg, orgId]);

  useEffect(() => {
    if (searchParams.get("code")) handleLookup();
  }, []);

  async function handleLookup() {
    if (!code.trim()) return;
    setError(""); setDeviceInfo(null); setNeedsPin(false); setNeedsInvite(false);
    setLoading(true);
    try {
      const device = await getDevice(code.trim());
      if (!device) { setError("Device not found in catalog"); setLoading(false); return; }
      if (device.isActive === false) { setError("This device is currently deactivated"); setLoading(false); return; }
      // Org members can't add devices — only orgAdmin can. Fail early
      // with a helpful message rather than letting them get partway
      // through the flow and hit a permission-denied error.
      if (isOrgMember && !isOrgAdmin) {
        setError("Only your organisation admin can add devices. Ask them to scan / enter this device code.");
        setDeviceInfo(null); setLoading(false); return;
      }
      // "Already added" check — for org accounts, that means the org
      // already owns this device; for individual, it's a per-user check.
      if (isOrg && orgId) {
        const already = await isDeviceInOrg(orgId, code.trim());
        if (already) { setError("This device is already in your organisation."); setLoading(false); return; }
      } else {
        const already = await isSubscribed(user.uid, code.trim());
        if (already) { setError("You are already subscribed to this device"); setLoading(false); return; }
      }

      // SINGLE-ORG ENFORCEMENT (super-admin bypasses — they use the
      // transfer flow on Admin > Devices instead). If this device is
      // already attached to ANOTHER org, no one from a different org
      // can add it, and no individual can claim it either. Message
      // deliberately does NOT name the current org (privacy — a
      // stranger shouldn't learn which other customer holds this
      // device code). Previously this check didn't exist: scanning a
      // QR for a VTP-owned device from a Swagat admin silently added
      // it to Swagat too, leaving the device in both orgs' lists and
      // breaking the Admin > Devices filter.
      // Cross-org check removed from this pre-flight path. It used to call
      // findDeviceOrgAttachment which scans every org's attachments — fine
      // for super-admin but throws 'Missing or insufficient permissions'
      // for org admin (Firestore rules let them read only their own org's
      // orgDevices). The actual cross-org guard now runs server-side in
      // the addDeviceToOrgSafe Cloud Function at subscribe time; same
      // "already in another org" error message surfaces to the user then.

      const subs = await getDeviceSubscribers(code.trim());
      setSubscribers(subs);
      setDeviceInfo(device);

      // Check access restrictions (skip for superadmin and first subscriber).
      //
      // Default access mode changed from "open" to "invite" — previously any
      // stranger with the device code could add themselves. Now the device
      // owner must explicitly share an invite link. Existing devices with
      // an explicit accessMode of "open" keep their existing behavior; only
      // devices with NO accessMode field set inherit the new safer default.
      if (!isSuperAdmin && subs.length > 0) {
        const accessMode = device.accessMode || "invite";

        // Check max subscribers
        const maxSub = device.maxSubscribers || 20;
        if (subs.length >= maxSub) {
          setError("This device has reached maximum subscribers (" + maxSub + ")");
          setDeviceInfo(null);
          setLoading(false);
          return;
        }

        if (accessMode === "pin") {
          setNeedsPin(true);
        } else if (accessMode === "invite") {
          if (inviteToken) {
            const valid = await validateDeviceInvite(code.trim(), inviteToken);
            if (!valid) {
              setError("Invalid or expired invite link");
              setDeviceInfo(null);
              setLoading(false);
              return;
            }
          } else {
            setNeedsInvite(true);
          }
        }
      }
    } catch (err) {
      setError(err.message);
    }
    setLoading(false);
  }

  async function handleSubscribe() {
    setLoading(true); setError("");
    try {
      // Validate PIN if required
      if (needsPin) {
        if (!pin) { setError("Enter the access PIN"); setLoading(false); return; }
        if (pin !== deviceInfo.accessPin) { setError("Incorrect PIN"); setLoading(false); return; }
      }

      const deviceName = deviceInfo.deviceName || code.trim();

      // Two paths based on account type:
      //   ORG (admin) → attach device to the org's shared list. Every
      //                 member sees it automatically, no personal subscribe.
      //   INDIVIDUAL  → per-user subscription (unchanged behavior).
      if (isOrg && orgId && isOrgAdmin) {
        // Cross-org uniqueness check needs to scan every org's attachments.
        // Firestore rules only let an org admin read their OWN org — scanning
        // others throws 'Missing or insufficient permissions'. The callable
        // runs the check + write with Admin SDK so it works for both org
        // admin and super-admin uniformly.
        const call = httpsCallable(functions, "addDeviceToOrgSafe");
        let result;
        try {
          const resp = await call({ orgId, deviceCode: code.trim(), deviceName });
          result = resp.data;
        } catch (e) {
          setError(e.message || "Failed to add device. Try again.");
          setLoading(false);
          return;
        }
        if (!result.ok) {
          const otherName = result.currentOrg?.name || "another organisation";
          setError(`This device is already assigned to ${otherName}. Please contact SenseFlow support to have it transferred.`);
          setLoading(false);
          return;
        }

        // Optional: also attach to a wing/group if picked
        if (selectedGroup) {
          const group = groups.find((g) => g.groupId === selectedGroup);
          if (group) {
            const codes = group.deviceCodes || [];
            if (!codes.includes(code.trim())) {
              await updateOrgGroup(orgId, selectedGroup, { deviceCodes: [...codes, code.trim()] });
            }
          }
        }

        setSuccess("Device added to your organisation. All members can now see it.");
        setTimeout(() => navigate("/dashboard"), 1500);
        return;
      }

      // Individual / superadmin path. Superadmin passes the flag so
      // subscribeToDevice force-sets isOwner=false regardless of
      // subscriber order — MV Solutions never owns customer tanks,
      // superadmin just observes.
      const isFirstSubscriber = subscribers.length === 0;
      await subscribeToDevice(
        user.uid, code.trim(), deviceName,
        isFirstSubscriber, isSuperAdmin,
      );

      setSuccess(
        isSuperAdmin
          ? "Added to your dashboard for observation."
          : isFirstSubscriber
            ? "Subscribed as owner! You can set access controls from device details."
            : "Subscribed successfully!"
      );
      setTimeout(() => navigate("/dashboard"), 1500);
    } catch (err) {
      setError(err.message);
    }
    setLoading(false);
  }

  async function startScanner() {
    setScanning(true); setError("");
    try {
      const { Html5Qrcode } = await import("html5-qrcode");
      const scanner = new Html5Qrcode("qr-reader");
      scannerRef.current = scanner;
      await scanner.start(
        { facingMode: "environment" },
        { fps: 10, qrbox: 250 },
        (text) => {
          // Shared parser handles WiFi-QR (new factory format with D:
          // field), deep-link URLs, AND bare device codes (legacy).
          // Returns null on anything that doesn't look like a SenseFlow
          // code so we can surface a clear error instead of silently
          // storing garbage in the input.
          const deviceCode = extractDeviceCode(text);
          if (!deviceCode) {
            setError("This QR doesn't look like a SenseFlow device code. Check you're scanning the right sticker.");
            stopScanner();
            return;
          }
          setCode(deviceCode);
          stopScanner();
        }
      );
    } catch (err) {
      setError("Camera access denied or not available");
      setScanning(false);
    }
  }

  async function stopScanner() {
    if (scannerRef.current) {
      try { await scannerRef.current.stop(); } catch {}
      scannerRef.current = null;
    }
    setScanning(false);
  }

  useEffect(() => { return () => { stopScanner(); }; }, []);

  return (
    <div className="max-w-md mx-auto">
      <h1 className="text-2xl font-bold text-gray-900 mb-6">Add Device</h1>

      {/* QR Scanner */}
      <div className="bg-white rounded-xl shadow-sm border border-gray-200 p-4 mb-4">
        <div id="qr-reader" className={scanning ? "mb-4" : "hidden"} />
        {!scanning ? (
          <button onClick={startScanner}
            className="w-full bg-gray-900 text-white py-3 rounded-lg text-sm font-medium hover:bg-gray-800">
            Scan QR Code
          </button>
        ) : (
          <button onClick={stopScanner}
            className="w-full bg-red-500 text-white py-2 rounded-lg text-sm font-medium hover:bg-red-600">
            Stop Scanner
          </button>
        )}
      </div>

      {/* Manual code entry */}
      <div className="bg-white rounded-xl shadow-sm border border-gray-200 p-4">
        <p className="text-sm text-gray-500 mb-3">Or enter device code manually</p>
        <div className="flex gap-2">
          <input type="text" placeholder="SF-XXXXXXXX-SN" value={code}
            onChange={(e) => setCode(e.target.value.toUpperCase())}
            className="flex-1 px-3 py-2 border border-gray-300 rounded-lg text-sm font-mono focus:outline-none focus:ring-2 focus:ring-blue-500" />
          <button onClick={handleLookup} disabled={loading || !code.trim()}
            className="bg-blue-600 text-white px-4 py-2 rounded-lg text-sm font-medium hover:bg-blue-700 disabled:opacity-50">
            Lookup
          </button>
        </div>

        {error && <p className="text-red-500 text-sm mt-3">{error}</p>}
        {success && <p className="text-green-600 text-sm mt-3">{success}</p>}

        {/* Device found */}
        {deviceInfo && (
          <div className="mt-4 border-t border-gray-100 pt-4">
            <h3 className="font-semibold text-sm text-gray-900 mb-2">Device Found</h3>
            <p className="font-mono text-sm text-gray-700 mb-3">{code}</p>

            {/* Subscriber-status badge. Superadmin gets a distinct
                "observer" banner — MV Solutions never owns customer
                tanks, so the "first subscriber = owner" wording is
                wrong for them regardless of subscriber order. */}
            {isSuperAdmin ? (
              <div className="bg-blue-50 border border-blue-200 rounded-lg px-3 py-2 mb-3">
                <p className="text-blue-700 text-xs font-medium">You will be added as an observer (SenseFlow admin)</p>
              </div>
            ) : subscribers.length === 0 && (
              <div className="bg-green-50 border border-green-200 rounded-lg px-3 py-2 mb-3">
                <p className="text-green-700 text-xs font-medium">You will be the first subscriber (owner)</p>
              </div>
            )}

            {/* Invite only message */}
            {needsInvite && (
              <div className="bg-yellow-50 border border-yellow-200 rounded-lg px-3 py-2 mb-3">
                <p className="text-yellow-700 text-xs font-medium">This device requires an invite link from the owner</p>
              </div>
            )}

            {/* PIN input */}
            {needsPin && (
              <div className="mb-3">
                <p className="text-xs text-gray-500 mb-1">Enter access PIN</p>
                <input type="text" placeholder="Enter PIN" value={pin}
                  onChange={(e) => setPin(e.target.value)}
                  maxLength={6}
                  className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm text-center tracking-widest font-mono focus:outline-none focus:ring-2 focus:ring-blue-500" />
              </div>
            )}

            {/* Org accounts: device always goes to the org's shared pool
                (no personal-vs-org choice). Just show which org, and
                optionally let admin pick a wing to attach it to. */}
            {isOrg && !needsInvite && (
              <div className="mb-4">
                <div className="rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 mb-3">
                  <p className="text-[10px] uppercase tracking-wider text-blue-600 font-semibold">Adding to organisation</p>
                  <p className="text-sm text-blue-900 font-medium">{userData?.orgName || orgId}</p>
                </div>
                {groups.length > 0 && (
                  <div>
                    <p className="text-xs text-gray-500 mb-1">Assign to wing / group (optional)</p>
                    <select value={selectedGroup} onChange={(e) => setSelectedGroup(e.target.value)}
                      className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500">
                      <option value="">— None —</option>
                      {groups.map((g) => <option key={g.groupId} value={g.groupId}>{g.name}</option>)}
                    </select>
                  </div>
                )}
              </div>
            )}

            {/* Submit — label differs per account type. Org = add to
                shared pool; individual = personal subscribe. */}
            {!needsInvite && (
              <button onClick={handleSubscribe} disabled={loading}
                className="w-full bg-green-600 text-white py-2.5 rounded-lg text-sm font-medium hover:bg-green-700 disabled:opacity-50">
                {loading
                  ? (isOrg ? "Adding..." : "Subscribing...")
                  : isOrg
                    ? "Add to Organisation"
                    : isSuperAdmin
                      ? "Add to Observation Dashboard"
                      : subscribers.length === 0 ? "Subscribe as Owner" : "Subscribe"}
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
