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
