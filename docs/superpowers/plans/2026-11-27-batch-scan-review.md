# 점수표 일괄 등록·판독·검수 구현 계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 점수표 사진 여러 장을 한 번에 판독해 평가위원을 등록하고, 의심 항목만 사람이 검수한 뒤에야 결과를 내보낼 수 있게 한다.

**Architecture:** 판정 로직은 `js/judge.js`, 일괄 처리 로직은 `js/batch.js`로 분리한다. 둘 다 DOM·저장소·네트워크를 쓰지 않는 일반 스크립트이며 필요한 함수는 인자로 받는다. `index.html`은 화면, 저장, Gemini 호출을 맡고 두 파일을 연결한다.

**Tech Stack:** Vanilla JS(일반 `<script>`), Tailwind CDN, IndexedDB, localStorage, Gemini REST API, Node 24 `node:test`

설계: `docs/superpowers/specs/2026-11-25-batch-scan-review-design.md`

## Global Constraints

- 대상은 `index.html` 앱이다. `src/`와 `backup/`은 건드리지 않는다.
- `js/*.js`는 ES 모듈이 아닌 일반 스크립트다. `index.html`을 파일로 직접 열어도 동작해야 한다.
- `package.json`이 `"type": "module"`이므로 `require`를 쓰지 않는다. 테스트는 `import '../js/judge.js'` 후 `globalThis.SSJudge`를 읽는다.
- 테스트 명령: `node --test tests/*.test.mjs` (새 의존성 설치 없음. `npm test`의 vitest는 쓰지 않는다.)
- 문서·테스트 코드·테스트 데이터에 실제 성명·소속·서명을 넣지 않는다.
- AI 판독값에는 소수점 복원과 비슷한 숫자 대체를 적용해 값을 바꾸지 않는다. "수정 후보"로만 표시한다. 로컬 OCR 경로의 동작은 바꾸지 않는다.
- 제안사 열은 기호(①②…)로만 연결한다. 순서로 채운 값은 확인 대상으로만 보여준다.
- 재판독 요청에는 첫 판독값과 맞춰야 할 합계를 넣지 않는다.
- 동시 처리 2장. 사용 한도 오류 후에는 1장.
- 일괄 처리에서는 로컬 OCR로 자동 전환하지 않는다.
- 기존 localStorage·IndexedDB 데이터는 계속 열려야 한다. `DB_VERSION`은 1을 유지한다. 새 필드는 없어도 동작해야 한다.
- 아래 줄 번호는 `1ff883a` 기준이다. 앞 작업이 파일을 바꾸면 줄 번호가 밀리므로 **함수 이름으로 찾는다.**

## 데이터 형식 (모든 작업 공통)

```js
// 평가위원 (기존 필드 + 아래 선택 필드)
ev = { id, code, mappedName, realName, hasImage, capturedAt,
  nameConfirmed: boolean,                       // 사람이 성명을 확인함
  fileHash: string,                             // 등록한 원본 파일 해시
  batch: { state: 'queued'|'reading'|'pass'|'check'|'failed', error: string, shotAt: string|null, gridOk: boolean },
  excluded: { reason: string, at: number } | null }

// 점수 기록 (기존 필드 + 아래 선택 필드)
s = { items, writtenTotal, totalBlank, unreviewed, confirmed, source,
  grades: { [critId]: 'su'|'woo' },             // 원본에서 읽은 등급
  review: { reasons: [{ code, key: string|null, msg }], diffs: { [key]: [first, second] }, note: string, done: { [key]: true } },
  exception: { reason: string, at: number, snapshot: string } | null }

// key 는 평가항목 id 또는 '__total'
```

## 파일 구조

| 파일 | 역할 |
|---|---|
| `js/judge.js` (생성) | 상태 판정, 열 연결, 판독 검증, 재판독 비교, 확정 가능 여부, 검수 목록 |
| `js/batch.js` (생성) | 촬영 시각 읽기, 정렬, 해시, 중복 확인, 칸 배정, 동시 처리 |
| `index.html` (수정) | 화면, 저장, Gemini 호출 |
| `sw.js` (수정) | 캐시 목록·버전 |
| `tests/judge.test.mjs`, `tests/batch.test.mjs` (생성) | 자동 테스트 |

---

### Task 1: `judge.js` 생성, AI 대조 불일치 버그 수정

**Files:**
- Create: `js/judge.js`, `tests/judge.test.mjs`
- Modify: `index.html` (`<head>` 40행 부근, `evaluateScoreStatus` 1725–1781행, `evaluatorBadgeInfo`, `evaluatorNoteHtmlFull`, `renderVendorInspectionDetails`, `markManualEdit`), `sw.js:6-7`

**Interfaces:**
- Produces: `SSJudge.isBlank(v)`, `SSJudge.r4(v)`, `SSJudge.num(v) -> number|null`, `SSJudge.rubricValue(crit, grade)`, `SSJudge.rubricSet(crit) -> number[]`, `SSJudge.evaluateScoreStatus(s, criteria)`, `SSJudge.snapshot(s, criteria) -> string`
- `evaluateScoreStatus`는 기존 반환 필드에 `hasGradeConflict`, `gradeItems: string[]`, `sumDiffers`, `exceptionApplied`를 더한다. `statusType`에 `'grade'`가 추가된다.

- [ ] **Step 1: 실패하는 테스트 작성** — `tests/judge.test.mjs`

```js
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
```

- [ ] **Step 2: 실패 확인** — Run: `node --test tests/*.test.mjs` / Expected: FAIL, `Cannot find module .../js/judge.js`

- [ ] **Step 3: `js/judge.js` 작성**

```js
/* SmartScore 판정 로직. DOM·저장소·네트워크를 쓰지 않는다. */
(function (root) {
  'use strict';

  const TOTAL = '__total';
  const isBlank = v => v === '' || v === null || v === undefined || (typeof v === 'number' && isNaN(v));
  const r4 = v => Math.round(v * 10000) / 10000;
  const num = v => { if (isBlank(v)) return null; const n = parseFloat(v); return isNaN(n) ? null : r4(n); };

  function rubricValue(crit, grade) {
    if (crit && crit.rubric && typeof crit.rubric.su === 'number') return grade === 'su' ? crit.rubric.su : crit.rubric.woo;
    const max = crit ? crit.maxScore : 0;
    return grade === 'su' ? max : r4(max * 0.9);
  }
  function rubricSet(crit) {
    return crit && crit.rubric && typeof crit.rubric.su === 'number' ? [crit.rubric.su, crit.rubric.woo] : [];
  }

  // 예외 승인이 어떤 값에 대한 것인지 기록한다. 값이 바뀌면 승인은 무효가 된다.
  function snapshot(s, criteria) {
    return JSON.stringify([criteria.map(c => num(s.items && s.items[c.id])), num(s.writtenTotal), !!s.totalBlank]);
  }

  function evaluateScoreStatus(scoreObj, criteria) {
    if (!scoreObj) {
      return {
        isValid: false, hasEmpty: true, hasZero: false, hasOverMax: false, isMismatch: false,
        hasGradeConflict: false, gradeItems: [], sumDiffers: false, exceptionApplied: false,
        needsConfirm: false, totalBlank: false, crossChecked: false,
        statusLabel: '빈값 (오류)', statusType: 'empty',
        emptyItems: criteria.map(c => c.name), zeroItems: [], calculatedSum: 0, writtenTotal: 0
      };
    }
    const items = scoreObj.items || {};
    const grades = scoreObj.grades || {};
    let hasEmpty = false, hasZero = false, hasOverMax = false, sum = 0;
    const emptyItems = [], zeroItems = [], gradeItems = [];

    criteria.forEach(c => {
      const n = isBlank(items[c.id]) ? NaN : parseFloat(items[c.id]);
      if (isNaN(n)) { hasEmpty = true; emptyItems.push(c.name); return; }
      if (n === 0) { hasZero = true; zeroItems.push(c.name); }
      else if (n > c.maxScore) hasOverMax = true;
      if (grades[c.id] && rubricSet(c).length && n !== rubricValue(c, grades[c.id])) gradeItems.push(c.name);
      sum += n;
    });

    const totalGiven = num(scoreObj.writtenTotal) !== null;
    const totalBlank = !!scoreObj.totalBlank && !totalGiven;
    if (!totalGiven && !totalBlank) hasEmpty = true;
    const writtenTotal = totalGiven ? parseFloat(scoreObj.writtenTotal) : 0;
    if (totalGiven && writtenTotal === 0) hasZero = true;

    const confirmed = !!scoreObj.confirmed;
    if (confirmed) hasZero = false;                  // 사람이 원본을 보고 0점을 인정함

    const calculatedSum = r4(sum);
    const sumDiffers = !hasEmpty && !totalBlank && calculatedSum !== r4(writtenTotal);
    const crossChecked = !hasEmpty && !totalBlank && !sumDiffers;

    const unrev = scoreObj.unreviewed || {};
    const keys = Object.keys(unrev).filter(k => k === TOTAL || k === '__ai' || criteria.some(c => c.id === k));
    const needsConfirm = !confirmed && keys.length > 0 && (!crossChecked || keys.some(k => unrev[k] === 'fix'));

    const exceptionApplied = confirmed && !hasEmpty && !hasOverMax && !hasZero &&
      (sumDiffers || gradeItems.length > 0) &&
      !!scoreObj.exception && !!scoreObj.exception.reason &&
      scoreObj.exception.snapshot === snapshot(scoreObj, criteria);
    const isMismatch = sumDiffers && !exceptionApplied;
    const hasGradeConflict = gradeItems.length > 0 && !exceptionApplied;

    let statusType, statusLabel;
    if (hasEmpty) { statusType = 'empty'; statusLabel = '오류 (빈값)'; }
    else if (hasZero) { statusType = 'zero'; statusLabel = '점검필요 (0점)'; }
    else if (hasOverMax) { statusType = 'over'; statusLabel = '배점초과 (오류)'; }
    else if (hasGradeConflict) { statusType = 'grade'; statusLabel = '점검필요 (등급·점수 불일치)'; }
    else if (isMismatch) { statusType = 'mismatch'; statusLabel = '점검필요 (불일치)'; }
    else if (needsConfirm) { statusType = 'unconfirmed'; statusLabel = '확인필요 (OCR 추정)'; }
    else {
      statusType = 'valid';
      statusLabel = exceptionApplied ? '검수완료 (예외 승인)' : totalBlank ? '검수완료 (합계란 공란)' : '검수완료';
    }

    return {
      isValid: statusType === 'valid',
      hasEmpty, hasZero, hasOverMax, isMismatch, hasGradeConflict, gradeItems, sumDiffers, exceptionApplied,
      needsConfirm, totalBlank, crossChecked,
      statusLabel, statusType, emptyItems, zeroItems, calculatedSum, writtenTotal
    };
  }

  const api = { TOTAL, isBlank, r4, num, rubricValue, rubricSet, snapshot, evaluateScoreStatus };
  root.SSJudge = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
```

- [ ] **Step 4: 통과 확인** — Run: `node --test tests/*.test.mjs` / Expected: PASS 7건

- [ ] **Step 5: `index.html` 연결**

39행 `xlsx-js-style` 스크립트 다음에 추가:

```html
  <script src="js/judge.js"></script>
```

`function evaluateScoreStatus(scoreObj, criteria) { … }`(1725–1781행) 전체를 교체:

```js
    function evaluateScoreStatus(scoreObj, criteria) { return SSJudge.evaluateScoreStatus(scoreObj, criteria); }
```

`evaluatorBadgeInfo`와 `evaluatorNoteHtmlFull`의 다음 줄(각 함수에 1곳씩)을

```js
        if (st.isMismatch || st.hasOverMax) hasMismatch = true;
```

다음으로 교체:

```js
        if (st.isMismatch || st.hasOverMax || st.hasGradeConflict) hasMismatch = true;
```

`renderVendorInspectionDetails` 마지막 `else` 블록의 `else if (st.hasOverMax) …` 다음 줄에 추가:

```js
        else if (st.hasGradeConflict) detail = `등급(수/우)과 점수가 다른 항목: <strong>${esc(st.gradeItems.join(', '))}</strong>`;
```

`markManualEdit`의 `s.confirmed = false;` 다음에 추가:

```js
      s.exception = null;
```

`sw.js`:

```js
const CACHE = 'smartscore-v7';
const SHELL = ['./', './index.html', './js/judge.js', './manifest.webmanifest', './icon.svg'];
```

- [ ] **Step 6: 화면 확인** — `index.html`을 브라우저에서 열고 콘솔 오류가 없는지, `[📋 샘플 평가표 자동 생성]` 후 Step 3·4가 이전처럼 표시되는지 확인한다.

- [ ] **Step 7: Commit**

```bash
git add js/judge.js tests/judge.test.mjs index.html sw.js
git commit -m "fix: AI 대조 불일치가 상태에 반영되지 않던 문제 수정, 판정 로직 분리"
```

---

### Task 2: 제안사 열을 기호로 연결, AI 대조 수정

**Files:**
- Modify: `js/judge.js`, `tests/judge.test.mjs`, `index.html` (`recordAiComparison`, `runAiBatchInspectionForAll`)

**Interfaces:**
- Produces: `SSJudge.matchColumns(vendors, list) -> [{ data: object|null, matched: boolean, issue: ''|'missing'|'duplicate' }]` (vendors와 같은 순서)

- [ ] **Step 1: 실패하는 테스트 추가**

```js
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
```

- [ ] **Step 2: 실패 확인** — Expected: FAIL `J.matchColumns is not a function`

- [ ] **Step 3: 구현** — `judge.js`의 `const api` 앞에 추가하고 `api`에 `matchColumns`를 넣는다.

```js
  const codeOf = x => String((x && x.code) ?? '').trim();

  function matchColumns(vendors, list) {
    const rows = Array.isArray(list) ? list : [];
    const known = new Set(vendors.map(codeOf));
    return vendors.map((v, i) => {
      const hits = rows.filter(r => r && codeOf(r) === codeOf(v));
      if (hits.length === 1) return { data: hits[0], matched: true, issue: '' };
      // 순서로 추정한 값은 보여주기만 한다. 다른 제안사 기호가 붙은 열은 가져오지 않는다.
      const byOrder = rows[i] && (!known.has(codeOf(rows[i])) || codeOf(rows[i]) === codeOf(v)) ? rows[i] : null;
      return { data: byOrder, matched: false, issue: hits.length > 1 ? 'duplicate' : 'missing' };
    });
  }
```

- [ ] **Step 4: 통과 확인**

- [ ] **Step 5: `recordAiComparison` 교체**

일치해도 `__ai`를 지우지 않는다. 판독 판정이 붙인 확인 표시는 사람만 지운다.

```js
    function recordAiComparison(evId, vendor, vIdx, ocrResult) {
      const s = ensureScoreSlot(evId, vendor.id);
      const m = SSJudge.matchColumns(AppState.settings.vendors, ocrResult.vendors)[vIdx];
      if (!m || !m.data) return null;
      const msgs = diffAgainstAi(s, m.data);
      if (!m.matched) msgs.unshift(`• AI 응답에서 기호 ${vendor.code} 열을 특정하지 못했습니다(순서로 추정해 비교).`);
      if (msgs.length) {
        s.confirmed = false;
        s.exception = null;
        s.unreviewed['__ai'] = 'fix';
        s.review = { reasons: [{ code: 'ai-diff', key: null, msg: msgs.join(' ') }], diffs: {}, note: 'AI 재판독 대조 불일치', done: {} };
        s.logs = ['⚠️ AI 재판독과 화면 입력값이 다릅니다 — 원본 사진과 대조 후 [확인 완료]를 눌러 주세요.', ...msgs];
      } else {
        if (!s.logs) s.logs = [];
        s.logs.push('✅ AI 재판독과 화면 입력값이 일치합니다.');
      }
      refreshScoreStatus(s);
      return msgs.length;
    }
```

`runAiBatchInspectionForAll`의 `AppState.evaluators` 반복문 첫 줄에 `if (ev.excluded) continue;`를 추가한다.

- [ ] **Step 6: Commit**

```bash
git add js/judge.js tests/judge.test.mjs index.html
git commit -m "fix: AI 재판독 대조의 제안사 열을 기호로 연결"
```

---

### Task 3: 판독값 검증과 자동 통과 조건 (설계 3.1, 3.2, 3.4)

**Files:** Modify `js/judge.js`, `tests/judge.test.mjs`

**Interfaces:**
- 입력(AI 응답): `{ name, affiliation, position, vendors: [{ code, cells: [{ raw, grade: '수'|'우'|null, number }], total: { raw, number }, boxes, totalBox }] }` — `cells`는 평가항목 순서
- Produces: `SSJudge.parseRaw(raw) -> { grade: 'su'|'woo'|null, number: number|null, ambiguous: boolean }`
- Produces: `SSJudge.judgeReading(parsed, criteria, vendors) -> column[]`
  `column = { vendorId, items, rawItems, grades, writtenTotal, rawTotal, totalBlank, reasons: [{code,key,msg}], pass: boolean, suggestions: string[] }`

- [ ] **Step 1: 실패하는 테스트 추가**

```js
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
```

- [ ] **Step 2: 실패 확인** — Expected: FAIL `J.parseRaw is not a function`

- [ ] **Step 3: 구현** (`api`에 `parseRaw`, `judgeReading` 추가)

```js
  function parseRaw(raw) {
    const text = String(raw ?? '').trim().replace(/(\d)\s*[.,]\s*(\d)/g, '$1.$2');
    const su = /수/.test(text), woo = /우/.test(text);
    const grade = su && !woo ? 'su' : woo && !su ? 'woo' : null;
    const nums = (text.match(/\d+(?:\.\d+)?/g) || []).map(parseFloat);
    const paren = text.match(/[(（]\s*(\d+(?:\.\d+)?)/);
    const number = paren ? parseFloat(paren[1]) : nums.length === 1 ? nums[0] : null;
    return { grade, number, ambiguous: (su && woo) || (!paren && nums.length > 1) };
  }
  const gradeOf = g => (g === '수' || g === 'su') ? 'su' : (g === '우' || g === 'woo') ? 'woo' : null;

  function judgeColumn(match, criteria, vendor) {
    const data = match.data || {};
    const col = { vendorId: vendor.id, items: {}, rawItems: {}, grades: {}, writtenTotal: '', rawTotal: '', totalBlank: false, reasons: [], pass: false, suggestions: [] };
    const add = (code, key, msg) => col.reasons.push({ code, key, msg });
    if (!match.matched) add('column', null, match.issue === 'duplicate'
      ? `기호 ${vendor.code} 열이 두 개 이상입니다` : `기호 ${vendor.code} 열을 찾지 못해 순서로 추정했습니다`);

    criteria.forEach((c, k) => {
      const cell = (Array.isArray(data.cells) && data.cells[k]) || {};
      const raw = parseRaw(cell.raw);
      const aiNum = num(cell.number), aiGrade = gradeOf(cell.grade);
      const grade = raw.grade || aiGrade;
      const written = raw.number;                               // 원문에 실제로 적힌 숫자
      let value = aiNum !== null ? aiNum : written;
      if (value === null && grade) value = rubricValue(c, grade);
      col.items[c.id] = value === null ? '' : value;
      if (cell.raw !== null && cell.raw !== undefined) col.rawItems[c.id] = String(cell.raw);
      if (value === null) { add('incomplete', c.id, `${c.name}: 점수를 읽지 못했습니다`); return; }

      const problems = [];
      if (!grade) problems.push('등급 없음');
      if (written === null) problems.push('원문에 숫자 없음');
      if (raw.ambiguous) problems.push('원문 해석이 여러 가지');
      if (raw.grade && aiGrade && raw.grade !== aiGrade) problems.push('원문 등급과 AI 등급이 다름');
      if (written !== null && aiNum !== null && written !== aiNum) problems.push(`원문 숫자(${written})와 AI 숫자(${aiNum})가 다름`);
      const set = rubricSet(c);
      if (grade && set.length && value !== rubricValue(c, grade)) problems.push('등급과 숫자가 맞지 않음');
      if (set.length && problems.length) add('grade', c.id, `${c.name}: ${problems.join(', ')}`);
      // 원본에 등급과 숫자가 모두 있을 때만 '원본의 등급'으로 남긴다.
      if (raw.grade && written !== null && raw.grade === (aiGrade || raw.grade)) col.grades[c.id] = raw.grade;

      const legal = set.length ? set.includes(value) : value > 0 && value <= c.maxScore;
      if (!legal) {
        add('range', c.id, `${c.name}: ${value}점은 가능한 점수가 아닙니다`);
        const tenth = r4(value / 10);
        if (value > c.maxScore && (!set.length || set.includes(tenth))) col.suggestions.push(`수정 후보: ${c.name} ${value} → ${tenth} (소수점 누락 가능성)`);
      }
    });

    const total = data.total || {};
    const rawT = parseRaw(total.raw);
    const aiT = num(total.number);
    const tv = aiT !== null ? aiT : rawT.number;
    col.rawTotal = total.raw === null || total.raw === undefined ? '' : String(total.raw);
    if (tv === null) {
      col.totalBlank = !col.rawTotal.trim();
      add('incomplete', TOTAL, '총점을 읽지 못했습니다');
    } else {
      col.writtenTotal = tv;
      if (rawT.number === null || (aiT !== null && rawT.number !== aiT)) add('grade', TOTAL, '총점의 원문과 숫자가 다릅니다');
      const vals = criteria.map(c => col.items[c.id]);
      if (vals.every(v => v !== '')) {
        const sum = r4(vals.reduce((a, v) => a + v, 0));
        if (sum !== tv) add('sum', null, `항목 합계 ${sum} ≠ 적힌 총점 ${tv}`);
      }
    }
    if (criteria.some(c => !rubricSet(c).length)) add('norubric', null, '수/우 규칙이 없는 항목이 있어 사람이 확인해야 합니다');
    col.pass = col.reasons.length === 0;
    return col;
  }

  function judgeReading(parsed, criteria, vendors) {
    const matches = matchColumns(vendors, parsed && parsed.vendors);
    return vendors.map((v, i) => judgeColumn(matches[i], criteria, v));
  }
```

- [ ] **Step 4: 통과 확인**

- [ ] **Step 5: Commit** — `git add js/judge.js tests/judge.test.mjs && git commit -m "feat: AI 판독값 검증과 자동 통과 조건 추가"`

---

### Task 4: 재판독과 두 판독 비교 (설계 3.3)

**Files:** Modify `js/judge.js`, `tests/judge.test.mjs`

**Interfaces:**
- Consumes: `judgeReading`
- Produces: `SSJudge.runSheetReading(read, criteria, vendors) -> Promise<{ parsed, columns, rereadRan: boolean, rereadError: string }>`
  `read: () => Promise<parsed>`는 인자를 받지 않는다. 첫 판독 실패는 그대로 throw한다. 제안사 열이 하나도 없으면 `kind:'format'` 오류를 throw한다. 각 column에 `diffs`, `note`가 더해진다.

- [ ] **Step 1: 실패하는 테스트 추가**

```js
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
```

- [ ] **Step 2: 실패 확인**

- [ ] **Step 3: 구현** (`api`에 `runSheetReading` 추가)

```js
  const REREAD_CODES = new Set(['column', 'incomplete', 'grade', 'range', 'sum']);

  async function runSheetReading(read, criteria, vendors) {
    const parsed = await read();
    if (!parsed || !Array.isArray(parsed.vendors) || !parsed.vendors.length) {
      const e = new Error('AI 응답에서 제안사 점수를 찾지 못했습니다.'); e.kind = 'format'; throw e;
    }
    const columns = judgeReading(parsed, criteria, vendors).map(c => ({ ...c, diffs: {}, note: '' }));
    const failed = c => c.reasons.some(r => REREAD_CODES.has(r.code));
    const out = { parsed, columns, rereadRan: false, rereadError: '' };
    if (!columns.some(failed)) return out;

    out.rereadRan = true;
    let second;
    try {
      second = judgeReading(await read(), criteria, vendors);
    } catch (e) {
      out.rereadError = String((e && e.message) || e);
      columns.forEach(c => { if (!c.pass) c.note = `재판독 실패: ${out.rereadError}`; });
      return out;
    }

    columns.forEach((c, i) => {
      const b = second[i];
      const keys = [...criteria.map(x => x.id), TOTAL];
      const at = (col, k) => k === TOTAL ? col.writtenTotal : col.items[k];
      keys.forEach(k => { if (at(c, k) !== at(b, k)) c.diffs[k] = [at(c, k), at(b, k)]; });
      const changed = Object.keys(c.diffs);
      if (changed.length) {
        const wasPass = c.pass;
        changed.forEach(k => {
          const name = k === TOTAL ? '총점' : criteria.find(x => x.id === k).name;
          c.reasons.push({ code: 'reread-diff', key: k, msg: `${name}: 1차 ${c.diffs[k][0] === '' ? '(빈값)' : c.diffs[k][0]} / 2차 ${c.diffs[k][1] === '' ? '(빈값)' : c.diffs[k][1]}` });
        });
        c.pass = false;
        c.note = wasPass ? '통과했던 열의 값이 재판독에서 달라졌습니다' : '재판독 결과가 첫 판독과 다릅니다';
      } else if (!c.pass) {
        c.note = '두 번 동일하게 판독됨. 원본의 기재 오류인지 확인';
      }
    });
    return out;
  }
```

- [ ] **Step 4: 통과 확인**

- [ ] **Step 5: Commit** — `git commit -am "feat: 실패 시트 재판독과 두 판독 비교 추가"`

---

### Task 5: 확정 가능 여부, 예외 승인, 검수 목록 (설계 4, 5)

**Files:** Modify `js/judge.js`, `tests/judge.test.mjs`

**Interfaces:**
- Produces:
  - `SSJudge.collectBlockers({ evaluators, scores, vendors, criteria }) -> [{ type, evaluatorId, vendorId }]`
    `type`: `'noEvaluator'|'unregistered'|'unread'|'empty'|'zero'|'over'|'grade'|'mismatch'|'unconfirmed'|'totalBlank'|'name'`
  - `SSJudge.buildReviewQueue(state) -> [{ evaluatorId, vendorId, key: critId|'__total'|null }]` (`key: null`은 열 전체 화면)
  - `SSJudge.approveException(s, criteria, reason) -> boolean`
  - `SSJudge.canConfirmColumn(s, criteria) -> boolean`
  - `SSJudge.confirmColumn(s) -> void`
  - `SSJudge.resolveReviewItem(s, criteria, key) -> boolean` (열 확인이 완료되면 true)

- [ ] **Step 1: 실패하는 테스트 추가**

```js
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
```

- [ ] **Step 2: 실패 확인**

- [ ] **Step 3: 구현** (`api`에 5개 함수 추가)

```js
  const UNREAD = new Set(['queued', 'reading', 'failed']);
  const recordOf = (state, ev, v) => state.scores[ev.id] && state.scores[ev.id][v.id];

  // 열 하나를 막는 이유. 없으면 ''
  function columnBlocker(s, criteria) {
    const st = evaluateScoreStatus(s, criteria);
    if (!st.isValid) return st.statusType;
    if (st.totalBlank && !(s && s.confirmed)) return 'totalBlank';
    return '';
  }

  function collectBlockers(state) {
    const { evaluators, vendors, criteria } = state;
    const out = [];
    const active = evaluators.filter(e => !e.excluded);
    if (!active.length) return [{ type: 'noEvaluator', evaluatorId: null, vendorId: null }];
    active.forEach(ev => {
      const push = (type, vendorId = null) => out.push({ type, evaluatorId: ev.id, vendorId });
      if (!ev.hasImage) return push('unregistered');
      const unread = ev.batch && UNREAD.has(ev.batch.state) &&
        !vendors.every(v => { const s = recordOf(state, ev, v); return s && s.confirmed; });
      if (unread) push('unread');
      else vendors.forEach(v => { const why = columnBlocker(recordOf(state, ev, v), criteria); if (why) push(why, v.id); });
      if (!ev.nameConfirmed || !String(ev.realName || '').trim()) push('name');
    });
    return out;
  }

  function buildReviewQueue(state) {
    const { evaluators, vendors, criteria } = state;
    const out = [];
    evaluators.forEach(ev => {
      if (ev.excluded || !ev.hasImage) return;
      const phase = ev.batch && ev.batch.state;
      if (phase === 'queued' || phase === 'reading') return;
      vendors.forEach(v => {
        const s = recordOf(state, ev, v);
        const why = columnBlocker(s, criteria) || (phase === 'failed' && !(s && s.confirmed) ? 'unread' : '');
        if (!why) return;
        const base = { evaluatorId: ev.id, vendorId: v.id };
        const review = s && s.review;
        if (why === 'unconfirmed' && review && review.reasons.length && review.reasons.every(r => r.key)) {
          const keys = [...new Set(review.reasons.map(r => r.key))].filter(k => !(review.done && review.done[k]));
          if (keys.length) { keys.forEach(key => out.push({ ...base, key })); return; }
        }
        out.push({ ...base, key: null });
      });
    });
    return out;
  }

  function canConfirmColumn(s, criteria) {
    const st = evaluateScoreStatus(s, criteria);
    return !st.hasEmpty && !st.hasOverMax;
  }

  function confirmColumn(s) {
    s.confirmed = true;
    s.confirmedAt = Date.now();
    s.unreviewed = {};
    s.flags = {};
  }

  function resolveReviewItem(s, criteria, key) {
    if (key) {
      s.review = s.review || { reasons: [], diffs: {}, note: '', done: {} };
      s.review.done = { ...(s.review.done || {}), [key]: true };
      if (s.review.reasons.some(r => r.key && !s.review.done[r.key])) return false;
    }
    if (!canConfirmColumn(s, criteria)) return false;
    confirmColumn(s);
    return true;
  }

  function approveException(s, criteria, reason) {
    const text = String(reason || '').trim();
    const st = evaluateScoreStatus(s, criteria);
    if (!text || !s.confirmed || !(st.statusType === 'mismatch' || st.statusType === 'grade')) return false;
    s.exception = { reason: text, at: Date.now(), snapshot: snapshot(s, criteria) };
    return true;
  }
```

- [ ] **Step 4: 통과 확인**
- [ ] **Step 5: Commit** — `git commit -am "feat: 확정 차단 기준, 예외 승인, 검수 목록 추가"`

---

### Task 6: `batch.js` — 촬영 순서, 중복, 칸 배정 (설계 2.2)

**Files:** Create `js/batch.js`, `tests/batch.test.mjs`

**Interfaces:**
- Produces:
  - `SSBatch.readShotTime(ArrayBuffer) -> 'YYYY:MM:DD HH:MM:SS.sss'|null`
  - `SSBatch.sortPhotos([{ name, shotAt }]) -> { list, by: 'exif'|'name' }`
  - `SSBatch.hashBytes(Uint8Array) -> string`
  - `SSBatch.markDuplicates([{ hash }], registeredHashes: string[]) -> ('selected'|'registered'|'')[]`
  - `SSBatch.freeSlots(evaluators, isUsed: ev => boolean) -> evaluatorId[]`

- [ ] **Step 1: 실패하는 테스트** — `tests/batch.test.mjs`

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import '../js/batch.js';
const B = globalThis.SSBatch;

// DateTimeOriginal 만 담은 최소 JPEG (little-endian TIFF)
function jpegWithDate(text) {
  const tiff = new Uint8Array(64);
  const d = new DataView(tiff.buffer);
  tiff.set([0x49, 0x49]); d.setUint16(2, 42, true); d.setUint32(4, 8, true);
  d.setUint16(8, 1, true);                                                    // IFD0: ExifIFD 포인터
  d.setUint16(10, 0x8769, true); d.setUint16(12, 4, true); d.setUint32(14, 1, true); d.setUint32(18, 26, true);
  d.setUint16(26, 1, true);                                                   // ExifIFD: DateTimeOriginal
  d.setUint16(28, 0x9003, true); d.setUint16(30, 2, true); d.setUint32(32, 20, true); d.setUint32(36, 44, true);
  tiff.set(new TextEncoder().encode(text), 44);
  const len = 2 + 6 + tiff.length;
  return new Uint8Array([0xFF, 0xD8, 0xFF, 0xE1, len >> 8, len & 255, 0x45, 0x78, 0x69, 0x66, 0, 0, ...tiff, 0xFF, 0xD9]).buffer;
}

test('EXIF 촬영 시각 읽기', () => {
  assert.equal(B.readShotTime(jpegWithDate('2026:11:25 14:03:09')), '2026:11:25 14:03:09.000');
});

test('EXIF 가 없거나 깨진 파일은 null', () => {
  assert.equal(B.readShotTime(new Uint8Array([0xFF, 0xD8, 0xFF, 0xD9]).buffer), null);
  assert.equal(B.readShotTime(new Uint8Array([1, 2, 3]).buffer), null);
  assert.equal(B.readShotTime(jpegWithDate('2026:11:25 14:03:09').slice(0, 40)), null);
});

test('모두 촬영 시각이 있으면 시각 순', () => {
  const r = B.sortPhotos([{ name: '1.jpg', shotAt: '2026:11:25 14:00:02.000' }, { name: '2.jpg', shotAt: '2026:11:25 14:00:01.000' }]);
  assert.equal(r.by, 'exif');
  assert.deepEqual(r.list.map(p => p.name), ['2.jpg', '1.jpg']);
});

test('하나라도 없으면 전체를 파일명 자연 정렬', () => {
  const r = B.sortPhotos([{ name: 'IMG_10.jpg', shotAt: '2026:11:25 14:00:01.000' }, { name: 'IMG_2.jpg', shotAt: null }]);
  assert.equal(r.by, 'name');
  assert.deepEqual(r.list.map(p => p.name), ['IMG_2.jpg', 'IMG_10.jpg']);
});

test('해시와 중복 표시', () => {
  const a = B.hashBytes(new Uint8Array([1, 2, 3])), b = B.hashBytes(new Uint8Array([1, 2, 4]));
  assert.notEqual(a, b);
  assert.equal(a, B.hashBytes(new Uint8Array([1, 2, 3])));
  assert.deepEqual(B.markDuplicates([{ hash: a }, { hash: b }, { hash: a }], [b]), ['', 'registered', 'selected']);
});

test('빈 칸만 배정하고 제외·사용 중 칸은 건너뛴다', () => {
  const evs = [{ id: 'a', hasImage: true }, { id: 'b' }, { id: 'c', excluded: {} }, { id: 'd' }, { id: 'e' }];
  assert.deepEqual(B.freeSlots(evs, ev => ev.id === 'd'), ['b', 'e']);
});
```

- [ ] **Step 2: 실패 확인** — Run: `node --test tests/*.test.mjs` / Expected: batch 테스트 FAIL

- [ ] **Step 3: `js/batch.js` 작성**

```js
/* SmartScore 일괄 처리 로직. DOM·저장소·네트워크를 쓰지 않는다. */
(function (root) {
  'use strict';

  function readShotTime(buffer) {
    try {
      const d = new DataView(buffer);
      if (d.byteLength < 4 || d.getUint16(0) !== 0xFFD8) return null;
      let p = 2;
      while (p + 4 <= d.byteLength) {
        const marker = d.getUint16(p), len = d.getUint16(p + 2);
        if (marker === 0xFFDA || (marker & 0xFF00) !== 0xFF00) return null;
        if (marker === 0xFFE1 && d.getUint32(p + 4) === 0x45786966) return fromTiff(d, p + 10);
        p += 2 + len;
      }
      return null;
    } catch (e) { return null; }                       // 잘린 파일
  }

  function fromTiff(d, base) {
    const le = d.getUint16(base) === 0x4949;
    const u16 = o => d.getUint16(base + o, le), u32 = o => d.getUint32(base + o, le);
    const find = (ifd, tag) => {
      for (let i = 0, n = u16(ifd); i < n; i++) { const e = ifd + 2 + i * 12; if (u16(e) === tag) return e; }
      return null;
    };
    const ascii = e => {
      const n = u32(e + 4), at = n <= 4 ? e + 8 : u32(e + 8);
      let s = '';
      for (let i = 0; i < n; i++) { const c = d.getUint8(base + at + i); if (!c) break; s += String.fromCharCode(c); }
      return s;
    };
    const ptr = find(u32(4), 0x8769);
    if (ptr === null) return null;
    const exif = u32(ptr + 8);
    const dt = find(exif, 0x9003);
    if (dt === null) return null;
    const text = ascii(dt);
    if (!/^\d{4}:\d{2}:\d{2} \d{2}:\d{2}:\d{2}$/.test(text) || text.startsWith('0000')) return null;
    const sub = find(exif, 0x9291);
    const frac = sub === null ? '' : ascii(sub).replace(/\D/g, '');
    return `${text}.${(frac + '000').slice(0, 3)}`;
  }

  const byName = (a, b) => String(a.name).localeCompare(String(b.name), 'ko', { numeric: true, sensitivity: 'base' });

  function sortPhotos(photos) {
    const exif = photos.length > 0 && photos.every(p => p.shotAt);
    const list = [...photos].sort(exif ? (a, b) => a.shotAt.localeCompare(b.shotAt) || byName(a, b) : byName);
    return { list, by: exif ? 'exif' : 'name' };
  }

  // 같은 파일인지 확인하는 용도(보안용 아님). file:// 와 http:// 에서도 쓰려고 crypto.subtle 을 쓰지 않는다.
  function hashBytes(bytes) {
    let a = 0x811c9dc5, b = 0x01000193;
    for (let i = 0; i < bytes.length; i++) {
      a = Math.imul(a ^ bytes[i], 0x01000193);
      b = Math.imul(b ^ bytes[i], 0x85ebca6b);
    }
    return `${bytes.length}-${(a >>> 0).toString(16)}-${(b >>> 0).toString(16)}`;
  }

  function markDuplicates(photos, registered) {
    const done = new Set(registered.filter(Boolean)), seen = new Set();
    return photos.map(p => {
      if (done.has(p.hash)) return 'registered';
      if (seen.has(p.hash)) return 'selected';
      seen.add(p.hash);
      return '';
    });
  }

  function freeSlots(evaluators, isUsed) {
    return evaluators.filter(e => !e.hasImage && !e.excluded && !isUsed(e)).map(e => e.id);
  }

  const api = { readShotTime, sortPhotos, hashBytes, markDuplicates, freeSlots };
  root.SSBatch = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
```

- [ ] **Step 4: 통과 확인**
- [ ] **Step 5: Commit** — `git add js/batch.js tests/batch.test.mjs && git commit -m "feat: 촬영 순서 정렬, 중복 확인, 칸 배정 추가"`

---

### Task 7: 동시 처리와 중단·이어하기 (설계 2.3)

**Files:** Modify `js/batch.js`, `tests/batch.test.mjs`

**Interfaces:**
- Produces: `SSBatch.runBatch({ ids, process, wait, onState, concurrency = 2, quotaWaitMs = 60000, maxQuotaWaits = 2 }) -> Promise<{ done: id[], failed: id[], remaining: id[], stopped: null|{ kind, message } }>`
  - `process(id) -> Promise<{ state: 'pass'|'check' }>`; 오류는 `kind`, `retrySec`, `noFreeQuota` 필드를 가질 수 있다(`GeminiError`와 같음)
  - `onState(id, 'reading'|'pass'|'check'|'failed'|'queued', message)`
  - `wait(ms) -> Promise`

- [ ] **Step 1: 실패하는 테스트 추가**

```js
const err = (kind, extra = {}) => Object.assign(new Error(kind), { kind }, extra);
function harness(script) {                    // script[id] = 차례로 돌려줄 결과 목록
  const log = { active: 0, max: 0, waits: [], states: [], late: 0, lateMax: 0 };
  return {
    log,
    process: async id => {
      log.active++; log.max = Math.max(log.max, log.active);
      // 대기 전에 보낸 요청은 겹칠 수 있으므로, 대기 후에 시작한 요청끼리만 센다.
      const late = log.waits.length > 0;
      if (late) log.lateMax = Math.max(log.lateMax, ++log.late);
      await new Promise(r => setImmediate(r));
      log.active--;
      if (late) log.late--;
      const next = (script[id] || []).shift();
      if (next instanceof Error) throw next;
      return { state: next || 'pass' };
    },
    wait: async ms => { log.waits.push(ms); },
    onState: (id, s) => log.states.push(`${id}:${s}`)
  };
}

test('2장씩 동시 처리하고 한 장 실패해도 계속', async () => {
  const h = harness({ b: [err('format')] });
  const r = await B.runBatch({ ids: ['a', 'b', 'c', 'd'], ...h });
  assert.equal(h.log.max, 2);
  assert.deepEqual(r.failed, ['b']);
  assert.deepEqual([...r.done].sort(), ['a', 'c', 'd']);
  assert.equal(r.stopped, null);
});

test('사용 한도: 기다린 뒤 1장씩 다시 처리', async () => {
  const h = harness({ a: [err('quota', { retrySec: 7 })] });
  const r = await B.runBatch({ ids: ['a', 'b', 'c', 'd'], ...h });
  assert.equal(h.log.waits[0], 7000);
  assert.equal(r.done.length, 4);
  assert.equal(r.remaining.length, 0);
});

test('대기 후에는 동시에 1장만', async () => {
  const h = harness({ a: [err('quota')], b: [err('quota')] });
  await B.runBatch({ ids: ['a', 'b', 'c', 'd', 'e'], ...h });
  assert.equal(h.log.waits[0], 60000);
  assert.equal(h.log.lateMax, 1);
});

test('한도 오류가 계속되면 멈추고 남은 장을 보존', async () => {
  const h = harness({ a: Array.from({ length: 9 }, () => err('quota')) });
  const r = await B.runBatch({ ids: ['a', 'b'], concurrency: 1, ...h });
  assert.equal(r.stopped.kind, 'quota');
  assert.deepEqual(r.remaining, ['a', 'b']);
  assert.equal(h.log.waits.length, 2);
});

test('키·네트워크 오류와 무료 한도 0 은 바로 중단', async () => {
  for (const e of [err('key'), err('network'), err('permission'), err('quota', { noFreeQuota: true })]) {
    const h = harness({ a: [e] });
    const r = await B.runBatch({ ids: ['a', 'b', 'c'], concurrency: 1, ...h });
    assert.ok(r.stopped);
    assert.deepEqual(r.remaining, ['a', 'b', 'c']);
    assert.equal(h.log.waits.length, 0);
    assert.ok(h.log.states.includes('a:queued'));
  }
});

test('남은 장만 이어서 처리', async () => {
  const first = await B.runBatch({ ids: ['a', 'b'], concurrency: 1, ...harness({ b: [err('network')] }) });
  const again = await B.runBatch({ ids: first.remaining, ...harness({}) });
  assert.deepEqual(again.done, ['b']);
});
```

- [ ] **Step 2: 실패 확인**

- [ ] **Step 3: 구현** (`api`에 `runBatch` 추가)

```js
  const STOP_KINDS = new Set(['key', 'referrer', 'permission', 'network', 'model', 'storage']);

  async function runBatch({ ids, process, wait, onState = () => {}, concurrency = 2, quotaWaitMs = 60000, maxQuotaWaits = 2 }) {
    const queue = [...ids], done = [], failed = [];
    let limit = concurrency, waits = 0, pause = null, stopped = null;

    async function worker(slot) {
      while (!stopped && slot < limit) {
        if (pause) { await pause; continue; }
        const id = queue.shift();
        if (id === undefined) return;
        onState(id, 'reading');
        try {
          const result = await process(id);
          done.push(id); waits = 0;
          onState(id, (result && result.state) || 'check');
        } catch (e) {
          const stop = () => { stopped = stopped || { kind: e.kind, message: e.message }; };
          if (e.kind === 'quota' && !e.noFreeQuota) {
            queue.unshift(id); onState(id, 'queued', e.message);
            if (!pause && !stopped) {
              if (waits >= maxQuotaWaits) stop();
              else {
                waits++; limit = 1;
                pause = Promise.resolve(wait(e.retrySec ? e.retrySec * 1000 : quotaWaitMs)).then(() => { pause = null; });
              }
            }
          } else if (e.kind === 'quota' || STOP_KINDS.has(e.kind)) {
            queue.unshift(id); onState(id, 'queued', e.message); stop();
          } else {
            failed.push(id); onState(id, 'failed', e.message);
          }
        }
      }
    }

    // 늦게 실패한 요청이 목록에 되돌아올 수 있으므로 목록이 빌 때까지 다시 돌린다.
    while (!stopped && queue.length) await Promise.all(Array.from({ length: limit }, (_, i) => worker(i)));
    const order = new Map(ids.map((id, i) => [id, i]));
    return { done, failed, remaining: queue.sort((a, b) => order.get(a) - order.get(b)), stopped };
  }
```

- [ ] **Step 4: 통과 확인**
- [ ] **Step 5: Commit** — `git commit -am "feat: 동시 처리, 사용 한도 대기, 중단 처리 추가"`

---

### Task 8: 새 판독 형식을 앱에 연결 (설계 3, 2.4)

**Files:** Modify `index.html` — `analyzeSheetWithGemini`, `applyGeminiResultToEvaluator`, `run3StageInspectionForVendor`, `processUploadedSheetImage`, `handleImageUpload`, `handleManualNameChange`, `runNameOcrOnActiveCrop`, `resetActiveEvaluatorSlot`, `generateSyntheticSheetForActiveSlot`

**Interfaces:**
- Consumes: `SSJudge.runSheetReading`, `SSBatch.hashBytes`
- Produces:
  - `readSheetWithAi(fullJpeg) -> Promise<judged>`
  - `applyJudgedSheet(ev, judged) -> 'pass'|'check'`
  - `prepareSheetPhoto(dataUrl) -> Promise<{ canvas, loc, fullJpeg, nameCanvas, cellCrops }>` (공유 화면 요소를 건드리지 않는다)
  - `resetEvaluatorMeta(ev)`

- [ ] **Step 1: `batch.js` 로드** — `judge.js` 스크립트 다음에 `<script src="js/batch.js"></script>`를 추가하고, `sw.js`의 `SHELL`에 `'./js/batch.js'`를 추가한다.

- [ ] **Step 2: 프롬프트 변경** — `analyzeSheetWithGemini`의 `systemPrompt`, `userPrompt`를 교체한다.

```js
      const systemPrompt = '당신은 대한민국 공공기관 제안평가 수기 평가표를 판독하는 OCR 엔진입니다. 적힌 그대로 옮기세요. 빠진 숫자나 총점을 계산하거나 추측해 채우지 마세요. 읽을 수 없거나 비어 있으면 null. 설명 없이 JSON만 출력하세요.';
      const userPrompt = `평가표 사진을 읽어 JSON으로 답하세요.

평가항목 (표의 위에서 아래 순서):
${critText}

제안사 열 기호: ${vendorText}

규칙:
- code: 그 열의 머리글에 실제로 보이는 기호. 보이지 않으면 null. 열 순서로 추측하지 마세요.
- cells: 평가항목 순서. 각 칸은 {"raw","grade","number"}.
  - raw: 손으로 적힌 내용 그대로 (예: "우 18", "수(20)", "22.5", "우"). 비어 있으면 null.
  - grade: 적힌 등급 "수" 또는 "우". 등급 글자가 없으면 null.
  - number: 손으로 적힌 숫자. 숫자가 없으면 null. 등급을 점수로 바꿔 넣지 마세요.
- total: '합계' 행. {"raw","number"}. 비어 있으면 둘 다 null. 항목 점수를 더해 채우지 마세요.
- boxes: 각 점수 칸(평가항목 순서)의 위치 [ymin, xmin, ymax, xmax]. 사진 전체를 0~1000으로 본 정수 좌표. 찾을 수 없으면 null.
- totalBox: 합계 칸의 위치 (같은 좌표계). 찾을 수 없으면 null.
- name / affiliation / position: 하단 '심사위원 : 소속 … 직위 … 성명 …' 란의 손글씨.

JSON 형식:
{
  "name": "성명", "affiliation": "소속", "position": "직위",
  "vendors": [
    { "code": "기호 또는 null", "cells": [${criteria.map(() => '{"raw":"...","grade":"수|우|null","number":0}').join(', ')}], "total": {"raw":"...","number":0}, "boxes": [${criteria.map(() => '[ymin,xmin,ymax,xmax]').join(', ')}], "totalBox": [ymin,xmin,ymax,xmax] }
  ]
}`;
```

`makeAiCellCrops`의 열 선택 줄 `const pV = list.find(...) || list[idx];`는 다음으로 교체한다.

```js
        const pV = SSJudge.matchColumns(vendors, list)[idx].data;
```

- [ ] **Step 3: `applyGeminiResultToEvaluator` 전체를 교체**

```js
    function readSheetWithAi(fullJpeg) {
      const { criteria, vendors } = AppState.settings;
      return SSJudge.runSheetReading(() => analyzeSheetWithGemini(fullJpeg), criteria, vendors);
    }

    // 판정 결과를 점수 기록으로 옮긴다. 값은 첫 판독 그대로이며 앱이 고치지 않는다.
    function applyJudgedSheet(ev, judged) {
      const parsed = judged.parsed;
      ev.realName = String(parsed.name || '').replace(/[^가-힣A-Za-z\s]/g, '').trim();
      ev.affiliation = String(parsed.affiliation || '').trim();
      ev.position = String(parsed.position || '').trim();
      ev.mappedName = ev.realName ? `평가위원 ${ev.code} (${ev.realName})` : `평가위원 ${ev.code}`;
      ev.nameConfirmed = false;                       // 성명은 대조할 근거가 없어 항상 사람이 확인한다
      AppState.scores[ev.id] = {};
      judged.columns.forEach(col => {
        const s = newScoreRecord();
        s.source = 'gemini';
        Object.assign(s, { items: { ...col.items }, rawItems: { ...col.rawItems }, grades: { ...col.grades }, writtenTotal: col.writtenTotal, rawTotal: col.rawTotal, totalBlank: col.totalBlank });
        Object.keys(col.items).forEach(k => { if (col.items[k] !== '') s.unreviewed[k] = 'ai'; });
        if (!col.pass) {
          s.unreviewed['__ai'] = 'fix';
          col.reasons.forEach(r => { if (r.key && r.key !== '__total') s.flags[r.key] = r.msg; });
          s.review = { reasons: col.reasons, diffs: col.diffs, note: col.note, done: {} };
        }
        AppState.scores[ev.id][col.vendorId] = s;
        run3StageInspectionForVendor(ev.id, col.vendorId, true, { noSave: true });
        if (col.suggestions.length) s.logs = [...col.suggestions, ...s.logs];
        if (col.note) s.logs = [`⚠️ ${col.note}`, ...s.logs];
      });
      return judged.columns.every(c => c.pass) ? 'pass' : 'check';
    }

    function resetEvaluatorMeta(ev) {
      ev.nameConfirmed = false;
      ev.fileHash = '';
      ev.batch = null;
      ev.excluded = null;
    }
```

- [ ] **Step 4: AI 기록은 검수에서 값을 바꾸지 않게 한다**

`run3StageInspectionForVendor`의 `const s = ensureScoreSlot(...)` 다음 줄에 추가:

```js
      if (s.source === 'gemini') return inspectAiRecord(s, opts);
```

함수 바로 위에 추가:

```js
    // AI 판독 기록은 검사만 한다. 값은 바꾸지 않고, 합계를 맞추는 대체값은 '수정 후보'로만 남긴다.
    function inspectAiRecord(s, opts) {
      const criteria = AppState.settings.criteria;
      const st = refreshScoreStatus(s);
      const logs = [];
      if (st.sumDiffers) {
        criteria.forEach(c => {
          const set = rubricSet(c), cur = parseFloat(s.items[c.id]);
          digitVariants(cur).forEach(to => {
            if (to > 0 && to <= c.maxScore && (!set.length || set.includes(to)) && r4(st.calculatedSum - cur + to) === r4(st.writtenTotal))
              logs.push(`수정 후보: [${c.name}] ${cur} → ${to} (원본 확인 필요)`);
          });
        });
      }
      s.stages = [
        { n: 1, state: st.hasEmpty || st.sumDiffers ? 'fail' : 'pass', note: st.hasEmpty ? '빈 항목 있음' : st.sumDiffers ? `항목 합계 ${st.calculatedSum} ≠ 표기 총점 ${st.writtenTotal}` : '합계 대조 통과' },
        { n: 2, state: 'skip', note: 'AI 판독 — 재판독 비교는 판독 시 수행' },
        { n: 3, state: 'skip', note: 'AI 판독값은 자동 보정하지 않음' }
      ];
      s.logs = logs;
      s.passStage = st.isValid ? 1 : 0;
      if (!opts.noSave) saveAppState();
      return s;
    }
```

- [ ] **Step 5: 사진 준비를 분리**

`processUploadedSheetImage` 위에 추가:

```js
    // 사진 1장 → 격자 감지, 저장용 JPEG, 성명 크롭, 칸 크롭. 화면 요소를 건드리지 않는다.
    async function prepareSheetPhoto(dataUrl) {
      const { criteria, vendors } = AppState.settings;
      const img = await loadImageElement(dataUrl);
      assertUsablePhoto(img);
      const work = imageToWorkCanvas(img, 2200);
      await new Promise(r => setTimeout(r, 20));
      const loc = locateSheetCells(work, criteria.length, vendors.length);
      const canvas = loc.ok ? loc.aligned : work;
      const landscape = canvas.width >= canvas.height;
      const nameCanvas = cropRectCanvas(canvas, loc.ok ? sheetNameRect(loc) : landscape
        ? { x: canvas.width * 0.55, y: canvas.height * 0.84, w: canvas.width * 0.4, h: canvas.height * 0.13 }
        : { x: canvas.width * 0.40, y: canvas.height * 0.10, w: canvas.width * 0.55, h: canvas.height * 0.15 }, 1);
      return { canvas, loc, fullJpeg: canvas.toDataURL('image/jpeg', 0.88), nameCanvas, cellCrops: loc.ok ? makeCellCrops(loc) : {} };
    }
```

`processUploadedSheetImage` 안에서:
1. `setProgress('이미지 불러오는 중...')`부터 `nameCropCanvas.getContext('2d').drawImage(nameCanvas, 0, 0);`까지를 다음으로 교체:

```js
        setProgress('이미지 불러오고 표 위치를 감지하는 중...');
        const prep = await prepareSheetPhoto(base64);
        const { loc, nameCanvas, fullJpeg } = prep;
        const sheetCanvas = prep.canvas;
        const preview = document.getElementById('sheetCanvas');
        preview.width = sheetCanvas.width;
        preview.height = sheetCanvas.height;
        preview.getContext('2d').drawImage(sheetCanvas, 0, 0);
        const nameCropCanvas = document.getElementById('nameCropCanvas');
        nameCropCanvas.width = nameCanvas.width;
        nameCropCanvas.height = nameCanvas.height;
        nameCropCanvas.getContext('2d').drawImage(nameCanvas, 0, 0);
```

`const criteria = …, vendors = …;` 줄은 유지한다.

2. `activeEv.mappedName = …;`(fresh slot 블록) 다음에 `resetEvaluatorMeta(activeEv);`를 추가한다.
3. `const fullJpeg = sheetCanvas.toDataURL(...)` 줄을 삭제한다.
4. Gemini `try` 블록 본문을 교체:

```js
            setProgress('Gemini Vision AI 판독 중 (실패 항목이 있으면 한 번 더 읽습니다)...');
            const judged = await readSheetWithAi(fullJpeg);
            aiParsed = judged.parsed;
            applyJudgedSheet(activeEv, judged);
            engine = 'gemini';
            if (judged.rereadError) note = `재판독 실패: ${judged.rereadError}`;
```

5. `let cellCrops = loc.ok ? makeCellCrops(loc) : {};`를 `let cellCrops = prep.cellCrops;`로 바꾼다.
6. `activeEv.engine = engine;` 다음에 `activeEv.fileHash = file ? SSBatch.hashBytes(new Uint8Array(await file.arrayBuffer())) : '';`를 추가한다.

- [ ] **Step 6: 성명 확인 표시와 칸 초기화**

`handleManualNameChange`의 `activeEv.realName = val.trim();` 다음:

```js
      activeEv.nameConfirmed = !!val.trim();          // 사람이 직접 입력
```

`runNameOcrOnActiveCrop`의 `handleManualNameChange(clean);` 다음 줄에 AI가 읽은 이름은 미확인으로 되돌리는 코드를 추가한다:

```js
          const target = AppState.evaluators.find(e => e.id === AppState.activeEvaluatorId);
          if (target) { target.nameConfirmed = false; saveAppState(); }
```

`resetActiveEvaluatorSlot`과 `generateSyntheticSheetForActiveSlot`에서 `activeEv.mappedName = …` 대입 다음에 `resetEvaluatorMeta(activeEv);`를 추가한다.

- [ ] **Step 7: 확인** — Run: `node --test tests/*.test.mjs` (PASS). 브라우저에서 API 키를 설정하고(사용자가 직접 입력) `평가위원A.png`를 한 장 등록한다. 판독이 끝나고, 실패 열은 Step 3에서 "확인필요"이며, `[재검수]`를 눌러도 값이 바뀌지 않아야 한다. 키를 지우면 로컬 OCR이 이전처럼 동작해야 한다.

- [ ] **Step 8: Commit** — `git commit -am "feat: AI 판독에 검증·재판독 판정 적용, AI 값 자동 보정 중단"`

---

### Task 9: 일괄 등록 화면 (설계 2)

**Files:** Modify `index.html` — Step 2 마크업(394행, 445행 부근), 새 모달, 새 JS 섹션 `11b`, `renderEvaluatorSlotGrid`, `loadAppState`, `handleImageUpload`, `resetActiveEvaluatorSlot`, `saveSettingsAndProceed`, `openResetModal`

**Interfaces:**
- Consumes: Task 6–8 전부
- Produces: `openBatchPicker(files)`, `startBatch()`, `resumeBatch(ids)`, `retryBatchSlot(evId)`, `renderBatchStatus()`, 전역 `batchRunning`

- [ ] **Step 1: 마크업** — 445행 갤러리 `<label>` 바로 앞에 추가(`capture` 없음):

```html
              <label class="w-full flex items-center justify-center gap-2.5 py-3 px-4 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-black cursor-pointer active:scale-95 transition">
                <span class="whitespace-nowrap">🗂️ 여러 장 한 번에 등록</span>
                <input type="file" accept="image/*" multiple class="hidden" onchange="openBatchPicker(event.target.files); event.target.value = '';" />
              </label>
```

`<div id="evaluatorSlotGrid" …>` 바로 앞에 `<div id="batchStatusBar" class="hidden"></div>`를 추가하고, `navigationWarningModal` 앞에 모달을 추가:

```html
  <div id="batchModal" class="fixed inset-0 z-50 flex items-center justify-center p-3 bg-slate-950/80 hidden">
    <div class="w-full max-w-xl max-h-[92vh] flex flex-col bg-slate-900 border border-slate-700 rounded-2xl p-4 space-y-3">
      <h3 class="text-sm font-bold text-white">사진 순서와 위원 배정 확인</h3>
      <p id="batchModalNotice" class="text-xs text-amber-300"></p>
      <div id="batchModalList" class="flex-1 overflow-y-auto space-y-2"></div>
      <div class="grid grid-cols-2 gap-2">
        <button onclick="closeBatchModal()" class="py-2.5 rounded-xl bg-slate-800 text-slate-200 text-xs font-bold">취소</button>
        <button onclick="startBatch()" id="btnBatchStart" class="py-2.5 rounded-xl bg-indigo-600 text-white text-xs font-black disabled:opacity-40">판독 시작</button>
      </div>
    </div>
  </div>
```

- [ ] **Step 2: JS 추가** — `// 12. STEP 3 CONTROLLER` 주석 앞에 추가:

```js
    // =======================================================================
    // 11b. BATCH REGISTRATION
    // =======================================================================
    let batchPhotos = [];            // { file, name, shotAt, hash, url, error }
    let batchSortedBy = 'name';
    let batchRunning = false;

    function slotIsUsed(ev) {
      return AppState.settings.vendors.some(v => { const s = AppState.scores[ev.id]?.[v.id]; return s && (s.source !== 'none' || s.edited); });
    }
    function guardBatchRunning() {
      if (batchRunning) showToast('일괄 판독 중입니다', '판독이 끝난 뒤에 다시 시도해 주세요.');
      return batchRunning;
    }
    function fileToDataUrl(file) {
      return new Promise((resolve, reject) => {
        const r = new FileReader();
        r.onload = () => resolve(r.result);
        r.onerror = () => reject(new Error('파일을 읽을 수 없습니다.'));
        r.readAsDataURL(file);
      });
    }

    async function openBatchPicker(fileList) {
      const files = [...(fileList || [])];
      if (!files.length || guardBatchRunning()) return;
      if (!hasGeminiKey()) { openGeminiModal(); showToast('AI 키 필요', '일괄 판독에는 Gemini API Key가 필요합니다.', 5000); return; }
      const photos = [];
      for (const file of files) {
        const p = { file, name: file.name, shotAt: null, hash: '', url: URL.createObjectURL(file), error: '' };
        try {
          const buffer = await file.arrayBuffer();                 // 촬영 시각은 canvas 변환 전 원본에서 읽는다
          p.shotAt = SSBatch.readShotTime(buffer);
          p.hash = SSBatch.hashBytes(new Uint8Array(buffer));
          assertUsablePhoto(await loadImageElement(p.url));
        } catch (e) {
          p.error = `열 수 없는 사진입니다. JPG로 변환해 주세요. (${e.message})`;
        }
        photos.push(p);
      }
      const sorted = SSBatch.sortPhotos(photos);
      batchPhotos = sorted.list;
      batchSortedBy = sorted.by;
      renderBatchModal();
      document.getElementById('batchModal').classList.remove('hidden');
    }

    function renderBatchModal() {
      const slots = SSBatch.freeSlots(AppState.evaluators, slotIsUsed);
      const dups = SSBatch.markDuplicates(batchPhotos, AppState.evaluators.filter(e => e.hasImage).map(e => e.fileHash));
      const short = Math.max(0, batchPhotos.length - slots.length);
      const problems = [];
      if (batchSortedBy === 'name') problems.push('촬영 시각이 없는 사진이 있어 파일명 순서로 정렬했습니다. 촬영 순서를 확인하세요.');
      if (short) problems.push(`빈 칸이 ${slots.length}개라 ${short}장이 남습니다. 사진을 빼거나 Step 1에서 위원 수를 늘리세요.`);
      document.getElementById('batchModalNotice').textContent = problems.join(' ');
      document.getElementById('batchModalList').innerHTML = batchPhotos.map((p, i) => {
        const ev = AppState.evaluators.find(e => e.id === slots[i]);
        const warn = p.error || (dups[i] === 'registered' ? '이미 등록한 파일입니다. 빼 주세요.' : dups[i] === 'selected' ? '같은 파일을 두 번 선택했습니다. 빼 주세요.' : '');
        return `<div class="flex items-center gap-2 p-2 rounded-xl border ${warn || !ev ? 'border-rose-500 bg-rose-950/40' : 'border-slate-700 bg-slate-950'}">
          <img src="${p.url}" alt="" class="w-16 h-16 object-cover rounded-lg flex-shrink-0" />
          <div class="flex-1 min-w-0 text-[11px] text-slate-300">
            <div class="font-black text-white">${ev ? `평가위원 ${esc(ev.code)}` : '배정할 칸 없음'}</div>
            <div class="truncate">${esc(p.name)}</div>
            <div class="text-slate-500">${p.shotAt ? esc(p.shotAt.slice(0, 19)) : '촬영 시각 없음'}</div>
            ${warn ? `<div class="text-rose-300 font-bold">${esc(warn)}</div>` : ''}
          </div>
          <button onclick="moveBatchPhoto(${i}, -1)" class="px-2 py-1 rounded bg-slate-800 text-white" aria-label="위로">▲</button>
          <button onclick="moveBatchPhoto(${i}, 1)" class="px-2 py-1 rounded bg-slate-800 text-white" aria-label="아래로">▼</button>
          <button onclick="removeBatchPhoto(${i})" class="px-2 py-1 rounded bg-rose-900 text-white" aria-label="제외">✕</button>
        </div>`;
      }).join('');
      document.getElementById('btnBatchStart').disabled = !batchPhotos.length || short > 0 || dups.some(Boolean) || batchPhotos.some(p => p.error);
    }

    function moveBatchPhoto(i, d) {
      const j = i + d;
      if (j < 0 || j >= batchPhotos.length) return;
      [batchPhotos[i], batchPhotos[j]] = [batchPhotos[j], batchPhotos[i]];
      renderBatchModal();
    }
    function removeBatchPhoto(i) {
      URL.revokeObjectURL(batchPhotos[i].url);
      batchPhotos.splice(i, 1);
      renderBatchModal();
    }
    function closeBatchModal() {
      batchPhotos.forEach(p => URL.revokeObjectURL(p.url));
      batchPhotos = [];
      document.getElementById('batchModal').classList.add('hidden');
    }

    // 모든 사진을 배정 칸과 함께 IndexedDB 에 먼저 저장한 뒤 판독한다.
    async function startBatch() {
      const slots = SSBatch.freeSlots(AppState.evaluators, slotIsUsed);
      const picked = [...batchPhotos];
      if (!picked.length || picked.length > slots.length) return;
      document.getElementById('btnBatchStart').disabled = true;
      batchRunning = true;
      const ids = [];
      try {
        for (let i = 0; i < picked.length; i++) {
          document.getElementById('batchModalNotice').textContent = `사진 저장 중... ${i + 1}/${picked.length}`;
          const ev = AppState.evaluators.find(e => e.id === slots[i]);
          const prep = await prepareSheetPhoto(await fileToDataUrl(picked[i].file));
          if (!await saveImageToDB(ev.id, prep.fullJpeg, prep.nameCanvas.toDataURL('image/png'), prep.cellCrops))
            throw new Error('기기에 사진을 저장하지 못했습니다. 저장 공간을 확인해 주세요.');
          resetEvaluatorMeta(ev);
          Object.assign(ev, { hasImage: true, capturedAt: new Date().toISOString(), realName: '', mappedName: `평가위원 ${ev.code}`, fileHash: picked[i].hash,
            batch: { state: 'queued', error: '', shotAt: picked[i].shotAt, gridOk: prep.loc.ok } });
          delete cropCache[ev.id];
          AppState.scores[ev.id] = {};
          AppState.settings.vendors.forEach(v => ensureScoreSlot(ev.id, v.id));
          saveAppState();
          ids.push(ev.id);
        }
      } catch (e) {
        showToast('사진 저장 실패', e.message, 8000);
      }
      batchRunning = false;
      closeBatchModal();
      renderEvaluatorSlotGrid();
      if (ids.length) await resumeBatch(ids);
    }

    // 사람이 이미 손댄 칸은 다시 판독해 덮어쓰지 않는다.
    function pendingBatchIds() {
      return AppState.evaluators.filter(ev => ev.batch && (ev.batch.state === 'queued' || ev.batch.state === 'reading') && !hasHumanInput(ev)).map(ev => ev.id);
    }
    function hasHumanInput(ev) {
      return AppState.settings.vendors.some(v => { const s = AppState.scores[ev.id]?.[v.id]; return s && (s.edited || s.confirmed); });
    }

    async function processBatchSheet(evId) {
      const ev = AppState.evaluators.find(e => e.id === evId);
      const record = await getImageFromDB(evId);
      if (!ev || !record || !record.fullImage) throw Object.assign(new Error('저장된 사진이 없습니다. 다시 등록해 주세요.'), { kind: 'request' });
      const judged = await readSheetWithAi(record.fullImage);
      if (hasHumanInput(ev)) return { state: 'check' };       // 판독 중 직접 입력한 값을 보존
      const state = applyJudgedSheet(ev, judged);
      ev.engine = 'gemini';
      if (!ev.batch.gridOk) {
        const img = await loadImageElement(record.fullImage);
        let crops = {};
        try { crops = makeAiCellCrops(imageToWorkCanvas(img, 2200), judged.parsed); } catch (e) { console.warn('AI cell crops failed:', e); }
        await saveImageToDB(evId, record.fullImage, record.nameCrop, crops);
        cropCache[evId] = crops;
      }
      return { state };
    }

    async function resumeBatch(ids = pendingBatchIds()) {
      if (!ids.length || guardBatchRunning()) return;
      if (!hasGeminiKey()) { openGeminiModal(); showToast('AI 키 필요', '일괄 판독에는 Gemini API Key가 필요합니다.', 5000); return; }
      batchRunning = true;
      let result;
      try {
        result = await SSBatch.runBatch({
          ids,
          process: processBatchSheet,
          wait: async ms => { renderBatchStatus(`사용 한도에 걸려 ${Math.ceil(ms / 1000)}초 기다립니다. 이후 1장씩 처리합니다.`); await sleepMs(ms); },
          onState: (id, state, message) => {
            const ev = AppState.evaluators.find(e => e.id === id);
            if (!ev || !ev.batch) return;
            ev.batch.state = state;
            ev.batch.error = state === 'failed' ? message : '';
            saveAppState();
            renderEvaluatorSlotGrid();
            renderBatchStatus();
            if (AppState.currentStep === 3) renderStep3();
          }
        });
      } finally {
        batchRunning = false;
      }
      if (AppState.currentStep === 2) await renderStep2();
      const names = AppState.evaluators.map(e => (e.realName || '').trim()).filter(Boolean);
      const repeated = [...new Set(names.filter((n, i) => names.indexOf(n) !== i))];
      renderBatchStatus(result.stopped ? `판독을 멈췄습니다: ${result.stopped.message}` : '');
      if (repeated.length) showToast('⚠️ 성명 중복', `${repeated.join(', ')} — 같은 점수표를 두 번 촬영했는지 확인하세요.`, 10000);
      else showToast(result.stopped ? '⚠️ 일괄 판독 중단' : '일괄 판독 완료', `완료 ${result.done.length}장 · 실패 ${result.failed.length}장 · 남음 ${result.remaining.length}장`, 7000);
    }

    async function retryBatchSlot(evId) {
      const ev = AppState.evaluators.find(e => e.id === evId);
      if (!ev || !ev.batch || guardBatchRunning()) return;
      if (hasHumanInput(ev) && !confirm('직접 입력한 점수가 다시 판독한 값으로 바뀝니다. 계속할까요?')) return;
      AppState.settings.vendors.forEach(v => { AppState.scores[evId][v.id] = newScoreRecord(); });
      ev.batch.state = 'queued';
      saveAppState();
      await resumeBatch([evId]);
    }

    function renderBatchStatus(message) {
      const bar = document.getElementById('batchStatusBar');
      if (!bar) return;
      if (message !== undefined) bar.dataset.message = message;
      const note = bar.dataset.message || '';
      const pending = pendingBatchIds();
      const failed = AppState.evaluators.filter(e => e.batch && e.batch.state === 'failed');
      const show = batchRunning || pending.length || failed.length || note;
      bar.className = show ? 'p-3 rounded-xl border border-indigo-500/40 bg-indigo-950/40 text-xs text-indigo-100 space-y-2' : 'hidden';
      bar.innerHTML = !show ? '' : `
        <div class="font-bold">${batchRunning ? '일괄 판독 중...' : pending.length ? `판독하지 않은 사진 ${pending.length}장` : '일괄 판독 결과'} ${esc(note)}</div>
        ${!batchRunning && pending.length ? '<button onclick="resumeBatch()" class="px-3 py-1.5 rounded-lg bg-indigo-600 text-white font-black">이어서 판독</button>' : ''}
        ${failed.map(e => `<div class="flex items-center gap-2"><span class="flex-1 min-w-0">평가위원 ${esc(e.code)} 실패: ${esc(e.batch.error)}</span>
          <button onclick="retryBatchSlot('${e.id}')" class="px-2 py-1 rounded bg-slate-800 font-bold whitespace-nowrap">다시 판독</button>
          <button onclick="AppState.activeEvaluatorId='${e.id}'; goToStep(3)" class="px-2 py-1 rounded bg-slate-800 font-bold whitespace-nowrap">직접 입력</button></div>`).join('')}`;
    }

    function batchSlotLabel(ev) {
      if (!ev.batch) return '';
      if (ev.batch.state === 'queued') return '대기';
      if (ev.batch.state === 'reading') return '판독 중';
      if (ev.batch.state === 'failed') return '실패';
      return AppState.settings.vendors.every(v => evaluateScoreStatus(AppState.scores[ev.id]?.[v.id], AppState.settings.criteria).isValid) ? '통과' : '확인 필요';
    }
```

- [ ] **Step 3: 기존 코드 연결**
  - `renderEvaluatorSlotGrid`: 이름 `<span>`의 내용 `${ev.realName ? esc(ev.realName) : (isUnregistered ? '미등록' : '스캔완료')}`을 `${ev.excluded ? '제외' : [batchSlotLabel(ev), ev.realName ? esc(ev.realName) : ''].filter(Boolean).join(' · ') || (isUnregistered ? '미등록' : '스캔완료')}`로 교체하고, 함수 끝에 `renderBatchStatus();`를 추가한다.
  - `loadAppState`: `ensureActiveSelection();` 앞에 `AppState.evaluators.forEach(ev => { if (ev.batch && ev.batch.state === 'reading') ev.batch.state = 'queued'; });`
  - `handleImageUpload`, `resetActiveEvaluatorSlot`, `generateSyntheticSheetForActiveSlot`, `saveSettingsAndProceed`, `openResetModal`, `loadSampleCriteriaPresetOnly`, `analyzeEvaluationTemplateImage`: 첫 줄에 `if (guardBatchRunning()) return;`
  - `setEvaluatorCount`: 첫 줄에 `if (updateState && guardBatchRunning()) return;` (화면 갱신 호출은 통과)
  - Step 1의 평가항목·제안사 추가/삭제 함수(`addVendorRow`, `deleteVendorRow`, `addCriteriaRow`, `deleteCriteriaRow`)에도 첫 줄에 `if (guardBatchRunning()) return;`

- [ ] **Step 4: 화면 확인** — API 키를 사용자가 입력한 상태에서 `평가위원A.png`~`평가위원G.png` 7장을 선택한다.
  1. 시작 전에는 네트워크 요청이 없다. PNG에는 EXIF가 없으므로 파일명 순서 안내가 뜬다.
  2. 같은 파일을 두 번 고르면 시작 버튼이 비활성화된다. 8장 이상이면 빈 칸 부족 안내가 뜬다.
  3. 판독 중 새로고침 → 완료 칸은 남고 `[이어서 판독]`이 보인다.
  4. 네트워크를 끊으면 새 요청이 멈추고 원인이 표시된다.
  5. 키를 지우면 시작하지 않고 키 설정 창이 뜬다.

- [ ] **Step 5: Commit** — `git commit -am "feat: 점수표 사진 일괄 등록 화면 추가"`

---

### Task 10: 검수 화면과 성명 확인 (설계 4)

**Files:** Modify `index.html` — Step 3 배너(522행 부근), 새 모달, 새 JS 섹션 `12b`, `renderStep3`, `confirmCurrentVendor`

**Interfaces:**
- Consumes: `SSJudge.buildReviewQueue`, `resolveReviewItem`, `canConfirmColumn`, `approveException`
- Produces: `judgeState()`, `openReview()`, `openNameReview()`, `updateReviewButtons()`

- [ ] **Step 1: 마크업** — 522행 `전원 AI 재판독` 버튼 앞에 추가:

```html
          <button onclick="openReview()" id="btnOpenReview" class="px-3 py-2.5 rounded-xl bg-amber-500 text-slate-950 text-xs font-black whitespace-nowrap">확인 필요 검수</button>
          <button onclick="openNameReview()" id="btnOpenNameReview" class="px-3 py-2.5 rounded-xl bg-slate-800 text-slate-200 border border-slate-700 text-xs font-bold whitespace-nowrap">성명 확인</button>
```

`batchModal` 다음에 추가:

```html
  <div id="reviewModal" class="fixed inset-0 z-50 flex items-center justify-center p-2 bg-slate-950/90 hidden">
    <div class="w-full max-w-2xl max-h-[96vh] flex flex-col bg-slate-900 border border-slate-700 rounded-2xl p-4 gap-3">
      <div class="flex items-center justify-between gap-2">
        <h3 id="reviewTitle" class="text-sm font-bold text-white min-w-0"></h3>
        <button onclick="closeReview()" class="px-3 py-1.5 rounded-lg bg-slate-800 text-slate-200 text-xs font-bold">닫기</button>
      </div>
      <div id="reviewBody" class="flex-1 overflow-y-auto space-y-3"></div>
    </div>
  </div>
```

- [ ] **Step 2: JS 추가** — 섹션 11b 다음에 추가:

```js
    // =======================================================================
    // 12b. FOCUSED REVIEW (suspect items only) & NAME CHECK
    // =======================================================================
    let reviewIndex = 0;

    function judgeState() {
      return { evaluators: AppState.evaluators, scores: AppState.scores, vendors: AppState.settings.vendors, criteria: AppState.settings.criteria };
    }
    function updateReviewButtons() {
      const n = SSJudge.buildReviewQueue(judgeState()).length;
      const b = document.getElementById('btnOpenReview');
      if (b) { b.textContent = `확인 필요 ${n}건 검수`; b.disabled = !n; b.classList.toggle('opacity-40', !n); }
      const names = AppState.evaluators.filter(e => e.hasImage && !e.excluded && !(e.nameConfirmed && e.realName)).length;
      const nb = document.getElementById('btnOpenNameReview');
      if (nb) nb.textContent = names ? `성명 확인 ${names}명` : '성명 확인 완료';
    }

    function openReview() { reviewIndex = 0; document.getElementById('reviewModal').classList.remove('hidden'); renderReview(); }
    function closeReview() {
      document.getElementById('reviewModal').classList.add('hidden');
      if (AppState.currentStep === 3) renderStep3(); else if (AppState.currentStep === 4) renderStep4(); else renderEvaluatorSlotGrid();
    }
    function moveReview(d) { reviewIndex += d; renderReview(); }

    async function renderReview() {
      const queue = SSJudge.buildReviewQueue(judgeState());
      const body = document.getElementById('reviewBody'), title = document.getElementById('reviewTitle');
      if (!queue.length) { title.textContent = '검수할 항목이 없습니다'; body.innerHTML = ''; updateReviewButtons(); return; }
      reviewIndex = Math.max(0, Math.min(reviewIndex, queue.length - 1));
      const item = queue[reviewIndex];
      const ev = AppState.evaluators.find(e => e.id === item.evaluatorId);
      const vendor = AppState.settings.vendors.find(v => v.id === item.vendorId);
      const s = ensureScoreSlot(ev.id, vendor.id);
      const criteria = AppState.settings.criteria;
      const st = evaluateScoreStatus(s, criteria);
      const crops = await getCellCrops(ev.id);
      const allKeys = [...criteria.map(c => c.id), '__total'];
      const keys = item.key ? [item.key] : allKeys;
      const label = k => k === '__total' ? '적힌 총점' : criteria.find(c => c.id === k).name;
      const valueOf = k => k === '__total' ? s.writtenTotal : s.items[k];
      const reasons = ((s.review && s.review.reasons) || []).filter(r => !item.key || r.key === item.key).map(r => r.msg).filter(Boolean);

      title.textContent = `${reviewIndex + 1}/${queue.length} · 평가위원 ${ev.code} · ${vendor.code} ${vendorDisplayName(vendor)}${item.key ? ` · ${label(item.key)}` : ' · 열 전체'}`;

      const rows = keys.map(k => {
        const diff = s.review && s.review.diffs && s.review.diffs[k];
        const crop = crops[`${vendor.id}|${k}`];
        const pick = (v, tag) => v === '' || v === undefined ? '' :
          `<button onclick="setReviewValue('${k}', ${Number(v)}, ${item.key ? 'true' : 'false'})" class="px-3 py-2 rounded-lg bg-indigo-700 text-white text-xs font-black">${tag} ${Number(v)}</button>`;
        return `<div class="p-3 rounded-xl bg-slate-950 border border-slate-800 space-y-2">
          <div class="text-xs font-bold text-slate-200">${esc(label(k))}</div>
          ${crop ? `<img src="${crop}" alt="원본 칸" class="w-full max-h-40 object-contain bg-white rounded-lg" />` : '<div class="text-[11px] text-amber-300">칸을 잘라내지 못했습니다. 원본 전체를 확인하세요.</div>'}
          <div class="flex flex-wrap items-center gap-2">
            ${diff ? pick(diff[0], '1차') + pick(diff[1], '2차') : item.key ? pick(valueOf(k), '1차') : ''}
            <input type="number" inputmode="decimal" step="any" data-review-key="${k}" value="${esc(valueOf(k))}" class="w-28 bg-slate-900 border border-slate-600 rounded-lg px-2 py-2 text-sm text-white font-bold"
              onkeydown="if (event.key === 'Enter') { event.preventDefault(); ${item.key ? `setReviewValue('${k}', this.value, true)` : 'confirmReviewItem()'}; }"
              ${item.key ? '' : `onchange="setReviewValue('${k}', this.value, false)"`} />
            ${s.grades && s.grades[k] ? `<span class="text-[11px] text-slate-400">원본 등급: ${s.grades[k] === 'su' ? '수' : '우'}</span><button onclick="clearReviewGrade('${k}')" class="text-[11px] underline text-slate-300">등급을 잘못 읽음</button>` : ''}
          </div></div>`;
      }).join('');

      const canException = s.confirmed && (st.statusType === 'mismatch' || st.statusType === 'grade');
      body.innerHTML = `
        <div class="text-xs text-amber-200 space-y-1">
          ${(reasons.length ? reasons : [st.statusLabel]).map(m => `<div>• ${esc(m)}</div>`).join('')}
          ${s.review && s.review.note ? `<div class="font-bold">${esc(s.review.note)}</div>` : ''}
          ${!item.key ? `<div class="font-mono">항목 합계 ${st.calculatedSum} / 적힌 총점 ${esc(s.writtenTotal === '' ? '(공란)' : s.writtenTotal)} — 현재 상태: ${esc(st.statusLabel)}</div>` : ''}
        </div>
        ${rows}
        <div class="grid grid-cols-2 sm:grid-cols-4 gap-2">
          <button onclick="moveReview(-1)" class="py-2.5 rounded-xl bg-slate-800 text-slate-200 text-xs font-bold">◀ 이전</button>
          <button onclick="viewEvaluatorSheetPhoto('${ev.id}')" class="py-2.5 rounded-xl bg-slate-800 text-slate-200 text-xs font-bold">원본 전체 보기</button>
          <button onclick="moveReview(1)" class="py-2.5 rounded-xl bg-slate-800 text-slate-200 text-xs font-bold">다음 ▶</button>
          ${canException
            ? '<button onclick="approveReviewException()" class="py-2.5 rounded-xl bg-rose-700 text-white text-xs font-black">사유 기록 후 예외 승인</button>'
            : item.key ? '<button onclick="setReviewValue(\'' + item.key + '\', document.querySelector(\'#reviewBody [data-review-key]\').value, true)" class="py-2.5 rounded-xl bg-amber-500 text-slate-950 text-xs font-black">입력값으로 확정</button>'
            : `<button onclick="confirmReviewItem()" ${SSJudge.canConfirmColumn(s, criteria) ? '' : 'disabled'} class="py-2.5 rounded-xl bg-amber-500 text-slate-950 text-xs font-black disabled:opacity-40">원본 확인 완료</button>`}
        </div>
        ${s.confirmed && st.statusType === 'grade' ? '<p class="text-[11px] text-slate-400">점수를 정정하거나 예외 승인하세요.</p>' : ''}`;
      const first = body.querySelector('[data-review-key]');
      if (first && item.key) first.focus();
      updateReviewButtons();
    }

    function currentReview() {
      const item = SSJudge.buildReviewQueue(judgeState())[reviewIndex];
      return item ? { item, s: ensureScoreSlot(item.evaluatorId, item.vendorId) } : null;
    }

    // resolve=true 는 칸 단위 항목: 값을 정하면 다음 의심 항목으로 넘어간다.
    function setReviewValue(key, value, resolve) {
      const cur = currentReview();
      if (!cur) return;
      const { s } = cur, parsed = parseNumInput(value);
      const before = key === '__total' ? s.writtenTotal : s.items[key];
      if (parsed !== before) {
        if (key === '__total') { s.writtenTotal = parsed; if (parsed !== '') s.totalBlank = false; }
        else s.items[key] = parsed;
        markManualEdit(s, key === '__total' ? null : key);
      }
      if (resolve) {
        if (parsed === '') { showToast('값이 필요합니다', '원본의 점수를 입력해 주세요.'); return; }
        SSJudge.resolveReviewItem(s, AppState.settings.criteria, key);
      }
      refreshScoreStatus(s);
      saveAppState();
      renderReview();
    }

    function confirmReviewItem() {
      const cur = currentReview();
      if (!cur) return;
      document.querySelectorAll('#reviewBody [data-review-key]').forEach(input => {
        const k = input.dataset.reviewKey, v = parseNumInput(input.value);
        const before = k === '__total' ? cur.s.writtenTotal : cur.s.items[k];
        if (v === before) return;
        if (k === '__total') { cur.s.writtenTotal = v; if (v !== '') cur.s.totalBlank = false; } else cur.s.items[k] = v;
        markManualEdit(cur.s, k === '__total' ? null : k);
      });
      if (!SSJudge.resolveReviewItem(cur.s, AppState.settings.criteria, null)) showToast('확인할 수 없습니다', '빈칸이나 배점 초과를 먼저 수정해 주세요.');
      refreshScoreStatus(cur.s);
      saveAppState();
      renderReview();
    }

    function clearReviewGrade(key) {
      const cur = currentReview();
      if (!cur || !cur.s.grades) return;
      delete cur.s.grades[key];
      cur.s.exception = null;
      refreshScoreStatus(cur.s);
      saveAppState();
      renderReview();
    }

    function approveReviewException() {
      const cur = currentReview();
      if (!cur) return;
      const reason = prompt('예외 승인 사유를 입력하세요. PDF와 엑셀에 남습니다.');
      if (reason === null) return;
      if (!SSJudge.approveException(cur.s, AppState.settings.criteria, reason)) { showToast('승인할 수 없습니다', '사유를 입력해야 합니다.'); return; }
      refreshScoreStatus(cur.s);
      saveAppState();
      renderReview();
    }

    async function openNameReview() {
      document.getElementById('reviewModal').classList.remove('hidden');
      document.getElementById('reviewTitle').textContent = '평가위원 성명 확인';
      const list = AppState.evaluators.filter(e => e.hasImage && !e.excluded);
      const records = await Promise.all(list.map(e => getImageFromDB(e.id)));
      document.getElementById('reviewBody').innerHTML = list.map((ev, i) => `
        <div class="p-3 rounded-xl border ${ev.nameConfirmed ? 'border-emerald-500/40 bg-emerald-950/20' : 'border-amber-500/60 bg-slate-950'} space-y-2">
          <div class="text-xs font-bold text-slate-200">평가위원 ${esc(ev.code)} ${ev.nameConfirmed ? '· 확인됨' : ''}</div>
          ${records[i] && records[i].nameCrop ? `<img src="${records[i].nameCrop}" alt="성명란" class="w-full max-h-24 object-contain bg-white rounded-lg" />` : '<div class="text-[11px] text-amber-300">성명란 사진이 없습니다.</div>'}
          <div class="flex gap-2">
            <input type="text" id="nameReview-${ev.id}" value="${esc(ev.realName || '')}" class="flex-1 min-w-0 bg-slate-900 border border-slate-600 rounded-lg px-2 py-2 text-sm text-white font-bold" onkeydown="if (event.key === 'Enter') confirmName('${ev.id}')" />
            <button onclick="viewEvaluatorSheetPhoto('${ev.id}')" class="px-3 rounded-lg bg-slate-800 text-slate-200 text-xs font-bold whitespace-nowrap">원본</button>
            <button onclick="confirmName('${ev.id}')" class="px-3 rounded-lg bg-amber-500 text-slate-950 text-xs font-black whitespace-nowrap">확인</button>
          </div>
        </div>`).join('') || '<p class="text-xs text-slate-400">등록된 평가표가 없습니다.</p>';
    }

    async function confirmName(evId) {
      const ev = AppState.evaluators.find(e => e.id === evId);
      const name = document.getElementById(`nameReview-${evId}`).value.trim();
      if (!ev || !name) { showToast('성명이 필요합니다', '성명란을 보고 입력해 주세요.'); return; }
      ev.realName = name;
      ev.mappedName = `평가위원 ${ev.code} (${name})`;
      ev.nameConfirmed = true;
      saveAppState();
      updateReviewButtons();
      await openNameReview();
    }
```

- [ ] **Step 3: 기존 코드 연결**
  - `renderStep3` 끝에 `updateReviewButtons();`
  - `confirmCurrentVendor`에서 `s.confirmed = true;`부터 `s.flags = {};`까지 4줄을 `if (!SSJudge.canConfirmColumn(s, AppState.settings.criteria)) { showToast('확인할 수 없습니다', '빈칸이나 배점 초과를 먼저 수정해 주세요.'); return; }`와 `SSJudge.confirmColumn(s);`로 교체한다.
  - `viewEvaluatorSheetPhoto`가 만드는 전체 화면 요소의 `z-index`가 `reviewModal`(z-50)보다 낮으면 `z-[80]`으로 올린다.

- [ ] **Step 4: 화면 확인** — PC(1280px)와 모바일(390px)에서 확인한다. 값 선택 후 다음 항목 이동, 숫자 입력 + Enter, 열 전체 화면, 칸 크롭이 없을 때 원본 보기, 이전·다음, 빈칸 열의 확인 버튼 비활성, 성명 7명 확인.

- [ ] **Step 5: Commit** — `git commit -am "feat: 의심 항목 검수 화면과 성명 확인 화면 추가"`

---

### Task 11: 발표 전 차단, 위원 제외, 예외 기록, 잠정 표시 (설계 5)

**Files:** Modify `index.html` — Step 4 마크업, 인쇄 CSS, PDF 템플릿, `calculateFinalAggregation`, `step4Tally`, `renderStep4`, `renderStep4MatrixTable`, `renderStep4Kpis`, `populatePrintablePdfTemplate`, `getKakaoSummaryText`, `buildSummaryRows`, `buildExcelWorkbook`, `requestGoToStep`, 내보내기 함수 8개

**Interfaces:**
- Consumes: `SSJudge.collectBlockers`, `judgeState()`, `openReview()`, `openNameReview()`
- Produces: `guardExport() -> boolean`, `excludeEvaluator(id)`, `includeEvaluator(id)`, `exceptionNotes() -> string[]`

- [ ] **Step 1: 마크업과 CSS**
  - `step4AiStatusBanner` 앞에 `<div id="step4BlockerPanel" class="hidden"></div>`
  - `@media print` 안에 추가:

```css
      body.provisional::before { content: '잠정 — 검수 미완료'; position: fixed; top: 40%; left: 0; right: 0; text-align: center; font-size: 48px; font-weight: 900; color: rgba(220, 38, 38, 0.45); transform: rotate(-20deg); z-index: 9999; }
```

  - PDF 템플릿의 `<!-- Notes -->` 앞에 `<div id="pdfExceptionNotes" style="font-size: 9.5px; color: #92400e; margin-bottom: 8px;"></div>`

- [ ] **Step 2: JS 추가** — `// 14. EXPORT` 주석 앞에:

```js
    const BLOCKER_LABEL = {
      noEvaluator: '집계할 평가위원이 없습니다', unregistered: '미등록 — 등록하거나 사유를 남기고 제외', unread: '판독 대기·실패 — 다시 판독하거나 직접 입력 후 확인',
      empty: '빈칸 — 반드시 수정', zero: '0점 — 원본 확인', over: '배점 초과 — 반드시 수정', grade: '등급·점수 불일치 — 정정 또는 예외 승인',
      mismatch: '합계 불일치 — 정정 또는 예외 승인', unconfirmed: '판독 확인 필요', totalBlank: '합계란 공란 — 원본 확인', name: '성명 미확인'
    };
    function currentBlockers() { return SSJudge.collectBlockers(judgeState()); }

    function guardExport() {
      const n = currentBlockers().length;
      if (!n) return true;
      showToast('⚠️ 잠정 결과는 내보낼 수 없습니다', `미해결 ${n}건을 처리해 주세요. Step 4 위쪽 목록에서 확인할 수 있습니다.`, 7000);
      return false;
    }

    function excludeEvaluator(id) {
      const ev = AppState.evaluators.find(e => e.id === id);
      if (!ev || ev.hasImage) return;
      const reason = (prompt(`${ev.mappedName}을(를) 모든 제안사 집계에서 제외합니다. 사유를 입력하세요.`) || '').trim();
      if (!reason) return;
      ev.excluded = { reason, at: Date.now() };
      saveAppState();
      renderStep4();
    }
    function includeEvaluator(id) {
      const ev = AppState.evaluators.find(e => e.id === id);
      if (!ev) return;
      ev.excluded = null;
      saveAppState();
      renderStep4();
    }

    function exceptionNotes() {
      const { criteria, vendors } = AppState.settings;
      const out = [];
      AppState.evaluators.forEach(ev => {
        if (ev.excluded) { out.push(`${ev.mappedName}: 집계 제외 — ${ev.excluded.reason}`); return; }
        vendors.forEach(v => {
          const s = AppState.scores[ev.id]?.[v.id];
          const st = evaluateScoreStatus(s, criteria);
          if (st.exceptionApplied) out.push(`${ev.mappedName} ${v.code}: 예외 승인(항목 합계 ${st.calculatedSum}점 반영) — ${s.exception.reason}`);
        });
      });
      return out;
    }

    function renderStep4Blockers() {
      const panel = document.getElementById('step4BlockerPanel');
      const list = currentBlockers();
      document.body.classList.toggle('provisional', list.length > 0);
      const excluded = AppState.evaluators.filter(e => e.excluded);
      const excludedHtml = excluded.map(e => `<div class="flex items-center gap-2"><span class="flex-1 min-w-0">${esc(e.mappedName)} 제외: ${esc(e.excluded.reason)}</span><button onclick="includeEvaluator('${e.id}')" class="px-2 py-1 rounded bg-slate-800 font-bold">제외 해제</button></div>`).join('');
      panel.className = `p-4 rounded-2xl border-2 text-xs space-y-2 ${list.length ? 'border-rose-500 bg-rose-950/50 text-rose-100' : 'border-emerald-500/40 bg-emerald-950/30 text-emerald-100'}`;
      panel.innerHTML = `<div class="text-sm font-black">${list.length ? `잠정 집계 — 미해결 ${list.length}건 (내보내기 차단)` : '확정 가능 — 미해결 항목 없음'}</div>
        ${list.length ? `<div class="flex flex-wrap gap-2"><button onclick="openReview()" class="px-3 py-1.5 rounded-lg bg-amber-500 text-slate-950 font-black">점수 검수</button><button onclick="openNameReview()" class="px-3 py-1.5 rounded-lg bg-slate-800 font-bold">성명 확인</button></div>` : ''}
        <div class="max-h-56 overflow-y-auto space-y-1">${list.map(b => {
          const ev = AppState.evaluators.find(e => e.id === b.evaluatorId);
          const v = AppState.settings.vendors.find(x => x.id === b.vendorId);
          return `<div class="flex items-center gap-2"><span class="flex-1 min-w-0">${esc([ev && `평가위원 ${ev.code}`, v && v.code].filter(Boolean).join(' '))} ${esc(BLOCKER_LABEL[b.type] || b.type)}</span>
            ${b.type === 'unregistered' ? `<button onclick="excludeEvaluator('${ev.id}')" class="px-2 py-1 rounded bg-slate-800 font-bold whitespace-nowrap">위원 제외</button>` : ''}</div>`;
        }).join('')}</div>${excludedHtml}`;
    }
```

- [ ] **Step 3: 내보내기 차단** — 아래 8개 함수의 첫 줄에 추가한다.

| 함수 | 추가할 줄 |
|---|---|
| `openKakaoShareModal`, `downloadCsvReport`, `handleSendEmail` | `if (!guardExport()) return;` |
| `downloadPdfReport` | `if (!guardExport()) return;` |
| `sharePdfToKakao`, `shareCsvToKakao`, `copyKakaoSummaryAndLaunch` | `closeKakaoModal(); if (!guardExport()) return;` |
| `executeEmailSend` | `closeEmailModal(); if (!guardExport()) return;` |

- [ ] **Step 4: 제외 위원과 예외를 집계·화면·출력에 반영**
  - `calculateFinalAggregation`: `if (!ev.hasImage) return;` → `if (!ev.hasImage || ev.excluded) return;`, `totalEvaluators: evaluators.length` → `totalEvaluators: evaluators.filter(e => !e.excluded).length`
  - `step4Tally`: 반복문 첫 줄 `if (ev.excluded) return;`
  - `renderStep4`: `renderStep4Blockers();`를 첫 줄에 추가
  - `renderStep4MatrixTable`: `const isRegistered = ev.hasImage;`를 `const isRegistered = ev.hasImage && !ev.excluded;`로 바꾸고, 미등록 셀의 문구를 `ev.excluded ? '제외' : (P ? '미등록' : '미등록 (집계 제외)')`로 바꾼다. 이름 칸의 `(미등록)`도 `ev.excluded ? '(제외)' : '(미등록)'`로 바꾼다.
  - `evaluatorNoteHtmlFull` 첫 줄: `if (ev.excluded) return '<span class="px-2.5 py-1 rounded-full text-[10px] bg-slate-700 text-slate-200 font-bold">집계 제외</span>';`
  - `populatePrintablePdfTemplate`: 셀의 `if (!ev.hasImage) return …` 앞에 `if (ev.excluded) return \`<td style="${cell}">제외</td>\`;`, 비고의 `if (!ev.hasImage)` 분기 앞에 `if (ev.excluded) { noteText = '집계 제외'; } else`를 붙인다. 함수 끝에 `document.getElementById('pdfExceptionNotes').innerHTML = exceptionNotes().map(t => \`※ ${esc(t)}\`).join('<br/>');`
  - `buildSummaryRows`: `let status = '정상완료';` 다음의 조건을 `if (ev.excluded) status = '집계 제외'; else if (!ev.hasImage) …`로 만들고, 점수 칸 map 첫 줄에 `if (ev.excluded) return '제외';`. `return rows;` 앞에 `exceptionNotes().forEach(t => rows.push(['예외·제외 기록', t]));`
  - `buildExcelWorkbook`: 시트 2에서 `match = … st.isMismatch ?`를 `st.sumDiffers ?`로, `if (!ev.hasImage) { verdict = …}` 앞에 `if (ev.excluded) verdict = '집계 제외'; else`를 붙이고, `detail.push` 목록 끝에 `if (st.exceptionApplied) detail.push(\`예외 승인 사유: ${s.exception.reason}\`);`. 시트 3의 합계일치 `sts[i].isMismatch`를 `sts[i].sumDiffers`로, 검수결과 map에는 `ev.excluded ? '집계 제외' :`를 앞에 붙인다. 시트 2·3의 `st.statusType === 'valid' ? '정상'`은 예외일 때 `'예외 승인'`이 되게 `st.exceptionApplied ? '예외 승인' :`를 앞에 둔다. 항목 평균의 `valid`, `counted` 필터에는 `&& !ev.excluded`를 추가한다.
  - `getKakaoSummaryText`: `if (!ev.hasImage)` 줄 앞에 `if (ev.excluded) { text += \`${idx + 1}. ${ev.mappedName}: [집계 제외 - ${ev.excluded.reason}]\n\`; return; }`, 마지막 `※` 줄 앞에 `exceptionNotes().forEach(n => { text += \`\n※ ${n}\`; });`
  - `requestGoToStep`: 미등록 필터를 `!e.hasImage && !e.excluded`로, Step 4 반복문 첫 줄에 `if (ev.excluded) return;`
  - `DOMContentLoaded` 핸들러에 추가: `window.addEventListener('beforeprint', () => document.body.classList.toggle('provisional', currentBlockers().length > 0));`

- [ ] **Step 5: 화면 확인**
  1. 미해결 항목이 있으면 PDF·엑셀·카카오톡·메일 버튼이 모두 차단 안내를 띄운다. 파일이 저장되지 않아야 한다.
  2. 인쇄 미리보기(Ctrl+P)에 "잠정"이 보인다. 모두 해결하면 사라진다.
  3. 미등록 위원 제외 → 모든 제안사의 산정 위원 수가 같다. 해제하면 다시 차단된다.
  4. 합계 불일치 열 확인 → 예외 승인 → PDF와 엑셀에 사유가 있다. 값을 수정하면 승인이 풀리고 다시 차단된다.

- [ ] **Step 6: Commit** — `git commit -am "feat: 미해결 항목이 있으면 내보내기 차단, 위원 제외와 예외 사유 기록"`

---

### Task 12: 통합 확인과 정확도 측정 (설계 7)

**Files:** Modify `.gitignore`, 필요 시 앞 작업의 파일

- [ ] **Step 1: 자동 테스트** — Run: `node --test tests/*.test.mjs` / Expected: 전부 PASS, 실패 0

- [ ] **Step 2: 기존 데이터 확인** — `git stash` 없이 `git worktree add ../SmartScore-main main`으로 이전 버전을 꺼낸다. 이전 버전을 `http://localhost:8000`에서 열어 샘플 평가표 2명을 만든 뒤, 같은 주소에서 새 버전을 열어 점수와 사진이 그대로 보이는지 확인한다. 이전 데이터의 위원은 "성명 미확인"으로 표시되는 것이 정상이다. 서버: 각 폴더에서 `python -m http.server 8000`. 확인 후 `git worktree remove ../SmartScore-main`.

- [ ] **Step 3: 서비스 워커** — `http://localhost:8000`에서 한 번 연 뒤 오프라인으로 새로고침해 화면이 뜨고 콘솔에 `SSJudge`, `SSBatch` 오류가 없는지 확인한다. `file://`로 직접 열어도 같아야 한다.

- [ ] **Step 4: PC·모바일 전체 흐름** — 일괄 등록 → 판독 중 새로고침 → 이어서 판독 → 검수 → 성명 확인 → 내보내기. 1280px와 390px에서 각각 확인한다.

- [ ] **Step 5: 정확도 측정** — `.gitignore`에 `measure/`를 추가한다. 사용자가 API 키를 직접 입력한다. `measure/answer.csv`(위원, 제안사, 항목, 정답)를 만들고 A~G 7장 결과를 `measure/result.md`에 기록한다.

| 지표 | 계산 |
|---|---|
| 점수 칸 정확도 | 첫 판독값이 정답인 칸 / 전체 칸(총점 포함) |
| 성명 정확도 | 맞게 읽은 성명 / 7 |
| 자동 통과율 | 자동 통과 열 / 전체 열 |
| 틀린 자동 통과 수 | 자동 통과했지만 정답과 다른 열 (0이어야 함) |
| 전체 시간 | 판독 시작 ~ 마지막 장 완료 |

동시 3장은 이 측정에서 시간과 한도 오류를 본 뒤 사용자와 정한다. 틀린 자동 통과가 없어도 다른 평가표의 정확도는 보장되지 않는다.

- [ ] **Step 6: 현장 기기 확인(사용자)** — 휴대폰 기본 카메라로 찍어 앨범에서 선택했을 때 촬영 시각이 표시되는지 확인한다. 표시되지 않으면 파일명 순서 안내가 떠야 한다.

- [ ] **Step 7: Commit** — `git add .gitignore && git commit -m "chore: 측정 결과 폴더 제외"`

---

## 설계 대조

| 설계 | 작업 |
|---|---|
| 2.1 사진 선택 | 9 |
| 2.2 순서와 배정 | 6, 9 |
| 2.3 진행 | 7, 9 |
| 2.4 평가위원 등록 | 8, 9 (성명 중복 경고) |
| 3.1 판독 | 2, 3, 8 |
| 3.2 자동 통과 조건 | 3 |
| 3.3 재판독 | 4, 8 |
| 3.4 값을 고치지 않기 | 3, 8 |
| 3.5 AI 대조 버그 | 1, 2 |
| 4 검수 화면 | 5, 10 |
| 5 차단 기준 | 1, 5, 11 |
| 6 코드 구조 | 1, 6, 8 |
| 7 테스트 | 1–7, 12 |

## 계획에서 정한 해석 (설계에 명시되지 않음)

- 등급만 적힌 칸은 환산값을 화면에 채우되 확인 대상으로 둔다.
- AI가 등급을 잘못 읽었으면 검수 화면의 `[등급을 잘못 읽음]`으로 해제한다.
- 판독 대기 중에 사람이 직접 입력한 칸은 이어서 판독에서 덮어쓰지 않는다.
- 업데이트 전에 저장한 데이터의 성명은 미확인으로 보고 한 번 확인하게 한다.
- 수/우 규칙이 없다는 이유만으로는 재판독하지 않는다.
- 일괄 판독 중에는 설정 변경, 초기화, 한 장 등록을 막는다.
