import type { ReactNode } from "react";

const PATHS = {
  chat: <path d="M20.5 11.8c0 4.3-3.8 7.7-8.5 7.7-1.3 0-2.6-.3-3.7-.8L4 20.5l1.4-3.7a7.3 7.3 0 0 1-2.4-5c0-4.3 3.8-7.8 8.5-7.8s9 3.5 9 7.8z" />,
  terminal: (
    <>
      <rect x="3.5" y="4.5" width="17" height="15" rx="2.6" />
      <path d="M7.5 9.5l3 2.8-3 2.7M12.8 15.5h4" />
    </>
  ),
  activity: <path d="M3.5 12h3.8l2.4-6.2 4.1 12.4 2.4-6.2h4.3" />,
  columns: (
    <>
      <rect x="3.5" y="4.5" width="17" height="15" rx="2.6" />
      <path d="M12 4.5v15" />
    </>
  ),
  logout: (
    <>
      <path d="M14.5 8.5V6.2a1.7 1.7 0 0 0-1.7-1.7H6.2a1.7 1.7 0 0 0-1.7 1.7v11.6a1.7 1.7 0 0 0 1.7 1.7h6.6a1.7 1.7 0 0 0 1.7-1.7v-2.3" />
      <path d="M10.5 12h9M16.5 9l3 3-3 3" />
    </>
  ),
  task: (
    <>
      <rect x="4" y="4" width="16" height="16" rx="4" />
      <path d="M8.8 12.4l2.2 2.2 4.2-4.6" />
    </>
  ),
  folder: <path d="M3.5 7.6A2.6 2.6 0 0 1 6.1 5h3.2a2 2 0 0 1 1.6.8l.9 1.3a2 2 0 0 0 1.6.8h4.5a2.6 2.6 0 0 1 2.6 2.6v6.9a2.6 2.6 0 0 1-2.6 2.6H6.1a2.6 2.6 0 0 1-2.6-2.6z" />,
  users: (
    <>
      <circle cx="9.2" cy="8.2" r="3.2" />
      <path d="M3.6 19.4a5.6 5.6 0 0 1 11.2 0" />
      <path d="M16.2 5.4a3.2 3.2 0 0 1 0 5.6" />
      <path d="M20.4 19.4a5.4 5.4 0 0 0-3.9-5.1" />
    </>
  ),
  plus: <path d="M12 5.5v13M5.5 12h13" />,
  spark: (
    <>
      <path d="M11 3.5l1.7 4.3L17 9.5l-4.3 1.7L11 15.5 9.3 11.2 5 9.5l4.3-1.7z" />
      <path d="M18 14.5l.9 2.1 2.1.9-2.1.9-.9 2.1-.9-2.1-2.1-.9 2.1-.9z" />
    </>
  ),
  refresh: (
    <>
      <path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3" />
      <path d="M19.6 4.6v4.6H15" />
    </>
  ),
  send: (
    <>
      <path d="M20.5 3.5L10.8 13.2" />
      <path d="M20.5 3.5l-6.2 17-3.5-7.3-7.3-3.5z" />
    </>
  ),
  x: <path d="M6.5 6.5l11 11M17.5 6.5l-11 11" />,
  pen: (
    <>
      <path d="M4.5 19.5l1-4 10.6-10.6a2.1 2.1 0 0 1 3 3L8.5 18.5z" />
      <path d="M13.8 6.2l3 3" />
    </>
  ),
  upload: (
    <>
      <path d="M12 15.5V5" />
      <path d="M7.8 9.2L12 5l4.2 4.2" />
      <path d="M5 19.5h14" />
    </>
  ),
  file: (
    <>
      <path d="M13.5 3.5H7.8A2.3 2.3 0 0 0 5.5 5.8v12.4a2.3 2.3 0 0 0 2.3 2.3h8.4a2.3 2.3 0 0 0 2.3-2.3V8.5z" />
      <path d="M13.5 3.5v5h5" />
    </>
  ),
  chevron: <path d="M9.5 6.5l5.5 5.5-5.5 5.5" />,
  question: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M9.7 9.6a2.4 2.4 0 1 1 3.4 2.2c-.7.3-1.1.8-1.1 1.5v.5" />
      <path d="M12 16.6v.4" />
    </>
  ),
  target: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <circle cx="12" cy="12" r="4.3" />
      <circle cx="12" cy="12" r="1" fill="currentColor" />
    </>
  ),
  check: <path d="M5.5 12.5l4.2 4.2 8.8-9.4" />,
  info: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 11v5.4M12 7.9v.4" />
    </>
  ),
  calendar: (
    <>
      <rect x="3.5" y="5.5" width="17" height="15" rx="2.6" />
      <path d="M3.5 10h17M8 3.5v4M16 3.5v4" />
    </>
  ),
  panel: (
    <>
      <rect x="3.5" y="4.5" width="17" height="15" rx="2.6" />
      <path d="M14.5 4.5v15" />
    </>
  ),
  theme: <path d="M18.5 15.6A8 8 0 0 1 8.4 5.5a8.5 8.5 0 1 0 10.1 10.1z" />,
  invite: (
    <>
      <circle cx="9" cy="8" r="3.3" />
      <path d="M3.4 19a5.6 5.6 0 0 1 11.2 0" />
      <path d="M18 8v6M15 11h6" />
    </>
  ),
  settings: (
    <>
      <circle cx="12" cy="12" r="3" />
      <path d="M12 2.5v3M12 18.5v3M4.3 4.3l2.1 2.1M17.6 17.6l2.1 2.1M2.5 12h3M18.5 12h3M4.3 19.7l2.1-2.1M17.6 6.4l2.1-2.1" />
    </>
  ),
  plug: (
    <>
      <path d="M9 3.5v4M15 3.5v4" />
      <path d="M7 7.5h10v3.8a5 5 0 0 1-5 5 5 5 0 0 1-5-5z" />
      <path d="M12 16.3v4.2" />
    </>
  ),
  history: (
    <>
      <path d="M4.5 12a7.5 7.5 0 1 0 2.4-5.5" />
      <path d="M4.4 4.6v4.4H8.8" />
      <path d="M12 7.8V12l2.8 1.8" />
    </>
  ),
  chart: (
    <>
      <path d="M4 20.5h16" />
      <path d="M7 20.5v-6M12 20.5V8M17 20.5v-9" />
    </>
  ),
} satisfies Record<string, ReactNode>;

export type IconName = keyof typeof PATHS;

export function Icon({ name, className = "size-4" }: { name: IconName; className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {PATHS[name]}
    </svg>
  );
}
