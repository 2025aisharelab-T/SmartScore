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

  const STOP_KINDS = new Set(['key', 'referrer', 'permission', 'network', 'model', 'storage']);

  async function runBatch({ ids, process, wait, onState = () => {}, concurrency = 2, quotaWaitMs = 60000, maxQuotaWaits = 2 }) {
    const queue = [...ids], done = [], failed = [];
    let limit = concurrency, waits = 0, pause = null, stopped = null;
    // 화면 갱신 예외가 배치 상태를 바꾸지 않도록 감싼다.
    const emit = (...a) => { try { onState(...a); } catch (_) { /* 표시 실패는 무시 */ } };

    async function worker(slot) {
      while (!stopped && slot < limit) {
        if (pause) { await pause; continue; }
        const id = queue.shift();
        if (id === undefined) return;
        emit(id, 'reading');
        try {
          const result = await process(id);
          done.push(id); waits = 0;
          emit(id, (result && result.state) || 'check');
        } catch (e) {
          const stop = () => { stopped = stopped || { kind: e.kind, message: e.message }; };
          if (e.kind === 'quota' && !e.noFreeQuota) {
            queue.unshift(id); emit(id, 'queued', e.message);
            if (!pause && !stopped) {
              if (waits >= maxQuotaWaits) stop();
              else {
                waits++; limit = 1;
                // wait 이 던지거나 거부해도 둘 다 여기서 처리해 배치 전체로 번지지 않게 한다.
                let p;
                try { p = Promise.resolve(wait(e.retrySec ? e.retrySec * 1000 : quotaWaitMs)); }
                catch (w) { p = Promise.reject(w); }
                pause = p.then(() => { pause = null; }, () => { stop(); pause = null; });
              }
            }
          } else if (e.kind === 'quota' || STOP_KINDS.has(e.kind)) {
            queue.unshift(id); emit(id, 'queued', e.message); stop();
          } else {
            failed.push(id); emit(id, 'failed', e.message);
          }
        }
      }
    }

    // 늦게 실패한 요청이 목록에 되돌아올 수 있으므로 목록이 빌 때까지 다시 돌린다.
    while (!stopped && queue.length) await Promise.all(Array.from({ length: limit }, (_, i) => worker(i)));
    const order = new Map(ids.map((id, i) => [id, i]));
    return { done, failed, remaining: queue.sort((a, b) => order.get(a) - order.get(b)), stopped };
  }

  const api = { readShotTime, sortPhotos, hashBytes, markDuplicates, freeSlots, runBatch };
  root.SSBatch = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
