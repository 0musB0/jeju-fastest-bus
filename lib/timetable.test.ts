import { test } from 'node:test';
import assert from 'node:assert/strict';
import { livePace, rideFactor, arrivals, buildEntry, firstAt, kstDay, kstMinutes, offsetAt, parseTime, sameStop, tripsFor, HOLIDAY_LAST_YEAR } from './timetable.ts';

test('시각 칸 읽기', () => {
  assert.equal(parseTime('5:50(출발)'), 350);
  assert.equal(parseTime('06:13'), 373);
  assert.equal(parseTime('X'), null);
  assert.equal(parseTime(''), null);
});

test('표의 정류장 이름 ↔ BIS 정류장 이름', () => {
  assert.ok(sameStop('제주터미널(노형로방향)', '제주버스터미널(노형로 방향)'));
  assert.ok(!sameStop('제주터미널(노형로방향)', '제주버스터미널(동광로 방향)'));
  assert.ok(sameStop('공항(제주국제공항3(용담,시청))', '제주국제공항3(용담,시청)'));
  assert.ok(sameStop('동문로타리', '동문로터리'));
  assert.ok(sameStop('하귀초교', '하귀초등학교'));
  assert.ok(sameStop('신사동종점', '신사동'));
  assert.ok(sameStop('조천리사무소', '조천환승정류장(조천리사무소)'));
  assert.ok(!sameStop('봉개동', '명도암 마을회관'));
});

// 43번 표 일부: 같은 표에 방향·변형이 섞여 있다
const tab = {
  cols: ['노선번호', '제주터미널(노형로방향)', '봉개동', '명도암', '절물', '비고'],
  rows: [
    ['43-1번', '06:50', '07:42', '07:49', '07:55', ''],
    ['43-1번', '08:40', '09:32', '09:39', '09:45', ''],
    ['43-2번', '09:10', '10:06', '10:13', '10:19', ''],
    ['43-1번', '20:10', '21:02', '21:09(종료)', 'X', ''], // 절물까지 안 감
  ],
};
// 노선: 터미널(0) … 봉개동(30) 명도암(31) 절물(32)
const stops = ['제주버스터미널(노형로 방향)', ...Array.from({ length: 29 }, (_, i) => `중간${i}`), '봉개동', '명도암 마을회관', '제주절물자연휴양림'];
stops[32] = '절물';

test('표 → 이 노선의 운행만 고르기 (X로 건너뛴 행 제외)', () => {
  const trips = tripsFor(tab, stops);
  assert.equal(trips.length, 3);
  assert.deepEqual(trips[0], [[0, 410], [30, 462], [31, 469], [32, 475]]);
  // 반대 방향 노선에는 맞지 않는다
  assert.equal(tripsFor(tab, [...stops].reverse()).length, 0);
});

test('정류장 도착 시각: 기준점 사이는 비례로', () => {
  const e = buildEntry(tripsFor(tab, stops))!;
  assert.deepEqual(e.t, [410, 520, 550]);
  // 순번 15는 터미널+26분(봉개동 52분의 절반). 지금 08:40이면 08:40 출발 → 09:06 = 26분 뒤, 09:10 출발 → 56분 뒤
  assert.deepEqual(arrivals(e, 15, 520), [26, 56]);
  assert.equal(firstAt(e, 0), 410);
});

test('이상한 시간표는 버린다 (정류장당 10분)', () => {
  assert.equal(buildEntry([[[0, 600], [10, 700]]]), null);
});

test('자정 넘김: 23:50 출발 운행은 00:10에 20분 뒤가 아니라 이미 지남, 다음 날 첫차는 남음', () => {
  const e = { p: [0, 0, 10, 20], t: [350, 1430] };
  assert.deepEqual(arrivals(e, 10, 5), [5]); // 23:50 출발 → 00:10 도착, 지금 00:05
  assert.deepEqual(arrivals(e, 0, 1435, 600), [355]); // 23:55 → 다음 날 05:50
});

test('KST 분: UTC 15:10은 KST 00:10', () => {
  assert.equal(kstMinutes(new Date('2026-10-31T15:10:00Z')), 10);
});

test('요일: "토,공휴일 운행 안함" 행은 평일만, 평일 표는 평일만', () => {
  const t2 = { cols: ['제주버스터미널(노형로 방향)', '절물', '비고'], rows: [['06:00', '06:40', ''], ['07:00', '07:40', '토,공휴일<br>운행 안함']] };
  const s2 = ['제주버스터미널(노형로 방향)', ...Array.from({ length: 19 }, (_, i) => `x${i}`), '절물'];
  const e = buildEntry(tripsFor(t2, s2))!;
  assert.deepEqual(e.m, [7, 1]);
  assert.deepEqual(arrivals(e, 0, 300, 180, 1), [60, 120]); // 평일
  assert.deepEqual(arrivals(e, 0, 300, 180, 2), [60]); // 토요일
  assert.equal(buildEntry(tripsFor({ ...t2, way: '785 한림 → 한경<br>(토·공휴일)' }, s2))!.m?.[0], 6);
});

test('요일이 탭 이름에만 있으면(320 "(평일)…"/"(휴일)…") 탭 이름으로', () => {
  const t2 = { cols: ['제주버스터미널(노형로 방향)', '절물'], rows: [['06:00', '06:40']], way: '삼화지구→연북로→수산(하귀)' };
  const s2 = ['제주버스터미널(노형로 방향)', ...Array.from({ length: 19 }, (_, i) => `x${i}`), '절물'];
  assert.equal(buildEntry(tripsFor({ ...t2, label: '320 (평일)삼화지구-하귀' }, s2))!.m?.[0], 1);
  assert.equal(buildEntry(tripsFor({ ...t2, label: '320 (휴일)삼화지구-하귀' }, s2))!.m?.[0], 6);
  assert.equal(buildEntry(tripsFor({ ...t2, label: '741-1 (토요일)남원' }, s2))!.m?.[0], 2);
});

test('기준점 밖은 평균 속도로 늘리고, 너무 느린 끝 기준점은 뺀다 (212번 "고성" → 고성리 장만이동산)', () => {
  assert.equal(offsetAt([10, 0, 20, 20], 0), -20); // 평균 정류장당 2분
  assert.equal(Math.round(offsetAt([0, 0, 10, 10, 11, 15], 21)), 29); // 15 + 10정류장 × 15/11분 // 끝 구간(5분/정류장) 대신 평균
  const cum = Array.from({ length: 13 }, (_, k) => k * 400); cum[12] = cum[11] + 200; // 마지막 정류장은 200m인데 6분
  const e = buildEntry([[[0, 600], [11, 618], [12, 624]]], cum)!;
  assert.deepEqual(e.p, [0, 0, 11, 18, 12, 18.8]); // 뺀 끝 정류장은 평균 속도(분당 244m)로 다시 채움
});

test('중간 정류장에서 출발하는 운행은 그 앞 정류장에 오지 않는다 (320 "노형성당 출발")', () => {
  const e = buildEntry([[[0, 600], [20, 640]], [[0, 660], [20, 700]], [[10, 734], [20, 754]]])!;
  assert.deepEqual(e.s, [0, 0, 10]);
  assert.deepEqual(arrivals(e, 0, 590, 300), [10, 70]); // 기점에는 2대
  assert.deepEqual(arrivals(e, 15, 590, 300), [40, 100, 154]); // 정류장당 2분, 3번째도 옴
});

test('KST 요일: 토요일 2, 일요일·공휴일 4, 평일 1', () => {
  assert.equal(kstDay(new Date('2026-10-31T03:00:00Z')), 2);
  assert.equal(kstDay(new Date('2026-10-31T16:00:00Z')), 4); // KST 11/1 일요일 01시
  assert.equal(kstDay(new Date('2026-12-25T03:00:00Z')), 4);
  assert.equal(kstDay(new Date('2026-10-31T03:00:00Z'), 2), 1); // 월요일
});

test('한 표에 여러 번호(291·292)가 섞이면 같은 번호의 행만, 경유 열의 X는 다른 경로 표시', () => {
  const t = {
    cols: ['노선번호', '제주버스터미널(노형로 방향)', '봉개동', '봉개동(경유)', '절물', '비고'],
    rows: [
      ['43-1번', '06:50', '07:42', 'X', '07:55', ''],
      ['44번', '07:00', '07:52', 'X', '08:05', ''],
    ],
  };
  assert.deepEqual(tripsFor(t, stops, '43-2').map((x) => x[0][1]), [410]);
  assert.deepEqual(tripsFor(t, stops, '44-1').map((x) => x[0][1]), [420]);
});

test('기준 정류장 사이가 시속 60km보다 빠르면(이름이 같은 먼 정류장에 맞춤) 그 점을 뺀다', () => {
  const cum = [0, 3000, 6000, 70000]; // 3번째 정류장은 70km 떨어짐
  const e = buildEntry([[[0, 600], [1, 606], [2, 612], [3, 640]]], cum)!;
  assert.deepEqual(e.p, [0, 0, 1, 6, 2, 12, 3, 140]); // 뺀 점은 거리 ÷ 평균 속도(분당 500m)로
});

test('노선 종점 열이 X인 운행은 번호가 같아도 그 노선에 붙이지 않는다 (356번 영주고는 등교 시간만)', () => {
  const t = { cols: ['노선번호', '수산', '보건소', '제주대', '영주고', '비고'], rows: [['356번', '06:23', '07:23', '07:46', '07:53', ''], ['356번', '07:00', '08:00', '08:23', 'X', '']] };
  const toYeongju = ['수산', 'a', '보건소', 'b', '제주대', '영주고'], toUniv = toYeongju.slice(0, 5);
  assert.equal(tripsFor(t, toYeongju, '356-3').length, 1);
  assert.equal(tripsFor(t, toUniv, '356-1').length, 2);
});

test('"제주대" 열은 제주대학교에 맞추고 제주대학교병원에는 맞추지 않는다 (302번 여중고 → 제주대 35분으로 나오던 문제)', () => {
  const t = { cols: ['공항', '제주시청', '제주대'], rows: [['07:00', '07:19', '07:38']] };
  const stops = ['공항', 'a', '제주시청', 'b', '제주대학교병원', '제주대학교'];
  assert.deepEqual(tripsFor(t, stops), [[[0, 420], [2, 439], [5, 458]]]);
});

test('loose: 글자만 겹치는 경유 열의 X는 무시하고, 이름이 그대로 맞는 경유 열의 X는 따른다 (201번 "오조(경유)")', () => {
  const t = { cols: ['터미널', '세화', '세화고(경유)', '오조(경유)', '성산'], rows: [['06:00', '06:30', 'X', 'X', '07:00'], ['06:20', '06:50', '○', 'X', '07:20']] };
  const plain = ['터미널', 'a', '세화리', '오조리 입구', '성산항'], viaSchool = ['터미널', 'a', '세화리', '세화고등학교', '오조리 입구', '성산항'];
  assert.equal(tripsFor(t, plain).length, 0); // 엄격: 오조 X 때문에 다 빠짐
  assert.deepEqual(tripsFor(t, plain, '', true).map((r) => r[0][1]), [360]);
  assert.deepEqual(tripsFor(t, viaSchool, '', true).map((r) => r[0][1]), [380]);
});

test('심야버스 00:25 출발은 전날 밤 운행으로 (첫차 22:15, 막차 00:25)', () => {
  const e = buildEntry([[[0, 1335], [20, 1365]], [[0, 25], [20, 55]]])!;
  assert.deepEqual(e.t, [1335, 1465]);
  assert.equal(firstAt(e, 0), 1335);
  assert.deepEqual(arrivals(e, 0, 1430, 60), [35]); // 23:50 → 00:25 버스는 35분 뒤
});

test('기준점이 노선 끝까지 안 닿으면 남은 거리를 평균 속도로 채운다 (201-18 성산 → 제주터미널)', () => {
  const cum = [0, 1000, 2000, 3000, 13000]; // 마지막 정류장만 10km 떨어진 일주 구간
  const e = buildEntry([[[0, 600], [1, 602], [2, 604], [3, 606]]], cum)!;
  assert.equal(offsetAt(e.p, 4), 26); // 정류장 수로 늘리면 8분
});

test('기준점 사이는 거리로 나눈다 (600번: 정존마을까지 촘촘, 그 뒤 23km 무정차)', () => {
  const cum = [0, 1800, 2200, 2600, 3900, 26700, 32300, 35500, 36300, 36700];
  const e = buildEntry([[[0, 600], [9, 655]]], cum)!;
  assert.ok(offsetAt(e.p, 4) < 12, `정존마을 ${offsetAt(e.p, 4)}분`); // 순번으로는 24분
  assert.ok(offsetAt(e.p, 7) - offsetAt(e.p, 4) > 35); // 정존마을 → 예래입구 31.6km
});

test('rideFactor: 평일 막히는 시간만 배율', () => {
  assert.equal(rideFactor(new Date('2026-12-09T07:34:00Z')), 1.15); // 수 16:34 KST
  assert.equal(rideFactor(new Date('2026-12-08T23:10:00Z')), 1.1); // 수 08:10 KST
  assert.equal(rideFactor(new Date('2026-12-12T07:34:00Z')), 1); // 토 16:34
  assert.equal(rideFactor(new Date('2026-11-03T08:30:00Z')), 1.1); // 화 17:30 KST
  assert.equal(rideFactor(new Date('2026-11-03T09:59:00Z')), 1.05); // 화 18:59
  assert.equal(rideFactor(new Date('2026-11-03T01:00:00Z')), 1); // 화 10시
  assert.equal(rideFactor(new Date('2026-10-31T08:30:00Z')), 1); // 토 17:30
});

test('공항을 안 지나는 변형(182-5)도 같은 운행이면 공항 거치는 변형과 같은 시각 (공항 열이 노선 끝 "공항"에 붙어 뒤 열이 버려지던 문제)', () => {
  const t = {
    cols: ['제주버스터미널', '공항', '도청', '중문', '서귀포', '성판악', '제주대', '공항'],
    rows: [['06:35', '06:45', '06:50', '07:25', '07:55', '08:45', '09:00', '09:30'], ['07:35', '07:45', '07:50', '08:25', '08:55', '09:45', '10:00', '10:30']],
  };
  const cum = (n: number) => Array.from({ length: n }, (_, i) => i * 8000);
  const via = ['제주버스터미널', '공항', '도청', '중문', '서귀포', '성판악', '제주대', '공항(하차전용)'];
  const skip = ['제주버스터미널', '도청', '중문', '서귀포', '성판악', '제주대', '공항(하차전용)'];
  const a = buildEntry(tripsFor(t, via), cum(via.length))!, b = buildEntry(tripsFor(t, skip), cum(skip.length))!;
  // 성판악: via 5번째, skip 4번째 정류장. 07:00 기준 다음 버스는 두 변형 모두 08:45 = 105분 뒤
  assert.deepEqual(arrivals(a, 5, 420, 240), [105, 165]);
  assert.deepEqual(arrivals(b, 4, 420, 240), [105, 165]);
});

// 공휴일 목록은 손으로 적어서(공공 API 불가) 해가 바뀌면 낡는다. 올해 목록이 없거나, 11월부터는 다음 해 목록이 없으면 여기서 실패한다.
// 실패하면 lib/timetable.ts의 HOLIDAYS에 다음 해 공휴일(대체공휴일 포함)을 더한다.
// 데이터 갱신 워크플로의 테스트 관문(DATA_GATE=1)에서는 건너뛴다: 공휴일을 안 넣었다고 정류장·시간표 갱신 커밋까지 막히면 안 된다.
test('공휴일 목록이 올해(11월부터는 내년)까지 있다', { skip: !!process.env.DATA_GATE }, () => {
  const [y, m] = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit' }).format(new Date()).split('-').map(Number);
  assert.ok(HOLIDAY_LAST_YEAR >= (m >= 11 ? y + 1 : y), `HOLIDAYS가 ${HOLIDAY_LAST_YEAR}년까지만 있어요. ${m >= 11 ? y + 1 : y}년 공휴일을 더하세요`);
});

// 실시간 속도 배율 (2026-12-15): 기점 출발 시각만 시간표, 속도는 달리는 버스로
test('livePace: 시간표 30분 걸릴 곳에 있는 버스가 40분 전에 떠났으면 (40+10)/(30+10)=1.25배', () => {
  const e = { p: [0, 0, 30, 30], t: [600, 640, 700] }; // 정류장당 1분, 10:00·10:40·11:40 출발
  assert.equal(livePace(e, [30], 640), 1.25); // 지금 10:40, 30번째 정류장 버스 = 10:00 출발 (10:40 출발은 0분이라 짝 불가)
});
test('livePace: 갓 출발한 버스는 짝짓기에만 쓰고, 버스가 없으면 undefined, 너무 느린 값은 1.8배로 자름', () => {
  const e = { p: [0, 0, 60, 60], t: [600, 620, 640] };
  assert.equal(livePace(e, [2, 10], 642), (22 + 10) / (10 + 10)); // 2번 정류장 = 10:40 출발, 10번 = 10:20 출발(22분째)
  assert.equal(livePace(e, [], 642), undefined);
  assert.equal(livePace({ p: [0, 0, 60, 60], t: [400] }, [10], 642), 1.8);
});
