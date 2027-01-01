const paths = {
  chat: "M20 10.5a6.5 6.5 0 0 1-6.5 6.5h-3L5 20v-4.7a6.5 6.5 0 0 1 4.5-11.3h4a6.5 6.5 0 0 1 6.5 6.5Z",
  work: "M4 7h16v13H4zM9 7V4h6v3M4 12c5 2 11 2 16 0m-9 1.5h2",
  plus: "M12 5v14M5 12h14",
  down: "m6 9 6 6 6-6",
  right: "m9 6 6 6-6 6",
  back: "m15 6-6 6 6 6",
  arrow: "M4 12h15m-6-6 6 6-6 6",
  corner: "M5 19 19 5M8 5h11v11",
  send: "M12 20V4m-6 6 6-6 6 6",
  task: "M5 4h14v16H5zM8 12l2.5 2.5L16 9",
  calendar: "M4 7h16v13H4zM4 11h16M8 4v5m8-5v5",
  paperclip: "m8 13 6-6a2 2 0 0 1 3 3l-7.5 7.5a3.5 3.5 0 0 1-5-5L13 4a4.5 4.5 0 0 1 6.4 6.4L11 19",
  file: "M6 3h8l4 4v14H6zM14 3v5h4M9 12h6m-6 4h6",
  book: "M4 5h5a3 3 0 0 1 3 3v12a3 3 0 0 0-3-3H4zM20 5h-5a3 3 0 0 0-3 3v12a3 3 0 0 1 3-3h5z",
  inbox: "M4 13 7 5h10l3 8v6H4zM4 13h5v3h6v-3h5",
  download: "M12 3v12m-4-4 4 4 4-4M5 16v4h14v-4",
  refresh: "M19 8a8 8 0 1 0 1 7m0-11v5h-5",
  settings: "M5 7h14M5 17h14M9 4v6m6 4v6",
  close: "m6 6 12 12M18 6 6 18",
  attach: "M5 16v3h14v-3m-7 0V4m-4 4 4-4 4 4",
  check: "m5 12 4 4L19 6",
  info: "M12 10v6m0-9h.01M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z",
  more: "M5 12h.01m7 0h.01m7 0h.01",
} as const;

export function WorkspaceIcon({ name, size = 20 }: { name: keyof typeof paths; size?: number }) {
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d={paths[name]} /></svg>;
}

export function AlongMark({ className = "" }: { className?: string }) {
  return <span className={`along-mark ${className}`} aria-hidden="true"><i /><i /><i /></span>;
}
