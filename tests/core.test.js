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

  // --- 自动找纸边 + 透视拉正（合成场景） ---
  function makeScene(w, h, quad, paperVal, deskVal, withText) {
    const gray = new Float32Array(w * h);
    const rgba = new Uint8ClampedArray(w * h * 4);
    const inside = (x, y) => {
      let s = 0;
      for (let i = 0; i < 4; i++) {
        const a = quad[i], b = quad[(i + 1) % 4];
        const c = (b.x - a.x) * (y - a.y) - (b.y - a.y) * (x - a.x);
        if (c) { const sg = c > 0 ? 1 : -1; if (!s) s = sg; else if (sg !== s) return false; }
      }
      return true;
    };
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let v = deskVal + 10 * Math.sin(x / 50);
        if (quad && inside(x / (w - 1), y / (h - 1))) {
          v = paperVal;
          if (withText && y % 46 > 14 && y % 46 < 22 && x % 18 < 12) v = 40; // 黑字条纹
        }
        gray[y * w + x] = v;
        const i = (y * w + x) * 4;
        rgba[i] = rgba[i + 1] = rgba[i + 2] = v; rgba[i + 3] = 255;
      }
    }
    return { gray, rgba };
  }
  const truth = [{ x: 0.22, y: 0.14 }, { x: 0.86, y: 0.08 }, { x: 0.92, y: 0.88 }, { x: 0.14, y: 0.94 }];
  const scene = makeScene(800, 1000, truth, 225, 60, true);
  const found = PdfCore.detectDocumentQuad(scene.gray, 800, 1000);
  check('斜放纸张能检测到四角', !!found);
  if (found) {
    const errs = found.map((p, i) => Math.hypot(p.x - truth[i].x, p.y - truth[i].y));
    check('四角误差 < 0.02（实际 ' + errs.map((e) => e.toFixed(4)).join('/') + ')',
      errs.every((e) => e < 0.02));
    const warped = PdfCore.warpPerspective(scene.rgba, 800, 1000, found);
    check('拉正尺寸合理 (' + warped.width + 'x' + warped.height + ')',
      warped.width > 400 && warped.width < 700 && warped.height > 600 && warped.height < 900);
    let bright = 0;
    for (let i = 0; i < warped.data.length; i += 4) if (warped.data[i] > 180) bright++;
    const brightFrac = bright / (warped.width * warped.height);
    check('拉正后以白色纸面为主 (' + brightFrac.toFixed(3) + ')', brightFrac > 0.8);
  }
  const fullPaper = makeScene(800, 1000,
    [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }], 225, 60, true);
  check('整幅都是纸不误裁 (null)', PdfCore.detectDocumentQuad(fullPaper.gray, 800, 1000) === null);
  const pureDesk = makeScene(800, 1000, null, 225, 70, false);
  check('纯桌面无纸 (null)', PdfCore.detectDocumentQuad(pureDesk.gray, 800, 1000) === null);
  const smallPaper = makeScene(800, 1000,
    [{ x: 0.4, y: 0.4 }, { x: 0.6, y: 0.4 }, { x: 0.6, y: 0.6 }, { x: 0.4, y: 0.6 }], 225, 60, true);
  check('纸太小不裁 (null)', PdfCore.detectDocumentQuad(smallPaper.gray, 800, 1000) === null);

  // --- 自动找纸边进阶场景：阴影/渐变/亮地板/小纸（400x500 小图，与 app 调用一致）---
  function makeScene2(w, h, quad, opts) {
    const o = Object.assign({ paper: 232, desk: 65, text: true }, opts || {});
    const gray = new Float32Array(w * h);
    const inside2 = (x, y) => {
      let sg0 = 0;
      for (let i = 0; i < 4; i++) {
        const a = quad[i], b = quad[(i + 1) % 4];
        const c = (b.x - a.x) * (y - a.y) - (b.y - a.y) * (x - a.x);
        if (c) { const sg = c > 0 ? 1 : -1; if (!sg0) sg0 = sg; else if (sg !== sg0) return false; }
      }
      return true;
    };
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const u = x / (w - 1), v = y / (h - 1);
        let val = o.desk;
        if (quad && inside2(u, v)) {
          val = o.paper;
          if (o.text && y % 30 > 9 && y % 30 < 15 && x % 13 < 9) val = 45;
          if (o.paperShade) val *= o.paperShade(u, v);
        }
        if (o.shade) val *= o.shade(u, v);
        gray[y * w + x] = Math.max(0, Math.min(255, val));
      }
    }
    return gray;
  }
  const truth2 = [{ x: 0.20, y: 0.12 }, { x: 0.85, y: 0.07 }, { x: 0.90, y: 0.89 }, { x: 0.13, y: 0.94 }];
  function quadMaxErr(found, truthQ) {
    if (!found) return Infinity;
    return Math.max.apply(null, found.map((p, i) => Math.hypot(p.x - truthQ[i].x, p.y - truthQ[i].y)));
  }
  // 半边阴影：全局阈值只能圈住亮半边，靠自适应阈值/低阈值找整张
  const shadowScene = makeScene2(400, 500, truth2,
    { paperShade: (u, v) => (u + v * 0.3 > 0.62 ? 0.5 : 1) });
  check('半边阴影能检出整张纸 (maxErr ' +
    quadMaxErr(PdfCore.detectDocumentQuad(shadowScene, 400, 500), truth2).toFixed(4) + ')',
    quadMaxErr(PdfCore.detectDocumentQuad(shadowScene, 400, 500), truth2) < 0.03);
  // 强光照渐变：左暗右亮，纸面亮度跨度与桌面重叠
  const gradientScene = makeScene2(400, 500, truth2,
    { desk: 115, shade: (u) => 0.5 + 0.6 * u });
  check('强光照渐变能检出整张纸 (maxErr ' +
    quadMaxErr(PdfCore.detectDocumentQuad(gradientScene, 400, 500), truth2).toFixed(4) + ')',
    quadMaxErr(PdfCore.detectDocumentQuad(gradientScene, 400, 500), truth2) < 0.03);
  // 极亮地板接近纸色：内外亮度用分位数、逐边对比用稳健估计才不误拒
  const brightFloorScene = makeScene2(400, 500, truth2, { desk: 205, paper: 240 });
  check('极亮地板能检出纸 (maxErr ' +
    quadMaxErr(PdfCore.detectDocumentQuad(brightFloorScene, 400, 500), truth2).toFixed(4) + ')',
    quadMaxErr(PdfCore.detectDocumentQuad(brightFloorScene, 400, 500), truth2) < 0.03);
  // 纸占比较小（约 27%）也应检出
  const smallTruth = [{ x: 0.28, y: 0.22 }, { x: 0.74, y: 0.19 }, { x: 0.77, y: 0.78 }, { x: 0.25, y: 0.81 }];
  const smallScene = makeScene2(400, 500, smallTruth, {});
  check('小占比纸能检出 (maxErr ' +
    quadMaxErr(PdfCore.detectDocumentQuad(smallScene, 400, 500), smallTruth).toFixed(4) + ')',
    quadMaxErr(PdfCore.detectDocumentQuad(smallScene, 400, 500), smallTruth) < 0.03);
  // 亮窗户带窗框：不是纸，不误裁
  const windowScene = makeScene2(400, 500,
    [{ x: 0.18, y: 0.12 }, { x: 0.84, y: 0.10 }, { x: 0.86, y: 0.80 }, { x: 0.16, y: 0.82 }],
    { paper: 245, desk: 55, text: false,
      paperShade: (u, v) => (Math.abs(u - 0.51) < 0.018 || Math.abs(v - 0.46) < 0.015 ? 0.25 : 1) });
  check('亮窗户带窗框不误裁 (null)', PdfCore.detectDocumentQuad(windowScene, 400, 500) === null);
  // 满幅书页 + 左侧书脊阴影渐变 + 底部渐暗（真机切字场景）：阴影边界不能
  // 被当纸边切掉左列字；要么不裁（null 用整图），要么四角包含全部文字。
  const spineScene = (() => {
    const w = 400, h = 533, g = new Float32Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const u = x / (w - 1), v = y / (h - 1);
      let shade = 0.40 + 0.60 * Math.min(1, u / 0.38);
      shade *= 1 - 0.35 * Math.max(0, (v - 0.75) / 0.25);
      let val = 235 * shade;
      const inCol = (u > 0.05 && u < 0.45) || (u > 0.55 && u < 0.93);
      if (inCol && v > 0.04 && v < 0.97 && y % 26 > 8 && y % 26 < 15 && x % 11 < 8) {
        val = 45 * shade + 10;
      }
      g[y * w + x] = Math.max(0, Math.min(255, val));
    }
    return g;
  })();
  const spineQuad = PdfCore.detectDocumentQuad(spineScene, 400, 533);
  check('满幅书页+书脊阴影不切字 (quad=' +
    (spineQuad ? spineQuad.map((p) => p.x.toFixed(2) + ',' + p.y.toFixed(2)).join(' ') : 'null') + ')',
    spineQuad === null ||
    (Math.max(spineQuad[0].x, spineQuad[3].x) < 0.05 &&
     Math.min(spineQuad[2].y, spineQuad[3].y) > 0.97));

  // --- 扫描增强：强黑白 / 彩色去黄（合成场景） ---
  // 黄纸（230,210,160）带渐变阴影 + 淡字（norm~0.6）+ 红章
  function makePaper(w, h) {
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const shade = 0.82 + 0.18 * (x / w); // 左暗右亮的光影
        let r = 230 * shade, g = 210 * shade, b = 160 * shade;
        if (y % 46 > 14 && y % 46 < 22 && x % 18 < 12) { r *= 0.6; g *= 0.6; b *= 0.6; } // 淡字
        if ((x - 650) ** 2 + (y - 850) ** 2 < 3600) { r = 200 * shade; g = 60 * shade; b = 50 * shade; } // 红章
        const i = (y * w + x) * 4;
        rgba[i] = r; rgba[i + 1] = g; rgba[i + 2] = b; rgba[i + 3] = 255;
      }
    }
    return rgba;
  }
  function regionStats(rgba, w, h) {
    let bgWhite = 0, bgN = 0, textBlack = 0, textN = 0, bgChanDiff = 0;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        const isText = y % 46 > 14 && y % 46 < 22 && x % 18 < 12;
        const isStamp = (x - 650) ** 2 + (y - 850) ** 2 < 3600;
        if (isText && !isStamp) { textN++; if (rgba[i] < 40) textBlack++; }
        else if (!isStamp && y % 46 > 30) {
          bgN++;
          if (rgba[i] > 245 && rgba[i + 1] > 245 && rgba[i + 2] > 245) bgWhite++;
          bgChanDiff += Math.max(rgba[i], rgba[i + 1], rgba[i + 2]) -
                        Math.min(rgba[i], rgba[i + 1], rgba[i + 2]);
        }
      }
    }
    return { bgWhiteFrac: bgWhite / bgN, textBlackFrac: textBlack / textN, bgChanDiff: bgChanDiff / bgN };
  }
  const bwData = makePaper(800, 1000);
  PdfCore.enhanceScanPixels(bwData, 800, 1000, 'bw');
  const bwStats = regionStats(bwData, 800, 1000);
  check('强黑白：背景纯白占比 > 0.95（实际 ' + bwStats.bgWhiteFrac.toFixed(3) + ')', bwStats.bgWhiteFrac > 0.95);
  check('强黑白：淡字压黑占比 > 0.9（实际 ' + bwStats.textBlackFrac.toFixed(3) + ')', bwStats.textBlackFrac > 0.9);
  const colorData = makePaper(800, 1000);
  PdfCore.enhanceScanPixels(colorData, 800, 1000, 'color');
  const colorStats = regionStats(colorData, 800, 1000);
  check('文档彩色：背景纯白占比 > 0.9（实际 ' + colorStats.bgWhiteFrac.toFixed(3) + ')', colorStats.bgWhiteFrac > 0.9);
  check('文档彩色：去黄（背景通道差 < 12，实际 ' + colorStats.bgChanDiff.toFixed(1) + ')', colorStats.bgChanDiff < 12);
  const stampIdx = (850 * 800 + 650) * 4;
  check('文档彩色：红章保留 (R=' + colorData[stampIdx] + ' G=' + colorData[stampIdx + 1] + ')',
    colorData[stampIdx] > colorData[stampIdx + 1] + 50);

  // --- 书页拉直：弯曲文字行校正 / 平直与非文字不扭曲（合成场景） ---
  // 双栏文字条纹，整行按 warp(x) 垂直弯曲（正弦 + 倾斜），模拟书放不平
  function makeTextPage(w, h, warpFn) {
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      rgba[i * 4] = rgba[i * 4 + 1] = rgba[i * 4 + 2] = 255; rgba[i * 4 + 3] = 255;
    }
    for (let lineY = 60; lineY < h - 60; lineY += 46) {
      for (let x = 60; x < w - 60; x++) {
        if (x > w / 2 - 30 && x < w / 2 + 30) continue; // 栏间空白
        if (x % 18 >= 12) continue; // 字间空白
        const cy = Math.round(lineY + warpFn(x));
        for (let y = cy; y < cy + 9; y++) {
          const i = (y * w + x) * 4;
          rgba[i] = rgba[i + 1] = rgba[i + 2] = 20;
        }
      }
    }
    return rgba;
  }
  // 行投影集中度：文字行越水平，墨迹越集中在少数行，值越大
  function rowConcentration(rgba, w, h) {
    const prof = new Float64Array(h);
    let totalInk = 0;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if (rgba[(y * w + x) * 4] < 160) { prof[y]++; totalInk++; }
      }
    }
    let sq = 0;
    for (let y = 0; y < h; y++) sq += prof[y] * prof[y];
    return sq / (totalInk * totalInk) * h;
  }
  function meanAbsDiff(a, b) {
    let s = 0;
    for (let i = 0; i < a.length; i += 4) s += Math.abs(a[i] - b[i]);
    return s / (a.length / 4);
  }
  const bentWarp = (x) => 11 * Math.sin(x / 800 * Math.PI * 2) + 9 * (x / 800 - 0.5);
  const bent = makeTextPage(800, 1000, bentWarp);
  const bentBefore = rowConcentration(bent, 800, 1000);
  const straightened = PdfCore.dewarpPage(bent, 800, 1000);
  const bentAfter = rowConcentration(straightened, 800, 1000);
  check('书页拉直：弯行校正后行投影更集中 (' + bentBefore.toFixed(2) + ' -> ' + bentAfter.toFixed(2) + ')',
    straightened !== bent && bentAfter > bentBefore * 1.25);
  const flat = makeTextPage(800, 1000, () => 0);
  const flatOut = PdfCore.dewarpPage(flat, 800, 1000);
  check('书页拉直：平直页基本不变 (平均差 ' + meanAbsDiff(flat, flatOut).toFixed(2) + ')',
    meanAbsDiff(flat, flatOut) < 1);
  const blank = new Uint8ClampedArray(800 * 1000 * 4).fill(255);
  check('书页拉直：空白页原样返回', PdfCore.dewarpPage(blank, 800, 1000) === blank);
  // 照片类：平滑渐变 + 大色块，无文字行节奏，应原样返回不扭曲
  const photo = new Uint8ClampedArray(800 * 1000 * 4);
  for (let y = 0; y < 1000; y++) {
    for (let x = 0; x < 800; x++) {
      const i = (y * 800 + x) * 4;
      const v = 90 + 120 * (x / 800) + 40 * Math.sin(y / 180);
      photo[i] = v; photo[i + 1] = v * 0.85; photo[i + 2] = v * 0.7; photo[i + 3] = 255;
    }
  }
  check('书页拉直：照片类内容原样返回', PdfCore.dewarpPage(photo, 800, 1000) === photo);

  // 大弯曲/整体倾斜：行距自适应搜索范围 + 中值平滑场 + 三遍迭代残差
  const bigBent = makeTextPage(800, 1000, (x) => 22 * Math.sin(x / 800 * Math.PI * 2));
  const bigBefore = rowConcentration(bigBent, 800, 1000);
  const bigAfter = rowConcentration(PdfCore.dewarpPage(bigBent, 800, 1000), 800, 1000);
  check('书页拉直：大弯曲 sin22 集中度提升 > 1.8 倍 (' +
    bigBefore.toFixed(2) + ' -> ' + bigAfter.toFixed(2) + ')', bigAfter > bigBefore * 1.8);
  const tilted = makeTextPage(800, 1000, (x) => 25 * (x / 800 - 0.5));
  const tiltBefore = rowConcentration(tilted, 800, 1000);
  const tiltAfter = rowConcentration(PdfCore.dewarpPage(tilted, 800, 1000), 800, 1000);
  check('书页拉直：整体倾斜 25px 集中度提升 > 2 倍 (' +
    tiltBefore.toFixed(2) + ' -> ' + tiltAfter.toFixed(2) + ')', tiltAfter > tiltBefore * 2);
  const hugeBent = makeTextPage(800, 1000, (x) => 34 * Math.sin(x / 800 * Math.PI * 2));
  const hugeBefore = rowConcentration(hugeBent, 800, 1000);
  const hugeAfter = rowConcentration(PdfCore.dewarpPage(hugeBent, 800, 1000), 800, 1000);
  check('书页拉直：特大弯曲 sin34 集中度提升 > 1.8 倍 (' +
    hugeBefore.toFixed(2) + ' -> ' + hugeAfter.toFixed(2) + ')', hugeAfter > hugeBefore * 1.8);

  // --- 页面手势数学：平移 / 捏合缩放 / 锚点 ---
  check('平移：手指右拖 40px，scrollLeft 减小 40',
    PdfCore.panScroll(200, 100, 140) === 160);
  check('平移：手指上拖 30px，scrollTop 增加 30',
    PdfCore.panScroll(200, 100, 70) === 230);
  check('捏合：双指距离翻倍，zoom 1 -> 2',
    PdfCore.pinchZoom(1, 100, 200) === 2);
  check('捏合：双指距离减半，zoom 2 -> 1',
    PdfCore.pinchZoom(2, 200, 100) === 1);
  check('捏合：zoom 夹在 0.5~4（过大 ' + PdfCore.pinchZoom(3, 100, 400) +
    ' / 过小 ' + PdfCore.pinchZoom(0.6, 200, 50) + '）',
    PdfCore.pinchZoom(3, 100, 400) === 4 && PdfCore.pinchZoom(0.6, 200, 50) === 0.5);
  // 锚点：页在内容坐标 offset=100、宽 800，页内 25% 处要落在视口 200px 处
  // => scroll = 100 + 0.25*800 - 200 = 100；放大一倍后宽 1600、offset 变 50
  // => scroll = 50 + 0.25*1600 - 200 = 250，锚点内容位置不变
  check('锚点缩放：缩放前后中点下内容不动',
    PdfCore.anchoredScroll(100, 800, 0.25, 200) === 100 &&
    PdfCore.anchoredScroll(50, 1600, 0.25, 200) === 250);

  // --- 颜色转换（自制选色盘）---
  check('颜色：rgbToHex 基本色', PdfCore.rgbToHex(255, 0, 128) === '#ff0080' &&
    PdfCore.rgbToHex(0, 0, 0) === '#000000' && PdfCore.rgbToHex(300, -5, 16) === '#ff0010');
  check('颜色：hsvToHex 红/绿/蓝/白/黑',
    PdfCore.hsvToHex(0, 1, 1) === '#ff0000' && PdfCore.hsvToHex(120, 1, 1) === '#00ff00' &&
    PdfCore.hsvToHex(240, 1, 1) === '#0000ff' && PdfCore.hsvToHex(200, 0, 1) === '#ffffff' &&
    PdfCore.hsvToHex(200, 1, 0) === '#000000');
  check('颜色：hex->hsv->hex 往返一致', ['#1b2a5e', '#e84393', '#ffd83d', '#0d9488', '#ffffff', '#222222'].every(function (hex) {
    var hsv = PdfCore.hexToHsv(hex);
    return PdfCore.hsvToHex(hsv.h, hsv.s, hsv.v) === hex;
  }));
  check('颜色：normalizeHex 规范化与拒绝非法',
    PdfCore.normalizeHex('#AABBCC') === '#aabbcc' && PdfCore.normalizeHex('aabbcc') === '#aabbcc' &&
    PdfCore.normalizeHex('#abc') === null && PdfCore.normalizeHex('red') === null &&
    PdfCore.normalizeHex('') === null);

  // 保存样本供人工查看
  fs.writeFileSync(path.join(__dirname, 'sample-output.pdf'), out);
  console.log('sample-output.pdf 已生成，' + out.length + ' 字节');

  console.log(failures === 0 ? '\n全部通过 ✅' : '\n' + failures + ' 项失败 ❌');
  process.exit(failures === 0 ? 0 : 1);
})().catch((e) => { console.error('测试异常:', e); process.exit(1); });
