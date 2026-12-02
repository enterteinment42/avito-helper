// Направление 2б: «товар в интерьере». Фото товара уходит в /api/image, обратно
// приходит та же вещь на живом фоне — ось антидубля для обложек.
//
// Что здесь проверяется в первую очередь: (1) промпт запрещает перерисовывать
// товар — перерисованная консоль другой ревизии превращает объявление в обман
// покупателя; (2) разбор ответа терпим к форме — на момент написания форма ответа
// вендора живьём не подтверждена; (3) 503 (нет ключа на сервере) НЕ трогает
// админ-токен, иначе Денис вводил бы его заново на каждый клик.
import { openApp } from './lib.mjs';

const PNG_1x1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

// Ставим фото в state, минуя выбор файла (загрузка файла проверена в uncertain.mjs)
const withPhoto = page => page.evaluate(url => {
  state.vision.dataUrl = url;
  state.vision.media = { media_type: 'image/png', data: url.slice(url.indexOf(',') + 1) };
}, PNG_1x1);

// Подменяем fetch на границе сети и ловим, что именно уходит на сервер.
// jlog тоже перехватываем: журнал — часть поведения, а не побочный эффект.
const stubFetch = (page, resp) => page.evaluate(r => {
  window.__req = [];
  window.__jlog = [];
  const origJ = window.jlog;
  window.jlog = (ev, chain, data) => { window.__jlog.push({ ev, data }); return origJ ? origJ(ev, chain, data) : undefined; };
  window.fetch = async (url, opts = {}) => {
    window.__req.push({ url, headers: opts.headers || {}, body: JSON.parse(opts.body || '{}') });
    return {
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      json: async () => r.json,
      text: async () => (typeof r.text === 'string' ? r.text : JSON.stringify(r.json)),
    };
  };
}, resp);

const gen = page => page.evaluate(async () => {
  await doStagedPhoto();
  const st = state.vision.staged;
  return {
    img: st.img ? { head: st.img.dataUrl.slice(0, 40), scene: st.img.scene, quality: st.img.quality } : null,
    error: st.error, count: st.count, loading: st.loading,
    req: window.__req[0] || null,
    logged: window.__jlog.map(x => ({ ev: x.ev, data: x.data })),
    token: localStorage.getItem('avito_admin_token'),
  };
});

export async function runStaged(browser, base, t) {
  t.section('staged — «товар в интерьере» (направление 2б)');
  const { ctx, page, consoleErrors } = await openApp(browser, `${base}/avito-helper.html`);
  try {
    // Токен кладём заранее: getProxyToken иначе полез бы в prompt() и подвесил стенд
    await page.evaluate(() => localStorage.setItem('avito_admin_token', 'test-token'));

    // ── Карточка появляется только при наличии фото ──────────
    const noPhoto = await page.evaluate(() => ({
      card: stagedCardHTML(),
      inForm: formHTML().includes('Товар в интерьере'),
    }));
    t.eq('без фото карточка не рисуется', noPhoto.card, '');
    t.eq('и в форме её нет', noPhoto.inForm, false);

    await withPhoto(page);
    const shown = await page.evaluate(() => ({
      inForm: formHTML().includes('Товар в интерьере'),
      chips: (stagedCardHTML().match(/data-act="staged-scene"/g) || []).length,
      on: (stagedCardHTML().match(/class="chip on" data-act="staged-scene"/g) || []).length,
      genBtn: stagedCardHTML().includes('🏠 Поставить в интерьер'),
      noCovers: !stagedCardHTML().includes('staged-covers'),
      scenes: SCENES.length,
    }));
    t.ok('с фото карточка встроена в форму', shown.inForm);
    t.eq('чипов сцен — по числу сцен', shown.chips, shown.scenes);
    t.eq('ровно одна сцена выбрана по умолчанию', shown.on, 1);
    t.ok('кнопка генерации показана', shown.genBtn);
    t.ok('кнопок результата пока нет', shown.noCovers);

    await page.evaluate(() => {
      state.vision.staged.scene = 'setup';
      reForm();
    });
    const lights = page.getByRole('group', { name: 'Освещение' });
    const day = lights.getByRole('button', { name: 'Дневной' });
    const evening = lights.getByRole('button', { name: 'Вечер с подсветкой' });
    t.eq('в игровом сетапе по умолчанию выбран вечер', await evening.getAttribute('aria-pressed'), 'true');
    await day.click();
    t.eq('дневной свет выбирается кнопкой', await day.getAttribute('aria-pressed'), 'true');
    const lightPrompt = await page.evaluate(() => ({
      day: stagedPrompt(),
      override: stagedPrompt({ scene: 'setup', light: 'color', extra: 'днём, свет из окна' }),
    }));
    t.ok('дневной вариант не содержит указания включить вечернюю подсветку',
      /Освещение сцены: естественный дневной свет из окна/.test(lightPrompt.day) && !/вечер, приглушённый свет/.test(lightPrompt.day));
    t.ok('уточнение про дневной свет идёт после вечернего пресета и имеет приоритет',
      /Освещение сцены: вечер[^\n]*\nДополнительно: днём, свет из окна/.test(lightPrompt.override) &&
      lightPrompt.override.includes('описан свет или время суток, следуй им вместо освещения сцены'));
    await page.locator('[data-act="staged-scene"][data-k="studio"]').click();
    t.eq('в студии только её варианты света', (await lights.getByRole('button').allTextContents()).join(', '), 'Рассеянный, Равномерный');
    await page.locator('.staged-more summary').click();
    await page.locator('[data-act="staged-scene"][data-k="setup"]').click();
    t.eq('при смене сцены восстанавливается её свет по умолчанию', await evening.getAttribute('aria-pressed'), 'true');

    const savedScenes = await page.evaluate(() => {
      const previous = state.scenesCfg;
      state.scenesCfg = {
        builtin: { setup: { p: 'в игровом уголке рядом с полкой, вечером' } },
        custom: [{ id: 'custom-light', label: 'Своя', p: 'в комнате', lights: ['unknown', 'day', 'day', 'toString', {}] }],
      };
      rebuildScenes();
      const edited = stagedPrompt({ scene: 'setup', light: 'day', extra: 'днём' });
      state.vision.staged.scene = 'custom-light';
      const imported = stagedCardHTML();
      state.scenesCfg = previous;
      rebuildScenes();
      return { edited, imported };
    });
    t.ok('правка встроенной сцены сохраняет пресет и задаёт ему приоритет над описанием',
      /Освещение сцены: естественный дневной свет/.test(savedScenes.edited) &&
      /используй строку «Освещение сцены» с учётом дополнительных указаний/.test(savedScenes.edited));
    t.eq('импортированная сцена показывает только известные варианты света без дублей',
      (savedScenes.imported.match(/data-act="staged-light"/g) || []).length, 1);

    // ── Промпт: товар не перерисовывать ─────────────────────
    const prompt = await page.evaluate(() => {
      state.form.category = 'phys';
      state.form.physName = 'PlayStation 5 Slim';
      state.vision.staged.scene = 'shelf';
      state.vision.staged.extra = '';
      const bare = stagedPrompt();
      state.vision.staged.extra = 'рядом положи диск';
      const withExtra = stagedPrompt();
      state.vision.staged.scene = 'studio';
      const studio = stagedPrompt();
      state.vision.staged.scene = 'unbox';
      state.vision.staged.extra = '';
      const unbox = stagedPrompt();
      state.vision.staged.scene = 'studio';   // дальше тесты ждут ту сцену, что была
      state.vision.staged.extra = 'рядом положи диск';
      return { bare, withExtra, studio, unbox };
    });
    t.ok('товар переносится с фото без изменений', /перенеси с фото БЕЗ изменений/.test(prompt.bare), prompt.bare);
    t.ok('запрещено заменять похожим', /Ничего не «улучшай» и не заменяй похожим/.test(prompt.bare));
    t.ok('запрещено добавлять комплектацию', /Комплектацию не добавляй/.test(prompt.bare));
    t.ok('запрещены водяные знаки, логотипы магазинов и ценники', /Никаких водяных знаков, логотипов магазинов, ценников/.test(prompt.bare));
    t.ok('новые надписи в сцене — только латиницей', /Новые надписи в сцене .* только латиницей/.test(prompt.bare) && /кириллицы/.test(prompt.bare));
    t.ok('надписи на самом товаре — как на фото, на любом языке', /Надписи на самом товаре и его упаковке оставь как на фото, на любом языке/.test(prompt.bare));
    t.ok('выдуманные бренды и лишний текст в сцене запрещены', /Выдуманных брендов, логотипов и лишнего текста/.test(prompt.bare));
    t.ok('фон с фото товара не переносится', /посторонние предметы с этого фото НЕ переносить/.test(prompt.bare));
    t.ok('одиночный кадр строит сцену заново', /сцену построй заново/.test(prompt.bare));
    t.ok('правило про фон и в студийной сцене', /НЕ переносить/.test(prompt.studio));
    t.ok('«Распаковка» сохраняет коробку и содержимое с фото, а не выбрасывает их как посторонние',
      /коробку и всё её содержимое, что есть на фото, — их сохрани/.test(prompt.unbox) && !/посторонние предметы/.test(prompt.unbox), prompt.unbox);
    // Отстройка владельца от конкурентов держится на том, что его объявления не
    // выглядят машинными — фото в этом смысле такой же носитель, как текст.
    t.ok('комнатная сцена требует обычного фото, а не картинки из нейросети',
      /КАК ОБЫЧНОЕ ФОТО, А НЕ КАК КАРТИНКА ИЗ НЕЙРОСЕТИ/.test(prompt.bare));
    t.ok('и просит чистую комнату без бытового беспорядка',
      /Аккуратная, чистая комната/.test(prompt.bare) && !/пыль|неидеальный порядок|случайные предметы/.test(prompt.bare));
    t.ok('правило нейтрального декора входит только в комнатный промпт',
      /Декор комнаты обычный и нейтральный[^\n]*НЕ на тему товара и не повторяют то, что на экране/.test(prompt.bare) &&
      !prompt.studio.includes('Декор комнаты'));
    t.ok('и запрещает рендер, CGI и рекламный глянец',
      /3D-графика, CGI/.test(prompt.bare) && /глянцевый рекламный рендер/.test(prompt.bare));
    t.ok('и требует общего освещения товара и фона', /не должен выглядеть вклеенным/.test(prompt.bare));
    t.ok('студийная сцена получает свой блок достоверности',
      /ЧЕСТНАЯ ПРЕДМЕТНАЯ СЪЁМКА/.test(prompt.studio));
    t.ok('и не требует от студии комнаты', !/чистая комната/.test(prompt.studio));
    t.ok('но CGI запрещает и там', /3D-рендер, CGI/.test(prompt.studio));
    t.ok('блок достоверности отделён пустой строкой, а не приклеен к списку',
      /\n\nСНИМОК ДОЛЖЕН/.test(prompt.bare) && /\n\nЭТО ЧЕСТНАЯ/.test(prompt.studio));
    t.ok('сцена попала в промпт', /на деревянной полке стеллажа/.test(prompt.bare));
    t.ok('название товара дано как подсказка, а не как задание',
      /На фото: PlayStation 5 Slim\. Это подсказка — все детали бери с фото/.test(prompt.bare), prompt.bare);
    t.ok('уточнение человека попало в промпт', /Дополнительно: рядом положи диск/.test(prompt.withExtra));
    t.ok('пустое уточнение строки не добавляет', !/Дополнительно:/.test(prompt.bare));
    t.ok('смена сцены меняет промпт', /студийном фоне/.test(prompt.studio) && !/полке стеллажа/.test(prompt.studio));

    // ── Что уходит на сервер ────────────────────────────────
    await stubFetch(page, { status: 200, json: { data: [{ b64_json: 'QUJD', media_type: 'image/png' }] } });
    const okRun = await gen(page);
    t.ok('запрос ушёл на /api/image', /\/api\/image$/.test(okRun.req.url), okRun.req && okRun.req.url);
    // Имена в ЕДИНСТВЕННОМ числе: множественные вендор молча выбрасывал и отдавал
    // квадрат дефолтного качества (замер 13.09). Проверяем и то, что старых имён
    // в теле больше нет — иначе сервер ответит своим 400.
    t.eq('соотношение сторон вертикальное', okRun.req.body.aspect_ratio, '3:4');
    t.eq('качество по умолчанию черновое', okRun.req.body.quality, 'medium');
    t.ok('множественных имён в теле нет',
      okRun.req.body.aspect_ratios === undefined && okRun.req.body.qualities === undefined,
      JSON.stringify([okRun.req.body.aspect_ratios, okRun.req.body.qualities]));
    t.eq('исходное фото передано одним референсом', okRun.req.body.input_references.length, 1);
    t.eq('в форме, которую ждёт вендор', okRun.req.body.input_references[0].type, 'image_url');
    t.eq('и это именно наше фото', okRun.req.body.input_references[0].image_url.url, PNG_1x1);
    t.ok('модель клиентом НЕ выбирается', okRun.req.body.model === undefined, JSON.stringify(okRun.req.body.model));
    t.ok('множитель цены n клиентом не передаётся', okRun.req.body.n === undefined);
    t.eq('админ-токен приложен', okRun.req.headers.Authorization, 'Bearer test-token');

    // ── Результат и журнал ──────────────────────────────────
    t.ok('картинка разобрана из b64_json', okRun.img && okRun.img.head.startsWith('data:image/png;base64,QUJD'), JSON.stringify(okRun.img));
    t.eq('сцена запомнена вместе с картинкой', okRun.img.scene, 'studio');
    t.eq('счётчик попыток вырос', okRun.count, 1);
    t.eq('флаг загрузки снят', okRun.loading, false);
    const ev = okRun.logged.find(x => x.ev === 'staged');
    t.ok('событие журнала записано', !!ev);
    t.eq('со сценой', ev && ev.data.scene, 'studio');
    t.eq('и соотношением сторон', ev && ev.data.aspect, '3:4');
    t.eq('и номером попытки', ev && ev.data.attempt, 1);
    t.eq('и качеством', ev && ev.data.quality, 'medium');
    // Без phase генерацию от скачивания пришлось бы отличать по ОТСУТСТВИЮ поля
    t.eq('фаза названа явно', ev && ev.data.phase, 'generate');

    // ── Качество: черновик по умолчанию, финал по кнопке ────
    const qUI = await page.evaluate(() => ({
      chips: (stagedCardHTML().match(/data-act="staged-quality"/g) || []).length,
      on: (stagedCardHTML().match(/class="chip on" data-act="staged-quality"/g) || []).length,
      draftFirst: STAGED_QUALITIES[0].id,
    }));
    t.eq('чипов качества два', qUI.chips, 2);
    t.eq('ровно одно выбрано', qUI.on, 1);
    t.eq('по умолчанию — черновик', qUI.draftFirst, 'medium');
    await stubFetch(page, { status: 200, json: { data: [{ b64_json: 'QUJD', media_type: 'image/png' }] } });
    const hiRun = await page.evaluate(async () => {
      state.vision.staged.quality = 'high';
      await doStagedPhoto();
      return {
        sent: window.__req[0].body.quality,
        stamped: state.vision.staged.img.quality,
        ev: (window.__jlog.find(x => x.ev === 'staged') || {}).data,
      };
    });
    t.eq('выбор финала уходит на сервер', hiRun.sent, 'high');
    t.eq('и штампуется на картинке', hiRun.stamped, 'high');
    t.eq('и попадает в журнал', hiRun.ev && hiRun.ev.quality, 'high');

    // ── Атрибуция журнала: снимок ДО await ──────────────────
    // Форма во время генерации не заблокирована, а генерация идёт до минуты:
    // если читать категорию на завершении, в журнал уедет не та, по которой
    // строился промпт, и разбор «что работает» будет считать по чужой категории.
    await stubFetch(page, { status: 200, json: { data: [{ b64_json: 'QUJD', media_type: 'image/png' }] } });
    const attrib = await page.evaluate(async () => {
      state.form.category = 'phys';
      state.form.physName = 'Xbox Series X';
      const p = doStagedPhoto();              // не ждём: имитируем правку формы «во время»
      state.form.category = 'game';
      state.form.gameName = 'совсем другая игра';
      await p;
      return (window.__jlog.find(x => x.ev === 'staged') || {}).data;
    });
    t.eq('в журнале категория на момент запроса', attrib && attrib.category, 'phys');
    t.eq('и товар на момент запроса', attrib && attrib.product, 'Xbox Series X');
    const uiAfter = await page.evaluate(() => ({
      covers: stagedCardHTML().includes('staged-covers'),
      dl: stagedCardHTML().includes('staged-download'),
      again: stagedCardHTML().includes('↻ Ещё вариант'),
      warn: stagedCardHTML().includes('Сверьте с исходным фото'),
    }));
    t.ok('кнопка «в обложки» появилась', uiAfter.covers);
    t.ok('кнопка скачивания появилась', uiAfter.dl);
    t.ok('генерация превратилась в «Ещё вариант»', uiAfter.again);
    t.ok('человека просят сверить товар с исходным фото', uiAfter.warn);

    // ── Терпимый разбор ответа ──────────────────────────────
    const shapes = await page.evaluate(() => {
      const run = d => { try { return { ok: true, v: stagedExtractImage(d) }; } catch (e) { return { ok: false, v: e.message }; } };
      return {
        b64:   run({ data: [{ b64_json: 'QQ==', media_type: 'image/jpeg' }] }),
        noMt:  run({ data: [{ b64_json: 'QQ==' }] }),
        webp:  run({ data: [{ b64_json: 'QQ==', media_type: 'image/webp' }] }),
        evil:  run({ data: [{ b64_json: 'QQ==', media_type: 'image/png"><img src=x onerror=alert(1)>' }] }),
        weird: run({ data: [{ b64_json: 'QQ==', media_type: 'text/html' }] }),
        jpg:   run({ data: [{ b64_json: 'QQ==', media_type: 'image/jpg' }] }),
        upper: run({ data: [{ b64_json: 'QQ==', media_type: 'IMAGE/JPEG' }] }),
        param: run({ data: [{ b64_json: 'QQ==', media_type: 'image/jpeg; charset=binary' }] }),
        evilB64: run({ data: [{ b64_json: 'QQ==" onerror="alert(1)', media_type: 'image/png' }] }),
        tagB64:  run({ data: [{ b64_json: 'QQ=="><script>alert(1)</script>', media_type: 'image/png' }] }),
        wrapB64: run({ data: [{ b64_json: 'QQ\n==', media_type: 'image/png' }] }),
        url:   run({ data: [{ url: 'https://x/y.png' }] }),
        imgUrl: run({ data: [{ image_url: { url: 'https://x/z.png' } }] }),
        chat:  run({ choices: [{ message: { images: [{ image_url: { url: 'https://x/c.png' } }] } }] }),
        empty: run({ data: [] }),
        junk:  run({ error: { message: 'no credits' }, id: 'abc' }),
        nul:   run(null),
      };
    });
    t.eq('b64_json + media_type', shapes.b64.v, 'data:image/jpeg;base64,QQ==');
    t.eq('без media_type подставляется png', shapes.noMt.v, 'data:image/png;base64,QQ==');
    t.eq('webp — тоже свой', shapes.webp.v, 'data:image/webp;base64,QQ==');
    // media_type — строка ОТ ВЕНДОРА, а результат идёт в <img src="..."> без esc:
    // без белого списка «image/png"><img onerror=…>» стало бы разметкой
    t.ok('разметка в media_type не проходит', !/onerror/.test(shapes.evil.v), shapes.evil.v);
    t.eq('и подменяется безопасным png', shapes.evil.v, 'data:image/png;base64,QQ==');
    t.eq('неизображение тоже не проходит', shapes.weird.v, 'data:image/png;base64,QQ==');
    // Тип нормализуется ДО списка: иначе законный JPEG молча стал бы png,
    // а расширение файла при скачивании соврало бы (оно берётся из data-URL)
    t.eq('image/jpg — это jpeg, а не подмена на png', shapes.jpg.v, 'data:image/jpeg;base64,QQ==');
    t.eq('регистр не мешает', shapes.upper.v, 'data:image/jpeg;base64,QQ==');
    t.eq('хвост с параметрами не мешает', shapes.param.v, 'data:image/jpeg;base64,QQ==');
    // Сам payload опаснее media_type: он идёт в <img src="..."> карточки, и выход
    // из атрибута выполнил бы код в origin, где лежит админ-токен
    t.eq('кавычка в b64_json — отказ', shapes.evilB64.ok, false);
    t.ok('и без неё в тексте ошибки', !/onerror/.test(shapes.evilB64.v), shapes.evilB64.v);
    t.eq('тег в b64_json — отказ', shapes.tagB64.ok, false);
    t.eq('перенос строки внутри base64 допустим', shapes.wrapB64.v, 'data:image/png;base64,QQ==');
    // Удалённых URL этот маршрут не отдаёт (замер 13.09: четыре модели, все b64).
    // Принять такой URL значило бы испортить канвас обложки: cross-origin картинка
    // делает toDataURL() недоступным, и скачивание JPEG молча падает.
    t.eq('прямая ссылка не принимается', shapes.url.ok, false);
    t.eq('вложенный image_url не принимается', shapes.imgUrl.ok, false);
    t.eq('форма chat-completions не принимается', shapes.chat.ok, false);
    t.ok('в отказе видно, что пришло', /url/.test(shapes.url.v), shapes.url.v);
    t.eq('пустой data — ошибка', shapes.empty.ok, false);

    // Экранирование на самом стоке — вторая линия: даже если враждебная строка
    // как-то попадёт в st.img (минуя разбор), разметкой она не станет
    const sink = await page.evaluate(() => {
      const keep = state.vision.staged.img;
      state.vision.staged.img = { dataUrl: 'data:image/png;base64,QQ==" onerror="alert(1)', scene: 'shelf', quality: 'medium' };
      const html = stagedCardHTML();
      state.vision.staged.img = keep;
      return html;
    });
    t.ok('картинка карточки экранирована', !/onerror="alert/.test(sink), sink.slice(0, 300));

    // Расширение файла — по факту типа: JPEG, сохранённый как .png, Авито и
    // просмотрщики принимают криво
    const dlNames = await page.evaluate(() => {
      const keep = state.vision.staged.img;
      const names = [];
      const orig = document.createElement.bind(document);
      document.createElement = tag => {
        const el = orig(tag);
        if (tag === 'a') { el.click = () => names.push(el.download); }
        return el;
      };
      for (const mt of ['image/png', 'image/jpeg', 'image/webp']) {
        state.vision.staged.img = { dataUrl: `data:${mt};base64,QQ==`, scene: 'desk', quality: 'high' };
        stagedDownload();
      }
      document.createElement = orig;
      state.vision.staged.img = keep;
      return names;
    });
    t.ok('png сохраняется как .png', /\.png$/.test(dlNames[0]), dlNames[0]);
    t.ok('jpeg — как .jpg, а не .jpeg и не .png', /\.jpg$/.test(dlNames[1]), dlNames[1]);
    t.ok('webp — как .webp', /\.webp$/.test(dlNames[2]), dlNames[2]);
    // Главное: при промахе видно, ЧТО пришло — иначе первая живая проба даст
    // «не получилось» без зацепок, уже после списания за генерацию
    t.ok('в ошибке перечислены ключи ответа', /error, id/.test(shapes.junk.v), shapes.junk.v);
    t.ok('null не роняет разбор', shapes.nul.ok === false);

    // ── Ошибки сервера ──────────────────────────────────────
    await stubFetch(page, { status: 503, text: '{"error":"OPENROUTER_AVITO_KEY не задан на сервере"}' });
    const noKey = await gen(page);
    t.ok('503 объясняется по-человечески', /Ключ OpenRouter не заведён на сервере/.test(noKey.error), noKey.error);
    t.eq('и админ-токен НЕ сбрасывается', noKey.token, 'test-token');
    t.ok('ошибка попала в журнал', noKey.logged.some(x => x.ev === 'error' && x.data.stage === 'staged_photo'));
    t.eq('флаг загрузки снят и после ошибки', noKey.loading, false);

    await stubFetch(page, { status: 400, json: { error: { message: 'Provider returned error', metadata: {
      raw: JSON.stringify({ error: { message: 'Your request was rejected by the safety system.' } }),
      provider_name: 'OpenAI',
    } } } });
    const rejected = await gen(page);
    const rejectionUI = await page.evaluate(() => ({ sent: window.__req.length, card: stagedCardHTML() }));
    t.ok('отказ модели понятен на карточке, можно повторить или сменить фото',
      rejectionUI.card.includes(rejected.error) && /Модель отклонила.*Попробуйте ещё раз или загрузите другое фото/.test(rejected.error), rejected.error);
    t.ok('отказ не запускает повторный запрос и сохраняет готовый кадр',
      rejectionUI.sent === 1 && !rejected.loading && !!rejected.img, JSON.stringify({ sent: rejectionUI.sent, loading: rejected.loading }));
    t.eq('отказ модели не сбрасывает токен', rejected.token, 'test-token');

    const shortRejection = await page.evaluate(async () => {
      const originalFetch = window.fetch;
      try {
        window.fetch = async () => ({
          ok: false, status: 400,
          text: async () => JSON.stringify({ error: { metadata: {
            raw: JSON.stringify({ error: { message: 'Your request was rejected.' } }),
            provider_name: 'OpenAI',
          } } }),
        });
        await stagedRequest('проба', [state.vision.dataUrl], 'medium');
      } catch (err) {
        return err.message;
      } finally {
        window.fetch = originalFetch;
      }
    });
    t.eq('сокращённый отказ OpenAI даёт то же понятное сообщение', shortRejection, rejected.error);

    await stubFetch(page, { status: 400, text: 'Invalid image dimensions' });
    const badRequest = await gen(page);
    t.eq('обычный 400 показывает причину ошибки', badRequest.error, 'Картинка 400: Invalid image dimensions');

    await stubFetch(page, { status: 500, text: 'upstream вернул не JSON' });
    const err500 = await gen(page);
    t.ok('5xx показывает статус', /Картинка 500/.test(err500.error), err500.error);
    t.eq('токен цел и на 500', err500.token, 'test-token');

    await stubFetch(page, { status: 401, text: 'Unauthorized' });
    const err401 = await gen(page);
    t.eq('401 сбрасывает админ-токен (F13)', err401.token, null);
    await page.evaluate(() => localStorage.setItem('avito_admin_token', 'test-token'));

    // Прежняя картинка при ошибке остаётся — терять оплаченный результат нельзя
    const kept = await page.evaluate(() => !!state.vision.staged.img);
    t.ok('ошибка не выбрасывает прежнюю картинку', kept);

    // ── Смена фото: сцена остаётся, картинка уходит ─────────
    // Файл должен быть НАСТОЯЩИМ png: на битом visionPrepFile уходит в onerror,
    // visionPick падает в catch и до сброса не доходит — фото при этом остаётся
    // прежним, так что и картинке сцены сбрасываться незачем. Первая версия
    // этого теста подсовывала обрубок в 4 байта и «ловила» ровно это.
    const swapped = await page.evaluate(async b64 => {
      state.vision.staged.extra = 'рядом диск';
      const before = { scene: state.vision.staged.scene, extra: state.vision.staged.extra };
      const bin = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
      await visionPick(new File([bin], 'x.png', { type: 'image/png' }));
      return { before, img: state.vision.staged.img, scene: state.vision.staged.scene,
               extra: state.vision.staged.extra, count: state.vision.staged.count,
               err: state.vision.error };
    }, PNG_1x1.slice(PNG_1x1.indexOf(',') + 1));
    t.eq('новое фото прочитано', swapped.err, '');
    t.eq('интерьер прежнего товара убран', swapped.img, null);
    t.eq('выбранная сцена сохранена', swapped.scene, swapped.before.scene);
    t.eq('уточнение сохранено', swapped.extra, 'рядом диск');
    t.eq('счётчик попыток обнулён', swapped.count, 0);

    // ── freshVision: «убрать фото» не роняет карточку ───────
    // Регресс: набор полей vision раньше дублировался в state и в visionClear,
    // и поле, добавленное в одну копию, роняло бы visionBusy() после очистки.
    const cleared = await page.evaluate(() => {
      visionClear();
      return { hasStaged: !!state.vision.staged, busy: visionBusy(), card: stagedCardHTML(), form: formHTML().length };
    });
    t.ok('после «убрать фото» staged на месте', cleared.hasStaged);
    t.eq('visionBusy не падает', cleared.busy, false);
    t.eq('карточка снова пуста', cleared.card, '');
    t.ok('форма продолжает рендериться', cleared.form > 0);

    // ── Занятость: фото не сменить во время генерации ───────
    const busy = await page.evaluate(() => {
      state.vision.dataUrl = 'data:image/png;base64,AA';
      state.vision.staged.loading = true;
      const r = { busy: visionBusy(), disabled: stagedCardHTML().includes('disabled'), guard: jActBusy('staged-gen', null) };
      state.vision.staged.loading = false;
      return r;
    });
    t.ok('генерация считается занятостью карточки', busy.busy);
    t.ok('контролы заблокированы', busy.disabled);
    t.ok('повторный клик не идёт в перепись', busy.guard);

    // ── Перенос в обложки ───────────────────────────────────
    const toCovers = await page.evaluate(async url => {
      cv.mode = 'collage'; cv.images = [];
      state.vision.dataUrl = url;
      state.vision.staged.img = { dataUrl: url, scene: 'desk' };
      window.__jlog = [];
      const origJ = window.jlog;
      window.jlog = (ev, chain, data) => { window.__jlog.push({ ev, data }); return origJ ? origJ(ev, chain, data) : undefined; };
      stagedToCovers();
      await new Promise(r => setTimeout(r, 300));
      const log = window.__jlog.find(x => x.ev === 'cv_images');
      return { count: cv.images.length, tab: state.tab, source: log && log.data.source, scene: log && log.data.scene };
    }, PNG_1x1);
    t.eq('картинка добавлена в конструктор', toCovers.count, 1);
    t.eq('и открыта вкладка обложек', toCovers.tab, 'covers');
    t.eq('журнал знает источник', toCovers.source, 'staged');
    t.eq('и сцену', toCovers.scene, 'desk');

    // ── «В обложки» из 2а и 2б — один общий хелпер ─────────
    // Тексты, поля события и проверки режимов у обоих путей должны остаться
    // прежними: confirm/toast — по словам, событие журнала — по полям и их порядку.
    const both = await page.evaluate(async url => {
      const confirms = [], toasts = [];
      const origC = window.confirm, origT = window.toast;
      window.confirm = m => { confirms.push(m); return false; };
      window.toast = m => { toasts.push(m); };
      const wait = () => new Promise(r => setTimeout(r, 300));
      // jlog к этому моменту обёрнут перехватчиком не раз — одно событие пишется
      // в __jlog несколько раз подряд, поэтому дубли схлопываем
      const evs = () => [...new Set(window.__jlog.filter(x => x.ev === 'cv_images').map(x => JSON.stringify(x.data)))];
      const r = {};
      try {
        state.vision.dataUrl = url;
        state.vision.staged.img = { dataUrl: url, scene: 'desk' };
        // Коллаж: оба кладут картинку и пишут событие со своим source
        cv.mode = 'collage'; cv.images = []; window.__jlog = [];
        visionToCovers(); await wait();
        stagedToCovers(); await wait();
        r.collage = { n: cv.images.length, urls: cv.images.every(i => i.url === url), evs: evs() };
        // Игра с картинкой: спрашивают каждый своим текстом, отказ ничего не меняет
        cv.mode = 'game'; cv.images = [{ id: 98, url: 'x', el: new Image(), transform: { scale: 1, ox: 0, oy: 0 } }];
        window.__jlog = [];
        visionToCovers(); stagedToCovers(); await wait();
        r.game = { confirms: confirms.slice(), n: cv.images.length, url: cv.images[0].url, evs: evs() };
        // Лимит коллажа — 10 картинок
        cv.mode = 'collage'; cv.images = Array.from({ length: 10 }, (_, i) => ({ id: 200 + i, url: 'x', el: new Image(), transform: { scale: 1, ox: 0, oy: 0 } }));
        visionToCovers(); stagedToCovers(); await wait();
        r.limit = { toasts: toasts.slice(), n: cv.images.length };
        // Битая картинка — свой toast у каждого пути, в конструктор ничего не попадает
        toasts.length = 0; cv.images = []; window.__jlog = [];
        state.vision.dataUrl = 'data:image/png;base64,AA';
        state.vision.staged.img = { dataUrl: 'data:image/png;base64,AA', scene: 'desk' };
        visionToCovers(); await wait();
        stagedToCovers(); await wait();
        r.broken = { toasts: toasts.slice(), n: cv.images.length, evs: evs() };
      } finally {
        window.confirm = origC; window.toast = origT;
      }
      return r;
    }, PNG_1x1);
    t.eq('коллаж: обе кнопки положили по картинке', both.collage.n, 2);
    t.ok('и это та самая картинка', both.collage.urls);
    t.eq('событие 2а — прежние поля и порядок', both.collage.evs[0], '{"source":"vision","mode":"collage","added":1}');
    t.eq('событие 2б — прежние поля и порядок', both.collage.evs[1], '{"source":"staged","mode":"collage","added":1,"scene":"desk"}');
    t.eq('«Игра»: вопрос 2а — прежний текст', both.game.confirms[0], 'В режиме «Игра» картинка одна — заменить текущую фотографией товара?');
    t.eq('«Игра»: вопрос 2б — прежний текст', both.game.confirms[1], 'В режиме «Игра» картинка одна — заменить текущую?');
    t.ok('отказ — картинка «Игры» на месте, событий нет', both.game.n === 1 && both.game.url === 'x' && both.game.evs.length === 0, JSON.stringify(both.game));
    t.eq('лимит 10: оба пути предупреждают одинаково', JSON.stringify(both.limit.toasts), JSON.stringify(Array(2).fill('Уже 10 картинок — удалите лишние в конструкторе')));
    t.eq('и одиннадцатая не добавлена', both.limit.n, 10);
    t.eq('битая картинка: у каждого пути свой toast', JSON.stringify(both.broken.toasts), JSON.stringify(['Не удалось перенести фото в обложки', 'Не удалось перенести картинку в обложки']));
    t.ok('и ничего не добавлено, событий нет', both.broken.n === 0 && both.broken.evs.length === 0, JSON.stringify(both.broken));

    // ── Ничего из этого не персистится ──────────────────────
    // Картинка — сотни КБ base64; журнал самообучения делит квоту с реальными
    // данными продавца и всегда им уступает, здесь то же правило.
    const persisted = await page.evaluate(() => {
      save();
      const keys = Object.keys(localStorage);
      const big = keys.filter(k => (localStorage.getItem(k) || '').includes('base64'));
      return { staged: keys.filter(k => /staged|vision/i.test(k)), big };
    });
    t.eq('в localStorage нет ключей staged/vision', persisted.staged.length, 0, JSON.stringify(persisted.staged));
    t.eq('и ни одного base64', persisted.big.length, 0, JSON.stringify(persisted.big));

    // Ошибки выше вызваны нарочно, и doStagedPhoto печатает их в консоль.
    // Фильтр узкий: любая
    // другая запись в консоли по-прежнему валит секцию.
    const unexpected = consoleErrors.filter(e =>
      !/Ключ OpenRouter не заведён на сервере/.test(e) &&
      !/Модель отклонила запрос на картинку при проверке безопасности/.test(e) &&
      !/Картинка (500|401):|Картинка 400: Invalid image dimensions/.test(e));
    t.eq('нарочные ошибки действительно залогированы', consoleErrors.length - unexpected.length, 5);
    t.ok('других ошибок в консоли нет', unexpected.length === 0, unexpected.join('\n'));
  } finally {
    await ctx.close();
  }

  await runScenes(browser, base, t);
}

// ── Сцены как данные: набор, компоновка списка, редактор ─────────────────────
async function runScenes(browser, base, t) {
  t.section('staged/сцены — набор, «частые сверху», редактор');

  // ── Набор и группы ──────────────────────────────────────
  {
    const { ctx, page, consoleErrors } = await openApp(browser, base + '/avito-helper.html');
    const r = await page.evaluate(() => ({
      count: SCENES.length,
      groups: SCENE_GROUPS.map(g => [g.id, SCENES.filter(s => (s.group || 'any') === g.id).length]),
      ids: SCENES.map(s => s.id),
      cleanIds: SCENES.filter(s => s.clean).map(s => s.id),
      allHaveText: SCENES.every(s => s.p && s.p.length > 10),
      uniqueIds: new Set(SCENES.map(s => s.id)).size === SCENES.length,
      first: sceneFirstId(),
      unknown: sceneById('нет-такой').id,   // выбор мог указывать на удалённую сцену
    }));

    t.ok('сцен стало заметно больше пяти', r.count >= 16, 'сцен: ' + r.count);
    t.ok('у каждой сцены есть текст для запроса', r.allHaveText === true);
    t.ok('идентификаторы уникальны', r.uniqueIds === true);
    t.ok('прежние сцены на месте', ['shelf', 'desk', 'living', 'studio', 'hands'].every(id => r.ids.includes(id)));
    t.ok('добавлены сцены под технику', ['setup', 'unbox', 'travel'].every(id => r.ids.includes(id)));
    t.ok('под хобби и коллекции', ['table', 'display', 'workbench'].every(id => r.ids.includes(id)));
    t.ok('под музыкальные инструменты', ['stand', 'homestudio', 'rehearsal', 'case'].every(id => r.ids.includes(id)));
    t.ok('каждая группа непустая', r.groups.every(([, n]) => n > 0), JSON.stringify(r.groups));
    t.ok('ровный фон помечен у студийных сцен', ['studio', 'white', 'flat'].every(id => r.cleanIds.includes(id)));
    t.ok('и не помечен у комнатных', !r.cleanIds.includes('desk') && !r.cleanIds.includes('shelf'));
    t.ok('неизвестный id не роняет выбор', r.unknown === r.first);
    t.ok('консоль чистая', consoleErrors.length === 0, consoleErrors.join('\n'));
    await ctx.close();
  }

  // ── Компоновка: частые сверху ───────────────────────────
  {
    const { ctx, page, consoleErrors } = await openApp(browser, base + '/avito-helper.html');
    const r = await page.evaluate(url => {
      state.vision.dataUrl = url;
      const out = {};
      const html0 = stagedCardHTML();
      out.allChips = (html0.match(/data-act="staged-scene"/g) || []).length;
      out.hasMore = /staged-more/.test(html0);
      out.topCount = (html0.split('<details')[0].match(/data-act="staged-scene"/g) || []).length;
      out.groupTitles = (html0.match(/staged-group/g) || []).length;

      // Использованная сцена поднимается наверх и запоминается между запусками
      sceneUsed('rehearsal');
      const html1 = stagedCardHTML();
      out.afterUse = (html1.split('<details')[0].match(/data-k="rehearsal"/g) || []).length;
      out.saved = JSON.parse(localStorage.getItem('avito_scene_recent') || '[]')[0];
      // ⚠️ Список НЕ в настройках: иначе первая же генерация делала бы настройки
      // «своими», и пустой телефон затирал бы категории и пресеты на сервере.
      out.notInSettings = state.settings.sceneRecent === undefined;
      out.settingsStillDefault = syncSettingsWorth({ settings: state.settings });

      // Выбранная сейчас сцена всегда наверху, даже если ею ещё не пользовались
      state.vision.staged.scene = 'case';
      const html2 = stagedCardHTML();
      out.selectedTop = (html2.split('<details')[0].match(/data-k="case"/g) || []).length;
      out.selectedOnce = (html2.match(/data-k="case"/g) || []).length;
      out.onChips = (html2.match(/class="chip on" data-act="staged-scene"/g) || []).length;
      return out;
    }, 'data:image/png;base64,QUJD');

    t.eq('в разметке доступны все сцены', r.allChips, 18);
    t.ok('остальные спрятаны под «Ещё сцены»', r.hasMore === true);
    t.ok('наверху немного кнопок', r.topCount > 0 && r.topCount <= 6, 'сверху: ' + r.topCount);
    t.ok('внутри «Ещё сцены» есть подзаголовки групп', r.groupTitles >= 3);
    t.eq('использованная сцена уходит наверх', r.afterUse, 1);
    t.eq('и запоминается между запусками', r.saved, 'rehearsal');
    t.ok('но не попадает в синхронизируемые настройки', r.notInSettings === true);
    t.ok('и не делает пустые настройки «своими»', r.settingsStillDefault === false);
    t.eq('выбранная сцена показана наверху', r.selectedTop, 1);
    t.eq('и ровно один раз во всём списке', r.selectedOnce, 1);
    t.eq('выбрана ровно одна', r.onChips, 1);
    t.ok('консоль чистая', consoleErrors.length === 0, consoleErrors.join('\n'));
    await ctx.close();
  }

  // ── Редактор сцен ───────────────────────────────────────
  {
    const { ctx, page, consoleErrors } = await openApp(browser, base + '/avito-helper.html');
    const r = await page.evaluate(() => {
      const out = {};
      window.confirm = () => true;
      state.tab = 'settings'; render();

      // «Добавил — передумал» не должно оставлять невидимую пустую сцену
      document.querySelector('[data-act="scene-add"]').click();
      document.querySelector('[data-act="scene-cancel"]').click();
      out.cancelled = { custom: state.scenesCfg.custom.length, count: SCENES.length };

      // Своя сцена
      document.querySelector('[data-act="scene-add"]').click();
      document.getElementById('scene-f-label').value = '🚲 У подъезда';
      document.getElementById('scene-f-p').value = 'у подъезда жилого дома на асфальте, дневной свет';
      document.getElementById('scene-f-group').value = 'any';
      document.querySelector('[data-act="scene-save"]').click();
      const mine = SCENES.find(s => s.label === '🚲 У подъезда');
      out.custom = { exists: !!mine, inPrompt: false, count: SCENES.length };
      state.vision.staged.scene = mine.id;
      out.custom.inPrompt = stagedPrompt().includes('у подъезда жилого дома');

      // Пустой текст не сохраняется — это был бы запрос «покажи товар .»
      document.querySelector(`[data-act="scene-edit"][data-id="${mine.id}"]`).click();
      document.getElementById('scene-f-p').value = '   ';
      document.querySelector('[data-act="scene-save"]').click();
      out.emptyRejected = SCENES.find(s => s.id === mine.id).p.includes('у подъезда');

      // Правка заводской хранится патчем-отличием
      document.querySelector('[data-act="scene-cancel"]').click();
      document.querySelector('[data-act="scene-edit"][data-id="desk"]').click();
      document.getElementById('scene-f-p').value = 'на столе рядом с ноутбуком';
      document.querySelector('[data-act="scene-save"]').click();
      out.patched = { text: sceneById('desk').p, patchKeys: Object.keys(state.scenesCfg.builtin) };

      // «Вернуть заводскую» убирает патч
      document.querySelector('[data-act="scene-edit"][data-id="desk"]').click();
      document.querySelector('[data-act="scene-reset"]').click();
      out.reset = { text: sceneById('desk').p, patch: state.scenesCfg.builtin.desk };

      // Скрытие заводской и защита выбранной сцены
      state.vision.staged.scene = 'shelf';
      document.querySelector('[data-act="scene-del"][data-id="shelf"]').click();
      out.hidden = { gone: !SCENES.some(s => s.id === 'shelf'), selected: state.vision.staged.scene !== 'shelf',
                     flag: state.scenesCfg.builtin.shelf?.hidden };

      // Последнюю сцену убрать нельзя: иначе выбирать было бы нечего
      state.scenesCfg = { builtin: {}, custom: [] };
      for (const s of BUILTIN_SCENES.slice(1)) {
        state.scenesCfg.builtin[s.id] = { hidden: true };
      }
      rebuildScenes(); render();
      const lastId = SCENES[0].id;
      document.querySelector(`[data-act="scene-del"][data-id="${lastId}"]`).click();
      out.lastKept = { count: SCENES.length, stillThere: SCENES.some(s => s.id === lastId) };

      // Сброс возвращает всё
      document.querySelector('[data-act="scenes-reset"]').click();
      out.afterReset = { count: SCENES.length, shelfBack: SCENES.some(s => s.id === 'shelf'),
                         custom: state.scenesCfg.custom.length };
      return out;
    });

    t.eq('отменённая сцена не оседает в наборе', r.cancelled.custom, 0);
    t.eq('и не занимает место в списке', r.cancelled.count, 18);
    t.eq('последнюю сцену удалить не дают', r.lastKept.count, 1);
    t.ok('она остаётся на месте', r.lastKept.stillThere === true);
    t.ok('своя сцена заводится', r.custom.exists === true);
    t.eq('и попадает в список', r.custom.count, 19);
    t.ok('её текст уходит в запрос', r.custom.inPrompt === true);
    t.ok('пустой текст сцены не сохраняется', r.emptyRejected === true);
    t.eq('правка заводской применяется', r.patched.text, 'на столе рядом с ноутбуком');
    t.ok('и хранится патчем-отличием', r.patched.patchKeys.includes('desk'));
    t.ok('«вернуть заводскую» восстанавливает текст', /монитором и клавиатурой/.test(r.reset.text));
    t.ok('и убирает патч', r.reset.patch === undefined);
    t.ok('заводскую можно скрыть', r.hidden.gone === true);
    t.ok('скрытие помечается флагом, а не стирает сцену', r.hidden.flag === true);
    t.ok('скрытая сцена не остаётся выбранной', r.hidden.selected === true);
    t.eq('общий сброс возвращает заводской набор', r.afterReset.count, 18);
    t.ok('включая скрытую', r.afterReset.shelfBack === true);
    t.eq('и убирает свои сцены', r.afterReset.custom, 0);
    t.ok('консоль чистая', consoleErrors.length === 0, consoleErrors.join('\n'));
    await ctx.close();
  }

  // ── Сцены переживают перезапуск и уезжают в бэкап ────────
  {
    const { ctx, page, consoleErrors } = await openApp(browser, base + '/avito-helper.html', {
      storage: {
        avito_scenes: { builtin: { studio: { label: '💡 Моя студия' }, hands: { hidden: true } },
                        custom: [{ id: 'sc1', label: '🏕 На природе', p: 'на траве в парке, дневной свет', group: 'any' }] },
      },
    });
    const r = await page.evaluate(() => ({
      renamed: sceneById('studio').label,
      hiddenGone: !SCENES.some(s => s.id === 'hands'),
      // Набор мог приехать из файла или с сервера и скрыть выбранную сцену:
      // тогда ни один чип не подсвечен, а генерация молча ушла бы по первой.
      selectionFixed: (() => {
        state.vision.staged.scene = 'hands';
        rebuildScenes();
        return state.vision.staged.scene !== 'hands' && stagedScenes().some(s => s.id === state.vision.staged.scene);
      })(),
      customThere: SCENES.some(s => s.id === 'sc1'),
      count: SCENES.length,
      inBackup: !!backupPayload().scenes,
      backupCustom: backupPayload().scenes.custom.length,
      worth: syncSettingsWorth({ scenes: state.scenesCfg }),
    }));

    t.eq('правка заводской сцены пережила перезапуск', r.renamed, '💡 Моя студия');
    t.ok('скрытая сцена не вернулась', r.hiddenGone === true);
    t.ok('выбор переводится на живую сцену при пересборке набора', r.selectionFixed === true);
    t.ok('своя сцена на месте', r.customThere === true);
    t.eq('итоговый набор пересобран верно', r.count, 18);
    t.ok('сцены входят в бэкап', r.inBackup === true);
    t.eq('вместе со своими', r.backupCustom, 1);
    t.ok('правка сцен считается своей настройкой и уезжает на сервер', r.worth === true);
    t.ok('консоль чистая', consoleErrors.length === 0, consoleErrors.join('\n'));
    await ctx.close();
  }
}
