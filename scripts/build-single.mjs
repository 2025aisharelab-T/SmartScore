// 단일 파일 배포본 만들기: node scripts/build-single.mjs  →  dist/SmartScore.html
//
// 화면 스타일(Tailwind), PDF(html2pdf), 엑셀(xlsx-js-style), 앱 코드(js/*.js)를 한 파일에 넣는다.
// 만든 파일은 판독할 때만 외부와 통신한다(Gemini 요청, 처음 쓰는 Tesseract 내려받기).
// 만드는 도중에만 라이브러리와 Tailwind 도구를 한 번 내려받고, dist/.cache 에 보관한다.
import { readFileSync, writeFileSync, mkdirSync, existsSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DIST = join(ROOT, 'dist');
const CACHE = join(DIST, '.cache');
const OUT = join(DIST, 'SmartScore.html');
const TAILWIND = 'tailwindcss@3.4.17';
const LIBS = {
  'https://cdnjs.cloudflare.com/ajax/libs/html2pdf.js/0.10.1/html2pdf.bundle.min.js': 'html2pdf-0.10.1.js',
  'https://cdn.jsdelivr.net/npm/xlsx-js-style@1.2.0/dist/xlsx.bundle.js': 'xlsx-js-style-1.2.0.js'
};
mkdirSync(CACHE, { recursive: true });

async function cached(url, name) {
  const file = join(CACHE, name);
  if (!existsSync(file)) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`내려받기 실패 ${res.status}: ${url}`);
    writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  }
  return readFileSync(file, 'utf8');
}

// <script> 안에 넣을 코드에서 HTML 파서가 스크립트를 끝내는 문자열을 막는다.
const scriptSafe = code => code.replace(/<\/(script)/gi, '<\\/$1').replace(/<!--/g, '<\\!--');
const inlineScript = code => `<script>\n${scriptSafe(code)}\n</script>`;
// String.replace 의 $ 치환을 피하려고 함수로 바꾼다. 정확히 한 번 있어야 한다.
function replaceOnce(html, find, make) {
  const n = html.split(find).length - 1;
  if (n !== 1) throw new Error(`index.html 에서 다음 부분을 정확히 한 번 찾지 못했습니다 (${n}회): ${String(find).slice(0, 80)}`);
  return html.replace(find, () => make());
}

function buildCss(html) {
  // index.html 의 tailwind.config 를 그대로 쓴다.
  const m = html.match(/<script>\s*tailwind\.config\s*=\s*(\{[\s\S]*?\});\s*<\/script>/);
  if (!m) throw new Error('index.html 에서 tailwind.config 를 찾지 못했습니다');
  const config = join(CACHE, 'tailwind.config.cjs');
  const posix = p => p.replace(/\\/g, '/');
  writeFileSync(config, `module.exports = Object.assign(${m[1]}, { content: ${JSON.stringify([posix(join(ROOT, 'index.html')), posix(join(ROOT, 'js', '*.js'))])} });\n`);
  const input = join(CACHE, 'tailwind.in.css'), output = join(CACHE, 'tailwind.out.css');
  writeFileSync(input, '@tailwind base;\n@tailwind components;\n@tailwind utilities;\n');
  // Windows 에서는 셸을 거치므로, 공백이 있는 경로 대신 CACHE 기준 상대 경로를 넘긴다.
  execFileSync(process.platform === 'win32' ? 'npx.cmd' : 'npx', ['--yes', TAILWIND, '-c', 'tailwind.config.cjs', '-i', 'tailwind.in.css', '-o', 'tailwind.out.css', '--minify'],
    { cwd: CACHE, stdio: ['ignore', 'ignore', 'inherit'], shell: process.platform === 'win32' });
  return readFileSync(output, 'utf8');
}

let html = readFileSync(join(ROOT, 'index.html'), 'utf8');
const css = buildCss(html);
html = replaceOnce(html, /<!-- Tailwind CSS CDN -->\s*<script src="https:\/\/cdn\.tailwindcss\.com"><\/script>\s*<script>\s*tailwind\.config[\s\S]*?<\/script>/,
  () => `<style>/* Tailwind CSS ${TAILWIND.split('@')[1]} (미리 생성) */\n${css.replace(/<\/(style)/gi, '<\\/$1')}\n</style>`);
for (const [url, name] of Object.entries(LIBS)) {
  const code = await cached(url, name);
  html = replaceOnce(html, `<script src="${url}"></script>`, () => inlineScript(code));
}
for (const name of ['judge.js', 'batch.js']) {
  html = replaceOnce(html, `<script src="js/${name}"></script>`, () => inlineScript(readFileSync(join(ROOT, 'js', name), 'utf8')));
}
// 남은 외부·로컬 스크립트가 있으면 단일 파일이 아니다. (Tesseract 는 판독할 때 코드에서 불러온다.)
const left = [...html.matchAll(/<script[^>]*\ssrc=["']([^"']+)["']/gi)].map(x => x[1]);
const links = [...html.matchAll(/<link[^>]*\shref=["'](?!data:)([^"']+)["']/gi)].map(x => x[1]);
if (left.length || links.length) throw new Error(`단일 파일에 넣지 못한 참조가 있습니다: ${[...left, ...links].join(', ')}`);

writeFileSync(OUT, html);
console.log(`만들었습니다: ${OUT} (${(statSync(OUT).size / 1024 / 1024).toFixed(2)} MB, CSS ${(css.length / 1024).toFixed(0)} KB)`);
