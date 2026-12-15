import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { GET } from './route.ts';
import { PLAN_RATE_PER_MIN } from '../../../lib/config.ts';

const data = <T>(n: string) => JSON.parse(readFileSync(`data/${n}`, 'utf8')) as T;
const stations = new Map(data<{ id: string; lat: number; lng: number }[]>('stations.json').map((s) => [s.id, s]));
const shapes = data<Record<string, unknown>>('shapes.json');
// 데이터가 달마다 바뀌므로 노선을 고정하지 않고 "정류장 10개 이상 + 모양 있음" 노선을 하나 고른다
const route = data<{ id: string; stops: string[] }[]>('routes.json').find((r) => r.stops.length >= 12 && shapes[r.id] && r.stops.every((s) => stations.has(s)))!;

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
let n = 0;
const call = (qs: string, headers: Record<string, string> = {}) => GET(new Request(`https://a.app/api/plan?${qs}`, { headers: { 'x-forwarded-for': `10.1.0.${++n}`, ...headers } }));
let busopenCalls = 0;
const fetched: string[] = [];
const allRoutes = data<{ id: string; stops: string[] }[]>('routes.json');
// 요청한 노선의 정류장을 순서대로 주고, 버스는 한 대도 없는 응답
const mockBusopen = () => {
  busopenCalls = 0;
  globalThis.fetch = (async (url: string) => {
    busopenCalls++;
    fetched.push(new URL(url).searchParams.get('route')!);
    const stops = allRoutes.find((r) => r.id === new URL(url).searchParams.get('route'))?.stops ?? [];
    const items = stops.map((id, i) => `<item><plateNo>null</plateNo><stationId>${id}</stationId><stationOrd>${i + 1}</stationOrd></item>`).join('');
    return new Response(`<response><header><resultCode>00</resultCode></header><body><items>${items}</items></body></response>`);
  }) as typeof fetch;
};
const pt = (id: string) => `${stations.get(id)!.lat},${stations.get(id)!.lng}`;

test('막힌 요청: 다른 사이트 403, 너무 긴 쿼리 414', async () => {
  assert.equal((await call('q=1', { 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await call(`q=${'1'.repeat(7000)}`)).status, 414);
});

test('같은 IP가 분당 상한을 넘으면 429', async () => {
  const ip = { 'x-forwarded-for': '10.9.9.9' };
  let last = 0;
  for (let i = 0; i <= PLAN_RATE_PER_MIN; i++) last = (await GET(new Request('https://a.app/api/plan?x=1', { headers: ip }))).status;
  assert.equal(last, 429);
});

test('이상한 ID·정류장은 무시하고 빈 결과', async () => {
  mockBusopen();
  const r = await call(`q=abc:xyz,123:456,${route.id}:999999999`);
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.deepEqual(j.results, {});
  assert.equal(busopenCalls, 0); // 검증을 통과 못한 쌍으로는 busopen을 부르지 않는다
});

test('paths: 노선 모양 조각을 돌려주고, 범위 밖 정류장 수는 무시', async () => {
  const k = `${route.id}:${route.stops[0]}:5`;
  const j = await (await call(`paths=${k},${route.id}:${route.stops[0]}:99999,${route.id}:${route.stops[0]}:x`)).json();
  assert.ok(j.paths[k].length >= 2);
  assert.deepEqual(Object.keys(j.paths), [k]);
});

test('출발·도착 좌표로 우리 경로를 찾고, 같은 노선 위치는 15초 안에 다시 받지 않는다', async () => {
  mockBusopen();
  const qs = `from=${pt(route.stops[0])}&to=${pt(route.stops[10])}&lite=1`;
  const j = await (await call(qs)).json();
  assert.ok(j.trips.length > 0);
  assert.ok(j.trips.some((t: { legs: { routeIds: string[] }[] }) => t.legs.length === 1));
  assert.ok(Object.values(j.results).every((v) => Array.isArray(v))); // 실시간 조회는 됐고 오는 버스가 없다는 빈 배열
  const first = busopenCalls, once = fetched.slice(-first), before = fetched.length;
  assert.ok(first > 0 && first <= 16);
  await call(qs); // 다른 IP, 같은 노선들
  // 15초 안에 받은 노선은 다시 부르지 않는다. 버스가 없던 가지 대신 아직 안 본 가지를 더 조회할 수는 있다 (lastOk 활동 순서)
  assert.ok(fetched.slice(before).every((r) => !once.includes(r)));
});

test('busopen이 실패하면 이유를 담고, 실패는 합치기 캐시에 남지 않아 다음 요청이 다시 부른다', async () => {
  // 앞 테스트의 성공 결과(15초 합치기)와 겹치지 않게 그 노선과 정류장을 공유하지 않는 노선을 고른다
  const other = allRoutes.find((r) => r.id !== route.id && r.stops.length >= 5 && !r.stops.some((s) => route.stops.includes(s)))!;
  const key = `${other.id}:${other.stops[2]}`;
  globalThis.fetch = (async () => { throw new Error('boom'); }) as typeof fetch;
  const j = await (await call(`q=${key}`)).json();
  assert.ok(typeof j.results[key]?.error === 'string');
  mockBusopen();
  const j2 = await (await call(`q=${key}`)).json();
  assert.ok(Array.isArray(j2.results[key]));
  assert.ok(busopenCalls > 0);
});

test('rtMin: busopen 1-based stationOrd를 timetable 0-based 인덱스로 맞춰 계산한다', async () => {
  const { offsetAt, rideFactor } = await import('../../../lib/timetable.ts');
  const tt = data<Record<string, { p: number[] }>>('timetable.json');
  const rf = rideFactor(new Date());
  const round1 = (x: number) => Math.round(x * rf * 10) / 10;
  let target!: typeof route, busIdx = 1, stopIdx = 5;
  outer: for (const r of [...allRoutes].reverse()) {
    const e = tt[r.id];
    if (!e || r.id === route.id || r.stops.length < 8 || e.p.length < 6 || r.stops.some((s) => route.stops.includes(s))) continue;
    for (let b = 1; b < r.stops.length - 5; b++) {
      const s = b + 4;
      if (round1(offsetAt(e.p, s) - offsetAt(e.p, b)) !== round1(offsetAt(e.p, s + 1) - offsetAt(e.p, b + 1))) {
        target = r; busIdx = b; stopIdx = s; break outer;
      }
    }
  }
  assert.ok(target);
  globalThis.fetch = (async () => {
    const items = target.stops.map((id, i) => `<item><plateNo>${i === busIdx ? '제주79아1234' : 'null'}</plateNo><stationId>${id}</stationId><stationOrd>${i + 1}</stationOrd></item>`).join('');
    return new Response(`<response><header><resultCode>00</resultCode></header><body><items>${items}</items></body></response>`);
  }) as typeof fetch;
  const key = `${target.id}:${target.stops[stopIdx]}`;
  const j = await (await call(`q=${key}`)).json();
  const expected = round1(offsetAt(tt[target.id].p, stopIdx) - offsetAt(tt[target.id].p, busIdx));
  const buggy = round1(offsetAt(tt[target.id].p, stopIdx + 1) - offsetAt(tt[target.id].p, busIdx + 1));
  assert.notEqual(expected, buggy);
  assert.deepEqual(j.rtMin[key], [expected]);
});

test('실시간 칸: ODsay 쌍이 많아도 상위 후보의 환승 구간까지 먼저 조회한다', async () => {
  mockBusopen();
  // 공항 → 중문: 환승 후보가 많은 구간
  const qs = 'from=33.5070,126.4934&to=33.2489,126.4113&lite=1';
  const base = await (await call(qs)).json();
  const tops = (base.trips as { legs: { routeIds: string[]; fromId: string }[] }[]).slice(0, 3);
  assert.ok(tops.some((t) => t.legs.length > 1));
  // 첫 검색처럼 ODsay 첫 버스 쌍 30개(우리 후보와 무관한 노선)를 같이 보낸다
  const used = new Set(tops.flatMap((t) => t.legs.flatMap((l) => l.routeIds)));
  const odsay = allRoutes.filter((r) => !used.has(r.id) && r.stops.length > 3).slice(0, 30).map((r) => `${r.id}:${r.stops[1]}`).join(',');
  const j = await (await call(`${qs}&q=${odsay}`)).json();
  for (const t of tops) for (const l of t.legs) assert.ok(l.routeIds.some((id) => Array.isArray(j.results[`${id}:${l.fromId}`])), `${l.fromId} 구간 실시간 없음`);
});

test('me: 움직이며 노선 위에 있고 그 구간에 버스가 있으면 탄 버스 후보, 걷는 중이면 빈 결과', async () => {
  const tt = data<Record<string, unknown>>('timetable.json');
  // 시간표가 없는 노선(지금 운행 중인지 거르지 않는 노선)의 4번째~5번째 정류장 사이, 버스가 5번째(ord 5)에 있는 응답
  const mine = (r: typeof route) => `${(stations.get(r.stops[4])!.lat + stations.get(r.stops[5])!.lat) / 2},${(stations.get(r.stops[4])!.lng + stations.get(r.stops[5])!.lng) / 2}`;
  globalThis.fetch = (async (url: string) => {
    const stops = allRoutes.find((x) => x.id === new URL(url).searchParams.get('route'))?.stops ?? [];
    const items = stops.map((id, i) => `<item><plateNo>${i === 4 ? '제주79아1234' : 'null'}</plateNo><stationId>${id}</stationId><stationOrd>${i + 1}</stationOrd></item>`).join('');
    return new Response(`<response><header><resultCode>00</resultCode></header><body><items>${items}</items></body></response>`);
  }) as typeof fetch;
  // 큰길은 조회 상한(가까운 순)에 걸려 못 들어올 수 있으니, 한 노선이라도 맞으면 되도록 여러 노선으로 본다
  const pool = allRoutes.filter((x) => x.stops.length >= 12 && !tt[x.id] && x.stops.slice(4, 6).every((s) => stations.has(s))).slice(0, 25);
  let found = 0;
  for (const r of pool) {
    const j = await (await call(`me=${mine(r)}&acc=10&spd=10`)).json();
    const hit = j.onBus.find((x: { routeIds: string[] }) => x.routeIds.includes(r.id));
    if (hit) { found++; assert.equal(hit.next.id, r.stops[5]); }
  }
  assert.ok(found > 0, `후보가 한 번도 안 나옴 (${pool.length}개 노선)`);
  const r0 = pool[0];
  assert.deepEqual(await (await call(`me=${mine(r0)}&acc=10&spd=1.4`)).json(), { onBus: [] }); // 걷는 중
  assert.deepEqual(await (await call(`me=${mine(r0)}&acc=500&spd=10`)).json(), { onBus: [] }); // GPS 부정확
  assert.deepEqual(await (await call('me=0,0&spd=10')).json(), { onBus: [] }); // 제주 밖
});

// 302 제주대(2026-12-15): 302-4는 제주대가 기점이라 출발 전에는 위치가 안 잡힌다. 제주대로 들어오는 302-1 버스로 출발 전 버스를 실시간 확인한다
test('기점 출발 전 버스: 기점으로 들어오는 같은 번호 노선(302-1)도 조회해, 그 버스가 오면 실시간(rtMin)으로', async () => {
  const out = allRoutes.find((r) => (r as { no?: string }).no === '302-4'), inb = allRoutes.find((r) => (r as { no?: string }).no === '302-1');
  if (!out || !inb) return; // 노선 개편으로 없어지면 건너뜀
  busopenCalls = 0;
  globalThis.fetch = (async (url: string) => {
    busopenCalls++;
    const id = new URL(url).searchParams.get('route'), stops = allRoutes.find((r) => r.id === id)?.stops ?? [];
    // 302-1: 끝에서 셋째 정류장에 버스 한 대 (제주대까지 2정류장)
    const items = stops.map((s, i) => `<item><plateNo>${id === inb.id && i === stops.length - 3 ? '제주70자1234' : 'null'}</plateNo><stationId>${s}</stationId><stationOrd>${i + 1}</stationOrd></item>`).join('');
    return new Response(`<response><header><resultCode>00</resultCode></header><body><items>${items}</items></body></response>`);
  }) as typeof fetch;
  const k = `${out.id}:${out.stops[0]}`;
  const j = await (await call(`q=${k}`)).json();
  assert.deepEqual(j.results[k], []); // 302-4 자체에는 버스가 없다
  if (!j.pending[k] && !j.rtMin[k]?.length) return; // 지금 시각에 시간표상 출발이 없으면(심야) 확인할 것 없음
  assert.ok(j.rtMin[k]?.length >= 1, '들어오는 302-1 버스로 출발 전 버스를 실시간 확인');
});
