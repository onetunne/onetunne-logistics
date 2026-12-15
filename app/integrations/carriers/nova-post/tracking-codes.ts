/**
 * Коди статусів відстеження Nova Post API v1.0 → наш TrackingStatus, фізична передача посилки й ознаки повернення
 * (чисті таблиці).
 *
 * Джерела (api-portal.novapost.com):
 * - GET /shipments/tracking (FullTracking) — перелік `currentStatus[].statusCode` / `historyOnlineTracking[].code`
 *   (58 кодів, однаковий у BasicTracking) і перелік назв подій `detailsTracking[].event`. Документація: «будуйте логіку
 *   на числових code/statusCode, а не на назвах event / eventName / status: коди стабільні, назви можуть змінитися, а
 *   різні коди можуть мати однакову назву». Тому назва події лише ДОПОВНЮЄ код (ніколи не скасовує його значення).
 * - Вебхуки, «Tracking status codes» — той самий перелік без 80/81, але з двома кодами, яких немає в описі FullTracking:
 *   70 «Added to manifest» і 107 «At pickup point» (разом — 60 кодів).
 * - Light Return: «The parent shipment status must be one of: `Issued (9, 10, 11, 106)`» і «only if the parent shipment
 *   has the **Delivered** status» — 9/10/11/106 означають «Видано» (доставлено).
 *
 * Тлумачення статусів, яких документація прямо не дає:
 * - 7/8/107/110/135/149 (у відділенні/поштоматі/пункті видачі/на зберіганні) → out_for_delivery: окремого «очікує
 *   в пункті видачі» в нашій моделі немає.
 * - Таблиця статусів не дає "returning"/"returned": повернення/відмова/переадресація/утилізація (102–105, 131, 132, 155)
 *   → exception. Повернення визначає модуль відстеження за ОЗНАКАМИ (нижче) і зворотним відправленням
 *   (createdOnTheBasis типу Return): «returning» — після першої ознаки повернення, «returned» — лише коли зворотне
 *   відправлення фактично видано відправнику.
 * - «customs» — лише поки митне оформлення триває. 31 («Departed from customs terminal»), 120 («Customs clearance
 *   completed») і 121 («Sent to destination city after customs») → in_transit: посилка вже не на митниці, подальше
 *   очікування — доставка (контроль «без змін статусу»), а не «застрягла на митниці».
 * - 70 («Added to manifest») → unknown: маніфест EuroGate (розділ Manifests) об'єднує «previously created shipments»;
 *   документація не пов'язує його з фізичною передачею, тож код не вважається ні передачею перевізнику, ні рухом посилки.
 * - 999 («Undetermined») і будь-який невідомий код → unknown.
 *
 * ФІЗИЧНА ПЕРЕДАЧА (NOVA_POST_HANDOVER_CODES / NOVA_POST_HANDOVER_EVENTS). Від неї залежать списання товару зі складу й
 * передача трек-номера в Shopify, тому ознака — лише та, що ДОВОДИТЬ: посилка фізично в мережі перевізника. Митна
 * попередня обробка декларації може прийти раніше за приймання посилки, тому митні / документальні коди самі по собі
 * передачу не доводять (рішення консервативне: хибне «ні» лише відкладає списання до наступного доказового коду —
 * 4, 5, 30… прийдуть неодмінно; хибне «так» списало б товар і повідомило б Shopify передчасно).
 *   Доводять: 4 «Accepted for sending»; 5 «Sent from the Sender's Division»; 6 «Arrived in the city of the Recipient»;
 *   7/8 «Arrived (at the Division / Postomat)»; 9/10/11 «Closed» і 106 «Received…» (Light Return: «Issued»);
 *   13/16 транзитний сортувальний центр; 17/19 транзитний склад (не використовуються, але означають рух посилки);
 *   30/115 «Arrived at customs terminal» і 31 «Departed from customs terminal» (посилка фізично на митному терміналі);
 *   198 «Cargo inspection by customs» (огляд самого вантажу); 121 «Sent to destination city after customs»;
 *   80/81 аеропорт; 101 «Uploaded to the courier for delivery»; 107 «At pickup point»; 110 тимчасове зберігання;
 *   135 «placed in Storage Area»; 149 «In storage»; 111 «Failed delivery attempt» і 112 «Delivery date postponed» (обидва —
 *   «for targeted delivery», тобто адресна доставка вже посилки); 113/141/144 «Storage period expired» (строк зберігання
 *   вже в пункті видачі); 102 «Returns», 103 «Refusal of shipment», 131 «Return of uncleared cargo» — відмова одержувача й
 *   повернення можливі лише з посилкою в мережі.
 *   НЕ доводять самі по собі: 1 «Ready to send» (лише створено), 2 «Deleted», 70 «Added to manifest» (документ);
 *   митна / документальна обробка декларації — 114, 116, 118, 119, 120, 122, 123, 125, 126, 127, 128, 130, 133,
 *   134 («handed over to the customs broker for processing» — брокер обробляє декларацію, документація не каже, що
 *   разом із вантажем), 138, 197, 199; 132 «Preparing for return» (підготовка повернення може стосуватися декларації);
 *   99 «Delivery to Postomat is impossible» (документація не уточнює, чий поштомат — відправника чи одержувача);
 *   104 «Redirecting» (переадресацію можна замовити й до приймання); 105 «Utilization» / 155 «transferred for disposal»
 *   і 117 «Cargo not found or lost» (подія DeclarationCargoNotArrive: «did not arrive on schedule» — можливо, вантаж до
 *   перевізника так і не надійшов); 999 «Undetermined». Посилка, що справді в мережі, має в історії доказові коди.
 *   Події (`event`, лише записи Passed / Now): ArrivalSenderWarehouse («Arrival at sender's warehouse»),
 *   ArrivalSenderPostomat («Arrival at sender's parcel locker»), ArrivalSenderDoors («Courier picked up the shipment from
 *   sender»), DepartureSenderWarehouse («Shipment dispatched from sender's warehouse»), PickUpReceivedByCourier
 *   («Shipment received by courier»), PickUpDone («Shipment picked up by courier»). НЕ доводять: CreateID, PickUpCreated /
 *   PickUpAppointedCourier / PickUpInProgress (забір лише замовлено), PickUpNotPacked / PickUpNotCompleted (забір не
 *   відбувся), події *Future (заплановані), DepartureSenderWarehouseFullfilment (фулфілмент перевізника — застосунок
 *   ним не користується; його посилки й так мають доказові коди).
 *
 * ОЗНАКИ ПОВЕРНЕННЯ / ЗМІНИ МАРШРУТУ (NOVA_POST_MARKER_CODES / NOVA_POST_MARKER_EVENTS; TrackingMarker у ../types).
 *   Повернення відправнику: 103 «Refusal of shipment» / подія UndeliveryReasonsClient («Not delivered (recipient refused
 *   the shipment)») → refused; 102 «Returns (sender ordered a return)» / OrderCargoReturn («Return requested») →
 *   return_ordered; EWCargoAutoReturnRecipient («Automatic return to sender») → auto_return; 131 «Return of uncleared
 *   cargo» → uncleared; 132 «Preparing for return» → preparing; пов'язане
 *   відправлення createdOnTheBasis типу Return → return_shipment (визначає модуль відстеження).
 *   Зміна маршруту (не повернення, але подальше «Closed» вже не доводить доставку одержувачу): 104 «Redirecting» /
 *   OrderRedirecting → redirect; 105 «Utilization», 155 «transferred for disposal» / Utilization, DeclarationUtilization
 *   → utilization; ReturnTransferPoint («Return to transfer point» — у пункт передачі, НЕ відправнику) → transfer_point;
 *   createdOnTheBasis типу Redirecting / Utilization / Redelivery (модуль відстеження).
 *   НЕ ознаки: ShelfLifeHasExpiredReturn («Not collected from Postomat — moved to the nearest division»: посилка лишається
 *   доступною одержувачу у відділенні; автоповернення, якщо її не заберуть, прийде окремою ознакою — auto_return, 102
 *   або зворотне відправлення), ShelfLifeHasExpired і 113/141/144 (строк зберігання минув — ще не повернення: окремої
 *   причини «storage_expired» немає, бо документація не пов'язує ці коди з поверненням), EWRedeliveryAddress /
 *   EWRedeliveryDivision (повторна спроба доставки того самого відправлення), UndeliveryReasonsNoConnection (немає
 *   зв'язку — невдала спроба).
 *   Модуль відстеження для статусів exception / failed_attempt і після ознак запитує деталі одного номера (пов'язані
 *   відправлення й причини недоставки) — так видно зворотну накладну й після «строк зберігання минув».
 */
import { isTrackingReturnReason, type TrackingMarker, type TrackingStatus } from "../types";

export const NOVA_POST_TRACKING_CODES: Readonly<Record<string, TrackingStatus>> = Object.freeze({
  "1": "created", // Ready to send
  "2": "cancelled", // Deleted
  "4": "accepted", // Accepted for sending
  "5": "in_transit", // Sent from the Sender's Division
  "6": "in_transit", // Arrived in the city of the Recipient
  "7": "out_for_delivery", // Arrived (at the Division)
  "8": "out_for_delivery", // Arrived (at the Postomat)
  "9": "delivered", // Closed (Light Return: «Issued»)
  "10": "delivered", // Closed, money transfer sent to the Sender
  "11": "delivered", // Closed, the sender has received the money transfer
  "13": "in_transit", // Arrival at the transit sorting center
  "16": "in_transit", // Departure from the transit sorting center
  "17": "in_transit", // ArrivalTransitWarehouse (currently not used)
  "19": "in_transit", // DepartureFromTransitWarehouse (currently not used)
  "30": "customs", // Arrived at customs terminal
  "31": "in_transit", // Departed from customs terminal (посилка вже не на митниці)
  "70": "unknown", // Added to manifest (лише вебхуки; не передача й не рух посилки)
  "80": "in_transit", // Departed from the airport by aircraft
  "81": "in_transit", // Arrived at the destination airport
  "99": "exception", // Delivery to Postomat is impossible
  "101": "out_for_delivery", // Uploaded to the courier for delivery to the address
  "102": "exception", // Returns (sender ordered a return)
  "103": "exception", // Refusal of shipment
  "104": "exception", // Redirecting
  "105": "exception", // Utilization
  "106": "delivered", // Received and created return shipment of Documents (Light Return: «Issued (9, 10, 11, 106)»)
  "107": "out_for_delivery", // At pickup point (лише вебхуки)
  "110": "out_for_delivery", // Transferred to temporary storage
  "111": "failed_attempt", // Failed delivery attempt (targeted delivery)
  "112": "failed_attempt", // Delivery date postponed (targeted delivery)
  "113": "exception", // Storage period expired (Postomat)
  "114": "customs", // Awaiting customs clearance
  "115": "customs", // Arrived at customs terminal
  "116": "exception", // Broker refusal — under resolution
  "117": "lost", // Cargo not found or lost (customs)
  "118": "exception", // Forbidden content — delivery impossible (customs)
  "119": "customs", // Customs clearance in progress
  "120": "in_transit", // Customs clearance completed (оформлення завершене)
  "121": "in_transit", // Sent to destination city after customs
  "122": "customs", // Preparing for transfer to customs
  "123": "exception", // Awaiting information from the recipient
  "125": "customs", // Preparing for transfer to customs
  "126": "customs", // Preparing for transfer to customs
  "127": "customs", // Customs declaration data verification in progress
  "128": "customs", // Processing accompanying documents prior to customs
  "130": "exception", // Import prohibited by customs
  "131": "exception", // Return of uncleared cargo
  "132": "exception", // Preparing for return
  "133": "exception", // Client communication regarding a customs comment
  "134": "customs", // Handed over to the customs broker
  "135": "out_for_delivery", // Placed in Storage Area
  "138": "exception", // Delay due to incorrect recipient information
  "141": "exception", // Storage period expired
  "144": "exception", // Storage period expired
  "149": "out_for_delivery", // In storage
  "155": "exception", // Transferred for disposal
  "197": "customs", // Processing customs documents
  "198": "customs", // Cargo inspection by customs
  "199": "customs", // Shipment requires customs clearance
  "999": "unknown", // Undetermined
});

/** Усі документовані коди (для перевірки повноти таблиці). */
export const NOVA_POST_DOCUMENTED_TRACKING_CODES: readonly string[] = Object.freeze(Object.keys(NOVA_POST_TRACKING_CODES));

/** Код статусу Nova Post → TrackingStatus; невідомий/порожній код → "unknown". */
export function mapNovaPostTrackingCode(code: string | number | null | undefined): TrackingStatus {
  if (code === null || code === undefined) return "unknown";
  const key = String(code).trim();
  return Object.prototype.hasOwnProperty.call(NOVA_POST_TRACKING_CODES, key) ? NOVA_POST_TRACKING_CODES[key]! : "unknown";
}

/** Коди, що доводять фізичне отримання посилки перевізником (обґрунтування — у заголовку файлу). */
export const NOVA_POST_HANDOVER_CODES: readonly string[] = Object.freeze([
  "4", "5", "6", "7", "8", "9", "10", "11", "13", "16", "17", "19", "30", "31", "80", "81", "101", "102", "103", "106", "107",
  "110", "111", "112", "113", "115", "121", "131", "135", "141", "144", "149", "198",
]);

/** Документовані коди, що самі по собі фізичної передачі НЕ доводять (кожен код — рівно в одному з двох переліків). */
export const NOVA_POST_NON_HANDOVER_CODES: readonly string[] = Object.freeze([
  "1", "2", "70", "99", "104", "105", "114", "116", "117", "118", "119", "120", "122", "123", "125", "126", "127", "128", "130",
  "132", "133", "134", "138", "155", "197", "199", "999",
]);

/** Назви подій FullTracking (`event`), що доводять отримання посилки від відправника (лише записи Passed / Now). */
export const NOVA_POST_HANDOVER_EVENTS: readonly string[] = Object.freeze([
  "ArrivalSenderWarehouse",
  "ArrivalSenderPostomat",
  "ArrivalSenderDoors",
  "DepartureSenderWarehouse",
  "PickUpReceivedByCourier",
  "PickUpDone",
]);

/** Ознаки повернення / зміни маршруту за кодом статусу (обґрунтування — у заголовку файлу). */
export const NOVA_POST_MARKER_CODES: Readonly<Record<string, TrackingMarker>> = Object.freeze({
  "102": "return_ordered",
  "103": "refused",
  "131": "uncleared",
  "132": "preparing",
  "104": "redirect",
  "105": "utilization",
  "155": "utilization",
});

/** Ознаки повернення / зміни маршруту за назвою події FullTracking (`event`). */
export const NOVA_POST_MARKER_EVENTS: Readonly<Record<string, TrackingMarker>> = Object.freeze({
  UndeliveryReasonsClient: "refused",
  OrderCargoReturn: "return_ordered",
  EWCargoAutoReturnRecipient: "auto_return",
  OrderRedirecting: "redirect",
  Utilization: "utilization",
  DeclarationUtilization: "utilization",
  ReturnTransferPoint: "transfer_point",
});

const own = (table: object, key: string) => Object.prototype.hasOwnProperty.call(table, key);
const codeKey = (code: string | number | null | undefined) => (code === null || code === undefined ? "" : String(code).trim());

/** Код або назва події доводить фізичне отримання посилки перевізником. */
export function novaPostConfirmsHandover(code: string | number | null | undefined, event?: string | null): boolean {
  const key = codeKey(code);
  if (key && NOVA_POST_HANDOVER_CODES.includes(key)) return true;
  return typeof event === "string" && NOVA_POST_HANDOVER_EVENTS.includes(event.trim());
}

/**
 * Ознака повернення / зміни маршруту за кодом і назвою події. Повернення важливіше за зміну маршруту; серед однакових
 * за видом — назва події (точніша: напр. автоповернення з кодом 102), без неї — код.
 */
export function novaPostMarker(code: string | number | null | undefined, event?: string | null): TrackingMarker | null {
  const key = codeKey(code);
  const byCode = key && own(NOVA_POST_MARKER_CODES, key) ? NOVA_POST_MARKER_CODES[key]! : null;
  const name = typeof event === "string" ? event.trim() : "";
  const byEvent = name && own(NOVA_POST_MARKER_EVENTS, name) ? NOVA_POST_MARKER_EVENTS[name]! : null;
  if (byEvent && byCode && isTrackingReturnReason(byCode) && !isTrackingReturnReason(byEvent)) return byCode;
  return byEvent ?? byCode;
}
