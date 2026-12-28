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
   * 思路：降采样+模糊 → Otsu 阈值（纸通常比桌面亮）→ 形态学闭运算填字迹孔洞
   * → 最大连通域 → 凸包 → 近似四边形 → 多重合理性校验（面积/边长/角度/
   * 填充率/内外亮度差/边缘对比），任一不过就放弃。
   */
  function detectDocumentQuad(gray, w, h) {
    if (!gray || !w || !h || gray.length < w * h || w < 40 || h < 40) return null;

    // 降采样到长边约 480，检测够快也够稳
    var scale = Math.min(1, 480 / Math.max(w, h));
    var dw = Math.max(2, Math.round(w * scale));
    var dh = Math.max(2, Math.round(h * scale));
    var img = new Float32Array(dw * dh);
    for (var y = 0; y < dh; y++) {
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
    // 两遍 3x3 模糊，压掉噪点和字迹边缘
    for (var pass = 0; pass < 2; pass++) {
      var blurred = new Float32Array(img.length);
      for (var by = 0; by < dh; by++) {
        for (var bx = 0; bx < dw; bx++) {
          var bs = 0, bc = 0;
          for (var dy = -1; dy <= 1; dy++) {
            var ny = by + dy; if (ny < 0 || ny >= dh) continue;
            for (var dx = -1; dx <= 1; dx++) {
              var nx = bx + dx; if (nx < 0 || nx >= dw) continue;
              bs += img[ny * dw + nx]; bc++;
            }
          }
          blurred[by * dw + bx] = bs / bc;
        }
      }
      img = blurred;
    }

    // Otsu 阈值
    var hist = new Float64Array(256);
    for (var i = 0; i < img.length; i++) {
      var g = img[i] < 0 ? 0 : img[i] > 255 ? 255 : Math.round(img[i]);
      hist[g]++;
    }
    var total = img.length, sumAll = 0;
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
    var brightSum0 = 0, brightCnt0 = 0;
    for (var b0 = 0; b0 < total; b0++) {
      if (img[b0] > thr) { brightSum0 += img[b0]; brightCnt0++; }
    }
    // 多阈值尝试：单 Otsu 在“亮地板+白书页”场景会把整幅连成一片，
    // 抬高阈值后书页才单独成形。逐个尝试候选阈值，按分数选最好的四边形；
    // 全部不过校验就返回 null（宁可不裁，手动裁边兜底）。
    function tryThreshold(thr) {
    // 两类亮度差太小 = 画面里没有明显的“亮纸面”，放弃（如纯桌面、整幅均匀）
    var darkSum = 0, darkCnt = 0, brightSum = 0, brightCnt = 0;
    var bin = new Uint8Array(total);
    for (var bi = 0; bi < total; bi++) {
      if (img[bi] > thr) { bin[bi] = 1; brightSum += img[bi]; brightCnt++; }
      else { darkSum += img[bi]; darkCnt++; }
    }
    if (!darkCnt || !brightCnt) return null;
    if (brightSum / brightCnt - darkSum / darkCnt < 30) return null;
    var brightFrac = brightCnt / total;
    if (brightFrac < 0.25 || brightFrac > 0.985) return null;

    // 闭运算（先膨胀后腐蚀，积分图加速）：填掉纸上黑字的孔洞、连上断裂边缘
    function integral(src) {
      var ii = new Float64Array((dw + 1) * (dh + 1));
      for (var iy = 0; iy < dh; iy++) {
        var rowSum = 0;
        for (var ix = 0; ix < dw; ix++) {
          rowSum += src[iy * dw + ix];
          ii[(iy + 1) * (dw + 1) + ix + 1] = ii[iy * (dw + 1) + ix + 1] + rowSum;
        }
      }
      return ii;
    }
    function windowSum(ii, x0, y0, x1, y1) { // [x0,x1) x [y0,y1)
      var stride = dw + 1;
      return ii[y1 * stride + x1] - ii[y0 * stride + x1] - ii[y1 * stride + x0] + ii[y0 * stride + x0];
    }
    var radius = Math.max(2, Math.round(Math.min(dw, dh) / 120));
    var iiBin = integral(bin);
    var dilated = new Uint8Array(total);
    for (var dyy = 0; dyy < dh; dyy++) {
      for (var dxx = 0; dxx < dw; dxx++) {
        var wx0 = Math.max(0, dxx - radius), wx1 = Math.min(dw, dxx + radius + 1);
        var wy0 = Math.max(0, dyy - radius), wy1 = Math.min(dh, dyy + radius + 1);
        dilated[dyy * dw + dxx] = windowSum(iiBin, wx0, wy0, wx1, wy1) > 0 ? 1 : 0;
      }
    }
    var iiDil = integral(dilated);
    var closed = new Uint8Array(total);
    for (var eyy = 0; eyy < dh; eyy++) {
      for (var exx = 0; exx < dw; exx++) {
        var ex0 = Math.max(0, exx - radius), ex1 = Math.min(dw, exx + radius + 1);
        var ey0 = Math.max(0, eyy - radius), ey1 = Math.min(dh, eyy + radius + 1);
        closed[eyy * dw + exx] =
          windowSum(iiDil, ex0, ey0, ex1, ey1) >= (ex1 - ex0) * (ey1 - ey0) ? 1 : 0;
      }
    }

    // 最大连通域（4 邻域，迭代栈避免递归爆栈）
    var label = new Int32Array(total);
    for (var li = 0; li < total; li++) label[li] = -1;
    var bestLabel = -1, bestArea = 0, curLabel = 0;
    var stack = [];
    for (var sy = 0; sy < dh; sy++) {
      for (var sx = 0; sx < dw; sx++) {
        var sIdx = sy * dw + sx;
        if (!closed[sIdx] || label[sIdx] >= 0) continue;
        var area = 0;
        stack.length = 0;
        stack.push(sIdx);
        label[sIdx] = curLabel;
        while (stack.length) {
          var cur = stack.pop();
          area++;
          var cx = cur % dw, cy = (cur - cx) / dw;
          if (cx > 0 && closed[cur - 1] && label[cur - 1] < 0) { label[cur - 1] = curLabel; stack.push(cur - 1); }
          if (cx < dw - 1 && closed[cur + 1] && label[cur + 1] < 0) { label[cur + 1] = curLabel; stack.push(cur + 1); }
          if (cy > 0 && closed[cur - dw] && label[cur - dw] < 0) { label[cur - dw] = curLabel; stack.push(cur - dw); }
          if (cy < dh - 1 && closed[cur + dw] && label[cur + dw] < 0) { label[cur + dw] = curLabel; stack.push(cur + dw); }
        }
        if (area > bestArea) { bestArea = area; bestLabel = curLabel; }
        curLabel++;
      }
    }
    if (bestLabel < 0) return null;
    var compFrac = bestArea / total;
    if (compFrac < 0.25 || compFrac > 0.985) return null;

    // 连通域边界点 → 凸包（单调链）
    var pts = [];
    for (var py = 0; py < dh; py++) {
      for (var px = 0; px < dw; px++) {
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
    function approxQuad(eps) {
      // 以凸包上相距最远的两点为界拆成两条链分别简化
      var fi = 0, fj = 0, fd = -1;
      for (var a = 0; a < hull.length; a++) {
        for (var b = a + 1; b < hull.length; b++) {
          var dd = (hull[a][0] - hull[b][0]) * (hull[a][0] - hull[b][0]) +
                   (hull[a][1] - hull[b][1]) * (hull[a][1] - hull[b][1]);
          if (dd > fd) { fd = dd; fi = a; fj = b; }
        }
      }
      var chain1 = hull.slice(fi, fj + 1);
      var chain2 = hull.slice(fj).concat(hull.slice(0, fi + 1));
      var r1 = dpChain(chain1, eps), r2 = dpChain(chain2, eps);
      return r1.slice(0, -1).concat(r2.slice(0, -1));
    }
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
        var cand = approxQuad(perimeter * ef);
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

    // ---- 合理性校验 ----
    var quadArea2 = 0;
    for (var ai2 = 0; ai2 < 4; ai2++) {
      var an = quadPts[(ai2 + 1) % 4];
      quadArea2 += quadPts[ai2][0] * an[1] - an[0] * quadPts[ai2][1];
    }
    var quadArea = Math.abs(quadArea2) / 2;
    var quadFrac = quadArea / total;
    if (quadFrac < 0.30 || quadFrac > 0.97) return null; // 太小或几乎满幅，不裁
    var edges = [];
    for (var ei = 0; ei < 4; ei++) {
      var en = quadPts[(ei + 1) % 4];
      edges.push(Math.hypot(en[0] - quadPts[ei][0], en[1] - quadPts[ei][1]));
    }
    var minEdge = Math.min(edges[0], edges[1], edges[2], edges[3]);
    if (minEdge < 0.15 * Math.min(dw, dh)) return null; // 边太短，退化
    if (Math.max(edges[0], edges[2]) / Math.min(edges[0], edges[2]) > 3.5) return null;
    if (Math.max(edges[1], edges[3]) / Math.min(edges[1], edges[3]) > 3.5) return null;
    // 凸性与内角
    var sign = 0;
    for (var ci = 0; ci < 4; ci++) {
      var prev = quadPts[(ci + 3) % 4], cur2 = quadPts[ci], next = quadPts[(ci + 1) % 4];
      var cr = (cur2[0] - prev[0]) * (next[1] - cur2[1]) - (cur2[1] - prev[1]) * (next[0] - cur2[0]);
      if (cr === 0) return null;
      if (sign === 0) sign = cr > 0 ? 1 : -1;
      else if ((cr > 0 ? 1 : -1) !== sign) return null;
      var v1x = prev[0] - cur2[0], v1y = prev[1] - cur2[1];
      var v2x = next[0] - cur2[0], v2y = next[1] - cur2[1];
      var cosA = (v1x * v2x + v1y * v2y) /
        ((Math.hypot(v1x, v1y) || 1) * (Math.hypot(v2x, v2y) || 1));
      var ang = Math.acos(Math.max(-1, Math.min(1, cosA))) * 180 / Math.PI;
      if (ang < 30 || ang > 150) return null;
    }
    // 连通域应基本填满四边形（否则形状不是一张纸）
    var fillRatio = bestArea / quadArea;
    if (fillRatio < 0.70 || fillRatio > 1.08) return null;

    // 四边形内外亮度差 + 边缘两侧对比（防渐变桌面之类误检）
    function pointInQuad(x, y) {
      var s = 0;
      for (var i2 = 0; i2 < 4; i2++) {
        var a2 = quadPts[i2], b2 = quadPts[(i2 + 1) % 4];
        var c2 = (b2[0] - a2[0]) * (y - a2[1]) - (b2[1] - a2[1]) * (x - a2[0]);
        if (c2 !== 0) {
          var sg = c2 > 0 ? 1 : -1;
          if (s === 0) s = sg;
          else if (sg !== s) return false;
        }
      }
      return true;
    }
    var inSum = 0, inCnt = 0, outSum = 0, outCnt = 0;
    for (var my = 0; my < dh; my += 2) {
      for (var mx = 0; mx < dw; mx += 2) {
        if (pointInQuad(mx, my)) { inSum += img[my * dw + mx]; inCnt++; }
        else { outSum += img[my * dw + mx]; outCnt++; }
      }
    }
    if (!inCnt || !outCnt) return null;
    if (inSum / inCnt - outSum / outCnt < 12) return null;
    function sampleGray(x, y) {
      if (x < 0 || y < 0 || x > dw - 1 || y > dh - 1) return null;
      var x0 = Math.floor(x), y0 = Math.floor(y);
      var x1 = Math.min(dw - 1, x0 + 1), y1 = Math.min(dh - 1, y0 + 1);
      var tx = x - x0, ty = y - y0;
      return img[y0 * dw + x0] * (1 - tx) * (1 - ty) + img[y0 * dw + x1] * tx * (1 - ty) +
             img[y1 * dw + x0] * (1 - tx) * ty + img[y1 * dw + x1] * tx * ty;
    }
    var edgeDiffSum = 0, edgeSamples = 0;
    for (var edi = 0; edi < 4; edi++) {
      var ea = quadPts[edi], eb = quadPts[(edi + 1) % 4];
      var evx = eb[0] - ea[0], evy = eb[1] - ea[1];
      var eLen = Math.hypot(evx, evy) || 1;
      var enx = -evy / eLen, eny = evx / eLen;
      // 法线指向四边形内部
      if ((cenX - ea[0]) * enx + (cenY - ea[1]) * eny < 0) { enx = -enx; eny = -eny; }
      var steps = Math.max(8, Math.floor(eLen / 6));
      for (var st = 0; st <= steps; st++) {
        var tt = 0.08 + 0.84 * st / steps;
        var px2 = ea[0] + evx * tt, py2 = ea[1] + evy * tt;
        var inside = sampleGray(px2 + enx * 3, py2 + eny * 3);
        var outside = sampleGray(px2 - enx * 3, py2 - eny * 3);
        if (inside === null || outside === null) continue;
        edgeDiffSum += inside - outside;
        edgeSamples++;
      }
    }
    var edgeDiff = edgeSamples >= 12 ? edgeDiffSum / edgeSamples : 0;
    if (edgeSamples >= 12 && edgeDiff < 15) return null;
    if (fillRatio < 0.80 && edgeDiff < 30) return null; // 填充不满时必须有强纸边才信

    var quadOut = quadPts.map(function (p) {
      return {
        x: Math.max(0, Math.min(1, p[0] / (dw - 1))),
        y: Math.max(0, Math.min(1, p[1] / (dh - 1)))
      };
    });
    // 候选分数：填充率越接近 1、边缘对比越强、面积越像一页纸，分数越高。
    // 角点贴着画面边、面积接近整幅的候选多半是把背景也圈进来了，重罚。
    var borderCorners = 0;
    quadOut.forEach(function (p) {
      if (p.x <= 0.002 || p.x >= 0.998 || p.y <= 0.002 || p.y >= 0.998) borderCorners++;
      // 角点正好落在画面角上，多半是把亮背景圈进来了（如亮地板连通书页）
      if ((p.x <= 0.002 || p.x >= 0.998) && (p.y <= 0.002 || p.y >= 0.998)) borderCorners += 2;
    });
    var score = fillRatio * 2 + Math.min(edgeDiff, 70) / 35 +
      (quadFrac > 0.35 && quadFrac < 0.85 ? 0.5 : 0) -
      borderCorners * 0.8 - (quadFrac > 0.88 ? (quadFrac - 0.88) * 8 : 0);
    return { quad: quadOut, score: score };
    }
    var brightMean = brightCnt0 ? brightSum0 / brightCnt0 : 255;
    var candThrs = [thr];
    [0.30, 0.50, 0.65, 0.80, 0.92].forEach(function (f) {
      var ct = Math.round(thr + f * (brightMean - thr));
      if (ct > thr + 8 && candThrs.indexOf(ct) < 0) candThrs.push(ct);
    });
    var bestCand = null;
    for (var cti = 0; cti < candThrs.length; cti++) {
      var candRes = tryThreshold(candThrs[cti]);
      if (candRes && (!bestCand || candRes.score > bestCand.score)) bestCand = candRes;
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

  var api = { buildPdf: buildPdf, displayToPdf: displayToPdf, hexToRgb: hexToRgb, dataUrlToBytes: dataUrlToBytes, eraseStrokePoints: eraseStrokePoints, enhanceScanPixels: enhanceScanPixels, detectDocumentQuad: detectDocumentQuad, warpPerspective: warpPerspective };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.PdfCore = api;
})(typeof window !== 'undefined' ? window : globalThis);
