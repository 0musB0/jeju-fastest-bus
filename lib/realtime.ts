import { legFare, routeFare, type Route } from './odsay.ts';
import { FEEDER_LATE_MAX_MIN, MIN_PER_STOP, PACE_GAP_MS, PACE_HI, PACE_K, PACE_LO, PACE_STEP, PACE_WINDOW_MS, TURN_MIN } from './config.ts';
import type { Trip } from './direct.ts';
// 제주 버스정보(busopen) BusLocation 응답(XML) 해석. 외부 호출 없음.
// 응답은 노선의 모든 정류장을 순서대로 주고, 버스가 있는 정류장에만 plateNo가 붙는다.

export type BusLocation = { ok: true; stops: { stationId: string; ord: number; bus: boolean }[] } | { ok: false; reason: string };

const field = (xml: string, name: string) => xml.match(new RegExp(`<${name}>([^<]*)</${name}>`))?.[1];

export function parseBusLocation(xml: string): BusLocation {
  const code = field(xml, 'resultCode');
  if (code !== '00') return { ok: false, reason: `실시간 API 오류 (${code ?? '응답 형식 다름'})` };
  const stops = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map(([, it]) => {
    const plate = field(it, 'plateNo');
    return { stationId: field(it, 'stationId') ?? '', ord: Number(field(it, 'stationOrd')), bus: !!plate && plate !== 'null' };
  }).filter((x) => x.stationId && Number.isFinite(x.ord)); // 깨진 항목은 버린다 (NaN 순번이 남은 정류장 수 계산으로 번지지 않게)
  return { ok: true, stops };
}

// 우리 정류장까지 남은 정류장 수 (가까운 버스부터). 정류장이 노선에 없으면 null.
export function stopsAway(loc: { stationId: string; ord: number; bus: boolean }[], stationId: string): number[] | null {
  return ahead(loc, stationId, (from, to) => to - from);
}

// 같은 버스들이 우리 정류장까지 몇 분 걸리는지: 정류장 수가 아니라 시간표의 정류장별 소요(offset(순번) = 기점에서 걸리는 분)로 잰다.
// 정류장 수 × 평균은 버스가 오는 구간이 탈 구간과 다르면 크게 틀렸다 (182번 급행: 성판악~제주대는 정류장당 4분, 시내는 1.6분)
export const minsAway = (loc: { stationId: string; ord: number; bus: boolean }[], stationId: string, offset: (ord: number) => number) =>
  ahead(loc, stationId, (from, to) => Math.max(0, offset(to) - offset(from)));

function ahead(loc: { stationId: string; ord: number; bus: boolean }[], stationId: string, cost: (from: number, to: number) => number): number[] | null {
  const mine = loc.filter((s) => s.stationId === stationId).map((s) => s.ord);
  if (!mine.length) return null;
  // 같은 정류장이 노선에 여러 번 나오면(회차·가상정류소) 버스마다 가장 가까운 것만 센다.
  const away = loc.filter((s) => s.bus).flatMap((b) => {
    const c = mine.filter((m) => m >= b.ord).map((m) => cost(b.ord, m));
    return c.length ? [Math.min(...c)] : [];
  });
  return away.sort((a, b) => a - b);
}

// 노선의 지금 속도: 시간표는 기점 출발 시각으로만 쓰고, 정류장 사이 소요는 버스가 실제로 정류장을 옮긴 시간으로 잰다 (Mus 요청 2026-12-15).
// snaps = 최근 위치 기록(오래된 순, 기점에 서 있는 차는 뺀 순번들). 버스는 앞지르지 않는다고 보고 기록 사이를 순서대로 잇는다.
// el = 최근 PACE_WINDOW_MS 안에 버스들이 정류장을 옮기는 데 실제로 걸린 분의 합, tr = 같은 구간의 시간표 소요 합 (offset = 순번 → 기점부터 분)
// 단순화: 처음 본 순간부터 재므로 그 정류장에 먼저 와 있던 시간은 빠진다(약간 빠르게). 기록이 PACE_GAP_MS 넘게 벌어지면 잇지 않는다
export type Snap = { t: number; ords: number[] };
export function moved(snaps: Snap[], offset: (ord: number) => number, now: number): { el: number; tr: number } {
  let live: { ord: number; t: number }[] = [], el = 0, tr = 0, prevT = -Infinity;
  for (const { t, ords } of snaps) {
    if (t - prevT > PACE_GAP_MS) live = [];
    prevT = t;
    const next: { ord: number; t: number }[] = [];
    let j = 0;
    for (const o of [...ords].sort((a, b) => b - a)) {
      while (j < live.length && live[j].ord > o) j++;
      const b = live[j];
      if (!b || o - b.ord > PACE_STEP) { next.push({ ord: o, t }); continue; }
      j++;
      if (o === b.ord) { next.push(b); continue; }
      if (t > now - PACE_WINDOW_MS) (el += (t - b.t) / 60000), (tr += offset(o) - offset(b.ord));
      next.push({ ord: o, t });
    }
    live = next;
  }
  return { el, tr };
}
// 잰 값 → 배율 (1 = 시간표대로). 기본값(prior, 시간대 어림값)을 PACE_K분만큼 섞어 몇 정류장 잰 것으로 크게 흔들리지 않게 한다. 잰 것이 없으면 undefined
export const paceFrom = ({ el, tr }: { el: number; tr: number }, prior = 1) => (tr > 0 ? Math.min(PACE_HI, Math.max(PACE_LO, (el + PACE_K * prior) / (tr + PACE_K))) : undefined);

// 기점을 아직 안 떠난 버스(시간표 pending)를 실시간으로 확인한다. 기점으로 들어오는 같은 번호 버스(302-1이 제주대에 닿아 302-4로 다시 출발하듯
// 방향만 바뀌는 차)가 기점에 닿는 시각(feeder, 지금부터 분, 가까운 순)을 시간표 출발과 순서대로 짝짓는다.
// 출발 = max(시간표 출발, 들어오는 차 도착 + 회차 TURN_MIN). 들어오는 차가 시간표 출발보다 FEEDER_LATE_MAX_MIN 넘게 늦으면 그 출발은 다른 차(차고지)가 맡는다고 보고 넘긴다.
// parked = 이미 기점에 서 있는 버스 수 (가장 이른 출발부터 맡음). 짝지은 출발은 live(실시간 확인), 나머지는 rest(시간표 출발, 실시간 미확인).
// pend = 시간표상 이 정류장에 오는 분(지금부터, 가까운 순), lead = 기점 → 이 정류장 시간표 소요, pace = 실시간 속도 배율 (lib/timetable.ts livePace)
// 단순화: 들어오는 차 한 대가 같은 기점에서 출발하는 가지 노선 여럿에 다 짝지어질 수 있다 (구간에서 가장 이른 값을 쓰므로 조금 이르게 나올 수 있음)
export function viaFeeder(pend: number[], lead: number, pace: number, parked: number, feeder: number[]): { live: number[]; rest: number[] } {
  const live: number[] = [], rest: number[] = [];
  let j = 0;
  pend.forEach((m, k) => {
    const dep = m - lead;
    if (k < parked) return live.push(Math.max(dep, 0) + lead * pace); // 서 있는 차는 출발 시각이 지났으면 지금 떠남
    const f = feeder[j];
    if (f !== undefined && f <= dep + FEEDER_LATE_MAX_MIN) (j++, live.push(Math.max(dep, f + TURN_MIN) + lead * pace));
    else rest.push(dep + lead * pace);
  });
  return { live, rest };
}

// 배차 간격 추정: 노선 한 방향을 다 도는 시간 ÷ 지금 그 노선에 있는 버스 수. 버스가 없으면 undefined.
// 단순화: 시간표가 없어 운행 중인 버스 수로 간격을 추정함, 시간표를 구하면 교체
export function headwayMin(loc: { bus: boolean }[]): number | undefined {
  const buses = loc.filter((s) => s.bus).length;
  return buses ? (loc.length * MIN_PER_STOP) / buses : undefined;
}

export type PlanResults = Record<string, number[] | { error: string }>;
export type Headways = Record<string, number>;
// 시간표: "노선:정류장" → 지금부터 몇 분 뒤 오는지 / 오늘 운행이 끝났으면 첫차 시각(자정부터 분)
export type Schedules = { rtMin?: Record<string, number[]>; scheduled?: Record<string, number[]>; pending?: Record<string, number[]>; firstBus?: Record<string, number> };

// 서버에 보낼 "노선:정류장" 쌍. first = 첫 버스(실시간 대상), 아니면 환승 버스(시간표만 씀).
// ODsay 구간 → "노선:탈 정류장:내릴 정류장". 서버가 우리 노선 데이터에서 그 노선이 두 정류장에 차례로 서는지 확인한다.
export const stopKeys = (routes: Route[]) => [...new Set(routes.flatMap((r) => r.rides.flatMap((x) => x.endStationId ? x.routeIds.filter(Boolean).map((id) => `${id}:${x.stationId}:${x.endStationId}`) : [])))];
// 확인 결과로 거른다: 구간의 노선이 하나도 그 정류장들에 안 서면 그 경로를 뺀다 (ODsay 자료에는 급행이 그냥 지나가는 정류장에서 타고 내리는 경로가 있음)
export const onOurRoutes = (r: Route, ok: Record<string, boolean>) => r.rides.every((x) => {
  const ks = x.endStationId ? x.routeIds.filter(Boolean).map((id) => `${id}:${x.stationId}:${x.endStationId}`) : [];
  return !ks.length || ks.some((k) => ok[k] !== false);
});
// ODsay 경로의 첫·마지막 걷기를 서버가 길 따라 잰 값으로 (더 길 때만 바꿈)
export function withOurWalks(r: Route, from: Record<string, number> = {}, to: Record<string, number> = {}): Route {
  const first = r.rides[0], last = r.rides.at(-1);
  const w0 = from[first?.stationId ?? ''], w1 = to[last?.endStationId ?? ''];
  const legs = r.candidate.legs.map((l, i) => (i === 0 && w0 > l.walkBeforeMin ? { ...l, walkBeforeMin: w0 } : l));
  const walkAfterMin = w1 > r.candidate.walkAfterMin ? w1 : r.candidate.walkAfterMin;
  const added = legs[0].walkBeforeMin - r.candidate.legs[0].walkBeforeMin + walkAfterMin - r.candidate.walkAfterMin;
  return added ? { ...r, candidate: { legs, walkAfterMin }, odsayMin: r.odsayMin + added } : r;
}
export function rideKeys(routes: Route[], first: boolean): string[] {
  const keyOf = (ride: Route['rides'][number]) => ride.routeIds.filter(Boolean).map((id) => `${id}:${ride.stationId}`);
  return [...new Set(routes.flatMap((r) => (first ? [r.rides[0]] : r.rides.slice(1)).flatMap(keyOf)))];
}

// 남은 정류장 수 → 첫 구간의 "몇 분 뒤 버스", 모든 구간의 배차 간격. 같은 구간을 달리는 노선(lane)이 여럿이면 합친다.
export function applyRealtime(route: Route, results: PlanResults, headways: Headways = {}, sched: Schedules = {}): Route {
  let noBusNow = false;
  const keys = (ride: Route['rides'][number]) => ride.routeIds.map((id) => `${id}:${ride.stationId}`);
  const legs = route.candidate.legs.map((leg, i) => {
    const ride = route.rides[i];
    // 여러 노선이 같은 구간을 다니면 합친 간격 = 1 / Σ(1/간격), 시간표는 합쳐서 가까운 순
    const freq = ride.routeIds.reduce((s, id) => s + (headways[id] ? 1 / headways[id] : 0), 0);
    const times = keys(ride).flatMap((k) => sched.scheduled?.[k] ?? []).sort((a, b) => a - b);
    const src: [number, string][] = ride.routeIds.flatMap((id) => [...(sched.scheduled?.[`${id}:${ride.stationId}`] ?? []), ...(sched.pending?.[`${id}:${ride.stationId}`] ?? [])].map((m): [number, string] => [m, id]));
    const next = { ...leg, ...(freq ? { intervalMin: 1 / freq } : {}), ...(times.length ? { timetableMin: times } : {}) };
    // 모든 가지 노선에 시간표가 있으면(오늘 남은 버스가 있거나, 없어서 첫차 시각이 온 경우) 탈 버스가 없을 때 "오늘 더 없음"으로 본다 (arrivalMin)
    const ttOf = (id: string) => `${id}:${ride.stationId}`;
    if (ride.routeIds.length && ride.routeIds.every((id) => sched.scheduled?.[ttOf(id)] || sched.firstBus?.[ttOf(id)] !== undefined)) {
      Object.assign(next, { ttKnown: true });
      const firsts = ride.routeIds.flatMap((id) => sched.firstBus?.[ttOf(id)] ?? []);
      if (firsts.length) Object.assign(next, { firstMin: Math.min(...firsts) });
    }
    // 단순화: 이 구간의 정류장당 평균 소요(탑승 시간 ÷ 정류장 수)를 버스가 오는 길에도 씀, 신호·정차 편차는 무시
    const perStop = ride.stops > 0 && leg.rideMin > 0 ? leg.rideMin / ride.stops : MIN_PER_STOP;
    const found = ride.routeIds.map((id) => results[`${id}:${ride.stationId}`]).filter(Array.isArray);
    // 서버가 시간표로 잰 분(rtMin)이 있으면 그것을, 없으면 정류장 수 × 평균 (시간표 없는 노선)
    const minsOf = (id: string): number[] => { const k = `${id}:${ride.stationId}`, v = results[k]; return Array.isArray(v) ? sched.rtMin?.[k] ?? v.map((n) => n * perStop) : []; };
    const mins = ride.routeIds.flatMap(minsOf).sort((a, b) => a - b);
    // 실시간에 안 보이는 버스(아직 기점 출발 전). 같은 노선에서 출발 전 버스는 이미 달리는 그 노선 버스보다 먼저 올 수 없어서 그보다 이른 것은
    // 서버(/api/plan)가 빼고 보낸다 (2026-12-02). 여기서 다시 거르면 안 된다: rtMin에는 들어오는 버스로 확인한 출발 전 버스도 있어서,
    // 그보다 이른 실시간 미확인 출발까지 지워졌다 (2026-12-15 검수)
    const pendOf = (id: string) => sched.pending?.[`${id}:${ride.stationId}`] ?? [];
    const pend = ride.routeIds.flatMap(pendOf).sort((a, b) => a - b); // 환승 구간도
    if (pend.length) Object.assign(next, { pendingMin: pend });
    // 같은 구간의 다른 가지 노선 중 실시간을 못 받은 노선(조회 칸 밖·실패)은 그 노선만 시간표로 (실시간을 받은 노선의 시간표는 안 씀)
    const untracked = found.length ? ride.routeIds.filter((id) => !Array.isArray(results[`${id}:${ride.stationId}`])).flatMap((id) => sched.scheduled?.[`${id}:${ride.stationId}`] ?? []).sort((a, b) => a - b) : [];
    if (untracked.length) Object.assign(next, { untrackedMin: untracked });
    for (const id of ride.routeIds) for (const m of minsOf(id)) src.push([m, id]);
    if (src.length) Object.assign(next, { src });
    if (!mins.length && found.length && i === 0) noBusNow = true;
    // 실시간 조회가 됐으면 오는 버스가 없어도 빈 배열로 넘긴다: "실시간 없음"과 "실시간상 오는 버스 없음"은 다르다 (lib/eta.ts)
    return found.length ? { ...next, nextBusesMin: mins } : next;
  });
  const firsts = keys(route.rides[0]).map((k) => sched.firstBus?.[k]).filter((v) => v !== undefined);
  const firstBus = !legs[0].nextBusesMin?.length && !legs[0].timetableMin && firsts.length ? Math.min(...firsts) : undefined;
  return { ...route, candidate: { ...route.candidate, legs }, ...(noBusNow ? { noBusNow } : {}), ...(firstBus !== undefined ? { firstBus } : {}) };
}

// 같은 버스·같은 정류장 조합인지 (ODsay 경로 ↔ 우리 후보)
export const sameRide = (r: Route, t: Trip) => r.rides.length === t.legs.length && t.legs.every((l, n) => r.rides[n].stationId === l.fromId && l.routeIds.some((id) => r.rides[n].routeIds.includes(id)));
// 서버가 우리 데이터로 찾은 후보 → 화면 후보. existing에 같은 조합이 이미 있으면 뺀다.
export function tripsToRoutes(trips: Trip[], existing: Route[]): Route[] {
  return trips.filter((t) => !existing.some((r) => sameRide(r, t))).map((t) => {
    const legs = t.legs.map((l) => ({ walkBeforeMin: Math.round(l.walkBeforeMin), rideMin: l.rideMin }));
    const walkAfterMin = Math.round(t.walkAfterMin);
    return {
      candidate: { legs, walkAfterMin },
      rides: t.legs.map((l, n) => ({ busNos: l.nos, routeIds: l.routeIds, stationId: l.fromId, endStationId: l.toId, from: l.fromName, to: l.toName, stops: l.stops, ...(l.stopsBy ? { stopsBy: l.stopsBy } : {}), ...(l.toward ? { toward: l.toward } : {}), fromPt: l.fromPt, toPt: l.toPt, path: l.path, walkPath: l.walkPath, ...(n === t.legs.length - 1 ? { walkAfterPath: t.walkAfterPath } : {}) })),
      fare: routeFare(t.legs.map((l) => { const f = l.nos.flatMap((n) => legFare(n, l.distM) ?? []); return f.length ? Math.max(...f) : null; }), 0),
      odsayMin: legs.reduce((s, l) => s + l.walkBeforeMin + l.rideMin, 0) + walkAfterMin,
    };
  });
}

// 조회에 실패했을 때 ttlMs 안에 받아 둔 위치가 있으면 그것을 쓴다. ageSec = 몇 초 전 위치인지 (실패 그대로면 없음)
export function fallbackLoc(loc: BusLocation, prev: { t: number; loc: BusLocation } | undefined, now: number, ttlMs: number): { loc: BusLocation; ageSec?: number } {
  return !loc.ok && prev?.loc.ok && now - prev.t < ttlMs ? { loc: prev.loc, ageSec: Math.round((now - prev.t) / 1000) } : { loc };
}

// 실시간 배치 하나의 요청 제한 시간. 남은 시간(leftMs)이 minMs보다 짧으면 null = 새 배치를 보내지 않는다.
// 짧은 제한 시간으로 보내면 제주 서버의 3초대 응답이 TimeoutError로 실패했다 (3003-1, 2026-11-11).
export function batchTimeout(leftMs: number, minMs = 4000, maxMs = 6000): number | null {
  return leftMs < minMs ? null : Math.min(maxMs, leftMs);
}

// 같은 키 요청을 합친다: 진행 중이거나 ttlMs 안에 시작한 요청의 결과를 나눠 쓴다. 성공(good)이 아닌 결과·예외는 남기지 않아 다음 호출이 다시 시도한다.
// 단순화: 함수 인스턴스 메모리라 인스턴스끼리는 공유하지 않는다. 키는 검증된 노선 ID뿐이라 크기가 노선 수(~1,000)를 넘지 않는다.
export function coalesced<T>(cache: Map<string, { t: number; p: Promise<T> }>, key: string, now: number, ttlMs: number, run: () => Promise<T>, good: (v: T) => boolean): Promise<T> {
  const hit = cache.get(key);
  if (hit && now - hit.t < ttlMs) return hit.p;
  const p = run();
  cache.set(key, { t: now, p });
  p.then((v) => { if (!good(v) && cache.get(key)?.p === p) cache.delete(key); }, () => { if (cache.get(key)?.p === p) cache.delete(key); });
  return p;
}
