(function () {
  'use strict';

  var STORAGE_KEY = 'audioHelperSettings';
  var API_BASE = 'https://generativelanguage.googleapis.com/v1beta/';
  var TARGET_RATE = 16000;   // частота звука, которую отправляем в Gemini
  var MAX_SECONDS = 120;     // максимальная длина одной записи
  var MIN_SECONDS = 0.7;     // короче — считаем случайным нажатием
  var MIN_PEAK = 0.003;      // тише — считаем тишиной
  var CONFIRM_CHUNKS = 3;    // сколько подряд кусочков звука считаем началом речи (~0,25 с)
  var PRE_ROLL = 5;          // сколько звука брать до начала речи (~0,4 с)
  var PRE_RING = 140;        // сколько звука помнить до речи (~12 с), если придётся ответить вручную
  var TAIL_CHUNKS = 6;       // сколько тишины оставлять после речи (~0,5 с)
  var MIN_SPEECH_MS = 500;   // речь короче — считаем шумом и не отправляем
  var MEMORY_TURNS = 4;      // сколько прошлых вопросов помнить, если включена память

  var DEFAULTS = {
    apiKey: '',
    format: 'answer',
    customPrompt: '',
    pause: 4,
    sensitivity: 5,
    continuous: true,
    voice: 'text',
    rate: 1,
    model: 'fast',
    modelFast: 'gemini-4-hydrogen',
    modelSmart: 'gemini-4-argon',
    modelList: [],
    memory: false,
    answerSize: 36,
    answerColor: '#F2F5F8',
    answerBg: '#0F2A25'
  };

  var FORMAT_LABELS = {
    answer: 'Только ответ',
    letter: 'Только буква',
    short: 'Коротко',
    long: 'Подробно',
    custom: 'Свой промпт'
  };

  /* ================= Чистые функции (их можно проверять отдельно) ================= */

  function clamp(n, min, max, fallback) {
    n = Number(n);
    if (!isFinite(n)) { return fallback; }
    return Math.min(max, Math.max(min, n));
  }


  function rmsOf(data) {
    var sum = 0;
    for (var i = 0; i < data.length; i++) { sum += data[i] * data[i]; }
    return Math.sqrt(sum / (data.length || 1));
  }

  // Чувствительность 1..10 -> минимальная громкость, которую считаем голосом.
  function minThreshold(sensitivity) {
    return 0.03 / Math.pow(1.5, clamp(sensitivity, 1, 10, 5) - 1);
  }

  // Следит за громкостью по кусочкам звука: понимает, когда речь началась
  // и сколько времени после неё стоит тишина. Сам подстраивается под шум в комнате.
  function createGate(minThr, pauseMs) {
    var g = {
      minThr: minThr, pauseMs: pauseMs, nf: null, thr: minThr, run: 0,
      speech: false, speechStartT: 0, lastVoiceT: 0, silenceMs: 0, pauseReached: false
    };
    g.feed = function (rms, t) {
      if (g.nf === null) { g.nf = Math.min(rms, 0.01); }
      g.thr = Math.max(g.minThr, g.nf * 2.5);
      var voice = rms > g.thr;
      if (voice) {
        g.run++;
        if (g.speech || g.run >= CONFIRM_CHUNKS) {
          if (!g.speech) { g.speech = true; g.speechStartT = t; }
          g.lastVoiceT = t;
        }
        g.nf += (rms - g.nf) * 0.0005;
      } else {
        g.run = 0;
        g.nf += (rms - g.nf) * (rms < g.nf ? 0.2 : 0.02);
      }
      g.nf = Math.min(0.03, Math.max(0.0003, g.nf));
      g.silenceMs = g.speech ? t - g.lastVoiceT : 0;
      g.pauseReached = g.speech && g.silenceMs >= g.pauseMs;
      return g;
    };
    return g;
  }

  // Определяет язык ответа для выбора голоса.
  function detectLang(text) {
    var t = String(text || '');
    var cyr = (t.match(/[А-Яа-яЁёІіЇїЄєҐґ]/g) || []).length;
    var lat = (t.match(/[A-Za-z]/g) || []).length;
    if (lat > cyr) { return 'en-US'; }
    if (/[іїєґІЇЄҐ]/.test(t)) { return 'uk-UA'; }
    if (/[ыэъёЫЭЪЁ]/.test(t)) { return 'ru-RU'; }
    return 'uk-UA';
  }

  // Одну букву («Б») голос читает странно, поэтому добавляем слово «Відповідь».
  function speechText(answer, lang) {
    var a = String(answer || '').trim();
    if (a.length > 0 && a.length <= 2) {
      var pre = lang.indexOf('uk') === 0 ? 'Відповідь' : (lang.indexOf('ru') === 0 ? 'Ответ' : 'Answer');
      return pre + ': ' + a;
    }
    return a;
  }

  // Режет длинный текст на куски по предложениям: iPhone иногда обрывает слишком длинную речь.
  function splitForSpeech(text, max) {
    max = max || 180;
    var sentences = String(text || '').replace(/\s+/g, ' ').trim().match(/[^.!?…]+[.!?…]*/g) || [];
    var pieces = [];
    sentences.forEach(function (s) {
      s = s.trim();
      while (s.length > max) {
        var cut = s.lastIndexOf(' ', max);
        if (cut < 40) { cut = max; }
        pieces.push(s.slice(0, cut).trim());
        s = s.slice(cut).trim();
      }
      if (s) { pieces.push(s); }
    });
    var out = [];
    var cur = '';
    pieces.forEach(function (piece) {
      if (cur && (cur + ' ' + piece).length > max) { out.push(cur); cur = piece; }
      else { cur = cur ? cur + ' ' + piece : piece; }
    });
    if (cur) { out.push(cur); }
    return out;
  }

  // Выбирает лучший установленный голос для языка (улучшенные и системные лучше).
  function pickVoice(voices, lang) {
    var want = String(lang).toLowerCase().replace('_', '-');
    var base = want.split('-')[0];
    var best = null;
    var bestScore = -1;
    (voices || []).forEach(function (v) {
      var l = String(v.lang || '').toLowerCase().replace('_', '-');
      var score = -1;
      if (l === want) { score = 2; } else if (l.split('-')[0] === base) { score = 1; }
      if (score < 0) { return; }
      if (/enhanced|premium|siri|natural/i.test(v.name || '')) { score += 0.5; }
      if (v.localService) { score += 0.2; }
      if (score > bestScore) { best = v; bestScore = score; }
    });
    return best;
  }

  function mergeChunks(chunks) {
    var total = 0;
    var i;
    for (i = 0; i < chunks.length; i++) { total += chunks[i].length; }
    var out = new Float32Array(total);
    var offset = 0;
    for (i = 0; i < chunks.length; i++) {
      out.set(chunks[i], offset);
      offset += chunks[i].length;
    }
    return out;
  }

  function peakOf(data) {
    var p = 0;
    for (var i = 0; i < data.length; i++) {
      var v = data[i] < 0 ? -data[i] : data[i];
      if (v > p) { p = v; }
    }
    return p;
  }

  // Уменьшает частоту звука усреднением (для речи этого достаточно).
  function downsample(data, fromRate, toRate) {
    if (fromRate <= toRate) { return { data: data, rate: fromRate }; }
    var ratio = fromRate / toRate;
    var n = Math.floor(data.length / ratio);
    var out = new Float32Array(n);
    for (var i = 0; i < n; i++) {
      var s = Math.floor(i * ratio);
      var e = Math.min(data.length, Math.floor((i + 1) * ratio));
      if (e <= s) { e = s + 1; }
      var sum = 0;
      for (var j = s; j < e; j++) { sum += data[j]; }
      out[i] = sum / (e - s);
    }
    return { data: out, rate: toRate };
  }

  // Усиливает тихую запись (если микрофон далеко), но не больше чем в 10 раз.
  function normalize(data, peak) {
    if (peak <= 0) { return data; }
    var gain = Math.min(10, 0.8 / peak);
    if (gain <= 1.05) { return data; }
    var out = new Float32Array(data.length);
    for (var i = 0; i < data.length; i++) { out[i] = data[i] * gain; }
    return out;
  }

  function encodeWav(samples, rate) {
    var bytes = samples.length * 2;
    var buf = new ArrayBuffer(44 + bytes);
    var v = new DataView(buf);
    function str(offset, text) {
      for (var k = 0; k < text.length; k++) { v.setUint8(offset + k, text.charCodeAt(k)); }
    }
    str(0, 'RIFF');
    v.setUint32(4, 36 + bytes, true);
    str(8, 'WAVE');
    str(12, 'fmt ');
    v.setUint32(16, 16, true);
    v.setUint16(20, 1, true);          // PCM
    v.setUint16(22, 1, true);          // моно
    v.setUint32(24, rate, true);
    v.setUint32(28, rate * 2, true);
    v.setUint16(32, 2, true);
    v.setUint16(34, 16, true);
    str(36, 'data');
    v.setUint32(40, bytes, true);
    for (var i = 0; i < samples.length; i++) {
      var s = Math.max(-1, Math.min(1, samples[i]));
      v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7FFF, true);
    }
    return new Uint8Array(buf);
  }

  function toBase64(bytes) {
    var STEP = 0x8000;
    var parts = [];
    for (var i = 0; i < bytes.length; i += STEP) {
      parts.push(String.fromCharCode.apply(null, bytes.subarray(i, i + STEP)));
    }
    return btoa(parts.join(''));
  }

  function asText(v) {
    if (v === null || v === undefined) { return ''; }
    if (typeof v === 'string') { return v.trim(); }
    try { return JSON.stringify(v); } catch (e) { return String(v); }
  }

  function parseModelReply(text) {
    var t = String(text || '').trim();
    t = t.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
    function fromObject(o) {
      if (Array.isArray(o)) { o = o[0]; }
      if (o && typeof o === 'object') {
        return { question: asText(o.question), answer: asText(o.answer) };
      }
      return null;
    }
    try {
      var r = fromObject(JSON.parse(t));
      if (r) { return r; }
    } catch (e) { /* не JSON */ }
    var m = t.match(/\{[\s\S]*\}/);
    if (m) {
      try {
        var r2 = fromObject(JSON.parse(m[0]));
        if (r2) { return r2; }
      } catch (e2) { /* не JSON */ }
    }
    return { question: '', answer: t };
  }

  function extractText(data) {
    var cand = data && data.candidates && data.candidates[0];
    var parts = cand && cand.content && cand.content.parts;
    if (!parts) { return ''; }
    var out = [];
    for (var i = 0; i < parts.length; i++) {
      if (parts[i] && typeof parts[i].text === 'string' && !parts[i].thought) { out.push(parts[i].text); }
    }
    return out.join('').trim();
  }

  function emptyReason(data) {
    var block = data && data.promptFeedback && data.promptFeedback.blockReason;
    if (block) { return 'Gemini отказался отвечать на этот запрос (' + block + ').'; }
    var cand = data && data.candidates && data.candidates[0];
    var fin = cand && cand.finishReason;
    if (fin && fin !== 'STOP') { return 'Gemini остановил ответ (' + fin + '). Попробуй ещё раз.'; }
    return 'Gemini вернул пустой ответ. Попробуй ещё раз.';
  }

  function friendlyError(status, message, model) {
    var msg = String(message || '');
    if (status === 400) {
      if (/api key|api_key|key not valid|invalid.*key/i.test(msg)) {
        return 'Ключ Gemini не подошёл. Проверь, что он вставлен целиком, без пробелов.';
      }
      if (/audio|mime|unsupported|modality/i.test(msg)) {
        return 'Эта модель не приняла аудио. Выбери другую модель в настройках. (' + msg + ')';
      }
      return 'Gemini не принял запрос: ' + msg;
    }
    if (status === 401 || status === 403) {
      return 'Нет доступа с этим ключом. Возможно, эта модель недоступна на бесплатном ключе: выбери другую модель в настройках. ' + (msg ? '(' + msg + ')' : '');
    }
    if (status === 404) {
      return 'Модель «' + (model || '?') + '» не найдена. В настройках нажми «Проверить ключ и модели» и выбери модель из списка.';
    }
    if (status === 429) {
      return 'Достигнут лимит запросов. Подожди минуту или выбери другую модель.';
    }
    if (status >= 500) {
      return 'Сервер Gemini временно не отвечает. Попробуй ещё раз.';
    }
    return 'Ошибка Gemini (' + status + '): ' + msg;
  }

  function micError(e) {
    var n = e && e.name;
    if (n === 'NotAllowedError' || n === 'SecurityError') {
      return 'Нет доступа к микрофону. Разреши его в запросе браузера. Если ты отказал раньше: Настройки iPhone → Safari → Микрофон.';
    }
    if (n === 'NotFoundError') { return 'Микрофон не найден.'; }
    if (n === 'NotReadableError') { return 'Микрофон занят другим приложением. Закрой его и попробуй снова.'; }
    return 'Не удалось включить микрофон: ' + (e && e.message ? e.message : n);
  }

  function buildSystemPrompt(s) {
    var base =
      'Ты помощник, который слушает аудиозапись с вопросом и отвечает на него. ' +
      'Речь чаще всего на украинском, иногда на русском или английском. ' +
      'Если в записи звучат варианты ответа, они могут идти и до вопроса, и после него; учти все. ' +
      'Верни ТОЛЬКО JSON без пояснений и без markdown, в формате ' +
      '{"question":"дословная расшифровка того, что сказали","answer":"ответ"}. ' +
      'Поле answer пиши на том же языке, на котором задан вопрос. ' +
      'Если речи нет или её невозможно разобрать, в answer напиши «Не расслышал, повтори».';
    var fmt;
    switch (s.format) {
      case 'letter':
        fmt = 'В answer напиши ТОЛЬКО одну букву (или цифру) правильного варианта так, как она звучала в записи (А, Б, В, Г или 1, 2, 3, 4). ' +
          'Если варианты назвали без букв, пронумеруй их по порядку: А, Б, В, Г. ' +
          'Если вариантов в записи нет, коротко напиши сам ответ.';
        break;
      case 'short':
        fmt = 'В answer напиши короткий ответ: одно-два предложения.';
        break;
      case 'long':
        fmt = 'В answer напиши подробный ответ с объяснением, не больше шести предложений.';
        break;
      case 'custom':
        fmt = 'Формат поля answer задаёт пользователь: ' + (String(s.customPrompt || '').trim() || 'отвечай коротко и по делу') + '.';
        break;
      default:
        fmt = 'В answer напиши только сам ответ, без вступлений и пояснений. ' +
          'Если в записи были варианты, напиши правильный вариант: букву и его текст.';
    }
    return base + ' ' + fmt;
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      detectLang: detectLang, speechText: speechText, splitForSpeech: splitForSpeech, pickVoice: pickVoice,
      clamp: clamp, rmsOf: rmsOf, minThreshold: minThreshold, createGate: createGate,
      CONFIRM_CHUNKS: CONFIRM_CHUNKS, mergeChunks: mergeChunks, peakOf: peakOf, downsample: downsample,
      normalize: normalize, encodeWav: encodeWav, toBase64: toBase64,
      parseModelReply: parseModelReply, extractText: extractText, emptyReason: emptyReason,
      friendlyError: friendlyError, micError: micError, buildSystemPrompt: buildSystemPrompt
    };
  }
  if (typeof document === 'undefined') { return; }

  /* ================= Настройки ================= */

  function $(sel, root) { return (root || document).querySelector(sel); }
  function $$(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }

  function load() {
    var saved = {};
    try {
      var raw = localStorage.getItem(STORAGE_KEY);
      if (raw) { saved = JSON.parse(raw) || {}; }
    } catch (e) { saved = {}; }
    var s = {};
    Object.keys(DEFAULTS).forEach(function (k) { s[k] = DEFAULTS[k]; });
    Object.keys(saved).forEach(function (k) { if (k in DEFAULTS) { s[k] = saved[k]; } });
    s.pause = clamp(s.pause, 1, 10, DEFAULTS.pause);
    s.sensitivity = clamp(s.sensitivity, 1, 10, DEFAULTS.sensitivity);
    s.continuous = !!s.continuous;
    s.rate = clamp(s.rate, 0.7, 1.5, 1);
    s.answerSize = clamp(s.answerSize, 16, 72, DEFAULTS.answerSize);
    if (!FORMAT_LABELS[s.format]) { s.format = DEFAULTS.format; }
    if (['text', 'voice', 'both'].indexOf(s.voice) === -1) { s.voice = DEFAULTS.voice; }
    if (['fast', 'smart'].indexOf(s.model) === -1) { s.model = DEFAULTS.model; }
    s.memory = !!s.memory;
    s.apiKey = String(s.apiKey || '');
    s.customPrompt = String(s.customPrompt || '');
    s.answerColor = String(s.answerColor || DEFAULTS.answerColor);
    s.answerBg = String(s.answerBg || DEFAULTS.answerBg);
    s.modelFast = String(s.modelFast || DEFAULTS.modelFast);
    s.modelSmart = String(s.modelSmart || DEFAULTS.modelSmart);
    s.modelList = Array.isArray(s.modelList)
      ? s.modelList.filter(function (n) { return typeof n === 'string'; })
      : [];
    return s;
  }

  var settings = load();

  function save() {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(settings)); } catch (e) { /* память недоступна */ }
  }

  function set(key, value) {
    settings[key] = value;
    save();
    render();
  }

  function currentModel() {
    return settings.model === 'smart' ? settings.modelSmart : settings.modelFast;
  }

  /* ---------- Навигация ---------- */

  function show(name) {
    $$('.screen').forEach(function (el) {
      el.classList.toggle('active', el.dataset.screen === name);
    });
    var tabName = name === 'appearance' ? 'settings' : name;
    $$('.tab').forEach(function (btn) {
      var on = btn.dataset.go === tabName;
      btn.classList.toggle('active', on);
      if (on) { btn.setAttribute('aria-current', 'page'); } else { btn.removeAttribute('aria-current'); }
    });
    var body = $('.screen.active .screen-body');
    if (body) { body.scrollTop = 0; }
  }

  /* ---------- Отрисовка настроек ---------- */

  function render() {
    var root = document.documentElement.style;
    root.setProperty('--answer-size', settings.answerSize + 'px');
    root.setProperty('--answer-color', settings.answerColor);
    root.setProperty('--answer-bg', settings.answerBg);

    $('#mode-chip-label').textContent = FORMAT_LABELS[settings.format];
    $('#pause-value').textContent = settings.pause + ' с';
    $('#sensitivity-value').textContent = String(settings.sensitivity);
    $('#continuous').checked = settings.continuous;
    $('#size-value').textContent = String(settings.answerSize);
    $('#custom-wrap').hidden = settings.format !== 'custom';
    $('#memory').checked = settings.memory;

    $$('input[name="format"]').forEach(function (el) {
      el.checked = el.value === settings.format;
    });

    $$('[data-group]').forEach(function (btn) {
      var on = settings[btn.dataset.group] === btn.dataset.value;
      btn.classList.toggle('selected', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    });

    $$('[data-color-key]').forEach(function (btn) {
      var current = String(settings[btn.dataset.colorKey]).toLowerCase();
      var on = current === btn.dataset.color.toLowerCase();
      btn.classList.toggle('selected', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    });

    $('#rate-value').textContent = settings.rate.toFixed(1) + '×';
  }

  function fillSelect(sel, current) {
    var list = settings.modelList.slice();
    if (list.indexOf(current) === -1) { list.unshift(current); }
    sel.innerHTML = '';
    list.forEach(function (name) {
      var o = document.createElement('option');
      o.value = name;
      o.textContent = name;
      if (name === current) { o.selected = true; }
      sel.appendChild(o);
    });
  }

  function fillModelSelects() {
    fillSelect($('#model-fast'), settings.modelFast);
    fillSelect($('#model-smart'), settings.modelSmart);
  }

  function fillForm() {
    $('#api-key').value = settings.apiKey;
    $('#custom-prompt').value = settings.customPrompt;
    $('#pause').value = String(settings.pause);
    $('#sensitivity').value = String(settings.sensitivity);
    $('#size').value = String(settings.answerSize);
    $('#rate').value = String(settings.rate);
    fillModelSelects();
  }

  /* ---------- Проверка ключа и список моделей ---------- */

  function keyStatus(text, kind) {
    var el = $('#key-status');
    el.textContent = text;
    el.classList.toggle('ok', kind === 'ok');
    el.classList.toggle('err', kind === 'err');
  }

  function checkKey() {
    if (!settings.apiKey) { keyStatus('Сначала вставь ключ Gemini в поле выше.', 'err'); return; }
    keyStatus('Проверяю…');
    $('#check-key').disabled = true;
    fetch(API_BASE + 'models?pageSize=200&key=' + encodeURIComponent(settings.apiKey))
      .then(function (res) {
        return res.json().catch(function () { return null; }).then(function (data) {
          if (!res.ok) {
            var m = data && data.error && data.error.message;
            keyStatus(friendlyError(res.status, m, ''), 'err');
            return;
          }
          var names = (data && data.models ? data.models : [])
            .filter(function (m) { return (m.supportedGenerationMethods || []).indexOf('generateContent') !== -1; })
            .map(function (m) { return String(m.name).replace(/^models\//, ''); })
            .filter(function (n) { return /^gemini/i.test(n) && !/tts|image|embed|live/i.test(n); })
            .sort();
          settings.modelList = names;
          save();
          fillModelSelects();
          keyStatus('Ключ работает. Доступных моделей: ' + names.length + '. Выбери их ниже.', 'ok');
        });
      })
      .catch(function () { keyStatus('Нет связи с Gemini. Проверь интернет.', 'err'); })
      .then(function () { $('#check-key').disabled = false; });
  }

  /* ================= Экран «Слушать» ================= */

  var starting = false;     // включаем микрофон (ждём разрешения)
  var rec = null;           // идёт сессия прослушивания
  var pending = 0;          // сколько вопросов сейчас ждут ответа от Gemini
  var lastError = null;     // последняя ошибка для показа в карточке статуса
  var turns = [];           // последние вопросы и ответы (для «памяти»)
  var queue = Promise.resolve();
  var speaking = false;     // телефон сейчас читает ответ вслух
  var speakToken = 0;
  var speakWatchdog = null;
  var blockedUntil = 0;     // до этого момента микрофон игнорируем (эхо после озвучки)
  var lastSpoken = { text: '', lang: 'uk-UA' };
  var voiceWarned = false;
  var wakeLock = null;

  function refreshStatus() {
    var listening = !!rec;
    var title, sub, fill = 0;
    if (starting) {
      title = 'Включаю микрофон…';
      sub = 'Если появится запрос, разреши доступ к микрофону.';
    } else if (lastError) {
      title = lastError.title;
      sub = lastError.sub;
    } else if (speaking) {
      title = 'Читаю ответ…';
      sub = listening ? 'Микрофон на паузе, пока звучит ответ' : 'Нажми на динамик, чтобы остановить';
    } else if (listening) {
      var g = rec.seg.gate;
      title = pending > 0 ? 'Думаю…' : 'Слушаю…';
      if (!g.speech) {
        sub = 'Говори — отвечу после паузы ' + settings.pause + ' с';
      } else if (g.silenceMs < 400) {
        sub = 'Слышу голос…';
      } else {
        sub = 'Тишина ' + Math.floor(g.silenceMs / 1000) + ' из ' + settings.pause + ' с';
        fill = Math.min(100, g.silenceMs / (settings.pause * 1000) * 100);
      }
    } else if (pending > 0) {
      title = 'Думаю…';
      sub = currentModel();
    } else {
      title = 'Готов слушать';
      sub = 'Нажми на микрофон и задай вопрос';
    }
    var card = $('#status-card');
    card.classList.toggle('recording', listening);
    card.classList.toggle('thinking', !listening && pending > 0 && !lastError);
    card.classList.toggle('error', !!lastError && !starting);
    $('.controls').classList.toggle('recording', listening);
    $('#status-title').textContent = title;
    $('#status-sub').textContent = sub;
    $('#silence-fill').style.width = fill + '%';
    $('#btn-mic').setAttribute('aria-label', listening ? 'Остановить запись' : 'Начать запись');
    $('#mic-label').textContent = listening ? 'Идёт запись' : 'Запись';
    $('#btn-mic').disabled = starting;
    $('#btn-now').disabled = starting;
    $('#btn-speaker').setAttribute('aria-pressed', speaking ? 'true' : 'false');
    $('#btn-speaker').setAttribute('aria-label', speaking ? 'Остановить озвучку' : 'Повторить ответ вслух');
    $('#speaker-label').textContent = speaking ? 'Стоп' : 'Озвучить';
  }

  function setError(title, sub) {
    lastError = { title: title, sub: sub };
    refreshStatus();
  }

  // Подсказка, которая сама пропадает через несколько секунд.
  function setNotice(title, sub) {
    var mine = { title: title, sub: sub };
    lastError = mine;
    refreshStatus();
    setTimeout(function () { if (lastError === mine) { lastError = null; refreshStatus(); } }, 6000);
  }

  /* ---------- Экран не гаснет ---------- */

  function acquireWakeLock() {
    try {
      if (navigator.wakeLock && navigator.wakeLock.request) {
        navigator.wakeLock.request('screen').then(function (l) {
          if (!rec) { l.release(); return; }
          wakeLock = l;
        }, function () { /* не вышло, ничего страшного */ });
      }
    } catch (e) { /* не поддерживается */ }
  }

  function releaseWakeLock() {
    var l = wakeLock;
    wakeLock = null;
    try { if (l && l.release) { l.release(); } } catch (e) { /* ок */ }
  }

  /* ---------- Озвучка ---------- */

  function voicesList() {
    try { return window.speechSynthesis ? window.speechSynthesis.getVoices() : []; } catch (e) { return []; }
  }

  // iPhone разрешает голос только после нажатия: «будим» его беззвучной фразой.
  function unlockSpeech() {
    try {
      if (window.speechSynthesis && typeof SpeechSynthesisUtterance !== 'undefined') {
        var u = new SpeechSynthesisUtterance(' ');
        u.volume = 0;
        window.speechSynthesis.speak(u);
      }
    } catch (e) { /* ок */ }
  }

  function setSpeaking(on) {
    speaking = on;
    if (!on) { blockedUntil = Date.now() + 400; }
    if (rec) { rec.seg = newSeg(); }   // что услышали за время озвучки — выбрасываем
    refreshStatus();
  }

  function finishSpeaking(token) {
    if (token !== speakToken) { return; }
    clearTimeout(speakWatchdog);
    setSpeaking(false);
  }

  function stopSpeaking() {
    speakToken++;
    clearTimeout(speakWatchdog);
    try { if (window.speechSynthesis) { window.speechSynthesis.cancel(); } } catch (e) { /* ок */ }
    if (speaking) { setSpeaking(false); }
  }

  function speak(text, lang, quiet) {
    if (!window.speechSynthesis || typeof SpeechSynthesisUtterance === 'undefined') {
      if (!quiet) { setNotice('Озвучка недоступна', 'Этот браузер не умеет читать вслух.'); }
      return;
    }
    var spoken = speechText(text, lang);
    if (!spoken) { return; }
    stopSpeaking();
    var token = ++speakToken;
    var all = voicesList();
    var voice = pickVoice(all, lang);
    if (!voice && all.length && !voiceWarned && !quiet) {
      voiceWarned = true;
      setNotice('Нет голоса для этого языка', 'Читаю стандартным голосом. Скачай нужный: Настройки iPhone → Универсальный доступ → Устный контент → Голоса.');
    }
    var chunks = splitForSpeech(spoken);
    setSpeaking(true);
    speakWatchdog = setTimeout(function () { finishSpeaking(token); }, spoken.length * 110 / settings.rate + 4000);
    chunks.forEach(function (chunk, i) {
      var u = new SpeechSynthesisUtterance(chunk);
      u.lang = lang;
      if (voice) { u.voice = voice; }
      u.rate = settings.rate;
      var last = i === chunks.length - 1;
      u.onend = function () { if (last) { finishSpeaking(token); } };
      u.onerror = function (ev) {
        if (token !== speakToken) { return; }
        if (last) { finishSpeaking(token); }
        if (ev && ev.error === 'not-allowed') {
          setNotice('Озвучка заблокирована', 'Нажми на динамик ещё раз: iPhone разрешает голос только после нажатия.');
        }
      };
      window.speechSynthesis.speak(u);
    });
  }

  function voiceStatus(text, kind) {
    var el = $('#voice-status');
    el.textContent = text;
    el.classList.toggle('ok', kind === 'ok');
    el.classList.toggle('err', kind === 'err');
  }

  function testVoice() {
    var all = voicesList();
    var voice = pickVoice(all, 'uk-UA');
    speak('Привіт! Це Audio Helper. Так звучатиме відповідь.', 'uk-UA', true);
    if (voice) {
      voiceStatus('Голос: ' + voice.name + '. Если ничего не слышно, проверь громкость и беззвучный режим.', 'ok');
    } else if (all.length) {
      voiceStatus('Украинского голоса на телефоне нет, будет стандартный. Скачай его: Настройки iPhone → Универсальный доступ → Устный контент → Голоса → Украинский.', 'err');
    } else {
      voiceStatus('Голоса ещё загружаются. Нажми ещё раз через пару секунд.', 'err');
    }
  }

  function setText(id, text, isPlaceholder) {
    var el = $(id);
    el.textContent = text;
    el.classList.toggle('placeholder', !!isPlaceholder);
  }

  function clearScreen() {
    stopSpeaking();
    lastSpoken = { text: '', lang: 'uk-UA' };
    setText('#transcript-text', 'Здесь появится текст того, что ты скажешь.', true);
    setText('#answer-text', 'Здесь появится ответ.', true);
    $('.answer-body').scrollTop = 0;
    turns = [];
    lastError = null;
    if (rec) { rec.seg = newSeg(); }   // то, что говорилось до этого, выбрасываем
    refreshStatus();
  }

  function newSeg() {
    return {
      gate: createGate(minThreshold(settings.sensitivity), settings.pause * 1000),
      ring: [], chunks: [], started: false, lastVoiceIdx: -1, t: 0
    };
  }

  function applyGateSettings() {
    if (!rec) { return; }
    rec.seg.gate.minThr = minThreshold(settings.sensitivity);
    rec.seg.gate.pauseMs = settings.pause * 1000;
  }

  function startSession() {
    if (rec || starting) { return; }
    lastError = null;
    if (!settings.apiKey) {
      setError('Нужен ключ Gemini', 'Открой «Настройки» и вставь ключ из Google AI Studio.');
      return;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setError('Нет микрофона в браузере', 'Открой приложение в Safari по ссылке https://… (а не из файла).');
      return;
    }
    var AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) {
      setError('Браузер не поддерживается', 'Нужен свежий Safari или Chrome.');
      return;
    }

    starting = true;
    refreshStatus();

    // AudioContext надо создать сразу при нажатии, иначе iPhone его не запустит.
    var ctx = new AC();
    var resumed = ctx.state === 'suspended' ? ctx.resume() : Promise.resolve();

    navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: false, channelCount: 1 }
    }).then(function (stream) {
      return Promise.resolve(resumed).catch(function () { /* продолжим */ }).then(function () {
        if (ctx.state === 'suspended') { return ctx.resume(); }
      }).then(function () { return stream; });
    }).then(function (stream) {
      var source = ctx.createMediaStreamSource(stream);
      var proc = ctx.createScriptProcessor(4096, 1, 1);
      var r = {
        ctx: ctx, stream: stream, source: source, proc: proc,
        rate: ctx.sampleRate, chunkMs: 4096 / ctx.sampleRate * 1000,
        seg: null, timer: null
      };
      r.seg = newSeg();
      proc.onaudioprocess = function (ev) { onAudio(r, ev); };
      source.connect(proc);
      proc.connect(ctx.destination);   // выход тихий, но без него запись может не идти
      r.timer = setInterval(refreshStatus, 200);
      rec = r;
      starting = false;
      acquireWakeLock();
      refreshStatus();
    }).catch(function (e) {
      try { ctx.close(); } catch (e2) { /* уже закрыт */ }
      starting = false;
      setError('Микрофон не включился', micError(e));
    });
  }

  // Вызывается для каждого кусочка звука (примерно 10 раз в секунду).
  function onAudio(r, ev) {
    if (rec !== r) { return; }
    if (speaking || Date.now() < blockedUntil) { return; }
    var seg = r.seg;
    var data = new Float32Array(ev.inputBuffer.getChannelData(0));
    seg.t += r.chunkMs;
    var g = seg.gate.feed(rmsOf(data), seg.t);
    if (!seg.started) {
      seg.ring.push(data);
      if (seg.ring.length > PRE_RING) { seg.ring.shift(); }
      if (g.speech) {
        seg.started = true;
        seg.chunks = seg.ring.slice(-(CONFIRM_CHUNKS + PRE_ROLL));
        seg.lastVoiceIdx = seg.chunks.length - 1;
      }
    } else {
      seg.chunks.push(data);
      if (g.lastVoiceT === seg.t) { seg.lastVoiceIdx = seg.chunks.length - 1; }
    }
    if (g.pauseReached || (seg.started && seg.chunks.length * r.chunkMs >= MAX_SECONDS * 1000)) {
      cutSegment(false);
    }
  }

  // Отрезает сказанное и отправляет в Gemini. manual = нажали «Ответить сейчас».
  function cutSegment(manual) {
    if (!rec) { return; }
    var r = rec;
    var seg = r.seg;
    r.seg = newSeg();

    var chunks;
    if (seg.started) {
      chunks = seg.chunks.slice(0, seg.lastVoiceIdx + 1 + TAIL_CHUNKS);
    } else if (manual) {
      chunks = seg.ring;    // автоматически голос не распознан, берём всё, что накопилось
    } else {
      return;
    }
    var samples = mergeChunks(chunks);
    var seconds = samples.length / r.rate;
    var voiceMs = seg.gate.speech ? seg.gate.lastVoiceT - seg.gate.speechStartT : 0;

    if (!manual && voiceMs < MIN_SPEECH_MS) { refreshStatus(); return; }   // короткий шум
    if (seconds < MIN_SECONDS) {
      if (manual) { setError('Слишком коротко', 'Запись короче секунды. Скажи вопрос полностью и нажми ещё раз.'); }
      return;
    }
    if (peakOf(samples) < MIN_PEAK) {
      if (manual) { setError('Ничего не слышно', 'Микрофон почти ничего не записал. Проверь разрешение на микрофон или подойди ближе.'); }
      return;
    }

    lastError = null;
    enqueue(samples, r.rate);
    if (!settings.continuous) { stopSession(); }
    refreshStatus();
  }

  function stopSession() {
    if (!rec) { return; }
    var r = rec;
    rec = null;
    clearInterval(r.timer);
    r.proc.onaudioprocess = null;
    try { r.proc.disconnect(); } catch (e) { /* ок */ }
    try { r.source.disconnect(); } catch (e) { /* ок */ }
    r.stream.getTracks().forEach(function (t) { t.stop(); });
    try { r.ctx.close(); } catch (e) { /* ок */ }
    releaseWakeLock();
    refreshStatus();
  }

  // Вопросы идут в Gemini строго по очереди, ответы показываются в том же порядке.
  function enqueue(samples, rate) {
    stopSpeaking();
    pending++;
    setText('#transcript-text', '…', true);
    setText('#answer-text', 'Думаю…', true);
    $('.answer-body').scrollTop = 0;
    queue = queue.then(function () {
      return processJob(samples, rate);
    }).then(function () {
      pending--;
      refreshStatus();
    });
  }

  function processJob(samples, rate) {
    var prepared = downsample(normalize(samples, peakOf(samples)), rate, TARGET_RATE);
    var wav = encodeWav(prepared.data, prepared.rate);
    return askGemini(toBase64(wav)).then(function (reply) {
      showResult(reply);
    }, function (err) {
      setText('#transcript-text', '…', true);
      setText('#answer-text', 'Ответ не получен.', true);
      setError('Не получилось', err && err.message ? err.message : String(err));
    });
  }

  function historyContents() {
    var contents = [];
    if (settings.memory) {
      turns.slice(-MEMORY_TURNS).forEach(function (t) {
        contents.push({ role: 'user', parts: [{ text: t.question || '(вопрос не расшифрован)' }] });
        contents.push({ role: 'model', parts: [{ text: JSON.stringify({ question: t.question, answer: t.answer }) }] });
      });
    }
    return contents;
  }

  function askGemini(wavBase64) {
    var model = currentModel();
    var url = API_BASE + 'models/' + encodeURIComponent(model) + ':generateContent?key=' + encodeURIComponent(settings.apiKey);
    var contents = historyContents();
    contents.push({
      role: 'user',
      parts: [
        { inlineData: { mimeType: 'audio/wav', data: wavBase64 } },
        { text: 'Обработай это аудио по инструкции.' }
      ]
    });
    var body = {
      systemInstruction: { parts: [{ text: buildSystemPrompt(settings) }] },
      contents: contents,
      generationConfig: { responseMimeType: 'application/json', temperature: 0.2 }
    };

    var ctrl = new AbortController();
    var timer = setTimeout(function () { ctrl.abort(); }, 60000);

    return fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: ctrl.signal
    }).then(function (res) {
      return res.json().catch(function () { return null; }).then(function (data) {
        if (!res.ok) {
          var m = data && data.error && data.error.message;
          throw new Error(friendlyError(res.status, m, model));
        }
        var text = extractText(data);
        if (!text) { throw new Error(emptyReason(data)); }
        return parseModelReply(text);
      });
    }, function (e) {
      if (e && e.name === 'AbortError') {
        throw new Error('Gemini долго не отвечает (больше минуты). Попробуй ещё раз.');
      }
      throw new Error('Нет связи с Gemini. Проверь интернет.');
    }).then(function (reply) {
      clearTimeout(timer);
      return reply;
    }, function (err) {
      clearTimeout(timer);
      throw err;
    });
  }

  function showResult(reply) {
    var lang = detectLang((reply.question || '') + ' ' + (reply.answer || ''));
    var hidden = settings.voice === 'voice' && !!reply.answer;
    setText('#transcript-text', reply.question || '(не удалось расшифровать)', !reply.question);
    setText('#answer-text',
      hidden ? 'Ответ звучит вслух. Нажми на динамик, чтобы повторить.' : (reply.answer || 'Пустой ответ'),
      hidden || !reply.answer);
    $('.answer-body').scrollTop = 0;
    if (reply.answer) {
      lastSpoken = { text: reply.answer, lang: lang };
      if (settings.voice !== 'text') { speak(reply.answer, lang); }
    }
    if (reply.answer) { $('#preview-text').textContent = reply.answer; }
    if (reply.question || reply.answer) {
      turns.push({ question: reply.question, answer: reply.answer });
      turns = turns.slice(-10);
    }
  }

  /* ---------- События ---------- */

  function bind() {
    $$('[data-go]').forEach(function (btn) {
      btn.addEventListener('click', function () { show(btn.dataset.go); });
    });

    $$('input[name="format"]').forEach(function (el) {
      el.addEventListener('change', function () { if (el.checked) { set('format', el.value); } });
    });

    $('#api-key').addEventListener('input', function (e) { settings.apiKey = e.target.value.trim(); save(); });
    $('#custom-prompt').addEventListener('input', function (e) { settings.customPrompt = e.target.value; save(); });
    $('#pause').addEventListener('input', function (e) { set('pause', clamp(e.target.value, 1, 10, 4)); applyGateSettings(); });
    $('#sensitivity').addEventListener('input', function (e) { set('sensitivity', clamp(e.target.value, 1, 10, 5)); applyGateSettings(); });
    $('#continuous').addEventListener('change', function (e) { set('continuous', e.target.checked); });
    $('#size').addEventListener('input', function (e) { set('answerSize', clamp(e.target.value, 16, 72, 36)); });
    $('#memory').addEventListener('change', function (e) { set('memory', e.target.checked); });
    $('#model-fast').addEventListener('change', function (e) { set('modelFast', e.target.value); });
    $('#model-smart').addEventListener('change', function (e) { set('modelSmart', e.target.value); });
    $('#check-key').addEventListener('click', checkKey);
    $('#rate').addEventListener('input', function (e) { set('rate', clamp(e.target.value, 0.7, 1.5, 1)); });
    $('#test-voice').addEventListener('click', testVoice);

    $$('[data-group]').forEach(function (btn) {
      btn.addEventListener('click', function () { set(btn.dataset.group, btn.dataset.value); });
    });

    $$('[data-color-key]').forEach(function (btn) {
      btn.addEventListener('click', function () { set(btn.dataset.colorKey, btn.dataset.color); });
    });

    $('#reset-appearance').addEventListener('click', function () {
      settings.answerSize = DEFAULTS.answerSize;
      settings.answerColor = DEFAULTS.answerColor;
      settings.answerBg = DEFAULTS.answerBg;
      save();
      fillForm();
      render();
    });

    $('#btn-mic').addEventListener('click', function () {
      if (starting) { return; }
      unlockSpeech();
      if (rec) { lastError = null; stopSpeaking(); stopSession(); } else { startSession(); }
    });

    $('#btn-now').addEventListener('click', function () {
      if (starting) { return; }
      if (speaking) { stopSpeaking(); return; }
      if (rec) { cutSegment(true); return; }
      setError('Сначала включи запись', 'Нажми на микрофон, задай вопрос, потом «Ответить сейчас».');
    });

    $('#btn-clear').addEventListener('click', clearScreen);

    $('#btn-speaker').addEventListener('click', function () {
      if (speaking) { stopSpeaking(); return; }
      if (!lastSpoken.text) {
        setNotice('Пока нечего озвучивать', 'Сначала задай вопрос: потом ответ можно будет повторить вслух.');
        return;
      }
      speak(lastSpoken.text, lastSpoken.lang);
    });

    document.addEventListener('visibilitychange', function () {
      if (document.hidden) { stopSpeaking(); }
      if (document.hidden && rec) {
        stopSession();
        setError('Запись остановлена', 'Приложение свернули. На iPhone в фоне микрофон выключается: нажми на микрофон снова.');
      }
    });
  }

  try { if (window.speechSynthesis) { window.speechSynthesis.getVoices(); } } catch (e) { /* ок */ }
  fillForm();
  render();
  bind();
  show('listen');
  refreshStatus();
})();
