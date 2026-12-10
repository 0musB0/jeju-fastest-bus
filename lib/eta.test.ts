import { test } from 'node:test';
import assert from 'node:assert/strict';
import { arrivalMin, kstClock, kstClock12, terminalEstimateMin } from './eta.ts';

const ride = 20, walkAfter = 3;

test('계획 문서 예시: 가까운 A보다 B가 17분 빠르다', () => {
  const a = arrivalMin({ legs: [{ walkBeforeMin: 2, nextBusesMin: [25], rideMin: ride }], walkAfterMin: walkAfter })!;
  const b = arrivalMin({ legs: [{ walkBeforeMin: 6, nextBusesMin: [8], rideMin: ride }], walkAfterMin: walkAfter })!;
  assert.equal(a.min - b.min, 17);
  assert.equal(b.min, 8 + ride + walkAfter); // 걷기와 대기는 더하지 않고 큰 값
  assert.equal(b.source, 'realtime');
});

test('놓치는 버스: 1분 여유 없이 닿으면 다음 버스를 탄다', () => {
  const r = arrivalMin({ legs: [{ walkBeforeMin: 5, nextBusesMin: [5, 17], rideMin: 10 }], walkAfterMin: 0 })!;
  assert.equal(r.min, 27);
});

test('실시간 버스가 모두 지나가면 배차 간격으로 채운다', () => {
  const r = arrivalMin({ legs: [{ walkBeforeMin: 10, nextBusesMin: [3], intervalMin: 20, rideMin: 10 }], walkAfterMin: 0 })!;
  assert.deepEqual({ min: r?.min, source: r?.source }, { min: 10 + 10 + 10, source: 'timetable' });
});

test('환승: 3분 여유 없이 오는 실시간 버스는 못 타고 다음 수단(배차 간격)으로', () => {
  const r = arrivalMin({
    legs: [
      { walkBeforeMin: 2, nextBusesMin: [4], rideMin: 10 },
      { walkBeforeMin: 3, nextBusesMin: [18], intervalMin: 30, rideMin: 15 },
    ],
    walkAfterMin: 5,
  })!;
  // 4분 탑승 → 14분 하차 → 17분 환승 정류장 → 간격 절반 15분 대기 → 32분 탑승 → 47분 하차 → 52분 도착
  assert.deepEqual({ min: r?.min, source: r?.source }, { min: 52, source: 'timetable' });
});

test('시간표: 실시간이 없으면 시간표의 다음 버스, 환승도 시간표 우선', () => {
  const r = arrivalMin({
    legs: [
      { walkBeforeMin: 5, timetableMin: [3, 12], intervalMin: 60, rideMin: 10 },
      { walkBeforeMin: 2, timetableMin: [20, 40], intervalMin: 10, rideMin: 5 },
    ],
    walkAfterMin: 1,
  })!;
  // 12분 버스(3분 버스는 놓침) → 22분 하차 → 24분 환승 정류장 → 40분 버스 → 45분 → 46분 도착
  assert.deepEqual({ min: r?.min, source: r?.source }, { min: 46, source: 'timetable' });
});

test('대기를 추정할 수 없으면 null', () => {
  assert.equal(arrivalMin({ legs: [{ walkBeforeMin: 2, rideMin: 10 }], walkAfterMin: 0 }), null);
});

test('자정 전후 KST: UTC 14:55는 KST 23:55, 20분 뒤는 00:15', () => {
  const now = new Date('2026-10-31T14:55:00Z');
  assert.equal(kstClock(now), '23:55');
  assert.equal(kstClock(now, 20), '00:15');
  assert.equal(kstClock12(now), '11:55 PM');
  assert.equal(kstClock12(now, 20), '12:15 AM');
});

test('환승: 앞 버스에서 내린 뒤 3분 안에 오는 버스는 못 탄다고 보고 다음 차로', () => {
  const c = { legs: [{ walkBeforeMin: 0, nextBusesMin: [5], rideMin: 10 }, { walkBeforeMin: 1, timetableMin: [17, 30], rideMin: 10 }], walkAfterMin: 0 };
  // 15분에 내려 16분에 정류장, 17분 버스는 여유 1분 → 30분 버스
  assert.equal(arrivalMin(c)?.min, 40);
});

test('환승 버스가 몇 분 뒤 오는지와 여유를 화면에 줄 수 있다', () => {
  const c = { legs: [{ walkBeforeMin: 0, nextBusesMin: [5], rideMin: 10 }, { walkBeforeMin: 1, timetableMin: [17, 30], rideMin: 10 }], walkAfterMin: 0 };
  assert.deepEqual(arrivalMin(c)?.boards, [{ at: 5, atStop: 0, how: 'realtime' }, { at: 30, atStop: 16, how: 'timetable' }]);
});

test('실시간이 기준: 시간표는 실시간에 안 보이는(아직 기점 출발 전) 버스에만', () => {
  const leg = { walkBeforeMin: 2, rideMin: 10, nextBusesMin: [25], pendingMin: [5, 40] };
  const r = arrivalMin({ legs: [leg], walkAfterMin: 1 })!;
  assert.equal(r.min, 16); // 기점에서 곧 출발할 5분 뒤 버스
  assert.equal(r.boards[0].how, 'timetable');
  // 시간표에 더 이른 버스가 있어도 이미 출발한(실시간에 보여야 할) 버스면 실시간을 믿는다
  const r2 = arrivalMin({ legs: [{ walkBeforeMin: 2, rideMin: 10, nextBusesMin: [25], timetableMin: [8, 30] }], walkAfterMin: 1 })!;
  assert.equal(r2.min, 36);
  assert.equal(r2.boards[0].how, 'realtime');
  // 실시간 버스를 못 타면 그 뒤 시간표 버스
  const r3 = arrivalMin({ legs: [{ walkBeforeMin: 5, rideMin: 10, nextBusesMin: [3], timetableMin: [3, 8, 30] }], walkAfterMin: 1 })!;
  assert.equal(r3.min, 19);
});

test('환승 버스도 실시간 버스가 있으면 그 버스를 탄다', () => {
  const c = { legs: [{ walkBeforeMin: 2, nextBusesMin: [5], rideMin: 10 }, { walkBeforeMin: 1, nextBusesMin: [10, 20], timetableMin: [150], rideMin: 20 }], walkAfterMin: 3 };
  const r = arrivalMin(c)!;
  // 15분에 내려 16분에 환승 정류장, 3분 여유 → 20분 뒤 실시간 버스 (시간표 150분 아님)
  assert.equal(r.boards[1].at, 20);
  assert.equal(r.boards[1].how, 'realtime');
  assert.equal(r.min, 43);
});

test('실시간상 오는 버스가 없으면 시간표 버스는 안 쓰고 아직 출발 안 한 버스만', () => {
  // 292번 남주동: 실시간 [] (방금 지나감), 시간표 2분 뒤(지나간 그 차)·142분 뒤(아직 기점 출발 전)
  const leg = { walkBeforeMin: 0, nextBusesMin: [], timetableMin: [2, 142], pendingMin: [142], rideMin: 13 };
  assert.equal(arrivalMin({ legs: [leg], walkAfterMin: 13 })!.boards[0].at, 142);
  // 실시간 조회 자체가 안 됐으면(nextBusesMin 없음) 시간표
  const { nextBusesMin, ...noLive } = leg;
  assert.equal(arrivalMin({ legs: [noLive], walkAfterMin: 13 })!.boards[0].at, 2);
});

test('환승 구간(2·3번째)은 시간표 pending이 더 빨라도 실시간 버스를 쓴다', () => {
  const c = {
    legs: [
      { walkBeforeMin: 0, nextBusesMin: [5], rideMin: 10 },
      { walkBeforeMin: 0, nextBusesMin: [22], pendingMin: [19], rideMin: 10 },
      { walkBeforeMin: 0, nextBusesMin: [40], pendingMin: [36], rideMin: 10 },
    ],
    walkAfterMin: 0,
  };
  const { boards } = arrivalMin(c)!;
  assert.deepEqual(
    boards.slice(1).map((b) => ({ at: b.at, how: b.how })),
    [
      { at: 22, how: 'realtime' },
      { at: 40, how: 'realtime' },
    ],
  );
});

test('종점 추정: 앞 버스가 종점까지 3정류장·종점에서 2정류장 → 7.5분 (정류장당 1.5분)', () => {
  assert.equal(terminalEstimateMin(3, 2), 7.5);
});

test('종점 추정: 실시간 버스가 없으면 추정 시각을 쓰고 source는 estimate', () => {
  const r = arrivalMin({ legs: [{ walkBeforeMin: 2, nextBusesMin: [], estMin: 7.5, rideMin: 10 }], walkAfterMin: 3 })!;
  assert.deepEqual({ min: r.min, source: r.source, how: r.boards[0].how }, { min: 20.5, source: 'estimate', how: 'estimate' });
});

test('종점 추정: 실시간 버스를 탈 수 있으면 실시간이 우선', () => {
  const r = arrivalMin({ legs: [{ walkBeforeMin: 2, nextBusesMin: [4], estMin: 7.5, rideMin: 10 }], walkAfterMin: 0 })!;
  assert.deepEqual({ at: r.boards[0].at, how: r.boards[0].how }, { at: 4, how: 'realtime' });
});

test('종점 추정: 3분 여유 없이 닿는 추정 버스는 못 타서 배차 간격으로', () => {
  const r = arrivalMin({ legs: [{ walkBeforeMin: 8, estMin: 7.5, intervalMin: 20, rideMin: 10 }], walkAfterMin: 0 })!;
  assert.deepEqual({ at: r.boards[0].at, how: r.boards[0].how }, { at: 18, how: 'interval' });
});

// 2026-12-10 793 막차: 293(8분 더 탐) → 무수천 환승 793. 793은 실시간상 오는 버스 없음(이미 지나감), 시간표엔 지나가는 차만 남음, 배차 간격 76분
test('환승 버스를 놓쳤고 시간표상 오늘 더 없으면(ttKnown) 배차 간격 절반(38분)으로 어림하지 않고 null', () => {
  const c = { legs: [
    { walkBeforeMin: -1, nextBusesMin: [0], rideMin: 8 },
    { walkBeforeMin: 0, nextBusesMin: [], timetableMin: [2, 4.7], intervalMin: 76.5, ttKnown: true, rideMin: 11 },
  ], walkAfterMin: 8 };
  assert.equal(arrivalMin(c), null);
  // 시간표가 없는 노선은 예전처럼 배차 간격 절반
  const { ttKnown, timetableMin, ...noTt } = c.legs[1];
  assert.deepEqual(arrivalMin({ ...c, legs: [c.legs[0], noTt] })!.boards[1].how, 'interval');
});

test('환승 버스가 오늘 마지막이면 board.last, 뒤에 다른 차가 있으면 next (같은 운행을 2~3분 어긋나게 적은 가지 노선 시각은 같은 버스)', () => {
  const mk = (rest: number[]) => arrivalMin({ legs: [
    { walkBeforeMin: 0, nextBusesMin: [3], rideMin: 25 },
    { walkBeforeMin: 0, nextBusesMin: [33], timetableMin: [33, 35, ...rest], ttKnown: true, rideMin: 11 },
  ], walkAfterMin: 8 })!.boards[1];
  assert.equal(mk([]).last, true); // 793-1 12:54와 793-3 12:57은 같은 차
  assert.equal(mk([]).next, undefined);
  assert.equal(mk([120]).next, 120);
  assert.equal(mk([120]).last, undefined);
});
