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
  selectedPage: -1,  // 选中文字/签名所在页（上下模式每页各有批注层）
  viewMode: (function () {
    try { return localStorage.getItem('pdf-editor-viewmode') === 'vertical' ? 'vertical' : 'single'; }
    catch (e) { return 'single'; }
  })(),
  displayAspect: 0.707 // 当前页显示宽/高，渲染时更新
};
var docSeq = 0;

function $(id) { return document.getElementById(id); }
var els = {};
['btn-open','btn-pages','btn-export','btn-open-empty','file-input','merge-input','btn-home','btn-scan','btn-scan-empty','btn-gallery-empty','scan-input','gallery-input',
 'scan-source-modal','btn-scan-source-camera','btn-scan-source-gallery',
 'scan-modal','scan-preview','scan-count','btn-scan-rotate','btn-scan-crop','btn-scan-manual','btn-scan-dewarp','btn-scan-gallery-add','btn-scan-retake','btn-scan-more','scan-next-row','btn-scan-next','btn-scan-cancel','btn-scan-done',
 'scan-crop-editor','scan-crop-stage','scan-crop-img','scan-crop-poly','btn-scan-crop-clear','btn-scan-crop-cancel','btn-scan-crop-done',
 'empty','stage','loading','btn-viewmode',
 'docbar','filename','btn-prev','btn-next','page-indicator',
 'btn-zoom-in','btn-zoom-out','zoom-label','toolbar','tool-options',
 'color-row','width-range','width-label','size-preview','toast','ios-hint','ios-hint-close',
 'pages-modal','thumb-grid','btn-merge','btn-extract',
 'merge-modal','merge-title','merge-tip','merge-list','merge-count','btn-merge-all','btn-merge-none','btn-merge-cancel','btn-merge-confirm',
 'text-modal','text-input','text-colors','text-size','btn-text-confirm',
 'sign-modal','sign-pad','btn-sign-clear','btn-sign-confirm',
 'color-modal','color-sv','color-sv-thumb','color-hue','color-preview','color-hex',
 'btn-color-save','btn-color-manage','color-saved','btn-color-cancel','btn-color-confirm','btn-color-close',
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
  document.body.dataset.tool = state.tool;
updateUndoBtn();
}
function updateUndoBtn() { els['tool-undo'].disabled = state.history.length === 0; }
els['tool-undo'].addEventListener('click', function () {
  if (!state.history.length) return;
  state.pages = JSON.parse(state.history.pop());
  if (state.current >= state.pages.length) state.current = Math.max(0, state.pages.length - 1);
  state.selectedAnn = -1;
  state.selectedPage = -1;
  updateUndoBtn();
  renderPage('scroll');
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

// 把已加载的页面设为当前文档（单文件打开、多文件合成打开共用）
async function applyOpenedDocument(pages, fileName) {
  state.pages = pages;
  state.current = 0;
  state.zoom = 1;
  state.history = [];
  state.selectedAnn = -1;
  state.selectedPage = -1;
  state.fileName = fileName || 'document.pdf';
  els['empty'].classList.add('hidden');
  els['stage'].classList.remove('hidden');
  els['docbar'].classList.remove('hidden');
  els['filename'].classList.remove('hidden');
  els['filename'].textContent = state.fileName;
  els['toolbar'].classList.remove('hidden');
  els['btn-pages'].disabled = false;
  els['btn-export'].disabled = false;
  updateUndoBtn();
  await renderPage('top');
}

async function openMain(file) {
  setLoading(true);
  try {
    var pages = await loadPdfFile(file);
    await applyOpenedDocument(pages, file.name);
    toast('已打开，共 ' + pages.length + ' 页');
  } catch (err) {
    toast(friendlyError(err), 4500);
  } finally {
    setLoading(false);
  }
}

// 打开/合并重入锁：确认按钮连点、change 重复触发时，后一次直接忽略，
// 避免同一批文件被处理两遍导致页面重复
var fileOpBusy = false;

// 多选打开：按清单顺序把所有文件合成一个文档；失败的逐个提示，其余照常打开
async function openPdfFiles(files) {
  if (fileOpBusy) return;
  fileOpBusy = true;
  try {
    await openPdfFilesInner(files);
  } finally {
    fileOpBusy = false;
  }
}

async function openPdfFilesInner(files) {
  if (files.length === 1) { await openMain(files[0]); return; }
  setLoading(true, '正在打开…');
  var allPages = [], okFiles = 0, failed = [], firstOkName = null, pageCounts = [];
  for (var i = 0; i < files.length; i++) {
    try {
      var pages = await loadPdfFile(files[i]);
      pageCounts.push(pages.length);
      allPages = allPages.concat(pages);
      if (!firstOkName) firstOkName = files[i].name;
      okFiles++;
    } catch (err) {
      failed.push((files[i].name || '文件') + '：' + friendlyError(err));
    }
  }
  if (!allPages.length) {
    // 全部失败：不改变当前文档
    setLoading(false);
    toast('都没打开成功：' + failed[0], 6000);
    return;
  }
  try {
    await applyOpenedDocument(allPages, firstOkName);
  } finally {
    setLoading(false);
  }
  if (failed.length) {
    toast('已打开 ' + okFiles + ' 个文件（共 ' + allPages.length + ' 页）；' +
      failed.length + ' 个失败：' + failed[0], 6000);
  } else {
    toast('已打开 ' + okFiles + ' 个文件，共 ' + allPages.length + ' 页（' +
      pageCounts.join(' + ') + ' 页）', 5000);
  }
}

/* 打开/合并都支持一次多选多个文件，操作前先出确认清单，
   避免在系统文件选择器里误选一串文件直接进来 */
var pendingMergeFiles = [];
var pendingFileMode = 'merge'; // 'open' 打开 | 'merge' 合并
var fileConfirmShowing = false; // 确认清单显示中，防止重复 change 覆盖清单导致勾选错位

function formatSize(bytes) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1048576) return (bytes / 1024).toFixed(0) + ' KB';
  return (bytes / 1048576).toFixed(1) + ' MB';
}

// 同一文件被系统选择器重复返回（name+size+lastModified 全同）时只留一份，
// 否则确认后会多出一份重复页；不同文件哪怕同名也保留
function dedupeFiles(files) {
  var seen = {}, out = [];
  files.forEach(function (f) {
    if (!f) return;
    var key = (f.name || '') + '|' + (f.size || 0) + '|' + (f.lastModified || 0);
    if (seen[key]) return;
    seen[key] = true;
    out.push(f);
  });
  return out;
}

function showFileConfirm(files, mode) {
  if (fileConfirmShowing) return; // 清单已在显示，忽略重复触发，避免覆盖用户勾选
  var deduped = dedupeFiles(files);
  if (deduped.length < files.length) toast('已去掉重复选择的文件');
  files = deduped;
  if (!files.length) return;
  fileConfirmShowing = true;
  pendingMergeFiles = files;
  pendingFileMode = mode;
  els['merge-title'].textContent = mode === 'open' ? '确认要打开的文件' : '确认要合并的文件';
  // iOS 多选有时会一次返回一串文件，数量写进提示里提醒逐个核对
  var countWarn = files.length > 1 ? '系统返回了 ' + files.length + ' 个文件，请逐个核对。' : '';
  els['merge-tip'].textContent = countWarn + (mode === 'open'
    ? '只勾选你真正想打开的，取消勾选的不会进来。多个文件会按下面的顺序合成一个文档打开。'
    : '只勾选你真正想合并的，取消勾选的不会进来。合并顺序就是下面的顺序。');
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
  var chosen = [], seenIdx = {};
  checks.forEach(function (c) {
    var idx = Number(c.dataset.idx);
    if (!c.checked || seenIdx[idx]) return;
    seenIdx[idx] = true;
    var f = pendingMergeFiles[idx];
    if (f) chosen.push(f);
  });
  return chosen;
}

function updateMergeCount() {
  var n = mergeCheckedFiles().length;
  els['merge-count'].textContent = '已选 ' + n + ' / ' + pendingMergeFiles.length + ' 个';
  els['btn-merge-confirm'].disabled = n === 0;
  if (pendingFileMode === 'open') {
    els['btn-merge-confirm'].textContent = n ? ('确定打开这 ' + n + ' 个文件') : '确定打开选中的文件';
  } else {
    els['btn-merge-confirm'].textContent = n ? ('合并这 ' + n + ' 个文件') : '合并选中的文件';
  }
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
  if (fileOpBusy) return;
  fileOpBusy = true;
  try {
    await mergePdfFilesInner(files);
  } finally {
    fileOpBusy = false;
  }
}

async function mergePdfFilesInner(files) {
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
    renderPage('scroll');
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
  var files = Array.prototype.slice.call(e.target.files || []);
  e.target.value = '';
  if (files.length && !fileOpBusy) showFileConfirm(files, 'open');
});
els['btn-merge'].addEventListener('click', function () { els['merge-input'].click(); });
els['merge-input'].addEventListener('change', function (e) {
  var files = Array.prototype.slice.call(e.target.files || []);
  e.target.value = '';
  if (files.length && !fileOpBusy) showFileConfirm(files, 'merge');
});
els['btn-merge-all'].addEventListener('click', function () { setAllMergeChecked(true); });
els['btn-merge-none'].addEventListener('click', function () { setAllMergeChecked(false); });
els['btn-merge-cancel'].addEventListener('click', function () {
  pendingMergeFiles = [];
  fileConfirmShowing = false;
  els['merge-list'].innerHTML = '';
  els['merge-modal'].classList.add('hidden');
});
els['btn-merge-confirm'].addEventListener('click', function () {
  // 防双击/重复触发：弹窗已关或正在处理文件时，后续点击一律忽略；
  // 先禁用按钮并清空清单，第二下连勾选都读不到
  if (fileOpBusy || els['merge-modal'].classList.contains('hidden')) return;
  var chosen = mergeCheckedFiles();
  var mode = pendingFileMode;
  pendingMergeFiles = [];
  fileConfirmShowing = false;
  els['merge-list'].innerHTML = '';
  els['btn-merge-confirm'].disabled = true;
  els['merge-modal'].classList.add('hidden');
  if (!chosen.length) return;
  if (mode === 'open') openPdfFiles(chosen);
  else mergePdfFiles(chosen);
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
  state.selectedPage = -1;
  buildToken++;
  if (pageObserver) { pageObserver.disconnect(); pageObserver = null; }
  pageViews = [];
  els['stage'].innerHTML = '';
  els['stage-wrap'].scrollTop = 0;
  els['stage-wrap'].scrollLeft = 0;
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

/* ---------- 拍照 / 图库扫描 ----------
   拍照打开后置摄像头；图库可一次多选，逐张进同一个预览确认。
   照片在本机做扫描增强（彩色/黑白/原图），不上传。最后生成 PDF：
   没打开文档时新建，正在编辑时追加到当前文档末尾。
   状态机：scanPages 已确认页；scanCurrentUrl 当前预览页；
   scanQueue 还没预览的图库文件；相机与图库可混排（图库批次里可再拍一张，
   预览里也可「从图库加」追加到队列）。 */
var scanPages = [];        // 已确认的扫描页（JPEG dataURL）
var scanPageMeta = [];     // 与 scanPages 平行：{source, galleryPos}，恢复当前页时还原来源/序号
var scanRawCanvas = null;  // 当前照片原图
var scanRotation = 0;
var scanMode = 'bw';       // 默认强黑白：纯白底、纯黑字，像专业扫描仪
var scanAutoCrop = true;   // 自动找纸边+透视拉正，默认开
var scanDewarp = true;     // 书页拉直（弯曲文字行校正成水平），默认开，与裁边开关独立
var scanManualQuad = null; // 手动裁边四角（归一化），优先于自动检测；新照片重置
var scanCurrentUrl = null;
var scanCurrentSource = null; // 当前页来源：'camera' | 'gallery' | null
var scanCurrentGalleryPos = 0; // 当前图库照片是本批第几张（1 起）；相机页为 0
var scanQueue = [];        // 待逐张预览的图库文件（File 数组，不含当前张）
var scanGalleryTotal = 0;  // 本批图库总数（含当前/已确认/已跳过；追加时累加）
var scanGallerySeen = 0;   // 已从队列取出的图库张数（含解码失败跳过的）
var scanPendingRestore = false; // 「再拍一张」已把当前页压入 scanPages，取消/失败时要弹回
var scanLoading = false;   // 正在解码一张照片，防止连点「下一张」跳过预览
var scanEpoch = 0;         // 批次代次：解码中途取消整批后，过期解码结果作废不重开弹窗
var scanLoadSeq = 0;       // 解码序号：只有最新一次解码能清 scanLoading
// 纸边检测缓存：同一张照片同一旋转角只检测一次，切换模式不重复算
var scanQuadCache = { raw: null, rotation: -1, quad: null };

function resetScanState() {
  scanEpoch++;
  scanPages = []; scanPageMeta = [];
  scanCurrentUrl = null; scanRawCanvas = null; scanManualQuad = null;
  scanCurrentSource = null; scanCurrentGalleryPos = 0;
  scanQueue = []; scanGalleryTotal = 0; scanGallerySeen = 0;
  scanPendingRestore = false;
}

// 取消整批：已确认页、当前页、图库队列全清，不生成 PDF
function cancelScan() {
  resetScanState();
  closeScanCropEditor();
  els['scan-modal'].classList.add('hidden');
  updateScanCount(); // 同步隐藏「下一张」，别留残留按钮状态
}

// 把当前预览页提交为已确认页（手动裁边编辑中先应用裁边）。
// scanRawCanvas 保留：随后取消拍照/图库全失败时还要弹回这一页继续调。
function commitCurrentScanPage() {
  if (scanCropDraft) {
    scanManualQuad = scanCropDraft;
    closeScanCropEditor();
    renderScanPreview();
  }
  if (!scanCurrentUrl) return false;
  scanPages.push(scanCurrentUrl);
  scanPageMeta.push({ source: scanCurrentSource, galleryPos: scanCurrentGalleryPos });
  scanCurrentUrl = null;
  return true;
}

// 把最后提交的一页弹回当前预览（取消拍照、拍照失败、图库剩余全失败时用），队列不受影响
function restoreLastScanPage() {
  if (!scanPages.length) return false;
  scanCurrentUrl = scanPages.pop();
  var meta = scanPageMeta.pop() || {};
  scanCurrentSource = meta.source || null;
  scanCurrentGalleryPos = meta.galleryPos || 0;
  scanPendingRestore = false;
  els['scan-preview'].src = scanCurrentUrl;
  updateScanCount();
  els['scan-modal'].classList.remove('hidden');
  return true;
}

function startScan() { // 拍照扫描（新一批）
  resetScanState();
  els['scan-source-modal'].classList.add('hidden');
  els['scan-input'].click();
}
function startGalleryScan() { // 从图库选照片（新一批，可多选）
  resetScanState();
  els['scan-source-modal'].classList.add('hidden');
  els['gallery-input'].click();
}
// 顶栏「扫描」先选来源；首页两个大按钮各自直达
els['btn-scan'].addEventListener('click', function () {
  els['scan-source-modal'].classList.remove('hidden');
});
els['btn-scan-empty'].addEventListener('click', startScan);
els['btn-gallery-empty'].addEventListener('click', startGalleryScan);
els['btn-scan-source-camera'].addEventListener('click', startScan);
els['btn-scan-source-gallery'].addEventListener('click', startGalleryScan);
// 预览里追加图库照片：只入队，不动当前页，点「下一张」逐张预览
els['btn-scan-gallery-add'].addEventListener('click', function () {
  if (scanLoading) return;
  els['gallery-input'].click();
});
els['btn-scan-retake'].addEventListener('click', function () {
  if (scanLoading) return;
  // 不提交当前页：拍到新照片才替换，取消拍照则当前页（图库或相机）原样保留
  els['scan-input'].click();
});
els['btn-scan-more'].addEventListener('click', function () {
  if (scanLoading) return;
  if (commitCurrentScanPage()) scanPendingRestore = true;
  els['scan-input'].click();
});
els['btn-scan-next'].addEventListener('click', async function () {
  if (scanLoading || !scanQueue.length) return;
  commitCurrentScanPage();
  await loadNextGalleryPhoto();
});
els['btn-scan-cancel'].addEventListener('click', cancelScan);
// 弹窗右上 ✕ 与点背景关闭也要取消整批（通用 data-close 只关弹窗，这里补清理）
var scanCloseBtn = els['scan-modal'].querySelector('.modal-close');
if (scanCloseBtn) scanCloseBtn.addEventListener('click', cancelScan);
els['scan-modal'].addEventListener('click', function (e) {
  if (e.target === els['scan-modal']) cancelScan();
});
els['btn-scan-rotate'].addEventListener('click', function () {
  closeScanCropEditor(); // 编辑中旋转会让角点坐标失效，先退出编辑
  scanRotation = (scanRotation + 90) % 360;
  if (scanManualQuad) {
    scanManualQuad = scanManualQuad.map(function (p) { return { x: 1 - p.y, y: p.x }; });
    scanManualQuad = [scanManualQuad[3], scanManualQuad[0], scanManualQuad[1], scanManualQuad[2]];
  }
  renderScanPreview();
});
els['btn-scan-crop'].addEventListener('click', function () {
  scanAutoCrop = !scanAutoCrop;
  renderScanPreview();
});
els['btn-scan-dewarp'].addEventListener('click', function () {
  scanDewarp = !scanDewarp;
  renderScanPreview();
});
document.querySelectorAll('.scan-mode').forEach(function (b) {
  b.addEventListener('click', function () {
    scanMode = b.dataset.scanMode;
    renderScanPreview();
  });
});

els['scan-input'].addEventListener('change', async function (e) {
  var file = e.target.files[0];
  e.target.value = '';
  if (!file) {
    // 取消拍照：「再拍一张」已提交的当前页弹回预览，图库队列原样保留；
    // 重拍取消时当前页还在，不用动；一张没有就结束
    if (scanPendingRestore) restoreLastScanPage();
    return;
  }
  var ok = await loadScanPhoto(file, 'camera', 0);
  if (ok === 'aborted') return; // 解码中途已取消整批，别再恢复/提示
  if (!ok) {
    toast(scanPhotoErrorText(file, false), 4500);
    if (scanPendingRestore) restoreLastScanPage(); // 回到提交前的那页，可继续下一张/完成
    else if (scanCurrentUrl) updateScanCount();   // 重拍失败：当前页还在预览里
    else resetScanState();                        // 第一张就失败：整批结束
  }
});

els['gallery-input'].addEventListener('change', async function (e) {
  var files = Array.prototype.slice.call(e.target.files || []);
  e.target.value = '';
  if (!files.length) return; // 取消选图：新一批什么都没开始；预览里追加则当前页/队列不动
  // 预览里「从图库加」时已有当前页/已确认页/队列，只入队；否则是新一批
  var appending = !!(scanCurrentUrl || scanPages.length || scanQueue.length);
  scanGalleryTotal += files.length;
  scanQueue = scanQueue.concat(files);
  if (appending) {
    updateScanCount();
    toast('已加入 ' + files.length + ' 张图库照片，点「下一张」逐张预览。', 3500);
    return;
  }
  await loadNextGalleryPhoto();
});

// 解码失败的友好提示，区分格式不支持（HEIC 等）与文件损坏
function isHeicFile(file) {
  var name = (file && file.name || '').toLowerCase();
  var type = (file && file.type || '').toLowerCase();
  return /\.(heic|heif)$/.test(name) || type === 'image/heic' || type === 'image/heif';
}
function scanPhotoErrorText(file, skipped) {
  var tail = skipped ? '，已跳过。' : '，换一张试试。';
  if (isHeicFile(file)) {
    return '这张是 HEIC/HEIF 格式，这个浏览器解不开' + tail +
      '可以先在相册里把它转成 JPG 再选。';
  }
  if (file && file.type && file.type.indexOf('image/') !== 0) {
    return '这个文件不是浏览器能打开的图片格式' + tail;
  }
  return '这张照片读不出来，可能是格式不支持或文件损坏' + tail;
}
function scanSkippedText(skipped) {
  var heic = skipped.some(isHeicFile);
  return '有 ' + skipped.length + ' 张照片格式不支持或读不出来，已跳过。' +
    (heic ? '其中 HEIC/HEIF 可以先在相册里转成 JPG 再选。' : '');
}

// 从队列取下一张图库照片进预览；解码失败自动跳过下一张。
// 剩余全失败：有已确认页就弹回上一张让用户完成生成；一张都没有则关弹窗结束整批。
async function loadNextGalleryPhoto() {
  var skipped = [];
  while (scanQueue.length) {
    var file = scanQueue.shift();
    scanGallerySeen++;
    var ok = await loadScanPhoto(file, 'gallery', scanGallerySeen);
    if (ok === 'aborted') return false; // 解码中途已取消整批
    if (ok) {
      if (skipped.length) toast(scanSkippedText(skipped), 5000);
      return true;
    }
    skipped.push(file);
  }
  if (skipped.length) {
    toast(scanSkippedText(skipped) +
      (scanPages.length ? '已回到上一张，可点「完成，生成 PDF」。' : '没有能打开的照片，请换 JPG/PNG 再试。'), 5500);
  }
  if (scanPages.length && !scanCurrentUrl) restoreLastScanPage();
  else if (!scanCurrentUrl) {
    resetScanState();
    els['scan-modal'].classList.add('hidden');
    updateScanCount();
  }
  return false;
}

// 解码一张照片（相机/图库共用）进预览。成功返回 true；失败返回 false 由调用方
// 决定跳过/恢复/结束，这里不弹提示。EXIF 方向用 imageOrientation:'from-image'，
// 老浏览器不支持该选项时回退普通解码。照片只在本机处理。
async function loadScanPhoto(file, source, galleryPos) {
  var epoch = scanEpoch;
  var loadId = ++scanLoadSeq;
  scanLoading = true;
  setLoading(true, '正在处理照片…');
  try {
    var bmp;
    try {
      bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
    } catch (err) {
      bmp = await createImageBitmap(file);
    }
    if (epoch !== scanEpoch) { // 解码期间取消了整批/开了新一批，这张作废
      if (bmp.close) bmp.close();
      return 'aborted';
    }
    var maxDim = 2400; // 小字书页需要更高分辨率，检测仍在小图上做
    var scale = Math.min(1, maxDim / Math.max(bmp.width, bmp.height));
    var raw = document.createElement('canvas');
    raw.width = Math.round(bmp.width * scale);
    raw.height = Math.round(bmp.height * scale);
    raw.getContext('2d').drawImage(bmp, 0, 0, raw.width, raw.height);
    if (bmp.close) bmp.close();
    // 解码成功才替换当前照片：失败时旧照片原样保留，才能弹回上一页继续调
    scanRawCanvas = raw;
    scanCurrentSource = source || 'camera';
    scanCurrentGalleryPos = galleryPos || 0;
    scanPendingRestore = false;
    scanRotation = 0;
    scanManualQuad = null; // 新照片重置手动裁边
    closeScanCropEditor();
    renderScanPreview();
    els['scan-modal'].classList.remove('hidden');
    return true;
  } catch (err) {
    return epoch !== scanEpoch ? 'aborted' : false;
  } finally {
    if (loadId === scanLoadSeq) {
      scanLoading = false;
      setLoading(false);
    }
  }
}

function updateScanCount() {
  var text;
  if (scanCurrentSource === 'gallery' && scanGalleryTotal > 1) {
    text = '图库照片 第 ' + scanCurrentGalleryPos + ' / ' + scanGalleryTotal +
      ' 张，已确认 ' + scanPages.length + ' 页。';
  } else if (scanCurrentSource === 'gallery') {
    text = '图库照片，已确认 ' + scanPages.length + ' 页，正在预览这一张。';
  } else if (scanGalleryTotal > 0) {
    // 混排：当前是相机照片，后面还有图库队列（或刚处理完图库批次）
    text = '已确认 ' + scanPages.length + ' 页，正在预览新的一页。';
  } else {
    text = '已拍 ' + scanPages.length + ' 页，正在预览新的一页。';
  }
  if (scanQueue.length) {
    text += '图库还剩 ' + scanQueue.length + ' 张待预览，点「下一张」继续；' +
      '直接点「完成，生成 PDF」只生成到当前这张，剩余的不要了。';
  }
  text += state.pages.length ? '完成后会追加到当前文档末尾。' : '完成后生成新的 PDF。';
  els['scan-count'].textContent = text;
  // 队列还有下一张才显示「下一张」主按钮；最后一张/单张/纯拍照只用「完成」
  els['scan-next-row'].classList.toggle('hidden', !scanQueue.length);
  els['btn-scan-next'].textContent = '下一张（图库还剩 ' + scanQueue.length + ' 张）';
  document.querySelectorAll('.scan-mode').forEach(function (b) {
    b.classList.toggle('active', b.dataset.scanMode === scanMode);
  });
  els['btn-scan-crop'].textContent = '自动裁边：' + (scanAutoCrop ? '开' : '关');
  els['btn-scan-crop'].classList.toggle('active', scanAutoCrop);
  els['btn-scan-manual'].textContent = scanManualQuad ? '手动裁边 ✓' : '手动裁边';
  els['btn-scan-manual'].classList.toggle('active', !!scanManualQuad);
  els['btn-scan-dewarp'].textContent = '书页拉直：' + (scanDewarp ? '开' : '关');
  els['btn-scan-dewarp'].classList.toggle('active', scanDewarp);
}

// 在缩小图（宽约 400）上检测纸边四角，检测不到返回 null 用整图。结果按照片+旋转角缓存。
function detectScanQuad(rotatedCanvas) {
  if (scanQuadCache.raw === scanRawCanvas && scanQuadCache.rotation === scanRotation) {
    return scanQuadCache.quad;
  }
  var quad = null;
  try {
    var smallW = Math.min(400, rotatedCanvas.width);
    var smallH = Math.max(2, Math.round(rotatedCanvas.height * smallW / rotatedCanvas.width));
    var small = document.createElement('canvas');
    small.width = smallW;
    small.height = smallH;
    var sctx = small.getContext('2d');
    sctx.drawImage(rotatedCanvas, 0, 0, smallW, smallH);
    var pixels = sctx.getImageData(0, 0, smallW, smallH).data;
    var gray = new Float32Array(smallW * smallH);
    for (var i = 0; i < gray.length; i++) {
      var j = i * 4;
      var lum = 0.299 * pixels[j] + 0.587 * pixels[j + 1] + 0.114 * pixels[j + 2];
      // 纸面接近中性白；取亮度与三通道最小值的平均，压低红封面、黄地板等彩色背景
      gray[i] = (lum + Math.min(pixels[j], pixels[j + 1], pixels[j + 2])) / 2;
    }
    quad = PdfCore.detectDocumentQuad(gray, smallW, smallH);
  } catch (err) {
    quad = null; // 检测出任何问题都退回整图，不影响扫描
  }
  scanQuadCache = { raw: scanRawCanvas, rotation: scanRotation, quad: quad };
  return quad;
}

// 当前照片按 scanRotation 旋转后的整图画布（裁边坐标都以它为基准）
function rotatedScanCanvas() {
  var src = scanRawCanvas;
  var swap = scanRotation === 90 || scanRotation === 270;
  var canvas = document.createElement('canvas');
  canvas.width = swap ? src.height : src.width;
  canvas.height = swap ? src.width : src.height;
  var ctx = canvas.getContext('2d');
  ctx.translate(canvas.width / 2, canvas.height / 2);
  ctx.rotate(scanRotation * Math.PI / 180);
  ctx.drawImage(src, -src.width / 2, -src.height / 2);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  return canvas;
}

function renderScanPreview() {
  if (!scanRawCanvas) return;
  var canvas = rotatedScanCanvas();
  var ctx = canvas.getContext('2d');
  // 裁边与增强相互独立：原图模式也裁边拉正。手动四角优先于自动检测，
  // 都没有（或检测失败）就用整图。
  var quad = scanManualQuad || (scanAutoCrop ? detectScanQuad(canvas) : null);
  if (quad) {
    try {
      var imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
      var warped = PdfCore.warpPerspective(imgData.data, canvas.width, canvas.height, quad);
      if (warped) {
        var warpCanvas = document.createElement('canvas');
        warpCanvas.width = warped.width;
        warpCanvas.height = warped.height;
        warpCanvas.getContext('2d').putImageData(
          new ImageData(warped.data, warped.width, warped.height), 0, 0);
        canvas = warpCanvas;
        ctx = canvas.getContext('2d');
      }
    } catch (err) { /* 拉正失败就用整图 */ }
  }
  // 书页拉直：裁边拉正后、增强前应用，原图模式也拉直；平坦/非文字页内部会自动放弃
  if (scanDewarp) {
    try {
      var dwImg = ctx.getImageData(0, 0, canvas.width, canvas.height);
      var straight = PdfCore.dewarpPage(dwImg.data, canvas.width, canvas.height);
      if (straight !== dwImg.data) {
        ctx.putImageData(new ImageData(straight, canvas.width, canvas.height), 0, 0);
      }
    } catch (err) { /* 拉直失败就用原图继续 */ }
  }
  if (scanMode !== 'original') enhanceScan(ctx, canvas.width, canvas.height, scanMode);
  scanCurrentUrl = canvas.toDataURL('image/jpeg', 0.92);
  els['scan-preview'].src = scanCurrentUrl;
  updateScanCount();
}

// 扫描增强：文档扫描算法，去褶皱阴影、背景纯白、字迹压深（见 pdf-core）。
function enhanceScan(ctx, w, h, mode) {
  var img = ctx.getImageData(0, 0, w, h);
  PdfCore.enhanceScanPixels(img.data, w, h, mode);
  ctx.putImageData(img, 0, 0);
}

/* ---------- 手动裁边 ----------
   自动找边失败或找得不准时兜底：在整图上拖四个角点对准纸边，
   完成后按四角透视拉正（复用 warpPerspective），手动结果优先于自动。 */
var scanCropDraft = null; // 编辑中的四角（归一化，左上/右上/右下/左下）

function drawScanCropDraft() {
  if (!scanCropDraft) return;
  els['scan-crop-poly'].setAttribute('points', scanCropDraft.map(function (p) {
    return (p.x * 100).toFixed(2) + ',' + (p.y * 100).toFixed(2);
  }).join(' '));
  document.querySelectorAll('.scan-crop-handle').forEach(function (hd) {
    var p = scanCropDraft[Number(hd.dataset.corner)];
    hd.style.left = (p.x * 100) + '%';
    hd.style.top = (p.y * 100) + '%';
  });
}

function openScanCropEditor() {
  if (!scanRawCanvas) return;
  var canvas = rotatedScanCanvas();
  // 初始四角：已有手动结果 > 自动检测结果 > 内缩矩形
  var initial = scanManualQuad || detectScanQuad(canvas) || [
    { x: 0.08, y: 0.08 }, { x: 0.92, y: 0.08 },
    { x: 0.92, y: 0.92 }, { x: 0.08, y: 0.92 }
  ];
  scanCropDraft = initial.map(function (p) { return { x: p.x, y: p.y }; });
  els['scan-crop-img'].src = canvas.toDataURL('image/jpeg', 0.85);
  els['scan-preview'].classList.add('hidden');
  els['scan-crop-editor'].classList.remove('hidden');
  drawScanCropDraft();
}

function closeScanCropEditor() {
  scanCropDraft = null;
  els['scan-crop-editor'].classList.add('hidden');
  els['scan-preview'].classList.remove('hidden');
}

els['btn-scan-manual'].addEventListener('click', openScanCropEditor);
els['btn-scan-crop-cancel'].addEventListener('click', closeScanCropEditor);
els['btn-scan-crop-done'].addEventListener('click', function () {
  if (scanCropDraft) scanManualQuad = scanCropDraft;
  closeScanCropEditor();
  renderScanPreview();
});
els['btn-scan-crop-clear'].addEventListener('click', function () {
  scanManualQuad = null;
  closeScanCropEditor();
  renderScanPreview();
});

// 角点拖动：pointer 事件统一处理触摸/鼠标，setPointerCapture 保证拖出角点也不丢
document.querySelectorAll('.scan-crop-handle').forEach(function (hd) {
  hd.addEventListener('pointerdown', function (e) {
    if (!scanCropDraft) return;
    e.preventDefault();
    var corner = Number(hd.dataset.corner);
    try { hd.setPointerCapture(e.pointerId); } catch (err) { /* 老浏览器忽略 */ }
    function onMove(ev) {
      var rect = els['scan-crop-stage'].getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      var x = (ev.clientX - rect.left) / rect.width;
      var y = (ev.clientY - rect.top) / rect.height;
      scanCropDraft[corner] = {
        x: Math.max(0, Math.min(1, x)),
        y: Math.max(0, Math.min(1, y))
      };
      drawScanCropDraft();
    }
    function onUp() {
      hd.removeEventListener('pointermove', onMove);
      hd.removeEventListener('pointerup', onUp);
      hd.removeEventListener('pointercancel', onUp);
    }
    hd.addEventListener('pointermove', onMove);
    hd.addEventListener('pointerup', onUp);
    hd.addEventListener('pointercancel', onUp);
  });
});

els['btn-scan-done'].addEventListener('click', async function () {
  if (scanLoading) return;
  if (scanCropDraft) { // 还在手动裁边编辑中就点完成：先应用裁边再生成
    scanManualQuad = scanCropDraft;
    closeScanCropEditor();
    renderScanPreview();
  }
  // 只用已确认页 + 当前页；图库队列剩余的直接丢弃（中途完成）
  var pages = scanPages.slice();
  if (scanCurrentUrl) pages.push(scanCurrentUrl);
  if (!pages.length) return;
  resetScanState();
  closeScanCropEditor();
  els['scan-modal'].classList.add('hidden');
  updateScanCount();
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

/* ---------- 渲染：单页 / 上下滚动 ----------
   两种模式共用同一套页盒子：每页一个 .page-box（data-idx 为页序），
   内含自己的 pdf/ink canvas、批注层和橡皮光标。
   单页模式只建当前页一个盒子；上下模式所有页竖排，懒渲染。 */
function currentPage() { return state.pages[state.current]; }

var pageViews = [];      // 当前 DOM 里的页盒子：{idx, el, pdf, ink, annLayer, cursor, placeholder, aspect, rendered, rendering}
var pageObserver = null; // 上下模式懒渲染观察器
var buildToken = 0;      // 重建代次，作废过期的异步构建

function isVertical() { return state.viewMode === 'vertical'; }
function viewForIdx(idx) {
  for (var i = 0; i < pageViews.length; i++) if (pageViews[i].idx === idx) return pageViews[i];
  return null;
}

function updateDocbar() {
  els['page-indicator'].textContent = state.pages.length
    ? (state.current + 1) + ' / ' + state.pages.length : '– / –';
  els['zoom-label'].textContent = Math.round(state.zoom * 100) + '%';
  els['btn-prev'].disabled = state.current === 0;
  els['btn-next'].disabled = state.current >= state.pages.length - 1;
  // 按钮文字是“点它会切到哪种模式”
  els['btn-viewmode'].textContent = isVertical() ? '单页' : '上下';
  els['btn-viewmode'].title = isVertical() ? '切换到单页翻页' : '切换到上下滚动';
}

els['btn-viewmode'].addEventListener('click', function () {
  state.viewMode = isVertical() ? 'single' : 'vertical';
  try { localStorage.setItem('pdf-editor-viewmode', state.viewMode); } catch (e) {}
  renderPage('current');
  toast(isVertical() ? '上下滚动：滑动连续看' : '单页模式');
});

function makePageBox(idx) {
  var el = document.createElement('div');
  el.className = 'page-box';
  el.dataset.idx = idx;
  var pdf = document.createElement('canvas'); pdf.className = 'pdf-canvas';
  var ink = document.createElement('canvas'); ink.className = 'ink-canvas';
  var annLayer = document.createElement('div'); annLayer.className = 'ann-layer';
  var placeholder = document.createElement('div');
  placeholder.className = 'page-placeholder';
  placeholder.textContent = '第 ' + (idx + 1) + ' 页';
  var cursor = document.createElement('div'); cursor.className = 'eraser-cursor hidden';
  el.appendChild(pdf); el.appendChild(ink); el.appendChild(annLayer);
  el.appendChild(placeholder); el.appendChild(cursor);
  var view = {
    idx: idx, el: el, pdf: pdf, ink: ink, annLayer: annLayer,
    cursor: cursor, placeholder: placeholder,
    aspect: 0.707, rendered: false, rendering: false
  };
  el.addEventListener('pointerdown', function (e) { onPagePointerDown(e, view); });
  el.addEventListener('pointermove', function (e) { onPagePointerMove(e, view); });
  el.addEventListener('pointerup', function (e) { endDrag(e); });
  el.addEventListener('pointercancel', function (e) { endDrag(e); });
  return view;
}

// 按实际宽高比给盒子占位，避免懒渲染时页面跳动
function sizePageBox(view, aspect) {
  view.aspect = aspect;
  if (view.idx === state.current) state.displayAspect = aspect;
  var wrapW = els['stage-wrap'].clientWidth - 16;
  var cssW = Math.min(wrapW, 760) * state.zoom;
  var cssH = cssW / aspect;
  view.cssW = cssW; view.cssH = cssH;
  view.el.style.width = cssW + 'px';
  view.el.style.height = cssH + 'px';
  view.pdf.style.width = cssW + 'px';
  view.pdf.style.height = cssH + 'px';
  var dpr = Math.min(window.devicePixelRatio || 1, 2);
  if (cssW * dpr > 3200) dpr = 3200 / cssW;
  view.dpr = dpr;
  view.ink.width = Math.round(cssW * dpr);
  view.ink.height = Math.round(cssH * dpr);
  view.ink.style.width = cssW + 'px';
  view.ink.style.height = cssH + 'px';
}

async function pageAspect(spec) {
  if (spec._aspect) return spec._aspect;
  var page = await state.sources[spec.docId].pdfjs.getPage(spec.pageIndex + 1);
  var rotation = ((page.rotate + spec.rotation) % 360 + 360) % 360;
  var vp = page.getViewport({ scale: 1, rotation: rotation });
  spec._aspect = vp.width / vp.height;
  return spec._aspect;
}

async function renderView(view) {
  if (view.rendered || view.rendering) return;
  var spec = state.pages[view.idx];
  if (!spec) return;
  view.rendering = true;
  try {
    var page = await state.sources[spec.docId].pdfjs.getPage(spec.pageIndex + 1);
    var rotation = ((page.rotate + spec.rotation) % 360 + 360) % 360;
    var base = page.getViewport({ scale: 1, rotation: rotation });
    spec._aspect = base.width / base.height;
    sizePageBox(view, spec._aspect);
    var scale = view.cssW / base.width;
    var viewport = page.getViewport({ scale: scale * view.dpr, rotation: rotation });
    view.pdf.width = Math.floor(viewport.width);
    view.pdf.height = Math.floor(viewport.height);
    await page.render({ canvasContext: view.pdf.getContext('2d'), viewport: viewport }).promise;
    view.rendered = true;
    view.placeholder.classList.add('hidden');
    drawInk(view);
    buildAnnLayer(view);
  } catch (err) {
    // 渲染失败不阻塞，滚回来时观察器会再试
  } finally {
    view.rendering = false;
  }
}

function scrollToPage(idx, smooth) {
  var view = viewForIdx(idx);
  if (!view) return;
  els['stage-wrap'].scrollTo({
    top: Math.max(0, view.el.offsetTop - 10),
    left: els['stage-wrap'].scrollLeft,
    behavior: smooth ? 'smooth' : 'auto'
  });
}

function gotoPage(idx) {
  if (idx < 0 || idx >= state.pages.length) return;
  state.current = idx;
  state.selectedAnn = -1;
  state.selectedPage = -1;
  updateDocbar();
  if (isVertical()) {
    var view = viewForIdx(idx);
    if (view) { renderView(view); scrollToPage(idx, true); buildAnnLayer(); }
    else renderPage('current');
  } else {
    renderPage();
  }
}

// anchor: 'top' 回顶部（打开新文档）/ 'current' 定位到当前页 / 'scroll' 保持滚动位置
async function renderPage(anchor) {
  if (!state.pages.length) return;
  if (state.current >= state.pages.length) state.current = state.pages.length - 1;
  if (state.current < 0) state.current = 0;
  updateDocbar();
  var token = ++buildToken;
  var savedScroll = els['stage-wrap'].scrollTop;
  var savedScrollLeft = els['stage-wrap'].scrollLeft;
  if (pageObserver) { pageObserver.disconnect(); pageObserver = null; }
  els['stage'].innerHTML = '';
  pageViews = [];

  if (!isVertical()) {
    var view = makePageBox(state.current);
    pageViews = [view];
    els['stage'].appendChild(view.el);
    els['stage-wrap'].scrollTop = anchor === 'top' ? 0 : savedScroll;
    els['stage-wrap'].scrollLeft = anchor === 'top' ? 0 : savedScrollLeft;
    await renderView(view);
    return;
  }

  // 上下模式：先拿齐每页宽高比再建盒子占位，滚动位置才稳
  var pagesSnapshot = state.pages.slice();
  var aspects = await Promise.all(pagesSnapshot.map(function (spec) {
    return pageAspect(spec).catch(function () { return 0.707; });
  }));
  if (token !== buildToken) return; // 构建期间又重建了，作废这一轮
  // 追加前再清一次舞台：并发的另一轮若已追加过盒子，这里保证不叠加出重复页
  if (pageObserver) { pageObserver.disconnect(); pageObserver = null; }
  els['stage'].innerHTML = '';
  pageViews = [];
  pageObserver = new IntersectionObserver(function (entries) {
    entries.forEach(function (en) {
      if (en.isIntersecting) {
        var v = viewForIdx(+en.target.dataset.idx);
        if (v) renderView(v);
      }
    });
  }, { root: els['stage-wrap'], rootMargin: '700px 0px' });
  pagesSnapshot.forEach(function (spec, idx) {
    if (token !== buildToken) return;
    var v = makePageBox(idx);
    sizePageBox(v, aspects[idx]);
    pageViews.push(v);
    els['stage'].appendChild(v.el);
    drawInk(v);        // 批注先画出来，PDF 内容懒渲染跟上
    buildAnnLayer(v);
    pageObserver.observe(v.el);
  });
  if (anchor === 'top') { els['stage-wrap'].scrollTop = 0; els['stage-wrap'].scrollLeft = 0; }
  else if (anchor === 'scroll') {
    els['stage-wrap'].scrollTop = savedScroll;
    els['stage-wrap'].scrollLeft = savedScrollLeft;
  } else scrollToPage(state.current, false);
  var cur = viewForIdx(state.current);
  if (cur) renderView(cur);
  updateDocbar();
}

/* ---------- 缩放（按钮 / 双指捏合 / 双击共用） ---------- */
// 找 client 坐标下的锚点：所在页（不在页上取最近页）+ 页内比例 + 视口内位置
function anchorAtClient(clientX, clientY) {
  var wrapRect = els['stage-wrap'].getBoundingClientRect();
  var best = null, bestDist = Infinity;
  pageViews.forEach(function (view) {
    var r = view.el.getBoundingClientRect();
    var dx = clientX < r.left ? r.left - clientX : (clientX > r.right ? clientX - r.right : 0);
    var dy = clientY < r.top ? r.top - clientY : (clientY > r.bottom ? clientY - r.bottom : 0);
    var dist = dx * dx + dy * dy;
    if (dist < bestDist) {
      bestDist = dist;
      best = {
        view: view,
        u: r.width ? Math.min(1, Math.max(0, (clientX - r.left) / r.width)) : 0.5,
        v: r.height ? Math.min(1, Math.max(0, (clientY - r.top) / r.height)) : 0.5,
        mx: clientX - wrapRect.left,
        my: clientY - wrapRect.top
      };
    }
  });
  return best;
}

// 提交新 zoom：原地改页盒子尺寸（不重建 DOM、不闪），锚点内容保持在原视口位置，
// 可见页按新尺寸清晰重渲染，远处页等滚到附近由观察器渲染。
function applyZoom(newZoom, anchor) {
  newZoom = PdfCore.clampZoom(newZoom);
  var changed = Math.abs(newZoom - state.zoom) > 0.001;
  state.zoom = newZoom;
  updateDocbar();
  if (!pageViews.length) return;
  if (changed) {
    pageViews.forEach(function (view) {
      sizePageBox(view, view.aspect);
      view.rendered = false;
      drawInk(view);
      buildAnnLayer(view);
    });
  }
  if (anchor && anchor.view && pageViews.indexOf(anchor.view) !== -1) {
    els['stage-wrap'].scrollLeft = PdfCore.anchoredScroll(
      anchor.view.el.offsetLeft, anchor.view.cssW, anchor.u, anchor.mx);
    els['stage-wrap'].scrollTop = PdfCore.anchoredScroll(
      anchor.view.el.offsetTop, anchor.view.cssH, anchor.v, anchor.my);
  }
  if (changed) {
    var wrapRect = els['stage-wrap'].getBoundingClientRect();
    pageViews.forEach(function (view) {
      var r = view.el.getBoundingClientRect();
      if (r.bottom > wrapRect.top - 700 && r.top < wrapRect.bottom + 700) renderView(view);
    });
  }
}

function viewportCenterAnchor() {
  var r = els['stage-wrap'].getBoundingClientRect();
  return anchorAtClient(r.left + r.width / 2, r.top + r.height / 2);
}

function drawInk(view, previewStroke) {
  if (!view) view = viewForIdx(state.current);
  if (!view) return;
  var ink = view.ink;
  var ctx = ink.getContext('2d');
  ctx.clearRect(0, 0, ink.width, ink.height);
  var spec = state.pages[view.idx];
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

// 批注元素定位：buildAnnLayer 与拖动中直接改样式共用同一公式
function positionAnnEl(el, ann) {
  el.style.left = (ann.u * 100) + '%';
  el.style.top = (ann.v * 100) + '%';
  el.style.width = (ann.wFrac * 100) + '%';
  el.style.height = (ann.hFrac * 100) + '%';
}

// 只切换选中态（虚线框/删除按钮/缩放手柄靠 .selected 显示），不重建 DOM。
// iOS Safari 上手指下的元素被移除会丢 pointer 事件，拖动全程不能换节点。
function refreshAnnSelection() {
  pageViews.forEach(function (view) {
    Array.prototype.forEach.call(view.annLayer.children, function (el) {
      var selected = +el.dataset.idx === state.selectedAnn && view.idx === state.selectedPage;
      el.classList.toggle('selected', selected);
    });
  });
}

// 不传 view 时重建所有页的批注层（切换工具/清除选中时用）
function buildAnnLayer(view) {
  if (!view) { pageViews.forEach(buildAnnLayer); return; }
  var layer = view.annLayer;
  layer.innerHTML = '';
  var spec = state.pages[view.idx];
  if (!spec) return;
  spec.annotations.forEach(function (ann, idx) {
    if (ann.type !== 'image') return;
    var div = document.createElement('div');
    var selected = idx === state.selectedAnn && view.idx === state.selectedPage;
    div.className = 'ann-img' + (selected ? ' selected' : '');
    positionAnnEl(div, ann);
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

els['btn-prev'].addEventListener('click', function () { gotoPage(state.current - 1); });
els['btn-next'].addEventListener('click', function () { gotoPage(state.current + 1); });
els['btn-zoom-in'].addEventListener('click', function () {
  applyZoom(+(state.zoom + 0.25).toFixed(2), viewportCenterAnchor());
});
els['btn-zoom-out'].addEventListener('click', function () {
  applyZoom(+(state.zoom - 0.25).toFixed(2), viewportCenterAnchor());
});
var resizeTimer = null;
var lastStageW = 0;
window.addEventListener('resize', function () {
  // 手机地址栏伸缩只改高度，不重建，免得上下滚动被打断
  if (Math.abs(els['stage-wrap'].clientWidth - lastStageW) < 2) return;
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(function () {
    lastStageW = els['stage-wrap'].clientWidth;
    if (state.pages.length) renderPage('current');
  }, 250);
});

// 上下模式：页码指示跟随滚动（当前最靠上的可见页）
var scrollTicking = false;
els['stage-wrap'].addEventListener('scroll', function () {
  if (!isVertical() || !pageViews.length || scrollTicking) return;
  scrollTicking = true;
  requestAnimationFrame(function () {
    scrollTicking = false;
    var threshold = els['stage-wrap'].scrollTop + 80;
    var idx = 0;
    pageViews.forEach(function (v) { if (v.el.offsetTop <= threshold) idx = v.idx; });
    if (idx !== state.current) {
      state.current = idx;
      var v = viewForIdx(idx);
      if (v) state.displayAspect = v.aspect;
    }
    updateDocbar();
  });
}, { passive: true });

document.body.dataset.tool = state.tool;
updateDocbar();

/* ---------- 工具栏 ---------- */
function setTool(tool) {
  state.tool = tool;
  document.body.dataset.tool = tool;
  document.querySelectorAll('#toolbar .tool[data-tool]').forEach(function (b) {
    b.classList.toggle('active', b.dataset.tool === tool);
  });
  var showOpts = tool === 'pen' || tool === 'highlight' || tool === 'eraser';
  els['tool-options'].classList.toggle('hidden', !showOpts);
  els['color-row'].classList.toggle('hidden', tool === 'eraser');
  els['width-label'].textContent = tool === 'eraser' ? '橡皮大小' : '粗细';
  els['width-range'].value = tool === 'eraser' ? state.eraserLevel : state.widthLevel;
  updateSizePreview();
  if (tool !== 'eraser') pageViews.forEach(function (v) { v.cursor.classList.add('hidden'); });
  if (tool === 'pen' || tool === 'highlight') buildColorRow();
  if (tool !== 'select') { state.selectedAnn = -1; state.selectedPage = -1; buildAnnLayer(); }
}
document.querySelectorAll('#toolbar .tool[data-tool]').forEach(function (b) {
  b.addEventListener('click', function () { setTool(b.dataset.tool); });
});


// 自定义颜色：点彩虹圆圈打开应用内自制选色盘（系统原生盘没有确定按钮，保存色也删不掉）
function customColorSwatch(initialColor, onPick) {
  var b = document.createElement('button');
  b.className = 'swatch custom-swatch';
  b.title = '自定义颜色';
  b.setAttribute('aria-label', '自定义颜色');
  b.addEventListener('click', function () { openColorPicker(initialColor, onPick); });
  return b;
}

/* ---------- 自制选色盘 ---------- */
var SAVED_COLORS_KEY = 'pdf-editor-saved-colors';
var SAVED_COLORS_MAX = 24;
var colorPick = { h: 0, s: 1, v: 1, onPick: null };
var colorDeleteMode = false;

function loadSavedColors() {
  try {
    var arr = JSON.parse(localStorage.getItem(SAVED_COLORS_KEY) || '[]');
    if (!Array.isArray(arr)) return [];
    var seen = {}, out = [];
    arr.forEach(function (c) {
      var hex = PdfCore.normalizeHex(c);
      if (hex && !seen[hex] && out.length < SAVED_COLORS_MAX) { seen[hex] = 1; out.push(hex); }
    });
    return out;
  } catch (e) { return []; }
}
var savedColors = loadSavedColors();
function persistSavedColors() {
  try { localStorage.setItem(SAVED_COLORS_KEY, JSON.stringify(savedColors)); } catch (e) { /* 存不下就算了 */ }
}
function pickerHex() { return PdfCore.hsvToHex(colorPick.h, colorPick.s, colorPick.v); }

function openColorPicker(initialColor, onPick) {
  var hsv = PdfCore.hexToHsv(PdfCore.normalizeHex(initialColor) || '#1b2a5e');
  // 灰/黑/白的色相无意义，保留上次色相，拖动时不跳色
  if (hsv.s > 0.01 && hsv.v > 0.01) colorPick.h = hsv.h;
  colorPick.s = hsv.s; colorPick.v = hsv.v;
  colorPick.onPick = onPick;
  colorDeleteMode = false;
  renderColorPicker();
  renderSavedColors();
  els['color-modal'].classList.remove('hidden');
}
function closeColorPicker() {
  els['color-modal'].classList.add('hidden');
  colorPick.onPick = null;
  colorDeleteMode = false;
}
function renderColorPicker() {
  var hueHex = PdfCore.hsvToHex(colorPick.h, 1, 1);
  els['color-sv'].style.background =
    'linear-gradient(to top, #000, rgba(0,0,0,0)), linear-gradient(to right, #fff, ' + hueHex + ')';
  els['color-sv-thumb'].style.left = (colorPick.s * 100) + '%';
  els['color-sv-thumb'].style.top = ((1 - colorPick.v) * 100) + '%';
  els['color-sv-thumb'].style.background = pickerHex();
  els['color-hue'].value = Math.round(colorPick.h);
  els['color-preview'].style.background = pickerHex();
  els['color-hex'].textContent = pickerHex();
  renderSavedActive();
}
function renderSavedActive() {
  var hex = pickerHex();
  els['color-saved'].querySelectorAll('.saved-color .swatch').forEach(function (b) {
    b.classList.toggle('active', b.dataset.color === hex);
  });
}
function renderSavedColors() {
  var wrap = els['color-saved'];
  wrap.innerHTML = '';
  wrap.classList.toggle('deleting', colorDeleteMode);
  els['btn-color-manage'].textContent = colorDeleteMode ? '完成' : '管理';
  els['btn-color-manage'].style.visibility = savedColors.length ? 'visible' : 'hidden';
  if (!savedColors.length) {
    var empty = document.createElement('span');
    empty.className = 'color-saved-empty';
    empty.textContent = '还没有保存的颜色，挑好后点上面的「＋ 保存」。';
    wrap.appendChild(empty);
    return;
  }
  savedColors.forEach(function (hex) {
    var item = document.createElement('div');
    item.className = 'saved-color';
    var b = document.createElement('button');
    b.className = 'swatch';
    b.style.background = hex;
    b.dataset.color = hex;
    b.setAttribute('aria-label', '我的颜色 ' + hex);
    var longPressed = false, timer = null;
    b.addEventListener('pointerdown', function () {
      longPressed = false;
      timer = setTimeout(function () {
        longPressed = true;
        if (!colorDeleteMode) { colorDeleteMode = true; renderSavedColors(); }
      }, 550);
    });
    ['pointerup', 'pointerleave', 'pointercancel'].forEach(function (ev) {
      b.addEventListener(ev, function () { if (timer) { clearTimeout(timer); timer = null; } });
    });
    b.addEventListener('click', function () {
      if (longPressed) { longPressed = false; return; } // 长按进删除态，这次点击不选色
      if (colorDeleteMode) return;
      var hsv = PdfCore.hexToHsv(hex);
      if (hsv.s > 0.01 && hsv.v > 0.01) colorPick.h = hsv.h;
      colorPick.s = hsv.s; colorPick.v = hsv.v;
      renderColorPicker();
    });
    var del = document.createElement('button');
    del.className = 'saved-del';
    del.textContent = '×';
    del.setAttribute('aria-label', '删除颜色 ' + hex);
    del.addEventListener('click', function () {
      savedColors = savedColors.filter(function (c) { return c !== hex; });
      persistSavedColors();
      if (!savedColors.length) colorDeleteMode = false;
      renderSavedColors();
      toast('已删除这个颜色');
    });
    item.appendChild(b);
    item.appendChild(del);
    wrap.appendChild(item);
  });
  renderSavedActive();
}

// SV 取色区拖动
(function () {
  var dragging = false;
  function pickFromEvent(e) {
    var rect = els['color-sv'].getBoundingClientRect();
    var x = (e.clientX - rect.left) / rect.width;
    var y = (e.clientY - rect.top) / rect.height;
    colorPick.s = Math.max(0, Math.min(1, x));
    colorPick.v = Math.max(0, Math.min(1, 1 - y));
    renderColorPicker();
  }
  els['color-sv'].addEventListener('pointerdown', function (e) {
    dragging = true;
    try { els['color-sv'].setPointerCapture(e.pointerId); } catch (err) { /* 忽略 */ }
    pickFromEvent(e);
    e.preventDefault();
  });
  els['color-sv'].addEventListener('pointermove', function (e) { if (dragging) pickFromEvent(e); });
  ['pointerup', 'pointercancel'].forEach(function (ev) {
    els['color-sv'].addEventListener(ev, function () { dragging = false; });
  });
})();
els['color-hue'].addEventListener('input', function (e) {
  colorPick.h = +e.target.value;
  renderColorPicker();
});
els['btn-color-save'].addEventListener('click', function () {
  var hex = pickerHex();
  if (savedColors.indexOf(hex) >= 0) { toast('这个颜色已经保存过了'); return; }
  if (savedColors.length >= SAVED_COLORS_MAX) { toast('我的颜色最多保存 ' + SAVED_COLORS_MAX + ' 个，先删掉一些吧'); return; }
  savedColors.unshift(hex);
  persistSavedColors();
  renderSavedColors();
  toast('已保存到我的颜色');
});
els['btn-color-manage'].addEventListener('click', function () {
  colorDeleteMode = !colorDeleteMode;
  renderSavedColors();
});
els['btn-color-confirm'].addEventListener('click', function () {
  var onPick = colorPick.onPick, hex = pickerHex();
  closeColorPicker();
  if (onPick) onPick(hex); // 只有点确定才应用
});
els['btn-color-cancel'].addEventListener('click', closeColorPicker);
els['btn-color-close'].addEventListener('click', closeColorPicker);
els['color-modal'].addEventListener('click', function (e) {
  if (e.target === els['color-modal']) closeColorPicker(); // 点空白处取消
});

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
  els['color-row'].appendChild(customColorSwatch(current, function (c) {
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
function showEraserCursor(view, u, v) {
  var r = eraserRadius();
  var cur = view.cursor;
  cur.style.left = (u * 100) + '%';
  cur.style.top = (v * 100) + '%';
  cur.style.width = (2 * r / view.aspect * 100) + '%';
  cur.style.height = (2 * r * 100) + '%';
  cur.classList.remove('hidden');
}
function strokeWidthFrac() {
  var base = state.tool === 'highlight' ? 0.016 : 0.0022;
  return base * state.widthLevel;
}

/* ---------- 页面上的指针操作 ----------
   每个页盒子各绑一套，批注作用在手指所在的那一页（view.idx）。
   单指：移动工具拖页面平移（拖文字/签名仍是移动批注），画笔/橡皮绘画；
   双指：任意工具捏合缩放，第二指落下时取消并回滚正在进行的单指操作。 */
var drag = null; // {mode:'draw'|'erase'|'move'|'resize'|'pan', view, pageIdx, pointerId, ...}
var activePointers = {};   // pointerId -> {x, y, pointerType}
var ignoredPointers = {};  // 捏合结束后还按着的那根手指，抬起前不触发任何操作
var pinch = null;          // 双指捏合状态
var lastTap = null;        // 双击缩放判定
var panInertiaFrame = null;

function stopPanInertia() {
  if (panInertiaFrame) { cancelAnimationFrame(panInertiaFrame); panInertiaFrame = null; }
}

// 松手后的惯性滑动：手动平移也要有原生滚动的手感
function startPanInertia(vx, vy) {
  stopPanInertia();
  var last = performance.now();
  var step = function (now) {
    var dt = Math.min(50, now - last);
    last = now;
    var wrap = els['stage-wrap'];
    wrap.scrollLeft -= vx * dt;
    wrap.scrollTop -= vy * dt;
    var decay = Math.exp(-dt / 220);
    vx *= decay; vy *= decay;
    if (Math.hypot(vx, vy) > 0.02) panInertiaFrame = requestAnimationFrame(step);
    else panInertiaFrame = null;
  };
  panInertiaFrame = requestAnimationFrame(step);
}

function registerPointer(e) {
  activePointers[e.pointerId] = { x: e.clientX, y: e.clientY, pointerType: e.pointerType || 'touch' };
}
function unregisterPointer(e) {
  delete activePointers[e.pointerId];
  delete ignoredPointers[e.pointerId];
}
function touchPointers() {
  var list = [];
  Object.keys(activePointers).forEach(function (id) {
    var p = activePointers[id];
    if (p.pointerType === 'touch' && !ignoredPointers[id]) {
      list.push({ id: isNaN(+id) ? id : +id, x: p.x, y: p.y });
    }
  });
  return list;
}

// 第二指落下：回滚单指操作（半截笔画/擦除/批注拖动都不留、不记撤销）
function cancelDragForPinch() {
  if (!drag) return;
  var spec = state.pages[drag.pageIdx];
  if (drag.mode === 'draw') {
    drawInk(drag.view); // 预览笔画还没进 annotations，重画即消失
  } else if (drag.mode === 'erase') {
    if (spec && drag.beforeAnnotations) spec.annotations = drag.beforeAnnotations;
    drawInk(drag.view);
    drag.view.cursor.classList.add('hidden');
  } else if ((drag.mode === 'move' || drag.mode === 'resize') && spec) {
    var ann = spec.annotations[drag.idx];
    if (ann) {
      ann.u = drag.orig.u; ann.v = drag.orig.v; ann.wFrac = drag.orig.wFrac; ann.hFrac = drag.orig.hFrac;
      if (drag.el) positionAnnEl(drag.el, ann); else buildAnnLayer(drag.view);
    }
  }
  if (typeof drag.historyLength === 'number') {
    while (state.history.length > drag.historyLength) state.history.pop();
    updateUndoBtn();
  }
  drag = null;
}

function startPinchIfReady() {
  if (pinch) return true;
  var pts = touchPointers();
  if (pts.length < 2) return false;
  cancelDragForPinch();
  stopPanInertia();
  var a = pts[0], b = pts[1];
  var midX = (a.x + b.x) / 2, midY = (a.y + b.y) / 2;
  var stageRect = els['stage'].getBoundingClientRect();
  pinch = {
    ids: [a.id, b.id],
    startDist: Math.hypot(a.x - b.x, a.y - b.y),
    startZoom: state.zoom,
    startMidX: midX, startMidY: midY,
    lastZoom: state.zoom, lastMidX: midX, lastMidY: midY,
    anchor: anchorAtClient(midX, midY)
  };
  // 预览：transform 以双指中点为原点缩放，松手才真正重渲染，不闪不糊着拖
  els['stage'].style.transformOrigin =
    (midX - stageRect.left) + 'px ' + (midY - stageRect.top) + 'px';
  els['stage'].classList.add('pinching');
  return true;
}

// 返回 true 表示事件已被捏合/忽略手指消费，单指逻辑不要再处理
function handleGesturePointerMove(e) {
  var p = activePointers[e.pointerId];
  if (p) { p.x = e.clientX; p.y = e.clientY; }
  if (ignoredPointers[e.pointerId]) return true;
  if (!pinch) return false;
  if (pinch.ids.indexOf(e.pointerId) === -1) return true;
  var a = activePointers[pinch.ids[0]], b = activePointers[pinch.ids[1]];
  if (!a || !b) return true;
  var dist = Math.hypot(a.x - b.x, a.y - b.y);
  var midX = (a.x + b.x) / 2, midY = (a.y + b.y) / 2;
  var zoom = PdfCore.pinchZoom(pinch.startZoom, pinch.startDist, dist);
  pinch.lastZoom = zoom; pinch.lastMidX = midX; pinch.lastMidY = midY;
  var k = zoom / pinch.startZoom;
  els['stage'].style.transform =
    'translate(' + (midX - pinch.startMidX) + 'px,' + (midY - pinch.startMidY) + 'px) scale(' + k + ')';
  els['zoom-label'].textContent = Math.round(zoom * 100) + '%';
  return true;
}

function handleGesturePointerUp(e) {
  if (pinch && pinch.ids.indexOf(e.pointerId) !== -1) {
    // 先用抬起前坐标定稿，再清预览、按锚点提交 zoom 并清晰重渲染
    handleGesturePointerMove(e);
    var done = pinch;
    pinch = null;
    els['stage'].style.transform = '';
    els['stage'].style.transformOrigin = '';
    els['stage'].classList.remove('pinching');
    if (done.anchor) {
      var wrapRect = els['stage-wrap'].getBoundingClientRect();
      done.anchor.mx = done.lastMidX - wrapRect.left;
      done.anchor.my = done.lastMidY - wrapRect.top;
    }
    applyZoom(done.lastZoom, done.anchor);
    // 还按着的另一根手指先忽略，避免松一指后页面突然跳动/误画
    done.ids.forEach(function (id) { if (id !== e.pointerId) ignoredPointers[id] = true; });
    unregisterPointer(e);
    return true;
  }
  if (ignoredPointers[e.pointerId]) { unregisterPointer(e); return true; }
  if (pinch) { unregisterPointer(e); return true; } // 第三指等无关手指
  return false;
}

function startPanDrag(e, view) {
  var now = performance.now();
  drag = {
    mode: 'pan', view: view, pageIdx: view ? view.idx : state.current,
    pointerId: e.pointerId,
    startX: e.clientX, startY: e.clientY,
    startScrollLeft: els['stage-wrap'].scrollLeft,
    startScrollTop: els['stage-wrap'].scrollTop,
    startTime: now, lastX: e.clientX, lastY: e.clientY, lastTime: now,
    velX: 0, velY: 0, movedDist: 0
  };
}

// 防止 iOS Safari 自身的双指缩放抢手势（viewport 已禁 user-scalable，再兜一层）
['gesturestart', 'gesturechange', 'gestureend'].forEach(function (type) {
  document.addEventListener(type, function (e) { e.preventDefault(); }, { passive: false });
});

function eventUV(e, box) {
  var rect = box.getBoundingClientRect();
  return {
    u: Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width)),
    v: Math.min(1, Math.max(0, (e.clientY - rect.top) / rect.height)),
    rect: rect
  };
}

function onPagePointerDown(e, view) {
  if (!state.pages.length) return;
  stopPanInertia();
  if (ignoredPointers[e.pointerId]) return;
  registerPointer(e);
  try { view.el.setPointerCapture(e.pointerId); } catch (err) {}
  if (startPinchIfReady()) { e.preventDefault(); return; } // 双指：捏合缩放（任意工具）
  if (drag) { ignoredPointers[e.pointerId] = true; return; } // 非触摸的第二指针不打断
  var spec = state.pages[view.idx];
  if (!spec) return;
  var pos = eventUV(e, view.el);
  var annEl = e.target.closest ? e.target.closest('.ann-img') : null;

  if (state.tool === 'pen' || state.tool === 'highlight') {
    state.current = view.idx;
    updateDocbar();
    var drawHistoryLength = state.history.length;
    pushHistory();
    drag = {
      mode: 'draw', view: view, pageIdx: view.idx, pointerId: e.pointerId,
      historyLength: drawHistoryLength,
      stroke: {
        type: 'stroke', tool: state.tool,
        color: state.tool === 'highlight' ? state.hlColor : state.penColor,
        widthFrac: strokeWidthFrac(),
        points: [[pos.u, pos.v]]
      }
    };
    drawInk(view, drag.stroke);
    view.el.setPointerCapture(e.pointerId);
    e.preventDefault();
    return;
  }

  if (state.tool === 'eraser') {
    state.current = view.idx;
    updateDocbar();
    // 点在文字/签名上：整块删除（图片没法局部擦）；其余地方像笔一样拖着擦
    if (annEl) {
      pushHistory();
      spec.annotations.splice(+annEl.dataset.idx, 1);
      if (state.selectedPage === view.idx) { state.selectedAnn = -1; state.selectedPage = -1; }
      buildAnnLayer(view);
      toast('已删除');
      e.preventDefault();
      return;
    }
    drag = {
      mode: 'erase', view: view, pageIdx: view.idx, pointerId: e.pointerId,
      lastU: pos.u, lastV: pos.v, erased: false,
      historyLength: state.history.length,
      beforeAnnotations: JSON.parse(JSON.stringify(spec.annotations))
    };
    showEraserCursor(view, pos.u, pos.v);
    eraseSegment(view, pos.u, pos.v, pos.u, pos.v);
    view.el.setPointerCapture(e.pointerId);
    e.preventDefault();
    return;
  }

  // select 模式：点中文字/签名拖批注，其余地方拖页面平移
  if (annEl) {
    var idx = +annEl.dataset.idx;
    var act = e.target.dataset ? e.target.dataset.act : null;
    if (act === 'del') {
      pushHistory();
      spec.annotations.splice(idx, 1);
      state.selectedAnn = -1;
      state.selectedPage = -1;
      buildAnnLayer(view);
      toast('已删除');
      return;
    }
    state.current = view.idx;
    state.selectedAnn = idx;
    state.selectedPage = view.idx;
    updateDocbar();
    refreshAnnSelection(); // 只切选中态，不重建手指下的元素（iOS 会丢 pointer 事件）
    var ann = spec.annotations[idx];
    var moveHistoryLength = state.history.length;
    pushHistory();
    drag = {
      mode: act === 'resize' ? 'resize' : 'move',
      view: view, pageIdx: view.idx, pointerId: e.pointerId, el: annEl,
      historyLength: moveHistoryLength,
      idx: idx, startU: pos.u, startV: pos.v,
      orig: { u: ann.u, v: ann.v, wFrac: ann.wFrac, hFrac: ann.hFrac },
      moved: false
    };
    view.el.setPointerCapture(e.pointerId);
    e.preventDefault();
  } else {
    // 移动工具拖页面本身：手动平移（上下左右都能拖，放大后边缘也够得着）
    if (state.selectedAnn !== -1) {
      state.selectedAnn = -1;
      state.selectedPage = -1;
      refreshAnnSelection();
    }
    state.current = view.idx;
    updateDocbar();
    startPanDrag(e, view);
    e.preventDefault();
  }
}

function onPagePointerMove(e, view) {
  if (handleGesturePointerMove(e)) { e.preventDefault(); return; }
  if (!drag || drag.view !== view || e.pointerId !== drag.pointerId) return;
  if (drag.mode === 'pan') {
    var now = performance.now();
    var dt = now - drag.lastTime;
    if (dt > 0) {
      // 速度平滑一下，松手惯性不抖
      drag.velX = drag.velX * 0.7 + ((e.clientX - drag.lastX) / dt) * 0.3;
      drag.velY = drag.velY * 0.7 + ((e.clientY - drag.lastY) / dt) * 0.3;
      drag.lastX = e.clientX; drag.lastY = e.clientY; drag.lastTime = now;
    }
    drag.movedDist = Math.max(drag.movedDist,
      Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY));
    els['stage-wrap'].scrollLeft =
      PdfCore.panScroll(drag.startScrollLeft, drag.startX, e.clientX);
    els['stage-wrap'].scrollTop =
      PdfCore.panScroll(drag.startScrollTop, drag.startY, e.clientY);
    e.preventDefault();
    return;
  }
  var pos = eventUV(e, view.el);
  var spec = state.pages[drag.pageIdx];
  if (!spec) return;
  if (drag.mode === 'erase') {
    showEraserCursor(view, pos.u, pos.v);
    eraseSegment(view, drag.lastU, drag.lastV, pos.u, pos.v);
    drag.lastU = pos.u; drag.lastV = pos.v;
  } else if (drag.mode === 'draw') {
    var pts = drag.stroke.points;
    var last = pts[pts.length - 1];
    if (Math.hypot(pos.u - last[0], pos.v - last[1]) > 0.0015) {
      pts.push([pos.u, pos.v]);
      drawInk(view, drag.stroke);
    }
  } else if (drag.mode === 'move') {
    var ann = spec.annotations[drag.idx];
    ann.u = Math.min(1 - ann.wFrac, Math.max(0, drag.orig.u + pos.u - drag.startU));
    ann.v = Math.min(1 - ann.hFrac, Math.max(0, drag.orig.v + pos.v - drag.startV));
    drag.moved = true;
    // 直接改现有元素样式，不重建 DOM，手指下的节点全程不变
    if (drag.el) positionAnnEl(drag.el, ann); else buildAnnLayer(view);
  } else if (drag.mode === 'resize') {
    var ann2 = spec.annotations[drag.idx];
    var newW = Math.min(1 - ann2.u, Math.max(0.05, drag.orig.wFrac + pos.u - drag.startU));
    ann2.hFrac = newW * view.aspect * ann2.imgAspect;
    ann2.wFrac = newW;
    drag.moved = true;
    if (drag.el) positionAnnEl(drag.el, ann2); else buildAnnLayer(view);
  }
  e.preventDefault();
}

function endDrag(e) {
  if (e && handleGesturePointerUp(e)) return; // 捏合定稿 / 忽略手指抬起
  if (e) unregisterPointer(e);
  if (!drag) return;
  if (e && e.pointerId !== drag.pointerId) return;
  if (drag.mode === 'pan') {
    var pan = drag;
    drag = null;
    var isTap = e && e.type === 'pointerup' &&
      performance.now() - pan.startTime < 350 && pan.movedDist < 12;
    if (isTap && pan.view) {
      // 双击页面在 100% / 200% 间切换（以点按处为锚点）
      var nowTap = performance.now();
      if (lastTap && nowTap - lastTap.time < 350 &&
          Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 44 &&
          lastTap.pageIdx === pan.pageIdx) {
        lastTap = null;
        applyZoom(state.zoom < 1.5 ? 2 : 1, anchorAtClient(e.clientX, e.clientY));
        return;
      }
      lastTap = { time: nowTap, x: e.clientX, y: e.clientY, pageIdx: pan.pageIdx };
    } else if (e && e.type === 'pointerup' && Math.hypot(pan.velX, pan.velY) > 0.08) {
      startPanInertia(pan.velX, pan.velY);
    }
    return;
  }
  if (drag.mode === 'draw') {
    var spec = state.pages[drag.pageIdx];
    if (spec) spec.annotations.push(drag.stroke);
    drawInk(drag.view);
  } else if (drag.mode === 'erase') {
    drag.view.cursor.classList.add('hidden');
  } else if (drag.mode === 'move' || drag.mode === 'resize') {
    if (!drag.moved) {
      state.history.pop(); // 只是点选，没有真的移动，撤掉刚压入的历史
      updateUndoBtn();
    }
    buildAnnLayer(drag.view); // 松手后同步一次，拖动全程不重建
  }
  drag = null;
}

/* 页面之外的空白处（页间间隙/舞台边距）同样能平移和捏合；
   落在页盒子上的事件已由页盒子处理，这里跳过避免重复。 */
function isPageTarget(e) {
  return !!(e.target && e.target.closest && e.target.closest('.page-box'));
}
els['stage-wrap'].addEventListener('pointerdown', function (e) {
  if (!state.pages.length || isPageTarget(e)) return;
  stopPanInertia();
  if (ignoredPointers[e.pointerId]) return;
  registerPointer(e);
  try { els['stage-wrap'].setPointerCapture(e.pointerId); } catch (err) {}
  if (startPinchIfReady()) { e.preventDefault(); return; }
  if (drag) { ignoredPointers[e.pointerId] = true; return; }
  startPanDrag(e, null);
  e.preventDefault();
});
els['stage-wrap'].addEventListener('pointermove', function (e) {
  if (isPageTarget(e) && !pinch) return;
  if (handleGesturePointerMove(e)) { e.preventDefault(); return; }
  if (drag && drag.mode === 'pan' && !drag.view && e.pointerId === drag.pointerId) {
    onPagePointerMove(e, null);
  }
});
['pointerup', 'pointercancel'].forEach(function (type) {
  els['stage-wrap'].addEventListener(type, function (e) {
    if (isPageTarget(e) && !pinch && !ignoredPointers[e.pointerId]) return;
    endDrag(e);
  });
});

// 沿拖动轨迹擦除：只去掉橡皮碰到的那一段，笔画会被擦断成几段保留下来
function eraseSegment(view, u1, v1, u2, v2) {
  var spec = state.pages[view.idx];
  if (!spec) return;
  var r = eraserRadius();
  var changed = false;
  var next = [];
  spec.annotations.forEach(function (ann) {
    if (ann.type !== 'stroke') { next.push(ann); return; }
    // 半个笔画宽度也算碰到，擦起来更跟手
    var hitR = r + (ann.widthFrac * view.aspect) / 2;
    var res = PdfCore.eraseStrokePoints(ann.points, [u1, v1], [u2, v2], hitR, view.aspect);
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
    drawInk(view);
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
  els['text-colors'].appendChild(customColorSwatch(state.textColor, function (c) {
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
  var view = viewForIdx(state.current);
  var aspect = view ? view.aspect : state.displayAspect;
  var hFrac = wFrac * aspect * imgAspect;
  pushHistory();
  var ann = {
    type: 'image', kind: kind, dataUrl: dataUrl, imgAspect: imgAspect,
    u: Math.max(0, (1 - wFrac) / 2), v: Math.max(0, (1 - hFrac) / 2),
    wFrac: wFrac, hFrac: hFrac
  };
  currentPage().annotations.push(ann);
  state.selectedAnn = currentPage().annotations.length - 1;
  state.selectedPage = state.current;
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
  b.addEventListener('click', function () {
    $(b.dataset.close).classList.add('hidden');
    if (b.dataset.close === 'merge-modal') { pendingMergeFiles = []; fileConfirmShowing = false; }
  });
});
document.querySelectorAll('.modal').forEach(function (m) {
  m.addEventListener('click', function (e) {
    if (e.target !== m) return;
    m.classList.add('hidden');
    if (m.id === 'merge-modal') { pendingMergeFiles = []; fileConfirmShowing = false; }
  });
});

// 提取勾选状态只存在于 DOM，调序/删除重建缩略图前先按页面对象记下，
// 重建后恢复，勾选就跟着页面走而不是留在原位置
function checkedThumbSpecs() {
  var out = [];
  els['thumb-grid'].querySelectorAll('.check').forEach(function (c, i) {
    if (c.checked && state.pages[i]) out.push(state.pages[i]);
  });
  return out;
}

/* ---------- 长按拖动调序 ----------
   长按约 350ms 浮起克隆跟随手指，原位留虚线占位，其余项平滑让位；
   移动超阈值则取消长按计时，正常滚动弹窗不误触发。 */
var thumbDrag = null;          // 进行中的拖动
var suppressThumbClick = false; // 长按/拖动松手后的 click 不跳页
els['thumb-grid'].addEventListener('contextmenu', function (e) { e.preventDefault(); });
els['thumb-grid'].addEventListener('dragstart', function (e) { e.preventDefault(); });

function attachThumbDrag(wrap, box, idx) {
  box.addEventListener('pointerdown', function (e) {
    if (thumbDrag) return;
    if (e.button !== undefined && e.button !== 0) return; // 只认左键/触摸
    if (e.target.closest && e.target.closest('button,input')) return; // 勾选框上不拖
    var pointerId = e.pointerId;
    var startX = e.clientX, startY = e.clientY, lastX = startX, lastY = startY;
    var timer = setTimeout(function () {
      cleanup();
      startThumbDrag(wrap, box, idx, pointerId, lastX, lastY);
    }, 350);
    function cleanup() {
      clearTimeout(timer);
      box.removeEventListener('pointermove', onMove);
      box.removeEventListener('pointerup', cleanup);
      box.removeEventListener('pointercancel', cleanup);
    }
    function onMove(ev) {
      if (ev.pointerId !== pointerId) return;
      lastX = ev.clientX; lastY = ev.clientY;
      // 长按成立前移动超阈值 = 在滚动弹窗，取消计时
      if (Math.abs(lastX - startX) > 10 || Math.abs(lastY - startY) > 10) cleanup();
    }
    box.addEventListener('pointermove', onMove);
    box.addEventListener('pointerup', cleanup);
    box.addEventListener('pointercancel', cleanup);
  });
}

function startThumbDrag(wrap, box, idx, pointerId, x, y) {
  var grid = els['thumb-grid'];
  var items = Array.prototype.slice.call(grid.children);
  if (items[idx] !== wrap) return; // 清单已重建，作废
  var rects = items.map(function (el) {
    var r = el.getBoundingClientRect();
    return { left: r.left, top: r.top, width: r.width, height: r.height };
  });
  var sheet = grid.closest ? grid.closest('.modal-sheet') : null;
  // 克隆浮起跟随手指（canvas 克隆不带画面，要手动拷贝）
  var clone = wrap.cloneNode(true);
  clone.className = 'thumb thumb-drag-clone';
  clone.style.left = rects[idx].left + 'px';
  clone.style.top = rects[idx].top + 'px';
  clone.style.width = rects[idx].width + 'px';
  clone.style.height = rects[idx].height + 'px';
  var srcCanvas = wrap.querySelector('canvas');
  var dstCanvas = clone.querySelector('canvas');
  if (srcCanvas && dstCanvas) {
    dstCanvas.width = srcCanvas.width; dstCanvas.height = srcCanvas.height;
    try { dstCanvas.getContext('2d').drawImage(srcCanvas, 0, 0); } catch (err) { /* 忽略 */ }
  }
  document.body.appendChild(clone);
  wrap.classList.add('drag-source');
  grid.classList.add('dragging');
  suppressThumbClick = true;
  if (navigator.vibrate) navigator.vibrate(10);
  try { box.setPointerCapture(pointerId); } catch (err) { /* 老浏览器 */ }
  thumbDrag = {
    from: idx, target: idx, items: items, rects: rects, wrap: wrap, box: box,
    clone: clone, pointerId: pointerId, sheet: sheet,
    scroll0: sheet ? sheet.scrollTop : 0,
    offsetX: x - rects[idx].left, offsetY: y - rects[idx].top,
    lastX: x, lastY: y, raf: 0
  };
  document.addEventListener('touchmove', thumbDragTouchMove, { passive: false });
  window.addEventListener('pointermove', thumbDragMove);
  window.addEventListener('pointerup', thumbDragUp);
  window.addEventListener('pointercancel', thumbDragCancel);
  updateThumbDrag(x, y);
  thumbDrag.raf = requestAnimationFrame(thumbDragAutoScroll);
}

function thumbDragTouchMove(e) { if (thumbDrag) e.preventDefault(); } // 拖动时不让弹窗滚动抢手势

function thumbDragMove(e) {
  if (!thumbDrag || e.pointerId !== thumbDrag.pointerId) return;
  thumbDrag.lastX = e.clientX; thumbDrag.lastY = e.clientY;
  updateThumbDrag(e.clientX, e.clientY);
}
function thumbDragUp(e) {
  if (!thumbDrag || e.pointerId !== thumbDrag.pointerId) return;
  finishThumbDrag(true);
}
function thumbDragCancel(e) {
  if (!thumbDrag || e.pointerId !== thumbDrag.pointerId) return;
  finishThumbDrag(false); // 系统打断：恢复原状，不调序
}

// 手指靠近弹窗上下边缘时自动滚动，方便拖到远处
function thumbDragAutoScroll() {
  if (!thumbDrag) return;
  var d = thumbDrag;
  if (d.sheet) {
    var r = d.sheet.getBoundingClientRect();
    var edge = 56, speed = 0;
    if (d.lastY < r.top + edge) speed = -Math.ceil((r.top + edge - d.lastY) / 4);
    else if (d.lastY > r.bottom - edge) speed = Math.ceil((d.lastY - (r.bottom - edge)) / 4);
    if (speed) {
      d.sheet.scrollTop += speed;
      updateThumbDrag(d.lastX, d.lastY); // 滚动后落点重算
    }
  }
  d.raf = requestAnimationFrame(thumbDragAutoScroll);
}

function updateThumbDrag(x, y) {
  var d = thumbDrag;
  d.clone.style.left = (x - d.offsetX) + 'px';
  d.clone.style.top = (y - d.offsetY) + 'px';
  // 落点 = 中心离手指最近的格子（格子位置要扣掉自动滚动的位移）
  var dy = d.sheet ? d.sheet.scrollTop - d.scroll0 : 0;
  var best = d.from, bestDist = Infinity;
  d.rects.forEach(function (r, i) {
    var cx = r.left + r.width / 2, cy = r.top - dy + r.height / 2;
    var dist = (cx - x) * (cx - x) + (cy - y) * (cy - y);
    if (dist < bestDist) { bestDist = dist; best = i; }
  });
  if (best === d.target) return;
  d.target = best;
  // 其余项平滑让位到新格子，占位框移到落点
  d.items.forEach(function (el, i) {
    var slot = i;
    if (i === d.from) slot = d.target;
    else if (d.from < d.target && i > d.from && i <= d.target) slot = i - 1;
    else if (d.from > d.target && i >= d.target && i < d.from) slot = i + 1;
    var dx = d.rects[slot].left - d.rects[i].left;
    var dyy = d.rects[slot].top - d.rects[i].top;
    el.style.transform = (dx || dyy) ? 'translate(' + dx + 'px,' + dyy + 'px)' : '';
  });
}

function finishThumbDrag(commit) {
  var d = thumbDrag;
  thumbDrag = null;
  cancelAnimationFrame(d.raf);
  document.removeEventListener('touchmove', thumbDragTouchMove, { passive: false });
  window.removeEventListener('pointermove', thumbDragMove);
  window.removeEventListener('pointerup', thumbDragUp);
  window.removeEventListener('pointercancel', thumbDragCancel);
  if (d.clone.parentNode) d.clone.parentNode.removeChild(d.clone);
  d.wrap.classList.remove('drag-source');
  var grid = els['thumb-grid'];
  // 松手后 click 若没来（cancel 等），别让抑制标志吃掉下一次点按
  setTimeout(function () { suppressThumbClick = false; }, 400);
  if (!commit || d.target === d.from) {
    // 恢复原状：清掉让位 transform，借过渡动画滑回去，不记撤销
    d.items.forEach(function (el) { el.style.transform = ''; });
    setTimeout(function () { grid.classList.remove('dragging'); }, 200);
    return;
  }
  var checked = checkedThumbSpecs(); // 调序前记下勾选（DOM 还是旧顺序）
  pushHistory();
  var moved = state.pages.splice(d.from, 1)[0];
  state.pages.splice(d.target, 0, moved);
  if (state.current === d.from) state.current = d.target;
  else if (d.from < d.target && state.current > d.from && state.current <= d.target) state.current--;
  else if (d.from > d.target && state.current >= d.target && state.current < d.from) state.current++;
  state.selectedAnn = -1;
  state.selectedPage = -1;
  grid.classList.remove('dragging');
  buildThumbs(checked);
  renderPage('current');
  toast('已移到第 ' + (d.target + 1) + ' 页');
}

async function buildThumbs(checkedSpecs) {
  var grid = els['thumb-grid'];
  grid.innerHTML = '';
  for (var i = 0; i < state.pages.length; i++) {
    (function (idx) {
      var spec = state.pages[idx];
      var wrap = document.createElement('div');
      wrap.className = 'thumb' + (idx === state.current ? ' current' : '');
      wrap.innerHTML =
        '<div class="thumb-box"><input type="checkbox" class="check" aria-label="选中第' + (idx + 1) + '页"' +
        (checkedSpecs && checkedSpecs.indexOf(spec) >= 0 ? ' checked' : '') + '></div>' +
        '<div>第 ' + (idx + 1) + ' 页' + (spec.rotation ? ' · ' + spec.rotation + '°' : '') + '</div>' +
        '<div class="thumb-btns">' +
        '<button data-act="left" ' + (idx === 0 ? 'disabled' : '') + '>←</button>' +
        '<button data-act="rotate" class="thumb-rotate">⟳</button>' +
        '<button data-act="del">🗑</button>' +
        '<button data-act="right" ' + (idx === state.pages.length - 1 ? 'disabled' : '') + '>→</button>' +
        '</div>';
      wrap.querySelector('.check').addEventListener('click', function (e) { e.stopPropagation(); });
      var box = wrap.querySelector('.thumb-box');
      box.addEventListener('click', function () {
        if (suppressThumbClick) { suppressThumbClick = false; return; } // 长按拖动松手不跳页
        els['pages-modal'].classList.add('hidden');
        gotoPage(idx);
      });
      attachThumbDrag(wrap, box, idx);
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
  var checked = checkedThumbSpecs();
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
    delete spec._aspect;
    toast('已旋转 90°');
  }
  state.selectedAnn = -1;
  state.selectedPage = -1;
  buildThumbs(checked);
  renderPage('current');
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
