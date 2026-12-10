import { test } from 'node:test';
import assert from 'node:assert/strict';
import { indexData } from './direct.ts';
import { candidates, drift, matchBuses, moving, type Me } from './onbus.ts';
import type { BusLocation } from './realtime.ts';

// 남북으로 곧은 길: 정류장 S0..S6, 0.003도(약 333m) 간격. 노선 1·3은 북쪽으로, 노선 2는 반대(남쪽)
const lat = (i: number) => 33.5 + i * 0.003;
const stations = Array.from({ length: 7 }, (_, i) => ({ id: `S${i}`, name: `정류장${i}`, lat: lat(i), lng: 126.5 }));
const N = ['S0', 'S1', 'S2', 'S3', 'S4', 'S5', 'S6'];
const routes = [
  { id: '1', no: '293-1', to: '북쪽끝', stops: N },
  { id: '2', no: '293-2', to: '남쪽끝', stops: [...N].reverse() },
  { id: '3', no: '293-3', to: '북쪽끝', stops: N },
];
const ix = indexData(stations, routes);
const byRoute = (id: string) => routes.find((r) => r.id === id);
// S2와 S3 사이 한가운데, 북쪽으로 시속 36km
const me: Me = { lat: lat(2.5), lng: 126.5, acc: 10, speed: 10, hdg: 0 };
const loc = (...busAt: number[]): BusLocation => ({ ok: true, stops: N.map((s, i) => ({ stationId: s, ord: i + 1, bus: busAt.includes(i + 1) })) });

test('S2~S3 사이를 북쪽으로 가면 북쪽 노선만 후보 (반대 방향 노선은 뺀다)', () => {
  assert.deepEqual(candidates(me, ix).map((c) => c.routeId).sort(), ['1', '3']);
  assert.deepEqual(candidates({ ...me, hdg: 180 }, ix).map((c) => c.routeId), ['2']);
});

test('걷는 중·정확도 나쁨이면 후보 없음, 방향을 모르면 양방향', () => {
  assert.equal(moving({ ...me, speed: 1.4 }), false);
  assert.deepEqual(candidates({ ...me, speed: 1.4 }, ix), []);
  assert.deepEqual(candidates({ ...me, acc: 200 }, ix), []);
  assert.deepEqual(candidates({ ...me, speed: undefined }, ix), []); // 속도를 모르면 탄 것으로 보지 않는다
  assert.equal(candidates({ lat: me.lat, lng: me.lng, acc: 10, speed: 10 }, ix).length, 3);
});

test('길에서 멀리 떨어지면 후보 없음', () => {
  assert.deepEqual(candidates({ ...me, lng: 126.502 }, ix), []); // 약 190m 옆
});

test('겹치는 버스: 내 구간 ±1정류장에 있는 버스만, 같은 번호·다음 정류장은 한 칩', () => {
  const cands = candidates(me, ix);
  const locs = new Map([['1', loc(3)], ['3', loc(3)]]); // ord 3 = S2 (방금 지난 정류장)
  const r = matchBuses(cands, locs, ix, byRoute);
  assert.equal(r.length, 1);
  assert.deepEqual(r[0], { routeIds: ['1', '3'], no: '293', to: '북쪽끝', next: { ...stations[3] } }); // 다음 정류장 = S3
  // 버스가 3정류장 뒤(S5)에 있으면 겹치지 않음
  assert.deepEqual(matchBuses(cands, new Map([['1', loc(6)], ['3', loc(6)]]), ix, byRoute), []);
  // 기점에 서 있는 버스는 뺀다
  assert.deepEqual(matchBuses(cands, new Map([['1', loc(1)]]), ix, byRoute), []);
});

test('여러 번호가 겹치면 가까운 버스 순, 조회 실패한 노선은 건너뜀', () => {
  const rs = [...routes, { id: '4', no: '100', to: '북쪽끝', stops: N }];
  const ix2 = indexData(stations, rs);
  const cands = candidates(me, ix2);
  const r = matchBuses(cands, new Map<string, BusLocation>([['1', loc(4)], ['4', loc(3)], ['3', { ok: false, reason: 'x' }]]), ix2, (id) => rs.find((x) => x.id === id));
  assert.deepEqual(r.map((x) => x.no), ['100', '293']); // 4번 노선 버스가 S2 바로 뒤라 더 가깝다
});

test('마지막 정류장을 지난 뒤(다음 정류장 없음)는 칩 없음', () => {
  const end = candidates({ ...me, lat: lat(5.9) }, ix);
  assert.deepEqual(matchBuses(end, new Map([['1', loc(6)]]), ix, byRoute).map((x) => x.next.id), ['S6']); // S6가 종점이어도 다음 정류장은 S6
  assert.deepEqual(candidates({ ...me, lat: lat(6.5) }, ix), []); // 종점 너머는 선이 없다
});

test('drift: 두 위치로 속도·방향, 오차 안 움직임은 제자리', () => {
  const a = { lat: 33.5, lng: 126.5, t: 0 };
  const north = drift(a, { lat: 33.5009, lng: 126.5, t: 10_000 }); // 약 100m / 10초
  assert.ok(Math.abs(north.speed - 10) < 0.2 && Math.abs((north.hdg ?? 99) % 360) < 1);
  assert.deepEqual(drift(a, { lat: 33.5002, lng: 126.5, t: 10_000 }, 30), { speed: 0 }); // 22m, 정확도 30m 안
  assert.ok(Math.abs((drift(a, { lat: 33.5, lng: 126.501, t: 10_000 }).hdg ?? 0) - 90) < 1); // 동쪽
  assert.deepEqual(drift(a, { ...a, t: 0 }), { speed: 0 });
});

test('버스가 이미 다음 정류장에 닿았다고 나오면 그 다음 정류장을 돌려준다', () => {
  const cands = candidates({ ...me, lat: lat(2.8) }, ix); // S3 바로 앞
  const r = matchBuses(cands, new Map([['1', loc(4)]]), ix, byRoute); // ord 4 = S3 도착
  assert.equal(r[0].next.id, 'S4');
});

test('묵은 위치(30초 넘음)는 움직이는 중으로 보지 않는다', () => {
  assert.equal(moving({ ...me, t: 1_000 }, 20_000), true);
  assert.equal(moving({ ...me, t: 1_000 }, 40_000), false);
});
