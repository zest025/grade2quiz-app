// 浏览器端冒烟测试：由 scripts/smoke-test.sh 注入到 index.html 的临时副本中运行。
// 所有网络请求都被拦截，测试不会写入真实云端数据。
(async function () {
  const out = [];
  const ok = (name, cond, extra) => out.push(`${cond ? 'PASS' : 'FAIL'} ${name}${extra ? ' :: ' + extra : ''}`);
  window.__alerts = [];
  window.alert = m => window.__alerts.push(String(m));
  window.confirm = () => true;
  window.prompt = () => '8888';
  window.fetch = async () => ({ ok: true, status: 200, json: async () => ({ metadata: { id: 'stub' } }) });

  await new Promise(r => setTimeout(r, 400));
  // 等待打开页面时的自动同步结束（测试环境网络已 stub，正常很快）
  await new Promise(r => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (!syncInProgress || Date.now() - started > 3000) {
        clearInterval(timer);
        r();
      }
    }, 50);
  });

  // 干净状态
  appState.completedDates = [];
  appState.mistakes = [];
  appState.dailyResults = {};
  appState.score = 0;
  appState.cloudBins = {};
  appState.lastSyncAt = '';
  appState.dirty = false;
  lastSyncFailed = false;
  isMistakeMode = false;
  renderAll();

  // 1. 初始渲染与版本信息
  ok('initial quiz rendered', document.querySelectorAll('#questions-list input[type=radio]').length === 20, String(document.querySelectorAll('#questions-list input[type=radio]').length));
  ok('bonus rendered', document.querySelectorAll('#bonus-question-area input[type=radio]').length === 4);
  ok('bonus labeled optional', document.querySelector('#bonus-question-area').innerText.includes('选做'));
  ok('submit enabled initially', !document.getElementById('submit-btn').disabled);
  ok('sync status exists', !!document.getElementById('sync-status'));
  ok('version shown in footer', document.getElementById('app-version').innerText.includes(APP_VERSION), document.getElementById('app-version').innerText);
  ok('release date shown', document.getElementById('app-version').innerText.includes(APP_RELEASED_AT), document.getElementById('app-version').innerText);
  ok('version shown in parent panel', document.getElementById('app-version-panel').innerText.includes(APP_VERSION));

  // 2. 今日完成态
  const today = new Date().toLocaleDateString();
  appState.completedDates.push(today);
  appState.dailyResults[today] = { base: 3, bonus: 5, total: 8 };
  renderQuiz();
  ok('completed disables submit', document.getElementById('submit-btn').disabled === true);
  ok('completed shows score', document.getElementById('quiz-badge').innerText.includes('8'));
  ok('completed disables inputs', document.querySelectorAll('#questions-list input[type=radio]:disabled').length === 20);
  ok('completed keeps bonus visible', document.querySelectorAll('#bonus-question-area input[type=radio]:disabled').length === 4);

  appState.completedDates = appState.completedDates.filter(d => d !== today);
  delete appState.dailyResults[today];
  renderQuiz();
  ok('reset re-enables submit', !document.getElementById('submit-btn').disabled);

  // 3. 不答任何题（含跳过附加题）也能提交
  const beforeMistakes = appState.mistakes.length;
  submitQuiz();
  await new Promise(r => setTimeout(r, 100));
  ok('submit without any answer allowed', appState.completedDates.includes(today));
  ok('bonus skip message', (window.__alerts.slice(-1)[0] || '').includes('附加题未作答'), window.__alerts.slice(-1)[0]);
  ok('wrong answers collected', appState.mistakes.length === beforeMistakes + 5, `${beforeMistakes} -> ${appState.mistakes.length}`);
  ok('after submit disabled', document.getElementById('submit-btn').disabled === true);
  ok('zero-score result recorded', appState.dailyResults[today] && appState.dailyResults[today].total === 0, JSON.stringify(appState.dailyResults[today]));

  // 4. 错题重测模式
  isMistakeMode = true;
  renderQuiz();
  ok('mistake mode title', document.getElementById('quiz-date-title').innerText.includes('错题专项'));
  ok('mistake radios rendered', document.querySelectorAll('#questions-list input[type=radio]').length === appState.mistakes.length * 4, `${document.querySelectorAll('#questions-list input[type=radio]').length} vs ${appState.mistakes.length * 4}`);
  isMistakeMode = false;
  renderQuiz();

  // 5. 上传复用固定 bin
  const calls = [];
  window.fetch = async (url, opts = {}) => {
    calls.push({ url, method: opts.method || 'GET' });
    if (url.includes('/c/uncategorized/bins')) {
      return { ok: true, status: 200, json: async () => ([{ snippetMeta: { name: 'quiz_kid_2026' }, record: 'bin123', createdAt: '2026-11-01T00:00:00Z' }]) };
    }
    if (url.includes('/b/bin123')) return { ok: true, status: 200, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ metadata: { id: 'new1' } }) };
  };
  appState.cloudBins = {};
  appState.lastSyncAt = '';
  await uploadToCloud(true);
  ok('upload used PUT to existing bin', calls.some(c => c.method === 'PUT' && c.url.endsWith('/b/bin123')), JSON.stringify(calls));
  ok('cloudBins cached', appState.cloudBins['kid_2026'] === 'bin123');
  ok('lastSyncAt set', !!appState.lastSyncAt);
  ok('sync status updated', document.getElementById('sync-status').innerText.includes('上次同步'), document.getElementById('sync-status').innerText);

  // 6. 没有云端记录时新建 bin
  calls.length = 0;
  appState.cloudBins = {};
  window.fetch = async (url, opts = {}) => {
    calls.push({ url, method: opts.method || 'GET' });
    if (url.includes('/c/uncategorized/bins')) return { ok: true, status: 200, json: async () => ([]) };
    return { ok: true, status: 200, json: async () => ({ metadata: { id: 'new1' } }) };
  };
  await uploadToCloud(true);
  ok('upload creates bin when none', calls.some(c => c.method === 'POST') && appState.cloudBins['kid_2026'] === 'new1', JSON.stringify(calls));

  // 7. 下载按名字找最新 bin 并合并
  appState.cloudBins = {};
  appState.score = 0;
  window.fetch = async (url) => {
    if (url.includes('/c/uncategorized/bins')) {
      return { ok: true, status: 200, json: async () => ([{ snippetMeta: { name: 'quiz_kid_2026' }, record: 'bin123', createdAt: '2026-11-01T00:00:00Z' }]) };
    }
    return { ok: true, status: 200, json: async () => ({ record: { score: 42, parentPin: '8888' } }) };
  };
  await downloadFromCloud();
  ok('download merges cloud record', appState.score === 42, String(appState.score));
  ok('download caches bin', appState.cloudBins['kid_2026'] === 'bin123');
  ok('download rendered score', document.getElementById('current-score').innerText === '42', document.getElementById('current-score').innerText);

  // 8. 打开页面自动同步
  // 8a. 新设备本地为空，云端较新 -> 自动拉取，且不能把空状态上传
  const autoCalls = [];
  appState.score = 0;
  appState.completedDates = [];
  appState.mistakes = [];
  appState.redemptionHistory = [];
  appState.dailyResults = {};
  appState.cloudBins = {};
  appState.lastSyncAt = '';
  appState.dirty = false;
  window.fetch = async (url, opts = {}) => {
    autoCalls.push({ url, method: opts.method || 'GET' });
    if (url.includes('/c/uncategorized/bins')) {
      return { ok: true, status: 200, json: async () => ([{ snippetMeta: { name: 'quiz_kid_2026' }, record: 'binA', createdAt: '2026-11-12T00:00:00Z' }]) };
    }
    return { ok: true, status: 200, json: async () => ({ record: { score: 55, lastSyncAt: '2026-11-12T06:00:00Z', dirty: false, parentPin: '8888', completedDates: [], mistakes: [], redemptionHistory: [], dailyResults: {}, cloudBins: {} } }) };
  };
  await autoSyncOnLoad();
  ok('auto pull on fresh device', appState.score === 55, String(appState.score));
  ok('auto pull caches bin', appState.cloudBins['kid_2026'] === 'binA');
  ok('auto pull unlocks quiz', !document.getElementById('submit-btn').disabled);
  ok('fresh device does not upload empty state', !autoCalls.some(c => c.method === 'POST' || c.method === 'PUT'), JSON.stringify(autoCalls));

  // 8b. 本机数据较新 -> 自动上传
  const pushCalls = [];
  appState.score = 10;
  appState.cloudBins = {};
  appState.lastSyncAt = '2026-11-12T07:00:00Z';
  appState.dirty = false;
  window.fetch = async (url, opts = {}) => {
    pushCalls.push({ url, method: opts.method || 'GET' });
    if (url.includes('/c/uncategorized/bins')) {
      return { ok: true, status: 200, json: async () => ([{ snippetMeta: { name: 'quiz_kid_2026' }, record: 'binA', createdAt: '2026-11-12T00:00:00Z' }]) };
    }
    if ((opts.method || 'GET') === 'PUT') return { ok: true, status: 200, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ record: { score: 5, lastSyncAt: '2026-11-12T06:00:00Z', dirty: false } }) };
  };
  await autoSyncOnLoad();
  ok('auto push when local newer', appState.score === 10 && pushCalls.some(c => c.method === 'PUT'), JSON.stringify(pushCalls));
  ok('auto push marks synced', appState.dirty === false && !!appState.lastSyncAt);

  // 8c. 同步期间锁定答题
  syncInProgress = true;
  renderQuiz();
  ok('quiz locked during sync', document.getElementById('submit-btn').disabled === true && document.getElementById('quiz-badge').innerText.includes('同步'), document.getElementById('quiz-badge').innerText);
  syncInProgress = false;
  renderQuiz();

  // 8d. 上传失败保留 dirty 标记，供下次打开自动重试
  appState.cloudBins = {};
  appState.dirty = false;
  lastSyncFailed = false;
  window.fetch = async () => { throw new Error('offline'); };
  await uploadToCloud(true);
  ok('failed upload keeps dirty flag', appState.dirty === true);
  ok('failed upload sets sync failure', lastSyncFailed === true);

  // 9. 本地备份导出 / 导入
  const origClick = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () {};
  let exportOk = true;
  try { exportBackup(); } catch (e) { exportOk = false; }
  HTMLAnchorElement.prototype.click = origClick;
  ok('export runs without error', exportOk);

  const file = new File(
    [JSON.stringify({ score: 77, syncId: 'kid_test', rewards: [], mistakes: [], completedDates: [], redemptionHistory: [] })],
    'backup.json',
    { type: 'application/json' }
  );
  importBackup({ target: { files: [file], value: '' } });
  await new Promise(r => setTimeout(r, 300));
  ok('import applies backup score', appState.score === 77, String(appState.score));
  ok('import renders score', document.getElementById('current-score').innerText === '77', document.getElementById('current-score').innerText);
  ok('import keeps backup syncId', document.getElementById('sync-id').value === 'kid_test', document.getElementById('sync-id').value);

  // 10. 试卷拍照识别：本机配置、AI 结果解析、加入错题本
  try { localStorage.removeItem('grade2_vision_config'); } catch (e) {}
  const defaultVisionCfg = getVisionConfig();
  ok('vision default preset is deepseek', defaultVisionCfg.preset === 'deepseek' && defaultVisionCfg.baseUrl === 'https://api.deepseek.com' && defaultVisionCfg.model === 'deepseek-flash', JSON.stringify(defaultVisionCfg));
  document.getElementById('vision-preset').value = 'dashscope';
  applyVisionPreset();
  ok('vision preset fills fields', document.getElementById('vision-base-url').value.includes('dashscope') && document.getElementById('vision-model').value === 'qwen-vl-plus');
  document.getElementById('vision-api-key').value = 'sk-test-secret';
  saveVisionConfig();
  const visionCfg = getVisionConfig();
  ok('vision config saved', visionCfg.apiKey === 'sk-test-secret' && visionCfg.model === 'qwen-vl-plus');
  ok('vision key not in appState', !JSON.stringify(appState).includes('sk-test-secret'));
  ok('vision status shows configured', document.getElementById('vision-config-status').innerText.includes('已配置'));

  const shareCode = encodeVisionShareCode(visionCfg);
  ok('vision share code roundtrip', decodeVisionShareCode(shareCode).apiKey === 'sk-test-secret' && decodeVisionShareCode(shareCode).model === 'qwen-vl-plus');
  ok('vision invalid share code rejected', decodeVisionShareCode('not-valid!!!') === null);
  document.getElementById('vision-share-link').value = '';
  shareVisionConfig();
  const shareLink = document.getElementById('vision-share-link').value;
  ok('vision share link generated', shareLink.includes('#vision=') && shareLink.startsWith('file://'), shareLink.slice(0, 60));
  localStorage.removeItem('grade2_vision_config');
  ok('vision config cleared before import', getVisionConfig().apiKey === '');
  document.getElementById('vision-import-input').value = shareLink;
  importVisionShareCode();
  ok('vision share link import restores config', getVisionConfig().apiKey === 'sk-test-secret' && document.getElementById('vision-model').value === 'qwen-vl-plus');
  localStorage.removeItem('grade2_vision_config');
  try { history.replaceState(null, '', location.pathname + location.search + '#vision=' + shareCode); } catch (e) { location.hash = '#vision=' + shareCode; }
  maybeImportVisionFromHash();
  ok('vision hash link auto-imports', getVisionConfig().apiKey === 'sk-test-secret' && document.getElementById('vision-api-key').value === 'sk-test-secret', JSON.stringify(getVisionConfig()));

  document.getElementById('vision-share-link').value = '';
  showVisionShareQr();
  if (typeof qrcode === 'function') {
    const qrImgEl = document.getElementById('vision-share-qr-img');
    ok('vision QR generated', document.getElementById('vision-share-link').value.includes('#vision=') && qrImgEl.src.startsWith('data:image/'), qrImgEl.src.slice(0, 30));
    ok('vision QR panel visible', !document.getElementById('vision-share-qr').classList.contains('hidden'));
  } else {
    out.push('SKIP vision QR library not loaded (fallback path)');
  }

  const parsedJson = extractJsonResult('```json\n[{"type":"数学","q":"计算 12 + 9","options":["A. 21","B. 20","C. 19","D. 22"],"ans":"A","parse":"12+9=21"}]\n```');
  const normalized = normalizeVisionQuestions(parsedJson);
  ok('vision JSON fenced parse', normalized.length === 1 && normalized[0].type === 'math', JSON.stringify(normalized));
  ok('vision ans letter normalized', normalized[0].ans === 0 && normalized[0].options[0] === 'A. 21', JSON.stringify(normalized[0]));
  ok('vision invalid items dropped',
    normalizeVisionQuestions([{ q: 'bad', options: ['A. 1'], ans: 0 }, { q: 'bad2', options: ['A. 1', 'B. 2'], ans: 5 }, null]).length === 0);

  const visionCalls = [];
  window.fetch = async (url, opts = {}) => {
    visionCalls.push({ url, opts });
    return {
      ok: true, status: 200,
      json: async () => ({
        choices: [{ message: { content: '抱歉，结果如下：[{"type":"chinese","q":"补充诗句：白日依山尽，____","options":["A. 黄河入海流","B. 春风吹又生","C. 处处闻啼鸟","D. 粒粒皆辛苦"],"ans":0,"parse":"王之涣《登鹳雀楼》"}]' } }]
      })
    };
  };
  const recognized = await requestVisionRecognition('data:image/jpeg;base64,AAAA', visionCfg);
  ok('vision request sent chat/completions', visionCalls.length === 1 && visionCalls[0].url.endsWith('/compatible-mode/v1/chat/completions'), visionCalls[0] && visionCalls[0].url);
  ok('vision request uses bearer key', visionCalls[0].opts.headers.Authorization === 'Bearer sk-test-secret');
  const sentBody = JSON.parse(visionCalls[0].opts.body);
  ok('vision request contains image', sentBody.messages[0].content.some(c => c.type === 'image_url' && c.image_url.url.startsWith('data:image/jpeg;base64,')));
  ok('vision prompt converts fill to choice', sentBody.messages[0].content[0].text.includes('单项选择题') && sentBody.messages[0].content[0].text.includes('改编成四选一选择题'));
  ok('vision response normalized', recognized.length === 1 && recognized[0].options[0] === 'A. 黄河入海流', JSON.stringify(recognized));

  appState.mistakes = [];
  photoReviewItems = recognized.slice();
  renderPhotoReview();
  ok('photo review rendered', document.getElementById('paper-recognition-area').innerText.includes('黄河入海流'));
  ok('photo review hides parse by default', !document.getElementById('paper-recognition-area').innerText.includes('王之涣'));
  togglePhotoReviewAnswers();
  ok('photo review reveals parse for parent', document.getElementById('paper-recognition-area').innerText.includes('王之涣'));
  togglePhotoReviewAnswers();
  confirmPhotoReview();
  ok('photo mistake added', appState.mistakes.length === 1 && appState.mistakes[0].source === 'photo', JSON.stringify(appState.mistakes));
  const addedM = appState.mistakes[0];
  ok('photo mistake keeps correct answer after shuffle', addedM.options[addedM.ans].includes('黄河入海流'), JSON.stringify(addedM));
  ok('photo mistake has numeric id', typeof addedM.id === 'number' && addedM.id > 100);
  ok('photo review cleared', document.getElementById('paper-recognition-area').classList.contains('hidden'));
  ok('mistake answers hidden by default', !document.getElementById('mistakes-list').innerText.includes('王之涣'), document.getElementById('mistakes-list').innerText);
  window.prompt = () => '0000';
  toggleMistakeAnswers();
  ok('wrong parent pin cannot reveal answers', !document.getElementById('mistakes-list').innerText.includes('王之涣'));
  window.prompt = () => '8888';
  toggleMistakeAnswers();
  ok('parent pin reveals mistake answers', document.getElementById('mistakes-list').innerText.includes('王之涣'));
  toggleMistakeAnswers();
  ok('toggle hides mistake answers again', !document.getElementById('mistakes-list').innerText.includes('王之涣'));
  photoReviewItems = recognized.slice();
  renderPhotoReview();
  confirmPhotoReview();
  ok('duplicate photo mistake skipped', appState.mistakes.length === 1, String(appState.mistakes.length));

  isMistakeMode = true;
  renderQuiz();
  ok('mistake mode renders photo question', document.querySelectorAll('#questions-list input[type=radio]').length === addedM.options.length);
  isMistakeMode = false;
  renderQuiz();

  removeMistake(0);
  ok('remove mistake works', appState.mistakes.length === 0);
  renderState();

  // 11. 图片压缩与完整拍照识别流程
  const testCanvas = document.createElement('canvas');
  testCanvas.width = 2400;
  testCanvas.height = 1200;
  testCanvas.getContext('2d').fillRect(0, 0, 2400, 1200);
  const testBlob = await new Promise(r => testCanvas.toBlob(r, 'image/png'));
  const testFile = new File([testBlob], 'paper.png', { type: 'image/png' });
  const compressed = await compressImageForVision(testFile);
  ok('image compressed to jpeg data url', compressed.startsWith('data:image/jpeg;base64,') && compressed.length < 500000, String(compressed.length));
  const imgCheck = new Image();
  await new Promise((res, rej) => { imgCheck.onload = res; imgCheck.onerror = rej; imgCheck.src = compressed; });
  ok('compressed image max edge 1600', Math.max(imgCheck.naturalWidth, imgCheck.naturalHeight) === 1600, `${imgCheck.naturalWidth}x${imgCheck.naturalHeight}`);

  await recognizePaperPhoto({ target: { files: [testFile], value: '' } });
  ok('recognize flow populates review', photoReviewItems.length === 1 && document.getElementById('paper-recognition-area').innerText.includes('黄河入海流'), String(photoReviewItems.length));
  cancelPhotoReview();
  ok('cancel clears review', photoReviewItems.length === 0 && document.getElementById('paper-recognition-area').classList.contains('hidden'));

  // 12. 填空题 / 解答题等非选择题支持
  const mixedQuestions = normalizeVisionQuestions([
    { kind: 'fill', type: 'math', q: '计算 36 + 27 = ____。', answer: ['63'], parse: '36+27=63' },
    { kind: 'fill', type: 'chinese', q: '遥知不是雪，____。', answer: '为有暗香来', parse: '王安石《梅花》' },
    { kind: 'choice', type: 'math', q: '选出正确的数', options: ['A. 1', 'B. 2'], ans: 1, parse: '解析' }
  ]);
  ok('vision keeps fill questions', mixedQuestions.length === 3 && mixedQuestions[0].kind === 'fill' && mixedQuestions[0].answers[0] === '63' && mixedQuestions[0].options.length === 0, JSON.stringify(mixedQuestions));
  ok('vision fill string answer normalized', mixedQuestions[1].kind === 'fill' && mixedQuestions[1].answers[0] === '为有暗香来');
  ok('vision choice kind kept', mixedQuestions[2].kind === 'choice' && mixedQuestions[2].ans === 1);
  const convertedFill = normalizeVisionQuestions([
    { kind: 'fill', type: 'chinese', q: '遥知不是雪，____。', answer: ['为有暗香来'], options: ['A. 为有暗香来', 'B. 春风吹又生', 'C. 处处闻啼鸟', 'D. 粒粒皆辛苦'], ans: 0, parse: '《梅花》' }
  ]);
  ok('fill output with options prefers choice', convertedFill.length === 1 && convertedFill[0].kind === 'choice' && convertedFill[0].ans === 0 && convertedFill[0].options.length === 4, JSON.stringify(convertedFill));

  appState.mistakes = [];
  photoReviewItems = mixedQuestions.slice(0, 1);
  renderPhotoReview();
  ok('photo review hides fill answer by default', !document.getElementById('paper-recognition-area').innerText.includes('参考答案') && !document.getElementById('paper-recognition-area').innerText.includes('36+27=63'));
  togglePhotoReviewAnswers();
  ok('photo review shows fill reference answer', document.getElementById('paper-recognition-area').innerText.includes('参考答案') && document.getElementById('paper-recognition-area').innerText.includes('63'));
  togglePhotoReviewAnswers();
  confirmPhotoReview();
  ok('fill mistake added', appState.mistakes.length === 1 && appState.mistakes[0].kind === 'fill' && appState.mistakes[0].answers[0] === '63', JSON.stringify(appState.mistakes));
  ok('mistake list hides fill answer by default', !document.getElementById('mistakes-list').innerText.includes('参考答案'));
  toggleMistakeAnswers();
  ok('mistake list shows fill answer when toggled', document.getElementById('mistakes-list').innerText.includes('参考答案'));
  toggleMistakeAnswers();

  isMistakeMode = true;
  renderQuiz();
  const fillInput = document.getElementById(`mistake_input_${appState.mistakes[0].id}`);
  ok('mistake mode renders fill input', document.querySelectorAll('#questions-list input[type=radio]').length === 0 && !!fillInput);
  fillInput.value = '６３';
  submitQuiz();
  await new Promise(r => setTimeout(r, 50));
  ok('fill answer accepted and cleared', appState.mistakes.length === 0, String(appState.mistakes.length));

  appState.mistakes = [{ id: 99901, kind: 'fill', type: 'math', q: '计算 36 + 27 = ____。', options: [], ans: -1, answers: ['63'], parse: '解析', _shuffled: true }];
  renderQuiz();
  document.getElementById('mistake_input_99901').value = '62';
  submitQuiz();
  await new Promise(r => setTimeout(r, 50));
  ok('wrong fill answer stays in notebook', appState.mistakes.length === 1);
  isMistakeMode = false;
  renderQuiz();
  appState.mistakes = [];
  renderState();

  // 13. 连续打卡奖励与积分明细
  ok('streak bonus calculation', calcStreakBonus(1) === 0 && calcStreakBonus(2) === 2 && calcStreakBonus(6) === 6 && calcStreakBonus(7) === 14 && calcStreakBonus(14) === 28, `${calcStreakBonus(1)},${calcStreakBonus(2)},${calcStreakBonus(7)},${calcStreakBonus(14)}`);

  if (typeof confetti !== 'function') window.confetti = () => {};
  appState.completedDates = [];
  appState.dailyResults = {};
  appState.score = 0;
  appState.pointsHistory = [];
  appState.streak = 1;
  appState.lastCheckInDate = new Date(Date.now() - 86400000).toDateString();
  isMistakeMode = false;
  renderAll();
  currentQuizData.slice(0, 2).forEach(q => {
    const el = document.querySelector(`input[name="q_${q.id}"][value="${q.ans}"]`);
    if (el) el.checked = true;
  });
  const bonusAnswerEl = document.querySelector(`input[name="bonus_q_${currentBonusData.id}"][value="${currentBonusData.ans}"]`);
  if (bonusAnswerEl) bonusAnswerEl.checked = true;
  submitQuiz();
  await new Promise(r => setTimeout(r, 50));
  ok('streak day 2 awards bonus', appState.streak === 2 && appState.score === 9, `streak=${appState.streak} score=${appState.score}`);
  ok('daily result records streak bonus', appState.dailyResults[today] && appState.dailyResults[today].streakBonus === 2 && appState.dailyResults[today].total === 9, JSON.stringify(appState.dailyResults[today]));
  ok('points ledger has three entries', appState.pointsHistory.length === 3 && appState.pointsHistory.some(h => h.reason.includes('连续打卡奖励') && h.delta === 2) && appState.pointsHistory.some(h => h.reason.includes('附加') && h.delta === 5) && appState.pointsHistory.some(h => h.reason.includes('基础题') && h.delta === 2), JSON.stringify(appState.pointsHistory));
  ok('points ledger balance matches score', appState.pointsHistory[0].balance === 9);

  appState.completedDates = [];
  delete appState.dailyResults[today];
  appState.score = 0;
  appState.pointsHistory = [];
  appState.streak = 6;
  appState.lastCheckInDate = new Date(Date.now() - 86400000).toDateString();
  renderAll();
  submitQuiz();
  await new Promise(r => setTimeout(r, 50));
  ok('7-day streak doubles bonus', appState.streak === 7 && appState.score === 14 && appState.pointsHistory[0].delta === 14 && appState.pointsHistory[0].detail.includes('双倍'), JSON.stringify(appState.pointsHistory[0]));

  appState.completedDates = [];
  delete appState.dailyResults[today];
  appState.score = 0;
  appState.pointsHistory = [];
  appState.streak = 0;
  appState.lastCheckInDate = '';
  renderAll();
  submitQuiz();
  await new Promise(r => setTimeout(r, 50));
  ok('streak day 1 has no bonus', appState.streak === 1 && appState.score === 0 && appState.pointsHistory.length === 0, `streak=${appState.streak} score=${appState.score} history=${appState.pointsHistory.length}`);

  appState.score = 30;
  appState.pointsHistory = [];
  appState.rewards = [{ name: '测试奖品', cost: 10 }];
  renderAll();
  redeemReward(0);
  ok('redemption recorded in ledger', appState.score === 20 && appState.pointsHistory.length === 1 && appState.pointsHistory[0].delta === -10 && appState.pointsHistory[0].reason.includes('兑换'), JSON.stringify(appState.pointsHistory));
  document.getElementById('manual-score-input').value = '25';
  updateScoreManually();
  ok('manual adjustment recorded in ledger', appState.pointsHistory.length === 2 && appState.pointsHistory[0].delta === 5 && appState.pointsHistory[0].balance === 25 && appState.pointsHistory[0].reason.includes('手动'), JSON.stringify(appState.pointsHistory));

  ok('points history collapsed by default', document.getElementById('points-history-content').classList.contains('hidden'));
  ok('points history at page bottom', document.querySelector('main').lastElementChild && document.querySelector('main').lastElementChild.id === 'points-history-container');
  ok('old separate redemption history removed', !document.getElementById('redemption-history-list') && !document.getElementById('history-count'));
  togglePointsHistory();
  ok('points history expands with entries', !document.getElementById('points-history-content').classList.contains('hidden') && document.getElementById('points-history-content').innerText.includes('测试奖品'), document.getElementById('points-history-content').innerText.slice(0, 80));
  setPointsHistoryFilter('income');
  const historyContentEl = document.getElementById('points-history-content');
  ok('points filter income only', historyContentEl.innerText.includes('家长手动调整积分') && !historyContentEl.innerText.includes('测试奖品'), historyContentEl.innerText.slice(0, 120));
  setPointsHistoryFilter('expense');
  ok('points filter expense only', historyContentEl.innerText.includes('测试奖品') && !historyContentEl.innerText.includes('家长手动调整积分'), historyContentEl.innerText.slice(0, 120));
  setPointsHistoryFilter('all');
  setPointsHistorySearch('测试');
  const historyListEl = document.getElementById('points-history-list');
  ok('points search filters list', historyListEl.innerText.includes('测试奖品') && !historyListEl.innerText.includes('家长手动调整积分'), historyListEl.innerText.slice(0, 100));
  setPointsHistorySearch('没有这个记录');
  ok('points search empty state', historyListEl.innerText.includes('没有符合条件'));
  setPointsHistorySearch('');
  togglePointsHistory();
  ok('points history collapses again', document.getElementById('points-history-content').classList.contains('hidden'));

  appState.pointsHistory = [];
  appState.redemptionHistory = [{ name: '旧奖品', cost: 15, time: '12/1 10:00' }];
  migrateLegacyRedemptionHistory();
  ok('legacy redemption migrated to ledger', appState.pointsHistory.length === 1 && appState.pointsHistory[0].delta === -15 && appState.pointsHistory[0].detail === '旧奖品', JSON.stringify(appState.pointsHistory));
  migrateLegacyRedemptionHistory();
  ok('legacy redemption migration idempotent', appState.pointsHistory.length === 1);

  appState.pointsHistory = [];
  appState.redemptionHistory = [{ name: '旧奖品', cost: 5, time: '12/1 10:00' }];
  appState.score = 0;
  migrateLegacyRedemptionHistory();
  ensurePointsHistoryBaseline('启用积分明细前已有的积分');
  ok('legacy redemption gets matching opening income', appState.pointsHistory.length === 2 && appState.pointsHistory.some(h => h.reason === '期初积分' && h.delta === 5), JSON.stringify(appState.pointsHistory));
  migrateLegacyRedemptionHistory();
  ensurePointsHistoryBaseline('启用积分明细前已有的积分');
  ok('ledger reconciliation is idempotent', appState.pointsHistory.length === 2, String(appState.pointsHistory.length));

  // 14. 心愿奖品管理合并在商城内
  const shopManageBox = document.getElementById('shop-rewards-manage');
  ok('shop reward management lives inside shop', document.getElementById('shop-container').contains(shopManageBox) && document.getElementById('shop-container').contains(document.getElementById('reward-name')));
  ok('top parent panel no longer has reward manager', !document.getElementById('parent-panel').contains(document.getElementById('parent-rewards-manage-list')));
  ok('shop reward management hidden by default', shopManageBox.classList.contains('hidden'));
  window.prompt = () => '0000';
  toggleShopRewardsManage();
  ok('shop reward management rejects wrong pin', shopManageBox.classList.contains('hidden'));
  window.prompt = () => '8888';
  toggleShopRewardsManage();
  ok('shop reward management opens inline after pin', !shopManageBox.classList.contains('hidden') && document.getElementById('parent-settings-content').classList.contains('hidden'));
  document.getElementById('reward-name').value = '新测试心愿';
  document.getElementById('reward-cost').value = '8';
  addReward();
  ok('add reward from shop management works', appState.rewards.some(r => r.name === '新测试心愿' && r.cost === 8), JSON.stringify(appState.rewards));
  toggleShopRewardsManage();
  ok('shop reward management closes again', shopManageBox.classList.contains('hidden') && document.getElementById('shop-rewards-manage-btn').innerText.includes('家长设置'));

  const pre = document.createElement('pre');
  pre.id = 'test-results';
  pre.textContent = out.join('\n');
  document.body.appendChild(pre);
})();
