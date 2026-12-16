// 경로 계산 조절값. 바꿀 때는 이 파일만 고친다.
export const NEAR_STOP_M = 1000; // 출발·도착지에서 정류장을 찾는 반경
export const WALK_DETOUR = 1.3; // 직선거리 → 실제 걷는 거리 배율 (걷는 길 데이터가 없는 곳에서만)
export const WALK_NET_MAX_M = 1600; // 출발·도착 걷기를 길 따라 잴 때 이보다 멀면(20분) 그 정류장은 안 씀
export const WALK_M_PER_MIN = 80; // 성인 보통 걸음(4.8km/h). 하귀→남주동 실측 6분(계산 7.7분, 70일 때) 반영, 2026-11-01
export const BOARD_MARGIN_MIN = 1; // 버스보다 이만큼 먼저 정류장에 닿아야 탈 수 있다
export const TRANSFER_MARGIN_MIN = 3; // 환승은 앞 버스 도착·뒤 버스 시간표가 둘 다 어림값이라 여유를 더 둔다
export const SAME_TRIP_MIN = 5; // 같은 번호의 가지 노선(793-1·793-3)은 같은 운행을 2~3분 어긋나게 따로 적는다. 이 안의 시각은 같은 버스로 봄
export const RISKY_MARGIN_MIN = 10; // 환승 여유가 이보다 짧은데 그 버스가 오늘 마지막이면 놓칠 위험이 크다고 보고 순위에서 뒤로 민다
export const RISKY_PENALTY_MIN = 15; // 위 경우 순위용으로만 더하는 분 (화면 도착 시각은 그대로). 어림값: 놓치면 대안이 없는 경로를 같은 시각의 안전한 경로보다 뒤에 두려는 정도
export const MIN_PER_STOP = 1.5; // 시간표가 없을 때 정류장당 평균 소요(분). 실측 1.53분(2026-11-01 일요일 오전 3시간, 360·365·315·281번 2,138건)
export const SLOW_M = 150; // 시간표 기준점 사이가 분당 이 거리(m)보다 느리면 이름을 잘못 맞춘 것으로 봄 (버스 평균 분당 300~400m)

// 제주 범위: 카카오 검색을 제한하는 사각형(JEJU_RECT)과, 출발·도착·지도에서 고른 점이 제주 안인지 보는 inJeju(lib/direct.ts)가 같은 값을 쓴다
export const JEJU = { minLng: 126.08, minLat: 33.10, maxLng: 127.0, maxLat: 33.60 };
export const JEJU_RECT = `${JEJU.minLng},${JEJU.minLat},${JEJU.maxLng},${JEJU.maxLat}`; // 서경,남위,동경,북위
export const HERE_STILL_M = 30; // 출발지가 "현재 위치"면 마지막으로 쓴 좌표에서 이 안에서만 움직였으면 그 좌표를 그대로 쓴다 (결과가 흔들리지 않게)
export const HERE_ACC_M = 200; // "현재 위치" GPS 정확도(m)가 이보다 나쁘면 이전 좌표를 쓴다
export const BOARDED_M = 150;// 타려던 버스가 지나갈 때 내 위치(GPS)가 승차 정류장에서 이 안이면 탄 것으로 보고 따라가기로 바꾼다
export const TRANSFER_M = 200; // 갈아탈 때 걸어서 옮길 수 있는 정류장 거리
export const TRANSFER_PENALTY_MIN = 10; // 우리 데이터로 찾은 환승 경로의 순위용 대기 어림값 (실제 대기는 시간표로 다시 계산)
export const SHORT_HOP_M = 1500; // 버스 세 대 경로에서 가운데 구간이 이보다 짧으면(1~2분 탑승) 사람이 타지 않는 경로로 보고 뺀다
// 평일 막히는 시간 탑승 배율 (KST 시 → 시간표 소요 × 배율). 시간표는 하루 종일 같은 소요를 적어 둬서 막히는 시간이 안 들어간다.
// 실측 2026-11-03(화) ridetime: 버스별 실제÷시간표의 중앙값 17시 1.10, 18시 1.05, 19시 1.03, 10시 ≈1.0. 1.03은 오차 안이라 뺌.
// ponytail: 하루 측정값, 아침 출근길(7~9시)은 아직 안 잼. 더 재면 여기만 고친다
// 2026-12-09 추가(Mus 요청, 수요일 16:34 300번 실시간 21분 표시·실제 약 30분): 16시와 아침 출근길 7·8시. 17·18시만 측정값이고 16·7·8시는 어림값이다.
// ponytail: 16·7·8시는 측정 전 추정(16시는 17시 측정값에 가깝게). scripts/ridetime.mjs로 재서 고친다
export const RUSH_RIDE: Record<number, number> = { 7: 1.1, 8: 1.1, 16: 1.15, 17: 1.1, 18: 1.05 };

// API 보호 (lib/guard.ts). 화면은 20초마다 /api/plan을 부르므로 분당 3번쯤 쓰고, 검색은 사람이 누를 때만 부른다.
export const API_MAX_QUERY = 6000; // 쿼리 문자열 상한(글자). 정상 요청은 4000자 안쪽 (노선:정류장 쌍 ~30개씩)
export const PLAN_RATE_PER_MIN = 120; // IP당 /api/plan 분당 상한. 탭 하나가 분당 3~4번 쓰는데, 통신사 망은 여러 사용자가 IP 하나를 나눠 쓰므로(CGNAT) 30명분 여유를 둔다. 악용 방지는 한 IP가 분당 120번(실시간 노선 조회 최대 16×) 넘게 못 쓰게 하는 정도
export const SEARCH_RATE_PER_MIN = 60; // IP당 /api/search 분당 상한 (사람이 검색 버튼을 누를 때만 부름)
export const LOC_TTL_MS = 15000; // 같은 노선의 버스 위치를 이 시간 안에는 다시 받지 않고 나눠 쓴다 (화면 갱신 20초보다 짧아서 첫 화면이 옛 위치일 일은 없다)
export const RESEARCH_MS = 5 * 60_000; // 돌아왔을 때 결과가 이보다 묵었으면 갱신 대신 처음부터 새로 검색 (따라가는 경로가 있으면 지우지 않고 갱신만)
export const REFRESH_MS = 20_000; // 화면이 실시간·시간표를 다시 계산하는 주기 (lib/guard.ts의 분당 상한은 이 주기를 기준으로 잡음)
export const WALK_TREE_M = 3000; // 걷는 길을 따라 재는 최대 반경, 버스 없이 걸어가는 경로를 보여주는 최대 거리
export const KAKAO_TIMEOUT_MS = 3000; // 카카오 장소 검색 응답 제한 시간

// 탄 버스 찾기 (lib/onbus.ts): 내 위치와 실시간 버스 위치가 겹치는 버스를 칩으로 보여준다
export const ONBUS_ACC_M = 80; // GPS 정확도(m)가 이보다 나쁘면 찾지 않는다 (엉뚱한 버스와 겹침)
export const ONBUS_SPEED_MS = 3; // 이보다 느리면(걷는 중·정류장 대기) 버스를 탄 것으로 보지 않는다 (m/초, 약 11km/h)
export const ONBUS_NEAR_M = 50; // 노선 선에서 이 거리 + GPS 정확도 안이어야 그 노선 위에 있다고 본다
export const ONBUS_STOPS = 1; // 내 위치와 버스 위치가 이 정류장 수 안이면 겹친다
export const ONBUS_HEADING_DEG = 90; // 내 진행 방향과 노선 방향이 이보다 어긋나면 반대 방향 노선으로 본다
export const ONBUS_CONFIRM_MS = 6000; // 탄 버스 후보가 처음 나오면 이만큼 뒤 한 번 더 물어, 같은 번호가 또 나오면 확신으로 본다 (자동 출발지 설정 조건)
export const ONBUS_MAX_ROUTES = 10; // 실시간을 조회할 후보 노선 수 (가까운 순)

// 실시간 속도 배율 (lib/realtime.ts movedPace): 최근 PACE_WINDOW_MS 동안 그 노선 버스가 정류장을 옮긴 실제 시간 ÷ 시간표 소요.
// 2026-12-15(화) 16~17시 29개 노선 실측: 시간표만 쓰면 10정류장 뒤 도착 오차 평균 2.6분, 이 배율을 쓰면 2.1분
export const PACE_WINDOW_MS = 15 * 60_000;
export const PACE_GAP_MS = 120_000; // 위치 기록 사이가 이보다 벌어지면 같은 버스로 잇지 않는다 (그 사이 몇 정류장 갔는지 모름)
export const PACE_STEP = 6; // 기록 한 번 사이에 이보다 많이 나아가면 다른 버스로 봄
export const PACE_K = 10; // 시간표대로(1배)를 이 분만큼 섞는다 (잰 소요가 짧을 때 크게 흔들리지 않게)
export const PACE_LO = 0.7, PACE_HI = 1.8; // 배율을 이 안으로 자름
export const FEEDER_M = 300; // 같은 번호 노선의 종점이 우리 노선 기점에서 이 안이면 그 노선 버스가 회차해서 우리 노선으로 출발한다고 봄 (302-1 제주대 → 302-4)
export const FEEDER_STOPS = 10; // 탈 정류장이 기점에서 이 정류장 수 안일 때만 들어오는 노선도 실시간 조회 (먼 정류장은 이미 달리는 버스가 먼저 옴)
export const TURN_MIN = 1; // 들어온 버스가 기점에서 다시 출발하기까지 최소 분 (회차)
export const FEEDER_LATE_MAX_MIN = 20; // 들어오는 버스가 시간표 출발보다 이보다 늦으면 그 출발은 다른 차가 맡는다고 봄
export const ACTIVE_MS = 30 * 60_000; // 가지 노선을 고를 때 이 안에 받은 위치에 버스가 있었는지를 본다 (실제로 다니는 가지를 먼저 조회)
