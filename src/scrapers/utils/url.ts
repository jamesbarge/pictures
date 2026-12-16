/**
 * URL utilities for scrapers
 */

/**
 * Normalize a URL to be absolute, using the given base URL for relative paths.
 *
 * Handles three forms:
 * - Absolute URLs (`http://...`) — returned as-is
 * - Root-relative paths (`/path`) — prepended with baseUrl
 * - Bare paths (`path`) — prepended with baseUrl + "/"
 */
export function normalizeUrl(url: string, baseUrl: string): string {
  if (url.startsWith("http")) {
    return url;
  }
  if (url.startsWith("/")) {
    return `${baseUrl}${url}`;
  }
  return `${baseUrl}/${url}`;
}

/**
 * Create a URL-safe slug from a title, truncated to 50 characters.
 * Used for generating stable sourceId strings in scrapers.
 */
export function slugify(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^\w\s-]/g, "")
    .replace(/\s+/g, "-")
    .substring(0, 50);
}

/** A canonical Close-Up programme page. Never normalise the actual ticket destination. */
export function closeUpProgrammeUrl(value?: string): string | undefined {
  if (!value) return;
  const origin = "https://www.closeupfilmcentre.com";
  try {
    const page = new URL(value, origin);
    if (!["http:", "https:"].includes(page.protocol) ||
        !["closeupfilmcentre.com", "www.closeupfilmcentre.com"].includes(page.hostname) ||
        !page.pathname.startsWith("/film_programmes/")) return;
    const path = page.pathname.replace(/\/+$/, "");
    return path === "/film_programmes" ? undefined : origin + path;
  } catch {
    return undefined;
  }
}
