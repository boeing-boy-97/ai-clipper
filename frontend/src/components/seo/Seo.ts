import { useEffect } from "react";

const APP_NAME = "ClipForge AI";

function setMeta(name: string, content: string, property = false) {
  const attr = property ? "property" : "name";
  let el = document.head.querySelector<HTMLMetaElement>(`meta[${attr}="${name}"]`);
  if (!el) {
    el = document.createElement("meta");
    el.setAttribute(attr, name);
    document.head.appendChild(el);
  }
  el.setAttribute("content", content);
}

function removeMeta(name: string, property = false) {
  const attr = property ? "property" : "name";
  document.head.querySelectorAll<HTMLMetaElement>(`meta[${attr}="${name}"]`).forEach((el) => el.remove());
}

type SeoOptions = {
  title: string;
  description: string;
  /** Private routes must not be indexed. This is a courtesy, not a security control. */
  noindex?: boolean;
  /** Full canonical URL. Defaults to the current origin + pathname. */
  canonical?: string;
};

/**
 * Updates document.title and the SEO/social meta tags for the current route.
 * Public routes are indexable; private/dashboard routes set `noindex` so search
 * crawlers skip them (authentication is still enforced on the server regardless).
 */
export function useSeo({ title, description, noindex = false, canonical }: SeoOptions) {
  useEffect(() => {
    const fullTitle = title.includes(APP_NAME) ? title : `${title} · ${APP_NAME}`;
    document.title = fullTitle;

    setMeta("description", description);
    setMeta("og:title", fullTitle, true);
    setMeta("og:description", description, true);
    setMeta("og:type", "website", true);
    setMeta("twitter:card", "summary_large_image");
    setMeta("twitter:title", fullTitle);
    setMeta("twitter:description", description);

    const url = canonical ?? window.location.origin + window.location.pathname;
    setMeta("og:url", url, true);

    // Keep a single, correct robots directive per route.
    removeMeta("robots");
    setMeta("robots", noindex ? "noindex, nofollow" : "index, follow");

    // A canonical link element is more reliably honoured than the meta tag.
    let link = document.head.querySelector<HTMLLinkElement>('link[rel="canonical"]');
    if (!link) {
      link = document.createElement("link");
      link.rel = "canonical";
      document.head.appendChild(link);
    }
    link.href = url;

    return () => {
      // No-op cleanup: the next route's effect overwrites these tags.
    };
  }, [title, description, noindex, canonical]);
}

export { APP_NAME };
