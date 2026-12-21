(function () {
  'use strict';

  var STORAGE_KEY = 'audioHelperSettings';

  var DEFAULTS = {
    apiKey: '',
    format: 'answer',
    customPrompt: '',
    pause: 4,
    voice: 'text',
    model: 'fast',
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

  function $(sel, root) { return (root || document).querySelector(sel); }
  function $$(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }

  function clamp(n, min, max, fallback) {
    n = Number(n);
    if (!isFinite(n)) { return fallback; }
    return Math.min(max, Math.max(min, n));
  }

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
    s.answerSize = clamp(s.answerSize, 16, 72, DEFAULTS.answerSize);
    if (!FORMAT_LABELS[s.format]) { s.format = DEFAULTS.format; }
    if (['text', 'voice', 'both'].indexOf(s.voice) === -1) { s.voice = DEFAULTS.voice; }
    if (['fast', 'smart'].indexOf(s.model) === -1) { s.model = DEFAULTS.model; }
    s.memory = !!s.memory;
    s.apiKey = String(s.apiKey || '');
    s.customPrompt = String(s.customPrompt || '');
    s.answerColor = String(s.answerColor || DEFAULTS.answerColor);
    s.answerBg = String(s.answerBg || DEFAULTS.answerBg);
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
    $('#status-sub').textContent = 'Пауза до ответа: ' + settings.pause + ' с';
    $('#pause-value').textContent = settings.pause + ' с';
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

    var speakerOn = settings.voice !== 'text';
    $('#btn-speaker').setAttribute('aria-pressed', speakerOn ? 'true' : 'false');
  }

  function fillForm() {
    $('#api-key').value = settings.apiKey;
    $('#custom-prompt').value = settings.customPrompt;
    $('#pause').value = String(settings.pause);
    $('#size').value = String(settings.answerSize);
  }

  /* ---------- Экран «Слушать» (пока только вид, без записи) ---------- */

  var listening = false;

  function setListening(on) {
    listening = on;
    $('#status-card').classList.toggle('recording', on);
    $('.controls').classList.toggle('recording', on);
    $('#btn-mic').setAttribute('aria-label', on ? 'Остановить запись' : 'Начать запись');
    $('#mic-label').textContent = on ? 'Идёт запись' : 'Запись';
    $('#status-title').textContent = on ? 'Слушаю…' : 'Готов слушать';
  }

  function setText(id, text, isPlaceholder) {
    var el = $(id);
    el.textContent = text;
    el.classList.toggle('placeholder', !!isPlaceholder);
  }

  function clearScreen() {
    setText('#transcript-text', 'Здесь появится текст того, что ты скажешь.', true);
    setText('#answer-text', 'Здесь появится ответ.', true);
  }

  function demoAnswer() {
    setText('#transcript-text', 'Какой метод используется для определения высот точек на местности?', false);
    setText('#answer-text', 'Нивелирование', false);
    setListening(false);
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
    $('#pause').addEventListener('input', function (e) { set('pause', clamp(e.target.value, 1, 10, 4)); });
    $('#size').addEventListener('input', function (e) { set('answerSize', clamp(e.target.value, 16, 72, 36)); });
    $('#memory').addEventListener('change', function (e) { set('memory', e.target.checked); });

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

    $('#btn-mic').addEventListener('click', function () { setListening(!listening); });
    $('#btn-now').addEventListener('click', demoAnswer);
    $('#btn-clear').addEventListener('click', function () { clearScreen(); setListening(false); });
    $('#btn-speaker').addEventListener('click', function () {
      set('voice', settings.voice === 'text' ? 'voice' : 'text');
    });
  }

  fillForm();
  render();
  bind();
  show('listen');
})();
