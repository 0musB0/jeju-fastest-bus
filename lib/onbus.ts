import { ONBUS_ACC_M, ONBUS_HEADING_DEG, ONBUS_NEAR_M, ONBUS_SPEED_MS, ONBUS_STOPS, NEAR_STOP_M } from './config.ts';
import { distM, legPath, type Index, type Pt } from './direct.ts';
import type { BusLocation } from './realtime.ts';

// 지금 어느 버스를 타고 있는지: 내 GPS 위치가 노선 선 위에 있고 그 구간 근처(±1정류장)에 실시간 버스가 있으면 그 버스 후보.
// 외부 호출 없는 순수 함수 (실시간 조회는 /api/plan). 후보는 여러 개일 수 있어 화면이 칩으로 고르게 한다.
// 단순화: busopen 위치는 정류장 단위라 버스가 정류장 사이 어디쯤인지 모른다. 같은 구간의 다른 차(앞뒤 1정류장)와는 구분하지 않는다.
// 한계: 내 위치에서 1km 안에 정류장이 없는 긴 구간(정류장 간격 2km 넘는 급행·시골)은 못 찾는다. 기점(1번 정류장)을 막 떠난 버스는 빼서 첫 구간도 못 찾는다.
export type Me = Pt & { acc?: number; speed?: number; hdg?: number; t?: number }; // speed m/초, hdg 북쪽 0° 시계 방향, t = 위치를 받은 시각(ms)
const FRESH_MS = 30_000; // 이보다 묵은 위치는 안 쓴다: 가만히 있으면 GPS가 새 값을 안 줘서 내린 뒤에도 마지막 속도가 남는다
export type Cand = { routeId: string; seg: number; t: number; d: number }; // 내 위치 = 노선의 seg번째~seg+1번째 정류장 사이 t(0~1), d = 노선 선까지 거리(m)
export type OnBus = { routeIds: string[]; no: string; to: string; next: { id: string; name: string; lat: number; lng: number } };

const rad = Math.PI / 180;
// 움직이는 중이고 GPS가 쓸 만할 때만 찾는다. 정류장에서 기다리거나 걷는 사람 옆으로 지나가는 버스를 탄 것으로 보지 않게
export const moving = (me: Me, now = Date.now()) => (me.acc ?? 0) <= ONBUS_ACC_M && (me.speed ?? 0) >= ONBUS_SPEED_MS && (me.t === undefined || now - me.t <= FRESH_MS);

// GPS가 속도·방향을 안 주는 폰(아이폰 일부)용: 두 위치로 속도(m/초)와 방향을 잰다. 오차(acc) 안의 움직임은 제자리로 본다.
export function drift(a: Pt & { t: number }, b: Pt & { t: number }, acc = 0): { speed: number; hdg?: number } {
  const dt = (b.t - a.t) / 1000, d = distM(a, b);
  if (dt <= 0 || d <= acc) return { speed: 0 };
  return { speed: d / dt, hdg: (Math.atan2((b.lng - a.lng) * Math.cos(a.lat * rad), b.lat - a.lat) / rad + 360) % 360 };
}

// 꺾은선 위에서 점 p에 가장 가까운 곳: 거리(m), 선을 따라 잰 위치 비율(0~1), 그 곳의 진행 방위(도)
function nearest(p: Pt, pts: Pt[]): { d: number; t: number; brg: number } {
  const kx = 111320 * Math.cos(p.lat * rad), ky = 110574;
  const xy = pts.map((q) => [(q.lng - p.lng) * kx, (q.lat - p.lat) * ky]);
  const len = (i: number) => Math.hypot(xy[i + 1][0] - xy[i][0], xy[i + 1][1] - xy[i][1]);
  let total = 0;
  for (let i = 0; i + 1 < xy.length; i++) total += len(i);
  let best = { d: Infinity, t: 0, brg: 0 }, run = 0;
  for (let i = 0; i + 1 < xy.length; i++) {
    const [ax, ay] = xy[i], dx = xy[i + 1][0] - ax, dy = xy[i + 1][1] - ay, l2 = dx * dx + dy * dy;
    const u = l2 ? Math.min(1, Math.max(0, -(ax * dx + ay * dy) / l2)) : 0;
    const d = Math.hypot(ax + u * dx, ay + u * dy);
    if (d < best.d) best = { d, t: total ? (run + u * len(i)) / total : 0, brg: (Math.atan2(dx, dy) / rad + 360) % 360 };
    run += len(i);
  }
  return best;
}
const turn = (a: number, b: number) => { const x = Math.abs(a - b) % 360; return x > 180 ? 360 - x : x; };

// 내 위치가 선 위에 있는 노선 후보 (가까운 순). 방향이 어긋난 노선은 뺀다. 큰길에는 노선이 수십 개라 조회할 개수는 서버가 지금 운행 중인 것만 골라 자른다.
export function candidates(me: Me, ix: Index): Cand[] {
  if (!moving(me)) return [];
  const tol = ONBUS_NEAR_M + (me.acc ?? 0), best = new Map<string, Cand>();
  for (const s of ix.near(me, NEAR_STOP_M)) for (const [r, i] of ix.onStation.get(s.id) ?? []) for (const seg of [i - 1, i]) {
    if (seg < 0 || seg + 1 >= r.stops.length || best.get(r.id)?.seg === seg) continue;
    const pts = legPath(ix, r, seg, seg + 1);
    if (pts.length < 2) continue;
    const n = nearest(me, pts);
    if (n.d > tol || (me.hdg !== undefined && turn(n.brg, me.hdg) > ONBUS_HEADING_DEG)) continue;
    if (n.d < (best.get(r.id)?.d ?? Infinity)) best.set(r.id, { routeId: r.id, seg, t: n.t, d: n.d });
  }
  return [...best.values()].sort((a, b) => a.d - b.d);
}

// 후보 노선의 실시간 위치와 겹치는 버스. 같은 번호·같은 다음 정류장은 한 칩으로 합친다.
// 버스가 기점(1번 정류장)에 서 있는 건 출발 대기일 수 있어 뺀다 (api/plan과 같은 규칙).
export function matchBuses(cands: Cand[], locs: Map<string, BusLocation>, ix: Index, byRoute: (id: string) => { no: string; to: string; stops: string[] } | undefined): OnBus[] {
  const out = new Map<string, OnBus & { gap: number }>();
  for (const c of cands) {
    const r = byRoute(c.routeId), loc = locs.get(c.routeId);
    if (!r || !loc?.ok) continue;
    const u = c.seg + c.t;
    const near = loc.stops.filter((s) => s.bus && s.ord > 1 && s.ord <= r.stops.length).map((s) => ({ b: s.ord - 1, gap: Math.abs(u - (s.ord - 1 + 0.5)) })).filter((x) => x.gap <= ONBUS_STOPS).sort((x, y) => x.gap - y.gap)[0];
    if (!near) continue;
    // 다음 정류장 = 내 위치 다음 정류장. 단 버스가 이미 그 정류장에 닿았다고 나오면(GPS보다 앞섬) 그 다음 정류장 (안 그러면 이미 지나간 정류장에서 탄다고 계산한다)
    const nextIdx = r.stops.findIndex((id, n) => n > Math.max(c.seg, near.b) && !!ix.byId.get(id));
    if (nextIdx < 0) continue;
    const st = ix.byId.get(r.stops[nextIdx])!, base = r.no.split('-')[0], key = `${base}|${st.id}`, gap = near.gap, o = out.get(key);
    if (!o) out.set(key, { routeIds: [c.routeId], no: base, to: r.to, next: { id: st.id, name: st.name, lat: st.lat, lng: st.lng }, gap });
    else (o.routeIds.push(c.routeId), (o.gap = Math.min(o.gap, gap)));
  }
  return [...out.values()].sort((a, b) => a.gap - b.gap).map(({ gap: _g, ...v }) => v);
}
