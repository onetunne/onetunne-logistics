/**
 * Етап 8 (S8-0): контракт ядра месенджер-бота, незалежний від каналу (docs/stage8-design.md §3, §7).
 *
 * Потік: транспорт каналу (Telegram — app/modules/telegram; WhatsApp — у майбутньому) перетворює оновлення на
 * InboundEnvelope → ядро (app/modules/messenger/core.server.ts) знаходить прив'язку, відновлює актора з ПОТОЧНИМИ правами,
 * маршрутизує подію до екрана / дії й повертає BotReply (список OutAction) → транспорт доставляє дії в канал.
 * Екрани й дії лише викликають НАЯВНІ сервіси застосунку (замовлення, накладні, склад, фінанси) — логіки Shopify,
 * Nova Post, складу й фінансів тут немає.
 *
 * Файл без залежностей від бази й React (лише типи) — його імпортують ядро, транспорти, екрани й тести.
 */
import type { Actor, Permission } from "~/domain/permissions";
import type { TFunction } from "~/i18n";
import type { Locale } from "~/i18n/types";
import type { ServiceContext } from "~/server/types";
import type {
  JournalKind,
  JournalTargetType,
  LinkStatus,
  MessengerChannel,
  MessengerOutcome,
  NotificationType,
  PersonalDataMode,
  DailyReportDay,
} from "./constants";

// ---------------------------------------------------------------------------------------------------------------
// Можливості каналу (рендерер ядра не перевищує жодної межі; WhatsApp матиме інші числа)
// ---------------------------------------------------------------------------------------------------------------

export interface ChannelCapabilities {
  channel: MessengerChannel;
  /** Довжина тексту одного повідомлення (Telegram: 4096 символів після розбору сутностей). */
  maxTextLength: number;
  /** Довжина підпису документа (Telegram: 1024). */
  maxCaptionLength: number;
  /** Байтів у даних кнопки (Telegram callback_data: 1–64 байти). */
  maxCallbackBytes: number;
  /** Кнопок у рядку / рядків у клавіатурі (власна межа зручності на телефоні). */
  maxButtonsPerRow: number;
  maxButtonRows: number;
  /** Текст сповіщення-відповіді на кнопку (Telegram answerCallbackQuery: 0–200 символів). */
  maxAnswerLength: number;
  /** Розмір файлу, який бот може надіслати (Telegram: 50 МБ). */
  maxDocumentBytes: number;
  /** Чи можна редагувати надіслане повідомлення. */
  supportsEdit: boolean;
  /** Чи можна видалити надіслане ботом повідомлення. */
  supportsDelete: boolean;
}

// ---------------------------------------------------------------------------------------------------------------
// Вхід
// ---------------------------------------------------------------------------------------------------------------

/** Подія з чату, вже без особливостей каналу. */
export type InboundEvent =
  /** /start з параметром (одноразовий код прив'язки) або без. */
  | { kind: "start"; payload: string | null }
  /** Команда "/name args" (назва — нижній регістр, без "@bot"). */
  | { kind: "command"; command: string; args: string }
  /** Звичайний текст (номер замовлення, відповідь на запит введення, текстова команда). */
  | { kind: "text"; text: string }
  /** Натискання кнопки: data — закодовані дані (callbacks.ts), callbackId — для обов'язкової відповіді каналу. */
  | { kind: "callback"; data: string; callbackId: string; messageId: number | null }
  /** Голосове повідомлення: розпізнавання мовлення НЕ підключено (лише інтерфейс SpeechToText). */
  | { kind: "voice"; durationSec: number; callbackId?: never }
  /** Будь-що інше (фото, стікер, документ від користувача) — ввічлива відмова. */
  | { kind: "unsupported" };

/** Відправник за даними каналу (для прив'язки й мови; у журнал не пишеться). */
export interface InboundSender {
  /** Ідентифікатор користувача в каналі (Telegram user.id) — десятковий рядок. */
  externalId: string;
  /** "@username" або ім'я — лише для списку прив'язаних облікових записів власника (≤ 64 символи). */
  label: string | null;
  /** Мова клієнта каналу (Telegram language_code), якщо відома. */
  languageCode: string | null;
}

/** Конверт вхідного оновлення від транспорту. */
export interface InboundEnvelope {
  channel: MessengerChannel;
  /** Ідентифікатор оновлення каналу (Telegram update_id) — дедуплікація; null — подія симулятора без id. */
  updateId: number | null;
  /** Адреса чату (Telegram — id особистого чату; симулятор — "sim-…"). */
  address: string;
  /** Тип чату каналу: лише "private" обробляється (групи / канали — ігноруються). */
  chatType: "private" | "group" | "supergroup" | "channel" | "other";
  sender: InboundSender;
  event: InboundEvent;
  receivedAt: Date;
}

// ---------------------------------------------------------------------------------------------------------------
// Вихід
// ---------------------------------------------------------------------------------------------------------------

/** Кнопка: або дані для бота (callback), або посилання (url) — рівно одне. */
export type OutButton = { text: string; callback: string; url?: never } | { text: string; url: string; callback?: never };

/** Постійна клавіатура внизу чату (головне меню). */
export interface OutReplyKeyboard {
  rows: string[][];
  placeholder?: string;
}

/** Нове повідомлення. Текст — HTML у межах можливостей каналу (лише b, i, code, a; екранування — render.ts). */
export interface OutMessage {
  kind: "message";
  html: string;
  buttons?: OutButton[][];
  /** Заборонити пересилання й збереження (дані доставки, документи з персональними даними). */
  protect?: boolean;
  /** Без звуку (масові сповіщення нічної пори тощо). */
  silent?: boolean;
  /** Показати / прибрати постійну клавіатуру. */
  replyKeyboard?: OutReplyKeyboard | "remove";
  /** Попросити відповідь (поле введення з підказкою) — для покрокового введення. */
  forceReply?: { placeholder: string };
  /**
   * id підтвердження, кнопки якого несе це повідомлення: ядро запам'ятовує id надісланого повідомлення в
   * messenger_confirmations.message_id, щоб результат дії (зокрема фонової) відредагував саме його.
   */
  confirmationId?: string;
}

/** Редагування раніше надісланого повідомлення (результат дії замість кнопок підтвердження). */
export interface OutEdit {
  kind: "edit";
  messageId: number;
  html: string;
  buttons?: OutButton[][];
}

/** Готовий файл для надсилання. */
export interface OutFile {
  name: string;
  contentType: string;
  bytes: Uint8Array;
}

/** Документ (PDF / CSV / XLSX). Персональні дані — лише protect: true і лише на явний запит (§5.6). */
export interface OutDocument {
  kind: "document";
  file: OutFile;
  caption?: string;
  protect?: boolean;
  /** Inline-кнопки під документом (інтеграція ведучого: «🙈 Приховати» — hideButton, §5.6). */
  buttons?: OutButton[][];
}

/**
 * Фото за адресою https:// (комплектація: справжні фото товарів Shopify; канал сам завантажує файл за адресою — Telegram
 * sendPhoto, T62). Підпис — HTML (≤ maxCaptionLength), без персональних даних. Адреса фото НЕ потрапляє в журнали.
 * Адресу, яку канал не прийняв, транспорт Telegram для cdn.shopify.com завантажує сам і надсилає файлом
 * (integrations/telegram/photo-download.server.ts); фото, яке так і не дійшло, лише пропускається (решта дій — далі).
 */
export interface OutPhoto {
  kind: "photo";
  url: string;
  caption?: string;
  protect?: boolean;
  silent?: boolean;
  buttons?: OutButton[][];
}

/**
 * Фото товарів альбомом (Telegram sendMediaGroup, T84: 2–10; одне фото — як OutPhoto): кожне — адреса https:// і
 * підпис-HTML; кнопок альбом не має (картка з кнопками — окремим повідомленням після нього). Альбом, який канал не
 * прийняв (400), транспорт типово надсилає окремими фото з тим самим запасним шляхом, що OutPhoto (fallback "singles");
 * fallback "none" — відмова альбому повертається викликачу (відправник черги сам веде хід окремих фото й повтори).
 */
export interface OutAlbum {
  kind: "album";
  photos: ReadonlyArray<{ url: string; caption?: string }>;
  protect?: boolean;
  silent?: boolean;
  fallback?: "singles" | "none";
}
/** Обов'язкова відповідь на натискання кнопки (Telegram answerCallbackQuery). */
export interface OutAnswer {
  kind: "answer";
  callbackId: string;
  text?: string;
  alert?: boolean;
}

/** Видалення повідомлення бота (кнопка «Приховати» біля персональних даних). */
export interface OutDelete {
  kind: "delete";
  messageId: number;
  /**
   * Якщо канал відмовився видаляти (Telegram — лише повідомлення, молодші за 48 год, T76): замінити текст повідомлення
   * цим HTML (уже екранований) без кнопок. Документ так не змінити — тоді нічого (лише код у журналі логера).
   */
  fallbackHtml?: string;
}

/** Показати «друкує…» / «надсилає файл…» поки триває дія. */
export interface OutTyping {
  kind: "typing";
  action: "typing" | "upload_document";
}

export type OutAction = OutMessage | OutEdit | OutDocument | OutPhoto | OutAlbum | OutAnswer | OutDelete | OutTyping;

/** Що записати в журнал бота про обробку (без тексту, персональних даних і сум). */
export interface JournalNote {
  action: string;
  outcome: MessengerOutcome;
  targetType?: JournalTargetType;
  targetId?: string;
}

export interface BotReply {
  actions: OutAction[];
  journal: JournalNote;
}

// ---------------------------------------------------------------------------------------------------------------
// Прив'язка, стан розмови, налаштування
// ---------------------------------------------------------------------------------------------------------------

/** Стан покрокового введення (напр. «надішліть новий індекс»): кому з екранів належить і що чекаємо. */
export interface ConversationState {
  /** Простір імен екрана-власника (той самий, що в callbacks). */
  ns: string;
  /** Крок у межах екрана. */
  step: string;
  /** Дані кроку: лише id, номери, коди (без персональних даних, крім уже введеного користувачем значення). */
  data: Record<string, string | number | boolean | null>;
}

export interface NotificationPrefs {
  /** Тип → увімкнено. Відсутній ключ — значення за замовчуванням для ролі (notifications/types.ts). */
  enabled: Partial<Record<NotificationType, boolean>>;
  dailyReportTime: string;
  dailyReportDay: DailyReportDay;
}

/** Рядок прив'язки, як його бачить ядро й екрани (адреса чату — лише транспорту). */
export interface LinkView {
  id: string;
  channel: MessengerChannel;
  actorId: string;
  status: LinkStatus;
  locale: Locale;
  label: string | null;
  prefs: NotificationPrefs;
  state: ConversationState | null;
  version: number;
  linkedAt: Date;
  lastSeenAt: Date | null;
}

/** Політика бота з налаштувань власника (settings key "telegram"). */
export interface BotPolicy {
  enabled: boolean;
  personalData: PersonalDataMode;
  allowStaff: boolean;
}

// ---------------------------------------------------------------------------------------------------------------
// Екрани й дії
// ---------------------------------------------------------------------------------------------------------------

/** Запит до екрана: контекст сервісів від імені прив'язаного користувача з ПОТОЧНИМИ правами. */
export interface BotRequest {
  /** ctx.actor — прив'язаний користувач (resolveStoredActor), не SYSTEM_ACTOR. */
  ctx: ServiceContext;
  actor: Actor;
  link: LinkView;
  locale: Locale;
  t: TFunction;
  caps: ChannelCapabilities;
  policy: BotPolicy;
  event: InboundEvent;
  /** id повідомлення з кнопкою (для редагування), якщо подія — натискання. */
  messageId: number | null;
  /**
   * Повторна доставка того самого оновлення, обробка якого раніше не завершилася (збій процесу посеред обробки —
   * journal.server.ts beginJournal); since — початок попередньої спроби. Підтвердження синхронної дії, що «зависло» в
   * executing через той збій, виконується знову (дії ідемпотентні — confirm.server.ts); «Немає товару» / «Інша
   * проблема» без коментаря не повторює запис, який попередня спроба вже зробила (packing/picking.server.ts retrySince).
   */
  redelivered?: { since: Date };
}

/** Обробник маршруту: дані кнопки вже розібрані (args — частини після простору імен і дієслова). */
export type ScreenHandler = (req: BotRequest, args: readonly string[]) => Promise<BotReply>;

/** Обробник введеного тексту для стану розмови цього екрана. */
export type StateInputHandler = (req: BotRequest, state: ConversationState, text: string) => Promise<BotReply>;

/**
 * Що чекає крок стану розмови (ядро, textInput — C3 фінального огляду):
 * - "query" — запит / вибір (пошук товару, країна, номер для пошуку): фраза, яку розбір (interpreter) відносить до
 *   ІНШОГО розділу, — навігація: стан скасовується, відкривається той розділ;
 * - "value" — значення, яке людина вводить (поле доставки, кількість, дата, час): текст завжди отримує обробник стану.
 * Номер замовлення окремим повідомленням («1001») завжди лишається обробнику стану: у кожному розділі число — можливе
 * значення (номер у фінансах, кількість, час «2130», індекс, артикул).
 */
export type StateInputKind = "query" | "value";

/**
 * Екран (розділ бота): простір імен у даних кнопок ("o" — замовлення, "w" — накладні, …), дієслова й обробник
 * тексту для власного стану розмови. Видимість у меню — requiredAny (будь-який із дозволів); сервери екранів однаково
 * перевіряють дозволи кожної дії (requirePermission наявних сервісів).
 */
export interface Screen {
  ns: string;
  requiredAny: readonly Permission[];
  /** Лише власник (фінанси): role owner + finance.view (requireFinance у сервісах). */
  ownerOnly?: boolean;
  verbs: Readonly<Record<string, ScreenHandler>>;
  onStateInput?: StateInputHandler;
  /**
   * Вид кроку стану (StateInputKind). Без цієї функції: "value", якщо екран зберіг у стані дані кроку (state.data не
   * порожнє: замовлення й поле, позиція й кількість…), інакше "query".
   */
  stateInputKind?: (state: ConversationState) => StateInputKind;
}

/**
 * Дія, що змінює дані: лише через серверне підтвердження (messenger_confirmations). preview будує текст і payload;
 * execute викликає наявний сервіс від імені ПОТОЧНОГО актора (права перевіряються ще раз). async — дія з викликом
 * перевізника / файлами: виконується фоновим завданням messenger.action (у демо — «насосом»), результат редагує
 * повідомлення підтвердження.
 */
export interface ActionDefinition<P extends Record<string, unknown> = Record<string, unknown>> {
  name: string;
  /** Усі ці дозволи потрібні (перевіряються і при підтвердженні, і перед виконанням). */
  permissions: readonly Permission[];
  ownerOnly?: boolean;
  async: boolean;
  /**
   * Чи потрібне підтвердження людиною (типово true). false — лише ВАЖКЕ ЧИТАННЯ без змін (PDF перевізника, об'єднані
   * етикетки, пакети інвойсів, експорт фінансів): без кнопки «Підтвердити», але так само поза вебхуком —
   * startDeferredAction (confirm.server.ts): рядок messenger_confirmations одразу «executing», завдання messenger.action
   * (у демо — одразу після відповіді). Дію з confirm: false НЕ можна запустити через cf:y, а дію з підтвердженням —
   * через startDeferredAction (S8-1A, відхилення в docs/stage8-design.md §18).
   */
  confirm?: boolean;
  /** Перевірка й нормалізація payload (zod усередині) — недійсне → помилка «invalid». */
  parse(payload: unknown): P;
  execute(req: ActionRequest<P>): Promise<ActionResult>;
}

export interface ActionRequest<P> {
  ctx: ServiceContext;
  actor: Actor;
  link: LinkView;
  locale: Locale;
  t: TFunction;
  caps: ChannelCapabilities;
  policy: BotPolicy;
  payload: P;
  confirmationId: string;
}

export interface ActionResult {
  /** Текст результату (HTML) — замінює повідомлення підтвердження. */
  html: string;
  buttons?: OutButton[][];
  /** Додаткові повідомлення / документи після результату. */
  extra?: OutAction[];
  outcome: MessengerOutcome;
  /** Код результату для журналу й підтвердження (напр. created, already_exists, carrier_not_configured). */
  code: string;
  targetType?: JournalTargetType;
  targetId?: string;
}

/** Канал доставки вихідних дій (Telegram API, симулятор демо; у майбутньому WhatsApp). */
export interface MessengerTransport {
  readonly channel: MessengerChannel;
  readonly caps: ChannelCapabilities;
  /** Доставляє дії в чат; повертає id надісланих повідомлень у тому ж порядку (null — не повідомлення). */
  deliver(address: string, actions: readonly OutAction[]): Promise<Array<number | null>>;
}

/** Результат обробки вхідного оновлення ядром (для маршруту вебхука й симулятора). */
export interface InboundResult {
  /** Дії, які транспорт має доставити в чат (уже з відповіддю на кнопку, якщо подія — натискання). */
  actions: OutAction[];
  outcome: MessengerOutcome;
  journalKind: JournalKind;
  /**
   * Те саме оновлення ще обробляється (рядок журналу без finished_at, молодший за INBOUND_RECLAIM_AFTER_MS) — нічого не
   * зроблено; канал має повторити доставку пізніше (вебхук → 503): якщо перша обробка впала, повтор обробить оновлення.
   */
  retryLater?: boolean;
}
