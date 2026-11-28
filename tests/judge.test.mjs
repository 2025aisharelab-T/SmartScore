import test from 'node:test';
import assert from 'node:assert/strict';
import '../js/judge.js';
const J = globalThis.SSJudge;

export const criteria = [
  { id: 'c1', name: '항목1', maxScore: 60, rubric: { su: 60, woo: 54 } },
  { id: 'c2', name: '항목2', maxScore: 40, rubric: { su: 40, woo: 36 } }
];
const rec = (over = {}) => ({ items: { c1: 54, c2: 40 }, writtenTotal: 94, totalBlank: false, unreviewed: {}, confirmed: false, ...over });

test('합계가 맞는 기계 판독값은 valid', () => {
  assert.equal(J.evaluateScoreStatus(rec({ unreviewed: { c1: 'ai' } }), criteria).statusType, 'valid');
});

test('AI 대조 불일치는 합계가 맞아도 확인 필요', () => {
  const st = J.evaluateScoreStatus(rec({ unreviewed: { __ai: 'fix' } }), criteria);
  assert.equal(st.statusType, 'unconfirmed');
  assert.equal(st.isValid, false);
});

test('사람이 확인하면 AI 대조 표시가 있어도 통과', () => {
  assert.equal(J.evaluateScoreStatus(rec({ unreviewed: { __ai: 'fix' }, confirmed: true }), criteria).isValid, true);
});

test('등급과 점수가 어긋나면 확인 후에도 grade 상태', () => {
  const st = J.evaluateScoreStatus(rec({ grades: { c1: 'su' }, confirmed: true }), criteria);
  assert.equal(st.statusType, 'grade');
  assert.deepEqual(st.gradeItems, ['항목1']);
});

test('예외 승인은 합계 불일치를 통과시키고, 값이 바뀌면 풀린다', () => {
  const s = rec({ writtenTotal: 95, confirmed: true });
  s.exception = { reason: '위원 합산 실수', at: 1, snapshot: J.snapshot(s, criteria) };
  let st = J.evaluateScoreStatus(s, criteria);
  assert.equal(st.isValid, true);
  assert.equal(st.exceptionApplied, true);
  assert.equal(st.sumDiffers, true);
  assert.equal(st.calculatedSum, 94);
  s.items.c1 = 60;
  assert.equal(J.evaluateScoreStatus(s, criteria).isValid, false);
});

test('확인하지 않은 열의 예외 승인은 무효', () => {
  const s = rec({ writtenTotal: 95 });
  s.exception = { reason: 'x', at: 1, snapshot: J.snapshot(s, criteria) };
  assert.equal(J.evaluateScoreStatus(s, criteria).isValid, false);
});

test('빈칸과 배점 초과는 예외 승인할 수 없다', () => {
  for (const items of [{ c1: '', c2: 40 }, { c1: 70, c2: 40 }]) {
    const s = rec({ items, confirmed: true });
    s.exception = { reason: 'x', at: 1, snapshot: J.snapshot(s, criteria) };
    assert.equal(J.evaluateScoreStatus(s, criteria).isValid, false);
  }
});

const vendors = [{ id: 'v1', code: '①' }, { id: 'v2', code: '②' }];

test('열 순서가 바뀌어도 기호로 연결', () => {
  const m = J.matchColumns(vendors, [{ code: '②', n: 2 }, { code: ' ① ', n: 1 }]);
  assert.deepEqual(m.map(x => [x.data.n, x.matched]), [[1, true], [2, true]]);
});

test('기호가 없으면 순서값은 주되 matched=false', () => {
  const m = J.matchColumns(vendors, [{ code: null, n: 1 }, { code: '②', n: 2 }]);
  assert.deepEqual([m[0].matched, m[0].issue, m[0].data.n], [false, 'missing', 1]);
  assert.equal(m[1].matched, true);
});

test('기호가 중복이면 matched=false', () => {
  const m = J.matchColumns(vendors, [{ code: '①' }, { code: '①' }]);
  assert.deepEqual([m[0].matched, m[0].issue], [false, 'duplicate']);
});

test('다른 제안사 기호가 붙은 열은 순서로 가져오지 않는다', () => {
  const m = J.matchColumns(vendors, [{ code: '②' }]);
  assert.equal(m[0].data, null);
});

const cell = (raw, grade, number) => ({ raw, grade, number });
export const goodCol = code => ({ code, cells: [cell('우 54', '우', 54), cell('수 40', '수', 40)], total: { raw: '94', number: 94 } });
export const sheet = (...cols) => ({ name: '가나다', vendors: cols.length ? cols : [goodCol('①'), goodCol('②')] });
const judge1 = col => J.judgeReading(sheet(col, goodCol('②')), criteria, vendors)[0];
const codes = c => c.reasons.map(r => r.code);

test('parseRaw: 등급·숫자·띄어 쓴 소수점', () => {
  assert.deepEqual(J.parseRaw('우 22. 5'), { grade: 'woo', number: 22.5, ambiguous: false });
  assert.deepEqual(J.parseRaw('수(20)'), { grade: 'su', number: 20, ambiguous: false });
  assert.deepEqual(J.parseRaw('우'), { grade: 'woo', number: null, ambiguous: false });
  assert.equal(J.parseRaw('18 20').ambiguous, true);
});

test('모든 조건을 만족하면 통과', () => {
  const c = judge1(goodCol('①'));
  assert.equal(c.pass, true);
  assert.deepEqual(c.items, { c1: 54, c2: 40 });
  assert.equal(c.writtenTotal, 94);
});

test('열 기호가 없으면 값은 채우되 통과 못 함', () => {
  const c = judge1(goodCol(null));
  assert.equal(c.pass, false);
  assert.ok(codes(c).includes('column'));
  assert.equal(c.items.c1, 54);
});

test('빈 칸·빈 총점은 incomplete', () => {
  const col = goodCol('①');
  col.cells[0] = cell(null, null, null);
  col.total = { raw: null, number: null };
  const c = judge1(col);
  assert.deepEqual(c.reasons.filter(r => r.code === 'incomplete').map(r => r.key), ['c1', '__total']);
  assert.equal(c.totalBlank, true);
});

test('등급만 있으면 환산값을 보여주되 통과 못 함', () => {
  const col = goodCol('①'); col.cells[0] = cell('우', '우', 54);
  const c = judge1(col);
  assert.equal(c.items.c1, 54);
  assert.ok(codes(c).includes('grade'));
});

test('원문·등급·숫자가 어긋나면 grade', () => {
  for (const bad of [cell('우 54', '수', 54), cell('우 54', '우', 60), cell('수 54', '수', 54), cell('54', null, 54)]) {
    const col = goodCol('①'); col.cells[0] = bad;
    assert.ok(codes(judge1(col)).includes('grade'), JSON.stringify(bad));
  }
});

test('수/우 값이 아닌 점수는 range, 값은 바꾸지 않는다', () => {
  const col = goodCol('①'); col.cells[0] = cell('우 540', '우', 540);
  const c = judge1(col);
  assert.ok(codes(c).includes('range'));
  assert.equal(c.items.c1, 540);
  assert.ok(c.suggestions.some(t => t.includes('54')));
});

test('합계가 다르면 sum, 총점을 고치지 않는다', () => {
  const col = goodCol('①'); col.total = { raw: '100', number: 100 };
  const c = judge1(col);
  assert.deepEqual(codes(c), ['sum']);
  assert.equal(c.writtenTotal, 100);
});

test('수/우 규칙이 없는 항목이 있으면 합계가 맞아도 norubric', () => {
  const free = [criteria[0], { id: 'c2', name: '항목2', maxScore: 40 }];
  const c = J.judgeReading(sheet(), free, vendors)[0];
  assert.deepEqual(codes(c), ['norubric']);
});

test('AI 등급·숫자가 없거나 올바르지 않으면 원문이 맞아도 통과 못 함', () => {
  for (const bad of [
    { raw: '우 54', grade: '우', number: null },
    { raw: '우 54', grade: null, number: 54 },
    { raw: '우 54', grade: null, number: null },
    { raw: '우 54', grade: '미', number: 54 },
    { raw: '우 54', grade: '우', number: '54?' }
  ]) {
    const col = goodCol('①'); col.cells[0] = { ...bad };
    const c = judge1(col);
    assert.equal(c.pass, false, JSON.stringify(bad));
    assert.ok(codes(c).includes('grade'), JSON.stringify(bad));
  }
});

test('총점 AI 숫자가 없거나 원문이 모호하면 통과 못 함', () => {
  for (const total of [{ raw: '94', number: null }, { raw: '우 94', number: 94 }, { raw: '94 (100)', number: 94 }]) {
    const col = goodCol('①'); col.total = total;
    const c = judge1(col);
    assert.equal(c.pass, false, JSON.stringify(total));
    assert.ok(c.reasons.some(r => r.code === 'grade' && r.key === J.TOTAL), JSON.stringify(total));
  }
});

test('parseRaw: 허용되지 않은 부가 내용이 있으면 ambiguous, 정상 형태는 아님', () => {
  for (const t of ['우(54) 51', '우(54)(51)', '우 51(54)', '우 54?', '우 -54', '수 20, 18', '1,000', '100 (94)']) {
    assert.equal(J.parseRaw(t).ambiguous, true, t);
  }
  for (const t of ['우 22. 5', '22,5', '수(20)', '우', '우 54점', '18 우', '94', '', '  ']) {
    assert.equal(J.parseRaw(t).ambiguous, false, t);
  }
});

test('기호가 빈 제안사는 기호 없는 행과 맞춰도 matched가 아니다', () => {
  const m = J.matchColumns([{ id: 'v1', code: '' }, { id: 'v2', code: '②' }], [{ code: null, n: 1 }, { code: '②', n: 2 }]);
  assert.equal(m[0].matched, false);
  assert.equal(m[1].matched, true);
});

test('같은 기호의 제안사가 둘이면 열이 하나여도 통과 못 함', () => {
  const dupVendors = [{ id: 'v1', code: '①' }, { id: 'v2', code: '①' }];
  const m = J.matchColumns(dupVendors, [{ code: '①' }]);
  assert.deepEqual(m.map(x => [x.matched, x.issue]), [[false, 'duplicate'], [false, 'duplicate']]);
  const cols = J.judgeReading(sheet(goodCol('①')), criteria, dupVendors);
  assert.deepEqual(cols.map(c => c.pass), [false, false]);
});

test('점수 칸 수가 평가 항목 수와 다르면 column', () => {
  const col = goodCol('①'); col.cells.push(cell('우 1', '우', 1));
  const c = judge1(col);
  assert.equal(c.pass, false);
  assert.ok(codes(c).includes('column'));
});

const reader = (...answers) => { let n = 0; const f = async (...args) => { assert.equal(args.length, 0); const a = answers[n++]; if (a instanceof Error) throw a; return structuredClone(a); }; f.calls = () => n; return f; };
const badSum = () => { const c = goodCol('①'); c.total = { raw: '100', number: 100 }; return c; };

test('모두 통과하면 재판독하지 않는다 (성명 누락 포함)', async () => {
  const first = sheet(); first.name = null;
  const read = reader(first);
  const r = await J.runSheetReading(read, criteria, vendors);
  assert.equal(read.calls(), 1);
  assert.equal(r.columns.every(c => c.pass), true);
});

test('재판독이 같으면 확인 필요 + 안내문', async () => {
  const r = await J.runSheetReading(reader(sheet(badSum(), goodCol('②')), sheet(badSum(), goodCol('②'))), criteria, vendors);
  assert.equal(r.columns[0].pass, false);
  assert.equal(r.columns[0].note, '두 번 동일하게 판독됨. 원본의 기재 오류인지 확인');
  assert.equal(r.columns[1].pass, true);
});

test('재판독이 달라지면 통과해도 채택하지 않고 두 값을 남긴다', async () => {
  const r = await J.runSheetReading(reader(sheet(badSum(), goodCol('②')), sheet()), criteria, vendors);
  assert.equal(r.columns[0].pass, false);
  assert.equal(r.columns[0].writtenTotal, 100);
  assert.deepEqual(r.columns[0].diffs.__total, [100, 94]);
});

test('통과했던 열이 재판독에서 달라지면 확인 대상', async () => {
  const changed = goodCol('②'); changed.cells[0] = cell('수 60', '수', 60); changed.total = { raw: '100', number: 100 };
  const r = await J.runSheetReading(reader(sheet(badSum(), goodCol('②')), sheet(badSum(), changed)), criteria, vendors);
  assert.equal(r.columns[1].pass, false);
  assert.equal(r.columns[1].items.c1, 54);
  assert.deepEqual(r.columns[1].diffs.c1, [54, 60]);
  assert.ok(r.columns[1].reasons.some(x => x.code === 'reread-diff' && x.key === 'c1'));
});

test('재판독 호출 실패는 첫 결과를 보존하고 이유를 남긴다', async () => {
  const r = await J.runSheetReading(reader(sheet(badSum(), goodCol('②')), new Error('한도 초과')), criteria, vendors);
  assert.equal(r.columns[0].writtenTotal, 100);
  assert.match(r.columns[0].note, /재판독 실패: 한도 초과/);
  assert.equal(r.rereadError, '한도 초과');
});

test('norubric 만으로는 재판독하지 않는다', async () => {
  const read = reader(sheet());
  await J.runSheetReading(read, [criteria[0], { id: 'c2', name: '항목2', maxScore: 40 }], vendors);
  assert.equal(read.calls(), 1);
});

test('제안사 열이 없으면 format 오류', async () => {
  await assert.rejects(J.runSheetReading(reader({ vendors: [] }), criteria, vendors), e => e.kind === 'format');
});

const criteriaFree = [criteria[0], { id: 'c2', name: '항목2', maxScore: 40 }];

test('A: 통과했던 열도 재판독에서 ② 기호가 중복이면 통과시키지 않는다', async () => {
  const second = { name: '가나다', vendors: [goodCol('①'), goodCol('②'), goodCol('②')] };
  const r = await J.runSheetReading(reader(sheet(badSum(), goodCol('②')), second), criteria, vendors);
  assert.equal(r.columns[1].pass, false);
  assert.ok(r.columns[1].reasons.some(x => x.code === 'reread-diff' && x.key === null));
  assert.equal(r.columns[1].note, '재판독에서 이 열을 확인할 수 없습니다');
  assert.equal(r.columns[1].items.c1, 54);
});

test('A: 재판독에서 ② 열을 찾지 못하면 통과했던 열도 통과시키지 않는다', async () => {
  const second = { name: '가나다', vendors: [goodCol('①'), goodCol('③')] };
  const r = await J.runSheetReading(reader(sheet(badSum(), goodCol('②')), second), criteria, vendors);
  assert.equal(r.columns[1].pass, false);
  assert.ok(r.columns[1].reasons.some(x => x.code === 'reread-diff'));
  assert.equal(r.columns[1].note, '재판독에서 이 열을 확인할 수 없습니다');
});

test('A: 같은 숫자라도 재판독 등급이 다르면 통과 취소하고 두 원문을 보인다', async () => {
  const changed = goodCol('②'); changed.cells[0] = cell('수 54', '수', 54);
  const r = await J.runSheetReading(reader(sheet(badSum(), goodCol('②')), sheet(badSum(), changed)), criteria, vendors);
  assert.equal(r.columns[1].pass, false);
  assert.ok(r.columns[1].reasons.some(x => x.code === 'reread-diff' && x.key === 'c1' && x.msg.includes('우 54') && x.msg.includes('수 54')));
  assert.deepEqual(r.columns[1].diffs, {});
  assert.equal(r.columns[1].note, '재판독에서 이 열을 확인할 수 없습니다');
});

test('B: 실패 열이 등급만 달라도 두 번 동일하다고 하지 않는다', async () => {
  const changed = badSum(); changed.cells[0] = cell('수 54', '수', 54);
  const r = await J.runSheetReading(reader(sheet(badSum(), goodCol('②')), sheet(changed, goodCol('②'))), criteria, vendors);
  assert.equal(r.columns[0].pass, false);
  assert.equal(r.columns[0].note, '재판독 결과가 첫 판독과 다릅니다');
});

test('C: 재판독 응답이 비었거나 형식이 틀리면 재판독 실패로 처리하고 통과 열은 유지', async () => {
  for (const bad of [null, {}, { vendors: [] }, { vendors: 'x' }]) {
    const r = await J.runSheetReading(reader(sheet(badSum(), goodCol('②')), bad), criteria, vendors);
    assert.ok(r.rereadError.length > 0, JSON.stringify(bad));
    assert.equal(r.columns[0].pass, false);
    assert.match(r.columns[0].note, /재판독 실패/);
    assert.equal(r.columns[1].pass, true);
    assert.equal(r.columns[1].note, '', JSON.stringify(bad));
  }
});

test('B: 재판독에서 변하지 않은 norubric 열에는 안내문을 붙이지 않는다', async () => {
  const r = await J.runSheetReading(reader(sheet(badSum(), goodCol('②')), sheet(badSum(), goodCol('②'))), criteriaFree, vendors);
  assert.deepEqual(r.columns[1].reasons.map(x => x.code), ['norubric']);
  assert.equal(r.columns[1].note, '');
});

test('B: 공백만 다른 원문은 같은 판독으로 본다', async () => {
  const spaced = badSum(); spaced.cells[0] = cell('우  54', '우', 54); spaced.cells[1] = cell('수  40', '수', 40); spaced.total = { raw: ' 100 ', number: 100 };
  const r = await J.runSheetReading(reader(sheet(badSum(), goodCol('②')), sheet(spaced, goodCol('②'))), criteria, vendors);
  assert.equal(r.columns[0].note, '두 번 동일하게 판독됨. 원본의 기재 오류인지 확인');
});

test('A: 첫 판독 실패 열에서 재판독에만 나타난 등급 충돌도 사유로 남긴다', async () => {
  const first = goodCol('①'); first.cells[0] = cell('우 54', '수', 54);
  const second = goodCol('①'); second.cells[0] = cell('우 54', '수', 54); second.cells[1] = cell('수 40', '우', 40);
  const r = await J.runSheetReading(reader(sheet(first, goodCol('②')), sheet(second, goodCol('②'))), criteria, vendors);
  assert.equal(r.columns[0].pass, false);
  assert.ok(r.columns[0].reasons.some(x => x.code === 'reread-diff' && x.key === 'c2'));
  assert.equal(r.columns[0].note, '재판독 결과가 첫 판독과 다릅니다');
});

test('A: 첫 판독 실패 열이 재판독에서 기호 중복으로 추정되면 열 전체 사유를 남긴다', async () => {
  const first = goodCol('①'); first.cells[0] = cell('우 54', '수', 54);
  const second = { name: '가나다', vendors: [goodCol('①'), goodCol('①'), goodCol('②')] };
  const r = await J.runSheetReading(reader(sheet(first, goodCol('②')), second), criteria, vendors);
  assert.equal(r.columns[0].pass, false);
  assert.ok(r.columns[0].reasons.some(x => x.code === 'reread-diff' && x.key === null && x.msg.includes('두 개 이상')));
  assert.ok(r.columns[0].reasons.some(x => x.code === 'grade' && x.key === 'c1'));
});

const person = (id, over = {}) => ({ id, hasImage: true, realName: '가나다', nameConfirmed: true, ...over });
const okRec = () => rec();
const state = (evaluators, scores) => ({ evaluators, scores, vendors: [vendors[0]], criteria });
const types = s => J.collectBlockers(s).map(b => b.type);

test('모두 확인되면 차단 없음', () => {
  assert.deepEqual(types(state([person('a')], { a: { v1: okRec() } })), []);
});

test('차단 사유: 미등록·성명 미확인·합계란 공란·판독 실패', () => {
  assert.deepEqual(types(state([person('a', { hasImage: false })], {})), ['unregistered']);
  assert.deepEqual(types(state([person('a', { nameConfirmed: false })], { a: { v1: okRec() } })), ['name']);
  assert.deepEqual(types(state([person('a')], { a: { v1: rec({ writtenTotal: '', totalBlank: true }) } })), ['totalBlank']);
  assert.deepEqual(types(state([person('a', { batch: { state: 'failed' } })], { a: { v1: okRec() } })), ['unread']);
});

test('직접 입력 후 확인하면 판독 실패 차단이 풀린다', () => {
  assert.deepEqual(types(state([person('a', { batch: { state: 'failed' } })], { a: { v1: rec({ confirmed: true }) } })), []);
});

test('제외한 위원은 차단하지 않지만 전원 제외는 차단', () => {
  const out = person('b', { hasImage: false, excluded: { reason: '불참' } });
  assert.deepEqual(types(state([person('a'), out], { a: { v1: okRec() } })), []);
  assert.deepEqual(types(state([out], {})), ['noEvaluator']);
});

test('예외 승인은 확인한 합계 불일치 열에만', () => {
  const s = rec({ writtenTotal: 95 });
  assert.equal(J.approveException(s, criteria, '합산 실수'), false);
  J.confirmColumn(s);
  assert.equal(J.approveException(s, criteria, '  '), false);
  assert.equal(J.approveException(s, criteria, '합산 실수'), true);
  assert.equal(J.evaluateScoreStatus(s, criteria).isValid, true);
});

test('빈칸·배점 초과 열은 확인할 수 없다', () => {
  assert.equal(J.canConfirmColumn(rec({ items: { c1: '', c2: 40 } }), criteria), false);
  assert.equal(J.canConfirmColumn(rec({ items: { c1: 70, c2: 40 } }), criteria), false);
  assert.equal(J.canConfirmColumn(rec({ writtenTotal: 95 }), criteria), true);
});

test('특정 칸 사유만 있으면 칸 단위, 모두 처리해야 열 확인', () => {
  const s = rec({ unreviewed: { __ai: 'fix' }, review: { reasons: [{ code: 'reread-diff', key: 'c1' }, { code: 'reread-diff', key: 'c2' }], diffs: {}, done: {} } });
  const st = state([person('a')], { a: { v1: s } });
  assert.deepEqual(J.buildReviewQueue(st).map(q => q.key), ['c1', 'c2']);
  assert.equal(J.resolveReviewItem(s, criteria, 'c1'), false);
  assert.equal(s.confirmed, false);
  assert.deepEqual(J.buildReviewQueue(st).map(q => q.key), ['c2']);
  assert.equal(J.resolveReviewItem(s, criteria, 'c2'), true);
  assert.deepEqual(J.buildReviewQueue(st), []);
});

test('합계 불일치처럼 칸을 특정할 수 없으면 열 전체', () => {
  const s = rec({ writtenTotal: 95, unreviewed: { __ai: 'fix' }, review: { reasons: [{ code: 'sum', key: null }, { code: 'reread-diff', key: 'c1' }], diffs: {}, done: {} } });
  assert.deepEqual(J.buildReviewQueue(state([person('a')], { a: { v1: s } })).map(q => q.key), [null]);
});

test('판독 대기 중인 칸은 검수 목록에 넣지 않는다', () => {
  assert.deepEqual(J.buildReviewQueue(state([person('a', { batch: { state: 'queued' } })], { a: { v1: rec() } })), []);
});

test('D1: 검수 사유가 키 없는 사유로 바뀌었으면 옛 칸 키로는 확인되지 않고 아무것도 바뀌지 않는다', () => {
  const s = rec({ unreviewed: { __ai: 'fix' } });
  s.review = { reasons: [{ code: 'ai-diff', key: null }], diffs: {}, done: {} };
  const before = structuredClone(s.review);
  assert.equal(J.resolveReviewItem(s, criteria, 'c1'), false);
  assert.equal(s.confirmed, false);
  assert.deepEqual(s.review, before);
  assert.ok(J.collectBlockers(state([person('a')], { a: { v1: s } })).length > 0);
});

test('D1: 키 없는 사유와 키 있는 사유가 섞여 있으면 키로 확인하지 않는다', () => {
  const s = rec({ review: { reasons: [{ code: 'sum', key: null }, { code: 'grade', key: 'c1' }], diffs: {}, done: {} } });
  const before = structuredClone(s.review);
  assert.equal(J.resolveReviewItem(s, criteria, 'c1'), false);
  assert.equal(s.confirmed, false);
  assert.deepEqual(s.review, before);
});

test('D1: 사유 목록에 없는 키로는 확인하지 않고 아무것도 바꾸지 않는다', () => {
  const s = rec({ review: { reasons: [{ code: 'reread-diff', key: 'c1' }], diffs: {}, done: {} } });
  const before = structuredClone(s.review);
  assert.equal(J.resolveReviewItem(s, criteria, 'c2'), false);
  assert.equal(s.confirmed, false);
  assert.deepEqual(s.review, before);
  const none = rec();
  assert.equal(J.resolveReviewItem(none, criteria, 'c1'), false);
  assert.equal(none.review, undefined);
});

test('D2: 합계란이 공란인 열은 칸별로 나누지 않고 열 전체 하나로 올린다', () => {
  const s = rec({ writtenTotal: '', totalBlank: true, unreviewed: { __ai: 'fix' }, review: { reasons: [{ code: 'incomplete', key: '__total' }], diffs: {}, done: {} } });
  assert.deepEqual(J.buildReviewQueue(state([person('a')], { a: { v1: s } })).map(q => q.key), [null]);
});

test('D3: 판독 대기 중이어도 사람이 편집한 열은 목록에 올린다', () => {
  const q = J.buildReviewQueue(state([person('a', { batch: { state: 'queued' } })], { a: { v1: rec({ edited: true }) } }));
  assert.deepEqual(q.map(x => x.key), [null]);
});

test('D3: 판독 대기 중이어도 확인된 불일치 열은 목록에 올라 예외 승인을 할 수 있다', () => {
  const q = J.buildReviewQueue(state([person('a', { batch: { state: 'reading' } })], { a: { v1: rec({ writtenTotal: 95, confirmed: true }) } }));
  assert.deepEqual(q.map(x => x.key), [null]);
});

const keyed = (over = {}, keys = ['c1']) => rec({ unreviewed: { c1: 'ai', c2: 'ai', __ai: 'fix' }, review: { reasons: keys.map(key => ({ code: 'reread-diff', key })), diffs: {}, done: {} }, ...over });
// 칸 처리 표시만 남고, 열은 확인되지 않은 채 열 전체 항목이 된다
const assertWholeColumnLeft = (s, crit = criteria) => {
  const unreviewed = structuredClone(s.unreviewed);
  assert.equal(J.resolveReviewItem(s, crit, 'c1'), false);
  assert.deepEqual(s.review.done, { c1: true });
  assert.equal(s.confirmed, false);
  assert.equal(s.confirmedAt, undefined);
  assert.deepEqual(s.unreviewed, unreviewed);
  assert.deepEqual(J.buildReviewQueue({ ...state([person('a')], { a: { v1: s } }), criteria: crit }).map(q => q.key), [null]);
};

test('마지막 의심 칸 처리로 합계가 어긋나면 열을 확인하지 않는다', () => {
  const crit = [{ id: 'c1', name: '항목1', maxScore: 20 }, { id: 'c2', name: '항목2', maxScore: 20 }];
  const s = keyed({ items: { c1: 12, c2: 20 }, writtenTotal: 30 });
  assertWholeColumnLeft(s, crit);
  assert.equal(J.approveException(s, crit, '사유'), false);
  assert.equal(J.resolveReviewItem(s, crit, null), true);
});

test('마지막 의심 칸 처리 후 등급과 점수가 다르면 열을 확인하지 않는다', () => {
  assertWholeColumnLeft(keyed({ items: { c1: 54, c2: 40 }, writtenTotal: 94, grades: { c1: 'su' } }));
});

test('마지막 의심 칸 처리 후 0점이 있으면 열을 확인하지 않는다', () => {
  assertWholeColumnLeft(keyed({ items: { c1: 0, c2: 40 }, writtenTotal: 40 }));
});

test('마지막 의심 칸 처리 후 합계란이 공란이면 열을 확인하지 않는다', () => {
  assertWholeColumnLeft(keyed({ writtenTotal: '', totalBlank: true }));
});

test('마지막 의심 칸 처리 후 합계로 대조되는 열은 확인한다', () => {
  const s = keyed({}, ['c1', 'c2']);
  assert.equal(J.resolveReviewItem(s, criteria, 'c1'), false);
  assert.equal(J.resolveReviewItem(s, criteria, 'c2'), true);
  assert.equal(s.confirmed, true);
  assert.deepEqual(s.unreviewed, {});
});

// ---- 판독별 등급 보관과 선택 ----
const gradeDiffSecond = (raw, grade, number) => { const c = goodCol('②'); c.cells[0] = cell(raw, grade, number); return c; };

test('재판독에서 값이 달라진 칸은 두 판독의 등급을 함께 남긴다', async () => {
  const r = await J.runSheetReading(reader(sheet(badSum(), goodCol('②')), sheet(badSum(), gradeDiffSecond('수 60', '수', 60))), criteria, vendors);
  assert.deepEqual(r.columns[1].diffs.c1, [54, 60]);
  assert.deepEqual(r.columns[1].diffGrades.c1, ['woo', 'su']);
  assert.equal(r.columns[1].grades.c1, 'woo');
  assert.equal('c2' in r.columns[1].diffGrades, false);
});

test('숫자가 같고 등급만 달라도 두 등급을 남긴다 (숫자 diff 는 만들지 않는다)', async () => {
  const r = await J.runSheetReading(reader(sheet(badSum(), goodCol('②')), sheet(badSum(), gradeDiffSecond('수 54', '수', 54))), criteria, vendors);
  assert.deepEqual(r.columns[1].diffs, {});
  assert.deepEqual(r.columns[1].diffGrades.c1, ['woo', 'su']);
});

test('원문에 등급과 숫자가 함께 있지 않은 판독의 등급은 null', async () => {
  for (const [raw, grade, number] of [['60', '수', 60], ['수', '수', 60], ['60', null, 60], ['수 60', '우', 60]]) {
    const r = await J.runSheetReading(reader(sheet(badSum(), goodCol('②')), sheet(badSum(), gradeDiffSecond(raw, grade, number))), criteria, vendors);
    assert.deepEqual(r.columns[1].diffGrades.c1, ['woo', null], raw);
  }
});

const graded = (diffGrades) => rec({ grades: { c1: 'woo' }, review: { reasons: [], diffs: { c1: [54, 60] }, diffGrades, done: {} } });

test('고른 판독의 등급으로 바꾼다', () => {
  const s = graded({ c1: ['woo', 'su'] });
  assert.equal(J.applyReadingGrade(s, 'c1', 1), true);
  assert.equal(s.grades.c1, 'su');
  assert.equal(J.applyReadingGrade(s, 'c1', 1), false);
  assert.equal(J.applyReadingGrade(s, 'c1', 0), true);
  assert.equal(s.grades.c1, 'woo');
});

test('고른 판독에 등급이 없으면 저장된 등급을 지운다', () => {
  const s = graded({ c1: ['woo', null] });
  assert.equal(J.applyReadingGrade(s, 'c1', 1), true);
  assert.equal('c1' in s.grades, false);
  assert.equal(J.applyReadingGrade(s, 'c1', 0), true);
  assert.equal(s.grades.c1, 'woo');
});

test('등급 기록이 없는 이전 데이터나 판독 선택이 아닌 값은 등급을 건드리지 않는다', () => {
  for (const [s, key, which] of [[graded(undefined), 'c1', 1], [graded({}), 'c1', 1], [graded({ c1: ['woo', 'su'] }), 'c1', -1],
    [graded({ c1: ['woo', 'su'] }), '__total', 1], [rec({ grades: { c1: 'woo' } }), 'c1', 1]]) {
    assert.equal(J.applyReadingGrade(s, key, which), false);
    assert.deepEqual(s.grades, { c1: 'woo' });
  }
});

test('grades 가 없는 기록에도 고른 판독의 등급을 넣는다', () => {
  const s = rec({ review: { reasons: [], diffs: {}, diffGrades: { c1: [null, 'su'] }, done: {} } });
  assert.equal(J.applyReadingGrade(s, 'c1', 1), true);
  assert.deepEqual(s.grades, { c1: 'su' });
});

// ---- 원본 확인이 남은 열 ----
test('원본 확인이 남은 이유: 판독 실패 시트, 합계란 공란', () => {
  const failed = { batch: { state: 'failed' } };
  const why = (ev, s) => J.uncheckedReason(ev, s, J.evaluateScoreStatus(s, criteria));
  assert.equal(why(failed, rec()), 'unread');
  // 합계란 공란은 그 자체가 오류 상태이므로 '값에는 오류가 없는' 사유에 포함하지 않는다.
  assert.equal(why(failed, rec({ writtenTotal: '', totalBlank: true })), '');
  assert.equal(why({}, rec({ writtenTotal: '', totalBlank: true })), '');
  assert.equal(why(failed, rec({ confirmed: true })), '');
  assert.equal(why({}, rec()), '');
  assert.equal(why({ batch: { state: 'check' } }, rec()), '');
  assert.equal(why(null, rec()), '');
  assert.equal(why(failed, rec({ writtenTotal: 95 })), '');          // 이미 오류로 표시되는 열
  assert.equal(why(failed, undefined), '');
});

test('확인 전 합계란 공란은 오류, 합산값은 예시로만 제공하고 총점은 채우지 않는다', () => {
  const s = rec({ writtenTotal: '', totalBlank: true });
  const st = J.evaluateScoreStatus(s, criteria);
  assert.equal(st.isValid, false);
  assert.equal(st.statusType, 'totalBlank');
  assert.equal(st.statusLabel, '오류 (합계란 공란)');
  assert.equal(st.calculatedSum, 94);
  assert.equal(s.writtenTotal, '');
});

test('원본과 합산 예시값을 확인하면 해결되고 일반 검수완료와 구분된다', () => {
  const s = rec({ writtenTotal: '', totalBlank: true });
  assert.equal(J.canConfirmColumn(s, criteria), true);
  J.confirmColumn(s);
  const st = J.evaluateScoreStatus(s, criteria);
  assert.equal(st.isValid, true);
  assert.equal(st.statusLabel, '합산값 확인 (합계란 공란)');
  assert.equal(s.writtenTotal, '');
});

// ---- Step 3 일괄 확인 대상 ----
const blankRec = (over = {}) => rec({ writtenTotal: '', totalBlank: true, ...over });
const aiRec = (reasons, over = {}, note = '') => blankRec({ unreviewed: { __ai: 'fix' }, review: { reasons, diffs: {}, done: {}, note }, ...over });
const onlyBlank = [{ code: 'incomplete', key: '__total' }];
const planOf = (s, ev = {}) => J.bulkConfirmPlan(state([person('a', ev)], { a: { v1: s } }));
const included = (s, ev) => planOf(s, ev).targets.length === 1;
const skippedWhy = (s, ev) => planOf(s, ev).skipped.map(x => x.why);

test('일괄 확인: 합계란 공란과 단순 확인필요는 포함', () => {
  assert.equal(included(blankRec()), true);
  assert.equal(included(rec({ writtenTotal: 94, unreviewed: { __ai: 'fix' }, review: { reasons: onlyBlank, diffs: {}, done: {} } })), false);
  assert.equal(included(aiRec(onlyBlank)), true);
  // 수/우 규칙이 없는 양식: AI의 의심이 아니라 사람 확인만 필요하다.
  const noRubric = [{ code: 'norubric', key: null }];
  assert.equal(included(rec({ unreviewed: { __ai: 'fix' }, review: { reasons: noRubric, diffs: {}, done: {} } })), true);
  assert.equal(included(aiRec([...onlyBlank, ...noRubric])), true);
  assert.equal(included(aiRec(onlyBlank, {}, '두 번 동일하게 판독됨. 원본의 기재 오류인지 확인')), true);
});

test('일괄 확인: AI가 의심한 열과 앱 추정값은 제외', () => {
  const suspects = [
    aiRec([...onlyBlank, { code: 'grade', key: 'c1' }]),
    aiRec([...onlyBlank, { code: 'reread-diff', key: 'c1' }]),
    aiRec([...onlyBlank, { code: 'column', key: null }]),
    aiRec([{ code: 'ai-diff', key: null }]),
    aiRec([]),
    aiRec(onlyBlank, {}, '재판독 실패: 한도 초과'),
    blankRec({ unreviewed: { __ai: 'fix' } }),
    blankRec({ unreviewed: { c1: 'fix' } })
  ];
  for (const s of suspects) assert.deepEqual(skippedWhy(s), ['suspect'], JSON.stringify(s));
});

test('일괄 확인: 0점·판독 실패·오류 열은 제외하고 사유를 알려준다', () => {
  assert.deepEqual(skippedWhy(blankRec({ items: { c1: 0, c2: 40 } })), ['zero']);
  assert.deepEqual(skippedWhy(blankRec(), { batch: { state: 'failed' } }), ['unread']);
  for (const state of ['queued', 'reading']) assert.deepEqual(skippedWhy(blankRec(), { batch: { state } }), ['unread']);
  assert.deepEqual(skippedWhy(blankRec({ items: { c1: '', c2: 40 } })), ['error']);
  assert.deepEqual(skippedWhy(blankRec({ items: { c1: 70, c2: 40 } })), ['error']);
  assert.deepEqual(skippedWhy(rec({ writtenTotal: 95 })), ['error']);
  assert.deepEqual(skippedWhy(blankRec({ grades: { c1: 'su' } })), ['error']);
});

test('일괄 확인: 이미 끝난 열, 미등록·제외 위원은 대상도 제외 목록도 아니다', () => {
  for (const p of [planOf(rec()), planOf(blankRec({ confirmed: true })), planOf(blankRec(), { hasImage: false }), planOf(blankRec(), { excluded: { reason: '불참' } })]) {
    assert.deepEqual(p, { targets: [], skipped: [] });
  }
});

const reviewPlanOf = (s, ev = {}) => J.reviewBulkPlan(state([person('a', ev)], { a: { v1: s } }));
const reviewWhy = (s, ev) => reviewPlanOf(s, ev).skipped.map(x => x.why);

test('검수 일괄 확인: 합계가 맞는 열은 AI가 의심했어도 포함', () => {
  for (const reasons of [[{ code: 'column', key: null }], [{ code: 'norubric', key: null }], [{ code: 'grade', key: 'c1' }], []]) {
    const s = rec({ unreviewed: { c1: 'ai', c2: 'ai', __ai: 'fix' }, review: { reasons, diffs: {}, done: {}, note: '두 번 동일하게 판독됨' } });
    assert.deepEqual(reviewPlanOf(s), { targets: [{ evaluatorId: 'a', vendorId: 'v1' }], skipped: [] }, JSON.stringify(reasons));
  }
});

test('검수 일괄 확인: 합계 대조가 안 되거나 사람이 골라야 하는 열은 제외', () => {
  assert.deepEqual(reviewWhy(aiRec(onlyBlank)), ['nocheck']);
  assert.deepEqual(reviewWhy(blankRec()), ['nocheck']);
  assert.deepEqual(reviewWhy(rec({ writtenTotal: 95 })), ['error']);
  assert.deepEqual(reviewWhy(rec({ items: { c1: 70, c2: 24 } , writtenTotal: 94 })), ['error']);
  assert.deepEqual(reviewWhy(rec({ items: { c1: '', c2: 40 } })), ['error']);
  assert.deepEqual(reviewWhy(rec({ items: { c1: 54, c2: 0 }, writtenTotal: 54 })), ['zero']);
  assert.deepEqual(reviewWhy(rec({ unreviewed: { c1: 'fix' } })), ['fix']);
  assert.deepEqual(reviewWhy(rec({ unreviewed: { __ai: 'fix' }, review: { reasons: [{ code: 'reread-diff', key: 'c1' }], diffs: { c1: [54, 50] }, done: {} } })), ['diff']);
  assert.deepEqual(reviewWhy(rec({ unreviewed: { __ai: 'fix' }, review: { reasons: [], diffs: {}, done: {} } }), { batch: { state: 'failed' } }), ['unread']);
  assert.deepEqual(reviewWhy(rec({ grades: { c1: 'su' } })), ['error']);
});

test('검수 일괄 확인: 끝난 열과 문제없는 열은 대상도 제외 목록도 아니다', () => {
  for (const p of [reviewPlanOf(rec()), reviewPlanOf(rec({ confirmed: true, unreviewed: { __ai: 'fix' } })), reviewPlanOf(rec({ unreviewed: { __ai: 'fix' } }), { excluded: { reason: '불참' } })]) {
    assert.deepEqual(p, { targets: [], skipped: [] });
  }
});

test('성명을 판독하지 않는 설정이면 성명 미확인으로 막지 않는다', () => {
  const st = state([person('a', { realName: '', nameConfirmed: false })], { a: { v1: rec() } });
  assert.deepEqual(types(st), ['name']);
  assert.deepEqual(types({ ...st, namesRequired: false }), []);
});
