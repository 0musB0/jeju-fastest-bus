import { BOARD_MARGIN_MIN, MIN_PER_STOP, SAME_TRIP_MIN, TRANSFER_MARGIN_MIN } from './config.ts';

// 버스 한 번 타는 구간. 모든 분(min) 값은 "지금"으로부터가 아니라 구간 길이다. nextBusesMin만 "지금"부터의 분.
export type BusLeg = {
  walkBeforeMin: number; // 이 정류장까지 걷는 시간 (첫 구간은 출발지에서, 환승은 앞 정류장에서)
  nextBusesMin?: number[]; // ① 실시간: 지금부터 몇 분 뒤 도착하는지 (가까운 순)
  timetableMin?: number[]; // ② 시간표: 지금부터 몇 분 뒤 이 정류장에 오는지 (가까운 순)
  pendingMin?: number[]; // 시간표 버스 중 아직 기점을 떠나지 않아 실시간에 안 보이는 것
  untrackedMin?: number[]; // 같은 구간의 가지 노선 중 실시간을 못 받은 노선의 시간표 (실시간을 받은 노선이 있을 때만)
  estMin?: number; // ①-2 종점 추정: 종점에서 아직 출발 전인 버스가 이 정류장에 닿는 시각 (terminalEstimateMin, 실시간 위치 기반이라 시간표보다 먼저 씀)
  intervalMin?: number; // ③ 배차 간격 (시간표가 없을 때)
  ttKnown?: boolean; // 이 구간의 모든 가지 노선에 시간표가 있다 → 탈 수 있는 버스가 없으면 오늘 더 없는 것 (배차 간격으로 어림하지 않음, 2026-12-10)
  firstMin?: number; // 오늘 더 없을 때 다음 첫차 시각(자정부터 분)
  rideMin: number;
  src?: [number, string][]; // 위 분 값마다 어느 노선(routeId)의 버스인지: 화면에 실제로 탈 버스 번호 하나만 보여줌
};
export type Candidate = { legs: BusLeg[]; walkAfterMin: number };
export type WaitSource = 'realtime' | 'timetable' | 'estimate' | 'unknown';

// 종점 추정: 종점으로 들어오는 앞 운행 버스가 종점까지 stopsToTerminal 정류장 남았고, 종점에서 우리 정류장까지 stopsFromTerminal 정류장이면
// 지금부터 이 정류장에 닿는 분. 단순화: 종점 회차(대기) 시간은 0으로 보고 정류장당 평균 소요만 씀
export const terminalEstimateMin = (stopsToTerminal: number, stopsFromTerminal: number) => (stopsToTerminal + stopsFromTerminal) * MIN_PER_STOP;

// 목적지 도착까지 지금부터 몇 분인지. 대기를 추정할 수 없으면 null (순위 맨 뒤).
// boards: 구간마다 버스에 타는 시각(지금부터 분), 정류장에 닿는 시각, 그 값을 어떻게 얻었는지 (화면에 환승 버스 도착을 보여줌)
// next = 환승 구간에서 이 버스를 놓치면 다음 버스(지금부터 분). last = 시간표상 오늘 마지막 버스(놓치면 내일)
export type Board = { at: number; atStop: number; how: 'realtime' | 'timetable' | 'interval' | 'estimate'; next?: number; last?: true };
export function arrivalMin(c: Candidate): { min: number; source: WaitSource; boards: Board[] } | null {
  let t = 0;
  const boards: Board[] = [];
  let source: WaitSource = 'realtime';
  for (const [i, leg] of c.legs.entries()) {
    const atStop = t + leg.walkBeforeMin;
    // 환승 버스도 실시간 위치가 있으면 쓴다 (시간표가 낡았거나 빠진 노선: 292번 시간표는 하루 7회인데 실제로 더 다님, 2026-11-01)
    // nextBusesMin이 빈 배열 = 실시간 조회는 됐는데 오는 버스가 없음. 그때 시간표 버스는 이미 지나갔거나 안 다니는 차라 쓰지 않고,
    // 아직 기점을 떠나지 않은 버스(pending)만 쓴다. 예전에는 빈 실시간을 "실시간 없음"으로 봐서 방금 지나간 버스를
    // 시간표로 "3분 뒤 도착"이라고 했다 (292번 남주동, 그 차에 이미 탄 상태, 2026-11-03 사용자 실측)
    const live = leg.nextBusesMin, buses = live ?? [];
    // 환승 버스는 3분 이상 여유가 있어야 탈 수 있다고 본다 (빠듯한 환승은 다음 차로 계산)
    const canBoard = (b: number) => b >= atStop + (i === 0 ? BOARD_MARGIN_MIN : TRANSFER_MARGIN_MIN);
    const bus = buses.find(canBoard);
    // 실시간이 기준이다 (사용자 요청 2026-11-02). 시간표는 실시간에 안 보이는 버스, 곧 아직 기점을 떠나지 않은 버스(pending)에만 쓰고,
    // 실시간 위치를 못 받은 구간에서만 시간표 전체를 쓴다. 환승 구간도 같다.
    const pend = live ? leg.pendingMin?.find(canBoard) : undefined;
    // 환승 구간(i>0)은 시간표 pending이 더 빨라도 실시간 버스가 있으면 실시간 (342→182→301 182가 '19분 뒤 시간표'로 나옴, 2026-11-17)
    // 실시간 버스를 다 못 타면 그 뒤 시간표 버스 (시간표의 출발 순번 어림이 틀려 pending에서 빠진 버스 대비)
    const afterLive = (b: number) => !live || (buses.length > 0 && b > buses[buses.length - 1]);
    const after = leg.timetableMin?.find((b) => canBoard(b) && afterLive(b));
    // 실시간을 못 받은 가지 노선은 그 노선 시간표대로 (조회 칸 밖이라 버스가 안 보였을 뿐 오는 버스를 버리지 않게)
    const loose = live ? leg.untrackedMin?.find(canBoard) : undefined;
    const scheduled = after === undefined ? loose : loose === undefined ? after : Math.min(after, loose);
    // 종점 추정은 시간표보다 정확하다 (실시간 위치로 잰 값). 실시간 버스가 없는 첫 구간에서만 쓴다
    const est = i === 0 && bus === undefined && leg.estMin !== undefined && canBoard(leg.estMin) ? leg.estMin : undefined;
    let board: number;
    let how: Board['how'] = 'timetable';
    if (bus !== undefined && (i > 0 || !(pend !== undefined && pend < bus))) (board = bus), (how = 'realtime');
    else if (est !== undefined) {
      board = est;
      how = 'estimate';
      source = 'estimate';
    } else if (pend !== undefined) {
      board = pend;
      source = 'timetable';
    } else if (scheduled !== undefined) {
      board = scheduled;
      if (i === 0) source = 'timetable';
    } else if (leg.intervalMin && !leg.ttKnown) {
      // 단순화: 시간표가 없는 노선은 배차 간격의 절반을 대기로 씀
      // 시간표가 있는데 탈 버스가 없으면 오늘 운행이 끝난 것이다. 예전에는 여기서도 배차 간격 절반(47분)을 대기로 써서
      // 마지막 793을 놓친 사람에게 "약 47분 뒤 배차 어림"이라고 했다 (2026-12-10)
      board = atStop + leg.intervalMin / 2;
      how = 'interval';
      if (i === 0) source = 'timetable';
    } else return null;
    if (i > 0 && source === 'realtime') source = 'timetable';
    // 환승: 이 버스를 놓치면 다음 버스. 가지 노선이 같은 운행을 따로 적은 시각(SAME_TRIP_MIN 안)은 같은 버스라 건너뛴다
    let tail: Pick<Board, 'next' | 'last'> = {};
    if (i > 0 && how !== 'interval') {
      const pool = [...buses, ...(live ? leg.pendingMin ?? [] : []), ...(leg.timetableMin ?? []).filter(afterLive), ...(live ? leg.untrackedMin ?? [] : [])];
      const next = pool.filter((b) => b > board + SAME_TRIP_MIN).sort((a, b) => a - b)[0];
      tail = next !== undefined ? { next } : leg.ttKnown ? { last: true } : {};
    }
    boards.push({ at: board, atStop, how, ...tail });
    t = board + leg.rideMin;
  }
  return { min: t + c.walkAfterMin, source, boards };
}

// "지금 + 분"을 KST 시:분으로. 서버(UTC)에서도 같은 값이 나온다.
export function kstClock(now: Date, plusMin = 0): string {
  return new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .format(new Date(now.getTime() + plusMin * 60_000));
}

// 화면용 12시간 표기: "10:51 PM"
export function kstClock12(now: Date, plusMin = 0): string {
  return new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Seoul', hour: 'numeric', minute: '2-digit', hour12: true })
    .format(new Date(now.getTime() + plusMin * 60_000));
}
