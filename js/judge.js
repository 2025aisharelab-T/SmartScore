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
    // 합계란 공란은 대조할 총점이 없으므로, 사람이 원본과 자동 합산값을 확인하기 전까지 오류다.
    else if (totalBlank && !confirmed) { statusType = 'totalBlank'; statusLabel = '오류 (합계란 공란)'; }
    else if (needsConfirm) { statusType = 'unconfirmed'; statusLabel = '확인필요 (OCR 추정)'; }
    else {
      statusType = 'valid';
      statusLabel = exceptionApplied ? '검수완료 (예외 승인)' : totalBlank ? '합산값 확인 (합계란 공란)' : '검수완료';
    }

    return {
      isValid: statusType === 'valid',
      hasEmpty, hasZero, hasOverMax, isMismatch, hasGradeConflict, gradeItems, sumDiffers, exceptionApplied,
      needsConfirm, totalBlank, crossChecked,
      statusLabel, statusType, emptyItems, zeroItems, calculatedSum, writtenTotal
    };
  }

  const codeOf = x => String((x && x.code) ?? '').trim();

  function matchColumns(vendors, list) {
    const rows = Array.isArray(list) ? list : [];
    const known = new Set(vendors.map(codeOf));
    return vendors.map((v, i) => {
      const code = codeOf(v);
      const sameVendor = code ? vendors.filter(x => codeOf(x) === code).length : 0;
      const hits = code ? rows.filter(r => r && codeOf(r) === code) : [];
      if (sameVendor === 1 && hits.length === 1) return { data: hits[0], matched: true, issue: '' };
      // 순서로 추정한 값은 보여주기만 한다. 다른 제안사 기호가 붙은 열은 가져오지 않는다.
      const byOrder = rows[i] && (!known.has(codeOf(rows[i])) || codeOf(rows[i]) === code) ? rows[i] : null;
      const dup = code !== '' && (sameVendor > 1 || hits.length > 1);
      return { data: byOrder, matched: false, issue: dup ? 'duplicate' : 'missing' };
    });
  }

  // 원문이 허용된 형태 하나에 정확히 맞을 때만 모호하지 않다고 본다.
  // 허용: 등급 하나 + 숫자 하나(괄호 가능, 뒤에 '점' 가능), 등급은 숫자 앞이나 뒤 어디든.
  const NUM_RE = '\\d+(?:\\.\\d+)?';
  const WRAP_RE = `(?:[(（]\\s*${NUM_RE}\\s*[)）]|${NUM_RE})`;
  const SHAPE_RES = [
    new RegExp(`^\\s*[수우]?\\s*$`),
    new RegExp(`^\\s*[수우]?\\s*${WRAP_RE}\\s*점?\\s*$`),
    new RegExp(`^\\s*${WRAP_RE}\\s*점?\\s*[수우]\\s*$`)
  ];

  function parseRaw(raw) {
    const text = String(raw ?? '').trim()
      .replace(/(\d)\s*\.\s*(\d)/g, '$1.$2')          // '22. 5' -> '22.5'
      .replace(/(\d),(\d)(?!\d)/g, '$1.$2');          // '22,5' -> '22.5' (단, '1,000'은 그대로)
    const su = /수/.test(text), woo = /우/.test(text);
    const grade = su && !woo ? 'su' : woo && !su ? 'woo' : null;
    const nums = (text.match(/\d+(?:\.\d+)?/g) || []).map(parseFloat);
    const paren = text.match(/[(（]\s*(\d+(?:\.\d+)?)/);
    const number = paren ? parseFloat(paren[1]) : nums.length === 1 ? nums[0] : null;
    const shaped = SHAPE_RES.some(re => re.test(text));
    return { grade, number, ambiguous: !shaped };
  }
  const gradeOf = g => (g === '수' || g === 'su') ? 'su' : (g === '우' || g === 'woo') ? 'woo' : null;
  // AI가 준 숫자는 온전한 숫자만 인정한다. '54?', '54 또는 51', '판독불가'는 null.
  const strictNum = v => {
    if (typeof v === 'number') return isFinite(v) ? r4(v) : null;
    if (typeof v === 'string' && /^\s*\d+(\.\d+)?\s*$/.test(v)) return r4(parseFloat(v));
    return null;
  };

  function judgeColumn(match, criteria, vendor) {
    const data = match.data || {};
    const col = { vendorId: vendor.id, items: {}, rawItems: {}, grades: {}, writtenTotal: '', rawTotal: '', totalBlank: false, reasons: [], pass: false, suggestions: [] };
    const add = (code, key, msg) => col.reasons.push({ code, key, msg });
    if (!match.matched) add('column', null, match.issue === 'duplicate'
      ? `기호 ${vendor.code} 열이 두 개 이상입니다` : `기호 ${vendor.code} 열을 찾지 못해 순서로 추정했습니다`);
    const cellCount = Array.isArray(data.cells) ? data.cells.length : 0;
    if (match.data && cellCount !== criteria.length) add('column', null, `점수 칸 수(${cellCount})가 평가 항목 수(${criteria.length})와 다릅니다`);

    criteria.forEach((c, k) => {
      const cell = (Array.isArray(data.cells) && data.cells[k]) || {};
      const raw = parseRaw(cell.raw);
      const aiNum = strictNum(cell.number), aiGrade = gradeOf(cell.grade);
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
      if (rubricSet(c).length && aiGrade === null) problems.push('AI 등급 없음');
      if (rubricSet(c).length && aiNum === null) problems.push('AI 숫자 없음');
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
    const aiT = strictNum(total.number);
    const tv = aiT !== null ? aiT : rawT.number;
    col.rawTotal = total.raw === null || total.raw === undefined ? '' : String(total.raw);
    if (tv === null) {
      col.totalBlank = !col.rawTotal.trim();
      add('incomplete', TOTAL, '총점을 읽지 못했습니다');
    } else {
      col.writtenTotal = tv;
      const totalHasGrade = /[수우]/.test(col.rawTotal);
      if (aiT === null || rawT.number === null || rawT.number !== aiT || rawT.ambiguous || totalHasGrade)
        add('grade', TOTAL, '총점의 원문과 AI 숫자를 확인해야 합니다');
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

  const REREAD_CODES = new Set(['column', 'incomplete', 'grade', 'range', 'sum']);
  const hasReread = c => c.reasons.some(r => REREAD_CODES.has(r.code));

  // 재판독 응답 형식이 틀리면 첫 판독과 같은 기준으로 실패 처리한다.
  function checkFormat(parsed) {
    if (!parsed || !Array.isArray(parsed.vendors) || !parsed.vendors.length) {
      const e = new Error('AI 응답에서 제안사 점수를 찾지 못했습니다.'); e.kind = 'format'; throw e;
    }
  }
  // 원문을 해석한 값. 공백만 다른 원문은 같다.
  const rawSig = raw => { const p = parseRaw(raw); return [p.grade, p.number, p.ambiguous].join('|'); };
  const showRaw = v => (v === undefined || v === null || String(v).trim() === '') ? '(빈값)' : String(v);
  const showNum = v => v === '' ? '(빈값)' : v;
  const reasonSig = r => JSON.stringify([r.code, r.key, r.msg]);

  async function runSheetReading(read, criteria, vendors) {
    const parsed = await read();
    checkFormat(parsed);
    const columns = judgeReading(parsed, criteria, vendors).map(c => ({ ...c, diffs: {}, diffGrades: {}, note: '' }));
    const failedFirst = columns.map(hasReread);
    const out = { parsed, columns, rereadRan: false, rereadError: '' };
    if (!failedFirst.some(Boolean)) return out;

    out.rereadRan = true;
    let second;
    try {
      const p = await read();
      checkFormat(p);
      second = judgeReading(p, criteria, vendors);
    } catch (e) {
      out.rereadError = String((e && e.message) || e) || '알 수 없는 오류';
      columns.forEach((c, i) => { if (failedFirst[i]) c.note = `재판독 실패: ${out.rereadError}`; });
      return out;
    }

    columns.forEach((c, i) => {
      const b = second[i];
      const wasPass = c.pass;
      const keys = [...criteria.map(x => x.id), TOTAL];
      const at = (col, k) => k === TOTAL ? col.writtenTotal : col.items[k];
      const rawOf = (col, k) => k === TOTAL ? col.rawTotal : (col.rawItems[k] ?? '');
      const name = k => k === TOTAL ? '총점' : criteria.find(x => x.id === k).name;

      keys.forEach(k => { if (at(c, k) !== at(b, k)) c.diffs[k] = [at(c, k), at(b, k)]; });
      const numKeys = Object.keys(c.diffs);
      // 값이나 등급이 다른 칸은 두 판독의 '원본 등급'을 함께 남긴다. 규칙은 첫 판독(judgeColumn 의 grades)과 같다.
      criteria.forEach(({ id }) => {
        const pair = [c.grades[id] || null, b.grades[id] || null];
        if (c.diffs[id] || pair[0] !== pair[1]) c.diffGrades[id] = pair;
      });
      const rawKeys = keys.filter(k => rawSig(rawOf(c, k)) !== rawSig(rawOf(b, k)));
      // 비교와 이월은 추가하기 전의 첫 판독 사유를 기준으로 한다.
      const origSigs = new Set(c.reasons.map(reasonSig));
      const sameReasons = JSON.stringify(c.reasons.map(reasonSig).sort()) === JSON.stringify(b.reasons.map(reasonSig).sort());
      const changed = numKeys.length > 0 || rawKeys.length > 0 || !sameReasons;

      if (!changed) {
        if (failedFirst[i]) c.note = '두 번 동일하게 판독됨. 원본의 기재 오류인지 확인';
        return;
      }

      const addOnce = r => { if (!c.reasons.some(x => reasonSig(x) === reasonSig(r))) c.reasons.push(r); };
      // 첫 판독에 없던 재판독 사유를 옮긴다. 키 없는 사유가 하나라도 있으면 열 전체 사유 하나로 옮긴다.
      const extra = b.reasons.filter(r => r.code !== 'norubric' && !origSigs.has(reasonSig(r)));
      if (extra.length) {
        if (extra.every(r => r.key !== null && r.key !== undefined)) extra.forEach(r => addOnce({ code: 'reread-diff', key: r.key, msg: `재판독 2차: ${r.msg}` }));
        else addOnce({ code: 'reread-diff', key: null, msg: `재판독 2차: ${extra.map(r => r.msg).join(' / ')}` });
      }
      numKeys.forEach(k => addOnce({ code: 'reread-diff', key: k, msg: `${name(k)}: 1차 ${showNum(c.diffs[k][0])} / 2차 ${showNum(c.diffs[k][1])}` }));
      rawKeys.filter(k => !numKeys.includes(k)).forEach(k => addOnce({ code: 'reread-diff', key: k, msg: `${name(k)}: 원문 1차 "${showRaw(rawOf(c, k))}" / 2차 "${showRaw(rawOf(b, k))}"` }));
      c.pass = false;

      if (wasPass) c.note = numKeys.length ? '통과했던 열의 값이 재판독에서 달라졌습니다' : '재판독에서 이 열을 확인할 수 없습니다';
      else if (failedFirst[i]) c.note = '재판독 결과가 첫 판독과 다릅니다';
    });
    return out;
  }

  // 사람이 1차(0)·2차(1) 판독값을 고르면 등급도 그 판독의 것으로 맞춘다. 바뀌었으면 true.
  // 판독별 등급 기록이 없는 칸(이전 데이터 등)은 지금 등급을 그대로 둔다.
  function applyReadingGrade(s, key, which) {
    const pair = s.review && s.review.diffGrades && s.review.diffGrades[key];
    if (!pair || (which !== 0 && which !== 1)) return false;
    const next = pair[which] || null, now = (s.grades && s.grades[key]) || null;
    if (next === now) return false;
    const grades = { ...(s.grades || {}) };
    if (next) grades[key] = next; else delete grades[key];
    s.grades = grades;
    return true;
  }

  // 값에는 오류가 없지만 사람이 원본을 확인해야 끝나는 열의 이유. 'unread'(자동 판독 실패 시트) | ''
  function uncheckedReason(ev, s, st) {
    if (!st.isValid || (s && s.confirmed)) return '';
    return ev && ev.batch && ev.batch.state === 'failed' ? 'unread' : '';
  }

  const UNREAD = new Set(['queued', 'reading', 'failed']);
  const recordOf = (state, ev, v) => state.scores[ev.id] && state.scores[ev.id][v.id];

  // 열 하나를 막는 이유. 없으면 ''
  function columnBlocker(s, criteria) {
    const st = evaluateScoreStatus(s, criteria);
    return st.isValid ? '' : st.statusType;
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
      if (state.namesRequired !== false && (!ev.nameConfirmed || !String(ev.realName || '').trim())) push('name');
    });
    return out;
  }

  function buildReviewQueue(state) {
    const { evaluators, vendors, criteria } = state;
    const out = [];
    evaluators.forEach(ev => {
      if (ev.excluded || !ev.hasImage) return;
      const phase = ev.batch && ev.batch.state;
      const pending = phase === 'queued' || phase === 'reading';
      vendors.forEach(v => {
        const s = recordOf(state, ev, v);
        // 판독 대기 중인 시트는 사람이 손댄 열만 목록에 올린다.
        if (pending && !(s && (s.edited || s.confirmed))) return;
        const unread = (pending || phase === 'failed') && !(s && s.confirmed);
        const why = columnBlocker(s, criteria) || (unread ? 'unread' : '');
        if (!why) return;
        const base = { evaluatorId: ev.id, vendorId: v.id };
        const review = s && s.review;
        // 합계란이 공란이면 칸을 나누지 않고 열 전체로 올린다.
        if (why === 'unconfirmed' && !evaluateScoreStatus(s, criteria).totalBlank && review && review.reasons.length && review.reasons.every(r => r.key)) {
          const keys = [...new Set(review.reasons.map(r => r.key))].filter(k => !(review.done && review.done[k]));
          if (keys.length) { keys.forEach(key => out.push({ ...base, key })); return; }
        }
        out.push({ ...base, key: null });
      });
    });
    return out;
  }

  // 일괄 확인에 넣을 수 있는 열: 합계란 공란, 또는 AI의 의심 없이 사람 확인만 남은 열.
  // 의심 사유가 '총점을 못 읽음(공란)'이나 '수/우 규칙 없음' 말고 하나라도 있으면 하나씩 확인한다.
  function isSuspectColumn(s) {
    const unrev = s.unreviewed || {};
    if (Object.keys(unrev).some(k => k !== '__ai' && unrev[k] === 'fix')) return true;   // 앱이 추정해 고친 값
    if (!unrev.__ai) return false;
    const review = s.review;
    if (!review || !review.reasons || !review.reasons.length) return true;
    if (String(review.note || '').startsWith('재판독 실패')) return true;
    const blankPaperTotal = r => r.code === 'incomplete' && r.key === TOTAL && !!s.totalBlank;
    return !review.reasons.every(r => r.code === 'norubric' || blankPaperTotal(r));
  }

  function bulkConfirmPlan(state) {
    const { evaluators, vendors, criteria } = state;
    const targets = [], skipped = [];
    evaluators.forEach(ev => {
      if (ev.excluded || !ev.hasImage) return;
      vendors.forEach(v => {
        const s = recordOf(state, ev, v);
        if (!s || s.confirmed) return;
        const st = evaluateScoreStatus(s, criteria);
        const unread = !!(ev.batch && UNREAD.has(ev.batch.state));
        if (st.isValid && !unread) return;
        const item = { evaluatorId: ev.id, vendorId: v.id };
        const skip = why => skipped.push({ ...item, why });
        if (unread) skip('unread');
        else if (st.statusType === 'zero') skip('zero');
        else if (st.statusType !== 'totalBlank' && st.statusType !== 'unconfirmed') skip('error');
        else if (isSuspectColumn(s)) skip('suspect');
        else targets.push(item);
      });
    });
    return { targets, skipped };
  }

  // 검수 화면 일괄 확인: 항목 합계가 적힌 총점과 맞는 열은 AI가 의심했어도 넣는다.
  // 합계로 대조할 수 없는 열, 앱이 추정해 고친 값, 두 판독이 다른 칸은 사람이 하나씩 본다.
  function reviewBulkPlan(state) {
    const { evaluators, vendors, criteria } = state;
    const targets = [], skipped = [];
    evaluators.forEach(ev => {
      if (ev.excluded || !ev.hasImage) return;
      const unread = !!(ev.batch && UNREAD.has(ev.batch.state));
      vendors.forEach(v => {
        const s = recordOf(state, ev, v);
        if (!s || s.confirmed) return;
        const st = evaluateScoreStatus(s, criteria);
        if (st.isValid && !unread) return;
        const item = { evaluatorId: ev.id, vendorId: v.id };
        const unrev = s.unreviewed || {};
        const diffs = (s.review && s.review.diffs) || {};
        let why = '';
        if (unread) why = 'unread';
        else if (st.statusType === 'zero') why = 'zero';
        else if (st.statusType === 'totalBlank' || (st.statusType === 'unconfirmed' && !st.crossChecked)) why = 'nocheck';
        else if (st.statusType !== 'unconfirmed') why = 'error';
        else if (Object.keys(unrev).some(k => k !== '__ai' && unrev[k] === 'fix')) why = 'fix';
        else if (Object.keys(diffs).length) why = 'diff';
        if (why) skipped.push({ ...item, why }); else targets.push(item);
      });
    });
    return { targets, skipped };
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
      // 칸 키로 처리하려면 모든 사유가 칸 단위이고 이 키가 그 중 하나여야 한다. 아니면 아무것도 바꾸지 않는다.
      const reasons = s.review && s.review.reasons;
      if (!reasons || !reasons.length || !reasons.every(r => r.key) || !reasons.some(r => r.key === key)) return false;
      s.review.done = { ...(s.review.done || {}), [key]: true };
      if (reasons.some(r => !s.review.done[r.key])) return false;
      // 사람이 본 것은 의심 칸뿐이다. 열 전체가 합계로 대조되지 않으면 확인하지 않고 열 전체 확인으로 넘긴다.
      const st = evaluateScoreStatus({ ...s, confirmed: false }, criteria);
      if (!st.crossChecked || st.hasOverMax || st.hasZero || st.gradeItems.length) return false;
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

  const api = { TOTAL, isBlank, r4, num, rubricValue, rubricSet, snapshot, evaluateScoreStatus, matchColumns, parseRaw, judgeReading, runSheetReading,
    applyReadingGrade, uncheckedReason, bulkConfirmPlan, reviewBulkPlan, collectBlockers, buildReviewQueue, approveException, canConfirmColumn, confirmColumn, resolveReviewItem };
  root.SSJudge = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
