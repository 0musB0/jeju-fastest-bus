import { test } from 'node:test';
import assert from 'node:assert/strict';
import { moved, paceFrom, viaFeeder, parseBusLocation, minsAway, stopsAway, fallbackLoc, batchTimeout, coalesced } from './realtime.ts';

const item = (id: string, ord: number, plate = 'null') => `<item><plateNo>${plate}</plateNo><stationId>${id}</stationId><stationOrd>${ord}</stationOrd></item>`;
const xml = `<response><header><resultCode>00</resultCode></header><body><items>${[
  item('A', 1, '제주79아1111'), item('B', 2), item('C', 3, '제주79아3077'), item('D', 4), item('E', 5),
].join('')}</items></body></response>`;

test('버스 위치에서 우리 정류장까지 남은 정류장 수', () => {
  const r = parseBusLocation(xml);
  assert.ok(r.ok);
  assert.deepEqual(stopsAway(r.stops, 'E'), [2, 4]);
  assert.deepEqual(stopsAway(r.stops, 'B'), [1]); // 이미 지나간 버스(3번 정류장)는 빼고
  assert.equal(stopsAway(r.stops, 'Z'), null); // 노선에 없는 정류장 (방향이 반대인 정류장 포함)
  // 같은 정류장이 두 번 나와도 버스 한 대는 한 번만
  assert.deepEqual(stopsAway([...r.stops, { stationId: 'E', ord: 6, bus: false }], 'E'), [2, 4]);
});

test('결과 코드가 00이 아니면 오류 이유', () => {
  assert.equal(parseBusLocation('<response><header><resultCode>99</resultCode></header></response>').ok, false);
  assert.equal(parseBusLocation('<html>오류</html>').ok, false);
});

import { applyRealtime, rideKeys, tripsToRoutes, headwayMin } from './realtime.ts';
import type { Route } from './odsay.ts';
import { arrivalMin } from './eta.ts';

const route: Route = {
  candidate: { legs: [{ walkBeforeMin: 3, rideMin: 12 }], walkAfterMin: 2 },
  rides: [{ busNos: ['365', '465'], routeIds: ['405136501', '405146501'], stationId: '405000153', from: '공항', to: '시청', stops: 4 }],
  fare: 1150, odsayMin: 17,
};

test('실시간 쌍과 분 변환: 두 노선을 합쳐 가까운 순, 정류장당 3분', () => {
  assert.deepEqual(rideKeys([route], true), ['405136501:405000153', '405146501:405000153']);
  const r = applyRealtime(route, { '405136501:405000153': [5], '405146501:405000153': [2] });
  assert.deepEqual(r.candidate.legs[0].nextBusesMin, [6, 15]);
  assert.deepEqual(applyRealtime(route, { '405136501:405000153': { error: 'x' } }), route);
  assert.equal(applyRealtime(route, { '405136501:405000153': [] }).noBusNow, true);
  // 시간표: 같은 구간 노선들의 시각을 합치고, 오늘 운행이 끝났으면 첫차 시각
  const t = applyRealtime(route, {}, {}, { scheduled: { '405136501:405000153': [30, 10], '405146501:405000153': [20] } });
  assert.deepEqual(t.candidate.legs[0].timetableMin, [10, 20, 30]);
  assert.equal(applyRealtime(route, {}, {}, { scheduled: {}, firstBus: { '405136501:405000153': 350, '405146501:405000153': 340 } }).firstBus, 340);
});

test('우리 후보: ODsay에 이미 있는 노선·정류장은 빼고 화면 후보로, 요금은 환승 규칙', () => {
  const pt = { lat: 33.5, lng: 126.5 };
  const l = { routeIds: ['405136501'], nos: ['365'], fromId: '405000153', fromName: '공항', toId: '405000154', toName: '시청', stops: 4, walkBeforeMin: 2.4, rideMin: 8, distM: 3000, fromPt: pt, toPt: pt, path: [] };
  const t = { legs: [l], walkAfterMin: 1, cost: 11 };
  assert.equal(tripsToRoutes([t], [route]).length, 0);
  const [r] = tripsToRoutes([{ ...t, legs: [{ ...l, routeIds: ['405999999'] }, { ...l, nos: ['101'], routeIds: ['405888888'], distM: 30000, walkBeforeMin: 3 }] }], [route]);
  assert.deepEqual(r.candidate, { legs: [{ walkBeforeMin: 2, rideMin: 8 }, { walkBeforeMin: 3, rideMin: 8 }], walkAfterMin: 1 });
  assert.equal(r.fare, 2400); // 365(1,150) → 급행 101 30km(2,400): 차액만
});

test('배차 간격: 노선 길이 × 정류장당 소요 ÷ 버스 수, 환승 구간에 채워진다', () => {
  const loc = Array.from({ length: 40 }, (_, i) => ({ bus: i % 10 === 0 }));
  assert.equal(headwayMin(loc), 15); // 40정류장 × 1.5분 ÷ 4대
  assert.equal(headwayMin([{ bus: false }]), undefined);
  const transfer: Route = { ...route, candidate: { legs: [route.candidate.legs[0], { walkBeforeMin: 1, rideMin: 5 }], walkAfterMin: 0 },
    rides: [route.rides[0], { busNos: ['500'], routeIds: ['405150001', '405150002'], stationId: '405000200', from: '시청', to: '노형', stops: 3 }] };
  assert.deepEqual(rideKeys([transfer], true), ['405136501:405000153', '405146501:405000153']);
  assert.deepEqual(rideKeys([transfer], false), ['405150001:405000200', '405150002:405000200']);
  const r = applyRealtime(transfer, { '405136501:405000153': [1] }, { '405150001': 20, '405150002': 20 });
  assert.equal(r.candidate.legs[1].intervalMin, 10); // 두 노선 합쳐 10분 간격
});

test('ODsay 구간의 노선이 그 정류장들에 안 서면 경로를 뺀다', async () => {
  const { onOurRoutes, stopKeys } = await import('./realtime.ts');
  const ride = { busNos: ['302', '301'], routeIds: ['405130201', '405130101'], stationId: 'A', endStationId: 'B', from: '', to: '', stops: 3 };
  const route = { candidate: { legs: [{ walkBeforeMin: 1, rideMin: 5 }], walkAfterMin: 1 }, rides: [ride], fare: 0, odsayMin: 7 };
  assert.deepEqual(stopKeys([route]), ['405130201:A:B', '405130101:A:B']);
  assert.equal(onOurRoutes(route, { '405130201:A:B': false, '405130101:A:B': true }), true); // 하나라도 서면 남김
  assert.equal(onOurRoutes(route, { '405130201:A:B': false, '405130101:A:B': false }), false);
  assert.equal(onOurRoutes(route, {}), true); // 확인 못 한 건 남김
});

test('우리 후보도 내릴 정류장 ID를 넘김 (탄 버스 위치를 내릴 정류장 기준으로 조회)', async () => {
  const { tripsToRoutes } = await import('./realtime.ts');
  const p = { lat: 33.5, lng: 126.5 };
  const leg = { routeIds: ['405329203'], nos: ['292-3'], fromId: '405000043', fromName: '남주동', toId: '405000099', toName: '신성마을', stops: 18, walkBeforeMin: 1, rideMin: 13, distM: 9000, fromPt: p, toPt: p, path: [] };
  const [r] = tripsToRoutes([{ legs: [leg], walkAfterMin: 13, cost: 0 } as never], []);
  assert.equal(r.rides[0].endStationId, '405000099');
});

test('버스가 오는 구간이 느리면 정류장 수 × 평균이 아니라 시간표 소요로 잰다 (182번: 4정류장 앞이 12분)', () => {
  const r = parseBusLocation(xml);
  assert.ok(r.ok);
  // 정류장 1~5의 기점 기준 소요: 앞 구간은 정류장당 3분, 뒤 구간은 1분
  const off = (o: number) => [0, 0, 3, 6, 9, 10][o];
  assert.deepEqual(minsAway(r.stops, 'E', off), [4, 10]); // 버스 C(3번): 10-6, 버스 A(1번): 10-0
  const rt = { ...route, rides: [{ ...route.rides[0], routeIds: ['405136501'], stops: 4 }] };
  // 정류장 수 기준(2정류장 × 12/4 = 6분)이 아니라 서버가 잰 분(4분)
  const got = applyRealtime(rt, { '405136501:405000153': [2] }, {}, { rtMin: { '405136501:405000153': [11] } });
  assert.deepEqual(got.candidate.legs[0].nextBusesMin, [11]);
  assert.deepEqual(applyRealtime(rt, { '405136501:405000153': [2] }).candidate.legs[0].nextBusesMin, [6]);
});

test('fallbackLoc: 실패하면 45초 안의 직전 위치를 쓰고 몇 초 전인지 알려준다', () => {
  const ok = { ok: true as const, stops: [] }, fail = { ok: false as const, reason: '시간 초과' };
  assert.deepEqual(fallbackLoc(fail, { t: 1000, loc: ok }, 21000, 45000), { loc: ok, ageSec: 20 });
  assert.deepEqual(fallbackLoc(fail, { t: 1000, loc: ok }, 60000, 45000), { loc: fail }); // 너무 오래됨
  assert.deepEqual(fallbackLoc(fail, undefined, 5000, 45000), { loc: fail });
  assert.deepEqual(fallbackLoc(ok, { t: 1000, loc: { ok: true, stops: [] } }, 2000, 45000), { loc: ok }); // 성공이면 새 값
});

test('batchTimeout: 남은 시간이 짧으면 새 배치를 보내지 않고, 충분하면 6초 안에서 남은 시간을 쓴다', () => {
  assert.equal(batchTimeout(8500), 6000); // 처음 배치
  assert.equal(batchTimeout(4500), 4500); // 남은 시간 전부를 준다 (3초대 응답이 들어갈 시간)
  assert.equal(batchTimeout(3999), null); // 이보다 짧으면 TimeoutError로 실패하니 보내지 않는다
});

test('노선별 격리: 한 구간의 조회가 실패해도 다른 구간은 실시간, 실패 구간만 시간표 값', () => {
  const two: Route = {
    candidate: { legs: [{ walkBeforeMin: 1, rideMin: 10 }, { walkBeforeMin: 1, rideMin: 10 }], walkAfterMin: 1 },
    rides: [
      { busNos: ['3003-1'], routeIds: ['A'], stationId: 's1', from: 'a', to: 'b', stops: 4 },
      { busNos: ['365'], routeIds: ['B'], stationId: 's2', from: 'b', to: 'c', stops: 4 },
    ],
    fare: 1150, odsayMin: 22,
  };
  const r = applyRealtime(two, { 'A:s1': { error: '실시간 API 응답 없음 (TimeoutError)' }, 'B:s2': [4] }, {}, { scheduled: { 'A:s1': [9], 'B:s2': [20] } });
  const [a, b] = r.candidate.legs;
  assert.equal(a.nextBusesMin, undefined); // 실패 구간: 실시간 없음 → 시간표
  assert.deepEqual(a.timetableMin, [9]);
  assert.deepEqual(b.nextBusesMin, [10]); // 성공 구간: 실시간 유지 (4정류장 × 2.5분)
});

test('깨진 항목(정류장 ID 없음, 순번이 숫자 아님)은 버린다', () => {
  const bad = `<response><header><resultCode>00</resultCode></header><body><items>${[
    item('A', 1), '<item><plateNo>null</plateNo><stationId>B</stationId><stationOrd>x</stationOrd></item>', '<item><plateNo>null</plateNo><stationOrd>3</stationOrd></item>',
  ].join('')}</items></body></response>`;
  const r = parseBusLocation(bad);
  assert.ok(r.ok);
  assert.deepEqual(r.stops.map((s) => s.stationId), ['A']);
});

test('coalesced: 같은 키는 한 번만 부르고, 실패·만료 뒤에는 다시 부른다', async () => {
  const cache = new Map();
  let calls = 0, ok = true;
  const run = async () => { calls++; return ok; };
  const go = (now: number) => coalesced(cache, 'r', now, 1000, run, (v) => v);
  await Promise.all([go(0), go(10), go(20)]);
  assert.equal(calls, 1); // 동시 요청 합침
  await go(500);
  assert.equal(calls, 1); // ttl 안 재사용
  await go(1500);
  assert.equal(calls, 2); // 만료
  ok = false;
  await go(3000);
  assert.equal(calls, 3);
  await new Promise((r) => setTimeout(r)); // 실패는 지워진다
  await go(3001);
  assert.equal(calls, 4);
  const boom = () => coalesced(cache, 'x', 0, 1000, () => Promise.reject(new Error('e')), () => true);
  await assert.rejects(boom());
  await assert.rejects(boom()); // 예외도 남지 않음
});

// 302 제주대(2026-12-15): 302-4는 제주대가 기점이라 출발 전에는 실시간에 안 보인다. 제주대로 들어오는 302-1 버스로 확인한다
test('viaFeeder: 들어오는 버스가 시간표 출발보다 늦으면 그 도착 + 회차 1분에 출발, 이르면 시간표 출발, 속도 배율은 기점→정류장 소요에만', () => {
  // 이 정류장까지 시간표 소요(lead) 2분. 출발 3·18·33분 뒤 (정류장 도착 5·20·35). 들어오는 버스 6분·19분 뒤 기점 도착, 속도 1.5배
  const { live, rest } = viaFeeder([5, 20, 35], 2, 1.5, 0, [6, 19]);
  assert.deepEqual(live, [10, 23]); // 7분(6+1) 출발 + 3 → 10분, 18분 출발인데 들어오는 차 19+1=20분 → 23분
  assert.deepEqual(rest, [33 + 3]); // 짝 없는 출발은 시간표 출발 + 소요 × 배율
});
test('viaFeeder: 기점에 서 있는 차는 가장 이른 출발을 맡고, 너무 늦게 오는 차(20분 넘게)는 다음 출발과 짝짓는다', () => {
  const { live, rest } = viaFeeder([3, 13, 40], 0, 1, 1, [35]);
  assert.deepEqual(live, [3, 40]); // 서 있는 차 3분, 35분 뒤 들어오는 차는 13분 출발엔 22분 늦어 40분 출발과
  assert.deepEqual(rest, [13]);
});

test('출발 전(pending) 버스는 서버가 거른 그대로 쓴다: 들어오는 버스로 확인한 실시간(rtMin)보다 이른 미확인 출발도 남는다 (2026-12-15 검수)', () => {
  const k1 = '405136501:405000153', k2 = '405146501:405000153';
  // 365: 5분 출발은 확인 못 함(pending), 31분 출발은 들어오는 버스로 확인(rtMin). 예전에는 5분을 지웠다
  const r = applyRealtime(route, { [k1]: [], [k2]: [] }, {}, { rtMin: { [k1]: [31] }, pending: { [k1]: [5], [k2]: [6] } });
  assert.deepEqual(r.candidate.legs[0].pendingMin, [5, 6]);
  assert.deepEqual(r.candidate.legs[0].nextBusesMin, [31]);
});

test('같은 구간에서 실시간을 못 받은 가지 노선은 그 노선 시간표만 쓴다', () => {
  const k1 = '405136501:405000153', k2 = '405146501:405000153';
  const r = applyRealtime(route, { [k1]: [] }, {}, { scheduled: { [k1]: [7], [k2]: [12, 40] } });
  assert.deepEqual(r.candidate.legs[0].untrackedMin, [12, 40]); // 365는 실시간을 받았으니 그 시간표(7분)는 안 씀
  assert.deepEqual(arrivalMin(r.candidate)?.boards[0], { at: 12, atStop: 3, how: 'timetable' });
  // 실시간을 하나도 못 받았으면 untracked가 아니라 기존 시간표 전체
  assert.equal(applyRealtime(route, {}, {}, { scheduled: { [k2]: [12] } }).candidate.legs[0].untrackedMin, undefined);
});

test('applyRealtime: 모든 가지 노선에 시간표(오늘 남은 차나 첫차 시각)가 있으면 ttKnown, 하나라도 없으면 아님', () => {
  const ride = (ids: string[]) => ({ busNos: ['793'], routeIds: ids, stationId: 'S', from: 'S', to: 'E', stops: 8 });
  const mk = (ids: string[]): import('./odsay.ts').Route => ({ candidate: { legs: [{ walkBeforeMin: 0, rideMin: 11 }], walkAfterMin: 0 }, rides: [ride(ids)], fare: 0, odsayMin: 0 });
  const sched = { scheduled: { 'A:S': [3] }, firstBus: { 'B:S': 447 } };
  const both = applyRealtime(mk(['A', 'B']), { 'A:S': [] }, {}, sched).candidate.legs[0];
  assert.deepEqual({ k: both.ttKnown, f: both.firstMin }, { k: true, f: 447 });
  assert.equal(applyRealtime(mk(['A', 'C']), { 'A:S': [] }, {}, sched).candidate.legs[0].ttKnown, undefined);
});

// 실시간 속도 (2026-12-15): 버스가 정류장을 옮긴 실제 시간 ÷ 시간표 소요
test('moved: 기록 사이 버스를 순서대로 이어 정류장을 옮긴 시간만 센다 (서 있던 차는 안 셈), 시간표 정류장당 0.5분이면 배율 (4+10)/(2+10)', () => {
  const snaps = [{ t: 0, ords: [5, 10] }, { t: 60_000, ords: [10, 6] }, { t: 120_000, ords: [7, 12] }];
  const ev = moved(snaps, (o) => o * 0.5, 120_000);
  assert.deepEqual(ev, { el: 4, tr: 2 }); // 5→6 1분, 6→7 1분, 10→12 2분
  assert.equal(paceFrom(ev), 14 / 12);
});
test('moved: 기록이 2분 넘게 벌어지면 잇지 않고, 15분 지난 이동은 안 센다, 잰 게 없으면 배율 undefined', () => {
  assert.deepEqual(moved([{ t: 0, ords: [5] }, { t: 200_000, ords: [7] }], (o) => o, 200_000), { el: 0, tr: 0 });
  assert.deepEqual(moved([{ t: 0, ords: [5] }, { t: 60_000, ords: [6] }], (o) => o, 60_000 + 15 * 60_000), { el: 0, tr: 0 });
  assert.equal(paceFrom({ el: 0, tr: 0 }), undefined);
  assert.equal(paceFrom({ el: 100, tr: 10 }), 1.8); // 너무 느린 값은 자름
});
test('viaFeeder: 기점에 서 있는 차가 출발 시각(2분 전)을 넘겼으면 지금 떠나는 것으로', () => {
  assert.deepEqual(viaFeeder([-2, 13], 0, 1, 1, []), { live: [0], rest: [13] });
  assert.equal(paceFrom({ el: 0.1, tr: 0.1 }, 1.15), (0.1 + 11.5) / 10.1); // 잰 게 적으면 시간대 어림값 쪽
});
