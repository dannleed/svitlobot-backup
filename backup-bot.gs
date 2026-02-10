/**
 * Svitlobot Backup (Google Apps Script)
 *
 * Резервний бот для Svitlobot — моніторинг наявності електроенергії
 * з автоматичними Telegram-повідомленнями, коли основний бот не працює.
 *
 * Алгоритм:
 *  1. Щохвилини пінгує URL роутера — визначає стан світла.
 *  2. Одразу повідомляє ВЛАСНИКА в особисті (DM).
 *  3. Чекає повідомлення основного бота в ГРУПІ:
 *       ON  → 2 хв,  OFF → 7 хв (5 хв підтвердження + 2 хв запас).
 *  4. Якщо основний бот мовчить — надсилає fallback у ГРУПУ сам
 *       та попереджає ВЛАСНИКА.
 *
 * Хостинг: Google Apps Script (безкоштовно).
 * Стан:    PropertiesService (ключ-значення, ліміт 9 КБ на властивість).
 *
 * @see README.md — інструкції з налаштування.
 */

// ─── Конфігурація ────────────────────────────────────────────────────────────

const CFG = {
  POWER: {
    /** URL(и) для перевірки наявності світла (напр. адмінка роутера). */
    URLS: [
      '<PASTE_PRIMARY_POWER_URL>',
    ],
    /** Кількість повторних спроб по всіх URL перед визнанням недоступності. */
    RETRY_ATTEMPTS: 3,
    /** Пауза між раундами повторних спроб (мс). */
    RETRY_DELAY_MS: 500,
  },

  DETECTION: {
    /**
     * Скільки послідовних невдалих пінгів потрібно для підтвердження
     * відключення. Запобігає хибним спрацюванням від короткочасних
     * мережевих збоїв. При опитуванні 1/хв, 5 = ~5 хвилин.
     */
    OUTAGE_CONFIRM_RUNS: 5,
    /** Час очікування повідомлення основного бота при появі світла (мс). */
    ON_WAIT_MS: 2 * 60 * 1000,
    /** Час очікування повідомлення основного бота при зникненні світла (мс). */
    OFF_WAIT_MS: 7 * 60 * 1000,
    /**
     * Допуск при порівнянні часової мітки повідомлення в групі з подією.
     * Повідомлення вважається "відповідним", якщо воно прийшло в межах
     * цього вікна до часової мітки події.
     */
    ON_MATCH_TOLERANCE_MS: 2 * 60 * 1000,
    OFF_MATCH_TOLERANCE_MS: 30 * 1000,
    /**
     * Максимальна кількість подій у черзі fallback.
     * Захищає від переповнення ліміту PropertiesService (9 КБ),
     * якщо Telegram недоступний тривалий час.
     */
    MAX_PENDING_EVENTS: 20,
    /** Максимум символів для одного запису в лозі. */
    LOG_TRUNCATE_LENGTH: 1200,
  },

  TELEGRAM: {
    BOT_TOKEN: '<PASTE_TELEGRAM_BOT_TOKEN>',
    /** ID групи/каналу для fallback-повідомлень. */
    GROUP_CHAT_ID: '<PASTE_GROUP_CHAT_ID>',
    /** ID приватного чату власника для миттєвих сповіщень. */
    OWNER_CHAT_ID: '<PASTE_OWNER_CHAT_ID>',
    ALLOWED_UPDATES: ['message', 'edited_message', 'channel_post', 'edited_channel_post'],
  },

  LOG: {
    VERBOSE: true,
    PREFIX: '[SVITLO-BACKUP]',
  },
};

// ─── Ключі сховища ──────────────────────────────────────────────────────────

const PROPS = PropertiesService.getScriptProperties();

const KEYS = {
  POWER_STATE: 'POWER_STATE',
  POWER_CHANGED_AT: 'POWER_CHANGED_AT',
  OUTAGE_STREAK: 'OUTAGE_STREAK',
  OUTAGE_STARTED_AT: 'OUTAGE_STARTED_AT',
  PENDING_EVENTS: 'PENDING_EVENTS',
  TG_OFFSET: 'TG_OFFSET',
  LAST_GROUP_ON_TS: 'LAST_GROUP_ON_TS',
  LAST_GROUP_OFF_TS: 'LAST_GROUP_OFF_TS',
};

// ─── Точки входу ─────────────────────────────────────────────────────────────

/**
 * Створює (або перестворює) тригер опитування кожну хвилину.
 * Запустіть один раз вручну з редактора Apps Script після налаштування.
 */
function setupTrigger() {
  validateConfigOrThrow();

  const triggers = ScriptApp.getProjectTriggers();
  for (let i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === 'pollMinute') {
      ScriptApp.deleteTrigger(triggers[i]);
    }
  }

  ScriptApp.newTrigger('pollMinute').timeBased().everyMinutes(1).create();
  writeLog('setupTrigger: створено 1-хвилинний тригер');
}

/**
 * Головна функція опитування — викликається щохвилини тригером.
 * Використовує LockService для запобігання паралельним виконанням.
 */
function pollMinute() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) {
    writeLog('pollMinute: пропущено — інше виконання тримає блокування');
    return;
  }

  const startedAt = Date.now();
  writeLog('pollMinute: старт');

  try {
    validateConfigOrThrow();
    syncGroupLightMessages();

    const pingResult = pingPower();
    const event = detectPowerEvent(pingResult, Date.now());

    if (event) {
      writeLog('pollMinute: виявлено подію', event);
      safeNotifyOwner(event);
      queueFallbackEventIfNeeded(event);
    }

    processPendingFallbacks(Date.now());
  } catch (e) {
    writeLog('pollMinute: критична помилка', { error: String(e) });
    throw e;
  } finally {
    writeLog('pollMinute: завершено', { elapsedMs: Date.now() - startedAt });
    lock.releaseLock();
  }
}

/**
 * Очищає всі збережені властивості. Корисно для налагодження або
 * повторного розгортання з чистого аркуша.
 * Запустіть вручну з редактора Apps Script.
 */
function resetState() {
  const allKeys = Object.values(KEYS);
  for (let i = 0; i < allKeys.length; i++) {
    PROPS.deleteProperty(allKeys[i]);
  }
  writeLog('resetState: всі властивості очищено');
}

// ─── Пінг живлення ───────────────────────────────────────────────────────────

/**
 * Пінгує налаштовані URL живлення з повторними спробами.
 * @return {{ failed: boolean, code: number, ping: number }}
 */
function pingPower() {
  const start = Date.now();
  return pingUrls(
    CFG.POWER.URLS,
    start,
    CFG.POWER.RETRY_ATTEMPTS,
    CFG.POWER.RETRY_DELAY_MS,
  );
}

/**
 * Перебирає кожен URL по черзі, повторюючи `attempts` раундів.
 * Повертає результат при першій успішній відповіді.
 *
 * @param {string[]} urls
 * @param {number}   startTime
 * @param {number}   attempts
 * @param {number}   delayMs — пауза між раундами
 * @return {{ failed: boolean, code: number, ping: number }}
 */
function pingUrls(urls, startTime, attempts, delayMs) {
  const rounds = Math.max(1, Number(attempts) || 1);
  const pauseMs = Math.max(0, Number(delayMs) || 0);

  for (let round = 0; round < rounds; round++) {
    for (let i = 0; i < urls.length; i++) {
      const result = checkSinglePowerUrl(urls[i], startTime);
      if (!result.failed) {
        return result;
      }
    }

    if (round < rounds - 1 && pauseMs > 0) {
      Utilities.sleep(pauseMs);
    }
  }

  return { failed: true, code: 500, ping: Date.now() - startTime };
}

/**
 * Робить запит до одного URL для перевірки доступності пристрою.
 *
 * УВАГА: UrlFetchApp в Google Apps Script НЕ підтримує параметр `timeout`
 * на рівні окремого запиту. GAS має власні обмеження часу виконання
 * (6 хв для споживача, 30 хв для Workspace). Кожен fetch має вбудований
 * таймаут сокета ~60 с, який не можна змінити.
 *
 * @param {string} url
 * @param {number} startTime
 * @return {{ failed: boolean, code: number, ping: number }}
 */
function checkSinglePowerUrl(url, startTime) {
  try {
    const response = UrlFetchApp.fetch(url, {
      method: 'get',
      muteHttpExceptions: true,
      followRedirects: true,
    });

    return {
      failed: false,
      code: response.getResponseCode(),
      ping: Date.now() - startTime,
    };
  } catch (e) {
    return { failed: true, code: 500, ping: Date.now() - startTime };
  }
}

// ─── Визначення подій живлення ───────────────────────────────────────────────

/**
 * Порівнює поточний результат пінгу зі збереженим станом живлення.
 * Повертає об'єкт події при підтвердженій зміні стану,
 * або `null` якщо нічого не змінилось (або ще підтверджується).
 *
 * Визначення відключення потребує `OUTAGE_CONFIRM_RUNS` послідовних
 * невдалих пінгів для уникнення хибних спрацювань.
 *
 * @param {{ failed: boolean }} pingResult
 * @param {number} nowTs
 * @return {{ id: string, type: string, eventTs: number, message: string } | null}
 */
function detectPowerEvent(pingResult, nowTs) {
  const hasPowerNow = !pingResult.failed;
  const hadPowerBefore = parsePowerState(PROPS.getProperty(KEYS.POWER_STATE));
  const hasPreviousState = hadPowerBefore !== null;

  const previousChangeTs = getNumberProp(KEYS.POWER_CHANGED_AT, 0);
  const outageStreak = getNumberProp(KEYS.OUTAGE_STREAK, 0);
  const outageStartedAt = getNumberProp(KEYS.OUTAGE_STARTED_AT, 0);

  // Перший запуск — ініціалізуємо стан, подія не генерується.
  if (!hasPreviousState) {
    PROPS.setProperty(KEYS.POWER_STATE, hasPowerNow ? '1' : '0');
    PROPS.setProperty(KEYS.POWER_CHANGED_AT, String(nowTs));
    if (!hasPowerNow) {
      PROPS.setProperty(KEYS.OUTAGE_STREAK, '1');
      PROPS.setProperty(KEYS.OUTAGE_STARTED_AT, String(nowTs));
    } else {
      clearOutagePendingState();
    }
    return null;
  }

  // Світло зникло — накопичуємо серію, підтверджуємо після порогу.
  if (!hasPowerNow && hadPowerBefore) {
    const nextStreak = outageStreak > 0 ? outageStreak + 1 : 1;
    const startedAt = outageStartedAt > 0 ? outageStartedAt : nowTs;

    PROPS.setProperty(KEYS.OUTAGE_STREAK, String(nextStreak));
    PROPS.setProperty(KEYS.OUTAGE_STARTED_AT, String(startedAt));

    if (nextStreak < CFG.DETECTION.OUTAGE_CONFIRM_RUNS) {
      return null;
    }

    const durationMs = previousChangeTs > 0 ? startedAt - previousChangeTs : null;
    const message = createPowerMessage(false, durationMs, new Date(startedAt));

    PROPS.setProperty(KEYS.POWER_STATE, '0');
    PROPS.setProperty(KEYS.POWER_CHANGED_AT, String(startedAt));
    clearOutagePendingState();

    return {
      id: 'off:' + String(startedAt),
      type: 'off',
      eventTs: startedAt,
      message: message,
    };
  }

  // Світло з'явилось.
  if (hasPowerNow) {
    clearOutagePendingState();

    if (!hadPowerBefore) {
      const durationMs = previousChangeTs > 0 ? nowTs - previousChangeTs : null;
      const message = createPowerMessage(true, durationMs, new Date(nowTs));

      PROPS.setProperty(KEYS.POWER_STATE, '1');
      PROPS.setProperty(KEYS.POWER_CHANGED_AT, String(nowTs));

      return {
        id: 'on:' + String(nowTs),
        type: 'on',
        eventTs: nowTs,
        message: message,
      };
    }
  }

  // Без змін — зберігаємо поточний стан.
  PROPS.setProperty(KEYS.POWER_STATE, hasPowerNow ? '1' : '0');
  if (previousChangeTs <= 0) {
    PROPS.setProperty(KEYS.POWER_CHANGED_AT, String(nowTs));
  }

  return null;
}

/**
 * Парсить збережений стан живлення в boolean.
 * Повертає `null` якщо значення ніколи не було встановлено.
 *
 * @param {string|null} rawState
 * @return {boolean|null}
 */
function parsePowerState(rawState) {
  if (rawState === null || rawState === '') return null;
  if (rawState === '1' || rawState === 'true' || rawState === '200') return true;
  if (rawState === '0' || rawState === 'false' || rawState === '500') return false;
  return Number(rawState) > 0;
}

/** Скидає лічильник серії відключень та час початку. */
function clearOutagePendingState() {
  PROPS.setProperty(KEYS.OUTAGE_STREAK, '0');
  PROPS.deleteProperty(KEYS.OUTAGE_STARTED_AT);
}

// ─── Форматування повідомлень ────────────────────────────────────────────────

/**
 * Створює HTML-повідомлення про подію живлення для Telegram.
 *
 * @param {boolean} hasPower
 * @param {number|null} durationMs
 * @param {Date} date
 * @return {string}
 */
function createPowerMessage(hasPower, durationMs, date) {
  const time = Utilities.formatDate(date || new Date(), Session.getScriptTimeZone(), 'HH:mm');
  const durationText = formatDuration(durationMs);

  if (!hasPower) {
    return '🔴 <b>' + time + ' Світло зникло</b>\n🕓 Воно було ' + durationText;
  }

  return '🟢 <b>' + time + " Світло з'явилося</b>\n🕓 Його не було " + durationText;
}

/**
 * Форматує тривалість в мілісекундах у зрозумілий рядок.
 * Приклад: 90 хвилин → "1год 30хв".
 *
 * @param {number|null} durationMs
 * @return {string}
 */
function formatDuration(durationMs) {
  if (!Number.isFinite(durationMs) || durationMs < 0) return 'невідомо';

  const totalMinutes = Math.floor(durationMs / 60000);
  const days = Math.floor(totalMinutes / (24 * 60));
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
  const minutes = totalMinutes % 60;
  const parts = [];

  if (days > 0) parts.push(days + 'д');
  if (hours > 0) parts.push(hours + 'год');
  if (minutes > 0 || parts.length === 0) parts.push(minutes + 'хв');

  return parts.join(' ');
}

// ─── Черга fallback ──────────────────────────────────────────────────────────

/**
 * Додає подію в чергу fallback, якщо основний бот ще не надіслав
 * відповідне повідомлення в групу.
 *
 * @param {{ id: string, type: string, eventTs: number, message: string }} event
 */
function queueFallbackEventIfNeeded(event) {
  if (hasGroupMessageForEvent(event.type, event.eventTs)) {
    return;
  }

  const queue = loadPendingEvents();

  // Дедуплікація за ID подій.
  for (let i = 0; i < queue.length; i++) {
    if (queue[i].id === event.id) {
      return;
    }
  }

  const deadlineTs = event.type === 'on'
    ? event.eventTs + CFG.DETECTION.ON_WAIT_MS
    : event.eventTs + CFG.DETECTION.OFF_WAIT_MS;

  queue.push({
    id: event.id,
    type: event.type,
    eventTs: event.eventTs,
    deadlineTs: deadlineTs,
    message: event.message,
  });

  // Обмежуємо розмір черги для запобігання переповнення PropertiesService (9 КБ).
  while (queue.length > CFG.DETECTION.MAX_PENDING_EVENTS) {
    const dropped = queue.shift();
    writeLog('queueFallbackEventIfNeeded: видалено найстарішу подію через ліміт черги', {
      id: dropped.id,
    });
  }

  savePendingEvents(queue);
}

/**
 * Обробляє чергу fallback. Для кожної події:
 *  - Якщо основний бот вже надіслав → видаляємо.
 *  - Якщо дедлайн не настав → чекаємо далі.
 *  - Якщо дедлайн минув → надсилаємо fallback у групу + сповіщаємо власника.
 *
 * @param {number} nowTs
 */
function processPendingFallbacks(nowTs) {
  const queue = loadPendingEvents();
  if (queue.length === 0) return;

  const keep = [];

  for (let i = 0; i < queue.length; i++) {
    const event = queue[i];

    if (hasGroupMessageForEvent(event.type, event.eventTs)) {
      continue;
    }

    if (nowTs < Number(event.deadlineTs)) {
      keep.push(event);
      continue;
    }

    try {
      sendGroupMessage(event.message);
      safeNotifyOwnerAboutSvitlobotMiss(event);
    } catch (e) {
      keep.push(event);
      writeLog('processPendingFallbacks: не вдалося надіслати, повторимо', {
        id: event.id,
        error: String(e),
      });
    }
  }

  savePendingEvents(keep);
}

// ─── Сповіщення власника ─────────────────────────────────────────────────────

/**
 * Повідомляє власника про виявлену подію живлення.
 * Обгорнуто в try/catch, щоб помилка Telegram API не зламала pollMinute.
 *
 * @param {{ type: string, message: string }} event
 */
function safeNotifyOwner(event) {
  try {
    const waitMinutes = event.type === 'on' ? 2 : 7;
    const text = event.message +
      '\n\nℹ️ Backup: очікуємо повідомлення Svitlobot до ' + waitMinutes + ' хв.';
    sendHtmlMessage(CFG.TELEGRAM.OWNER_CHAT_ID, text);
  } catch (e) {
    writeLog('safeNotifyOwner: не вдалося надіслати DM власнику', { error: String(e) });
  }
}

/**
 * Повідомляє власника, що Svitlobot пропустив подію і було надіслано fallback.
 * Обгорнуто в try/catch, щоб не зламати основний потік.
 *
 * @param {{ type: string, eventTs: number }} event
 */
function safeNotifyOwnerAboutSvitlobotMiss(event) {
  try {
    const waitMinutes = event.type === 'on' ? 2 : 7;
    const time = Utilities.formatDate(
      new Date(Number(event.eventTs)),
      Session.getScriptTimeZone(),
      'HH:mm',
    );
    const typeText = event.type === 'on' ? "Світло з'явилося" : 'Світло зникло';

    const text =
      '⚠️ <b>Svitlobot не відпрацював</b>\n' +
      time + ' ' + typeText + ', але в групі немає повідомлення за ' + waitMinutes + ' хв.\n' +
      'Надіслано резервне повідомлення.';

    sendHtmlMessage(CFG.TELEGRAM.OWNER_CHAT_ID, text);
  } catch (e) {
    writeLog('safeNotifyOwnerAboutSvitlobotMiss: помилка', { error: String(e) });
  }
}

// ─── Telegram API ────────────────────────────────────────────────────────────

/**
 * Надсилає HTML-повідомлення у вказаний чат.
 *
 * @param {string} chatId
 * @param {string} text — тіло повідомлення у форматі HTML.
 */
function sendHtmlMessage(chatId, text) {
  telegramRequest('sendMessage', {
    chat_id: String(chatId),
    text: text,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
  });
}

/** Надсилає повідомлення в налаштовану групу. */
function sendGroupMessage(text) {
  sendHtmlMessage(CFG.TELEGRAM.GROUP_CHAT_ID, text);
}

/**
 * Читає нові Telegram-оновлення (повідомлення в групі) та записує
 * останні часові мітки ON/OFF повідомлень від основного бота.
 */
function syncGroupLightMessages() {
  const updates = getTelegramUpdates();
  if (!updates || updates.length === 0) return;

  let lastOnTs = getNumberProp(KEYS.LAST_GROUP_ON_TS, 0);
  let lastOffTs = getNumberProp(KEYS.LAST_GROUP_OFF_TS, 0);

  for (let i = 0; i < updates.length; i++) {
    const msg = extractTextMessage(updates[i]);
    if (!msg || !msg.text || !msg.chat) continue;
    if (String(msg.chat.id) !== String(CFG.TELEGRAM.GROUP_CHAT_ID)) continue;

    const type = classifyLightMessage(msg.text);
    if (!type) continue;

    const ts = messageTimestampMs(msg);
    if (type === 'on' && ts > lastOnTs) lastOnTs = ts;
    if (type === 'off' && ts > lastOffTs) lastOffTs = ts;
  }

  PROPS.setProperty(KEYS.LAST_GROUP_ON_TS, String(lastOnTs));
  PROPS.setProperty(KEYS.LAST_GROUP_OFF_TS, String(lastOffTs));
}

/**
 * Отримує незчитані Telegram-оновлення через long-polling offset.
 * @return {Object[]}
 */
function getTelegramUpdates() {
  const offset = getNumberProp(KEYS.TG_OFFSET, 0);
  const res = telegramRequest('getUpdates', {
    offset: offset,
    timeout: 0,
    allowed_updates: CFG.TELEGRAM.ALLOWED_UPDATES,
  });

  const updates = (res && res.result) || [];
  if (updates.length > 0) {
    const nextOffset = updates[updates.length - 1].update_id + 1;
    PROPS.setProperty(KEYS.TG_OFFSET, String(nextOffset));
  }

  return updates;
}

/**
 * Витягує об'єкт текстового повідомлення з Telegram-оновлення,
 * обробляючи повідомлення, редагування та пости каналу.
 *
 * @param {Object} update
 * @return {Object|null}
 */
function extractTextMessage(update) {
  return update.message
    || update.edited_message
    || update.channel_post
    || update.edited_channel_post
    || null;
}

/**
 * Класифікує повідомлення як сповіщення про появу або зникнення світла.
 *
 * Нормалізує варіанти Unicode-апострофів (правий одинарний `'`,
 * модифікатор апостроф `ʼ`) до прямого апострофа перед порівнянням,
 * щоб незначні різниці символів не зламали класифікацію.
 *
 * @param {string} text
 * @return {'on'|'off'|null}
 */
function classifyLightMessage(text) {
  if (!text) return null;

  // Нормалізуємо різні варіанти апострофів до прямого.
  const normalized = text.replace(/[\u2018\u2019\u02BC]/g, "'");

  if (normalized.indexOf("Світло з'явилося") !== -1) return 'on';
  if (normalized.indexOf('Світло зникло') !== -1) return 'off';
  return null;
}

/**
 * Витягує часову мітку повідомлення в мілісекундах.
 * Повертає `Date.now()` якщо валідна мітка не знайдена.
 *
 * @param {Object} message
 * @return {number}
 */
function messageTimestampMs(message) {
  const sec = Number(message.date || message.edit_date || 0);
  return Number.isFinite(sec) && sec > 0 ? sec * 1000 : Date.now();
}

/**
 * Перевіряє, чи основний бот вже надіслав відповідне ON/OFF
 * повідомлення в групу в межах вікна допуску.
 *
 * @param {'on'|'off'} type
 * @param {number} eventTs
 * @return {boolean}
 */
function hasGroupMessageForEvent(type, eventTs) {
  const key = type === 'on' ? KEYS.LAST_GROUP_ON_TS : KEYS.LAST_GROUP_OFF_TS;
  const seenTs = getNumberProp(key, 0);
  if (seenTs <= 0) return false;

  const tolerance = type === 'on'
    ? CFG.DETECTION.ON_MATCH_TOLERANCE_MS
    : CFG.DETECTION.OFF_MATCH_TOLERANCE_MS;

  return seenTs >= Number(eventTs) - tolerance;
}

/**
 * Виконує запит до Telegram Bot API.
 *
 * @param {string} method — назва API-методу (напр. 'sendMessage').
 * @param {Object} payload — тіло запиту.
 * @return {Object} Розпарсена JSON-відповідь.
 * @throws {Error} Якщо API повернув `ok: false`.
 */
function telegramRequest(method, payload) {
  const url = 'https://api.telegram.org/bot' + CFG.TELEGRAM.BOT_TOKEN + '/' + method;

  const res = UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify(payload),
    muteHttpExceptions: true,
  });

  const text = res.getContentText();
  const data = JSON.parse(text);

  if (!data || data.ok !== true) {
    throw new Error('Telegram API помилка: ' + text);
  }

  return data;
}

// ─── Утиліти ─────────────────────────────────────────────────────────────────

/**
 * Завантажує чергу fallback-подій з PropertiesService.
 * @return {Object[]}
 */
function loadPendingEvents() {
  const raw = PROPS.getProperty(KEYS.PENDING_EVENTS);
  if (!raw) return [];

  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (e) {
    return [];
  }
}

/**
 * Зберігає чергу fallback-подій. Видаляє властивість,
 * якщо черга порожня, для економії сховища.
 *
 * @param {Object[]} events
 */
function savePendingEvents(events) {
  if (!events || events.length === 0) {
    PROPS.deleteProperty(KEYS.PENDING_EVENTS);
    return;
  }

  PROPS.setProperty(KEYS.PENDING_EVENTS, JSON.stringify(events));
}

/**
 * Читає числову властивість з fallback-значенням за замовчуванням.
 *
 * @param {string} key
 * @param {number} fallback
 * @return {number}
 */
function getNumberProp(key, fallback) {
  const value = Number(PROPS.getProperty(key));
  return Number.isFinite(value) ? value : fallback;
}

/**
 * Перевіряє, що всі обов'язкові поля CFG заповнені.
 * Кидає помилку зі списком незаповнених полів.
 */
function validateConfigOrThrow() {
  const issues = [];

  if (!Array.isArray(CFG.POWER.URLS) || CFG.POWER.URLS.length === 0) {
    issues.push('CFG.POWER.URLS порожній');
  } else {
    for (let i = 0; i < CFG.POWER.URLS.length; i++) {
      if (String(CFG.POWER.URLS[i]).indexOf('<PASTE_') !== -1) {
        issues.push('CFG.POWER.URLS[' + i + '] не заповнений');
      }
    }
  }

  if (String(CFG.TELEGRAM.BOT_TOKEN).indexOf('<PASTE_') !== -1) {
    issues.push('CFG.TELEGRAM.BOT_TOKEN не заповнений');
  }
  if (String(CFG.TELEGRAM.GROUP_CHAT_ID).indexOf('<PASTE_') !== -1) {
    issues.push('CFG.TELEGRAM.GROUP_CHAT_ID не заповнений');
  }
  if (String(CFG.TELEGRAM.OWNER_CHAT_ID).indexOf('<PASTE_') !== -1) {
    issues.push('CFG.TELEGRAM.OWNER_CHAT_ID не заповнений');
  }

  if (issues.length > 0) {
    throw new Error('Заповніть конфігурацію:\n- ' + issues.join('\n- '));
  }
}

// ─── Логування ───────────────────────────────────────────────────────────────

/**
 * Записує структурований запис у лог (якщо увімкнено детальне логування).
 *
 * @param {string} message
 * @param {*} [data]
 */
function writeLog(message, data) {
  if (!CFG.LOG.VERBOSE) return;
  if (typeof data === 'undefined') {
    Logger.log(CFG.LOG.PREFIX + ' ' + message);
    return;
  }
  Logger.log(CFG.LOG.PREFIX + ' ' + message + ' | ' + safeStringify(data));
}

/**
 * Безпечно серіалізує значення в JSON, обрізаючи якщо надто довге.
 *
 * @param {*} value
 * @return {string}
 */
function safeStringify(value) {
  try {
    const raw = JSON.stringify(value);
    if (!raw) return String(value);
    const maxLen = CFG.DETECTION.LOG_TRUNCATE_LENGTH;
    if (raw.length > maxLen) return raw.slice(0, maxLen) + '...';
    return raw;
  } catch (e) {
    return String(value);
  }
}
