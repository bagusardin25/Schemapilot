/**
 * Brand mark: a verified plane resting on the schema beneath it.
 * Monochrome — it inherits the surrounding text colour.
 */
export function SchemaPilotMark({ className = "h-7 w-7" }: { className?: string }) {
  return (
    <svg
      viewBox="6 5.75 24 24"
      fill="currentColor"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden="true"
    >
      <path d="M18 8.5L26 13.1L18 17.7L10 13.1L18 8.5Z" />
      <path d="M10 18.6L18 23.2L26 18.6V22.4L18 27L10 22.4V18.6Z" fillOpacity="0.45" />
    </svg>
  );
}
