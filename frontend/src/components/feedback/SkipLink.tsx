/**
 * "Skip to content" link, shown on focus. Improves keyboard navigation and
 * satisfies the Lighthouse "skip links are focusable" check. The target element
 * must carry `id="main-content"`.
 */
export function SkipLink({ target = "main-content" }: { target?: string }) {
  return (
    <a href={`#${target}`} className="skip-link">
      Skip to content
    </a>
  );
}
