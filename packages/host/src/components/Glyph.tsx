const paths = {
  back: 'm10 5-7 7 7 7M3 12h18',
  forward: 'm14 5 7 7-7 7M3 12h18',
  wave: 'M2 10v4m4-9v14M10 2v20m4-15v10m4-13v16m4-11v6',
  folder: 'M2 6a2 2 0 0 1 2-2h5l3 3h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2z',
  add: 'M5 12h14M12 5v14',
  copy: 'M8 8h12v13H8zM4 16H3V3h12v1',
  trash: 'M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7',
  expand: 'M4 4v16M20 4v16M8 12h8M13 9l3 3-3 3',
  settings: 'M3 6h4m4 0h10M3 18h10m4 0h4M3 12h12m4 0h2M7 4h4v4H7zM15 10h4v4h-4zM13 16h4v4h-4z',
  undo: 'M9 5 3 11l6 6M3 11h11a7 7 0 0 1 7 7',
  redo: 'M15 5l6 6-6 6m6-6H10a7 7 0 0 0-7 7',
  play: 'M6 4 20 12 6 20Z',
  from: 'M3 4v16M9 4l12 8-12 8Z',
  full: 'M4 5l10 7L4 19ZM19 5v14',
  stop: 'M5 5h14v14H5Z',
  loop: 'M3 11V9a3 3 0 0 1 3-3h14l-3-3m3 3-3 3M21 13v2a3 3 0 0 1-3 3H4l3-3m-3 3 3 3',
  clear: 'M3 13l10-10 8 8-10 10H9zM7 9l8 8m-5 4h11',
  close: 'm6 6 12 12M6 18 18 6',
  search: 'M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0Zm-2 5 6 6',
  up: 'm6 14 6-6 6 6',
  down: 'm6 10 6 6 6-6',
  download: 'M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4',
  upload: 'M12 15V3m-5 5 5-5 5 5M4 16v4h16v-4',
  select: 'M4 3l16 9-7 1-3 7Z',
  mute: 'M3 9h4l5-4v14l-5-4H3zM16 10l5 5m0-5-5 5',
  solo: 'M12 3v18m-5-13v8m10-8v8M2 11v2m20-2v2',
  snap: 'M4 4h5v10a3 3 0 0 0 6 0V4h5v10a8 8 0 0 1-16 0ZM4 9h5m6 0h5',
  edit: 'm15 5 4 4M4 16 17 3l4 4-13 13-5 1z',
  clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM12 7v5l3 2',
  check: 'm4 12 5 5L20 6',
  grip: 'M9 6h.2M9 12h.2M9 18h.2M15 6h.2M15 12h.2M15 18h.2',
  bonus: 'm12 2 3 7 7 3-7 3-3 7-3-7-7-3 7-3Z',
};
export function Glyph({ name, size = 16 }: { name: keyof typeof paths; size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true"
    fill={['play', 'stop', 'from', 'full'].includes(name) ? 'currentColor' : 'none'}
    stroke="currentColor" strokeWidth={name === 'wave' || name === 'grip' ? 2.6 : 1.8}
    strokeLinecap="round" strokeLinejoin="round"><path d={paths[name]} /></svg>;
}
