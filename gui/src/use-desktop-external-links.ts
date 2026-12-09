import { useEffect } from "react";
import { isDesktopShell, isExternalLink } from "./lib/desktop-shell";

/** In the desktop shell, hands external link clicks to the system browser instead of navigating the webview. */
export function useDesktopExternalLinks() {
  useEffect(() => {
    if (!isDesktopShell()) return;
    const interceptExternalLinks = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const anchor = target.closest("a[href]");
      if (!(anchor instanceof HTMLAnchorElement)) return;
      const href = anchor.href;
      if (!isExternalLink(href)) return;
      event.preventDefault();
      // Rust denies external HTTP(S) navigation and opens it in the system browser.
      window.location.assign(href);
    };
    document.addEventListener("click", interceptExternalLinks, true);
    return () => document.removeEventListener("click", interceptExternalLinks, true);
  }, []);
}
