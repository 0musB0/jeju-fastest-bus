'use client';
import { useEffect, useState } from 'react';
import { moving, type Me, type OnBus } from '@/lib/onbus';
import { REFRESH_MS } from '@/lib/config';

// 지금 타고 있는 버스 후보: 움직이는 중일 때만 20초마다 /api/plan?me=…에 물어, 내 위치와 실시간 버스 위치가 겹치는 버스를 받는다 (lib/onbus.ts).
// 위치를 못 받았거나(거부 포함) 걷는 중이면 빈 목록. 조회가 실패하면 직전 목록을 그대로 둔다.
export function useOnBus(active: boolean, hasMe: boolean, meRef: { current: Me | undefined }): OnBus[] {
  const [buses, setBuses] = useState<OnBus[]>([]);
  useEffect(() => {
    if (!active || !hasMe) { setBuses((b) => (b.length ? [] : b)); return; }
    let dead = false;
    const run = async () => {
      const me = meRef.current;
      if (document.visibilityState !== 'visible') return;
      if (!me || !moving(me)) return setBuses((b) => (b.length ? [] : b));
      try {
        const q = new URLSearchParams({ me: `${me.lat},${me.lng}`, acc: String(Math.round(me.acc ?? 0)), spd: (me.speed ?? 0).toFixed(1), ...(me.hdg !== undefined ? { hdg: String(Math.round(me.hdg)) } : {}) });
        const r = await fetch(`/api/plan?${q}`, { signal: AbortSignal.timeout(10_000), cache: 'no-store' }).then((x) => x.json());
        if (!dead) setBuses(Array.isArray(r.onBus) ? r.onBus : []);
      } catch { /* 이번엔 건너뜀 */ }
    };
    run();
    const id = setInterval(run, REFRESH_MS);
    return () => { dead = true; clearInterval(id); };
  }, [active, hasMe]); // eslint-disable-line react-hooks/exhaustive-deps
  return buses;
}
