'use strict';
/* 缪缪 PDF 编辑器 — 纯本地处理，不上传任何文件 */

pdfjsLib.GlobalWorkerOptions.workerSrc = 'vendor/pdf.worker.min.js';

var MAX_BYTES = 80 * 1024 * 1024;   // 80MB 硬上限
var WARN_BYTES = 30 * 1024 * 1024;  // 30MB 提醒

var PEN_COLORS = ['#1b2a5e', '#222222', '#6b7280', '#d9534f', '#e84393', '#f97316', '#b45309', '#2e9e5b', '#0d9488', '#2470c9', '#7c3aed', '#ffffff'];
var HL_COLORS = ['#ffd83d', '#9be15d', '#ff9ecb', '#7fd4ff', '#ffb347', '#c4b5fd', '#6ee7b7', '#fca5a5'];
var TEXT_COLORS = ['#1b2a5e', '#222222', '#6b7280', '#d9534f', '#e84393', '#f97316', '#2e9e5b', '#0d9488', '#2470c9', '#7c3aed', '#ffffff'];

var state = {
  sources: {},       // docId -> { bytes, pdfjs, name }
  pages: [],         // [{docId,pageIndex,rotation,annotations}]
  current: 0,
  zoom: 1,
  tool: 'select',
  penColor: PEN_COLORS[0],
  hlColor: HL_COLORS[0],
  textColor: TEXT_COLORS[0],
  widthLevel: 3,
  eraserLevel: 3,
  fileName: 'document.pdf',
  history: [],
  selectedAnn: -1,
  displayAspect: 0.707 // 当前页显示宽/高，渲染时更新
};
var docSeq = 0;
var renderToken = 0;

function $(id) { return document.getElementById(id); }
var els = {};
['btn-open','btn-pages','btn-export','btn-open-empty','file-input','merge-input','btn-home','btn-scan','btn-scan-empty','scan-input',
 'scan-modal','scan-preview','scan-count','btn-scan-rotate','btn-scan-retake','btn-scan-more','btn-scan-cancel','btn-scan-done',
 'empty','stage','page-box','pdf-canvas','ink-canvas','ann-layer','loading',
 'docbar','filename','btn-prev','btn-next','page-indicator',
 'btn-zoom-in','btn-zoom-out','zoom-label','toolbar','tool-options',
 'color-row','width-range','width-label','size-preview','eraser-cursor','toast','ios-hint','ios-hint-close',
 'pages-modal','thumb-grid','btn-merge','btn-extract',
 'merge-modal','merge-list','merge-count','btn-merge-all','btn-merge-none','btn-merge-cancel','btn-merge-confirm',
 'text-modal','text-input','text-colors','text-size','btn-text-confirm',
 'sign-modal','sign-pad','btn-sign-clear','btn-sign-confirm',
 'tool-text','tool-sign','tool-undo','stage-wrap'
].forEach(function (id) { els[id] = $(id); });

var toastTimer = null;
function toast(msg, ms) {
  els['toast'].textContent = msg;
  els['toast'].classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(function () { els['toast'].classList.add('hidden'); }, ms || 2600);
}
function setLoading(on, text) {
  els['loading'].textContent = text || '正在打开…';
  els['loading'].classList.toggle('hidden', !on);
}

/* ---------- 历史（撤销） ---------- */
function pushHistory() {
  state.history.push(JSON.stringify(state.pages));
  if (state.history.length > 30) state.history.shift();
  updateUndoBtn();
}
function updateUndoBtn() { els['tool-undo'].disabled = state.history.length === 0; }
els['tool-undo'].addEventListener('click', function () {
  if (!state.history.length) return;
  state.pages = JSON.parse(state.history.pop());
  if (state.current >= state.pages.length) state.current = Math.max(0, state.pages.length - 1);
  state.selectedAnn = -1;
  updateUndoBtn();
  renderPage();
  toast('已撤销');
});

/* ---------- 打开 / 合并 PDF ---------- */
function friendlyError(err) {
  if (err && err.name === 'PasswordException') return '这个 PDF 有密码保护，暂时打不开。请先去掉密码再试。';
  if (err && (err.name === 'InvalidPDFException' || /invalid pdf/i.test(err.message || '')))
    return '这个文件好像不是有效的 PDF，或者已经损坏了。';
  return '打开失败：' + (err && err.message ? err.message : '未知错误');
}

async function loadPdfFile(file) {
  if (file.size > MAX_BYTES) {
    throw new Error('文件太大了（' + (file.size / 1048576).toFixed(0) + 'MB），手机上处理不动。请选择 80MB 以内的 PDF。');
  }
  if (file.size > WARN_BYTES) toast('文件较大，打开和导出可能需要等一会儿…', 4000);
  var bytes = new Uint8Array(await file.arrayBuffer());
  var pdfjs = await pdfjsLib.getDocument({ data: bytes.slice() }).promise;
  var docId = 'doc' + (++docSeq);
  state.sources[docId] = { bytes: bytes, pdfjs: pdfjs, name: file.name };
  var pages = [];
  for (var i = 0; i < pdfjs.numPages; i++) {
    pages.push({ docId: docId, pageIndex: i, rotation: 0, annotations: [] });
  }
  return pages;
}

async function openMain(file) {
  setLoading(true);
  try {
    var pages = await loadPdfFile(file);
    state.pages = pages;
    state.current = 0;
    state.zoom = 1;
    state.history = [];
    state.selectedAnn = -1;
    state.fileName = file.name || 'document.pdf';
    els['empty'].classList.add('hidden');
    els['stage'].classList.remove('hidden');
    els['docbar'].classList.remove('hidden');
    els['filename'].classList.remove('hidden');
    els['filename'].textContent = state.fileName;
    els['toolbar'].classList.remove('hidden');
    els['btn-pages'].disabled = false;
    els['btn-export'].disabled = false;
    updateUndoBtn();
    await renderPage();
    toast('已打开，共 ' + pages.length + ' 页');
  } catch (err) {
    toast(friendlyError(err), 4500);
  } finally {
    setLoading(false);
  }
}

/* 合并：支持一次多选多个文件，合并前先出确认清单，
   避免在系统文件选择器里误选一串文件直接进来 */
var pendingMergeFiles = [];

function formatSize(bytes) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1048576) return (bytes / 1024).toFixed(0) + ' KB';
  return (bytes / 1048576).toFixed(1) + ' MB';
}

function showMergeConfirm(files) {
  pendingMergeFiles = files;
  var list = els['merge-list'];
  list.innerHTML = '';
  files.forEach(function (file, idx) {
    var label = document.createElement('label');
    label.className = 'merge-item';
    var check = document.createElement('input');
    check.type = 'checkbox';
    check.checked = true;
    check.dataset.idx = idx;
    check.addEventListener('change', function () {
      label.classList.toggle('unchecked', !check.checked);
      updateMergeCount();
    });
    var name = document.createElement('span');
    name.className = 'merge-name';
    name.textContent = file.name || ('文件 ' + (idx + 1));
    var size = document.createElement('span');
    size.className = 'merge-size';
    size.textContent = formatSize(file.size || 0);
    label.appendChild(check);
    label.appendChild(name);
    label.appendChild(size);
    list.appendChild(label);
  });
  updateMergeCount();
  els['merge-modal'].classList.remove('hidden');
}

function mergeCheckedFiles() {
  var checks = els['merge-list'].querySelectorAll('input[type=checkbox]');
  var chosen = [];
  checks.forEach(function (c) { if (c.checked) chosen.push(pendingMergeFiles[Number(c.dataset.idx)]); });
  return chosen;
}

function updateMergeCount() {
  var n = mergeCheckedFiles().length;
  els['merge-count'].textContent = '已选 ' + n + ' / ' + pendingMergeFiles.length + ' 个';
  els['btn-merge-confirm'].disabled = n === 0;
  els['btn-merge-confirm'].textContent = n ? ('合并这 ' + n + ' 个文件') : '合并选中的文件';
}

function setAllMergeChecked(on) {
  els['merge-list'].querySelectorAll('.merge-item').forEach(function (label) {
    var c = label.querySelector('input[type=checkbox]');
    c.checked = on;
    label.classList.toggle('unchecked', !on);
  });
  updateMergeCount();
}

async function mergePdfFiles(files) {
  setLoading(true, '正在合并…');
  var addedPages = 0, okFiles = 0, failed = [];
  var newPages = [];
  for (var i = 0; i < files.length; i++) {
    try {
      var pages = await loadPdfFile(files[i]);
      newPages = newPages.concat(pages);
      addedPages += pages.length;
      okFiles++;
    } catch (err) {
      failed.push((files[i].name || '文件') + '：' + friendlyError(err));
    }
  }
  setLoading(false);
  if (newPages.length) {
    pushHistory();
    state.pages = state.pages.concat(newPages);
    buildThumbs();
    renderPage();
  }
  if (failed.length) {
    toast('已合并 ' + okFiles + ' 个文件（' + addedPages + ' 页）；' + failed.length + ' 个失败：' + failed[0], 6000);
  } else {
    toast('已合并 ' + okFiles + ' 个文件，共 ' + addedPages + ' 页，现在总共 ' + state.pages.length + ' 页');
  }
}

els['btn-open'].addEventListener('click', function () { els['file-input'].click(); });
els['btn-open-empty'].addEventListener('click', function () { els['file-input'].click(); });
els['file-input'].addEventListener('change', function (e) {
  if (e.target.files[0]) openMain(e.target.files[0]);
  e.target.value = '';
});
els['btn-merge'].addEventListener('click', function () { els['merge-input'].click(); });
els['merge-input'].addEventListener('change', function (e) {
  var files = Array.prototype.slice.call(e.target.files || []);
  e.target.value = '';
  if (files.length) showMergeConfirm(files);
});
els['btn-merge-all'].addEventListener('click', function () { setAllMergeChecked(true); });
els['btn-merge-none'].addEventListener('click', function () { setAllMergeChecked(false); });
els['btn-merge-cancel'].addEventListener('click', function () {
  pendingMergeFiles = [];
  els['merge-modal'].classList.add('hidden');
});
els['btn-merge-confirm'].addEventListener('click', function () {
  var chosen = mergeCheckedFiles();
  pendingMergeFiles = [];
  els['merge-modal'].classList.add('hidden');
  if (chosen.length) mergePdfFiles(chosen);
});


/* ---------- 回首页 ---------- */
function goHome() {
  if (!state.pages.length) return;
  var hasEdits = state.history.length > 0 ||
    state.pages.some(function (pg) { return pg.annotations.length > 0; });
  if (hasEdits && !confirm('回到首页？当前文档未导出的编辑会清空。')) return;
  state.pages = [];
  state.sources = {};
  state.current = 0;
  state.history = [];
  state.selectedAnn = -1;
  els['empty'].classList.remove('hidden');
  els['stage'].classList.add('hidden');
  els['docbar'].classList.add('hidden');
  els['filename'].classList.add('hidden');
  els['toolbar'].classList.add('hidden');
  els['tool-options'].classList.add('hidden');
  els['btn-pages'].disabled = true;
  els['btn-export'].disabled = true;
  updateUndoBtn();
}
els['btn-home'].addEventListener('click', goHome);

/* ---------- 拍照扫描 ----------
   点扫描打开后置摄像头拍照，照片在本机做扫描增强（彩色/黑白/原图），
   可连拍多页，最后生成 PDF：没打开文档时新建，正在编辑时追加到当前文档末尾。 */
var scanPages = [];        // 已确认的扫描页（JPEG dataURL）
var scanRawCanvas = null;  // 当前照片原图
var scanRotation = 0;
var scanMode = 'color';
var scanCurrentUrl = null;

function startScan() {
  scanPages = [];
  els['scan-input'].click();
}
els['btn-scan'].addEventListener('click', startScan);
els['btn-scan-empty'].addEventListener('click', startScan);
els['btn-scan-retake'].addEventListener('click', function () { els['scan-input'].click(); });
els['btn-scan-more'].addEventListener('click', function () {
  if (scanCurrentUrl) scanPages.push(scanCurrentUrl);
  scanCurrentUrl = null;
  els['scan-input'].click();
});
els['btn-scan-cancel'].addEventListener('click', function () {
  scanPages = []; scanCurrentUrl = null; scanRawCanvas = null;
  els['scan-modal'].classList.add('hidden');
});
els['btn-scan-rotate'].addEventListener('click', function () {
  scanRotation = (scanRotation + 90) % 360;
  renderScanPreview();
});
document.querySelectorAll('.scan-mode').forEach(function (b) {
  b.addEventListener('click', function () {
    scanMode = b.dataset.scanMode;
    renderScanPreview();
  });
});

els['scan-input'].addEventListener('change', function (e) {
  var file = e.target.files[0];
  e.target.value = '';
  if (!file) {
    // 取消拍照：如果已经拍了几页，回到预览继续；一张没有就结束
    if (scanPages.length && !scanCurrentUrl) {
      scanCurrentUrl = scanPages.pop();
      els['scan-preview'].src = scanCurrentUrl;
      updateScanCount();
      els['scan-modal'].classList.remove('hidden');
    }
    return;
  }
  loadScanPhoto(file);
});

async function loadScanPhoto(file) {
  setLoading(true, '正在处理照片…');
  try {
    var bmp;
    try {
      bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
    } catch (err) {
      bmp = await createImageBitmap(file);
    }
    var maxDim = 1800;
    var scale = Math.min(1, maxDim / Math.max(bmp.width, bmp.height));
    scanRawCanvas = document.createElement('canvas');
    scanRawCanvas.width = Math.round(bmp.width * scale);
    scanRawCanvas.height = Math.round(bmp.height * scale);
    scanRawCanvas.getContext('2d').drawImage(bmp, 0, 0, scanRawCanvas.width, scanRawCanvas.height);
    if (bmp.close) bmp.close();
    scanRotation = 0;
    renderScanPreview();
    els['scan-modal'].classList.remove('hidden');
  } catch (err) {
    toast('这张照片读不出来，换一张试试', 4500);
  } finally {
    setLoading(false);
  }
}

function updateScanCount() {
  els['scan-count'].textContent = '已拍 ' + scanPages.length + ' 页，正在预览新的一页。' +
    (state.pages.length ? '完成后会追加到当前文档末尾。' : '完成后生成新的 PDF。');
  document.querySelectorAll('.scan-mode').forEach(function (b) {
    b.classList.toggle('active', b.dataset.scanMode === scanMode);
  });
}

function renderScanPreview() {
  if (!scanRawCanvas) return;
  var src = scanRawCanvas;
  var swap = scanRotation === 90 || scanRotation === 270;
  var canvas = document.createElement('canvas');
  canvas.width = swap ? src.height : src.width;
  canvas.height = swap ? src.width : src.height;
  var ctx = canvas.getContext('2d');
  ctx.translate(canvas.width / 2, canvas.height / 2);
  ctx.rotate(scanRotation * Math.PI / 180);
  ctx.drawImage(src, -src.width / 2, -src.height / 2);
  if (scanMode !== 'original') enhanceScan(ctx, canvas.width, canvas.height, scanMode);
  scanCurrentUrl = canvas.toDataURL('image/jpeg', 0.88);
  els['scan-preview'].src = scanCurrentUrl;
  updateScanCount();
}

// 扫描增强：拉伸对比让纸面变白、字迹变深。黑白模式再转灰度。
function enhanceScan(ctx, w, h, mode) {
  var img = ctx.getImageData(0, 0, w, h);
  var d = img.data;
  function stretch(v, lo, hi) {
    v = (v - lo) * 255 / (hi - lo);
    return v < 0 ? 0 : v > 255 ? 255 : v;
  }
  for (var i = 0; i < d.length; i += 4) {
    if (mode === 'bw') {
      var gray = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
      var v = stretch(gray, 70, 205);
      d[i] = d[i + 1] = d[i + 2] = v;
    } else {
      d[i] = stretch(d[i], 35, 235);
      d[i + 1] = stretch(d[i + 1], 35, 235);
      d[i + 2] = stretch(d[i + 2], 35, 235);
    }
  }
  ctx.putImageData(img, 0, 0);
}

els['btn-scan-done'].addEventListener('click', async function () {
  var pages = scanPages.slice();
  if (scanCurrentUrl) pages.push(scanCurrentUrl);
  if (!pages.length) return;
  scanPages = []; scanCurrentUrl = null; scanRawCanvas = null;
  els['scan-modal'].classList.add('hidden');
  setLoading(true, '正在生成扫描 PDF…');
  try {
    var doc = await PDFLib.PDFDocument.create();
    for (var i = 0; i < pages.length; i++) {
      var jpg = await doc.embedJpg(PdfCore.dataUrlToBytes(pages[i]));
      var landscape = jpg.width > jpg.height;
      var pw = landscape ? 842 : 595, ph = landscape ? 595 : 842; // A4
      var page = doc.addPage([pw, ph]);
      var margin = 24;
      var fit = Math.min((pw - margin * 2) / jpg.width, (ph - margin * 2) / jpg.height);
      var dw = jpg.width * fit, dh = jpg.height * fit;
      page.drawImage(jpg, { x: (pw - dw) / 2, y: (ph - dh) / 2, width: dw, height: dh });
    }
    var bytes = await doc.save();
    var file = new File([bytes], '扫描件.pdf', { type: 'application/pdf' });
    setLoading(false);
    if (state.pages.length) mergePdfFiles([file]);
    else openMain(file);
  } catch (err) {
    setLoading(false);
    toast('生成扫描 PDF 失败：' + (err && err.message ? err.message : '未知错误'), 4500);
  }
});

/* ---------- 渲染当前页 ---------- */
function currentPage() { return state.pages[state.current]; }

async function renderPage() {
  if (!state.pages.length) return;
  var token = ++renderToken;
  var spec = currentPage();
  var src = state.sources[spec.docId];
  var page = await src.pdfjs.getPage(spec.pageIndex + 1);
  if (token !== renderToken) return;
  var rotation = ((page.rotate + spec.rotation) % 360 + 360) % 360;
  var base = page.getViewport({ scale: 1, rotation: rotation });
  state.displayAspect = base.width / base.height;

  var wrapW = els['stage-wrap'].clientWidth - 16;
  var cssW = Math.min(wrapW, 760) * state.zoom;
  var cssH = cssW / state.displayAspect;
  var dpr = Math.min(window.devicePixelRatio || 1, 2);
  var scale = cssW / base.width;
  if (cssW * dpr > 3200) { dpr = 3200 / cssW; }
  var viewport = page.getViewport({ scale: scale * dpr, rotation: rotation });

  var box = els['page-box'];
  box.style.width = cssW + 'px';
  box.style.height = cssH + 'px';
  var canvas = els['pdf-canvas'];
  canvas.width = Math.floor(viewport.width);
  canvas.height = Math.floor(viewport.height);
  canvas.style.width = cssW + 'px';
  canvas.style.height = cssH + 'px';
  await page.render({ canvasContext: canvas.getContext('2d'), viewport: viewport }).promise;
  if (token !== renderToken) return;

  var ink = els['ink-canvas'];
  ink.width = Math.round(cssW * dpr);
  ink.height = Math.round(cssH * dpr);
  ink.style.width = cssW + 'px';
  ink.style.height = cssH + 'px';
  drawInk();
  buildAnnLayer();

  els['page-indicator'].textContent = (state.current + 1) + ' / ' + state.pages.length;
  els['zoom-label'].textContent = Math.round(state.zoom * 100) + '%';
  els['btn-prev'].disabled = state.current === 0;
  els['btn-next'].disabled = state.current === state.pages.length - 1;
}

function drawInk(previewStroke) {
  var ink = els['ink-canvas'];
  var ctx = ink.getContext('2d');
  ctx.clearRect(0, 0, ink.width, ink.height);
  var spec = currentPage();
  if (!spec) return;
  var strokes = spec.annotations.filter(function (a) { return a.type === 'stroke'; });
  if (previewStroke) strokes = strokes.concat([previewStroke]);
  strokes.forEach(function (s) {
    ctx.strokeStyle = s.color;
    ctx.fillStyle = s.color;
    ctx.globalAlpha = s.tool === 'highlight' ? 0.35 : 1;
    ctx.lineWidth = Math.max(1, s.widthFrac * ink.width);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    if (s.points.length === 1) {
      ctx.beginPath();
      ctx.arc(s.points[0][0] * ink.width, s.points[0][1] * ink.height, ctx.lineWidth / 2, 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.beginPath();
      s.points.forEach(function (p, i) {
        var x = p[0] * ink.width, y = p[1] * ink.height;
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      });
      ctx.stroke();
    }
  });
  ctx.globalAlpha = 1;
}

function buildAnnLayer() {
  var layer = els['ann-layer'];
  layer.innerHTML = '';
  var spec = currentPage();
  if (!spec) return;
  spec.annotations.forEach(function (ann, idx) {
    if (ann.type !== 'image') return;
    var div = document.createElement('div');
    div.className = 'ann-img' + (idx === state.selectedAnn ? ' selected' : '');
    div.style.left = (ann.u * 100) + '%';
    div.style.top = (ann.v * 100) + '%';
    div.style.width = (ann.wFrac * 100) + '%';
    div.style.height = (ann.hFrac * 100) + '%';
    div.dataset.idx = idx;
    var img = document.createElement('img');
    img.src = ann.dataUrl;
    img.alt = ann.kind === 'signature' ? '签名' : '文字';
    var del = document.createElement('button');
    del.className = 'del'; del.textContent = '✕'; del.dataset.act = 'del';
    var resize = document.createElement('div');
    resize.className = 'resize'; resize.dataset.act = 'resize';
    div.appendChild(img); div.appendChild(del); div.appendChild(resize);
    layer.appendChild(div);
  });
}

els['btn-prev'].addEventListener('click', function () {
  if (state.current > 0) { state.current--; state.selectedAnn = -1; renderPage(); }
});
els['btn-next'].addEventListener('click', function () {
  if (state.current < state.pages.length - 1) { state.current++; state.selectedAnn = -1; renderPage(); }
});
els['btn-zoom-in'].addEventListener('click', function () {
  state.zoom = Math.min(3, +(state.zoom + 0.25).toFixed(2)); renderPage();
});
els['btn-zoom-out'].addEventListener('click', function () {
  state.zoom = Math.max(0.5, +(state.zoom - 0.25).toFixed(2)); renderPage();
});
var resizeTimer = null;
window.addEventListener('resize', function () {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(function () { if (state.pages.length) renderPage(); }, 250);
});

/* ---------- 工具栏 ---------- */
function setTool(tool) {
  state.tool = tool;
  document.querySelectorAll('#toolbar .tool[data-tool]').forEach(function (b) {
    b.classList.toggle('active', b.dataset.tool === tool);
  });
  var showOpts = tool === 'pen' || tool === 'highlight' || tool === 'eraser';
  els['tool-options'].classList.toggle('hidden', !showOpts);
  els['color-row'].classList.toggle('hidden', tool === 'eraser');
  els['width-label'].textContent = tool === 'eraser' ? '橡皮大小' : '粗细';
  els['width-range'].value = tool === 'eraser' ? state.eraserLevel : state.widthLevel;
  updateSizePreview();
  if (tool !== 'eraser') els['eraser-cursor'].classList.add('hidden');
  if (tool === 'pen' || tool === 'highlight') buildColorRow();
  if (tool !== 'select') { state.selectedAnn = -1; buildAnnLayer(); }
}
document.querySelectorAll('#toolbar .tool[data-tool]').forEach(function (b) {
  b.addEventListener('click', function () { setTool(b.dataset.tool); });
});


// 自定义颜色：点彩虹圆圈打开系统取色器，挑任何颜色
function customColorSwatch(onPick) {
  var label = document.createElement('label');
  label.className = 'swatch custom-swatch';
  label.title = '自定义颜色';
  var input = document.createElement('input');
  input.type = 'color';
  input.addEventListener('input', function () { onPick(input.value); });
  label.appendChild(input);
  return label;
}

function buildColorRow() {
  var colors = state.tool === 'highlight' ? HL_COLORS : PEN_COLORS;
  var current = state.tool === 'highlight' ? state.hlColor : state.penColor;
  els['color-row'].innerHTML = '';
  colors.forEach(function (c) {
    var b = document.createElement('button');
    b.className = 'swatch' + (c === current ? ' active' : '');
    b.style.background = c;
    b.setAttribute('aria-label', '颜色 ' + c);
    b.addEventListener('click', function () {
      if (state.tool === 'highlight') state.hlColor = c; else state.penColor = c;
      buildColorRow();
    });
    els['color-row'].appendChild(b);
  });
  els['color-row'].appendChild(customColorSwatch(function (c) {
    if (state.tool === 'highlight') state.hlColor = c; else state.penColor = c;
    els['color-row'].querySelectorAll('.swatch.active').forEach(function (x) { x.classList.remove('active'); });
  }));
}
els['width-range'].addEventListener('input', function (e) {
  if (state.tool === 'eraser') state.eraserLevel = +e.target.value;
  else state.widthLevel = +e.target.value;
  updateSizePreview();
});
function updateSizePreview() {
  var level = state.tool === 'eraser' ? state.eraserLevel : state.widthLevel;
  var px = state.tool === 'eraser' ? 6 + level * 3 : 2 + level * 1.6;
  els['size-preview'].style.width = px + 'px';
  els['size-preview'].style.height = px + 'px';
  els['size-preview'].style.background = state.tool === 'eraser' ? 'transparent' : 'var(--navy)';
  els['size-preview'].style.border = state.tool === 'eraser' ? '2px solid var(--navy)' : 'none';
}
// 橡皮半径（以页面高度为单位）：1 档很细，10 档很粗
function eraserRadius() { return 0.006 * state.eraserLevel; }
function showEraserCursor(u, v) {
  var r = eraserRadius();
  var cur = els['eraser-cursor'];
  cur.style.left = (u * 100) + '%';
  cur.style.top = (v * 100) + '%';
  cur.style.width = (2 * r / state.displayAspect * 100) + '%';
  cur.style.height = (2 * r * 100) + '%';
  cur.classList.remove('hidden');
}
function strokeWidthFrac() {
  var base = state.tool === 'highlight' ? 0.016 : 0.0022;
  return base * state.widthLevel;
}

/* ---------- 页面上的指针操作 ---------- */
var drag = null; // {mode:'draw'|'move'|'resize', ...}

function eventUV(e) {
  var rect = els['page-box'].getBoundingClientRect();
  return {
    u: Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width)),
    v: Math.min(1, Math.max(0, (e.clientY - rect.top) / rect.height)),
    rect: rect
  };
}

els['page-box'].addEventListener('pointerdown', function (e) {
  if (!state.pages.length) return;
  var spec = currentPage();
  var pos = eventUV(e);
  var annEl = e.target.closest ? e.target.closest('.ann-img') : null;

  if (state.tool === 'pen' || state.tool === 'highlight') {
    pushHistory();
    drag = {
      mode: 'draw',
      stroke: {
        type: 'stroke', tool: state.tool,
        color: state.tool === 'highlight' ? state.hlColor : state.penColor,
        widthFrac: strokeWidthFrac(),
        points: [[pos.u, pos.v]]
      }
    };
    drawInk(drag.stroke);
    els['page-box'].setPointerCapture(e.pointerId);
    e.preventDefault();
    return;
  }

  if (state.tool === 'eraser') {
    // 点在文字/签名上：整块删除（图片没法局部擦）；其余地方像笔一样拖着擦
    if (annEl) {
      pushHistory();
      spec.annotations.splice(+annEl.dataset.idx, 1);
      buildAnnLayer();
      toast('已删除');
      e.preventDefault();
      return;
    }
    drag = { mode: 'erase', lastU: pos.u, lastV: pos.v, erased: false };
    showEraserCursor(pos.u, pos.v);
    eraseSegment(pos.u, pos.v, pos.u, pos.v);
    els['page-box'].setPointerCapture(e.pointerId);
    e.preventDefault();
    return;
  }

  // select 模式
  if (annEl) {
    var idx = +annEl.dataset.idx;
    var act = e.target.dataset ? e.target.dataset.act : null;
    if (act === 'del') {
      pushHistory();
      spec.annotations.splice(idx, 1);
      state.selectedAnn = -1;
      buildAnnLayer();
      toast('已删除');
      return;
    }
    state.selectedAnn = idx;
    buildAnnLayer();
    var ann = spec.annotations[idx];
    pushHistory();
    drag = {
      mode: act === 'resize' ? 'resize' : 'move',
      idx: idx, startU: pos.u, startV: pos.v,
      orig: { u: ann.u, v: ann.v, wFrac: ann.wFrac, hFrac: ann.hFrac },
      moved: false
    };
    els['page-box'].setPointerCapture(e.pointerId);
    e.preventDefault();
  } else if (state.selectedAnn !== -1) {
    state.selectedAnn = -1;
    buildAnnLayer();
  }
});

els['page-box'].addEventListener('pointermove', function (e) {
  if (!drag) return;
  var pos = eventUV(e);
  var spec = currentPage();
  if (drag.mode === 'erase') {
    showEraserCursor(pos.u, pos.v);
    eraseSegment(drag.lastU, drag.lastV, pos.u, pos.v);
    drag.lastU = pos.u; drag.lastV = pos.v;
  } else if (drag.mode === 'draw') {
    var pts = drag.stroke.points;
    var last = pts[pts.length - 1];
    if (Math.hypot(pos.u - last[0], pos.v - last[1]) > 0.0015) {
      pts.push([pos.u, pos.v]);
      drawInk(drag.stroke);
    }
  } else if (drag.mode === 'move') {
    var ann = spec.annotations[drag.idx];
    ann.u = Math.min(1 - ann.wFrac, Math.max(0, drag.orig.u + pos.u - drag.startU));
    ann.v = Math.min(1 - ann.hFrac, Math.max(0, drag.orig.v + pos.v - drag.startV));
    drag.moved = true;
    buildAnnLayer();
  } else if (drag.mode === 'resize') {
    var ann2 = spec.annotations[drag.idx];
    var newW = Math.min(1 - ann2.u, Math.max(0.05, drag.orig.wFrac + pos.u - drag.startU));
    ann2.hFrac = newW * state.displayAspect * ann2.imgAspect;
    ann2.wFrac = newW;
    drag.moved = true;
    buildAnnLayer();
  }
  e.preventDefault();
});

function endDrag() {
  if (!drag) return;
  if (drag.mode === 'draw') {
    currentPage().annotations.push(drag.stroke);
    drawInk();
  } else if (drag.mode === 'erase') {
    els['eraser-cursor'].classList.add('hidden');
  } else if (!drag.moved) {
    state.history.pop(); // 只是点选，没有真的移动，撤掉刚压入的历史
    updateUndoBtn();
  }
  drag = null;
}
els['page-box'].addEventListener('pointerup', endDrag);
els['page-box'].addEventListener('pointercancel', endDrag);

// 沿拖动轨迹擦除：只去掉橡皮碰到的那一段，笔画会被擦断成几段保留下来
function eraseSegment(u1, v1, u2, v2) {
  var spec = currentPage();
  var r = eraserRadius();
  var changed = false;
  var next = [];
  spec.annotations.forEach(function (ann) {
    if (ann.type !== 'stroke') { next.push(ann); return; }
    // 半个笔画宽度也算碰到，擦起来更跟手
    var hitR = r + (ann.widthFrac * state.displayAspect) / 2;
    var res = PdfCore.eraseStrokePoints(ann.points, [u1, v1], [u2, v2], hitR, state.displayAspect);
    if (!res.erased) { next.push(ann); return; }
    changed = true;
    res.runs.forEach(function (run) {
      next.push({ type: 'stroke', tool: ann.tool, color: ann.color, widthFrac: ann.widthFrac, points: run });
    });
  });
  if (changed) {
    if (drag && drag.mode === 'erase' && !drag.erased) {
      pushHistory(); // 一次拖擦只记一步撤销，且擦到东西才记
      drag.erased = true;
    }
    spec.annotations = next;
    drawInk();
  }
}

/* ---------- 添加文字（渲染成透明 PNG，中文无字体问题） ---------- */
function buildTextColors() {
  els['text-colors'].innerHTML = '';
  TEXT_COLORS.forEach(function (c) {
    var b = document.createElement('button');
    b.className = 'swatch' + (c === state.textColor ? ' active' : '');
    b.style.background = c;
    b.addEventListener('click', function () { state.textColor = c; buildTextColors(); });
    els['text-colors'].appendChild(b);
  });
  els['text-colors'].appendChild(customColorSwatch(function (c) {
    state.textColor = c;
    els['text-colors'].querySelectorAll('.swatch.active').forEach(function (x) { x.classList.remove('active'); });
  }));
}
els['tool-text'].addEventListener('click', function () {
  if (!state.pages.length) return;
  buildTextColors();
  els['text-modal'].classList.remove('hidden');
  setTimeout(function () { els['text-input'].focus(); }, 50);
});

function renderTextPng(text, color, fontPx) {
  var scale = 3;
  var lines = text.split('\n');
  var measure = document.createElement('canvas').getContext('2d');
  var font = '600 ' + fontPx + 'px -apple-system,"PingFang SC","Microsoft YaHei",sans-serif';
  measure.font = font;
  var w = Math.max.apply(null, lines.map(function (l) { return measure.measureText(l || ' ').width; }));
  var lineH = fontPx * 1.35;
  var canvas = document.createElement('canvas');
  canvas.width = Math.ceil((w + 8) * scale);
  canvas.height = Math.ceil((lineH * lines.length + 8) * scale);
  var ctx = canvas.getContext('2d');
  ctx.scale(scale, scale);
  ctx.font = font;
  ctx.fillStyle = color;
  ctx.textBaseline = 'top';
  lines.forEach(function (l, i) { ctx.fillText(l, 4, 4 + i * lineH); });
  return { dataUrl: canvas.toDataURL('image/png'), aspect: canvas.height / canvas.width, pxW: w };
}

els['btn-text-confirm'].addEventListener('click', function () {
  var text = els['text-input'].value.trim();
  if (!text) { toast('先输入文字'); return; }
  var fontPx = +els['text-size'].value;
  var png = renderTextPng(text, state.textColor, fontPx);
  // 宽度：按字号估算占页宽比例，限制在 0.15~0.85
  var wFrac = Math.min(0.85, Math.max(0.15, png.pxW / 700));
  addImageAnn('text', png.dataUrl, png.aspect, wFrac);
  els['text-input'].value = '';
  els['text-modal'].classList.add('hidden');
});

function addImageAnn(kind, dataUrl, imgAspect, wFrac) {
  var hFrac = wFrac * state.displayAspect * imgAspect;
  pushHistory();
  var ann = {
    type: 'image', kind: kind, dataUrl: dataUrl, imgAspect: imgAspect,
    u: Math.max(0, (1 - wFrac) / 2), v: Math.max(0, (1 - hFrac) / 2),
    wFrac: wFrac, hFrac: hFrac
  };
  currentPage().annotations.push(ann);
  state.selectedAnn = currentPage().annotations.length - 1;
  setTool('select');
  buildAnnLayer();
  toast(kind === 'signature' ? '签名已放好，拖动调整位置' : '文字已放好，拖动调整位置');
}

/* ---------- 签名板 ---------- */
var signCtx = null, signDrawing = false, signHasInk = false;
function initSignPad() {
  var pad = els['sign-pad'];
  var dpr = Math.min(window.devicePixelRatio || 1, 2);
  var rect = pad.getBoundingClientRect();
  pad.width = Math.round(rect.width * dpr);
  pad.height = Math.round(rect.height * dpr);
  signCtx = pad.getContext('2d');
  signCtx.scale(dpr, dpr);
  signCtx.lineWidth = 2.6;
  signCtx.lineCap = 'round';
  signCtx.lineJoin = 'round';
  signCtx.strokeStyle = '#1b2a5e';
  signHasInk = false;
}
els['tool-sign'].addEventListener('click', function () {
  if (!state.pages.length) return;
  els['sign-modal'].classList.remove('hidden');
  requestAnimationFrame(initSignPad);
});
els['sign-pad'].addEventListener('pointerdown', function (e) {
  var rect = els['sign-pad'].getBoundingClientRect();
  signDrawing = true;
  signCtx.beginPath();
  signCtx.moveTo(e.clientX - rect.left, e.clientY - rect.top);
  els['sign-pad'].setPointerCapture(e.pointerId);
  e.preventDefault();
});
els['sign-pad'].addEventListener('pointermove', function (e) {
  if (!signDrawing) return;
  var rect = els['sign-pad'].getBoundingClientRect();
  signCtx.lineTo(e.clientX - rect.left, e.clientY - rect.top);
  signCtx.stroke();
  signHasInk = true;
  e.preventDefault();
});
['pointerup', 'pointercancel'].forEach(function (ev) {
  els['sign-pad'].addEventListener(ev, function () { signDrawing = false; });
});
els['btn-sign-clear'].addEventListener('click', initSignPad);
els['btn-sign-confirm'].addEventListener('click', function () {
  if (!signHasInk) { toast('先在框里签个名'); return; }
  var pad = els['sign-pad'];
  // 裁掉空白边缘
  var ctx = pad.getContext('2d');
  var data = ctx.getImageData(0, 0, pad.width, pad.height).data;
  var minX = pad.width, minY = pad.height, maxX = 0, maxY = 0;
  for (var y = 0; y < pad.height; y++) {
    for (var x = 0; x < pad.width; x++) {
      if (data[(y * pad.width + x) * 4 + 3] > 10) {
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
      }
    }
  }
  var padPx = 12;
  minX = Math.max(0, minX - padPx); minY = Math.max(0, minY - padPx);
  maxX = Math.min(pad.width, maxX + padPx); maxY = Math.min(pad.height, maxY + padPx);
  var out = document.createElement('canvas');
  out.width = maxX - minX; out.height = maxY - minY;
  out.getContext('2d').drawImage(pad, minX, minY, out.width, out.height, 0, 0, out.width, out.height);
  addImageAnn('signature', out.toDataURL('image/png'), out.height / out.width, 0.42);
  els['sign-modal'].classList.add('hidden');
});

/* ---------- 页面管理 ---------- */
els['btn-pages'].addEventListener('click', function () {
  els['pages-modal'].classList.remove('hidden');
  buildThumbs();
});
document.querySelectorAll('.modal-close').forEach(function (b) {
  b.addEventListener('click', function () { $(b.dataset.close).classList.add('hidden'); });
});
document.querySelectorAll('.modal').forEach(function (m) {
  m.addEventListener('click', function (e) { if (e.target === m) m.classList.add('hidden'); });
});

async function buildThumbs() {
  var grid = els['thumb-grid'];
  grid.innerHTML = '';
  for (var i = 0; i < state.pages.length; i++) {
    (function (idx) {
      var spec = state.pages[idx];
      var wrap = document.createElement('div');
      wrap.className = 'thumb' + (idx === state.current ? ' current' : '');
      wrap.innerHTML =
        '<div class="thumb-box"><input type="checkbox" class="check" aria-label="选中第' + (idx + 1) + '页"></div>' +
        '<div>第 ' + (idx + 1) + ' 页' + (spec.rotation ? ' · ' + spec.rotation + '°' : '') + '</div>' +
        '<div class="thumb-btns">' +
        '<button data-act="left" ' + (idx === 0 ? 'disabled' : '') + '>←</button>' +
        '<button data-act="rotate">⟳</button>' +
        '<button data-act="del">🗑</button>' +
        '<button data-act="right" ' + (idx === state.pages.length - 1 ? 'disabled' : '') + '>→</button>' +
        '</div>';
      wrap.querySelector('.check').addEventListener('click', function (e) { e.stopPropagation(); });
      wrap.querySelector('.thumb-box').addEventListener('click', function () {
        state.current = idx;
        state.selectedAnn = -1;
        els['pages-modal'].classList.add('hidden');
        renderPage();
      });
      wrap.querySelectorAll('.thumb-btns button').forEach(function (b) {
        b.addEventListener('click', function () { thumbAction(idx, b.dataset.act); });
      });
      grid.appendChild(wrap);
      // 异步画缩略图
      var src = state.sources[spec.docId];
      src.pdfjs.getPage(spec.pageIndex + 1).then(function (page) {
        var rotation = ((page.rotate + spec.rotation) % 360 + 360) % 360;
        var vp1 = page.getViewport({ scale: 1, rotation: rotation });
        var scale = 220 / Math.max(vp1.width, vp1.height);
        var vp = page.getViewport({ scale: scale, rotation: rotation });
        var c = document.createElement('canvas');
        c.width = Math.floor(vp.width); c.height = Math.floor(vp.height);
        return page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise.then(function () {
          wrap.querySelector('.thumb-box').appendChild(c);
        });
      }).catch(function () { /* 缩略图失败不阻塞 */ });
    })(i);
  }
}

function rotateAnnotations(spec, pageAspectBefore) {
  // 页面顺时针转 90°：显示坐标 (u,v) -> (1-v, u)
  spec.annotations.forEach(function (ann) {
    if (ann.type === 'stroke') {
      ann.points = ann.points.map(function (p) { return [1 - p[1], p[0]]; });
      ann.widthFrac = ann.widthFrac * pageAspectBefore;
    } else if (ann.type === 'image') {
      var u = 1 - (ann.v + ann.hFrac), v = ann.u;
      var w = ann.hFrac, h = ann.wFrac;
      ann.u = u; ann.v = v; ann.wFrac = w; ann.hFrac = h;
    }
  });
}

async function thumbAction(idx, act) {
  if (act === 'del') {
    if (state.pages.length === 1) { toast('只剩一页了，不能再删'); return; }
    pushHistory();
    state.pages.splice(idx, 1);
    if (state.current >= state.pages.length) state.current = state.pages.length - 1;
    toast('已删除该页');
  } else if (act === 'left' && idx > 0) {
    pushHistory();
    var t = state.pages[idx - 1]; state.pages[idx - 1] = state.pages[idx]; state.pages[idx] = t;
    if (state.current === idx) state.current = idx - 1;
    else if (state.current === idx - 1) state.current = idx;
  } else if (act === 'right' && idx < state.pages.length - 1) {
    pushHistory();
    var t2 = state.pages[idx + 1]; state.pages[idx + 1] = state.pages[idx]; state.pages[idx] = t2;
    if (state.current === idx) state.current = idx + 1;
    else if (state.current === idx + 1) state.current = idx;
  } else if (act === 'rotate') {
    var spec = state.pages[idx];
    var page = await state.sources[spec.docId].pdfjs.getPage(spec.pageIndex + 1);
    var rotation = ((page.rotate + spec.rotation) % 360 + 360) % 360;
    var vp = page.getViewport({ scale: 1, rotation: rotation });
    pushHistory();
    rotateAnnotations(spec, vp.width / vp.height);
    spec.rotation = (spec.rotation + 90) % 360;
    toast('已旋转 90°');
  }
  state.selectedAnn = -1;
  buildThumbs();
  renderPage();
}

/* ---------- 导出 ---------- */
async function exportPages(pages, suffix) {
  if (!pages.length) { toast('没有可导出的页面'); return; }
  setLoading(true, '正在生成 PDF…');
  try {
    var bytes = await PdfCore.buildPdf(PDFLib, pages, function (docId) {
      return state.sources[docId].bytes;
    });
    var base = state.fileName.replace(/\.pdf$/i, '');
    var name = base + suffix + '.pdf';
    var blob = new Blob([bytes], { type: 'application/pdf' });
    var file = null;
    try { file = new File([blob], name, { type: 'application/pdf' }); } catch (e) { /* 老浏览器 */ }
    if (file && navigator.canShare && navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({ files: [file] }); // 只分享文件本身，带 title 会让 iOS 多存一份文档
        toast('已分享');
        return;
      } catch (err) {
        if (err && err.name === 'AbortError') return; // 用户取消分享
        // 分享失败则走下载
      }
    }
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
    toast('已导出，在「文件」或下载记录里找它');
  } catch (err) {
    toast('导出失败：' + (err && err.message ? err.message : '未知错误'), 4500);
  } finally {
    setLoading(false);
  }
}
els['btn-export'].addEventListener('click', function () {
  exportPages(state.pages, '-已编辑');
});
els['btn-extract'].addEventListener('click', function () {
  var checks = els['thumb-grid'].querySelectorAll('.check');
  var selected = [];
  checks.forEach(function (c, i) { if (c.checked) selected.push(state.pages[i]); });
  if (!selected.length) { toast('先勾选要提取的页面'); return; }
  els['pages-modal'].classList.add('hidden');
  exportPages(selected, '-提取页');
});

/* ---------- iOS 添加到主屏幕提示 ---------- */
(function () {
  var isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent);
  var standalone = window.navigator.standalone === true ||
    window.matchMedia('(display-mode: standalone)').matches;
  if (isIOS && !standalone && !localStorage.getItem('ios-hint-dismissed')) {
    els['ios-hint'].classList.remove('hidden');
  }
  els['ios-hint-close'].addEventListener('click', function () {
    els['ios-hint'].classList.add('hidden');
    try { localStorage.setItem('ios-hint-dismissed', '1'); } catch (e) {}
  });
})();

/* ---------- Service Worker（离线） ---------- */
if ('serviceWorker' in navigator &&
    (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
  var hadController = !!navigator.serviceWorker.controller;
  var reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', function () {
    if (hadController && !reloading) { reloading = true; location.reload(); }
  });
  window.addEventListener('load', function () {
    navigator.serviceWorker.register('sw.js').then(function (reg) {
      reg.update(); // 每次打开都检查有没有新版
    }).catch(function () { /* 离线不可用不阻塞使用 */ });
  });
}

updateUndoBtn();
