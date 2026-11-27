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
