# Telegram Bot API і Render: факти з офіційної документації

Дослідження для етапу 8 (Telegram). Документацію завантажено **2 грудня 2026 р.** у локальні текстові файли; усі факти
нижче взято ЛИШЕ з них — без мережі й без пам'яті. **НЕ ЗНАЙДЕНО** — у завантажених сторінках цього немає (це не доказ,
що такого правила не існує). Номери T… (Telegram) і R… (Render) — стабільні, для посилань із проєктного документа.
Формат факту: пояснення українською → дослівна цитата англійською в `code` («·» — окремі цитати, «…» — пропуск
частини тексту між цитатами) → URL розділу. Нічого з цього не перевірено на реальному боті чи сервісі Render.
Версія Bot API на сторінці — `Bot API 10.5` від `November 22, 2026` (https://core.telegram.org/bots/api#november-22-2026).

## Джерела

| Сторінка | URL | Примітка |
|---|---|---|
| Bot API (довідник) | https://core.telegram.org/bots/api | методи, типи, форматування |
| Features | https://core.telegram.org/bots/features | команди, клавіатури, deep linking, BotFather |
| FAQ | https://core.telegram.org/bots/faq | ліміти, webhook, файли |
| Tutorial | https://core.telegram.org/bots/tutorial | токен, надсилання, кнопки |
| Webhooks | https://core.telegram.org/bots/webhooks | «Marvin's Marvellous Guide…»: TLS, IP, порти |
| Render: env | https://render.com/docs/environment-variables | це сторінка «Default Environment Variables»; сторінку «Environment Variables and Secrets» (`/docs/configure-environment-variables`) НЕ завантажено |
| Render: free | https://render.com/docs/free | «Deploy for Free» |
| Render: web | https://render.com/docs/web-services | «Web Services» |

Кілька фактів Render взято з підказок глосарія, вбудованих у HTML сторінки (у тексті сторінки їх не видно без наведення);
вони позначені «(глосарій)».

## Telegram Bot API

### 1. Запити й відповіді

- **T1. Адреса запиту.** Лише HTTPS; токен бота — частина шляху.
  `All queries to the Telegram Bot API must be served over HTTPS and need to be presented in this form: https://api.telegram.org/bot<token>/METHOD_NAME.` — https://core.telegram.org/bots/api#making-requests
- **T2. GET/POST і чотири способи передати параметри.** JSON — для всього, крім завантаження файлів; файли — multipart/form-data.
  `We support GET and POST HTTP methods. We support four ways of passing parameters in Bot API requests:` · `URL query string` · `application/x-www-form-urlencoded` · `application/json (except for uploading files)` · `multipart/form-data (use to upload files)` — https://core.telegram.org/bots/api#making-requests
- **T3. Регістр і кодування.** Назви методів без урахування регістру; лише UTF-8.
  `All methods in the Bot API are case-insensitive.` · `All queries must be made using UTF-8.` — https://core.telegram.org/bots/api#making-requests
- **T4. Відповідь: ok / result / description.**
  `The response contains a JSON object, which always has a Boolean field 'ok' and may have an optional String field 'description'` … `If 'ok' equals True, the request was successful and the result of the query can be found in the 'result' field.` — https://core.telegram.org/bots/api#making-requests
- **T5. Помилка: error_code і parameters.** Вміст `error_code` може змінитися; для автоматичної обробки деяких помилок є `parameters`.
  `An Integer 'error_code' field is also returned, but its contents are subject to change in the future.` · `Some errors may also have an optional field 'parameters' of the type ResponseParameters` — https://core.telegram.org/bots/api#making-requests
- **T6. ResponseParameters.** `retry_after` — скільки секунд чекати після flood control; `migrate_to_chat_id` — група стала супергрупою.
  `Optional. In case of exceeding flood control, the number of seconds left to wait before the request can be repeated` · `Optional. The group has been migrated to a supergroup with the specified identifier.` — https://core.telegram.org/bots/api#responseparameters
- **T7. Вигляд токена.**
  `The token looks something like 123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11` — https://core.telegram.org/bots/api#authorizing-your-bot

### 2. Оновлення (Update)

- **T8. Два взаємовиключні способи; оновлення зберігаються ≤ 24 год.**
  `There are two mutually exclusive ways of receiving updates for your bot - the getUpdates method on one hand and webhooks on the other.` · `Incoming updates are stored on the server until the bot receives them either way, but they will not be kept longer than 24 hours.` — https://core.telegram.org/bots/api#getting-updates
- **T9. update_id зростає послідовно; повтори треба ігнорувати.**
  `Update identifiers start from a certain positive number and increase sequentially.` … `it allows you to ignore repeated updates or to restore the correct update sequence, should they get out of order.` — https://core.telegram.org/bots/api#update
- **T10. Після тижня без оновлень update_id стає випадковим** (не можна вважати, що новий id завжди більший).
  `If there are no new updates for at least a week, then the identifier of the next update will be chosen randomly instead of sequentially.` — https://core.telegram.org/bots/api#update
- **T11. В одному оновленні — щонайбільше одне поле-подія.**
  `At most one of the optional fields can be present in any given update.` — https://core.telegram.org/bots/api#update
- **T12. message і callback_query.**
  `Optional. New incoming message of any kind - text, photo, sticker, etc.` · `Optional. New incoming callback query` — https://core.telegram.org/bots/api#update
- **T13. edited_message** може приходити й через зміни полів, які бот не використовує.
  `Optional. New version of a message that is known to the bot and was edited. This update may at times be triggered by changes to message fields that are either unavailable or not actively used by your bot.` — https://core.telegram.org/bots/api#update
- **T14. my_chat_member: користувач заблокував/розблокував бота.**
  `For private chats, this update is received only when the bot is blocked or unblocked by the user.` — https://core.telegram.org/bots/api#update
- **T15. Telegram не зберігає оброблені оновлення** — історію, стани меню, налаштування веде сам бот.
  `Telegram does not host an update database for you – once you process and consume an update, it will no longer be available.` — https://core.telegram.org/bots/tutorial#database

### 3. Webhook: setWebhook, deleteWebhook, getWebhookInfo

- **T16. Доставка: HTTPS POST із JSON Update.**
  `Whenever there is an update for the bot, we will send an HTTPS POST request to the specified URL, containing a JSON-serialized Update.` — https://core.telegram.org/bots/api#setwebhook
- **T17. Повтори при відповіді не 2XY** (так у тексті). Кількість спроб, інтервали й таймаут очікування відповіді — НЕ ЗНАЙДЕНО.
  `In case of an unsuccessful request (a request with response HTTP status code different from 2XY), we will repeat the request and give up after a reasonable number of attempts.` — https://core.telegram.org/bots/api#setwebhook
- **T18. url.** Порожній рядок знімає webhook.
  `HTTPS URL to send updates to. Use an empty string to remove webhook integration.` — https://core.telegram.org/bots/api#setwebhook
- **T19. certificate і ip_address** (потрібні лише для самопідписаного сертифіката / фіксованої IP).
  `Upload your public key certificate so that the root certificate in use can be checked.` · `The fixed IP address which will be used to send webhook requests instead of the IP address resolved through DNS` — https://core.telegram.org/bots/api#setwebhook
- **T20. max_connections: 1–100, типово 40.**
  `The maximum allowed number of simultaneous HTTPS connections to the webhook for update delivery, 1-100. Defaults to 40.` — https://core.telegram.org/bots/api#setwebhook
- **T21. allowed_updates.** Порожній список — усе, крім `chat_member`, `message_reaction`, `message_reaction_count`; не вказано — діє попереднє.
  `Specify an empty list to receive all update types except chat_member, message_reaction, and message_reaction_count (default). If not specified, the previous setting will be used.` — https://core.telegram.org/bots/api#setwebhook
- **T22. allowed_updates діє не миттєво.**
  `Please note that this parameter doesn't affect updates created before the call to setWebhook, so unwanted updates may be received for a short period of time.` — https://core.telegram.org/bots/api#setwebhook
- **T23. drop_pending_updates** (є і в setWebhook, і в deleteWebhook).
  `Pass True to drop all pending updates` — https://core.telegram.org/bots/api#setwebhook, https://core.telegram.org/bots/api#deletewebhook
- **T24. secret_token: 1–256 символів, лише A-Z, a-z, 0-9, `_`, `-`.**
  `A secret token to be sent in a header “X-Telegram-Bot-Api-Secret-Token” in every webhook request, 1-256 characters. Only characters A-Z, a-z, 0-9, _ and - are allowed.` — https://core.telegram.org/bots/api#setwebhook
- **T25. Заголовок X-Telegram-Bot-Api-Secret-Token** — спосіб перевірити, що webhook встановили ми.
  `If specified, the request will contain a header “X-Telegram-Bot-Api-Secret-Token” with the secret token as content.` — https://core.telegram.org/bots/api#setwebhook
- **T26. Примітки setWebhook: getUpdates вимкнено; порти 443, 80, 88, 8443.**
  `1. You will not be able to receive updates using getUpdates for as long as an outgoing webhook is set up.` · `3. Ports currently supported for webhooks: 443, 80, 88, 8443.` — https://core.telegram.org/bots/api#setwebhook
- **T27. Самопідписаний сертифікат — лише як InputFile.**
  `2. To use a self-signed certificate, you need to upload your public key certificate using the certificate parameter. Please upload it as InputFile; sending a String will not work.` — https://core.telegram.org/bots/api#setwebhook
- **T28. Примітки getUpdates.**
  `1. This method will not work if an outgoing webhook is set up.` · `2. In order to avoid getting duplicate updates, recalculate offset after each server response.` — https://core.telegram.org/bots/api#getupdates
- **T29. deleteWebhook** — повернення до getUpdates (параметр drop_pending_updates — T23).
  `Use this method to remove webhook integration if you decide to switch back to getUpdates.` — https://core.telegram.org/bots/api#deletewebhook
- **T30. getWebhookInfo.**
  `Use this method to get the current webhook status. Requires no parameters.` · `If the bot is using getUpdates, it will return an object with the url field empty.` — https://core.telegram.org/bots/api#getwebhookinfo
- **T31. WebhookInfo: поля для моніторингу** — `url`, `pending_update_count`, `last_error_date`, `last_error_message` (є ще has_custom_certificate, ip_address, last_synchronization_error_date, max_connections, allowed_updates).
  `Webhook URL, may be empty if webhook is not set up` · `Number of updates awaiting delivery` · `Optional. Unix time for the most recent error that happened when trying to deliver an update via webhook` — https://core.telegram.org/bots/api#webhookinfo
- **T32. last_error_message.**
  `Optional. Error message in human-readable format for the most recent error that happened when trying to deliver an update via webhook` — https://core.telegram.org/bots/api#webhookinfo
- **T33. Виклик методу у відповіді на webhook** (параметр `method` у тілі відповіді): можна, але результат невідомий.
  `If you're using webhooks, you can perform a request to the Bot API while sending an answer to the webhook.` … `It's not possible to know that such a request was successful or get its result.` — https://core.telegram.org/bots/api#making-requests-when-getting-updates

### 4. Типи

- **T34. Цілі числа й необов'язкові поля.**
  `It is safe to use 32-bit signed integers for storing all Integer fields unless otherwise noted.` · `Optional fields may not be returned when irrelevant.` — https://core.telegram.org/bots/api#available-types
- **T35. User.id — до 52 значущих бітів** (може не вміститися в 32-бітне ціле).
  `This number may have more than 32 significant bits` … `But it has at most 52 significant bits, so a 64-bit integer or double-precision float type is safe for storing this identifier.` — https://core.telegram.org/bots/api#user
- **T36. Поля User:** `is_bot`, `first_name` (обов'язкові); `last_name`, `username`, `language_code` — необов'язкові.
  `True, if this user is a bot` · `User's or bot's first name` · `Optional. User's or bot's last name` · `Optional. User's or bot's username` · `Optional. IETF language tag of the user's language` — https://core.telegram.org/bots/api#user
- **T37. Chat: id (signed 64-bit) і type.**
  `Type of the chat, can be either “private”, “group”, “supergroup” or “channel”` · `so a signed 64-bit integer or double-precision float type is safe for storing this identifier.` — https://core.telegram.org/bots/api#chat
- **T38. Message: message_id, from, chat, date.**
  `Unique message identifier inside this chat; 0 for ephemeral messages.` · `Optional. Sender of the message; may be empty for messages sent to channels.` · `Chat the message belongs to` · `Date the message was sent in Unix time.` — https://core.telegram.org/bots/api#message
- **T39. Message: text і entities.** Ліміт довжини вхідного `text` в описі Message — НЕ ЗНАЙДЕНО (4096 — лише для надсилання, T67).
  `Optional. For text messages, the actual UTF-8 text of the message` · `Optional. For text messages, special entities like usernames, URLs, bot commands, etc. that appear in the text` — https://core.telegram.org/bots/api#message
- **T40. Message: voice, document, reply_to_message.**
  `Optional. Message is a voice message, information about the file` · `Optional. Message is a general file, information about the file` · `Note that the Message object in this field will not contain further reply_to_message fields even if it itself is a reply.` — https://core.telegram.org/bots/api#message
- **T41. Voice / Document: file_id і file_unique_id** (однакові описи в обох типах).
  `Identifier for this file, which can be used to download or reuse the file` · `Unique identifier for this file, which is supposed to be the same over time and for different bots. Can't be used to download or reuse the file.` — https://core.telegram.org/bots/api#voice
- **T42. Voice: duration, mime_type, file_size; Document: file_name.**
  `Duration of the audio in seconds as defined by the sender` · `Optional. MIME type of the file as defined by the sender` · `Optional. File size in bytes.` · `Optional. Original filename as defined by the sender` — https://core.telegram.org/bots/api#voice, https://core.telegram.org/bots/api#document
- **T43. CallbackQuery: id, from, message, chat_instance.** `message` має тип MaybeInaccessibleMessage.
  `Unique identifier for this query` · `Sender` · `Optional. Message sent by the bot with the callback button that originated the query` · `Global identifier, uniquely corresponding to the chat to which the message with the callback button was sent.` — https://core.telegram.org/bots/api#callbackquery
- **T44. CallbackQuery.data не гарантує, що така кнопка існує.**
  `Optional. Data associated with the callback button. Be aware that the message that originated the query can contain no callback buttons with this data.` · `Exactly one of the fields data or game_short_name will be present.` — https://core.telegram.org/bots/api#callbackquery
- **T45. message або inline_message_id (Bot API 10.5)** — залежить від `callback_query_mode` у setMySettings (T94).
  `If the button that originated the query belongs to a message sent by the bot, the field message will be present, unless the field inline_message_id is used instead as specified by the parameter callback_query_mode of the method setMySettings.` — https://core.telegram.org/bots/api#callbackquery
- **T46. MaybeInaccessibleMessage / InaccessibleMessage.** Повідомлення може бути видалене чи недоступне; ознака — `date` = 0.
  `This object describes a message that was deleted or is otherwise inaccessible to the bot.` · `Always 0. The field can be used to differentiate regular and inaccessible messages.` — https://core.telegram.org/bots/api#inaccessiblemessage, https://core.telegram.org/bots/api#maybeinaccessiblemessage
- **T47. Відповідати на КОЖЕН callback** — інакше в клієнті крутиться індикатор.
  `NOTE: After the user presses a callback button, Telegram clients will display a progress bar until you call answerCallbackQuery.` … `necessary to react by calling answerCallbackQuery even if no notification to the user is needed` — https://core.telegram.org/bots/api#callbackquery
- **T48. InlineKeyboardMarkup.**
  `Array of button rows, each represented by an Array of InlineKeyboardButton objects` — https://core.telegram.org/bots/api#inlinekeyboardmarkup
- **T49. InlineKeyboardButton: тип — рівно одне поле; callback_data — 1–64 БАЙТИ.**
  `Exactly one of the fields other than text, icon_custom_emoji_id, and style must be used to specify the type of the button.` · `Optional. Data to be sent in a callback query to the bot when the button is pressed, 1-64 bytes` — https://core.telegram.org/bots/api#inlinekeyboardbutton
- **T50. InlineKeyboardButton: text, url, style.**
  `Label text on the button` · `Optional. HTTP or tg:// URL to be opened when the button is pressed.` · `Must be one of “danger” (red), “success” (green) or “primary” (blue).` — https://core.telegram.org/bots/api#inlinekeyboardbutton
- **T51. ReplyKeyboardMarkup: keyboard, is_persistent, resize_keyboard** (обидва прапорці типово False).
  `Array of button rows, each represented by an Array of KeyboardButton objects` · `Requests clients to always show the keyboard when the regular keyboard is hidden. Defaults to False` · `Requests clients to resize the keyboard vertically for optimal fit` — https://core.telegram.org/bots/api#replykeyboardmarkup
- **T52. ReplyKeyboardMarkup: one_time_keyboard, input_field_placeholder (1–64), selective.**
  `Requests clients to hide the keyboard as soon as it's been used.` · `The placeholder to be shown in the input field when the keyboard is active; 1-64 characters` · `Use this parameter if you want to show the keyboard to specific users only.` — https://core.telegram.org/bots/api#replykeyboardmarkup
- **T53. KeyboardButton: text надсилається як повідомлення** (для простої кнопки досить рядка).
  `If none of the fields other than text, icon_custom_emoji_id, and style are used, it will be sent as a message when the button is pressed.` · `For simple text buttons, String can be used instead of this object to specify the button text.` — https://core.telegram.org/bots/api#keyboardbutton
- **T54. ReplyKeyboardRemove.** Звичайна клавіатура лишається, доки бот не надішле іншу.
  `Telegram clients will remove the current custom keyboard and display the default letter-keyboard. By default, custom keyboards are displayed until a new keyboard is sent by a bot.` — https://core.telegram.org/bots/api#replykeyboardremove
- **T55. ForceReply** (покроковий ввід); input_field_placeholder — 1–64 символи.
  `Telegram clients will display a reply interface to the user (act as if the user has selected the bot's message and tapped 'Reply').` · `Optional. The placeholder to be shown in the input field when the reply is active; 1-64 characters` — https://core.telegram.org/bots/api#forcereply
- **T56. BotCommand.** API суворіше за сторінку Features (T104): лише малі літери.
  `Text of the command; 1-32 characters. Can contain only lowercase English letters, digits and underscores.` · `Description of the command; 1-256 characters` — https://core.telegram.org/bots/api#botcommand
- **T57. BotCommandScope — 7 областей:** default, all_private_chats, all_group_chats, all_chat_administrators, chat, chat_administrators, chat_member.
  `Currently, the following 7 scopes are supported:` · `Scope type, must be all_private_chats` · `Scope type, must be chat` — https://core.telegram.org/bots/api#botcommandscope, https://core.telegram.org/bots/api#botcommandscopeallprivatechats, https://core.telegram.org/bots/api#botcommandscopechat
- **T58. Вибір списку команд у приватному чаті:** chat + мова → chat → all_private_chats + мова → all_private_chats → default + мова → default.
  `The first list of commands which is set is returned:` · `Default commands are used if no commands with a narrower scope are specified for the user.` — https://core.telegram.org/bots/api#determining-list-of-commands, https://core.telegram.org/bots/api#botcommandscopedefault
- **T59. MenuButtonCommands.**
  `Represents a menu button, which opens the bot's list of commands.` · `By default, the menu button opens the list of bot commands.` — https://core.telegram.org/bots/api#menubuttoncommands, https://core.telegram.org/bots/api#menubutton
- **T60. LinkPreviewOptions.is_disabled.**
  `Optional. True, if the link preview is disabled` — https://core.telegram.org/bots/api#linkpreviewoptions
- **T61. InputFile.**
  `This object represents the contents of a file to be uploaded. Must be posted using multipart/form-data in the usual way that files are uploaded via the browser.` — https://core.telegram.org/bots/api#inputfile
- **T62. Три способи надіслати файл і ліміти:** file_id — без ліміту; URL — фото 5 МБ, інше 20 МБ; multipart — фото 10 МБ, інше 50 МБ.
  `There are no limits for files sent this way.` · `5 MB max size for photos and 20 MB max for other types of content.` · `10 MB max size for photos, 50 MB for other files.` — https://core.telegram.org/bots/api#sending-files
- **T63. Обмеження URL і file_id.**
  `In sendDocument, sending by URL will currently only work for .PDF and .ZIP files.` · `file_id is unique for each individual bot and can't be transferred from one bot to another.` — https://core.telegram.org/bots/api#sending-files
- **T64. InputMediaDocument** (для альбому): `attach://` для завантаження; автовизначення типу в альбомі вимкнене.
  `or pass “attach://<file_attach_name>” to upload a new one using multipart/form-data under <file_attach_name> name.` · `Always True, if the document is sent as part of an album.` — https://core.telegram.org/bots/api#inputmediadocument

### 5. Методи й ліміти

- **T65. getMe** — перевірка токена; з Bot API 10.5 повертає BotFullInfo (не User).
  `A simple method for testing your bot's authentication token. Requires no parameters. Returns information about the bot in the form of a BotFullInfo object.` — https://core.telegram.org/bots/api#getme
- **T66. BotFullInfo — зміна 10.5.**
  `Split out the class BotFullInfo from the class User and changed the return type of the method getMe to BotFullInfo.` — https://core.telegram.org/bots/api#november-22-2026
- **T67. sendMessage: text 1–4096 символів ПІСЛЯ розбору сутностей.**
  `Text of the message to be sent, 1-4096 characters after entities parsing` — https://core.telegram.org/bots/api#sendmessage
- **T68. sendMessage: chat_id** — у таблиці «Optional», але потрібен завжди, крім ефемерної відповіді на callback.
  `required unless the message is sent as an ephemeral reply to a callback query` — https://core.telegram.org/bots/api#sendmessage
- **T69. sendMessage: parse_mode, entities, link_preview_options.**
  `Mode for parsing entities in the message text. See formatting options for more details.` · `which can be specified instead of parse_mode` · `Link preview generation options for the message` — https://core.telegram.org/bots/api#sendmessage
- **T70. sendMessage: disable_notification, protect_content, reply_parameters.**
  `Sends the message silently. Users will receive a notification with no sound.` · `Protects the contents of the sent message from forwarding and saving` · `Description of the message to reply to` — https://core.telegram.org/bots/api#sendmessage
- **T71. sendMessage: reply_markup** — inline-клавіатура, звичайна клавіатура, її прибирання або ForceReply.
  `Additional interface options. A JSON-serialized object for an inline keyboard, custom reply keyboard, instructions to remove a reply keyboard or to force a reply from the user.` — https://core.telegram.org/bots/api#sendmessage
- **T72. Редагувати можна лише повідомлення без клавіатури або з inline-клавіатурою.**
  `Please note that it is currently only possible to edit messages without reply_markup or with inline keyboards.` — https://core.telegram.org/bots/api#updating-messages
- **T73. editMessageText: 1–4096; повертає Message** (для inline-повідомлень — True).
  `New text of the message, 1-4096 characters after entity parsing; required if rich_message isn't specified` · `On success, if the edited message is not an inline message, the edited Message is returned; otherwise, True is returned.` — https://core.telegram.org/bots/api#editmessagetext
- **T74. Строк редагування 48 год — лише для business-повідомлень.** Строк для власних повідомлень бота — НЕ ЗНАЙДЕНО.
  `Note that business messages that were not sent by the bot and do not contain an inline keyboard can only be edited within 48 hours from the time they were sent.` — https://core.telegram.org/bots/api#editmessagetext
- **T75. editMessageReplyMarkup** — змінює лише клавіатуру (chat_id + message_id або inline_message_id).
  `Use this method to edit only the reply markup of messages.` · `Required if inline_message_id is not specified. Identifier of the message to edit.` — https://core.telegram.org/bots/api#editmessagereplymarkup
- **T76. deleteMessage: лише молодші за 48 год.**
  `- A message can only be deleted if it was sent less than 48 hours ago.` · `- Bots can delete outgoing messages in private chats, groups, and supergroups.` · `- Bots can delete incoming messages in private chats.` — https://core.telegram.org/bots/api#deletemessage
- **T77. deleteMessages: 1–100 за раз.**
  `A JSON-serialized list of 1-100 identifiers of messages to delete.` — https://core.telegram.org/bots/api#deletemessages
- **T78. answerCallbackQuery: text 0–200, show_alert.** Строк, протягом якого треба відповісти, — НЕ ЗНАЙДЕНО.
  `Text of the notification. If not specified, nothing will be shown to the user, 0-200 characters.` · `If True, an alert will be shown by the client instead of a notification at the top of the chat screen. Defaults to False.` — https://core.telegram.org/bots/api#answercallbackquery
- **T79. answerCallbackQuery: cache_time.**
  `The maximum amount of time in seconds that the result of the callback query may be cached client-side. Defaults to 0.` — https://core.telegram.org/bots/api#answercallbackquery
- **T80. sendDocument: до 50 МБ.**
  `Bots can currently send files of any type of up to 50 MB in size; this limit may be changed in the future.` — https://core.telegram.org/bots/api#senddocument
- **T81. sendDocument: document** — file_id (рекомендовано), HTTP URL або multipart.
  `Pass a file_id as String to send a file that exists on the Telegram servers (recommended), pass an HTTP URL as a String for Telegram to get a file from the Internet, or upload a new one using multipart/form-data.` — https://core.telegram.org/bots/api#senddocument
- **T82. sendDocument: caption 0–1024, disable_content_type_detection.**
  `Document caption (may also be used when resending documents by file_id), 0-1024 characters after entities parsing` · `Disables automatic server-side content type detection for files uploaded using multipart/form-data` — https://core.telegram.org/bots/api#senddocument
- **T83. sendDocument: thumbnail** — JPEG < 200 кБ, ≤ 320×320, лише при multipart.
  `The thumbnail should be in JPEG format and less than 200 kB in size. A thumbnail's width and height should not exceed 320. Ignored if the file is not uploaded using multipart/form-data.` — https://core.telegram.org/bots/api#senddocument
- **T84. sendMediaGroup: 2–10 елементів; документи — лише з документами.**
  `Documents and audio files can only be grouped in an album with messages of the same type.` · `must include 2-10 items` — https://core.telegram.org/bots/api#sendmediagroup
- **T85. sendChatAction: статус тримається ≤ 5 с** і зникає, щойно бот надішле повідомлення.
  `The status is set for 5 seconds or less (when a message arrives from your bot, Telegram clients clear its typing status).` · `We only recommend using this method when a response from the bot will take a noticeable amount of time to arrive.` — https://core.telegram.org/bots/api#sendchataction
- **T86. sendChatAction: усі значення action.**
  `typing for text messages, upload_photo for photos, record_video or upload_video for videos, record_voice or upload_voice for voice notes, upload_document for general files, choose_sticker for stickers, find_location for location data, record_video_note or upload_video_note for video notes.` — https://core.telegram.org/bots/api#sendchataction
- **T87. setMyCommands: ≤ 100 команд; scope типово Default; language_code — ISO 639-1.**
  `At most 100 commands can be specified.` · `Defaults to BotCommandScopeDefault.` · `A two-letter ISO 639-1 language code. If empty, commands will be applied to all users from the given scope, for whose language there are no dedicated commands.` — https://core.telegram.org/bots/api#setmycommands
- **T88. deleteMyCommands / getMyCommands** (ті самі scope і language_code).
  `After deletion, higher level commands will be shown to affected users.` · `If commands aren't set, an empty list is returned.` — https://core.telegram.org/bots/api#deletemycommands, https://core.telegram.org/bots/api#getmycommands
- **T89. setMyDescription 0–512, setMyShortDescription 0–120, setMyName 0–64** (усі з language_code).
  `New bot description; 0-512 characters.` · `New short description for the bot; 0-120 characters.` · `New bot name; 0-64 characters.` — https://core.telegram.org/bots/api#setmydescription, https://core.telegram.org/bots/api#setmyshortdescription, https://core.telegram.org/bots/api#setmyname
- **T90. Де видно опис і короткий опис.**
  `which is shown in the chat with the bot if the chat is empty` · `which is shown on the bot's profile page and is sent together with the link when users share the bot` — https://core.telegram.org/bots/api#setmydescription, https://core.telegram.org/bots/api#setmyshortdescription
- **T91. setChatMenuButton** — для одного приватного чату або типова кнопка (без chat_id).
  `Use this method to change the bot's menu button in a private chat, or the default menu button.` · `If not specified, the bot's default menu button will be changed.` · `Defaults to MenuButtonDefault.` — https://core.telegram.org/bots/api#setchatmenubutton
- **T92. getFile: до 20 МБ; адреса завантаження.**
  `For the moment, bots can download files of up to 20MB in size.` · `The file can then be downloaded via the link https://api.telegram.org/file/bot<token>/<file_path>, where <file_path> is taken from the response.` — https://core.telegram.org/bots/api#getfile
- **T93. getFile: посилання діє ≥ 1 год; назва й MIME можуть не зберегтися.**
  `It is guaranteed that the link will be valid for at least 1 hour. When the link expires, a new one can be requested by calling getFile again.` · `Note: This function may not preserve the original file name and MIME type.` — https://core.telegram.org/bots/api#getfile
- **T94. setMySettings (новий у 10.5): групи, режим приватності, режим callback.** Невказані параметри не змінюються.
  `Pass True to allow adding the bot to groups or False to disallow it` · `Pass True to disable privacy mode for the bot or False to enable it` · `Settings that aren't specified remain unchanged.` — https://core.telegram.org/bots/api#setmysettings
- **T95. Paid Broadcasts (у довіднику):** типово до 30 повідомлень/с; поріг — 10 000 Stars (у FAQ інше число — T131).
  `By default, all bots are able to broadcast up to 30 messages per second to their users.` · `In order to use this feature, a bot must have at least 10,000 Stars on its balance.` — https://core.telegram.org/bots/api#paid-broadcasts

### 6. Форматування (HTML)

- **T96. Режим HTML і теги.** Підтримуються: b/strong, i/em, u/ins, s/strike/del, `span class="tg-spoiler"`/tg-spoiler, `a href`, tg-emoji, tg-time, code, pre, `pre` + `code class="language-…"`, blockquote, `blockquote expandable`.
  `To use this mode, pass HTML in the parse_mode field. The following tags are currently supported:` — https://core.telegram.org/bots/api#html-style
- **T97. Лише перелічені теги.** Що станеться з непідтримуваним тегом (помилка чи ігнорування) — НЕ ЗНАЙДЕНО.
  `Only the tags mentioned above are currently supported.` — https://core.telegram.org/bots/api#html-style
- **T98. Екранування `<`, `>`, `&`.**
  `All <, > and & symbols that are not a part of a tag or an HTML entity must be replaced with the corresponding HTML entities (< with &lt;, > with &gt; and & with &amp;).` — https://core.telegram.org/bots/api#html-style
- **T99. HTML-сутності: усі числові; іменовані — лише чотири.**
  `All numerical HTML entities are supported.` · `The API currently supports only the following named HTML entities: &lt;, &gt;, &amp; and &quot;.` — https://core.telegram.org/bots/api#html-style
- **T100. Вкладення сутностей (1).**
  `If two entities have common characters, then one of them is fully contained inside another.` · `bold, italic, underline, strikethrough, and spoiler entities can contain and can be part of any other entities, except pre and code.` — https://core.telegram.org/bots/api#formatting-options
- **T101. Вкладення сутностей (2).**
  `blockquote and expandable_blockquote entities can't be nested.` · `All other entities can't contain each other.` — https://core.telegram.org/bots/api#formatting-options
- **T102. Посилання й застарілий Markdown.** Перед відкриттям inline-посилання клієнт питає підтвердження; режим `Markdown` — застарілий.
  `Note that Telegram clients will display an alert to the user before opening an inline link ('Open this link?' together with the full URL).` · `This is a legacy mode, retained for backward compatibility.` — https://core.telegram.org/bots/api#formatting-options, https://core.telegram.org/bots/api#markdown-style

### 7. Сторінка Features і BotFather

- **T103. Глобальні команди /start, /help, /settings** — Telegram просить їх підтримувати (/settings — якщо доречно).
  `/start - begins the interaction with the user, like sending an introductory message.` · `/help - returns a help message, like a short text about what your bot can do and a list of commands.` · `/settings - (if applicable) shows the bot's settings for this user and suggests commands to edit them.` — https://core.telegram.org/bots/features#global-commands
- **T104. Формат команди** (див. суворіше правило API — T56).
  `Commands must always start with the / symbol and contain up to 32 characters. They can use Latin letters, numbers and underscores, though simple lowercase text is recommended for a cleaner look.` — https://core.telegram.org/bots/features#commands
- **T105. Область команд ≠ дозвіл:** у оновленні немає області, можуть прийти будь-які команди.
  `they may contain commands that don’t exist at all in your bot. Your backend should always verify that received commands are valid and that the user was authorized to use them regardless of scope.` — https://core.telegram.org/bots/features#command-scopes
- **T106. Кнопка Start при першому відкритті чату.**
  `Users will see a Start button the first time they open a chat with your bot.` — https://core.telegram.org/bots/features#global-commands
- **T107. Звичайна клавіатура надсилає текст кнопки в чат.**
  `Whenever your bot sends a message, it can display a special keyboard with predefined reply options (see ReplyKeyboardMarkup).` · `Simple text buttons will immediately send the respective text` — https://core.telegram.org/bots/features#keyboards
- **T108. Inline-клавіатура нічого не пише в чат;** при навігації краще редагувати повідомлення, ніж надсилати нове.
  `Unlike with custom reply keyboards, pressing buttons on inline keyboards doesn't send messages to the chat.` · `consider editing your keyboard when the user toggles a setting button or navigates to a new page` — https://core.telegram.org/bots/features#inline-keyboards
- **T109. Кнопка меню біля поля вводу.**
  `In all bot chats, a menu button appears near the message field. By default, tapping this button opens a menu that can hold some or all of a bot's commands` — https://core.telegram.org/bots/features#menu-button
- **T110. Deep link: посилання на бота.**
  `Each bot has a link that opens a conversation with it in Telegram – https://t.me/<bot_username>.` — https://core.telegram.org/bots/features#deep-linking
- **T111. Параметр start: A-Z, a-z, 0-9, `_`, `-`; до 64 символів; бінарне — base64url.**
  `A-Z, a-z, 0-9, _ and - are allowed. We recommend using base64url to encode parameters with binary and other types of content. The parameter can be up to 64 characters long.` — https://core.telegram.org/bots/features#deep-linking
- **T112. Бот отримує `/start <параметр>`.**
  `https://t.me/your_bot?start=airplane` · `When someone opens a chat with your bot via this link, you will receive:` · `/start airplane` — https://core.telegram.org/bots/features#deep-linking
- **T113. Призначення deep link — зокрема прив'язка акаунта з іншої платформи.**
  `It could be a command that launches the bot – or an authentication token to connect the user's Telegram account to their account on another platform.` — https://core.telegram.org/bots/features#deep-linking
- **T114. Режим приватності** (стосується груп); приватні чати бот отримує завжди.
  `Privacy mode is enabled by default for all bots, except bots that were added to a group as admins (bot admins always receive all messages).` · `All messages from private chats.` — https://core.telegram.org/bots/features#privacy-mode
- **T115. /newbot: ім'я, username, токен.**
  `Use the /newbot command to create a new bot. @BotFather will ask you for a name and username, then generate an authentication token for your new bot.` — https://core.telegram.org/bots/features#creating-a-new-bot
- **T116. Username: 5–32 символи, закінчується на «bot».**
  `Usernames are 5-32 characters long and not case sensitive – but may only include Latin characters, numbers, and underscores. Your bot's username must end in 'bot’, like 'tetris_bot' or 'TetrisBot'.` — https://core.telegram.org/bots/features#creating-a-new-bot
- **T117. Username не змінити пізніше.**
  `Unlike the bot’s name, the username cannot be changed later – so choose it carefully.` — https://core.telegram.org/bots/features#creating-a-new-bot
- **T118. Токен — секрет.**
  `Keep your token secure and store it safely, it can be used by anyone to control your bot.` — https://core.telegram.org/bots/features#creating-a-new-bot
- **T119. Новий токен — /token.** Окремої команди `/revoke` у файлах — НЕ ЗНАЙДЕНО (відкликання — T139).
  `If your existing token is compromised or you lost it for some reason, use the /token command to generate a new one.` — https://core.telegram.org/bots/features#generating-an-authentication-token
- **T120. /setname, /setdescription (≤ 512), /setuserpic.**
  `/setname – change your bot's name.` · `/setdescription – change the bot's description (short text up to 512 characters).` · `/setuserpic – change the bot's profile picture.` — https://core.telegram.org/bots/features#edit-bots
- **T121. /setabouttext (≤ 120), /setcommands, /mybots.**
  `/setabouttext – change the bot's about info, a shorter text up to 120 characters.` · `/setcommands – change the list of commands supported by your bot.` · `an interactive inline interface accessed via the /mybots command` — https://core.telegram.org/bots/features#edit-bots
- **T122. /setjoingroups і /setprivacy** — бота можна заборонити додавати в групи; приватні повідомлення обробляти обов'язково.
  `/setjoingroups – toggle whether your bot can be added to groups or not. All bots must be able to process direct messages, but if your bot was not designed to work in groups, you can disable this.` · `/setprivacy – set which messages your bot will receive when added to a group.` — https://core.telegram.org/bots/features#edit-settings
- **T123. Тестування — окремим ботом;** file_id прив'язаний до бота.
  `You can quickly test your bot without interfering with its users by simply running another instance of your code on a different bot account.` · `the file_id field is tied to a single bot id` — https://core.telegram.org/bots/features#testing-your-bot
- **T124. Тестове середовище Telegram** — окремі акаунти; ліміти не м'якші.
  `Flood limits are not raised in the test environment, and may at times be stricter.` · `The test environment is completely separate from the main environment` · `https://api.telegram.org/bot<token>/test/METHOD_NAME` — https://core.telegram.org/bots/features#dedicated-test-environment, https://core.telegram.org/bots/features#creating-a-bot-in-the-test-environment
- **T125. BotFather сповіщає, якщо бот не відповідає на callback.**
  `Too few answers to callback queries.` · `Respond to callback_query updates by calling answerCallbackQuery.` — https://core.telegram.org/bots/features#monitored-issues
- **T126. Обмеження доступу до бота «лише вибраним користувачам»** є лише для керованих ботів (managed bots); для звичайного бота з BotFather — НЕ ЗНАЙДЕНО.
  `Use this method to change the access settings of a managed bot.` · `True, if only selected users can access the bot. The bot's owner can always access it.` — https://core.telegram.org/bots/api#setmanagedbotaccesssettings, https://core.telegram.org/bots/api#botaccesssettings
- **T127. Запрошення власником (10.5):** до 10 людей за раз через `t.me/botinvite/…`; бот може їм писати.
  `Added the ability for bot owners to invite up to 10 users at once to private chats with the bot by pressing the link https://t.me/botinvite/<bot_username>. The bot can send messages to the invited users.` — https://core.telegram.org/bots/api#november-22-2026

### 8. FAQ

- **T128. Один чат — не частіше 1 повідомлення/с;** далі — помилки 429.
  `In a single chat, avoid sending more than one message per second. We may allow short bursts that go over this limit, but eventually you'll begin receiving 429 errors.` — https://core.telegram.org/bots/faq#my-bot-is-hitting-limits-how-do-i-avoid-this
- **T129. Група — ≤ 20 повідомлень/хв; масові розсилки — ≈ 30/с.**
  `In a group, bots are not be able to send more than 20 messages per minute.` · `For bulk notifications, bots are not able to broadcast more than about 30 messages per second, unless they enable paid broadcasts to increase the limit.` — https://core.telegram.org/bots/faq#my-bot-is-hitting-limits-how-do-i-avoid-this
- **T130. Понад ~30 користувачів/с — 429;** розсилки розтягувати в часі.
  `consider spreading them over longer intervals (e.g. 8-12 hours) to avoid hitting the limit. The API will not allow bulk notifications to more than ~30 users per second` — https://core.telegram.org/bots/faq#how-can-i-message-all-of-my-bots-subscribers-at-once
- **T131. Платні розсилки (FAQ):** до 1000/с; пороги інші, ніж у довіднику (T95).
  `Enabling paid broadcasts in @BotFather allows a bot to broadcast up to 1000 messages per second.` · `a bot must have at least 100,000 Stars on its balance and at least 100,000 monthly active users.` — https://core.telegram.org/bots/faq#how-can-i-message-all-of-my-bots-subscribers-at-once
- **T132. getUpdates і webhook разом — не можна.**
  `Please note that it's not possible to get updates via long polling while an outgoing Webhook is set.` — https://core.telegram.org/bots/faq#how-do-i-get-updates
- **T133. «Проблеми з webhook».**
  `You need a valid SSL certificate for webhooks to work.` · `Ports currently supported for Webhooks: 443, 80, 88, 8443.` · `Wildcard certificates may not be supported.` · `Redirects are not supported.` · `CN must exactly match your domain.` — https://core.telegram.org/bots/faq#im-having-problems-with-webhooks
- **T134. Як переконатися, що запит від Telegram (FAQ):** секретний шлях з токеном. У довіднику є новіший спосіб — secret_token (T24–T25).
  `we recommend using a secret path in the URL you give us, e.g. www.example.com/your_token. Since nobody else knows your bot's token, you can be pretty sure it's us.` — https://core.telegram.org/bots/faq#how-can-i-make-sure-that-webhook-requests-are-coming-from-telegram
- **T135. Запит у відповідь на webhook:** звичайний POST до API або метод як JSON у тілі відповіді (тоді результат невідомий).
  `Whenever you receive a webhook update, you have two options:` · `Reply directly and give method as JSON payload in the reply` · `it's not possible to know that such a request was successful or get its result.` — https://core.telegram.org/bots/faq#how-can-i-make-requests-in-response-to-updates
- **T136. Файли: завантаження ≤ 20 МБ, надсилання ≤ 50 МБ, file_id постійні.**
  `Please note that this will only work with files of up to 20 MB in size.` · `Bots can currently send files of any type of up to 50 MB in size` · `Yes, file_ids can be treated as persistent.` — https://core.telegram.org/bots/faq#how-do-i-download-files, https://core.telegram.org/bots/faq#how-do-i-upload-a-large-file, https://core.telegram.org/bots/faq#can-i-count-on-file-ids-to-be-persistent
- **T137. Що бот отримує завжди; повідомлень інших ботів не бачить.**
  `All messages from private chats with users.` · `bots will not be able to see messages from other bots regardless of mode.` — https://core.telegram.org/bots/faq#what-messages-will-my-bot-get, https://core.telegram.org/bots/faq#why-doesnt-my-bot-see-messages-from-other-bots

### 9. Підручник (Tutorial)

- **T138. Отримання токена:** написати @BotFather, команда /newbot, далі за підказками (ім'я, username — T115–T116).
  `Obtaining a token is as simple as contacting @BotFather, issuing the /newbot command and following the steps until you're given a new token.` — https://core.telegram.org/bots/tutorial#obtain-your-bot-token
- **T139. Токен — як пароль; його можна відкликати через @BotFather.**
  `Make sure to save your token in a secure place, treat it like a password and don't share it with anyone.` · `Each bot has a unique token which can also be revoked at any time via @BotFather.` — https://core.telegram.org/bots/tutorial#obtain-your-bot-token
- **T140. Бот не пише першим:** користувач має спершу звернутися до бота; потрібен збережений ID. Дослівного «bots can't initiate conversations» — НЕ ЗНАЙДЕНО.
  `The user must have contacted your bot first.` · `You must have previously saved the User ID (user.getId())` — https://core.telegram.org/bots/tutorial#sending-messages
- **T141. Кожен callback закривати після обробки.**
  `You must always close new queries after processing them – if you don't, a loading symbol will keep showing on the user's side on top of each button.` — https://core.telegram.org/bots/tutorial#navigation

### 10. Посібник з webhook

- **T142. Лише IPv4.**
  `Supports IPv4, IPv6 is currently not supported for webhooks.` — https://core.telegram.org/bots/webhooks#the-short-version
- **T143. Підмережі Telegram і порти;** діапазон може змінитися.
  `Accepts incoming POSTs from subnets 149.154.160.0/20 and 91.108.4.0/22 on port 443, 80, 88, or 8443.` · `Our IP-range might change in the future.` — https://core.telegram.org/bots/webhooks#the-short-version
- **T144. TLS 1.2 і новіші; старіші — ні.**
  `We support any SSL/TLS version TLS1.2 and up for your webhook. This means that SSLV2/3/TLS1.0/TSL1.1 are NOT supported` — https://core.telegram.org/bots/webhooks#not-all-ssl-tls-is-equal
- **T145. Сертифікат: CN/SAN = домен, повний ланцюжок; SNI підтримується.**
  `Uses a CN or SAN that matches the domain you’ve supplied on setup.` · `Supplies all intermediate certificates to complete a verification chain.` · `Server Name Indication (SNI)-routing is supported.` — https://core.telegram.org/bots/webhooks#the-short-version, https://core.telegram.org/bots/webhooks#ssl-needs-a-certificate
- **T146. Лише TLS, без plain HTTP.**
  `A webhook requires SSL/TLS encryption, no matter which port is used. It's not possible to use a plain-text HTTP webhook.` — https://core.telegram.org/bots/webhooks#always-ssl-tls
- **T147. Перевірений сертифікат — достатньо url; самопідписаний — PEM через multipart.**
  `For a verified certificate with a trusted root CA, it’s enough to use the setWebhook method with just the URL parameter.` · `the certificate file has to be uploaded as multipart/form data in PEM encoded (ASCII BASE64) format.` — https://core.telegram.org/bots/webhooks#how-do-i-set-a-webhook-for-either-type, https://core.telegram.org/bots/webhooks#a-self-signed-certificate
- **T148. Порт за замовчуванням 443;** інший (80, 88, 8443) — явно в URL.
  `By default that means we’re knocking at your door on port 443. If you want to use another port (80,88 or 8443), you’ll have to specify the port in the URL parameter.` — https://core.telegram.org/bots/webhooks#how-do-i-set-a-webhook-for-either-type

## Render

### 11. Змінні середовища

- **R1. За адресою /docs/environment-variables — лише типові змінні;** інструкція «як задати» — на іншій сторінці (не завантажено).
  `How to set environment variables` · `See Environment Variables and Secrets.` — https://render.com/docs/environment-variables#how-to-set-environment-variables
- **R2. Типові змінні доступні під час збірки і роботи** (якщо не сказано інакше).
  `Render automatically sets the values of certain environment variables for your service.` · `Unless otherwise noted, these environment variables are available at both build time and runtime.` — https://render.com/docs/environment-variables
- **R3. Значення змінних — завжди рядки.**
  `Environment variable values are always strings.` — https://render.com/docs/environment-variables
- **R4. Власні змінні діють під час збірки і роботи** (глосарій, термін «environment variable»).
  `Config values you can apply to a service to customize its behavior at build and runtime, such as NODE_VERSION or OPENAI_API_KEY.` — https://render.com/docs/web-services
- **R5. Де задати власні змінні:** розділ Advanced у формі створення сервісу; змінна в Render Dashboard. Точні назви вкладки й кнопок, варіанти збереження, Secret Files, Environment Groups — НЕ ЗНАЙДЕНО.
  `Under the Advanced section, you can set environment variables and secrets, add a persistent disk, set a health check path, and more.` · `by setting the environment variable for your service in the Render Dashboard.` — https://render.com/docs/web-services#deploy-your-own-code, https://render.com/docs/web-services#port-binding
- **R6. RENDER_EXTERNAL_URL / RENDER_EXTERNAL_HOSTNAME** — повна адреса сервісу на onrender.com (зручно для URL webhook).
  `For a web service or static site, this is the service's full onrender.com URL (such as https://myapp.onrender.com).` · `this is the service's onrender.com hostname (such as myapp.onrender.com).` — https://render.com/docs/environment-variables#all-runtimes
- **R7. RENDER = true; NODE_ENV = production лише під час роботи.**
  `This value is always true. Your code can check this value to detect whether it's running on Render.` · `production (runtime only)` — https://render.com/docs/environment-variables#all-runtimes, https://render.com/docs/environment-variables#nodejs
- **R8. PORT — необов'язкова змінна; типово 10000.**
  `For web services, specify the port that your HTTP server binds to.` · `The default port is 10000.` — https://render.com/docs/environment-variables#all-runtimes-1

### 12. Безкоштовний план (Free)

- **R9. Free — не для робочих застосунків.**
  `Free instances have important limitations, described below. Do not use them for production applications.` — https://render.com/docs/free
- **R10. Free бувають лише Static Site, Web Service, Postgres, Key Value** (тобто background worker, cron job тощо — не Free).
  `Select Static Site, Web Service, Postgres, or Key Value.` · `Other service types don't support Free instances.` — https://render.com/docs/free#create-a-free-instance
- **R11. Ресурси (глосарій, «compute plan»):** Free — 0,1 CPU / 512 МБ; платні приклади — 0,5 CPU / 512 МБ, 1 CPU / 2 ГБ. Ціни — НЕ ЗНАЙДЕНО.
  `free: 0.1 CPU / 512 MB RAM` · `0.5c-512mb: 0.5 CPU / 512 MB RAM` · `1c-2g: 1 CPU / 2 GB RAM` · `Compute plans were previously known as instance types.` — https://render.com/docs/free#create-a-free-instance
- **R12. Засинання через 15 хв без вхідного трафіку.**
  `Render spins down a Free web service that goes 15 minutes without receiving any inbound traffic.` — https://render.com/docs/free#spinning-down-on-idle
- **R13. Пробудження — від вхідного HTTP-запиту, ≈ 1 хв.** Що отримує не-браузерний клієнт (напр. POST від Telegram) під час пробудження — НЕ ЗНАЙДЕНО; сказано лише про браузери.
  `A Free web service spins back up whenever it next receives an HTTP request or new WebSocket connection. This process takes about one minute.` · `Render displays a loading page to connecting browsers while a service is spinning up.` — https://render.com/docs/free#spinning-down-on-idle
- **R14. Локальні файли зникають при засинанні, перезапуску, деплої.**
  `Whenever a service spins down, any changes to its local filesystem are lost` · `are lost every time the service redeploys, restarts, or spins down.` — https://render.com/docs/free#spinning-down-on-idle, https://render.com/docs/free#local-files-lost-on-redeploy
- **R15. Перезапуск будь-коли.** Окремого речення про втрату стану в пам'яті web-сервісу — НЕ ЗНАЙДЕНО.
  `Render might restart a Free web service at any time.` — https://render.com/docs/free#other-limitations
- **R16. 750 безкоштовних годин на місяць;** сплячий сервіс їх не витрачає.
  `Render grants 750 Free instance hours to each workspace per calendar month` · `spun-down services don't consume Free instance hours` — https://render.com/docs/free#free-instance-hours
- **R17. Години вичерпано — усі Free web-сервіси зупинено до кінця місяця.**
  `If you consume all of your Free instance hours during a given month, Render suspends all of your Free web services until the start of the next month.` — https://render.com/docs/free#free-instance-hours
- **R18. Вичерпано трафік без способу оплати — Free-сервіси зупинено.**
  `If you haven't added a payment method, Render instead suspends all of your Free services for the remainder of the month.` — https://render.com/docs/free#bandwidth-and-build-pipeline
- **R19. Забагато вихідного трафіку — можливе призупинення** (приклад — виклики зовнішніх API).
  `Render may suspend a Free web service that initiates an uncommonly high volume of traffic over the public internet.` · `Invoking external APIs` — https://render.com/docs/free#service-initiated-traffic-threshold
- **R20. Чого немає у Free web service.**
  `Scaling beyond a single instance` · `Persistent disks` · `Running one-off jobs` · `Shell access via SSH or the Render Dashboard` — https://render.com/docs/free#other-limitations
- **R21. Вихідні порти SMTP заблоковані.**
  `Free web services can't send outbound network traffic on ports 25, 465, or 587, commonly used for SMTP.` — https://render.com/docs/free#other-limitations
- **R22. Що є у Free web service.**
  `Custom domains` · `Managed TLS certificates` · `Rollbacks (only to the two most recent previous deploys)` — https://render.com/docs/free#free-web-services
- **R23. Free Postgres: 30 днів, 1 ГБ, без резервних копій.**
  `Free Render Postgres databases expire 30 days after creation.` · `fixed storage capacity of 1 GB` · `Free Render Postgres databases don't support any form of backups.` — https://render.com/docs/free#30-day-limit, https://render.com/docs/free#1-gb-limit, https://render.com/docs/free#other-limitations-1
- **R24. Тариф workspace не знімає обмежень Free** — змінюють план самого сервісу.
  `Upgrading your workspace plan does not remove limitations on Free instances.` — https://render.com/docs/free#upgrading-to-a-paid-instance

### 13. Web Services

- **R25. Публічна адреса — унікальний піддомен onrender.com, що містить назву сервісу.** Точне правило (`<name>.onrender.com` без змін?) — НЕ ЗНАЙДЕНО; реальну адресу дає RENDER_EXTERNAL_URL (R6).
  `Every Render web service gets a unique onrender.com subdomain, and you can add your own custom domains.` · `Your service's onrender.com subdomain also incorporates this name.` — https://render.com/docs/web-services, https://render.com/docs/web-services#deploy-your-own-code
- **R26. Порт: 0.0.0.0 і змінна PORT (типово 10000).**
  `Every Render web service must bind to a port on host 0.0.0.0 to serve HTTP requests.` · `The default value of PORT is 10000 for all Render web services.` — https://render.com/docs/web-services#port-binding
- **R27. Зарезервовані порти 18012, 18013, 19099;** не знайдено порт — деплой падає.
  `The following ports are reserved by Render and cannot be used:` · `18012` · `18013` · `19099` · `If Render fails to detect a bound port, your web service's deploy fails and displays an error in your logs.` — https://render.com/docs/web-services#port-binding
- **R28. TLS завершується на балансувальнику; HTTP → редирект на HTTPS.** Версії TLS, центр сертифікації, IPv4/IPv6 — НЕ ЗНАЙДЕНО.
  `Render's load balancer terminates SSL for inbound HTTPS requests, then forwards those requests to your web service over HTTP.` · `If an inbound request uses HTTP, Render first redirects it to HTTPS` — https://render.com/docs/web-services#connecting-from-the-public-internet
- **R29. Можливості web service** (деталі health checks і zero-downtime на цій сторінці — НЕ ЗНАЙДЕНО).
  `Zero-downtime deploys` · `Free, fully managed TLS certificates` · `Manual or automatic scaling` · `Persistent disks` — https://render.com/docs/web-services#additional-features
- **R30. Persistent disk вимикає zero-downtime deploys** (глосарій, «persistent disk»).
  `A high-performance SSD that you can attach to a service to preserve filesystem changes across deploys and restarts.` · `Disables zero-downtime deploys for the service.` — https://render.com/docs/web-services
- **R31. Автодеплой із прив'язаної гілки Git.**
  `Render builds and deploys your code with every push to your linked Git branch.` — https://render.com/docs/web-services
- **R32. Регіони** (глосарій, «region»).
  `Each Render service runs in one of the following regions: Oregon, Ohio, Virginia, Frankfurt, or Singapore.` — https://render.com/docs/web-services
- **R33. Створення web service у Dashboard.**
  `In the Render Dashboard, click New > Web Service:` · `Click Deploy web service.` — https://render.com/docs/web-services#deploy-your-own-code

## НЕ ЗНАЙДЕНО в завантажених файлах

- Telegram: кількість і інтервал повторів webhook, таймаут очікування відповіді (є лише «reasonable number of attempts», T17).
- Telegram: що відбувається з непідтримуваним HTML-тегом чи помилкою розмітки (T97).
- Telegram: ліміт довжини вхідного `Message.text` (T39); строк редагування власних повідомлень бота (T74);
  строк, за який треба відповісти на callback query (T78).
- Telegram: команда `/revoke` у BotFather (є `/token` і «revoked at any time via @BotFather», T119, T139);
  дослівне «bots can't initiate conversations» (є «The user must have contacted your bot first», T140).
- Telegram FAQ: окреме питання «що з оновленнями, коли сервер недоступний» (є правило 24 год, T8, і повтори, T17).
- Telegram: обмеження звичайного бота лише вибраними користувачами (є тільки для керованих ботів, T126).
- Render: точні назви вкладки Environment, кнопки «Add Environment Variable», варіантів «Save, rebuild, and deploy» /
  «Save and deploy» / «Save only», а також Secret Files і Environment Groups — сторінку
  `https://render.com/docs/configure-environment-variables` не завантажено (R1, R5).
- Render: явне речення про стан у пам'яті web-сервісу; відповідь не-браузерному клієнту під час пробудження (R13, R15).
- Render: деталі health checks і zero-downtime deploys, версії TLS, центр сертифікації, IPv4/IPv6, ціни планів,
  точний формат піддомену (R11, R25, R28, R29).

## Наслідки для проєкту

Це висновки з фактів вище, а не цитати; рішення — за власником і проєктним документом етапу 8.

- **Webhook на Render, а не getUpdates** (T8, T16, T24–T26, T132, T142–T148, R26, R28). URL — одразу `https://…onrender.com/<шлях>`
  (порт 443, без редиректу: T133 «Redirects are not supported»); `secret_token` — окремий випадковий секрет (A-Z, a-z,
  0-9, `_`, `-`, ≤ 256), не токен бота; заголовок перевіряти до розбору тіла. Сумісність TLS/сертифіката/IPv4 Render
  із вимогами Telegram у файлах не підтверджена — після `setWebhook` перевірити `getWebhookInfo` (T30–T32).
  Render завершує TLS і передає HTTP (R28), тож як і зараз потрібен `TRUST_PROXY=1`.
- **Ідемпотентність і швидка відповідь** (T9, T10, T17, T33). Дедуплікація за `update_id` (як `webhook_events`), але без
  припущення, що id лише зростає; швидко відповідати 2xx, а роботу — у черзі `jobs`. Відповідь методом у тілі webhook —
  не для важливих дій (результат невідомий).
- **callback_data ≤ 64 байти → стан на сервері** (T49, T44, T46, T105). У кнопці — лише короткий ідентифікатор дії з
  терміном дії; дані, ПД і дозволи — у базі; при натисканні — повторна перевірка дозволу (`requirePermission`), бо data
  може не відповідати кнопці, а повідомлення — бути недоступним.
- **Відповідати на кожен callback** (T47, T78, T125, T141): `answerCallbackQuery` завжди, навіть без тексту
  (текст ≤ 200, помилки — `show_alert`), інакше вічний індикатор і сповіщення від BotFather.
- **4096 символів → розбиття і сторінки** (T67, T73, T82, T108). Довгі списки/звіти ділити на частини або сторінки
  з кнопками «Далі/Назад», редагуючи повідомлення; підписи до файлів ≤ 1024; ліміт рахується після розбору сутностей.
- **HTML і екранування** (T96–T102). Один режим — `parse_mode=HTML`; кожне динамічне значення (номер, ім'я, адреса,
  коментар) екранувати `&`, `<`, `>`; лише перелічені теги; поведінка при помилці розмітки не задокументована → тести.
- **Черга вихідних повідомлень з обмеженням швидкості** (T6, T5, T128–T131). ≤ 1 повідомлення/с на чат, ≤ 20/хв у групі,
  ≈ 30/с загалом; на 429 — чекати `retry_after` з `parameters`, а не орієнтуватися на `error_code`; платні розсилки не потрібні.
- **Free-план Render не підходить для робочого бота** (R9, R12–R17, R23, T8). Після 15 хв без вхідних запитів сервіс
  спить: планові звіти, таймери й черга `jobs` не виконуються, доки не прийде запит; пробудження ≈ 1 хв; файли й стан
  у пам'яті не зберігати; Free Postgres живе 30 днів і без резервних копій. Оновлення Telegram зберігаються до 24 год, але
  поведінка webhook під час пробудження не задокументована. Платний план — окремий дозвіл власника.
- **Файли** (T62, T63, T80, T92, T93, T136, T123). PDF накладних/інвойсів — multipart, ≤ 50 МБ (за URL sendDocument
  приймає лише .PDF/.ZIP і ≤ 20 МБ, і Telegram мав би сам завантажити файл); голосові/файли від працівників — через
  `getFile` ≤ 20 МБ, посилання тимчасове (≥ 1 год), не зберігати його; `file_id` у тестового й робочого ботів різні.
- **Прив'язка акаунта через deep link** (T110–T113). Одноразовий код у `?start=`: ≤ 64 символи з A-Z, a-z, 0-9, `_`, `-`
  (base64url); бот отримує `/start <код>`; код короткоживучий, одноразовий, без ПД і секретів магазину.
- **Бот не пише першим** (T140, T106, T14, T35, T37, T127). Працівник сам натискає Start (посилання з кодом); `from.id` і
  `chat.id` зберігати як 64-бітні (bigint); `my_chat_member` «blocked» → припинити надсилання. Запрошення через
  `t.me/botinvite/…` (10.5) — лише власник, до 10 людей за раз; перевірити окремо.
- **Налаштування й секрети бота** (T56–T58, T87, T94, T105, T114, T118–T123, T139, R4). Заборонити групи (`/setjoingroups`
  або `setMySettings`), обробляти лише `chat.type = "private"`; команди — малими літерами, ≤ 32 символи, ≤ 100, з областю
  `all_private_chats` і `language_code` uk/en, але дозвіл — завжди на сервері; токен — лише змінна середовища Render (не
  в коді, журналах, GitHub, URL webhook); при витоку — `/token`; для тестів — окремий бот.

## Доповнення ведучого (2026-12-02): сторінка Render «Environment Variables and Secrets»
Сторінку `https://render.com/docs/configure-environment-variables` завантажено окремо (у пакеті вище її не було — R-факти
вище стосуються сторінки «Default Environment Variables»).
- **R34. Де додати змінну:** сервіс → Environment у лівій панелі.
  `In the Render Dashboard, select the service you want to add an environment variable to.` · `Click Environment in the left pane.` — https://render.com/docs/configure-environment-variables#in-the-render-dashboard
- **R35. Кнопки:** Edit (якщо показано) → Add variable; Key і Value.
  `Under Environment Variables, click Edit if it's shown, then click Add variable.` · `Provide a Key and Value for each new environment variable.` — https://render.com/docs/configure-environment-variables#in-the-render-dashboard
- **R36. Варіанти збереження:** «Save, rebuild, and deploy» — нова збірка й розгортання; «Save and deploy» — розгортання
  наявної збірки з новими змінними; «Save only» — без розгортання (сервіс не бачить змінну до наступного розгортання).
  `Render deploys your service's existing build with the new environment variables.` · `Render saves the new environment variables without triggering a deploy. Your service will not use the new variables until its next deploy.` — https://render.com/docs/configure-environment-variables#in-the-render-dashboard
- **Наслідок:** для `TELEGRAM_BOT_TOKEN` достатньо «Save and deploy» (збірка не змінюється); «Save only» — бот не
  запрацює до наступного розгортання.
