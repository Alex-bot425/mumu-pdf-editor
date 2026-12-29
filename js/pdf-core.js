/*
 * pdf-core.js — PDF 导出核心逻辑（浏览器与 Node 测试共用）
 *
 * 坐标约定：
 * - 批注坐标 (u, v) 是相对于“显示中的页面”的归一化坐标，
 *   u 从左到右 0..1，v 从上到下 0..1（已包含页面旋转后的方向）。
 * - 导出时按页面总旋转角 r（源文件自带旋转 + 用户旋转，顺时针）
 *   把显示坐标换算回 PDF 原始坐标（原点左下，y 向上）。
 *
 * 页面对象：{ docId, pageIndex, rotation, annotations: [...] }
 *   rotation 为用户追加的顺时针旋转（0/90/180/270）
 * 批注对象：
 *   { type:'stroke', tool:'pen'|'highlight', color:'#rrggbb',
 *     widthFrac:Number, points:[[u,v],...] }
 *   { type:'image', kind:'text'|'signature', dataUrl:String?,
 *     pngBytes:Uint8Array?, u, v, wFrac, hFrac }
 */
(function (global) {
  'use strict';

  function hexToRgb(hex) {
    var m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
    if (!m) return { r: 0, g: 0, b: 0 };
    var n = parseInt(m[1], 16);
    return { r: ((n >> 16) & 255) / 255, g: ((n >> 8) & 255) / 255, b: (n & 255) / 255 };
  }

  // 显示归一化坐标 -> PDF 原始坐标。W/H 为未旋转页面的宽高（pt），r 为总旋转（顺时针）。
  function displayToPdf(u, v, W, H, r) {
    switch (((r % 360) + 360) % 360) {
      case 90:  return { x: v * W,       y: u * H };
      case 180: return { x: (1 - u) * W, y: v * H };
      case 270: return { x: (1 - v) * W, y: (1 - u) * H };
      default:  return { x: u * W,       y: (1 - v) * H };
    }
  }


  // 橡皮擦：沿线段 a->b（显示归一化坐标）擦掉笔画 points 中半径 radius 内的点，
  // 返回擦剩的点段数组（每段是一个 points 数组），一段笔画被擦断时会变成多段。
  // radius 与距离都以“页面高度”为单位，aspect 为页面显示宽/高，用于把 u 方向换算到同一尺度。
  function eraseStrokePoints(points, a, b, radius, aspect) {
    var ax = a[0] * aspect, ay = a[1], bx = b[0] * aspect, by = b[1];
    var dx = bx - ax, dy = by - ay;
    var len2 = dx * dx + dy * dy;
    function distToSegment(px, py) {
      var t = len2 === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / len2;
      t = Math.max(0, Math.min(1, t));
      return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
    }
    var runs = [], run = null, erased = false;
    points.forEach(function (pt) {
      if (distToSegment(pt[0] * aspect, pt[1]) <= radius) {
        erased = true;
        if (run) { runs.push(run); run = null; }
      } else {
        if (!run) run = [];
        run.push(pt);
      }
    });
    if (run) runs.push(run);
    return { runs: runs, erased: erased };
  }

  function dataUrlToBytes(dataUrl) {
    var base64 = dataUrl.split(',')[1] || '';
    if (typeof atob === 'function') {
      var bin = atob(base64);
      var bytes = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return bytes;
    }
    return new Uint8Array(Buffer.from(base64, 'base64'));
  }

  /*
   * buildPdf(PDFLib, pages, getSourceBytes) -> Promise<Uint8Array>
   * getSourceBytes(docId) 返回源 PDF 的 Uint8Array（同步或 Promise 均可）。
   */
  async function buildPdf(PDFLib, pages, getSourceBytes) {
    if (!pages || pages.length === 0) throw new Error('没有可导出的页面');
    var out = await PDFLib.PDFDocument.create();
    var srcCache = {};   // docId -> PDFDocument
    var imgCache = {};   // dataUrl 前缀哈希 -> embedded image

    async function sourceDoc(docId) {
      if (!srcCache[docId]) {
        var bytes = await getSourceBytes(docId);
        srcCache[docId] = await PDFLib.PDFDocument.load(bytes, { ignoreEncryption: false });
      }
      return srcCache[docId];
    }

    for (var pi = 0; pi < pages.length; pi++) {
      var spec = pages[pi];
      var src = await sourceDoc(spec.docId);
      var copied = await out.copyPages(src, [spec.pageIndex]);
      var page = copied[0];
      out.addPage(page);

      var srcRotation = page.getRotation().angle || 0;
      var totalRotation = (((srcRotation + (spec.rotation || 0)) % 360) + 360) % 360;
      page.setRotation(PDFLib.degrees(totalRotation));

      var size = page.getSize(); // 未旋转的 MediaBox 尺寸
      var W = size.width, H = size.height;
      var swapped = totalRotation === 90 || totalRotation === 270;
      var Dw = swapped ? H : W;  // 显示宽度 pt
      var Dh = swapped ? W : H;  // 显示高度 pt

      var anns = spec.annotations || [];
      for (var ai = 0; ai < anns.length; ai++) {
        var ann = anns[ai];
        if (ann.type === 'stroke' && ann.points && ann.points.length) {
          var c = hexToRgb(ann.color);
          var color = PDFLib.rgb(c.r, c.g, c.b);
          var thickness = Math.max(0.6, (ann.widthFrac || 0.004) * Dw);
          var opacity = ann.tool === 'highlight' ? 0.35 : 1;
          if (ann.points.length === 1) {
            var p0 = displayToPdf(ann.points[0][0], ann.points[0][1], W, H, totalRotation);
            page.drawCircle({ x: p0.x, y: p0.y, size: thickness / 2, color: color, opacity: opacity });
          } else {
            for (var si = 1; si < ann.points.length; si++) {
              var a = displayToPdf(ann.points[si - 1][0], ann.points[si - 1][1], W, H, totalRotation);
              var b = displayToPdf(ann.points[si][0], ann.points[si][1], W, H, totalRotation);
              page.drawLine({
                start: a, end: b, thickness: thickness, color: color, opacity: opacity,
                lineCap: PDFLib.LineCapStyle.Round
              });
            }
          }
        } else if (ann.type === 'image') {
          var bytes = ann.pngBytes || (ann.dataUrl ? dataUrlToBytes(ann.dataUrl) : null);
          if (!bytes) continue;
          var key = ann.dataUrl ? ann.dataUrl.length + ':' + ann.dataUrl.slice(0, 64) : null;
          var embedded = key && imgCache[key];
          if (!embedded) {
            embedded = await out.embedPng(bytes);
            if (key) imgCache[key] = embedded;
          }
          // 图片左下角（显示坐标 u, v+hFrac）为绘制锚点；
          // 预旋转 totalRotation 度（逆时针）抵消页面顺时针旋转，显示时保持正向。
          var anchor = displayToPdf(ann.u, ann.v + ann.hFrac, W, H, totalRotation);
          page.drawImage(embedded, {
            x: anchor.x, y: anchor.y,
            width: ann.wFrac * Dw, height: ann.hFrac * Dh,
            rotate: PDFLib.degrees(totalRotation)
          });
        }
      }
    }
    return out.save();
  }

  // 文档扫描增强：估计纸面光影背景并除掉，褶皱/阴影被抹平、背景推向纯白、字迹压深。
  // data 为 RGBA 像素数组（原地修改），mode: 'bw' 强黑白（默认，纯白底纯黑字），
  // 'color' 保留彩色章并去黄。两模式都做 unsharp 锐化，小字不发虚。
  function enhanceScanPixels(data, w, h, mode) {
    var n = w * h;
    var gray = new Float32Array(n);
    for (var i = 0; i < n; i++) {
      var j = i * 4;
      gray[i] = 0.299 * data[j] + 0.587 * data[j + 1] + 0.114 * data[j + 2];
    }
    // 背景估计：分块取最大值（纸面最亮处）→ 小图模糊 → 双线性放大，得到平滑光影图。
    // 彩色模式三通道各估一份背景，各通道除以自己的背景 = 白平衡，纸面去黄。
    var block = Math.max(8, Math.round(Math.min(w, h) / 48)); // 块小一点，背景更贴合书脊阴影等局部光影
    var bw2 = Math.ceil(w / block), bh2 = Math.ceil(h / block);
    var channels = mode === 'color' ? 4 : 1; // 0=灰度，1..3=R/G/B（仅彩色）
    var smalls = [];
    for (var ch0 = 0; ch0 < channels; ch0++) smalls.push(new Float32Array(bw2 * bh2));
    for (var by = 0; by < bh2; by++) {
      for (var bx = 0; bx < bw2; bx++) {
        var y0 = by * block, x0 = bx * block;
        var y1 = Math.min(h, y0 + block), x1 = Math.min(w, x0 + block);
        var mx0 = 0, mx1 = 0, mx2 = 0, mx3 = 0;
        for (var y = y0; y < y1; y++) {
          var row = y * w;
          for (var x = x0; x < x1; x++) {
            var idx0 = row + x;
            if (gray[idx0] > mx0) mx0 = gray[idx0];
            if (channels > 1) {
              var p0 = idx0 * 4;
              if (data[p0] > mx1) mx1 = data[p0];
              if (data[p0 + 1] > mx2) mx2 = data[p0 + 1];
              if (data[p0 + 2] > mx3) mx3 = data[p0 + 2];
            }
          }
        }
        var si = by * bw2 + bx;
        smalls[0][si] = mx0;
        if (channels > 1) { smalls[1][si] = mx1; smalls[2][si] = mx2; smalls[3][si] = mx3; }
      }
    }
    // 小图上做几遍 3x3 模糊，让光影过渡平滑
    for (var ci0 = 0; ci0 < channels; ci0++) {
      var small = smalls[ci0];
      // 彩色通道背景多模糊几遍：把纸面底色扩散进红章内部，避免章被白平衡洗淡
      var passCount = ci0 === 0 ? 4 : 12;
      for (var pass = 0; pass < passCount; pass++) {
        var tmp = new Float32Array(small.length);
        for (var yy = 0; yy < bh2; yy++) {
          for (var xx = 0; xx < bw2; xx++) {
            var sum = 0, cnt = 0;
            for (var dy = -1; dy <= 1; dy++) {
              var sy = yy + dy; if (sy < 0 || sy >= bh2) continue;
              for (var dx = -1; dx <= 1; dx++) {
                var sx = xx + dx; if (sx < 0 || sx >= bw2) continue;
                sum += small[sy * bw2 + sx]; cnt++;
              }
            }
            tmp[yy * bw2 + xx] = sum / cnt;
          }
        }
        small = tmp;
      }
      smalls[ci0] = small;
    }
    // 双线性放大背景到全图（预计算每行/列的插值位置，避免逐像素函数调用）
    var xIx = new Int32Array(w), xTx = new Float32Array(w);
    var yIy = new Int32Array(h), yTy = new Float32Array(h);
    for (var px0 = 0; px0 < w; px0++) {
      var fx = (px0 + 0.5) / block - 0.5;
      xIx[px0] = Math.floor(fx); xTx[px0] = fx - xIx[px0];
    }
    for (var py0 = 0; py0 < h; py0++) {
      var fy = (py0 + 0.5) / block - 0.5;
      yIy[py0] = Math.floor(fy); yTy[py0] = fy - yIy[py0];
    }
    function clampIdx(v, max) { return v < 0 ? 0 : v > max ? max : v; }
    var bgs = [];
    for (var ci1 = 0; ci1 < channels; ci1++) {
      var sm = smalls[ci1];
      var bgFull = new Float32Array(n);
      for (var py1 = 0; py1 < h; py1++) {
        var iy = yIy[py1], ty = yTy[py1];
        var iyA = clampIdx(iy, bh2 - 1) * bw2, iyB = clampIdx(iy + 1, bh2 - 1) * bw2;
        var rowOff = py1 * w;
        for (var px1 = 0; px1 < w; px1++) {
          var ix = xIx[px1], tx = xTx[px1];
          var ixA = clampIdx(ix, bw2 - 1), ixB = clampIdx(ix + 1, bw2 - 1);
          var top = sm[iyA + ixA] * (1 - tx) + sm[iyA + ixB] * tx;
          var bot = sm[iyB + ixA] * (1 - tx) + sm[iyB + ixB] * tx;
          bgFull[rowOff + px1] = top * (1 - ty) + bot * ty;
        }
      }
      bgs.push(bgFull);
    }
    // unsharp 锐化准备：灰度做半径 1 的可分离盒模糊，细节 = 原图 - 模糊
    var blurTmp = new Float32Array(n), blurGray = new Float32Array(n);
    for (var hy = 0; hy < h; hy++) {
      var hRow = hy * w;
      for (var hx = 0; hx < w; hx++) {
        var xl = hx > 0 ? hx - 1 : 0, xr = hx < w - 1 ? hx + 1 : w - 1;
        blurTmp[hRow + hx] = (gray[hRow + xl] + gray[hRow + hx] * 2 + gray[hRow + xr]) / 4;
      }
    }
    for (var vy = 0; vy < h; vy++) {
      var yu = vy > 0 ? vy - 1 : 0, yd = vy < h - 1 ? vy + 1 : h - 1;
      var vRow = vy * w, uRow = yu * w, dRow = yd * w;
      for (var vx = 0; vx < w; vx++) {
        blurGray[vRow + vx] = (blurTmp[uRow + vx] + blurTmp[vRow + vx] * 2 + blurTmp[dRow + vx]) / 4;
      }
    }
    function clamp255(v) { return v < 0 ? 0 : v > 255 ? 255 : v; }
    var sharpK = mode === 'bw' ? 1.1 : 0.8; // 锐化强度：黑白更狠，彩色收一点防噪点
    for (var idx = 0; idx < n; idx++) {
      var p = idx * 4;
      var bg = bgs[0][idx];
      if (bg < 40) bg = 40; // 防除零，极暗处不强行提亮
      // 锐化后的灰度再除以背景：字芯更黑、纸面更白，小字边缘不发虚
      var sharpGray = gray[idx] + sharpK * (gray[idx] - blurGray[idx]);
      var norm = sharpGray / bg; // 1=纸面，越小越是字迹
      if (mode === 'bw') {
        // 强黑白软阈值（比旧版陡得多）：norm>=0.78 纯白，<=0.58 纯黑，
        // 中间窄带保留抗锯齿。淡字（norm~0.6）也压到近黑，褶皱阴影（~0.8）归白。
        var v;
        if (norm >= 0.78) v = 255;
        else if (norm <= 0.58) v = 0;
        else {
          var t = (norm - 0.58) / 0.20;
          v = 255 * t * t * (3 - 2 * t); // smoothstep，边缘过渡自然
        }
        data[p] = data[p + 1] = data[p + 2] = v;
      } else {
        // 彩色：各通道除以自己的背景（白平衡去黄），锐化量按背景比例加回，
        // 再 gamma 压暗中间调让字迹变黑，近白推向纯白，章和彩色保留。
        var mxc = Math.max(data[p], data[p + 1], data[p + 2]);
        var mnc = Math.min(data[p], data[p + 1], data[p + 2]);
        var colorful = mxc - mnc > 35;
        var sharpDelta = sharpK * (gray[idx] - blurGray[idx]) * 255 / bg;
        for (var c = 0; c < 3; c++) {
          var bgc = bgs[c + 1][idx];
          if (bgc < 40) bgc = 40;
          var cv = data[p + c] * 255 / bgc + sharpDelta;
          cv = clamp255(cv);
          cv = 255 * Math.pow(cv / 255, 1.55); // gamma：纸面几乎不变，灰字压黑
          cv = (cv - 28) * 255 / (238 - 28);
          cv = clamp255(cv);
          if (!colorful && cv > 198) cv = 255 - (255 - cv) * 0.22;
          data[p + c] = cv;
        }
        // 轻微增饱和，让红章更像扫描件
        var g2 = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
        if (g2 < 235) {
          for (var c2 = 0; c2 < 3; c2++) {
            data[p + c2] = clamp255(g2 + (data[p + c2] - g2) * 1.15);
          }
        }
      }
    }
  }

  /*
   * 自动找纸边：detectDocumentQuad(gray, w, h)
   * gray 为灰度数组（0-255，长度 w*h）。成功返回归一化四角
   * [{x,y} 左上, 右上, 右下, 左下]，没把握返回 null（宁可不裁也不要裁错）。
   * 思路：降采样+模糊 → 多个候选二值化（Otsu 上下多阈值 + 分块自适应阈值，
   * 后者应对半边阴影/强光照渐变下全局阈值切掉半张纸）→ 形态学闭运算填字迹
   * 孔洞 → 最大连通域 → 凸包 → 近似四边形 → 沿边拟合直线求交点精修角点 →
   * 多重合理性校验（面积/边长/角度/填充率/内外亮度/逐边对比，假边即
   * 边两侧几乎无对比的边直接否决），按分数选最优，分数太低放弃。
   */
  function detectDocumentQuad(gray, w, h) {
    if (!gray || !w || !h || gray.length < w * h || w < 40 || h < 40) return null;

    // 降采样到长边约 480，检测够快也够稳
    var scale = Math.min(1, 480 / Math.max(w, h));
    var dw = Math.max(2, Math.round(w * scale));
    var dh = Math.max(2, Math.round(h * scale));
    var img = new Float32Array(dw * dh);
    if (scale > 0.92) { // 输入已是小图（app 传约 400 宽），直接拷贝免平均
      dw = w; dh = h;
      img = new Float32Array(w * h);
      for (var ci0 = 0; ci0 < w * h; ci0++) img[ci0] = gray[ci0];
    }
    for (var y = scale > 0.92 ? dh : 0; y < dh; y++) {
      var sy0 = Math.floor(y / scale), sy1 = Math.max(sy0 + 1, Math.floor((y + 1) / scale));
      for (var x = 0; x < dw; x++) {
        var sx0 = Math.floor(x / scale), sx1 = Math.max(sx0 + 1, Math.floor((x + 1) / scale));
        var sum = 0, cnt = 0;
        for (var yy = sy0; yy < sy1 && yy < h; yy++) {
          for (var xx = sx0; xx < sx1 && xx < w; xx++) { sum += gray[yy * w + xx]; cnt++; }
        }
        img[y * dw + x] = cnt ? sum / cnt : 0;
      }
    }
    // 两遍 3x3 模糊（可分离盒模糊，与 3x3 均值等价），压掉噪点和字迹边缘
    for (var pass = 0; pass < 2; pass++) {
      var hBlur = new Float32Array(img.length);
      for (var by = 0; by < dh; by++) {
        var bRow = by * dw;
        for (var bx = 0; bx < dw; bx++) {
          var bs = img[bRow + bx], bc = 1;
          if (bx > 0) { bs += img[bRow + bx - 1]; bc++; }
          if (bx < dw - 1) { bs += img[bRow + bx + 1]; bc++; }
          hBlur[bRow + bx] = bs / bc;
        }
      }
      var blurred = new Float32Array(img.length);
      for (var by2 = 0; by2 < dh; by2++) {
        var bRow2 = by2 * dw;
        for (var bx2 = 0; bx2 < dw; bx2++) {
          var bs2 = hBlur[bRow2 + bx2], bc2 = 1;
          if (by2 > 0) { bs2 += hBlur[bRow2 - dw + bx2]; bc2++; }
          if (by2 < dh - 1) { bs2 += hBlur[bRow2 + dw + bx2]; bc2++; }
          blurred[bRow2 + bx2] = bs2 / bc2;
        }
      }
      img = blurred;
    }
    var total = dw * dh;

    // Otsu 阈值 + 直方图（候选阈值预检也用它，免得为注定失败的阈值建二值图）
    var hist = new Float64Array(256);
    for (var i = 0; i < total; i++) {
      var g = img[i] < 0 ? 0 : img[i] > 255 ? 255 : Math.round(img[i]);
      hist[g]++;
    }
    var sumAll = 0;
    for (var t0 = 0; t0 < 256; t0++) sumAll += t0 * hist[t0];
    var sumB = 0, wB = 0, bestVar = -1, thr = 127;
    for (var t = 0; t < 256; t++) {
      wB += hist[t];
      if (!wB) continue;
      var wF = total - wB;
      if (!wF) break;
      sumB += t * hist[t];
      var mB = sumB / wB, mF = (sumAll - sumB) / wF;
      var between = wB * wF * (mB - mF) * (mB - mF);
      if (between > bestVar) { bestVar = between; thr = t; }
    }
    // 累计计数/亮度和：任意阈值的亮占比与两类均值 O(1) 可查
    var cumCnt = new Float64Array(257), cumSum = new Float64Array(257);
    for (var ct0 = 0; ct0 < 256; ct0++) {
      cumCnt[ct0 + 1] = cumCnt[ct0] + hist[ct0];
      cumSum[ct0 + 1] = cumSum[ct0] + ct0 * hist[ct0];
    }
    function thrStats(th) { // 亮 = > th
      var darkCnt = cumCnt[th + 1], brightCnt = total - darkCnt;
      if (!darkCnt || !brightCnt) return null;
      return {
        brightFrac: brightCnt / total,
        diff: (sumAll - cumSum[th + 1]) / brightCnt - cumSum[th + 1] / darkCnt,
        brightMean: (sumAll - cumSum[th + 1]) / brightCnt,
        darkMean: cumSum[th + 1] / darkCnt
      };
    }

    // 形态学闭运算（先膨胀后腐蚀，可分离前缀和求窗口和）：
    // 缓冲区在候选间复用，避免每个阈值都分配多张全图数组。
    var morphRadius = Math.max(2, Math.round(Math.min(dw, dh) / 120));
    var scratchHSum = new Int32Array(total);
    var scratchDilated = new Uint8Array(total);
    var scratchClosed = new Uint8Array(total);
    var scratchLabel = new Int32Array(total);
    var winWArr = new Int32Array(dw), winHArr = new Int32Array(dh);
    for (var wi = 0; wi < dw; wi++) {
      winWArr[wi] = Math.min(dw, wi + morphRadius + 1) - Math.max(0, wi - morphRadius);
    }
    for (var wj = 0; wj < dh; wj++) {
      winHArr[wj] = Math.min(dh, wj + morphRadius + 1) - Math.max(0, wj - morphRadius);
    }
    function closeBin(bin) {
      // 两遍可分离滑动窗口：横向窗口和存 scratchHSum，纵向用列累加器滑动，
      // 全程行主序访问。pass0 膨胀（窗口和>0），pass1 腐蚀（窗口和=窗口面积）。
      var colAcc = new Int32Array(dw);
      for (var pass = 0; pass < 2; pass++) {
        var src = pass === 0 ? bin : scratchDilated;
        var dst = pass === 0 ? scratchDilated : scratchClosed;
        for (var ry = 0; ry < dh; ry++) {
          var rOff = ry * dw;
          var runSum = 0;
          var initEnd = Math.min(dw, morphRadius + 1);
          for (var rx = 0; rx < initEnd; rx++) runSum += src[rOff + rx];
          for (var rx2 = 0; rx2 < dw; rx2++) {
            scratchHSum[rOff + rx2] = runSum;
            var outX = rx2 - morphRadius, inX = rx2 + morphRadius + 1;
            if (outX >= 0) runSum -= src[rOff + outX];
            if (inX < dw) runSum += src[rOff + inX];
          }
        }
        colAcc.fill(0);
        var initRows = Math.min(dh, morphRadius + 1);
        for (var iy = 0; iy < initRows; iy++) {
          var iOff = iy * dw;
          for (var ix = 0; ix < dw; ix++) colAcc[ix] += scratchHSum[iOff + ix];
        }
        for (var cy = 0; cy < dh; cy++) {
          var cOff = cy * dw;
          if (pass === 0) {
            for (var cx = 0; cx < dw; cx++) dst[cOff + cx] = colAcc[cx] > 0 ? 1 : 0;
          } else {
            var winH = winHArr[cy];
            for (var cx2 = 0; cx2 < dw; cx2++) {
              dst[cOff + cx2] = colAcc[cx2] >= winWArr[cx2] * winH ? 1 : 0;
            }
          }
          var outY = cy - morphRadius, inY = cy + morphRadius + 1;
          if (outY >= 0) {
            var oOff = outY * dw;
            for (var ox = 0; ox < dw; ox++) colAcc[ox] -= scratchHSum[oOff + ox];
          }
          if (inY < dh) {
            var nOff = inY * dw;
            for (var nx = 0; nx < dw; nx++) colAcc[nx] += scratchHSum[nOff + nx];
          }
        }
      }
      return scratchClosed;
    }

    // 对一张二值图（1=亮）求候选四边形并校验打分，不过校验返回 null。
    // minDiff：亮暗两类均值差下限（自适应二值图放宽一点）。
    function tryBin(bin, minDiff, knownStats) {
      // knownStats 由调用方顺带算好（阈值候选查直方图、自适应建图时累计），免全图重扫
      var brightFrac, classDiff;
      if (knownStats) {
        brightFrac = knownStats.brightFrac;
        classDiff = knownStats.diff;
      } else {
        var brightCnt = 0, brightSum = 0, darkSum = 0;
        for (var bi = 0; bi < total; bi++) {
          if (bin[bi]) { brightCnt++; brightSum += img[bi]; }
          else darkSum += img[bi];
        }
        if (!brightCnt || brightCnt === total) return null;
        brightFrac = brightCnt / total;
        classDiff = brightSum / brightCnt - darkSum / (total - brightCnt);
      }
      if (classDiff < minDiff) return null;
      if (brightFrac < 0.18 || brightFrac > 0.985) return null;

      // 闭运算：填掉纸上黑字的孔洞、连上断裂边缘
      var closed = closeBin(bin);

      // 最大连通域（4 邻域，两遍并查集标记）
      var label = scratchLabel;
      label.fill(-1);
      var parent = [];
      function findRoot(a) {
        var r = a;
        while (parent[r] !== r) r = parent[r];
        while (parent[a] !== r) { var nxt = parent[a]; parent[a] = r; a = nxt; }
        return r;
      }
      for (var sy = 0; sy < dh; sy++) {
        for (var sx = 0; sx < dw; sx++) {
          var sIdx = sy * dw + sx;
          if (!closed[sIdx]) continue;
          var left = sx > 0 ? label[sIdx - 1] : -1;
          var top = sy > 0 ? label[sIdx - dw] : -1;
          if (left < 0 && top < 0) {
            label[sIdx] = parent.length;
            parent.push(parent.length);
          } else if (top < 0) {
            label[sIdx] = findRoot(left);
          } else if (left < 0) {
            label[sIdx] = findRoot(top);
          } else {
            var rl = findRoot(left), rt = findRoot(top);
            if (rl !== rt) parent[Math.max(rl, rt)] = Math.min(rl, rt);
            label[sIdx] = Math.min(rl, rt);
          }
        }
      }
      if (!parent.length) return null;
      var areas = new Int32Array(parent.length);
      // 每个根标签的包围盒顺带统计，边界扫描只扫最大连通域的包围盒
      var bbMinX = new Int32Array(parent.length), bbMaxX = new Int32Array(parent.length);
      var bbMinY = new Int32Array(parent.length), bbMaxY = new Int32Array(parent.length);
      for (var bi2 = 0; bi2 < parent.length; bi2++) {
        bbMinX[bi2] = dw; bbMinY[bi2] = dh; bbMaxX[bi2] = -1; bbMaxY[bi2] = -1;
      }
      for (var ay = 0; ay < dh; ay++) {
        var aOff = ay * dw;
        for (var ax = 0; ax < dw; ax++) {
          var aIdx = aOff + ax;
          if (label[aIdx] < 0) continue;
          var root = findRoot(label[aIdx]);
          label[aIdx] = root;
          areas[root]++;
          if (ax < bbMinX[root]) bbMinX[root] = ax;
          if (ax > bbMaxX[root]) bbMaxX[root] = ax;
          if (ay < bbMinY[root]) bbMinY[root] = ay;
          if (ay > bbMaxY[root]) bbMaxY[root] = ay;
        }
      }
      var bestLabel = -1, bestArea = 0;
      for (var aj = 0; aj < areas.length; aj++) {
        if (areas[aj] > bestArea) { bestArea = areas[aj]; bestLabel = aj; }
      }
      var bbX0 = bbMinX[bestLabel], bbX1 = bbMaxX[bestLabel];
      var bbY0 = bbMinY[bestLabel], bbY1 = bbMaxY[bestLabel];
      var compFrac = bestArea / total;
      if (compFrac < 0.18 || compFrac > 0.985) return null;

      // 连通域边界点 → 凸包（单调链）
      var pts = [];
      for (var py = bbY0; py <= bbY1; py++) {
        for (var px = bbX0; px <= bbX1; px++) {
          var pIdx = py * dw + px;
          if (label[pIdx] !== bestLabel) continue;
          if (px === 0 || py === 0 || px === dw - 1 || py === dh - 1 ||
              label[pIdx - 1] !== bestLabel || label[pIdx + 1] !== bestLabel ||
              label[pIdx - dw] !== bestLabel || label[pIdx + dw] !== bestLabel) {
            pts.push([px, py]);
          }
        }
      }
      if (pts.length < 4) return null;
      pts.sort(function (a, b) { return a[0] - b[0] || a[1] - b[1]; });
      function cross(o, a, b) { return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]); }
      var lower = [], upper = [], pi;
      for (pi = 0; pi < pts.length; pi++) {
        while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], pts[pi]) <= 0) lower.pop();
        lower.push(pts[pi]);
      }
      for (pi = pts.length - 1; pi >= 0; pi--) {
        while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], pts[pi]) <= 0) upper.pop();
        upper.push(pts[pi]);
      }
      var hull = lower.slice(0, -1).concat(upper.slice(0, -1));
      if (hull.length < 4) return null;

      // 凸包近似四边形：Douglas-Peucker 逐步加大容差，取恰好 4 个顶点的结果；
      // 若容差跳变越过 4 个顶点，退回极值角点法。
      function dpChain(chain, eps) {
        if (chain.length <= 2) return chain.slice();
        var keep = new Uint8Array(chain.length);
        keep[0] = keep[chain.length - 1] = 1;
        var work = [[0, chain.length - 1]];
        while (work.length) {
          var seg = work.pop(), i0 = seg[0], i1 = seg[1];
          var ax = chain[i0][0], ay = chain[i0][1], bx = chain[i1][0], by = chain[i1][1];
          var len = Math.hypot(bx - ax, by - ay) || 1;
          var maxD = 0, maxI = -1;
          for (var k = i0 + 1; k < i1; k++) {
            var d = Math.abs((chain[k][0] - ax) * (by - ay) - (chain[k][1] - ay) * (bx - ax)) / len;
            if (d > maxD) { maxD = d; maxI = k; }
          }
          if (maxI > 0 && maxD > eps) {
            keep[maxI] = 1;
            work.push([i0, maxI]);
            work.push([maxI, i1]);
          }
        }
        var out = [];
        for (var k2 = 0; k2 < chain.length; k2++) if (keep[k2]) out.push(chain[k2]);
        return out;
      }
      // 以凸包上相距最远的两点为界拆成两条链（只算一次，容差循环复用）
      var fi = 0, fj = 0, fd = -1;
      for (var ha = 0; ha < hull.length; ha++) {
        for (var hb = ha + 1; hb < hull.length; hb++) {
          var dd = (hull[ha][0] - hull[hb][0]) * (hull[ha][0] - hull[hb][0]) +
                   (hull[ha][1] - hull[hb][1]) * (hull[ha][1] - hull[hb][1]);
          if (dd > fd) { fd = dd; fi = ha; fj = hb; }
        }
      }
      var chain1 = hull.slice(fi, fj + 1);
      var chain2 = hull.slice(fj).concat(hull.slice(0, fi + 1));
      var perimeter = 0;
      for (var hi = 0; hi < hull.length; hi++) {
        var hn = hull[(hi + 1) % hull.length];
        perimeter += Math.hypot(hn[0] - hull[hi][0], hn[1] - hull[hi][1]);
      }
      var quadPts = null;
      if (hull.length === 4) {
        quadPts = hull.slice();
      } else {
        for (var ef = 0.002; ef <= 0.12; ef *= 1.35) {
          var eps = perimeter * ef;
          var cand = dpChain(chain1, eps).slice(0, -1).concat(dpChain(chain2, eps).slice(0, -1));
          if (cand.length === 4) { quadPts = cand; break; }
          if (cand.length < 4) break;
        }
      }
      if (!quadPts) {
        // 极值角点：左上 min(x+y)、右下 max(x+y)、右上 max(x-y)、左下 min(x-y)
        var tl = null, tr = null, br = null, bl = null;
        hull.forEach(function (p) {
          if (!tl || p[0] + p[1] < tl[0] + tl[1]) tl = p;
          if (!br || p[0] + p[1] > br[0] + br[1]) br = p;
          if (!tr || p[0] - p[1] > tr[0] - tr[1]) tr = p;
          if (!bl || p[0] - p[1] < bl[0] - bl[1]) bl = p;
        });
        quadPts = [tl, tr, br, bl];
        var seen = {};
        for (var qi = 0; qi < 4; qi++) {
          var key = quadPts[qi][0] + ',' + quadPts[qi][1];
          if (seen[key]) return null;
          seen[key] = 1;
        }
      }

      // 排序为 左上→右上→右下→左下（屏幕坐标顺时针）
      var cenX = 0, cenY = 0;
      quadPts.forEach(function (p) { cenX += p[0]; cenY += p[1]; });
      cenX /= 4; cenY /= 4;
      quadPts.sort(function (a, b) {
        return Math.atan2(a[1] - cenY, a[0] - cenX) - Math.atan2(b[1] - cenY, b[0] - cenX);
      });
      var startIdx = 0;
      for (var si2 = 1; si2 < 4; si2++) {
        if (quadPts[si2][0] + quadPts[si2][1] < quadPts[startIdx][0] + quadPts[startIdx][1]) startIdx = si2;
      }
      quadPts = quadPts.slice(startIdx).concat(quadPts.slice(0, startIdx));
      quadPts = quadPts.map(function (p) { return [p[0], p[1]]; });

      // 角点精修：每条边取凸包上贴近该边的点拟合直线（主成分方向），
      // 相邻直线求交点得亚像素角点；移动过大/破坏凸性就保留原角点。
      (function refineCorners() {
        var lines = [];
        for (var ei = 0; ei < 4; ei++) {
          var a = quadPts[ei], b = quadPts[(ei + 1) % 4];
          var evx = b[0] - a[0], evy = b[1] - a[1];
          var eLen = Math.hypot(evx, evy) || 1;
          var ux = evx / eLen, uy = evy / eLen;
          var nx = -uy, ny = ux;
          var cnt2 = 0, mx = 0, my = 0, sxx = 0, syy = 0, sxy = 0;
          var edgePts = [];
          for (var hp = 0; hp < hull.length; hp++) {
            var relX = hull[hp][0] - a[0], relY = hull[hp][1] - a[1];
            var along = relX * ux + relY * uy;
            if (along < eLen * 0.12 || along > eLen * 0.88) continue;
            if (Math.abs(relX * nx + relY * ny) > 3) continue;
            edgePts.push(hull[hp]);
            mx += hull[hp][0]; my += hull[hp][1]; cnt2++;
          }
          if (cnt2 < 6) { lines.push({ x: a[0], y: a[1], dx: ux, dy: uy }); continue; }
          mx /= cnt2; my /= cnt2;
          for (var ep = 0; ep < edgePts.length; ep++) {
            var ddx = edgePts[ep][0] - mx, ddy = edgePts[ep][1] - my;
            sxx += ddx * ddx; syy += ddy * ddy; sxy += ddx * ddy;
          }
          var ang = 0.5 * Math.atan2(2 * sxy, sxx - syy);
          var dx2 = Math.cos(ang), dy2 = Math.sin(ang);
          if (dx2 * ux + dy2 * uy < 0) { dx2 = -dx2; dy2 = -dy2; }
          lines.push({ x: mx, y: my, dx: dx2, dy: dy2 });
        }
        var refined = [];
        var maxMove = 0.06 * Math.min(dw, dh);
        for (var ci = 0; ci < 4; ci++) {
          var l1 = lines[(ci + 3) % 4], l2 = lines[ci];
          var den = l1.dx * l2.dy - l1.dy * l2.dx;
          var orig = quadPts[ci];
          if (Math.abs(den) < 0.08) { refined.push(orig); continue; }
          var tt = ((l2.x - l1.x) * l2.dy - (l2.y - l1.y) * l2.dx) / den;
          var rx = l1.x + tt * l1.dx, ry = l1.y + tt * l1.dy;
          if (Math.hypot(rx - orig[0], ry - orig[1]) > maxMove ||
              rx < -2 || ry < -2 || rx > dw + 1 || ry > dh + 1) {
            refined.push(orig);
          } else {
            refined.push([Math.max(0, Math.min(dw - 1, rx)),
                          Math.max(0, Math.min(dh - 1, ry))]);
          }
        }
        // 精修后必须仍凸且面积变化不大，否则整体放弃精修
        var sign2 = 0, areaOld = 0, areaNew = 0;
        for (var vi = 0; vi < 4; vi++) {
          var vn = (vi + 1) % 4;
          areaOld += quadPts[vi][0] * quadPts[vn][1] - quadPts[vn][0] * quadPts[vi][1];
          areaNew += refined[vi][0] * refined[vn][1] - refined[vn][0] * refined[vi][1];
          var vp = refined[(vi + 3) % 4], vc = refined[vi], vq = refined[vn];
          var cr2 = (vc[0] - vp[0]) * (vq[1] - vc[1]) - (vc[1] - vp[1]) * (vq[0] - vc[0]);
          if (cr2 === 0) return;
          if (sign2 === 0) sign2 = cr2 > 0 ? 1 : -1;
          else if ((cr2 > 0 ? 1 : -1) !== sign2) return;
        }
        if (Math.abs(areaNew) < Math.abs(areaOld) * 0.78 ||
            Math.abs(areaNew) > Math.abs(areaOld) * 1.28) return;
        quadPts = refined;
        cenX = 0; cenY = 0;
        quadPts.forEach(function (p) { cenX += p[0]; cenY += p[1]; });
        cenX /= 4; cenY /= 4;
      })();

      // ---- 合理性校验 ----
      var quadArea2 = 0;
      for (var ai2 = 0; ai2 < 4; ai2++) {
        var an = quadPts[(ai2 + 1) % 4];
        quadArea2 += quadPts[ai2][0] * an[1] - an[0] * quadPts[ai2][1];
      }
      var quadArea = Math.abs(quadArea2) / 2;
      var quadFrac = quadArea / total;
      if (quadFrac < 0.22 || quadFrac > 0.97) return null; // 太小或几乎满幅，不裁
      var edges = [];
      for (var ei2 = 0; ei2 < 4; ei2++) {
        var en = quadPts[(ei2 + 1) % 4];
        edges.push(Math.hypot(en[0] - quadPts[ei2][0], en[1] - quadPts[ei2][1]));
      }
      var minEdge = Math.min(edges[0], edges[1], edges[2], edges[3]);
      if (minEdge < 0.15 * Math.min(dw, dh)) return null; // 边太短，退化
      if (Math.max(edges[0], edges[2]) / Math.min(edges[0], edges[2]) > 3.5) return null;
      if (Math.max(edges[1], edges[3]) / Math.min(edges[1], edges[3]) > 3.5) return null;
      // 凸性与内角
      var sign = 0;
      for (var ci2 = 0; ci2 < 4; ci2++) {
        var prev = quadPts[(ci2 + 3) % 4], cur2 = quadPts[ci2], next = quadPts[(ci2 + 1) % 4];
        var cr = (cur2[0] - prev[0]) * (next[1] - cur2[1]) - (cur2[1] - prev[1]) * (next[0] - cur2[0]);
        if (cr === 0) return null;
        if (sign === 0) sign = cr > 0 ? 1 : -1;
        else if ((cr > 0 ? 1 : -1) !== sign) return null;
        var v1x = prev[0] - cur2[0], v1y = prev[1] - cur2[1];
        var v2x = next[0] - cur2[0], v2y = next[1] - cur2[1];
        var cosA = (v1x * v2x + v1y * v2y) /
          ((Math.hypot(v1x, v1y) || 1) * (Math.hypot(v2x, v2y) || 1));
        var ang2 = Math.acos(Math.max(-1, Math.min(1, cosA))) * 180 / Math.PI;
        if (ang2 < 30 || ang2 > 150) return null;
      }
      // 连通域应基本填满四边形（否则形状不是一张纸）
      var fillRatio = bestArea / quadArea;
      if (fillRatio < 0.70 || fillRatio > 1.08) return null;

      // 四边形内外亮度：用 70 分位而非均值，纸上黑字不会把内侧均值拉低
      // （亮地板场景曾因此误拒真纸）；防渐变桌面之类误检。
      var inHist = new Float64Array(256), outHist = new Float64Array(256);
      var inCnt = 0, outCnt = 0;
      for (var my = 0; my < dh; my += 2) {
        // 凸四边形与水平扫描线的交区间，区间内为纸内
        var spanL = Infinity, spanR = -Infinity;
        for (var ei3 = 0; ei3 < 4; ei3++) {
          var ea3 = quadPts[ei3], eb3 = quadPts[(ei3 + 1) % 4];
          if ((ea3[1] <= my && eb3[1] > my) || (eb3[1] <= my && ea3[1] > my)) {
            var xInt = ea3[0] + (my - ea3[1]) / (eb3[1] - ea3[1]) * (eb3[0] - ea3[0]);
            if (xInt < spanL) spanL = xInt;
            if (xInt > spanR) spanR = xInt;
          }
        }
        for (var mx = 0; mx < dw; mx += 2) {
          var gv = img[my * dw + mx];
          var gi = gv < 0 ? 0 : gv > 255 ? 255 : Math.round(gv);
          if (mx >= spanL && mx <= spanR) { inHist[gi]++; inCnt++; }
          else { outHist[gi]++; outCnt++; }
        }
      }
      if (!inCnt || !outCnt) return null;
      function percentile(hst, cnt3, q) {
        var need = cnt3 * q, acc3 = 0;
        for (var pv = 0; pv < 256; pv++) {
          acc3 += hst[pv];
          if (acc3 >= need) return pv;
        }
        return 255;
      }
      if (percentile(inHist, inCnt, 0.70) - percentile(outHist, outCnt, 0.70) < 10) return null;

      // 逐边对比：真纸边两侧应有明显亮度差（阴影侧可以反转，但不能没有）。
      // 某条边两侧几乎无差 = 这条边切在纸面/背景内部（如强渐变下全局阈值
      // 只圈住亮半边），是假边，整候选否决。
      function sampleGray(x, y) {
        if (x < 0 || y < 0 || x > dw - 1 || y > dh - 1) return null;
        var x0 = Math.floor(x), y0 = Math.floor(y);
        var x1 = Math.min(dw - 1, x0 + 1), y1 = Math.min(dh - 1, y0 + 1);
        var tx = x - x0, ty = y - y0;
        return img[y0 * dw + x0] * (1 - tx) * (1 - ty) + img[y0 * dw + x1] * tx * (1 - ty) +
               img[y1 * dw + x0] * (1 - tx) * ty + img[y1 * dw + x1] * tx * ty;
      }
      var edgeDiffSum = 0, edgeSamples = 0, minAbsEdge = Infinity;
      for (var edi = 0; edi < 4; edi++) {
        var ea = quadPts[edi], eb = quadPts[(edi + 1) % 4];
        var evx2 = eb[0] - ea[0], evy2 = eb[1] - ea[1];
        var eLen2 = Math.hypot(evx2, evy2) || 1;
        var enx = -evy2 / eLen2, eny = evx2 / eLen2;
        // 法线指向四边形内部
        if ((cenX - ea[0]) * enx + (cenY - ea[1]) * eny < 0) { enx = -enx; eny = -eny; }
        var steps = Math.max(8, Math.floor(eLen2 / 6));
        var inVals = [], outVals = [];
        for (var st = 0; st <= steps; st++) {
          var tt2 = 0.08 + 0.84 * st / steps;
          var px2 = ea[0] + evx2 * tt2, py2 = ea[1] + evy2 * tt2;
          var inside = sampleGray(px2 + enx * 3, py2 + eny * 3);
          var outside = sampleGray(px2 - enx * 3, py2 - eny * 3);
          if (inside === null || outside === null) continue;
          inVals.push(inside);
          outVals.push(outside);
        }
        var eCnt = inVals.length;
        if (eCnt >= 4) {
          // 稳健估计：内侧取 p75（避开踩到字迹的采样）、外侧取中位数。
          // 用均值时亮地板场景内侧均值被黑字拉到与地板接近，真边会被误判假边。
          inVals.sort(function (a, b) { return a - b; });
          outVals.sort(function (a, b) { return a - b; });
          var eMean = inVals[Math.floor(eCnt * 0.75)] - outVals[Math.floor(eCnt * 0.5)];
          if (eCnt >= 8 && Math.abs(eMean) < 6) return null; // 假边
          if (Math.abs(eMean) < minAbsEdge) minAbsEdge = Math.abs(eMean);
          edgeDiffSum += eMean * eCnt;
          edgeSamples += eCnt;
        }
      }
      var edgeDiff = edgeSamples >= 12 ? edgeDiffSum / edgeSamples : 0;
      if (edgeSamples >= 12 && edgeDiff < 12) return null;
      if (fillRatio < 0.80 && edgeDiff < 30) return null; // 填充不满时必须有强纸边才信
      if (minAbsEdge === Infinity) minAbsEdge = 0;

      var quadOut = quadPts.map(function (p) {
        return {
          x: Math.max(0, Math.min(1, p[0] / (dw - 1))),
          y: Math.max(0, Math.min(1, p[1] / (dh - 1)))
        };
      });
      // 候选分数：填充率越接近 1、边缘对比越强（尤其最弱的那条边）、
      // 面积越像一页纸，分数越高。角点贴着画面边、面积接近整幅的候选
      // 多半是把背景也圈进来了，重罚。面积项让整张纸胜过阴影下的亮半边。
      var borderCorners = 0;
      quadOut.forEach(function (p) {
        if (p.x <= 0.002 || p.x >= 0.998 || p.y <= 0.002 || p.y >= 0.998) borderCorners++;
        // 角点正好落在画面角上，多半是把亮背景圈进来了（如亮地板连通书页）
        if ((p.x <= 0.002 || p.x >= 0.998) && (p.y <= 0.002 || p.y >= 0.998)) borderCorners += 2;
      });
      var score = fillRatio * 2 + Math.min(edgeDiff, 70) / 35 +
        Math.min(minAbsEdge, 40) / 40 * 0.5 +
        (quadFrac > 0.30 && quadFrac < 0.85 ? 0.5 : 0) +
        Math.min(quadFrac, 0.80) * 0.8 -
        borderCorners * 0.8 - (quadFrac > 0.88 ? (quadFrac - 0.88) * 8 : 0);
      return { quad: quadOut, score: score, quadFrac: quadFrac,
               fillRatio: fillRatio, minAbsEdge: minAbsEdge, borderCorners: borderCorners };
    }

    function tryThreshold(th) {
      // 两类亮度差太小 = 画面里没有明显的“亮纸面”，放弃（如纯桌面、整幅均匀）
      var st = thrStats(th);
      if (!st || st.diff < 30) return null;
      if (st.brightFrac < 0.18 || st.brightFrac > 0.985) return null;
      var bin = new Uint8Array(total);
      for (var bi = 0; bi < total; bi++) bin[bi] = img[bi] > th ? 1 : 0;
      return tryBin(bin, 30, st);
    }

    // 分块自适应阈值：每块用 p12/p88 中点作阈值并双线性插值成阈值场。
    // 半边阴影、强光照渐变下纸面亮度跨度大，全局阈值只能圈住亮半边，
    // 局部阈值能把整张纸连成一片。均匀块（纯桌面/无字纸面）阈值抬到
    // p88 之上判暗，避免整块噪声被判亮。
    function tryAdaptive() {
      var gx = Math.max(3, Math.round(dw / 100));
      var gy = Math.max(3, Math.round(dh / 100));
      var tileThr = new Float32Array(gx * gy);
      for (var ty = 0; ty < gy; ty++) {
        for (var tx = 0; tx < gx; tx++) {
          var x0 = Math.floor(tx * dw / gx), x1 = Math.floor((tx + 1) * dw / gx);
          var y0 = Math.floor(ty * dh / gy), y1 = Math.floor((ty + 1) * dh / gy);
          var th2 = new Float64Array(256);
          var tileN = 0;
          for (var yy = y0; yy < y1; yy += 2) { // 隔点采样估分位数足够
            for (var xx = x0; xx < x1; xx += 2) {
              var gv = img[yy * dw + xx];
              th2[gv < 0 ? 0 : gv > 255 ? 255 : Math.round(gv)]++;
              tileN++;
            }
          }
          var acc = 0, p12 = 0, p88 = 255, got12 = false;
          for (var pv = 0; pv < 256; pv++) {
            acc += th2[pv];
            if (!got12 && acc >= tileN * 0.12) { p12 = pv; got12 = true; }
            if (acc >= tileN * 0.88) { p88 = pv; break; }
          }
          tileThr[ty * gx + tx] = p88 - p12 < 26 ? p88 + 16 : (p12 + p88) / 2;
        }
      }
      var bin = new Uint8Array(total);
      var brightCnt2 = 0, brightSum2 = 0, darkSum2 = 0;
      for (var py = 0; py < dh; py++) {
        var fy = (py + 0.5) / dh * gy - 0.5;
        var ty0 = Math.max(0, Math.min(gy - 1, Math.floor(fy)));
        var ty1 = Math.min(gy - 1, ty0 + 1);
        var wy = Math.max(0, Math.min(1, fy - Math.floor(fy)));
        for (var px = 0; px < dw; px++) {
          var fx = (px + 0.5) / dw * gx - 0.5;
          var tx0 = Math.max(0, Math.min(gx - 1, Math.floor(fx)));
          var tx1 = Math.min(gx - 1, tx0 + 1);
          var wx = Math.max(0, Math.min(1, fx - Math.floor(fx)));
          var top = tileThr[ty0 * gx + tx0] * (1 - wx) + tileThr[ty0 * gx + tx1] * wx;
          var bot = tileThr[ty1 * gx + tx0] * (1 - wx) + tileThr[ty1 * gx + tx1] * wx;
          var isBright = img[py * dw + px] > top * (1 - wy) + bot * wy;
          bin[py * dw + px] = isBright ? 1 : 0;
          if (isBright) { brightCnt2++; brightSum2 += img[py * dw + px]; }
          else darkSum2 += img[py * dw + px];
        }
      }
      if (!brightCnt2 || brightCnt2 === total) return null;
      return tryBin(bin, 22, {
        brightFrac: brightCnt2 / total,
        diff: brightSum2 / brightCnt2 - darkSum2 / (total - brightCnt2)
      });
    }

    // 多阈值尝试：单 Otsu 在“亮地板+白书页”场景会把整幅连成一片，
    // 抬高阈值后书页才单独成形；阴影压暗半边纸时则要降低阈值才连得上。
    // 逐个尝试候选，按分数选最好的四边形；全部不过校验就返回 null。
    var baseStats = thrStats(thr);
    var brightMean = baseStats ? baseStats.brightMean : 255;
    var darkMean = baseStats ? baseStats.darkMean : 0;
    var candThrs = [];
    [0.30, 0.50, 0.65, 0.80, 0.92].forEach(function (f) {
      var ct = Math.round(thr + f * (brightMean - thr));
      if (ct > thr + 8 && candThrs.indexOf(ct) < 0) candThrs.push(ct);
    });
    [0.45, 0.75].forEach(function (f) {
      var ct = Math.round(thr - f * (thr - darkMean));
      if (ct < thr - 8 && ct > 8 && candThrs.indexOf(ct) < 0) candThrs.push(ct);
    });
    // 墨迹感知防切字：书页占满画面、书脊阴影渐变时，亮连通域只圈住亮半页，
    // 阴影边界被当成纸边，裁下去会切掉整列字（真机实测）。每个候选四边形
    // 都要过这一关：边外侧紧贴的窄带里若有成片文字墨迹，说明这条边切在
    // 纸面内部，逐级向外扩展该边直至带内无墨或贴到画面边；扩得太多、
    // 扩完几乎满幅就整候选否决（返回整图，宁可多留边绝不切字）。
    // 墨迹用形态学黑帽（闭运算-原图）提取：只认细笔画，深色桌面、阴影
    // 渐变这类大面积暗区不会被误判为墨迹，真纸边外侧墨迹占比约 0，
    // 切字边实测 0.14 以上，阈值取 0.015。
    var inkMaskCache = null;
    function getInkMask() {
      if (inkMaskCache) return inkMaskCache;
      var r = Math.max(3, Math.round(Math.min(dw, dh) / 90));
      function morph(src, isMin) {
        var tmp = new Float32Array(total);
        for (var my = 0; my < dh; my++) {
          var mOff = my * dw;
          for (var mx = 0; mx < dw; mx++) {
            var best = isMin ? Infinity : -Infinity;
            var k0 = Math.max(0, mx - r), k1 = Math.min(dw - 1, mx + r);
            for (var k = k0; k <= k1; k++) {
              var v = src[mOff + k];
              if (isMin ? v < best : v > best) best = v;
            }
            tmp[mOff + mx] = best;
          }
        }
        var out = new Float32Array(total);
        for (var oy = 0; oy < dh; oy++) {
          var oOff = oy * dw;
          var j0 = Math.max(0, oy - r), j1 = Math.min(dh - 1, oy + r);
          for (var ox = 0; ox < dw; ox++) {
            var best2 = isMin ? Infinity : -Infinity;
            for (var j = j0; j <= j1; j++) {
              var v2 = tmp[j * dw + ox];
              if (isMin ? v2 < best2 : v2 > best2) best2 = v2;
            }
            out[oOff + ox] = best2;
          }
        }
        return out;
      }
      var closedImg = morph(morph(img, false), true); // 灰度闭运算
      var mask = new Uint8Array(total);
      for (var ii = 0; ii < total; ii++) {
        if (closedImg[ii] - img[ii] > 26) mask[ii] = 1;
      }
      inkMaskCache = mask;
      return mask;
    }
    // 候选防切字处理：返回修正后的候选（quad/quadFrac/borderCorners/score 已更新），
    // 切字且救不回来返回 null。
    function guardAgainstCuttingText(res) {
      var mask = getInkMask();
      var minDim = Math.min(dw, dh);
      var pts = res.quad.map(function (p) { return [p.x * (dw - 1), p.y * (dh - 1)]; });
      var band = Math.max(8, 0.05 * minDim);
      var step = Math.max(3, 0.015 * minDim);
      var margin = 0.004 * minDim; // 每边先外扩一点余量，免得贴字边裁
      var expanded = [0, 0, 0, 0];
      function edgeGeom(e) {
        var a = pts[e], b = pts[(e + 1) % 4];
        var evx = b[0] - a[0], evy = b[1] - a[1];
        var len = Math.hypot(evx, evy) || 1;
        var cenX = (pts[0][0] + pts[1][0] + pts[2][0] + pts[3][0]) / 4;
        var cenY = (pts[0][1] + pts[1][1] + pts[2][1] + pts[3][1]) / 4;
        var nx = -evy / len, ny = evx / len;
        if ((cenX - a[0]) * nx + (cenY - a[1]) * ny > 0) { nx = -nx; ny = -ny; }
        return { a: a, b: b, evx: evx, evy: evy, len: len, nx: nx, ny: ny };
      }
      // 边外窄带墨迹占比：整边平均 + 分段最大值。切字可能只发生在边的一段
      // （如左下角），整边平均会被稀释，必须分段看。
      function bandInkFrac(e) {
        var g = edgeGeom(e);
        var segHit = [0, 0, 0, 0, 0, 0], segTot = [0, 0, 0, 0, 0, 0];
        var steps = Math.max(8, Math.floor(g.len / 2));
        for (var s = 0; s <= steps; s++) {
          var t = 0.06 + 0.88 * s / steps;
          var seg = Math.min(5, Math.floor(t * 6));
          var px = g.a[0] + g.evx * t, py = g.a[1] + g.evy * t;
          for (var d = 2; d <= band; d += 2) {
            var x = Math.round(px + g.nx * d), y = Math.round(py + g.ny * d);
            if (x < 0 || y < 0 || x >= dw || y >= dh) continue;
            segTot[seg]++;
            if (mask[y * dw + x]) segHit[seg]++;
          }
        }
        var hit = 0, tot = 0, maxSeg = 0;
        for (var si = 0; si < 6; si++) {
          hit += segHit[si]; tot += segTot[si];
          if (segTot[si] > 40) maxSeg = Math.max(maxSeg, segHit[si] / segTot[si]);
        }
        return { avg: tot ? hit / tot : 0, maxSeg: maxSeg };
      }
      function shiftEdge(e, dist) {
        var g = edgeGeom(e);
        [g.a, g.b].forEach(function (p) {
          p[0] = Math.max(0, Math.min(dw - 1, p[0] + g.nx * dist));
          p[1] = Math.max(0, Math.min(dh - 1, p[1] + g.ny * dist));
        });
      }
      for (var e0 = 0; e0 < 4; e0++) shiftEdge(e0, margin);
      for (var iter = 0; iter < 80; iter++) {
        var moved = false;
        for (var e = 0; e < 4; e++) {
          var bf = bandInkFrac(e);
          if (bf.avg <= 0.008 && bf.maxSeg <= 0.025) continue;
          if (expanded[e] > 0.30 * minDim) return null; // 扩太远还切字，整候选放弃
          var before = pts.map(function (p) { return p[0] + ',' + p[1]; }).join('|');
          shiftEdge(e, step);
          expanded[e] += step;
          var after = pts.map(function (p) { return p[0] + ',' + p[1]; }).join('|');
          if (before === after) return null; // 已贴画面边还切字，放弃裁剪用整图
          moved = true;
        }
        if (!moved) break;
      }
      var area2 = 0;
      for (var ai = 0; ai < 4; ai++) {
        var an = pts[(ai + 1) % 4];
        area2 += pts[ai][0] * an[1] - an[0] * pts[ai][1];
      }
      var quadFrac = Math.abs(area2) / 2 / total;
      var quadOut = pts.map(function (p) {
        return { x: Math.max(0, Math.min(1, p[0] / (dw - 1))),
                 y: Math.max(0, Math.min(1, p[1] / (dh - 1))) };
      });
      var borderCorners = 0;
      quadOut.forEach(function (p) {
        if (p.x <= 0.002 || p.x >= 0.998 || p.y <= 0.002 || p.y >= 0.998) borderCorners++;
      });
      // 扩完几乎满幅/多角贴边：裁剪已无意义，整图更安全（不做透视扭曲）
      if (quadFrac > 0.95 || (borderCorners >= 3 && quadFrac > 0.88)) return null;
      var totalExpanded = expanded[0] + expanded[1] + expanded[2] + expanded[3];
      res.quad = quadOut;
      res.quadFrac = quadFrac;
      res.borderCorners = borderCorners;
      res.score -= totalExpanded / minDim * 0.5; // 扩得越多越可疑，让更干净的候选胜出
      return res;
    }

    var bestCand = null;
    function consider(res) {
      if (!res) return;
      res = guardAgainstCuttingText(res);
      if (res && (!bestCand || res.score > bestCand.score)) bestCand = res;
    }
    // 优秀候选：填充饱满、四边对比都强、面积像一页纸且不贴边，
    // 其余阈值不可能明显更好，提前退出省时间（典型深桌面场景只跑 2 个候选）。
    // 先跑 Otsu+自适应再判断：阴影下亮半边再像纸，也要给自适应找整张纸的机会。
    function isExcellent(c) {
      return c && c.score > 4.55 && c.quadFrac > 0.24 && c.quadFrac < 0.94 &&
        c.fillRatio > 0.85 && c.minAbsEdge > 32 && c.borderCorners === 0;
    }
    consider(tryThreshold(thr));
    consider(tryAdaptive());
    if (!isExcellent(bestCand)) {
      for (var cti = 0; cti < candThrs.length; cti++) {
        consider(tryThreshold(candThrs[cti]));
        if (isExcellent(bestCand)) break;
      }
    }
    // 分数太低的候选多半圈进了背景，宁可不裁（手动裁边兜底）
    return bestCand && bestCand.score > 0.5 ? bestCand.quad : null;
  }

  /*
   * 透视拉正：warpPerspective(data, w, h, quad)
   * data 为 RGBA 像素，quad 为归一化四角（左上/右上/右下/左下）。
   * 返回 { data, width, height } 矩形图，双线性采样，长边上限 2400。
   */
  function warpPerspective(data, w, h, quad) {
    if (!data || !w || !h || !quad || quad.length !== 4) return null;
    var src = quad.map(function (p) { return [p.x * (w - 1), p.y * (h - 1)]; });
    function dist(a, b) { return Math.hypot(a[0] - b[0], a[1] - b[1]); }
    var outW = Math.round((dist(src[0], src[1]) + dist(src[3], src[2])) / 2);
    var outH = Math.round((dist(src[0], src[3]) + dist(src[1], src[2])) / 2);
    outW = Math.max(2, outW);
    outH = Math.max(2, outH);
    var cap = 2400 / Math.max(outW, outH);
    if (cap < 1) {
      outW = Math.max(2, Math.round(outW * cap));
      outH = Math.max(2, Math.round(outH * cap));
    }
    // 单应矩阵：输出矩形四角 -> 源图四角，8 元方程组高斯消元（部分主元）
    var dst = [[0, 0], [outW - 1, 0], [outW - 1, outH - 1], [0, outH - 1]];
    var A = [], B = [];
    for (var ci = 0; ci < 4; ci++) {
      var X = dst[ci][0], Y = dst[ci][1], U = src[ci][0], V = src[ci][1];
      A.push([X, Y, 1, 0, 0, 0, -U * X, -U * Y]); B.push(U);
      A.push([0, 0, 0, X, Y, 1, -V * X, -V * Y]); B.push(V);
    }
    for (var col = 0; col < 8; col++) {
      var piv = col;
      for (var r = col + 1; r < 8; r++) {
        if (Math.abs(A[r][col]) > Math.abs(A[piv][col])) piv = r;
      }
      if (Math.abs(A[piv][col]) < 1e-12) return null;
      if (piv !== col) {
        var tmpA = A[col]; A[col] = A[piv]; A[piv] = tmpA;
        var tmpB = B[col]; B[col] = B[piv]; B[piv] = tmpB;
      }
      for (var r2 = col + 1; r2 < 8; r2++) {
        var f = A[r2][col] / A[col][col];
        if (!f) continue;
        for (var c2 = col; c2 < 8; c2++) A[r2][c2] -= f * A[col][c2];
        B[r2] -= f * B[col];
      }
    }
    var m = new Array(8);
    for (var r3 = 7; r3 >= 0; r3--) {
      var s = B[r3];
      for (var c3 = r3 + 1; c3 < 8; c3++) s -= A[r3][c3] * m[c3];
      m[r3] = s / A[r3][r3];
    }
    var out = new Uint8ClampedArray(outW * outH * 4);
    for (var oy = 0; oy < outH; oy++) {
      for (var ox = 0; ox < outW; ox++) {
        var den = m[6] * ox + m[7] * oy + 1;
        var sx2 = (m[0] * ox + m[1] * oy + m[2]) / den;
        var sy2 = (m[3] * ox + m[4] * oy + m[5]) / den;
        sx2 = Math.max(0, Math.min(w - 1, sx2));
        sy2 = Math.max(0, Math.min(h - 1, sy2));
        var x0 = Math.floor(sx2), y0 = Math.floor(sy2);
        var x1 = Math.min(w - 1, x0 + 1), y1 = Math.min(h - 1, y0 + 1);
        var tx = sx2 - x0, ty = sy2 - y0;
        var oIdx = (oy * outW + ox) * 4;
        var i00 = (y0 * w + x0) * 4, i10 = (y0 * w + x1) * 4;
        var i01 = (y1 * w + x0) * 4, i11 = (y1 * w + x1) * 4;
        for (var ch = 0; ch < 4; ch++) {
          out[oIdx + ch] =
            data[i00 + ch] * (1 - tx) * (1 - ty) + data[i10 + ch] * tx * (1 - ty) +
            data[i01 + ch] * (1 - tx) * ty + data[i11 + ch] * tx * ty;
        }
      }
    }
    return { data: out, width: outW, height: outH };
  }

  /*
   * 书页拉直：dewarpPage(data, w, h)
   * 书放不平时文字行会弯曲/倾斜。把页面切成约 10x12 的瓦片，每瓦片算墨迹行投影，
   * 同一行相邻瓦片投影互相关求垂直位移增量，沿列累积成校正场 dy（中值平滑去噪），
   * 双线性放大到全图后重映射 out(x,y) = src(x, y-dy(x,y))，把弯行拉成水平行。
   * dy 为校正量：文字在某处下移 delta 时 dy 累积 -delta，故采样 y-dy 才能拉直
   * （符号已用合成弯行图与实拍书页验证，反号会更弯）。
   * 估计在降采样小图上迭代至多三遍（后遍估残差，场相加后只重映射一次全图，避免二次模糊）；
 * 位移搜索范围按估计行距自适应（不超半行距防串行），增量做离群剔除与置信加权填补。
   * 稳健性：无文字/墨迹太少或太多/行周期不明显/相关置信低/校正幅度过小（平坦文档）
   * 时原样返回 data（同一引用），不扭曲图片类内容；dy 封顶短边 5%，边缘钳制采样不留黑边。
   * 有校正时返回新的 Uint8ClampedArray，尺寸不变。
   */
  function dewarpPage(data, w, h) {
    if (!data || !w || !h || w < 160 || h < 160 || data.length < w * h * 4) return data;

    // ---- 降采样灰度（估计用，长边约 900 足够，2400 原图不全图估场）----
    var ew = Math.min(w, 900);
    var eh = Math.max(2, Math.round(h * ew / w));
    if (eh > 1400) { ew = Math.max(2, Math.round(w * 1400 / h)); eh = 1400; }
    var gray = new Float32Array(ew * eh);
    for (var ey = 0; ey < eh; ey++) {
      var sy0 = Math.floor(ey * h / eh), sy1 = Math.max(sy0 + 1, Math.floor((ey + 1) * h / eh));
      for (var ex = 0; ex < ew; ex++) {
        var sx0 = Math.floor(ex * w / ew), sx1 = Math.max(sx0 + 1, Math.floor((ex + 1) * w / ew));
        var sum = 0, cnt = 0;
        for (var yy = sy0; yy < sy1; yy += 2) {
          var rowOff = yy * w;
          for (var xx = sx0; xx < sx1; xx += 2) {
            var p = (rowOff + xx) * 4;
            sum += 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
            cnt++;
          }
        }
        gray[ey * ew + ex] = sum / cnt;
      }
    }

    // ---- Otsu 阈值分墨迹；墨迹占比异常（空白/照片/大面积色块）直接放弃 ----
    var hist = new Float64Array(256);
    for (var hi = 0; hi < gray.length; hi++) hist[Math.max(0, Math.min(255, Math.round(gray[hi])))]++;
    var total = gray.length, sumAll = 0;
    for (var hb = 0; hb < 256; hb++) sumAll += hb * hist[hb];
    var sumB = 0, wB = 0, bestVar = -1, thr = 160;
    for (var ht = 0; ht < 256; ht++) {
      wB += hist[ht];
      if (!wB) continue;
      var wF = total - wB;
      if (!wF) break;
      sumB += ht * hist[ht];
      var mB = sumB / wB, mF = (sumAll - sumB) / wF;
      var between = wB * wF * (mB - mF) * (mB - mF);
      if (between > bestVar) { bestVar = between; thr = ht; }
    }
    var inkCount = 0;
    for (var ii = 0; ii < gray.length; ii++) if (gray[ii] <= thr) inkCount++;
    var inkFrac = inkCount / total;
    if (inkFrac < 0.004 || inkFrac > 0.40) return data;

    // ---- 文字行周期性检查：整图行投影自相关有明显峰才像文字页，照片类内容放弃 ----
    var rowProf = new Float64Array(eh);
    for (var ry = 0; ry < eh; ry++) {
      var rSum = 0, rOff = ry * ew;
      for (var rx = 0; rx < ew; rx++) if (gray[rOff + rx] <= thr) rSum++;
      rowProf[ry] = rSum;
    }
    var rpMean = 0;
    for (var rm = 0; rm < eh; rm++) rpMean += rowProf[rm];
    rpMean /= eh;
    var rpVar = 0;
    for (var rv = 0; rv < eh; rv++) { rowProf[rv] -= rpMean; rpVar += rowProf[rv] * rowProf[rv]; }
    if (rpVar <= 0) return data;
    var bestAuto = 0;
    var lagMax = Math.min(90, Math.floor(eh / 6));
    var autoByLag = new Float64Array(lagMax + 1);
    for (var lag = 8; lag <= lagMax; lag++) {
      var ac = 0;
      for (var ay = 0; ay + lag < eh; ay++) ac += rowProf[ay] * rowProf[ay + lag];
      ac /= rpVar;
      autoByLag[lag] = ac;
      if (ac > bestAuto) bestAuto = ac;
    }
    if (bestAuto < 0.12) return data; // 没有一行行文字的节奏，不拉直
    // 行距 = 达到峰值 80% 的最小 lag（取基频而非倍频），供位移搜索范围自适应
    var linePeriod = 0;
    for (var lag2 = 8; lag2 <= lagMax; lag2++) {
      if (autoByLag[lag2] >= bestAuto * 0.8) { linePeriod = lag2; break; }
    }

    // 瓦片更密一点：单步位移增量更小，大弯曲时不超搜索范围，场也更贴合
    var cols = Math.max(8, Math.min(14, Math.round(ew / 70)));
    var rows = Math.max(6, Math.min(14, Math.round(eh / 110)));

    // 在小图灰度上估一遍校正场（瓦片网格 rows x cols，单位：小图像素）
    function estimateField(g) {
      var tileW = ew / cols, tileH = eh / rows;
      var maxShift = Math.round(tileH * 0.26);
      if (linePeriod > 0) maxShift = Math.min(maxShift, Math.round(linePeriod * 0.48));
      maxShift = Math.max(5, Math.min(40, maxShift));
      var minInk = tileW * tileH * 0.003; // 低墨量瓦片不参与互相关
      var profs = [], inkTile = [];
      for (var r = 0; r < rows; r++) {
        var y0 = Math.floor(r * tileH), y1 = Math.floor((r + 1) * tileH);
        for (var c = 0; c < cols; c++) {
          var x0 = Math.floor(c * tileW), x1 = Math.floor((c + 1) * tileW);
          var prof = new Float64Array(y1 - y0);
          var ink = 0;
          for (var ty = y0; ty < y1; ty++) {
            var tOff = ty * ew, lineInk = 0;
            for (var tx = x0; tx < x1; tx++) if (g[tOff + tx] <= thr) lineInk++;
            prof[ty - y0] = lineInk;
            ink += lineInk;
          }
          // 投影平滑 [1,2,3,2,1]/9，互相关峰更稳
          var sm = new Float64Array(prof.length);
          for (var sy = 0; sy < prof.length; sy++) {
            var acc = 0, wsum = 0;
            var kern = [1, 2, 3, 2, 1];
            for (var k = -2; k <= 2; k++) {
              var idx = Math.max(0, Math.min(prof.length - 1, sy + k));
              acc += prof[idx] * kern[k + 2];
              wsum += kern[k + 2];
            }
            sm[sy] = acc / wsum;
          }
          // 去均值，避免直流分量让零位移永远最高
          var mean = 0;
          for (var mi = 0; mi < sm.length; mi++) mean += sm[mi];
          mean /= sm.length;
          for (var mj = 0; mj < sm.length; mj++) sm[mj] -= mean;
          profs.push(sm);
          inkTile.push(ink);
        }
      }
      // 相邻瓦片互相关求位移增量：右瓦片文字下移 delta 时，
      // score(s)=Σ a[y]*b[y+s] 在 s=delta 处最大；校正量增量取 -delta。
      var inc = new Float64Array(rows * cols);   // inc[r*cols+c]：c-1 -> c 的校正增量
      var valid = new Uint8Array(rows * cols);
      var confGrid = new Float64Array(rows * cols);
      var confs = [];
      var validCount = 0;
      for (var r2 = 0; r2 < rows; r2++) {
        for (var c2 = 1; c2 < cols; c2++) {
          var ia = r2 * cols + c2 - 1, ib = r2 * cols + c2;
          if (inkTile[ia] < minInk || inkTile[ib] < minInk) continue;
          var a = profs[ia], b = profs[ib];
          var len = Math.min(a.length, b.length);
          var scores = new Float64Array(2 * maxShift + 1);
          var bestScore = -Infinity, bestShift = 0;
          for (var s = -maxShift; s <= maxShift; s++) {
            var start = Math.max(0, -s), end = Math.min(len, len - s);
            var dot = 0, na = 0, nb = 0;
            for (var t = start; t < end; t++) {
              dot += a[t] * b[t + s];
              na += a[t] * a[t];
              nb += b[t + s] * b[t + s];
            }
            var score = dot / (Math.sqrt(na * nb) + 1e-9);
            scores[s + maxShift] = score;
            if (score > bestScore) { bestScore = score; bestShift = s; }
          }
          if (bestScore < 0.30) continue; // 置信太低，这条增量不可信
          // 抛物线插值求亚像素位移
          var sub = 0;
          if (bestShift > -maxShift && bestShift < maxShift) {
            var ym = scores[bestShift - 1 + maxShift];
            var y0s = scores[bestShift + maxShift];
            var yp = scores[bestShift + 1 + maxShift];
            var den = ym - 2 * y0s + yp;
            if (den !== 0) sub = Math.max(-1, Math.min(1, 0.5 * (ym - yp) / den));
          }
          inc[ib] = -(bestShift + sub);
          valid[ib] = 1;
          confGrid[ib] = bestScore;
          confs.push(bestScore);
          validCount++;
        }
      }
      // 增量离群剔除：与 3x3 邻域中值差太多的增量多半是图块/空白栏造成的
      // 误相关（真增量沿行列平滑变化，中值对线性趋势不敏感），剔除后填补。
      var outlierThr = Math.max(4, linePeriod * 0.18);
      var toDrop = [];
      for (var r5 = 0; r5 < rows; r5++) {
        for (var c5 = 1; c5 < cols; c5++) {
          var idx5 = r5 * cols + c5;
          if (!valid[idx5]) continue;
          var neigh = [];
          for (var dr5 = -1; dr5 <= 1; dr5++) {
            for (var dc5 = -1; dc5 <= 1; dc5++) {
              var rr5 = r5 + dr5, cc5 = c5 + dc5;
              if (rr5 < 0 || rr5 >= rows || cc5 < 1 || cc5 >= cols) continue;
              if (valid[rr5 * cols + cc5]) neigh.push(inc[rr5 * cols + cc5]);
            }
          }
          if (neigh.length < 5) continue;
          neigh.sort(function (p, q) { return p - q; });
          var med5 = neigh[Math.floor(neigh.length / 2)];
          if (Math.abs(inc[idx5] - med5) > outlierThr) toDrop.push(idx5);
        }
      }
      for (var di5 = 0; di5 < toDrop.length; di5++) {
        valid[toDrop[di5]] = 0;
        validCount--;
      }
      // 无效增量用同列界上下最近的有效增量按距离×置信加权填补
      // （空白栏/页眉页脚/图块不打断校正场）
      for (var c3 = 1; c3 < cols; c3++) {
        for (var r3 = 0; r3 < rows; r3++) {
          if (valid[r3 * cols + c3]) continue;
          var wSum = 0, vSum = 0;
          for (var dUp = 1; r3 - dUp >= 0; dUp++) {
            if (valid[(r3 - dUp) * cols + c3]) {
              var wUp = confGrid[(r3 - dUp) * cols + c3] / dUp;
              wSum += wUp; vSum += wUp * inc[(r3 - dUp) * cols + c3];
              break;
            }
          }
          for (var dDn = 1; r3 + dDn < rows; dDn++) {
            if (valid[(r3 + dDn) * cols + c3]) {
              var wDn = confGrid[(r3 + dDn) * cols + c3] / dDn;
              wSum += wDn; vSum += wDn * inc[(r3 + dDn) * cols + c3];
              break;
            }
          }
          if (wSum > 0) inc[r3 * cols + c3] = vSum / wSum;
        }
      }
      // 沿列累积成校正场
      var field = new Float64Array(rows * cols);
      for (var r4 = 0; r4 < rows; r4++) {
        var acc2 = 0;
        for (var c4 = 1; c4 < cols; c4++) {
          acc2 += inc[r4 * cols + c4];
          field[r4 * cols + c4] = acc2;
        }
      }
      confs.sort(function (p, q) { return p - q; });
      return {
        field: field,
        validFrac: validCount / (rows * (cols - 1)),
        medConf: confs.length ? confs[Math.floor(confs.length / 2)] : 0
      };
    }

    // 校正场平滑：3x3 中值两遍去毛刺。不做盒模糊——它会把弯曲幅度整体压小，
    // 拉直效果明显打折；场的连续性靠重映射时的双线性插值保证。
    function smoothField(f) {
      var cur = f;
      for (var pass = 0; pass < 2; pass++) {
        var next = new Float64Array(cur.length);
        for (var r = 0; r < rows; r++) {
          for (var c = 0; c < cols; c++) {
            var vals = [];
            for (var dr = -1; dr <= 1; dr++) {
              for (var dc = -1; dc <= 1; dc++) {
                var rr = Math.max(0, Math.min(rows - 1, r + dr));
                var cc = Math.max(0, Math.min(cols - 1, c + dc));
                vals.push(cur[rr * cols + cc]);
              }
            }
            vals.sort(function (p, q) { return p - q; });
            next[r * cols + c] = vals[4];
          }
        }
        cur = next;
      }
      return cur;
    }

    // 按校正场重映射小图灰度（第二遍估残差用），采样 y-dy、边缘钳制
    function remapGray(g, field) {
      var out = new Float32Array(ew * eh);
      for (var y = 0; y < eh; y++) {
        var fy = (y + 0.5) / eh * rows - 0.5;
        var r0 = Math.max(0, Math.min(rows - 1, Math.floor(fy)));
        var r1 = Math.min(rows - 1, r0 + 1);
        var ty = Math.max(0, Math.min(1, fy - Math.floor(fy)));
        for (var x = 0; x < ew; x++) {
          var fx = (x + 0.5) / ew * cols - 0.5;
          var c0 = Math.max(0, Math.min(cols - 1, Math.floor(fx)));
          var c1 = Math.min(cols - 1, c0 + 1);
          var tx = Math.max(0, Math.min(1, fx - Math.floor(fx)));
          var top = field[r0 * cols + c0] * (1 - tx) + field[r0 * cols + c1] * tx;
          var bot = field[r1 * cols + c0] * (1 - tx) + field[r1 * cols + c1] * tx;
          var dy = top * (1 - ty) + bot * ty;
          var sy = Math.max(0, Math.min(eh - 1, y - dy));
          var yi = Math.floor(sy), yi1 = Math.min(eh - 1, yi + 1), fy2 = sy - yi;
          out[y * ew + x] = g[yi * ew + x] * (1 - fy2) + g[yi1 * ew + x] * fy2;
        }
      }
      return out;
    }

    var est1 = estimateField(gray);
    if (est1.validFrac < 0.30 || est1.medConf < 0.30) return data;
    var field = smoothField(est1.field);
    function fieldRange(f) {
      var mn = Infinity, mx = -Infinity;
      for (var i = 0; i < f.length; i++) {
        if (f[i] < mn) mn = f[i];
        if (f[i] > mx) mx = f[i];
      }
      return mx - mn;
    }
    if (fieldRange(field) < 1.2) return data; // 本来就平，不必再估残差
    // 后续遍：校正小图后估残差，场相加（只重映射一次全图，避免二次模糊）。
    // 最多三遍，残差幅度收敛到 <0.7px 就停；大弯曲靠多遍逐步逼近。
    for (var iter = 0; iter < 2; iter++) {
      var estN = estimateField(remapGray(gray, field));
      if (estN.validFrac < 0.30 || estN.medConf < 0.30) break;
      var fieldN = smoothField(estN.field);
      if (fieldRange(fieldN) < 0.7) break;
      for (var fi = 0; fi < field.length; fi++) field[fi] += fieldN[fi];
      field = smoothField(field);
    }
    // 去整体偏移（整页不上下漂移）并封顶：校正幅度上限短边 4%
    var sorted = Array.prototype.slice.call(field).sort(function (p, q) { return p - q; });
    var median = sorted[Math.floor(sorted.length / 2)];
    var cap = 0.05 * Math.min(ew, eh);
    var fMin = Infinity, fMax = -Infinity;
    for (var fj = 0; fj < field.length; fj++) {
      field[fj] = Math.max(-cap, Math.min(cap, field[fj] - median));
      if (field[fj] < fMin) fMin = field[fj];
      if (field[fj] > fMax) fMax = field[fj];
    }
    if (fMax - fMin < 2) return data; // 本来就平（或弯曲可忽略），不扭曲

    // ---- 全图重映射：dy 双线性放大（换算到原图纵向像素），垂直双线性采样 ----
    var dyScale = h / eh;
    var out = new Uint8ClampedArray(data.length);
    var xC0 = new Int32Array(w), xC1 = new Int32Array(w), xTx = new Float32Array(w);
    for (var px = 0; px < w; px++) {
      var fx2 = (px + 0.5) / w * cols - 0.5;
      xC0[px] = Math.max(0, Math.min(cols - 1, Math.floor(fx2)));
      xC1[px] = Math.min(cols - 1, xC0[px] + 1);
      xTx[px] = Math.max(0, Math.min(1, fx2 - Math.floor(fx2)));
    }
    var colVals = new Float64Array(cols);
    for (var py = 0; py < h; py++) {
      var fy3 = (py + 0.5) / h * rows - 0.5;
      var rr0 = Math.max(0, Math.min(rows - 1, Math.floor(fy3)));
      var rr1 = Math.min(rows - 1, rr0 + 1);
      var ty3 = Math.max(0, Math.min(1, fy3 - Math.floor(fy3)));
      for (var cc3 = 0; cc3 < cols; cc3++) {
        colVals[cc3] = (field[rr0 * cols + cc3] * (1 - ty3) +
                        field[rr1 * cols + cc3] * ty3) * dyScale;
      }
      var oRow = py * w;
      for (var qx = 0; qx < w; qx++) {
        var dyv = colVals[xC0[qx]] * (1 - xTx[qx]) + colVals[xC1[qx]] * xTx[qx];
        var sy3 = Math.max(0, Math.min(h - 1, py - dyv));
        var yi3 = Math.floor(sy3), yi4 = Math.min(h - 1, yi3 + 1), fy4 = sy3 - yi3;
        var oIdx = (oRow + qx) * 4;
        var iA = (yi3 * w + qx) * 4, iB = (yi4 * w + qx) * 4;
        for (var ch = 0; ch < 4; ch++) {
          out[oIdx + ch] = data[iA + ch] * (1 - fy4) + data[iB + ch] * fy4;
        }
      }
    }
    return out;
  }

  /* ---------- 页面手势数学（平移 / 捏合缩放） ----------
     抽成纯函数便于 Node 测试；app.js 负责把结果落到 scroll / zoom 上。 */
  var MIN_ZOOM = 0.5, MAX_ZOOM = 4;
  function clampZoom(zoom) {
    if (!isFinite(zoom)) return 1;
    return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));
  }
  // 捏合：新 zoom = 起始 zoom ×（当前双指距离 / 起始双指距离），并夹在范围内
  function pinchZoom(startZoom, startDistance, currentDistance) {
    if (!(startDistance > 0) || !(currentDistance > 0)) return clampZoom(startZoom);
    return clampZoom(startZoom * currentDistance / startDistance);
  }
  // 单指平移：手指往哪拖，内容跟到哪（scroll 反向增减）
  function panScroll(startScroll, startClient, currentClient) {
    return startScroll - (currentClient - startClient);
  }
  // 锚点缩放后的 scroll：让页面内 fraction 处（0~1）在缩放后仍落在
  // 视口 viewportPoint（相对滚动容器左上）下面，即中点下内容不动。
  function anchoredScroll(pageOffset, pageSize, fraction, viewportPoint) {
    return pageOffset + fraction * pageSize - viewportPoint;
  }

  // ---- 颜色转换（自制选色盘用）----
  // r/g/b 为 0-255，h 为 0-360，s/v 为 0-1
  function rgbToHex(r, g, b) {
    function part(v) {
      v = Math.round(Math.max(0, Math.min(255, v)));
      return (v < 16 ? '0' : '') + v.toString(16);
    }
    return '#' + part(r) + part(g) + part(b);
  }
  function hsvToRgb(h, s, v) {
    h = ((h % 360) + 360) % 360;
    var c = v * s, x = c * (1 - Math.abs((h / 60) % 2 - 1)), m = v - c;
    var r, g, b;
    if (h < 60) { r = c; g = x; b = 0; }
    else if (h < 120) { r = x; g = c; b = 0; }
    else if (h < 180) { r = 0; g = c; b = x; }
    else if (h < 240) { r = 0; g = x; b = c; }
    else if (h < 300) { r = x; g = 0; b = c; }
    else { r = c; g = 0; b = x; }
    return { r: Math.round((r + m) * 255), g: Math.round((g + m) * 255), b: Math.round((b + m) * 255) };
  }
  function hsvToHex(h, s, v) {
    var rgb = hsvToRgb(h, s, v);
    return rgbToHex(rgb.r, rgb.g, rgb.b);
  }
  function rgbToHsv(r, g, b) {
    r /= 255; g /= 255; b /= 255;
    var max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
    var h = 0;
    if (d > 0) {
      if (max === r) h = 60 * (((g - b) / d) % 6);
      else if (max === g) h = 60 * ((b - r) / d + 2);
      else h = 60 * ((r - g) / d + 4);
    }
    if (h < 0) h += 360;
    return { h: h, s: max === 0 ? 0 : d / max, v: max };
  }
  function hexToHsv(hex) {
    var rgb = hexToRgb(hex);
    return rgbToHsv(rgb.r * 255, rgb.g * 255, rgb.b * 255);
  }
  // 规范化十六进制颜色（小写 #rrggbb），不合法返回 null
  function normalizeHex(hex) {
    var m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
    return m ? '#' + m[1].toLowerCase() : null;
  }

  var api = { buildPdf: buildPdf, displayToPdf: displayToPdf, hexToRgb: hexToRgb, dataUrlToBytes: dataUrlToBytes, eraseStrokePoints: eraseStrokePoints, enhanceScanPixels: enhanceScanPixels, detectDocumentQuad: detectDocumentQuad, warpPerspective: warpPerspective, dewarpPage: dewarpPage, clampZoom: clampZoom, pinchZoom: pinchZoom, panScroll: panScroll, anchoredScroll: anchoredScroll, rgbToHex: rgbToHex, hsvToRgb: hsvToRgb, hsvToHex: hsvToHex, rgbToHsv: rgbToHsv, hexToHsv: hexToHsv, normalizeHex: normalizeHex };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.PdfCore = api;
})(typeof window !== 'undefined' ? window : globalThis);
