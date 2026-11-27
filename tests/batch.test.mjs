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
