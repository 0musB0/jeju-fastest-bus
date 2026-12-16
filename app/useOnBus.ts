'use client';
import { useEffect, useState } from 'react';
import { moving, type Me, type OnBus } from '@/lib/onbus';
import { ONBUS_CONFIRM_MS, REFRESH_MS } from '@/lib/config';

// 지금 타고 있는 버스 후보: 움직이는 중(go)일 때 /api/plan?me=…에 물어, 내 위치와 실시간 버스 위치가 겹치는 버스를 받는다 (lib/onbus.ts).
// go가 켜지는 순간(첫 GPS 속도가 잡힘) 바로 한 번 묻고, 후보가 나오면 ONBUS_CONFIRM_MS 뒤 한 번 더 물어 같은 번호가 또 나오면 sure(확신)에 넣는다.
// 지나가는 차·옆 버스는 두 번 연속 같은 버스와 같은 속도로 겹치기 어렵다. 이후엔 20초마다.
// 위치를 못 받았거나(거부 포함) 걷는 중이면 빈 목록. 조회가 실패하면 직전 목록을 그대로 둔다.
export function useOnBus(active: boolean, go: boolean, meRef: { current: Me | undefined }): { buses: OnBus[]; sure: OnBus[] } {
  const [r, setR] = useState<{ buses: OnBus[]; sure: OnBus[] }>({ buses: [], sure: [] });
  useEffect(() => {
    if (!active || !go) { setR((x) => (x.buses.length ? { buses: [], sure: [] } : x)); return; }
    let dead = false, timer: ReturnType<typeof setTimeout>, prev = new Set<string>();
    // 다음 조회까지 기다릴 시간(ms)을 돌려준다
    const run = async (): Promise<number> => {
      const me = meRef.current;
      if (document.visibilityState !== 'visible') return REFRESH_MS;
      if (!me || !moving(me)) { prev = new Set(); setR((x) => (x.buses.length ? { buses: [], sure: [] } : x)); return REFRESH_MS; }
      try {
        const q = new URLSearchParams({ me: `${me.lat},${me.lng}`, acc: String(Math.round(me.acc ?? 0)), spd: (me.speed ?? 0).toFixed(1), ...(me.hdg !== undefined ? { hdg: String(Math.round(me.hdg)) } : {}) });
        const j = await fetch(`/api/plan?${q}`, { signal: AbortSignal.timeout(10_000), cache: 'no-store' }).then((x) => x.json());
        const buses: OnBus[] = Array.isArray(j.onBus) ? j.onBus : [], sure = buses.filter((b) => prev.has(b.no));
        prev = new Set(buses.map((b) => b.no));
        if (!dead) setR({ buses, sure });
        return buses.length && !sure.length ? ONBUS_CONFIRM_MS : REFRESH_MS;
      } catch { return REFRESH_MS; /* 이번엔 건너뜀 */ }
    };
    const tick = async () => { const wait = await run(); if (!dead) timer = setTimeout(tick, wait); };
    tick();
    return () => { dead = true; clearTimeout(timer); };
  }, [active, go]); // eslint-disable-line react-hooks/exhaustive-deps
  return r;
}
