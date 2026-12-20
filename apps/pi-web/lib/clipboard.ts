export function copyText(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    return navigator.clipboard.writeText(text);
  }
  const activeElement = document.activeElement;
  let ta: HTMLTextAreaElement | null = null;
  try {
    ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    return document.execCommand("copy") ? Promise.resolve() : Promise.reject(new Error("Copy was refused"));
  } catch (cause) {
    return Promise.reject(cause);
  } finally {
    ta?.remove();
    if (activeElement?.isConnected && activeElement instanceof HTMLElement) {
      activeElement.focus({ preventScroll: true });
    }
  }
}
