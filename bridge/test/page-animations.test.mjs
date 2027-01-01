// An animated `filter` repaints its whole layer every frame; in the notch and
// the menu-bar panel that made scrolling in other apps stutter (全部清除).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const appDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'app');

function keyframeBlocks(css) {
  const blocks = [];
  const start = /@keyframes\s+([\w-]+)\s*\{/g;
  let match;
  while ((match = start.exec(css))) {
    let depth = 1;
    let i = start.lastIndex;
    while (i < css.length && depth) {
      if (css[i] === '{') depth += 1;
      if (css[i] === '}') depth -= 1;
      i += 1;
    }
    blocks.push({ name: match[1], body: css.slice(start.lastIndex, i) });
  }
  return blocks;
}

test('no page animates a filter in its keyframes', () => {
  const pages = fs.readdirSync(appDir).filter((name) => name.endsWith('.html'));
  assert.ok(pages.length > 0);
  for (const page of pages) {
    for (const { name, body } of keyframeBlocks(fs.readFileSync(path.join(appDir, page), 'utf8'))) {
      assert.ok(!/(^|[^-\w])filter\s*:/.test(body),
        `${page} 的 @keyframes ${name} 在动画里改 filter，会让每一帧整层重绘。改成只动 clip-path、opacity、transform 或 color。`);
    }
  }
});
