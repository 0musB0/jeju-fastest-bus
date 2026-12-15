import { headwayMin, parseBusLocation, minsAway, stopsAway, fallbackLoc, batchTimeout, coalesced, moved, paceFrom, viaFeeder, type Snap } from '../../../lib/realtime.ts';
import { guardRequest } from '../../../lib/guard.ts';
import { getPlanData, getWalker } from '../../../lib/data.ts';
import { distM, findTrips, inJeju, legPath, type Trip } from '../../../lib/direct.ts';
import { candidates, matchBuses } from '../../../lib/onbus.ts';
import { arrivals, firstAt, kstDay, kstMinutes, offsetAt, rideFactor } from '../../../lib/timetable.ts';
import { ACTIVE_MS, FEEDER_LATE_MAX_MIN, FEEDER_M, FEEDER_STOPS, LOC_TTL_MS, PACE_GAP_MS, PACE_WINDOW_MS, MIN_PER_STOP, ONBUS_MAX_ROUTES, PLAN_RATE_PER_MIN, WALK_DETOUR, WALK_M_PER_MIN, WALK_TREE_M } from '../../../lib/config.ts';

// 실시간: 노선별 버스 위치 → 우리 정류장까지 남은 정류장 수. 우리 데이터로 경로 후보(직행·환승 1번)도 여기서 찾는다.
// 그 노선의 정류장 목록에 있는 정류장만 받고, 고정된 BusLocation 주소만 부르므로 아무 데나 부르는 프록시가 되지 않는다.
const ID = /^\d{9}$/;
// 실시간 조회 노선 수. 10개일 때 첫 구간 가지 노선만으로 다 차서 환승 구간은 늘 시간표였다 (공항→중문 39개 후보, 2026-11-03)
const MAX_ROUTES = 16;
const RT_END_MS = 8500; // 마지막 요청까지 합친 상한 (Vercel Hobby 10초 제한 안). 남은 시간이 4초보다 짧으면 새 배치를 보내지 않는다 (lib/realtime.ts batchTimeout)
const STALE_MS = 60000; // 조회가 실패하면 이 안에 받아 둔 위치를 쓴다 (화면에 'N초 전 위치')
const TOP_TRIPS = 6; // 실시간을 먼저 채울 상위 후보 수 (화면에는 3개, 갱신 때 순위가 바뀌는 것 대비)
const MAX_PAIRS = 60; // 시간표는 로컬 데이터라 더 많이 본다
const CONCURRENCY = 2;

const point = (v: string | null) => {
  const [lat, lng] = (v ?? '').split(',').map(Number);
  // 제주 범위 밖이면 직행 후보를 찾지 않는다
  return inJeju({ lat, lng }) ? { lat, lng } : null;
};

// 노선별 최근 버스 위치 기록 (함수 인스턴스 메모리, 노선 속도 재기, lib/realtime.ts moved). 같은 노선은 LOC_TTL_MS(15초)에 한 번만 쌓인다.
// 단순화: 인스턴스끼리 공유하지 않아 처음 검색은 기록이 없을 수 있다 (그때는 시간대 어림값). 20초 갱신이 이어지면 1~2분 안에 쌓인다
const hist = new Map<string, Snap[]>();
const noIds = new Map<string, string[]>(); // 번호("302") → 가지 노선 ID들 (속도 기록을 가지 노선끼리 나눠 씀)
// 노선 → 기점으로 들어오는 같은 번호 노선들 (종점이 우리 기점에서 FEEDER_M 안, 기점·종점이 가까운 순환 노선은 자기 자신도). 데이터는 배포마다 같으므로 한 번만 계산
const feederCache = new Map<string, string[]>();

// 직전에 성공한 위치 (함수 인스턴스 메모리). 실패했을 때만 STALE_MS 안의 값을 대신 쓴다. 성공하면 늘 새 값이라 옛 위치가 먼저 나오지 않는다.
const lastOk = new Map<string, { t: number; loc: Awaited<ReturnType<typeof fetchLocation>> }>();
// 같은 노선의 요청은 LOC_TTL_MS(15초) 동안 합친다: 사용자·탭이 여럿이어도 노선당 15초에 한 번만 busopen을 부른다 (캐시를 없앤 뒤 20초 갱신마다 노선당 최대 16번 부르던 것을 줄임, MUS2-152)
const inflight = new Map<string, { t: number; p: Promise<Awaited<ReturnType<typeof fetchLocation>>> }>();
const busLocation = (r: string, timeoutMs: number, deadline: number) => coalesced(inflight, r, Date.now(), LOC_TTL_MS, async () => {
  let loc = await fetchLocation(r, timeoutMs);
  // 실패하면 짧게 쉬고 1회 재시도 (남은 시간이 충분할 때만, 이 노선만)
  if (!loc.ok && deadline - Date.now() > 2500) { await new Promise((ok) => setTimeout(ok, 300)); loc = await fetchLocation(r, Math.min(timeoutMs, deadline - Date.now() - 100)); }
  if (loc.ok) {
    const t = Date.now(), first = Math.min(...loc.stops.map((x) => x.ord));
    lastOk.set(r, { t, loc });
    // 속도를 재려고 버스 위치를 남긴다 (기점에 서 있는 차는 출발 대기라 뺌)
    const h = (hist.get(r) ?? []).filter((x) => t - x.t < PACE_WINDOW_MS + PACE_GAP_MS).slice(-80);
    h.push({ t, ords: loc.stops.filter((x) => x.bus && x.ord > first).map((x) => x.ord) });
    hist.set(r, h);
  }
  return loc;
}, (loc) => loc.ok);
async function fetchLocation(r: string, timeoutMs: number) {
  try {
    const res = await fetch(`http://busopen.jeju.go.kr/OpenAPI/service/bis/BusLocation?route=${r}`, {
      signal: AbortSignal.timeout(timeoutMs),
      // 캐시하지 않는다. revalidate는 오래된 값을 한 번 먼저 주고 뒤에서 갱신해서, 한동안 아무도 안 썼다가 열면 첫 화면이 옛 버스 위치였다
      // (카카오맵 30분인데 앱은 8분, 2026-11-11). 갱신 주기가 20초라 호출 수가 늘지 않는다.
      cache: 'no-store',
    });
    return parseBusLocation(await res.text());
  } catch (e) {
    // 이유를 남긴다: TimeoutError(제한 시간 넘김)인지 연결 실패인지 (서귀포 520번이 계속 실패, 2026-11-02)
    return { ok: false as const, reason: `실시간 API 응답 없음 (${(e as Error)?.name ?? '?'}${(e as Error & { cause?: { code?: string } })?.cause?.code ? ` ${(e as Error & { cause: { code: string } }).cause.code}` : ''})` };
  }
}

export async function GET(req: Request) {
  const blocked = guardRequest(req, 'plan', PLAN_RATE_PER_MIN);
  if (blocked) return blocked;
  const { stationName, stationById, routes, routeById, index, tableOf, rideMin } = getPlanData();
  const feeders = (id: string): string[] => {
    const hit = feederCache.get(id);
    if (hit) return hit;
    const r = routeById.get(id), o = r && stationById.get(r.stops[0]), base = r?.no.split('-')[0];
    const f = r && o ? routes.filter((x) => x.no.split('-')[0] === base && (() => { const e = stationById.get(x.stops.at(-1)!); return !!e && distM(e, o) <= FEEDER_M; })()).map((x) => x.id) : [];
    feederCache.set(id, f);
    return f;
  };
  // 탈 정류장이 기점 가까이(FEEDER_STOPS 안)면 기점으로 들어오는 노선도 조회한다 (출발 전 버스를 실시간으로 확인, lib/realtime.ts viaFeeder)
  const nearStart = (r: string, s: string) => { const i = routeById.get(r)?.stops.indexOf(s) ?? -1; return i >= 0 && i <= FEEDER_STOPS; };
  const feederIds = (ps: string[][]) => ps.flatMap(([r, s]) => (nearStart(r, s) ? feeders(r) : []));
  const p = new URL(req.url).searchParams;
  // q = ODsay 경로의 첫 버스, later = 환승 버스 (둘 다 칸이 남으면 실시간 조회)
  const parse = (v: string | null) => (v ?? '').split(',').map((x) => x.split(':'))
    .filter(([r, s]) => ID.test(r ?? '') && !!routeById.get(r)?.stops.includes(s)).slice(0, MAX_PAIRS);
  // pin = 화면에서 따라가는 경로의 구간들: 실시간 칸에 가장 먼저 넣는다 (타고 가는 중에도 환승 버스를 실시간으로)
  const pairs = parse(p.get('q')), laterPairs = parse(p.get('later')), pinPairs = parse(p.get('pin'));
  // 탄 버스 찾기: me=위도,경도 (+ acc 정확도 m, spd 속도 m/초, hdg 방향 °). 내 위치가 노선 선 위이고 움직이는 중일 때만, 후보 노선의 버스 위치를 받아 겹치는 버스를 돌려준다.
  const me = point(p.get('me'));
  if (p.has('me')) {
    if (!me) return Response.json({ onBus: [] });
    const num = (k: string) => (p.get(k) !== null && p.get(k) !== '' && Number.isFinite(Number(p.get(k))) ? Number(p.get(k)) : undefined);
    // 큰길은 노선이 수십 개라, 시간표상 지금(30분 전~10분 뒤) 그 구간을 지나는 노선만 남기고 가까운 순 ONBUS_MAX_ROUTES개만 조회한다. 시간표가 없는 노선은 그대로 둔다.
    const d0 = new Date(), n0 = kstMinutes(d0), day0 = kstDay(d0);
    const cands = candidates({ ...me, acc: num('acc'), speed: num('spd'), hdg: num('hdg') }, index)
      .flatMap((c) => { const e = tableOf(routeById.get(c.routeId)), a = e ? arrivals(e, c.seg, n0 - 30, 40, day0) : []; return e && !a.length ? [] : [{ c, score: a.length ? Math.min(...a.map((m) => Math.abs(m - 30))) : 15 }]; })
      .sort((x, y) => x.score - y.score).slice(0, ONBUS_MAX_ROUTES).map((x) => x.c); // 시간표상 지금 가장 가까운 노선부터 (노선 선까지 거리만으로 자르면 큰길에서 내 버스가 잘린다)
    const locs = new Map<string, Awaited<ReturnType<typeof busLocation>>>();
    const t0 = Date.now();
    for (let i = 0; i < cands.length; i += CONCURRENCY) {
      const timeout = batchTimeout(RT_END_MS - (Date.now() - t0));
      if (timeout === null) break;
      await Promise.all(cands.slice(i, i + CONCURRENCY).map(async ({ routeId }) => { locs.set(routeId, fallbackLoc(await busLocation(routeId, timeout, t0 + RT_END_MS), lastOk.get(routeId), Date.now(), STALE_MS).loc); }));
    }
    return Response.json({ onBus: matchBuses(cands, locs, index, (id) => routeById.get(id)) });
  }
  const from = point(p.get('from')), to = point(p.get('to'));
  const walker = from || to ? getWalker() : undefined; // 걷는 길 7.7MB: 출발·도착 좌표가 있는 요청에서만 읽는다 (지도 선만 받는 요청은 안 읽음)
  // 평일 퇴근길엔 시간표 소요보다 오래 걸린다 (실측 배율, lib/config.ts RUSH_RIDE). 실시간 대기의 정류장당 소요도 여기서 나와 같이 늘어난다
  const rf = rideFactor(new Date());
  const trips = from && to ? findTrips(from, to, index, rf === 1 ? rideMin : (r, i, j) => Math.round(rideMin(r, i, j) * rf), 20, walker) : [];
  const tripFirst = trips.flatMap((t) => t.legs[0].routeIds.map((r) => [r, t.legs[0].fromId]));
  const tripLater = trips.flatMap((t) => t.legs.slice(1).flatMap((l) => l.routeIds.map((r) => [r, l.fromId])));

  // 실시간 칸(MAX_ROUTES): 따라가는 경로, 상위 후보의 모든 구간, ODsay 첫 버스·환승 버스, 나머지 후보 순.
  // 한 정류장에 같은 번호의 가지 노선이 여럿 서면(201-12·201-14·201-20, 212-2·212-4) 버스 위치는 가지 노선마다 따로 온다.
  // 그래서 구간마다 60분 안에 올 가지 노선을 3개까지 넣는다. 같은 구간은 한 번만.
  // 한 구간의 노선은 시간표상 곧 오는 것부터 조회한다. 예전에는 목록 첫 노선만 봐서 밤에만 다니는 201-18을 아침에 조회하고,
  // 2정류장 앞에 와 있던 201-12 버스를 놓쳤다 (온평초, 2026-11-02). 시간표가 없는 노선은 중간 순서.
  // at = 그 정류장에 닿기까지 최소 분(앞 구간 걷기+탑승). 환승 구간은 "지금" 곧 오는 가지가 아니라 내가 닿을 때 곧 오는 가지를 조회한다
  const date = new Date(), now = kstMinutes(date), today = kstDay(date);
  const soon = (r: string, s: string, at = 0) => {
    const route = routeById.get(r), e = tableOf(route), ord = route?.stops.indexOf(s) ?? -1;
    return e && ord >= 0 ? (arrivals(e, ord, now + at, 180, today)[0] ?? 9999) : 500;
  };
  // 최근(ACTIVE_MS 안)에 버스가 잡힌 가지 노선을 먼저: 가지 노선 절반이 시간표를 통째로 나눠 써서 시간표로는 순서가 같고,
  // 그중 실제로 버스가 다니는 가지는 일부다 (281-1·2만 다니고 281-3·4는 빈 노선, 2026-12-15). 0 = 버스 있었음, 1 = 모름, 2 = 비어 있었음
  const active = (r: string) => { const h = lastOk.get(r); return !h || date.getTime() - h.t > ACTIVE_MS || !h.loc.ok ? 1 : h.loc.stops.some((x) => x.bus) ? 0 : 2; };
  const legIds = (ids: string[], s: string, at = 0) => [...ids].sort((a, b) => active(a) - active(b) || soon(a, s, at) - soon(b, s, at))
    .filter((r, i) => i === 0 || soon(r, s, at) <= 60).slice(0, 3);
  // ODsay 경로도 같은 정류장의 가지 노선들이 따로 들어오므로 정류장·번호로 묶어 같은 규칙을 쓴다
  const grouped = (ps: string[][]) => [...Map.groupBy(ps, ([r, st]) => `${st}:${routeById.get(r)?.no.split('-')[0]}`).values()]
    .flatMap((g) => legIds(g.map(([r]) => r), g[0][1]));
  // 후보의 구간마다 가장 곧 올 가지 노선을 먼저 모두 넣고, 둘째·셋째 가지는 그다음.
  // 예전에는 상위 6개 후보의 첫 구간 가지(최대 3개씩)를 다 넣은 뒤에 환승 구간을 넣어서, 칸이 차면 환승 구간이 시간표로 남았다 (2026-12-02)
  const tripIds = (ts: Trip[]) => {
    const per = ts.flatMap((t) => { let at = 0; return t.legs.map((l) => { at += l.walkBeforeMin; const ids = legIds(l.routeIds, l.fromId, at); at += l.rideMin; return ids; }); });
    return [0, 1, 2].flatMap((k) => per.flatMap((ids) => ids[k] ?? []));
  };
  const routeIds: string[] = [];
  const top = trips.slice(0, TOP_TRIPS), rest = trips.slice(TOP_TRIPS);
  // ODsay 쌍은 우리 후보 뒤: 첫 검색의 ODsay 쌍(최대 30개, 서지 않는 정류장 거르기 전)이 칸을 먼저 채워 첫 검색만 실시간이 비었다 (2026-12-02)
  // 기점 출발 전 버스를 확인할 들어오는 노선은 그 구간의 노선 다음 (302: 제주대에서 302-4를 타면 제주대로 들어오는 302-1·302-7, 2026-12-15)
  const topPairs = top.flatMap((t) => t.legs.flatMap((l) => l.routeIds.slice(0, 3).map((r) => [r, l.fromId])));
  for (const r of [...grouped(pinPairs), ...feederIds(pinPairs), ...tripIds(top), ...feederIds(topPairs), ...grouped(pairs), ...feederIds(pairs), ...grouped(laterPairs), ...tripIds(rest)]) {
    if (routeIds.length < MAX_ROUTES && !routeIds.includes(r)) routeIds.push(r);
  }
  // 제주 서버는 동시에 여러 개를 보내면 전부 3초를 넘긴다(실측). 2개씩 나눠 보낸다.
  const locs = new Map<string, Awaited<ReturnType<typeof busLocation>>>();
  const stale: Record<string, number> = {}; // 노선 → 몇 초 전 위치인지 (조회 실패를 직전 값으로 대신한 것)
  const t0 = Date.now();
  for (let i = 0; i < routeIds.length; i += CONCURRENCY) {
    // 요청 하나는 6초까지 기다리되 전체가 RT_END_MS를 넘지 않게 남은 시간만큼만 (Vercel에서 3초는 늘 부족했다, 2026-11-11)
    const timeout = batchTimeout(RT_END_MS - (Date.now() - t0));
    if (timeout === null) break;
    await Promise.all(routeIds.slice(i, i + CONCURRENCY).map(async (r) => {
      const got = fallbackLoc(await busLocation(r, timeout, t0 + RT_END_MS), lastOk.get(r), Date.now(), STALE_MS);
      if (got.ageSec !== undefined) stale[r] = got.ageSec;
      locs.set(r, got.loc);
    }));
  }

  // 노선별 지금 속도 배율: 시간표는 기점 출발 시각으로만 쓰고 정류장 사이 소요는 최근 버스들이 실제로 걸린 시간으로 잰 배율을 곱한다 (Mus 요청 2026-12-15).
  // 그 노선 기록이 없으면 같은 번호 다른 가지 노선의 기록을 합쳐서, 그것도 없으면 시간대 어림값(RUSH_RIDE)
  const ev = new Map<string, { el: number; tr: number }>();
  const evOf = (r: string) => {
    let v = ev.get(r);
    if (!v) {
      const h = hist.get(r), e = tableOf(routeById.get(r));
      ev.set(r, (v = h && e ? moved(h, (o) => offsetAt(e.p, o - 1), date.getTime()) : { el: 0, tr: 0 }));
    }
    return v;
  };
  if (!noIds.size) for (const x of routes) noIds.set(x.no.split('-')[0], [...(noIds.get(x.no.split('-')[0]) ?? []), x.id]);
  const pace: Record<string, number> = {}; // 응답에도 담는다 (정확도 측정용)
  const paceOf = (r: string) => {
    if (pace[r] !== undefined) return pace[r];
    const sib = (noIds.get(routeById.get(r)?.no.split('-')[0] ?? '') ?? []).filter((id) => hist.has(id)).map(evOf);
    const v = paceFrom(evOf(r).tr ? evOf(r) : sib.reduce((a, x) => ({ el: a.el + x.el, tr: a.tr + x.tr }), { el: 0, tr: 0 }), rf);
    return (pace[r] = v === undefined ? rf : Math.round(v * 100) / 100);
  };
  // 탑승 시간도 같은 배율로 다시 잰다 (findTrips는 후보를 고르려고 시간대 어림값 rf로 먼저 계산함). 정류장 순번을 다시 찾지 않고 배율만 바꾼다:
  // 같은 정류장이 노선에 두 번 나오는 노선이 368개라 indexOf로 다시 찾으면 다른 구간을 잴 수 있다
  for (const t of trips) for (const l of t.legs) {
    const measured = l.routeIds.find((id) => evOf(id).tr);
    l.rideMin = Math.round((l.rideMin / rf) * paceOf(measured ?? l.routeIds[0]));
  }

  const allPairs = [...pinPairs, ...pairs, ...tripFirst, ...laterPairs, ...tripLater].filter(([r]) => locs.has(r));
  const results: Record<string, number[] | { error: string }> = {};
  const rtMin: Record<string, number[]> = {}; // 같은 버스들이 정류장까지 걸리는 분 (시간표의 정류장별 소요로 잼, 시간표 있는 노선만)
  for (const [r, s] of allPairs) {
    const loc = locs.get(r)!;
    // 기점(첫 정류장)에 서 있는 버스는 출발 시각을 기다리는 중일 수 있다. 시간표가 있는 노선은 그 버스를 빼고,
    // 아직 출발하지 않은 버스는 시간표(pending)로 계산한다.
    const parked = !!tableOf(routeById.get(r));
    const away = loc.ok ? stopsAway(parked ? loc.stops.map((x, k) => (k === 0 ? { ...x, bus: false } : x)) : loc.stops, s) : null;
    results[`${r}:${s}`] = !loc.ok ? { error: loc.reason } : away ?? { error: '이 노선에 없는 정류장' };
    const e = tableOf(routeById.get(r));
    if (loc.ok && away && e) {
      // busopen stationOrd는 1-based, timetable.json(e.p)은 0-based 인덱스
      const m = minsAway(parked ? loc.stops.map((x, k) => (k === 0 ? { ...x, bus: false } : x)) : loc.stops, s, (o) => offsetAt(e.p, o - 1) * paceOf(r));
      if (m) rtMin[`${r}:${s}`] = m.map((x) => Math.round(x * 10) / 10);
    }
  }
  // 따라가는 경로(pin) 구간만: 남은 정류장 수 → 그 버스가 지금 있는 정류장 (화면에 탄 버스 위치)
  const pos: Record<string, Record<number, { name: string; lat: number; lng: number }>> = {};
  for (const [r, s] of pinPairs) {
    const loc = locs.get(r), mine = loc?.ok ? loc.stops.find((x) => x.stationId === s)?.ord : undefined;
    if (!loc?.ok || mine === undefined) continue;
    for (const b of loc.stops) {
      const st = b.bus && b.ord <= mine ? stationById.get(b.stationId) : undefined;
      if (st) (pos[`${r}:${s}`] ??= {})[mine - b.ord] = { name: st.name, lat: st.lat, lng: st.lng };
    }
  }
  const headways: Record<string, number> = {};
  for (const [r, loc] of locs) {
    const h = loc.ok ? headwayMin(loc.stops) : undefined;
    if (h) headways[r] = h;
  }
  // 시간표 (KST 기준): 오늘 남은 버스(가까운 12대, 자정 넘긴 막차 포함), 오늘 더 없으면 첫차 시각
  const nextDay = now >= 720 ? kstDay(date, 1) : today; // 막차 뒤 첫차는 오후면 내일 요일로
  const scheduled: Record<string, number[]> = {}, firstBus: Record<string, number> = {};
  const pending: Record<string, number[]> = {}; // 시간표 버스 중 아직 기점을 떠나지 않은 것 (실시간 위치에 안 보이는 버스)
  // 같은 번호의 가지 노선들이 시간표 한 장을 통째로 같이 쓰는 일이 많다 (281-1~4가 모두 같은 72회, 360-1·2·6~12가 같은 121회).
  // 실제 버스는 그중 몇 노선에만 잡히므로, 나머지 노선에도 그 시간표를 그대로 쓰면 오지 않는 "시간표 버스"가 생긴다 (2026-12-15 실측).
  // 그래서 같은 정류장·같은 시간표를 쓰는 가지 노선을 한 묶음으로 본다: 묶음 중 실시간을 받은 노선이 있으면 못 받은 노선의 시간표는 안 쓰고,
  // 출발 전 버스는 묶음 전체의 달리는 버스보다 뒤인 것만 남긴다
  const groupOf = (r: string, s: string) => { const route = routeById.get(r), e = tableOf(route); return e && route ? `${s}|${route.no.split('-')[0]}|${e.t.join(',')}` : ''; };
  const groupRun = new Map<string, number>();
  for (const [r, s] of allPairs) {
    const g = groupOf(r, s);
    if (!g || !Array.isArray(results[`${r}:${s}`])) continue;
    const m = rtMin[`${r}:${s}`] ?? [];
    if (m.length) groupRun.set(g, Math.max(groupRun.get(g) ?? -Infinity, ...m));
  }
  const done = new Set<string>();
  for (const [r, s] of [...pinPairs, ...pairs, ...laterPairs, ...tripFirst, ...tripLater]) {
    const e = tableOf(routeById.get(r)), ord = routeById.get(r)?.stops.indexOf(s) ?? -1;
    if (!e || ord < 0 || done.has(`${r}:${s}`)) continue;
    done.add(`${r}:${s}`);
    // 낮에 3시간 넘게 비는 노선도 많다(시골·관광지). 3시간 안에 없다고 "운행 끝"으로 보지 않는다.
    const key = `${r}:${s}`, pc = paceOf(r), g = groupOf(r, s);
    // 묶음의 다른 노선이 실시간을 받았으면 이 노선 시간표는 같은 운행을 겹쳐 적은 것: 빈 시간표(오늘 운행은 있음)만 남긴다
    // 실시간을 받은 가지에 달리는 버스가 하나도 없으면(빈 가지를 조회했을 수 있음) 못 받은 가지의 시간표를 그대로 둔다: 실제 버스를 놓치지 않게
    if (!Array.isArray(results[key]) && groupRun.has(g)) { scheduled[key] = []; continue; }
    const a = arrivals(e, ord, now, Math.max(180, 1560 - now), today).slice(0, 12);
    const lead = offsetAt(e.p, ord) - offsetAt(e.p, 0); // 기점에서 이 정류장까지 걸리는 분 (시간표)
    // 시간표는 기점 출발 시각으로만: 정류장 도착 = 기점 출발 + 시간표 소요 × 실시간 속도 배율
    if (a.length) scheduled[key] = a.map((m) => Math.round((m + lead * (pc - 1)) * 10) / 10);
    // 아직 기점을 안 떠난 버스. 이미 달리는 같은 노선 버스보다 먼저 올 수는 없으므로 그보다 이른 것은 뺀다(그 차가 벌써 떠난 것)
    const running = rtMin[key] ?? [], lastRun = groupRun.get(g) ?? -Infinity;
    const notYet = a.filter((m) => m > lead && m + lead * (pc - 1) > lastRun);
    const loc = locs.get(r), tracked = !!loc?.ok && Array.isArray(results[key]);
    // 기점에 서 있는 버스와 기점으로 들어오는 버스로 출발 전 버스를 실시간 확인
    const parked = tracked && loc?.ok && loc.stops[0]?.bus && loc.stops[0].ord === Math.min(...loc.stops.map((x) => x.ord)) ? 1 : 0;
    // 기점에 서 있는 차는 출발 시각이 막 지난 운행일 수 있다(늦게 출발): 그 칸부터 맡긴다. 아니면 서 있는 차가 다음 출발로 밀려 붙는다
    const late = parked ? arrivals(e, ord, now - FEEDER_LATE_MAX_MIN, FEEDER_LATE_MAX_MIN + lead, today).map((m) => m - FEEDER_LATE_MAX_MIN).filter((m) => m <= lead && m + lead * (pc - 1) > lastRun).at(-1) : undefined;
    const queue = late !== undefined ? [late, ...notYet] : notYet;
    if (queue.length && tracked) {
      const fin = nearStart(r, s) ? feeders(r).flatMap((f) => {
        const lf = locs.get(f), fr = routeById.get(f), ef = tableOf(fr);
        if (!lf?.ok || !fr) return [];
        const stops = lf.stops.map((x, k) => (k === 0 ? { ...x, bus: false } : x)); // 그 노선 기점에 서 있는 차는 아직 안 들어오는 중
        return ef ? minsAway(stops, fr.stops.at(-1)!, (o) => offsetAt(ef.p, o - 1) * paceOf(f)) ?? [] : (stopsAway(stops, fr.stops.at(-1)!) ?? []).map((n) => n * MIN_PER_STOP);
      }).sort((x, y) => x - y) : [];
      const { live, rest } = viaFeeder(queue, lead, pc, parked, fin);
      if (live.length) rtMin[key] = [...running, ...live.map((m) => Math.round(m * 10) / 10)].sort((x, y) => x - y);
      if (rest.length) pending[key] = rest.map((m) => Math.round(m * 10) / 10);
    } else if (notYet.length) pending[key] = notYet.map((m) => Math.round((m + lead * (pc - 1)) * 10) / 10);
    else {
      const f = firstAt(e, ord, nextDay);
      if (f !== undefined) firstBus[key] = f;
    }
  }
  // ODsay 경로의 지도 선: "노선:탈 정류장:정류장 수" → 노선 모양 조각 (최대 30개)
  const paths: Record<string, { lat: number; lng: number }[]> = {};
  for (const k of (p.get('paths') ?? '').split(',').slice(0, 30)) {
    const [r, s, n] = k.split(':'), route = routeById.get(r), i = route?.stops.indexOf(s) ?? -1, j = i + Number(n);
    if (route && i >= 0 && Number.isInteger(Number(n)) && Number(n) > 0 && j < route.stops.length) paths[k] = legPath(index, route, i, j);
  }
  // lite = 20초 자동 갱신: 지도 선은 처음 받은 것을 화면이 그대로 쓴다
  // 한 구간에 묶인 노선마다 정류장 수가 다르다(급행 111은 8개, 같은 구간 212는 56개). 화면은 실제로 탈 버스의 수를 보여준다
  // 어디 방면: 카카오맵처럼 탈 정류장 다음 정류장 이름 (길 건너 같은 이름 정류장과 헷갈리지 않게)
  for (const t of trips) for (const l of t.legs) {
    const s = routeById.get(l.routeIds[0])?.stops ?? [], i = s.indexOf(l.fromId);
    const next = s.slice(i + 1).find((id) => stationName.get(id));
    if (i >= 0 && next) l.toward = stationName.get(next);
  }
  for (const t of trips) for (const l of t.legs) l.stopsBy = l.routeIds.map((id) => {
    const s = routeById.get(id)?.stops ?? [], i = s.indexOf(l.fromId), j = s.indexOf(l.toId, i + 1);
    return i >= 0 && j > i ? j - i : l.stops;
  });
  const out = p.get('lite') ? trips.map((t) => ({ ...t, legs: t.legs.map((l) => ({ ...l, path: [] })) })) : trips;
  // ODsay 구간 확인: 그 노선이 탈 정류장 다음에 내릴 정류장에 서는지 (우리 데이터만 봄)
  const stopsOk: Record<string, boolean> = {};
  for (const k of (p.get('stops') ?? '').split(',').slice(0, MAX_PAIRS)) {
    const [r, a, b] = k.split(':');
    const route = ID.test(r ?? '') ? routeById.get(r) : undefined;
    if (!route || !a || !b) continue;
    const i = route.stops.indexOf(a);
    stopsOk[k] = i >= 0 && route.stops.indexOf(b, i + 1) > i;
  }
  // ODsay 경로의 첫·마지막 걷기도 우리 걷는 길로 잰다 (ODsay 도보 시간이 실제보다 짧은 곳이 있음: 제주대학교입구 → 캠퍼스 안)
  const walkMins = (pt: { lat: number; lng: number } | null, ids: string | null) => {
    const res: Record<string, number> = {};
    const tree = pt ? walker?.tree(pt, WALK_TREE_M) : null;
    for (const id of tree ? (ids ?? '').split(',').slice(0, 20) : []) {
      const s = ID.test(id) ? index.byId.get(id) : undefined;
      const r = s && tree!.to(s);
      if (r) res[id] = isFinite(r.m) ? Math.round(r.m / WALK_M_PER_MIN) : 999;
    }
    return res;
  };
  const walkFrom = walkMins(from, p.get('wf')), walkTo = walkMins(to, p.get('wt'));
  // 버스 없이 바로 걸어가는 시간 (3km 안만). 버스보다 빠르면 화면이 "걸어가세요"를 먼저 보여준다
  let walkAll: number | undefined, walkAllPath: { lat: number; lng: number }[] | undefined;
  if (from && to && !p.get('lite') && distM(from, to) < WALK_TREE_M) {
    const r = walker?.tree(from, WALK_TREE_M)?.to(to);
    const ok = r && isFinite(r.m);
    walkAll = Math.round((ok ? r.m : distM(from, to) * WALK_DETOUR) / WALK_M_PER_MIN);
    walkAllPath = ok ? r.path : [from, to];
  }
  return Response.json({ results, stale, rtMin, pace, pos, headways, scheduled, pending, firstBus, trips: out, paths, stopsOk, walkFrom, walkTo, walkAll, walkAllPath });
}
