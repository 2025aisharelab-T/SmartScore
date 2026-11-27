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

  const api = { TOTAL, isBlank, r4, num, rubricValue, rubricSet, snapshot, evaluateScoreStatus, matchColumns };
  root.SSJudge = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
