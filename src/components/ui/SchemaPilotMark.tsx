import { useId } from "react";

/** Brand mark. Each instance gets its own gradient id so the page never has duplicate ids. */
export function SchemaPilotMark({ className = "h-7 w-7" }: { className?: string }) {
  const gradientId = useId();

  return (
    <svg
      viewBox="0 0 36 36"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden="true"
    >
      <rect
        x="1.5"
        y="1.5"
        width="33"
        height="33"
        rx="9"
        fill={`url(#${gradientId})`}
        stroke="rgba(188,179,255,0.35)"
        strokeWidth="1.2"
      />
      <path
        d="M10.5 13.5L18 9.2L25.5 13.5V17.4L18 13.1L10.5 17.4V13.5Z"
        fill="#FFFFFF"
      />
      <path
        d="M10.5 19.2L18 23.5L25.5 19.2V22.9L18 27.2L10.5 22.9V19.2Z"
        fill="#BCB3FF"
      />
      <circle cx="18" cy="18.2" r="2.2" fill="#F4A60B" />
      <defs>
        <linearGradient id={gradientId} x1="2" y1="2" x2="34" y2="34" gradientUnits="userSpaceOnUse">
          <stop stopColor="#281951" />
          <stop offset="1" stopColor="#0D0B18" />
        </linearGradient>
      </defs>
    </svg>
  );
}
