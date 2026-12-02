/**
 * Етап 8 (S8-2B): країни для текстових команд («замовлення до Німеччини», «в Польщу», «orders to Germany»;
 * docs/stage8-design.md §9) — ЧИСТИЙ модуль: перелік ISO 3166-1 alpha-2 (+ XK Косово, як у Shopify) з назвами uk / en
 * і українськими відмінками, без мережі й без Intl (результат не залежить від версії ICU).
 *
 * Українські форми будуються з називного відмінка за типом закінчення (називний, родовий «до / з», давальний, знахідний
 * «в / у … -у», орудний, місцевий «у … -і»):
 *   -ія / -я (Франція, Корея)          → -я, -ї, -ю, -єю
 *   -а після ж ч ш щ (Польща, Камбоджа) → -а, -і, -у, -ею
 *   -ка / -га / -ха (Ямайка, Америка)  → -а, -и, -у, -ою, -ці / -зі / -сі
 *   -а (Німеччина, Канада, Литва)      → -а, -и, -і, -у, -ою
 *   -й (Китай, Уругвай)                → -й, -ю, -ї, -єм
 *   -ь (Тайвань, Ізраїль)              → -ь, -ю, -і, -ем, -ям
 *   -и, множина (Нідерланди, Філіппіни) → -и, -ів / без закінчення, -ам, -ах, -ами
 *   приголосний (Кіпр, Ірак, Люксембург) → -, -у, -а, -і, -ом, -ові, -ем, -ці / -зі / -сі
 *   -о, -е, -у, -і (Монако, Перу, Чилі) → не відмінюється
 * Прикметники в назвах із кількох слів (Велика, Південна, Сполучені, Американське, Південний) — прикметникові
 * закінчення; винятки (Єгипет → Єгипту, Косово → Косові, Білорусь → Білоруссю) — явними формами.
 *
 * Розпізнавання (detectCountries): шаблон — послідовність слів (кожне — множина форм); перевага — найдовшому збігу
 * («Північна Корея» → KP, а не KR за псевдонімом «Корея»); кілька різних країн або неоднозначна назва («Конго») —
 * ambiguous. Назви, що збігаються зі звичайними словами («того», «малі», «чад», «jersey»), розпізнаються лише з великої
 * літери. Код ISO великими літерами («DE», «PL», «UK» → GB) — лише після прийменника або слова «замовлення».
 */
import { isCapitalized, normalizeApostrophes, splitWords, type Token } from "./normalize";

interface Extra {
  /** Українські псевдоніми (називний відмінок; відмінюються тими самими правилами). */
  uk?: readonly string[];
  /** Додаткові точні форми українською (винятки відмінювання, незмінні абревіатури). */
  ukForms?: readonly string[];
  /** Англійські псевдоніми. */
  en?: readonly string[];
  /** Однослівні назви розпізнаються лише з великої літери (збіг зі звичайним словом). */
  cap?: "uk" | "en" | "both";
}

type Row = readonly [code: string, uk: string, en: string, extra?: Extra];

/** ISO 3166-1 alpha-2 (без застарілих і службових кодів) + XK. Назви — як у Intl (CLDR), апостроф «'». */
const ROWS: readonly Row[] = [
  ["AD", "Андорра", "Andorra"],
  ["AE", "Об'єднані Арабські Емірати", "United Arab Emirates", { uk: ["Емірати"], ukForms: ["оае"], en: ["UAE", "Emirates"] }],
  ["AF", "Афганістан", "Afghanistan"],
  ["AG", "Антигуа і Барбуда", "Antigua & Barbuda", { uk: ["Антигуа"], en: ["Antigua"] }],
  ["AI", "Ангілья", "Anguilla"],
  ["AL", "Албанія", "Albania"],
  ["AM", "Вірменія", "Armenia"],
  ["AO", "Ангола", "Angola"],
  ["AQ", "Антарктика", "Antarctica", { uk: ["Антарктида"] }],
  ["AR", "Аргентина", "Argentina"],
  ["AS", "Американське Самоа", "American Samoa"],
  ["AT", "Австрія", "Austria"],
  ["AU", "Австралія", "Australia"],
  ["AW", "Аруба", "Aruba"],
  ["AX", "Аландські Острови", "Åland Islands", { en: ["Aland Islands"] }],
  ["AZ", "Азербайджан", "Azerbaijan"],
  ["BA", "Боснія і Герцеговина", "Bosnia & Herzegovina", { uk: ["Боснія"], en: ["Bosnia"] }],
  ["BB", "Барбадос", "Barbados"],
  ["BD", "Бангладеш", "Bangladesh"],
  ["BE", "Бельгія", "Belgium"],
  ["BF", "Буркіна-Фасо", "Burkina Faso"],
  ["BG", "Болгарія", "Bulgaria"],
  ["BH", "Бахрейн", "Bahrain"],
  ["BI", "Бурунді", "Burundi"],
  ["BJ", "Бенін", "Benin"],
  ["BL", "Сен-Бартелемі", "St. Barthélemy", { en: ["Saint Barthelemy"] }],
  ["BM", "Бермудські Острови", "Bermuda", { uk: ["Бермуди"] }],
  ["BN", "Бруней", "Brunei"],
  ["BO", "Болівія", "Bolivia"],
  ["BQ", "Карибські Нідерланди", "Caribbean Netherlands"],
  ["BR", "Бразилія", "Brazil"],
  ["BS", "Багамські Острови", "Bahamas", { uk: ["Багами"] }],
  ["BT", "Бутан", "Bhutan"],
  ["BV", "Острів Буве", "Bouvet Island"],
  ["BW", "Ботсвана", "Botswana"],
  ["BY", "Білорусь", "Belarus", { uk: ["Білорусія"], ukForms: ["білоруссю"] }],
  ["BZ", "Беліз", "Belize"],
  ["CA", "Канада", "Canada"],
  ["CC", "Кокосові Острови", "Cocos (Keeling) Islands", { en: ["Cocos Islands"] }],
  ["CD", "Демократична Республіка Конго", "Congo - Kinshasa", { uk: ["ДР Конго", "Конго"], en: ["DR Congo", "Democratic Republic of the Congo", "Congo"] }],
  ["CF", "Центральноафриканська Республіка", "Central African Republic"],
  ["CG", "Республіка Конго", "Congo - Brazzaville", { uk: ["Конго"], en: ["Republic of the Congo", "Congo"] }],
  ["CH", "Швейцарія", "Switzerland"],
  ["CI", "Кот-д'Івуар", "Côte d'Ivoire", { en: ["Cote d'Ivoire", "Ivory Coast"] }],
  ["CK", "Острови Кука", "Cook Islands"],
  ["CL", "Чилі", "Chile", { cap: "uk" }],
  ["CM", "Камерун", "Cameroon"],
  ["CN", "Китай", "China"],
  ["CO", "Колумбія", "Colombia"],
  ["CR", "Коста-Рика", "Costa Rica"],
  ["CU", "Куба", "Cuba", { cap: "uk" }],
  ["CV", "Кабо-Верде", "Cape Verde", { en: ["Cabo Verde"] }],
  ["CW", "Кюрасао", "Curaçao", { en: ["Curacao"] }],
  ["CX", "Острів Різдва", "Christmas Island"],
  ["CY", "Кіпр", "Cyprus"],
  ["CZ", "Чехія", "Czechia", { uk: ["Чеська Республіка"], en: ["Czech Republic", "Czech"] }],
  ["DE", "Німеччина", "Germany"],
  ["DJ", "Джибуті", "Djibouti"],
  ["DK", "Данія", "Denmark"],
  ["DM", "Домініка", "Dominica"],
  ["DO", "Домініканська Республіка", "Dominican Republic"],
  ["DZ", "Алжир", "Algeria"],
  ["EC", "Еквадор", "Ecuador"],
  ["EE", "Естонія", "Estonia"],
  ["EG", "Єгипет", "Egypt", { ukForms: ["єгипту", "єгипті", "єгиптом"] }],
  ["EH", "Західна Сахара", "Western Sahara"],
  ["ER", "Еритрея", "Eritrea"],
  ["ES", "Іспанія", "Spain"],
  ["ET", "Ефіопія", "Ethiopia"],
  ["FI", "Фінляндія", "Finland"],
  ["FJ", "Фіджі", "Fiji"],
  ["FK", "Фолклендські Острови", "Falkland Islands"],
  ["FM", "Мікронезія", "Micronesia"],
  ["FO", "Фарерські Острови", "Faroe Islands"],
  ["FR", "Франція", "France"],
  ["GA", "Габон", "Gabon"],
  [
    "GB",
    "Велика Британія",
    "United Kingdom",
    { uk: ["Британія", "Англія", "Шотландія", "Об'єднане Королівство"], en: ["UK", "Great Britain", "Britain", "England", "Scotland", "Wales"] },
  ],
  ["GD", "Гренада", "Grenada"],
  ["GE", "Грузія", "Georgia"],
  ["GF", "Французька Гвіана", "French Guiana"],
  ["GG", "Гернсі", "Guernsey", { cap: "both" }],
  ["GH", "Гана", "Ghana"],
  ["GI", "Гібралтар", "Gibraltar"],
  ["GL", "Гренландія", "Greenland"],
  ["GM", "Гамбія", "Gambia"],
  ["GN", "Гвінея", "Guinea", { cap: "en" }],
  ["GP", "Гваделупа", "Guadeloupe"],
  ["GQ", "Екваторіальна Гвінея", "Equatorial Guinea"],
  ["GR", "Греція", "Greece"],
  ["GS", "Південна Джорджія та Південні Сандвічеві Острови", "South Georgia & South Sandwich Islands"],
  ["GT", "Гватемала", "Guatemala"],
  ["GU", "Гуам", "Guam", { cap: "uk" }],
  ["GW", "Гвінея-Бісау", "Guinea-Bissau"],
  ["GY", "Гаяна", "Guyana"],
  ["HK", "Гонконг", "Hong Kong"],
  ["HM", "Острови Герд і Макдоналд", "Heard & McDonald Islands"],
  ["HN", "Гондурас", "Honduras"],
  ["HR", "Хорватія", "Croatia"],
  ["HT", "Гаїті", "Haiti"],
  ["HU", "Угорщина", "Hungary"],
  ["ID", "Індонезія", "Indonesia"],
  ["IE", "Ірландія", "Ireland"],
  ["IL", "Ізраїль", "Israel"],
  ["IM", "Острів Мен", "Isle of Man"],
  ["IN", "Індія", "India"],
  ["IO", "Британська територія в Індійському океані", "British Indian Ocean Territory"],
  ["IQ", "Ірак", "Iraq"],
  ["IR", "Іран", "Iran"],
  ["IS", "Ісландія", "Iceland"],
  ["IT", "Італія", "Italy"],
  ["JE", "Джерсі", "Jersey", { cap: "both" }],
  ["JM", "Ямайка", "Jamaica"],
  ["JO", "Йорданія", "Jordan", { cap: "en" }],
  ["JP", "Японія", "Japan"],
  ["KE", "Кенія", "Kenya"],
  ["KG", "Киргизстан", "Kyrgyzstan", { uk: ["Киргизія"] }],
  ["KH", "Камбоджа", "Cambodia"],
  ["KI", "Кірибаті", "Kiribati"],
  ["KM", "Комори", "Comoros"],
  ["KN", "Сент-Кітс і Невіс", "St. Kitts & Nevis", { en: ["Saint Kitts and Nevis"] }],
  ["KP", "Північна Корея", "North Korea"],
  ["KR", "Південна Корея", "South Korea", { uk: ["Корея"], en: ["Korea"] }],
  ["KW", "Кувейт", "Kuwait"],
  ["KY", "Кайманові Острови", "Cayman Islands"],
  ["KZ", "Казахстан", "Kazakhstan"],
  ["LA", "Лаос", "Laos"],
  ["LB", "Ліван", "Lebanon"],
  ["LC", "Сент-Люсія", "St. Lucia", { en: ["Saint Lucia"] }],
  ["LI", "Ліхтенштейн", "Liechtenstein"],
  ["LK", "Шрі-Ланка", "Sri Lanka"],
  ["LR", "Ліберія", "Liberia"],
  ["LS", "Лесото", "Lesotho"],
  ["LT", "Литва", "Lithuania"],
  ["LU", "Люксембург", "Luxembourg"],
  ["LV", "Латвія", "Latvia"],
  ["LY", "Лівія", "Libya"],
  ["MA", "Марокко", "Morocco"],
  ["MC", "Монако", "Monaco"],
  ["MD", "Молдова", "Moldova", { uk: ["Молдавія"] }],
  ["ME", "Чорногорія", "Montenegro"],
  ["MF", "Сен-Мартен", "St. Martin", { en: ["Saint Martin"] }],
  ["MG", "Мадагаскар", "Madagascar"],
  ["MH", "Маршаллові Острови", "Marshall Islands"],
  ["MK", "Північна Македонія", "North Macedonia", { uk: ["Македонія"], en: ["Macedonia"] }],
  ["ML", "Малі", "Mali", { cap: "uk" }],
  ["MM", "М'янма", "Myanmar", { uk: ["Бірма"], en: ["Burma"] }],
  ["MN", "Монголія", "Mongolia"],
  ["MO", "Макао", "Macao", { en: ["Macau"] }],
  ["MP", "Північні Маріанські Острови", "Northern Mariana Islands"],
  ["MQ", "Мартиніка", "Martinique"],
  ["MR", "Мавританія", "Mauritania"],
  ["MS", "Монтсеррат", "Montserrat"],
  ["MT", "Мальта", "Malta"],
  ["MU", "Маврикій", "Mauritius"],
  ["MV", "Мальдіви", "Maldives"],
  ["MW", "Малаві", "Malawi"],
  ["MX", "Мексика", "Mexico"],
  ["MY", "Малайзія", "Malaysia"],
  ["MZ", "Мозамбік", "Mozambique"],
  ["NA", "Намібія", "Namibia"],
  ["NC", "Нова Каледонія", "New Caledonia"],
  ["NE", "Нігер", "Niger", { cap: "both" }],
  ["NF", "Острів Норфолк", "Norfolk Island"],
  ["NG", "Нігерія", "Nigeria"],
  ["NI", "Нікарагуа", "Nicaragua"],
  ["NL", "Нідерланди", "Netherlands", { uk: ["Голландія"], en: ["Holland", "The Netherlands"] }],
  ["NO", "Норвегія", "Norway"],
  ["NP", "Непал", "Nepal"],
  ["NR", "Науру", "Nauru"],
  ["NU", "Ніуе", "Niue"],
  ["NZ", "Нова Зеландія", "New Zealand"],
  ["OM", "Оман", "Oman", { cap: "uk" }],
  ["PA", "Панама", "Panama", { cap: "en" }],
  ["PE", "Перу", "Peru"],
  ["PF", "Французька Полінезія", "French Polynesia"],
  ["PG", "Папуа-Нова Гвінея", "Papua New Guinea"],
  ["PH", "Філіппіни", "Philippines"],
  ["PK", "Пакистан", "Pakistan"],
  ["PL", "Польща", "Poland"],
  ["PM", "Сен-П'єр і Мікелон", "St. Pierre & Miquelon", { en: ["Saint Pierre and Miquelon"] }],
  ["PN", "Острови Піткерн", "Pitcairn Islands"],
  ["PR", "Пуерто-Рико", "Puerto Rico"],
  ["PS", "Палестинські території", "Palestinian Territories", { uk: ["Палестина"], en: ["Palestine"] }],
  ["PT", "Португалія", "Portugal"],
  ["PW", "Палау", "Palau"],
  ["PY", "Парагвай", "Paraguay"],
  ["QA", "Катар", "Qatar"],
  ["RE", "Реюньйон", "Réunion", { en: ["Reunion"] }],
  ["RO", "Румунія", "Romania"],
  ["RS", "Сербія", "Serbia"],
  ["RU", "Росія", "Russia"],
  ["RW", "Руанда", "Rwanda"],
  ["SA", "Саудівська Аравія", "Saudi Arabia", { en: ["Saudi"] }],
  ["SB", "Соломонові Острови", "Solomon Islands"],
  ["SC", "Сейшельські Острови", "Seychelles", { uk: ["Сейшели"] }],
  ["SD", "Судан", "Sudan"],
  ["SE", "Швеція", "Sweden"],
  ["SG", "Сінгапур", "Singapore"],
  ["SH", "Острів Святої Єлени", "St. Helena", { en: ["Saint Helena"] }],
  ["SI", "Словенія", "Slovenia"],
  ["SJ", "Шпіцберген та Ян-Маєн", "Svalbard & Jan Mayen"],
  ["SK", "Словаччина", "Slovakia"],
  ["SL", "Сьєрра-Леоне", "Sierra Leone"],
  ["SM", "Сан-Марино", "San Marino"],
  ["SN", "Сенегал", "Senegal"],
  ["SO", "Сомалі", "Somalia"],
  ["SR", "Суринам", "Suriname"],
  ["SS", "Південний Судан", "South Sudan"],
  ["ST", "Сан-Томе і Принсіпі", "São Tomé & Príncipe", { en: ["Sao Tome and Principe"] }],
  ["SV", "Сальвадор", "El Salvador", { en: ["Salvador"] }],
  ["SX", "Сінт-Мартен", "Sint Maarten"],
  ["SY", "Сирія", "Syria"],
  ["SZ", "Есватіні", "Eswatini", { en: ["Swaziland"] }],
  ["TC", "Острови Теркс і Кайкос", "Turks & Caicos Islands"],
  ["TD", "Чад", "Chad", { cap: "both" }],
  ["TF", "Французькі Південні Території", "French Southern Territories"],
  ["TG", "Того", "Togo", { cap: "uk" }],
  ["TH", "Таїланд", "Thailand"],
  ["TJ", "Таджикистан", "Tajikistan"],
  ["TK", "Токелау", "Tokelau"],
  ["TL", "Тимор-Лешті", "Timor-Leste", { en: ["East Timor"] }],
  ["TM", "Туркменістан", "Turkmenistan"],
  ["TN", "Туніс", "Tunisia"],
  ["TO", "Тонга", "Tonga"],
  ["TR", "Туреччина", "Türkiye", { en: ["Turkey", "Turkiye"] }],
  ["TT", "Тринідад і Тобаго", "Trinidad & Tobago"],
  ["TV", "Тувалу", "Tuvalu"],
  ["TW", "Тайвань", "Taiwan"],
  ["TZ", "Танзанія", "Tanzania"],
  ["UA", "Україна", "Ukraine"],
  ["UG", "Уганда", "Uganda"],
  ["UM", "Віддалені острови США", "U.S. Outlying Islands"],
  ["US", "Сполучені Штати", "United States", { uk: ["Сполучені Штати Америки", "Америка"], ukForms: ["сша"], en: ["USA", "United States of America", "America"] }],
  ["UY", "Уругвай", "Uruguay"],
  ["UZ", "Узбекистан", "Uzbekistan"],
  ["VA", "Ватикан", "Vatican City", { en: ["Vatican"] }],
  ["VC", "Сент-Вінсент і Гренадіни", "St. Vincent & Grenadines", { en: ["Saint Vincent and the Grenadines"] }],
  ["VE", "Венесуела", "Venezuela"],
  ["VG", "Британські Віргінські острови", "British Virgin Islands"],
  ["VI", "Віргінські Острови США", "U.S. Virgin Islands", { en: ["US Virgin Islands"] }],
  ["VN", "В'єтнам", "Vietnam", { en: ["Viet Nam"] }],
  ["VU", "Вануату", "Vanuatu"],
  ["WF", "Уолліс і Футуна", "Wallis & Futuna"],
  ["WS", "Самоа", "Samoa"],
  ["XK", "Косово", "Kosovo", { ukForms: ["косова", "косову", "косові"] }],
  ["YE", "Ємен", "Yemen"],
  ["YT", "Майотта", "Mayotte"],
  ["ZA", "Південно-Африканська Республіка", "South Africa", { uk: ["Південна Африка"], ukForms: ["пар"] }],
  ["ZM", "Замбія", "Zambia"],
  ["ZW", "Зімбабве", "Zimbabwe"],
];

/** Усі коди переліку (ISO 3166-1 alpha-2 + XK). */
export const COUNTRY_CODES: ReadonlySet<string> = new Set(ROWS.map((r) => r[0]));

/** Назви переліку (для тестів і довідки): код, українська й англійська назви. */
export const COUNTRY_NAMES: ReadonlyArray<{ code: string; uk: string; en: string }> = ROWS.map(([code, uk, en]) => ({ code, uk, en }));

/** Назва країни переліку (без Intl). */
export function countryNameOf(code: string, locale: "uk" | "en"): string | null {
  const row = ROWS.find((r) => r[0] === code.toUpperCase());
  return row ? (locale === "uk" ? row[1] : row[2]) : null;
}

// ---------------------------------------------------------------------------------------------------------------
// Українські відмінки
// ---------------------------------------------------------------------------------------------------------------

/** Іменники в назвах, що стоять НЕ останніми (не прикметники): «Республіка Конго», «Острів Мен», «Сан-Марино». */
const NON_FINAL_NOUNS: ReadonlySet<string> = new Set(["республіка", "острів", "острови", "сен", "сент", "сан", "сінт", "шрі", "кот", "коста", "пуерто", "кабо", "буркіна", "тимор", "сьєрра"]);
const VELAR_SWAP: Readonly<Record<string, string>> = { к: "ц", г: "з", х: "с" };

/** Форми іменника (див. заголовок модуля). */
export function ukNounForms(word: string): string[] {
  const w = word;
  if (/[оеуюі]$/.test(w)) return [w];
  if (w.endsWith("я")) {
    const s = w.slice(0, -1);
    return [w, `${s}ї`, `${s}ю`, `${s}єю`];
  }
  if (w.endsWith("а")) {
    const s = w.slice(0, -1);
    const prev = s.slice(-1);
    if ("жчшщ".includes(prev) && prev) return [w, `${s}і`, `${s}у`, `${s}ею`];
    const swap = VELAR_SWAP[prev];
    if (swap) return [w, `${s}и`, `${s}у`, `${s}ою`, `${s.slice(0, -1)}${swap}і`];
    return [w, `${s}и`, `${s}і`, `${s}у`, `${s}ою`];
  }
  if (w.endsWith("й")) {
    const s = w.slice(0, -1);
    return [w, `${s}ю`, `${s}ї`, `${s}єм`];
  }
  if (w.endsWith("ь")) {
    const s = w.slice(0, -1);
    return [w, `${s}ю`, `${s}і`, `${s}ем`, `${s}ям`];
  }
  if (w.endsWith("и")) {
    const s = w.slice(0, -1);
    return [w, s, `${s}ів`, `${s}ам`, `${s}ах`, `${s}ами`];
  }
  const forms = [w, `${w}у`, `${w}а`, `${w}і`, `${w}ом`, `${w}ові`, `${w}ем`];
  const swap = VELAR_SWAP[w.slice(-1)];
  if (swap) forms.push(`${w.slice(0, -1)}${swap}і`);
  return forms;
}

/** Форми прикметника (Велика, Південна, Сполучені, Американське, Південний); не прикметник → null. */
export function ukAdjectiveForms(word: string): string[] | null {
  const w = word;
  if (w.length < 4 || NON_FINAL_NOUNS.has(w)) return null;
  if (w.endsWith("ий")) {
    const s = w.slice(0, -2);
    return [w, `${s}ого`, `${s}ому`, `${s}им`, `${s}ім`];
  }
  if (/(?:ськ|цьк|зьк|н|в|к|л|т)а$/.test(w)) {
    const s = w.slice(0, -1);
    return [w, `${s}ої`, `${s}ій`, `${s}у`, `${s}ою`];
  }
  if (w.endsWith("і")) {
    const s = w.slice(0, -1);
    return [w, `${s}их`, `${s}им`, `${s}ими`];
  }
  if (w.endsWith("е")) {
    const s = w.slice(0, -1);
    return [w, `${s}ого`, `${s}ому`, `${s}им`, `${s}ім`];
  }
  return null;
}

/** Слоти шаблону назви: слово → множина форм. Не останні слова без сполучника «і / та» — прикметники, якщо схожі. */
function ukSlots(name: string): Array<Set<string>> {
  const words = splitWords(name).flatMap((t) => (t.word.includes("-") ? t.word.split("-").filter(Boolean) : [t.word]));
  const conjunction = words.includes("і") || words.includes("та");
  return words.map((w, i) => {
    const last = i === words.length - 1;
    const adjective = !last && !conjunction ? ukAdjectiveForms(w) : null;
    return new Set(adjective ?? ukNounForms(w));
  });
}

function enSlotsOf(name: string): Array<Set<string>> {
  return splitWords(normalizeApostrophes(name)).flatMap((t) => (t.word.includes("-") ? t.word.split("-").filter(Boolean) : [t.word]).map((w) => new Set([w])));
}

/** Англійська назва: «&» — і як «and» («Trinidad and Tobago»), і як розділювач («Trinidad & Tobago» → без «&»). */
function enPatterns(name: string): Array<Array<Set<string>>> {
  return name.includes("&") ? [enSlotsOf(name.replace(/&/g, " and ")), enSlotsOf(name.replace(/&/g, " "))] : [enSlotsOf(name)];
}

// ---------------------------------------------------------------------------------------------------------------
// Розпізнавання
// ---------------------------------------------------------------------------------------------------------------

interface Pattern {
  code: string;
  slots: ReadonlyArray<ReadonlySet<string>>;
  /** Однослівний шаблон лише з великої літери. */
  capital: boolean;
}

let patterns: Pattern[] | null = null;

function buildPatterns(): Pattern[] {
  const out: Pattern[] = [];
  for (const [code, uk, en, extra = {}] of ROWS) {
    const capUk = extra.cap === "uk" || extra.cap === "both";
    const capEn = extra.cap === "en" || extra.cap === "both";
    for (const name of [uk, ...(extra.uk ?? [])]) out.push({ code, slots: ukSlots(name), capital: capUk });
    for (const form of extra.ukForms ?? []) out.push({ code, slots: [new Set([form])], capital: capUk });
    for (const name of [en, ...(extra.en ?? [])]) for (const slots of enPatterns(name)) out.push({ code, slots, capital: capEn });
  }
  return out.filter((p) => p.slots.length > 0);
}

function allPatterns(): Pattern[] {
  patterns ??= buildPatterns();
  return patterns;
}

let countryWords: Set<string> | null = null;

/** Слово — частина назви якоїсь країни (будь-яка форма). Для розбору: таке слово не є «невідомим» і не термін товару. */
export function isCountryWord(word: string): boolean {
  countryWords ??= new Set(allPatterns().flatMap((p) => p.slots.flatMap((s) => [...s])));
  return countryWords.has(word);
}

/** Слова, після яких великий двобуквений токен вважається кодом країни («to DE», «до PL», «замовлення UA»). */
const CODE_PRECEDERS: ReadonlySet<string> = new Set(["до", "в", "у", "з", "із", "для", "по", "to", "for", "in", "from"]);
const ORDER_WORD = /^(?:замовлен|заказ|order|посилк|parcel|shipment)/;
/** Коди ISO, що збігаються з англійськими службовими словами (у тексті великими літерами — не коди). */
const FUNCTION_WORD_CODES: ReadonlySet<string> = new Set(["TO", "IN", "AT", "BE", "IT", "IS", "DO", "NO", "MY", "ME", "AM", "BY", "SO", "AS", "AN", "OR", "ON"]);

export interface CountryDetection {
  /** Знайдені країни (після вибору найдовших збігів). */
  codes: string[];
  /** Більше однієї країни або неоднозначна назва — інтент не визначено. */
  ambiguous: boolean;
  /** Слова (нижній регістр), що увійшли в назву знайденої країни: розбір не шукає в них інших сигналів («в Малі»). */
  words: string[];
}

interface Hit {
  code: string;
  start: number;
  len: number;
}

/** Країни у словах команди (parts — слова, розбиті за дефісом; normalize.ts). */
export function detectCountries(parts: readonly Token[]): CountryDetection {
  const hits: Hit[] = [];
  const words = parts.map((p) => p.word);
  for (const p of allPatterns()) {
    const n = p.slots.length;
    for (let i = 0; i + n <= words.length; i++) {
      let ok = true;
      for (let j = 0; j < n && ok; j++) ok = p.slots[j]!.has(words[i + j]!);
      if (ok && p.capital && n === 1 && !isCapitalized(parts[i]!.raw)) ok = false;
      if (ok) hits.push({ code: p.code, start: i, len: n });
    }
  }
  // Текст ВЕЛИКИМИ ЛІТЕРАМИ: «TO», «IN», «IT» — звичайні слова, а не коди (Тонга, Індія, Італія — за назвою).
  const shouting = parts.every((t) => t.raw === t.raw.toUpperCase());
  parts.forEach((t, i) => {
    if (!/^[A-Z]{2}$/.test(t.raw) || (shouting && FUNCTION_WORD_CODES.has(t.raw))) return;
    const code = t.raw === "UK" ? "GB" : t.raw;
    const prev = i > 0 ? parts[i - 1]!.word : "";
    if (COUNTRY_CODES.has(code) && (CODE_PRECEDERS.has(prev) || ORDER_WORD.test(prev))) hits.push({ code, start: i, len: 1 });
  });
  if (hits.length === 0) return { codes: [], ambiguous: false, words: [] };
  // Збіг усередині довшого (інший шаблон тієї самої назви, псевдонім) не враховується.
  const kept = hits.filter((h) => !hits.some((o) => o.len > h.len && o.start <= h.start && o.start + o.len >= h.start + h.len));
  const codes = [...new Set(kept.map((h) => h.code))];
  const matched = [...new Set(kept.flatMap((h) => words.slice(h.start, h.start + h.len)))];
  return { codes, ambiguous: codes.length !== 1, words: matched };
}
