"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { BrowserMultiFormatReader } from "@zxing/browser";
import { BarcodeFormat, DecodeHintType } from "@zxing/library";
import { Eye, Flashlight, Minus, Package, Plus } from "lucide-react";
import { assignItemToLot } from "@/lib/actions";
import { kindOf, parseScan } from "@/lib/codes";

type Lot = { code: string; name: string };
type Toast = { kind: "ok" | "bad" | "info"; text: string; href?: string; hrefLabel?: string };

export default function Scanner({ lots, initialLot }: { lots: Lot[]; initialLot?: string }) {
  const router = useRouter();
  const videoRef = useRef<HTMLVideoElement>(null);
  const lastRef = useRef<{ code: string; at: number }>({ code: "", at: 0 });
  const [mode, setMode] = useState<"voir" | "ranger">(initialLot ? "ranger" : "voir");
  const [lot, setLot] = useState(initialLot ?? "");
  const [toast, setToast] = useState<Toast | null>(null);
  const [error, setError] = useState("");
  const [count, setCount] = useState(0);
  const trackRef = useRef<MediaStreamTrack | null>(null);
  const [torch, setTorch] = useState<boolean | null>(null);   // null = non géré
  const [zoom, setZoom] = useState<{ min: number; max: number; value: number } | null>(null);

  // Les handlers changent à chaque rendu ; la caméra, elle, ne doit démarrer qu'une fois.
  const stateRef = useRef({ mode, lot });
  stateRef.current = { mode, lot };

  useEffect(() => {
    let controls: { stop: () => void } | undefined;
    let dead = false;

    // TRY_HARDER décuple les tentatives par image : c'est ce qui rattrape un QR
    // plié, sali ou vu de loin. La liste de formats évite de perdre du temps
    // sur des symbologies qu'on ne croisera jamais.
    const hints = new Map();
    hints.set(DecodeHintType.TRY_HARDER, true);
    hints.set(DecodeHintType.POSSIBLE_FORMATS, [
      BarcodeFormat.QR_CODE, BarcodeFormat.EAN_13, BarcodeFormat.EAN_8,
      BarcodeFormat.CODE_128, BarcodeFormat.DATA_MATRIX,
    ]);
    const reader = new BrowserMultiFormatReader(hints, { delayBetweenScanAttempts: 80 });

    (async () => {
      try {
        const c = await reader.decodeFromConstraints(
          {
            video: {
              facingMode: { ideal: "environment" },
              // Plus de pixels sur le QR : c'est ce qui permet de le lire de loin.
              width: { ideal: 1920 },
              height: { ideal: 1080 },
              // @ts-expect-error contraintes non standard, ignorées si non gérées
              focusMode: "continuous",
            },
          },
          videoRef.current!,
          (result) => { if (result) void onScan(result.getText()); },
        );

        // Torche et zoom ne sont pas exposés partout — iOS en particulier.
        // On ne montre le bouton que si le matériel le déclare vraiment.
        const track = (videoRef.current?.srcObject as MediaStream | null)?.getVideoTracks()?.[0];
        if (track) {
          trackRef.current = track;
          const caps = track.getCapabilities?.() as
            | { torch?: boolean; zoom?: { min: number; max: number } }
            | undefined;
          if (caps?.torch) setTorch(false);
          if (caps?.zoom) {
            setZoom({ min: caps.zoom.min, max: caps.zoom.max, value: caps.zoom.min });
          }
        }
        if (dead) c.stop();
        else controls = c;
      } catch (e) {
        setError(
          e instanceof Error && /permission|NotAllowed/i.test(e.message)
            ? "Accès caméra refusé. Réglages ▸ Safari ▸ Caméra."
            : `Caméra indisponible : ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    })();

    return () => { dead = true; controls?.stop(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const buzz = () => { try { navigator.vibrate?.(40); } catch { /* iOS ignore */ } };

  const toggleTorch = async () => {
    const track = trackRef.current;
    if (!track || torch === null) return;
    const next = !torch;
    try {
      // @ts-expect-error `torch` est une contrainte non standard
      await track.applyConstraints({ advanced: [{ torch: next }] });
      setTorch(next);
    } catch {
      setToast({ kind: "bad", text: "La torche a été refusée par le navigateur." });
    }
  };

  const applyZoom = async (value: number) => {
    const track = trackRef.current;
    if (!track || !zoom) return;
    const v = Math.min(zoom.max, Math.max(zoom.min, value));
    try {
      // @ts-expect-error `zoom` est une contrainte non standard
      await track.applyConstraints({ advanced: [{ zoom: v }] });
      setZoom({ ...zoom, value: v });
    } catch { /* certains capteurs refusent en cours de flux */ }
  };

  async function onScan(raw: string) {
    const nowMs = Date.now();
    if (lastRef.current.code === raw && nowMs - lastRef.current.at < 2500) return;
    lastRef.current = { code: raw, at: nowMs };
    buzz();

    const code = parseScan(raw);
    const { mode: m, lot: targetLot } = stateRef.current;

    if (!code) {
      const r = await fetch(`/api/lookup?barcode=${encodeURIComponent(raw)}`).then((x) => x.json());
      if (r.code) { void handleBarda(r.code, m, targetLot); return; }
      setToast({
        kind: "info",
        text: `Code inconnu : ${raw.slice(0, 24)}`,
        href: `/objets/nouveau?barcode=${encodeURIComponent(raw)}${targetLot ? `&lot=${targetLot}` : ""}`,
        hrefLabel: "Créer un objet avec ce code-barres",
      });
      return;
    }
    void handleBarda(code, m, targetLot);
  }

  async function handleBarda(code: string, m: "voir" | "ranger", targetLot: string) {
    const kind = kindOf(code);

    if (kind === "lot" && m === "ranger") {
      setLot(code);
      setToast({ kind: "ok", text: `Lot cible : ${lots.find((l) => l.code === code)?.name ?? code}` });
      return;
    }
    if (m === "voir" || kind !== "item") {
      router.push(`/s/${code}`);
      return;
    }
    if (!targetLot) {
      setToast({ kind: "bad", text: "Choisis d'abord le lot cible." });
      return;
    }
    try {
      await assignItemToLot(code, targetLot);
    } catch {
      // Refusé par le serveur : sur la démo publique, rien ne s'enregistre.
      setToast({ kind: "bad", text: "Rangement refusé par le serveur (démo en lecture seule ?)." });
      return;
    }
    setCount((c) => c + 1);
    setToast({
      kind: "ok",
      text: `Rangé dans ${lots.find((l) => l.code === targetLot)?.name ?? targetLot}`,
      href: `/objets/${code}`,
      hrefLabel: code,
    });
  }

  return (
    <>
      <div className="row wrap" style={{ marginBottom: 12, maxWidth: 560, marginInline: "auto" }}>
        <div className="segmented" role="tablist">
          <button className={mode === "voir" ? "on" : ""} onClick={() => setMode("voir")}><Eye size={15} aria-hidden />Consulter</button>
          <button className={mode === "ranger" ? "on" : ""} onClick={() => setMode("ranger")}><Package size={15} aria-hidden />Ranger</button>
        </div>
        {mode === "ranger" && (
          <select
            className="input"
            value={lot}
            onChange={(e) => setLot(e.target.value)}
            style={{ flex: 1, minWidth: 160, padding: "8px 11px" }}
          >
            <option value="">Choisir le lot cible</option>
            {lots.map((l) => <option key={l.code} value={l.code}>{l.name}</option>)}
          </select>
        )}
      </div>

      {error ? (
        <div className="card" style={{ borderColor: "var(--bad)" }}>
          <div className="small">{error}</div>
          <p className="small muted">La caméra exige HTTPS (ou localhost).</p>
        </div>
      ) : (
        <div className="scanwrap">
          <video ref={videoRef} playsInline muted />
          <div className="reticle" />

          {(torch !== null || zoom) && (
            <div className="scan-tools">
              {torch !== null && (
                <button className={`btn sm ${torch ? "primary" : ""}`} onClick={toggleTorch}>
                  <Flashlight size={15} aria-hidden />{torch ? "Torche allumée" : "Torche"}
                </button>
              )}
              {zoom && (
                <>
                  <button className="btn sm icon" aria-label="Dézoomer" onClick={() => applyZoom(zoom.value - (zoom.max - zoom.min) / 8)}><Minus size={15} aria-hidden /></button>
                  <span className="chip">× {zoom.value.toFixed(1)}</span>
                  <button className="btn sm icon" aria-label="Zoomer" onClick={() => applyZoom(zoom.value + (zoom.max - zoom.min) / 8)}><Plus size={15} aria-hidden /></button>
                </>
              )}
            </div>
          )}
        </div>
      )}

      <p className="small muted center" style={{ marginTop: 10 }}>
        {mode === "ranger"
          ? `Scanne les étiquettes à la chaîne. ${count} rangé${count > 1 ? "s" : ""} dans cette session.`
          : "Scanne une étiquette pour ouvrir la fiche."}
      </p>

      {toast && (
        <div className={`toast glass ${toast.kind}`} onClick={() => setToast(null)}>
          <div className="row">
            <span className="small">{toast.text}</span>
            {toast.href && (
              <a className="btn sm" style={{ marginLeft: "auto" }} href={toast.href}>{toast.hrefLabel}</a>
            )}
          </div>
        </div>
      )}
    </>
  );
}
