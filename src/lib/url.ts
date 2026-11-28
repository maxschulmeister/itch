import { openUrl } from "@tauri-apps/plugin-opener";
import { toast } from "sonner";

// Prepend https:// if no protocol is present
export function normalizeUrl(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) return trimmed;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

// Validate URL scheme for safe opening
export function isAllowedUrlScheme(url: string): boolean {
  try {
    const parsed = new URL(url);
    return ["http:", "https:", "mailto:"].includes(parsed.protocol);
  } catch {
    return false;
  }
}

/** Opens a link in the browser, or shows an error for an unsafe scheme. */
export function openExternalLink(href: string) {
  const url = normalizeUrl(href);
  if (isAllowedUrlScheme(url)) {
    openUrl(url).catch((error) => console.error("Failed to open link:", error));
  } else {
    toast.error("Cannot open links with this URL scheme");
  }
}
