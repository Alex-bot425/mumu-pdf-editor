'use strict';
/* Node 核心测试：node tests/core.test.js
   验证批注/文字图片/签名图片嵌入、删页、旋转、合并、提取的页数与旋转角。 */
const fs = require('fs');
const path = require('path');
const PDFLib = require('../vendor/pdf-lib.min.js');
const PdfCore = require('../js/pdf-core.js');

let failures = 0;
function check(name, cond) {
  console.log((cond ? 'PASS' : 'FAIL') + '  ' + name);
  if (!cond) failures++;
}

async function makeDoc(pageCount, presetRotationPage) {
  const doc = await PDFLib.PDFDocument.create();
  for (let i = 0; i < pageCount; i++) {
    const page = doc.addPage([595, 842]); // A4
    page.drawText('Page ' + (i + 1), { x: 50, y: 780, size: 24 });
    page.drawRectangle({ x: 50, y: 100, width: 200, height: 120, color: PDFLib.rgb(0.9, 0.9, 0.95) });
    if (i === presetRotationPage) page.setRotation(PDFLib.degrees(90));
  }
  return doc.save();
}

(async () => {
  // --- 坐标变换单元检查 ---
  const W = 595, H = 842;
  let p = PdfCore.displayToPdf(0, 0, W, H, 0);
  check('r=0 左上 -> (0,H)', p.x === 0 && p.y === H);
  p = PdfCore.displayToPdf(1, 1, W, H, 0);
  check('r=0 右下 -> (W,0)', p.x === W && p.y === 0);
  p = PdfCore.displayToPdf(0, 0, W, H, 90);
  check('r=90 左上 -> (0,0)', p.x === 0 && p.y === 0);
  p = PdfCore.displayToPdf(1, 0, W, H, 90);
  check('r=90 右上 -> (0,H)', p.x === 0 && p.y === H);
  p = PdfCore.displayToPdf(0, 0, W, H, 180);
  check('r=180 左上 -> (W,0)', p.x === W && p.y === 0);
  p = PdfCore.displayToPdf(0, 0, W, H, 270);
  check('r=270 左上 -> (W,H)', p.x === W && p.y === H);

  // --- 准备源文件：A 共3页（第2页自带90°旋转），B 共2页 ---
  const bytesA = await makeDoc(3, 1);
  const bytesB = await makeDoc(2, -1);
  const sources = { A: bytesA, B: bytesB };
  const getBytes = (id) => sources[id];

  // 用图标 PNG 冒充文字图片/签名图片（真实 PNG 字节）
  const pngBytes = new Uint8Array(fs.readFileSync(path.join(__dirname, '..', 'icons', 'icon-192.png')));
  const pngDataUrl = 'data:image/png;base64,' + Buffer.from(pngBytes).toString('base64');

  const anns = [
    { type: 'stroke', tool: 'pen', color: '#d9534f', widthFrac: 0.006,
      points: [[0.1, 0.1], [0.3, 0.15], [0.5, 0.1], [0.7, 0.2]] },
    { type: 'stroke', tool: 'highlight', color: '#ffd83d', widthFrac: 0.03,
      points: [[0.1, 0.3], [0.8, 0.3]] },
    { type: 'stroke', tool: 'pen', color: '#1b2a5e', widthFrac: 0.006, points: [[0.5, 0.5]] },
    { type: 'image', kind: 'text', dataUrl: pngDataUrl, u: 0.1, v: 0.6, wFrac: 0.5, hFrac: 0.08 },
    { type: 'image', kind: 'signature', pngBytes: pngBytes, u: 0.55, v: 0.85, wFrac: 0.35, hFrac: 0.1 }
  ];

  // 场景：A第1页(带全部批注) + A第2页(自带90°再用户转90°=180°, 带图片批注)
  //       + A第3页删除 + 合并 B 两页  => 共 4 页
  const pages = [
    { docId: 'A', pageIndex: 0, rotation: 0, annotations: anns },
    { docId: 'A', pageIndex: 1, rotation: 90, annotations: [
      { type: 'image', kind: 'text', dataUrl: pngDataUrl, u: 0.2, v: 0.2, wFrac: 0.4, hFrac: 0.1 },
      { type: 'stroke', tool: 'pen', color: '#222222', widthFrac: 0.005, points: [[0.2, 0.8], [0.8, 0.8]] }
    ] },
    { docId: 'B', pageIndex: 0, rotation: 0, annotations: [] },
    { docId: 'B', pageIndex: 1, rotation: 270, annotations: [] }
  ];
  const out = await PdfCore.buildPdf(PDFLib, pages, getBytes);
  const outDoc = await PDFLib.PDFDocument.load(out);
  check('合并+删页后页数 = 4', outDoc.getPageCount() === 4);
  const rots = outDoc.getPages().map((pg) => pg.getRotation().angle);
  check('旋转角 = [0,180,0,270]，实际 ' + JSON.stringify(rots),
    JSON.stringify(rots) === JSON.stringify([0, 180, 0, 270]));

  // 批注确实写进了文件：与无批注版本比体积
  const plain = await PdfCore.buildPdf(PDFLib,
    pages.map((s) => ({ ...s, annotations: [] })), getBytes);
  check('带批注文件大于无批注文件 (' + out.length + ' > ' + plain.length + ')', out.length > plain.length);

  // 提取选中页（拆分）：只取第 1、4 页
  const extracted = await PdfCore.buildPdf(PDFLib, [pages[0], pages[3]], getBytes);
  const exDoc = await PDFLib.PDFDocument.load(extracted);
  check('提取后页数 = 2', exDoc.getPageCount() === 2);
  check('提取页旋转保留 [0,270]',
    JSON.stringify(exDoc.getPages().map((pg) => pg.getRotation().angle)) === JSON.stringify([0, 270]));

  // 空页面应报错
  let threw = false;
  try { await PdfCore.buildPdf(PDFLib, [], getBytes); } catch (e) { threw = true; }
  check('空页面导出抛错', threw);

  // 保存样本供人工查看
  fs.writeFileSync(path.join(__dirname, 'sample-output.pdf'), out);
  console.log('sample-output.pdf 已生成，' + out.length + ' 字节');

  console.log(failures === 0 ? '\n全部通过 ✅' : '\n' + failures + ' 项失败 ❌');
  process.exit(failures === 0 ? 0 : 1);
})().catch((e) => { console.error('测试异常:', e); process.exit(1); });
