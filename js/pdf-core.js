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

  var api = { buildPdf: buildPdf, displayToPdf: displayToPdf, hexToRgb: hexToRgb, dataUrlToBytes: dataUrlToBytes, eraseStrokePoints: eraseStrokePoints };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.PdfCore = api;
})(typeof window !== 'undefined' ? window : globalThis);
