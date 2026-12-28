/** Minimal stroke icons for the nav (24px grid, currentColor). */
const p = { fill: "none", stroke: "currentColor", strokeWidth: 1.75, strokeLinecap: "round", strokeLinejoin: "round" } as const;

export const icons = {
  today: (
    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden {...p}>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 3v2M12 19v2M3 12h2M19 12h2" />
    </svg>
  ),
  followups: (
    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden {...p}>
      <path d="M4 12a8 8 0 1 0 2.3-5.6" />
      <path d="M4 4v4h4" />
      <path d="M12 8v4l3 2" />
    </svg>
  ),
  drafts: (
    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden {...p}>
      <rect x="3" y="5" width="18" height="14" rx="2" />
      <path d="m3 7 9 6 9-6" />
    </svg>
  ),
  commitments: (
    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden {...p}>
      <path d="M9 6h11M9 12h11M9 18h11" />
      <path d="m3.5 6 1 1 2-2M3.5 12l1 1 2-2" />
      <circle cx="5" cy="18" r="1.2" />
    </svg>
  ),
  talk: (
    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden {...p}>
      <rect x="9" y="3" width="6" height="11" rx="3" />
      <path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21" />
    </svg>
  ),
  messages: (
    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden {...p}>
      <path d="M4 5h16v11H9l-5 4z" />
      <path d="M8 9.5h8M8 12.5h5" />
    </svg>
  ),
  devices: (
    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden {...p}>
      <rect x="7" y="2.5" width="10" height="19" rx="2.5" />
      <path d="M11 18.5h2" />
    </svg>
  ),
  account: (
    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden {...p}>
      <circle cx="12" cy="8.5" r="3.5" />
      <path d="M5 20a7 7 0 0 1 14 0" />
    </svg>
  ),
  connections: (
    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden {...p}>
      <path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1" />
      <path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" />
    </svg>
  ),
};

export type IconName = keyof typeof icons;
