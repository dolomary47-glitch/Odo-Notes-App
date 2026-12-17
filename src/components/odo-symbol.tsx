
/**
 * Odo Notes brand symbol — abstract lowercase "o" ring with a stepped
 * notch and a folded-page detail, on the brand-blue rounded-square tile.
 * Vector recreation of odo-app-icon.png; scales cleanly from favicon to
 * sidebar header. The tile uses the accent token so it follows the theme.
 */
export function OdoSymbol({ className }: { className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 512 512"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
    >
      <rect width="512" height="512" rx="114" fill="var(--odo-accent)" />
      <g fill="#FFFFFF">
        <path d="M 286 114 L 214 114 A 107 107 0 0 0 107 221 L 107 297 A 107 107 0 0 0 214 404 L 298 404 A 107 107 0 0 0 405 297 L 405 223 L 342 223 L 342 277 A 55 55 0 0 1 287 332 L 225 332 A 55 55 0 0 1 169 277 L 169 229 A 55 55 0 0 1 225 174 L 286 174 Z" />
        <path d="M 302 116 L 302 188 A 22 22 0 0 0 324 209 L 401 209 Z" />
      </g>
    </svg>
  );
}
