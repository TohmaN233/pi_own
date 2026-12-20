"use client";
import { useEffect, useRef } from "react";

export type PdfLocation = { page: number; x: number; y: number; width: number; height: number; requestId: number };
type PdfViewport = { page: number; offset: number; left: number; zoom: number; fitWidth: boolean };

/** Render with the bundled PDF.js viewer, independent of native PDF/download preferences. */
export function PdfPreview({ url, title, location, onSourceLocate }: { url: string; title: string; location?: PdfLocation; onSourceLocate?: (position: { page: number; x: number; y: number }) => void }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const viewport = useRef<PdfViewport | null>(null);
  const sourceSync = Boolean(onSourceLocate);
  useEffect(() => {
    const receive = (event: MessageEvent) => {
      if (event.origin !== window.location.origin || event.source !== frame.current?.contentWindow || event.data?.file !== url) return;
      if (event.data.type === "pi-pdf-viewport" && Number.isSafeInteger(event.data.page) && event.data.page > 0 && Number.isFinite(event.data.offset) && Math.abs(event.data.offset) <= 1 && Number.isFinite(event.data.left) && event.data.left >= 0 && Number.isFinite(event.data.zoom) && event.data.zoom >= .25 && event.data.zoom <= 3 && typeof event.data.fitWidth === "boolean") {
        viewport.current = { page: event.data.page, offset: event.data.offset, left: event.data.left, zoom: event.data.zoom, fitWidth: event.data.fitWidth };
      }
      if (event.data.type === "pi-pdf-ready") {
        frame.current?.contentWindow?.postMessage({ type: "pi-pdf-source-sync", file: url, enabled: sourceSync }, window.location.origin);
        if (viewport.current) frame.current?.contentWindow?.postMessage({ type: "pi-pdf-restore", file: url, ...viewport.current }, window.location.origin);
        if (location) frame.current?.contentWindow?.postMessage({ type: "pi-pdf-jump", file: url, ...location }, window.location.origin);
      }
      if (event.data.type === "pi-pdf-source-location" && Number.isSafeInteger(event.data.page) && event.data.page > 0 && Number.isFinite(event.data.x) && Number.isFinite(event.data.y)) onSourceLocate?.({ page: event.data.page, x: event.data.x, y: event.data.y });
    };
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, [url, location, onSourceLocate, sourceSync]);
  useEffect(() => {
    frame.current?.contentWindow?.postMessage({ type: "pi-pdf-source-sync", file: url, enabled: sourceSync }, window.location.origin);
  }, [url, sourceSync]);
  useEffect(() => {
    if (location) frame.current?.contentWindow?.postMessage({ type: "pi-pdf-jump", file: url, ...location }, window.location.origin);
  }, [url, location]);
  return <iframe ref={frame} src={`/pdf-viewer.html?file=${encodeURIComponent(url)}`} title={title} style={{ width: "100%", height: "100%", flex: 1, minHeight: 0, border: 0, background: "#e8eaed" }}/>;
}
