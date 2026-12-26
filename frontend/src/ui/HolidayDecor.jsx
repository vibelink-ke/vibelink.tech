import { useEffect, useRef, useState } from 'react';
import { api } from '../api/client';

/**
 * On a holiday: a garland hanging across the top of a public page (customer portal, website) with a greeting sign
 * swinging under it. The markup comes from the server (holidays.js decorHtml), the same as the hotspot sign-in page's,
 * so every page shows the same decoration. ?holiday=<id> in the address shows one on any day.
 */
export default function HolidayDecor() {
  const [d, setD] = useState(null);
  const ref = useRef(null);

  useEffect(() => {
    let live = true;
    const preview = new URLSearchParams(window.location.search).get('holiday');
    api.publicHoliday(preview).then((r) => {
      if (!live || !r?.html) return;
      const key = `vibelink_hd_${r.id}_${r.date}`;
      try { if (!preview && localStorage.getItem(key)) return; } catch { /* private mode: show it */ }
      // The close button's inline handler and the script are for plain pages; here React does both.
      setD({ key, html: r.html.replace(/\sonclick="[^"]*"/, '').replace(/<script>[\s\S]*?<\/script>/g, '') });
    }).catch(() => {});
    return () => { live = false; };
  }, []);

  useEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const onClick = (e) => {
      if (!e.target.closest('[data-vhd-close]')) return;
      try { localStorage.setItem(d.key, '1'); } catch { /* nothing to remember it in */ }
      setD(null);
    };
    el.addEventListener('click', onClick);
    return () => el.removeEventListener('click', onClick);
  }, [d]);

  if (!d) return null;
  return <div ref={ref} dangerouslySetInnerHTML={{ __html: d.html }} />;
}
