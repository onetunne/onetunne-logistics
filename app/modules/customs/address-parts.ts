/**
 * Рядок адреси 1 → вулиця, номер будинку й решта (квартира, поверх, назва будинку) — словами покупця.
 *
 * Навіщо: Nova Post (POST /shipments, addressParts) приймає street і building лише окремими полями, а покупці пишуть усе одним
 * рядком: «Flat 3, 12 High Street», «ul. Długa 5 m. 3», «Fő utca 12. II. em. 3.».
 *
 * Правило: неправильний номер будинку = загублена посилка. Тому КОЖНЕ число рядка має бути пояснене: номер будинку, частина назви
 * вулиці («17. Juni», «56th St», «Highway 9») або квартира / поверх — із явним словом чи за звичаєм країни. Лишилося непояснене
 * число або є сумнів → null, адресу уточнює людина (попередження ADDRESS_BUILDING_UNCLEAR). Нічого не губиться: усе, що не
 * вулиця й не номер, повертається в unit. Вихід для людини, коли адреса правильна, а сумнів лишається: «Am Haus, № 5» — номер,
 * позначений після коми, приймаємо без решти перевірок (якщо в назві вулиці немає інших чисел). Таблиця прикладів — tests/stage3/address-lines.test.ts.
 */
export interface StreetParts {
  street: string;
  building: string;
  /** Решта рядка словами покупця («Flat 3», «3. OG links», «Oak House») — перевізник отримує її в примітці. */
  unit?: string;
}

/**
 * Де номер пишуть ПЕРЕД вулицею: GB, US, CA, AU, NZ — Shopify «worldwide» 4.0.2, data/regions/<CC>.yml, format.address1 =
 * "{building_num} {street}"; FR, LU, MC, IE — приклади адрес там само («6 Parvis Notre-Dame», «34 Castle Street»).
 * STREET_FIRST — «вулиця номер». Зворотний порядок у цих країнах приймаємо, лише коли в рядку є слово вулиці («Street»,
 * «straße»); для решти країн звичними вважаємо обидва.
 */
const NUMBER_FIRST: ReadonlySet<string> = new Set(["GB", "IE", "US", "CA", "AU", "NZ", "FR", "LU", "MC"]);
const STREET_FIRST: ReadonlySet<string> = new Set(
  ["DE", "AT", "CH", "LI", "NL", "BE", "PL", "CZ", "SK", "HU", "RO", "BG", "SE", "NO", "DK", "FI", "IS", "EE", "LV", "LT", "ES", "PT", "IT", "GR", "HR", "SI", "UA"],
);
const ENGLISH: ReadonlySet<string> = new Set(["GB", "IE", "US", "CA", "AU", "NZ"]);
const NORTH_AMERICA: ReadonlySet<string> = new Set(["US", "CA"]);
/** Індекс — не чотири цифри, тож чотиризначне число без слова вулиці — справді номер будинку, а не «1010 Wien». */
const LONG_NUMBERS: ReadonlySet<string> = new Set(["US", "CA", "GB", "IE", "CZ", "SK"]);

/**
 * У DE, NL, BE, ES Shopify Checkout має окремі поля «вулиця» й «номер» і склеює їх в address1 через невидимий U+2060
 * («worldwide» 4.0.2: RESERVED_DELIMITER, combined_address_format). Це межа, яку поставив сам покупець.
 */
const FIELD_BORDER = "\u2060";

// --- Словники. Без діакритики: порівнюємо зі «згорнутим» рядком (fold), тож «Tür» = «tur», «května» = «kvetna». ---

/** Слова квартири й поверху, за якими стоїть їхній номер; короткі скорочення — лише у своїх країнах («m. 3» — квартира в Польщі). «ap+art…» — «Apartment», «Appartement», «Apartamento», «Appartment». */
const UNIT = "flat|apt|ap+art\\p{L}*|appt|app|unit|suite|ste|room|rm|door|studio|office|shop|penthouse|ph|kv|kvartira|kvartyra|кв|квартира";
const FLOOR = "floor|fl|level|etage|поверх";
const GERMAN = ["whg|wohnung\\p{L}*|wohneinheit|we|top|tur|tuer|stiege|stg|aufgang|eingang|zimmer|zi|hh|vh|klingel", "stock|stockwerk|og|obergeschoss|ug"] as const;
const FRENCH = ["porte|escalier|esc|bureau|chambre|boite|bte|logement|logt|residence|immeuble|imm|lotissement|pavillon|entree|cage", ""] as const;
const LOCAL: Readonly<Record<string, readonly [unit: string, floor: string]>> = {
  DE: GERMAN,
  AT: GERMAN,
  CH: [`${GERMAN[0]}|${FRENCH[0]}|int|interno`, `${GERMAN[1]}|piano`],
  FR: FRENCH,
  MC: FRENCH,
  CA: FRENCH,
  LU: [`${GERMAN[0]}|${FRENCH[0]}`, GERMAN[1]],
  BE: [`${FRENCH[0]}|bus|box|bt|b|kamer`, "verdieping|verd"],
  NL: ["kamer", "verdieping|verd|hoog"],
  ES: ["puerta|pta|escalera|esc|apto|local|oficina|vivienda|viv|chalet|bq|blq|manzana|mz", "piso|planta"],
  PT: ["porta|apto|ap|sala|loja|fracao|vivenda|lt|lte", "andar|piso"],
  IT: ["interno|int|scala|sc|pal|lotto|fabbricato|isolato", "piano|p"],
  SE: ["lgh|lagenhet|uppgang|uppg|port", "vaning|van|trappor|tr"],
  DK: ["lejlighed|lejl|dor", "sal"],
  NO: ["leilighet|leil|oppgang", "etasje|etg"],
  FI: ["asunto|as|huoneisto|rappu|porras|bst", "kerros|krs"],
  PL: ["mieszkanie|mieszk|m|lokal|lok|klatka|kl|budynek|bud|segment", "pietro|p"],
  CZ: ["byt|vchod", "patro"],
  SK: ["byt|vchod", "poschodie|posch"],
  HU: ["ajto|lepcsohaz|lph", "emelet|em"],
  RO: ["ap|scara|sc|interfon|sectorul|sector|sect|corp|tronson", "etaj|et"],
  BG: ["ap|vhod|vh|апартамент|ап|вход|вх", "etaj|et|етаж|ет"],
  GR: ["diamerisma|diam|διαμερισμα|διαμ", "orofos|οροφος"],
  HR: ["stan|ulaz|zgrada", "kat"],
  SI: ["stanovanje|stan|vhod", "nadstropje"],
  EE: ["korter|krt", "korrus"],
  LV: ["dzivoklis|dz", "stavs"],
  LT: ["butas|but|bt", "aukstas"],
  AU: ["u", "lvl"],
  NZ: ["u", "lvl"],
  UA: ["оф|офіс|of|прим|приміщення|кімн|кімната|склад|секція|під['’ʼ]?їзд", ""],
};

/** Квартира чи поверх без явного слова — так, як їх пишуть саме в цій країні одразу після номера будинку. */
const IBERIAN = "\\d{1,2}\\s?\\.?[ºª°]\\.?(?:[\\s,-]{0,2}(?:\\d{1,2}\\s?\\.?[ºª°]|\\p{L}{1,3}(?!\\p{L})\\.?))?";
const AFTER_HOUSE: Readonly<Record<string, string>> = {
  // «2º B», «1º 2ª», каталонською «3r 2a», «bajo B»; після коми — ще й «2 B», «2 izq».
  ES:
    `${IBERIAN}|\\d{1,2}[rnte]\\.?\\s\\d{1,2}\\s?a(?!\\p{L})|(?:bajos?|bj|atico|sobreatico|entresuelo|entlo|principal|pral)(?!\\p{L})\\.?(?:\\s?(?:\\d{1,2}(?!\\d)\\s?[ºª°]?|\\p{L})(?![\\p{L}\\d]))?` +
    "|(?<=,\\s?)\\d{1,2}[\\s-]?(?:\\p{L}|izq|izqda|dcha|dcho)(?![\\p{L}\\d])",
  // «3º Esq», «r/c Dto»; після коми — ще й «3 Esq».
  PT: `${IBERIAN}|(?<=,\\s?)\\d{1,2}[\\s-]?(?:\\p{L}|esq|dto|dir|frt)(?![\\p{L}\\d])|(?:frente|cave)(?!\\p{L})`,
  // «3. tv», «2. sal th», «st. 4», після коми — «3. 4» (поверх і двері).
  DK: "(?:st|stuen|kl|kld|\\d{1,2})\\.?\\s?(?:sal\\.?\\s?)?(?:tv|th|mf)(?!\\p{L})|(?:st|stuen|kl|kld)(?!\\p{L})\\.?(?:\\s\\d{1,3}(?!\\d))?|(?<=,\\s?)\\d{1,2}\\.\\s?\\d{1,4}(?!\\d)",
  // «A 3»: під'їзд і квартира.
  FI: "\\p{L}\\s?\\d{1,3}(?!\\d)\\s?\\p{L}?(?!\\p{L})",
  // Номер помешкання з державного реєстру.
  NO: "[HKLU]\\d{4}(?!\\d)",
  // Поверх римською цифрою, «huis» — перший поверх.
  NL: "[IVX]{1,4}(?!\\p{L})|(?:hs|huis|boven|beneden|bg|achter|voor)(?!\\p{L})",
  // «II. em. 3.», «2. em. 3. ajtó», «fszt. 3», «3/4» (поверх/двері), «A lph.», «B ép.».
  HU:
    "(?:\\d{1,2}|[IVX]{1,5})\\.?\\s?(?:emelet|em)(?!\\p{L})\\.?(?:[\\s,/]{0,3}\\d{1,3}(?!\\d)(?:\\/?\\p{L}(?!\\p{L}))?\\.?(?:\\s?(?:ajto|a)(?!\\p{L})\\.?)?)?|" +
    "(?:foldszint|fszt|fsz|magasfoldszint|mfszt|felemelet)(?!\\p{L})\\.?(?:[\\s,/]{0,3}\\d{1,3}(?!\\d)\\.?(?:\\s?(?:ajto|a)(?!\\p{L})\\.?)?)?|" +
    "(?:\\d{1,2}|[IVX]{1,5})\\/\\d{1,3}(?!\\d)\\p{L}?(?!\\p{L})\\.?|\\p{L}\\.?\\s?(?:lepcsohaz|lph|epulet|ep)(?!\\p{L})\\.?",
};

/** Окремі корпуси, блоки, ділянки й кілометри: число просто після них — не номер будинку на вулиці. */
const BLOCK =
  "haus|house|block|blk|building|bldg|gebaude|geb|tower|batiment|bat|bloque|bloco|bloc|bl|blok|portal|edificio|edif|palazzina|objekt|budova|korpus|korp|" +
  "бл|блок|корпус|корп|lot|lote|parcela|parzelle|parz|chata|plot|nave|hala|halle|hall|villa|trlr|trailer|spc|space|km";

/** Поверх чи частина будинку без номера: слово зрозуміле в будь-якому місці рядка. */
const PLACE =
  "(?:ground|first|second|third|fourth|fifth|top|upper|lower|garden|basement)\\s(?:floor|flat|level)(?:\\sflat)?|basement|" +
  "hinterhaus|vorderhaus|hinterhof|erdgeschoss|erdgeschoß|dachgeschoss|souterrain|rdc|rez[ -]de[ -]chaussee";
/** Те саме, але слово буває й у назвах вулиць («Upper Street», «Rive Gauche»): приймаємо лише після номера будинку чи квартири. */
const SIDE =
  "rear|front|upper|lower|left|right|eg|dg|hh|vh|links|rechts|li|re|mitte|parterre|gauche|droite|face|izq(?:da|uierda)?|derecha|dcha|" +
  "r\\/c|rc|dto|direito|esq|esquerdo|piano\\s(?:terra|rialzato)|parter|prizemi|prizemie|prizemlje|pritlicje|партер";

/** Бік сходів: «Storgade 3 tv», «Calle Mayor 2 izq», «Rua Augusta 3 Esq» — число перед ним є поверхом. */
const FLOOR_SIDE = "tv|th|mf|izq|izqda|dcha|dcho|esq|dto";

/** «Nr. 12», «n° 12», «№ 12», «č.p. 12»: покупець сам позначив номер будинку. */
const NUMBER_WORD = "numero|numarul|nummer|number|numer|num|nro|nr|no|n\\.?\\s?[º°]|n\\.|haus-?nr|hausnummer|hnr|c\\.?\\s?p|cislo|br|broj|буд|будинок|д";
/** Те саме, але лише там, де це звичне скорочення; в Україні — ще й «буд.» латинкою чи англійською («Testova St., bld. 5»). */
const LOCAL_NUMBER_WORD: Readonly<Record<string, string>> = { ES: "n", PT: "n", IT: "n", CZ: "c", SK: "c", SI: "st", UA: "б|bud|budynok|bld|bldg|building|house" };

/** Слова вулиці різних мов — доказ для незвичного порядку й для «корпусів» після номера. */
const STREET_WORD = new RegExp(
  "(?<!\\p{L})(?:street|st|road|rd|avenue|ave|av|lane|ln|drive|dr|close|crescent|cres|terrace|boulevard|blvd|boul|parade|parkway|pkwy|mews|way|square|sq|place|pl|court|ct|row|grove|" +
    "highway|hwy|circle|cir|trail|broadway|line|rue|chemin|chaussee|quai|route|impasse|allee|cours|bd|via|viale|piazza|piazzale|corso|largo|vicolo|calle|c\\/|carrer|avenida|avda|paseo|plaza|camino|ronda|" +
    "travesia|rua|travessa|praca|strada|bulevardul|calea|aleea|soseaua|sos|splaiul|intrarea|ulica|ulice|ul|aleja|al|plac|namesti|namestie|nam|trg|cesta|ulitsa|bulevard|bul|улица|ул|бул|" +
    "вулиця|вул|просп|проспект|провулок|пров|iela|gatve|pr|tanav|tn|mnt|puiestee|utca|ut|utja|ter|korut|krt|koz|setany|leof|leoforos|λεωφ|οδος)(?!\\p{L})|" +
    "(?:strasse|straße|str|weg|platz|gasse|allee|ring|damm|ufer|straat|laan|gracht|kade|plein|singel|gatan|gata|vagen|vag|veien|vei|vegen|veg|vej|gade|torg|torget|plads|tie|katu|kuja|polku)(?!\\p{L})",
  "iu",
);
/** Англійською слово вулиці стоїть наприкінці: «High Street 12». «Court» — радше будинок із квартирами. */
const ENGLISH_STREET = /(?<!\p{L})(?:street|st|road|rd|avenue|ave|lane|ln|drive|dr|close|crescent|cres|terrace|boulevard|blvd|parade|parkway|pkwy|mews|way|square|sq|place|pl|row|grove|hill|green)\.?$/iu;
/** Родові слова й артиклі: лише з них назва вулиці не складається («Straße 5», «Rue du 151 …»). */
const GENERIC =
  "street|st|road|rd|avenue|ave|av|highway|hwy|route|rte|rue|boulevard|bd|via|viale|corso|calle|carrer|avenida|avda|rua|strada|str|strasse|straße|bulevardul|calea|aleea|ulica|ulice|ul|aleja|al|" +
  "улица|ул|бул|вулиця|вул|iela|gatve|g|tanav|tn|mnt|utca|u|ut|vagen|gatan|gata|gate|vej|gade|vei|weg|straat|laan|odos|leof|nam|namesti|namestie|trg|cesta|c";
const ARTICLE = "de|du|des|del|della|dello|dei|delle|di|da|do|dos|das|la|le|les|el|los|las|der|die|den|dem|zum|zur|van|het|the|of|na";
/** Дороги, де число — номер дороги, а не будинку. */
const NUMBERED_ROAD =
  "highway|hwy|route\\s(?:nationale|departementale|cantonale)|strada\\s(?:statale|provinciale)|s\\.?s|s\\.?p|fylkesvei|fylkesveg|riksvei|riksveg|riksvag|lansvag|valtatie|kantatie|autovia|dn|dj|rn|interstate|e";

const MONTHS =
  "janvier|fevrier|mars|avril|mai|juin|juillet|aout|septembre|octobre|novembre|decembre|januar|februar|marz|april|juni|juli|august|september|oktober|november|dezember|" +
  "januari|februari|maart|mei|augustus|december|maj|enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre|" +
  "janeiro|fevereiro|marco|maio|junho|julho|setembro|outubro|novembro|dezembro|gennaio|febbraio|aprile|maggio|giugno|luglio|settembre|ottobre|dicembre|" +
  "ianuarie|februarie|martie|aprilie|iunie|iulie|septembrie|octombrie|noiembrie|decembrie|stycznia|lutego|marca|kwietnia|maja|czerwca|lipca|sierpnia|wrzesnia|pazdziernika|listopada|grudnia|" +
  "ledna|unora|brezna|dubna|kvetna|cervna|cervence|srpna|zari|rijna|listopadu|prosince|maje|januara|februara|aprila|juna|jula|augusta|septembra|oktobra|novembra|decembra|" +
  "januarja|februarja|junija|julija|avgusta|sijecnja|veljace|ozujka|travnja|svibnja|lipnja|srpnja|kolovoza|rujna|studenoga|prosinca|janvara|marta|maija|" +
  "януари|февруари|март|април|май|юни|юли|август|септември|октомври|ноември|декември|січня|лютого|березня|квітня|травня|червня|липня|серпня|вересня|жовтня|листопада|грудня|" +
  "ιανουαριου|φεβρουαριου|μαρτιου|απριλιου|μαιου|ιουνιου|ιουλιου|αυγουστου|σεπτεμβριου|οκτωβριου|νοεμβριου|δεκεμβριου|martiou|oktovriou|octovriou|maiou|septemvriou";

/** Абонентські скриньки, поштомати, пункти видачі, «до запитання»: число — номер пункту, будинку немає. Просто «box 4» — квартирна скринька в Бельгії. */
const NO_BUILDING =
  /(?<![\p{L}\d])(?:p\.?\s?o\.?\s?box|post\s?office\s?box|postfach|postbus|postboks|postbox|postfack|postilokero|packstation|paketstation|postfiliale|paczkomat|apartado|apdo|skrytka|casella\s?postale|boite\s?postale|case\s?postale|b\.?p\.?\s\d|cs\s\d{4,}|postafiok|poste\s?restante|postlagernd|general\s?delivery|antwoordnummer|п\.\s?к\.|dhl[\s-]filiale|filiale\s\d|zasilkovna|z-?box|pakkeboks|dognboks|pakiautomaat|pastomatas|pakomats|nova\s?poshta|нова\s?пошта|нп\s\d|відділення\s?№?\s?\d|поштомат|(?:speedy|econt|спиди|еконт)\s(?:office|офис)|(?:office|офис)\s(?:speedy|econt|спиди|еконт))/iu;
const BOX = /(?<![\p{L}\d])box\s?#?\d/iu;

// --- Числа, що є частиною назви вулиці ---

/** «3 Maja», «17. Juni», «28. října», «25 de Abril», «1 Decembrie 1918», «3-ти март». */
const DATE = new RegExp(
  `(?<![\\p{L}\\d])\\d{1,2}(?:\\.|er|[ºª°]|-?e?go|is|ης|-(?:ти|ви|ри|ми|го))?\\s?(?:de\\s|di\\s)?(?<=[\\s.])(?:${MONTHS})(?!\\p{L})(?:\\s(?:de\\s)?(?:1[89]|20)\\d\\d(?!\\d)(?:\\sr\\.)?)?`,
  "giu",
);
/** По-угорськи число — після місяця («Október 6. utca»), а «12. Fő utca» — це вже номер будинку. */
const HUNGARIAN_NAME = /(?<!\p{L})(?:januar|februar|marcius|aprilis|majus|junius|julius|augusztus|szeptember|oktober|november|december)\s\d{1,2}\.(?=\s?\p{L})|(?<![\p{L}\d])\d{1,3}\.\s?(?=(?:utca|u\.|ut|ter|koz|krt|korut)(?!\p{L}))/giu;
/** «Vasario 16-osios», «1000-lecia», «Героїв 93-ї бригади», «Plein 1944»; «Rue des 3 Frères» (артикль перед номером будинку не стоїть); «Straße 101 Nr. 5». */
const NUMBER_IN_NAME = new RegExp(
  "(?<![\\p{L}\\d])\\d{1,4}-?(?:osios|ojo|lecia|osok|річчя)(?!\\p{L})|(?<![\\p{L}\\d])\\d{1,3}-(?:[ийїаяе]|го|ої|ій|ша|та|ма|ти|ви|ри|ми)(?=\\s(?!корпус|кварт)\\p{L}{3,})|(?<!\\d)(?:1[89]|20)\\d\\d\\s?r\\.(?!\\p{L})|(?<=(?:plein|din)\\s)(?:1[89]|20)\\d\\d(?!\\d)|" +
    `(?<=(?<!\\p{L})(?:${ARTICLE})\\s)\\d{1,3}(?:er|e|eme|re|[ºª°]|\\.)?(?=\\s(?!(?:${UNIT}|${FLOOR}|${BLOCK})(?!\\p{L}))\\p{L}{3,})|` +
    `(?<=^(?:${GENERIC}|${NUMBERED_ROAD})\\.?\\s)\\d{1,4}(?=[\\s,]+(?:${NUMBER_WORD}|n)\\s?[.:]?\\s?\\d)`,
  "giu",
);
/** Польською після «ul.» починається назва: «ul. 1 Armii Wojska Polskiego 12». */
const POLISH_NAME = /(?<=^(?:ul|al|pl|os)\.?\s?)\d{1,4}(?=\s\p{L}{3,})/giu;
/** Мангаймські квартали: «Q7, 24» — квартал Q7, будинок 24. */
const MANNHEIM = /^[a-u]\s?[1-7](?=[\s,]+\d{1,3}\p{L}?$)/giu;
/** «123 4 Street SW», «123 45 St», «1234 S 500 W». */
const NUMBERED_STREET = /(?<=^|\s)\d{1,3}(?=\s(?:street|st|avenue|ave)\.?(?:$|,|\s(?:[ns][ew]?|[ew])(?!\p{L})))|(?<=^|\s)[nsew]\.?\s\d{2,5}(?=\s[nsew]\.?(?:[\s,]|$))/giu;
/** «Highway 9», «County Road 6», «US-1», «Route 132», «rang 3». */
const ROAD_NUMBER =
  /(?<!\p{L})(?:highway|hwy|route|rte|rt|interstate|ih?|u\.?s|sr|cr|fm|rang|nationale|departementale|rn|(?:county|state|township|range|ranch|farm[ -]to[ -]market|forest|concession|co|cty)\.?\s(?:road|rd|route|rte|highway|hwy))\.?[\s-]?#?\d{1,4}\p{L}?(?![\p{L}\d])/giu;

// --- Номер будинку ---

const FRACTION = "(?:\\s?[½¼¾]|\\s1\\/2(?!\\d))?";
const BIS = "(?:\\s?(?:bis|ter|quater)(?!\\p{L}))";
/** Номер ПЕРЕД вулицею: «12», «12A», «12-14», «3/12», «4-123», «12 bis», «123 1/2» (але не «8e Avenue»). */
const HOUSE_BEFORE = new RegExp(
  "^(?!0+(?!\\d)|\\d{1,3}e\\s(?:rue|avenue|av|rang|boulevard|route|chemin)(?!\\p{L}))" +
    `\\d{1,6}(?!\\d)(?:${BIS}|\\p{L}?(?![\\p{L}\\d]))(?:\\s?[-/]\\s?(?:\\d{1,6}(?!\\d)\\p{L}?|\\p{L})(?![\\p{L}\\d]))*${FRACTION}${BIS}?(?=[\\s,])(?!${BIS})`,
  "iu",
);
/** Літера після номера: «12 a»; «5 m 3», «12 A 3», «12 c/o», «12 r/c», «12 A lph.» — уже квартира чи примітка. */
const SPACED_LETTER = "\\s\\p{L}(?![\\p{L}'’]|\\.?\\s?(?:\\d|lph|lepcsohaz|epulet|ep(?!\\p{L}))|\\/[oc](?!\\p{L}))";
/** Поштовий індекс, схожий на номер будинку. */
const POSTCODE: Readonly<Record<string, RegExp>> = { PL: /^\d{2}-\d{3}(?!\d)/, PT: /^\d{4}-\d{3}(?!\d)/ };

interface Rules {
  /** Квартира, поверх чи корпус із явним словом — від заданої позиції (y) і будь-де в рядку. */
  item: RegExp;
  itemAnywhere: RegExp;
  afterHouse: RegExp;
  /** Номер ПІСЛЯ вулиці: «12a», «12-14», «12/3/4», «12-II», «12 a», «5/A». */
  house: RegExp;
  /** «3. Etage», «3 sal»: число — поверх, а не будинок. */
  floorAfterNumber: RegExp;
  floorWord: RegExp;
  numberWordEnd: RegExp;
  /** Останнє слово перед числом, після якого число — не номер будинку; unitWordEnd — точно квартира чи поверх. */
  notBeforeHouse: RegExp;
  unitWordEnd: RegExp;
  /** «2e Kerkstraat», «1. Straße», «5th Avenue» на початку і «56th St», «8e Avenue» будь-де (але не «3rd Floor»). */
  ordinalStart: RegExp;
  ordinalAnywhere: RegExp;
}

const rulesCache = new Map<string, Rules>();

function rulesFor(countryCode: string): Rules {
  // Без власного словника правила однакові (GB, US, …) — один запис, хоч який код країни прийшов.
  const country = countryCode in LOCAL ? countryCode : "";
  const known = rulesCache.get(country);
  if (known) return known;
  const [localUnit, localFloor] = LOCAL[country] ?? ["", ""];
  const unit = [UNIT, localUnit].filter(Boolean).join("|");
  const floor = [FLOOR, localFloor].filter(Boolean).join("|");
  // «4B», «3 B», «B12», «2/1», «3/B», «A-200», «B», «III».
  const value =
    `(?:(?:\\p{L}{1,2}-)?\\p{L}{0,2}\\d{1,4}(?!\\d)(?:${SPACED_LETTER}|\\p{L}{0,2})(?:[-/](?:\\p{L}?\\d{1,4}\\p{L}?|\\p{L}))?|\\p{L}|[IVX]{1,4})(?![\\p{L}\\d])`;
  const numbered = "(?:(?:(?:no|nr|num|number|n\\.?\\s?[º°])\\s?[.:]?|[cn]\\.|[№#])\\s?)?";
  const ordinal = "(?:\\.|st|nd|rd|th|e|os|ος|\\s?(?:er|ere|eme|[ºª°]))?";
  const item =
    `(?:${unit}|${floor}|${BLOCK})(?!\\p{L})\\.?\\s?${numbered}${value}` +
    `|(?:\\d{1,2}${ordinal}|[IVX]{1,4}\\.?)\\s?(?:${floor})(?!\\p{L})\\.?|#\\s?${value}|(?:${PLACE})(?!\\p{L})\\.?`;
  const closeLetter = country === "PL" ? "(?!m\\.?\\s?\\d)\\p{L}(?!\\p{L})" : country === "FI" ? "\\p{L}(?!\\p{L}|\\s?\\d)" : "\\p{L}(?!\\p{L}|\\/[oc](?!\\p{L}))";
  const letter = `(?:${closeLetter}|${SPACED_LETTER})?`;
  const notFloor = `(?!\\d|\\s?[ºª°]${country === "HU" ? "" : "|\\.\\s?\\p{L}"}|(?:\\.|st|nd|rd|th|er|eme|e)?\\s?(?:${floor})(?!\\p{L}))`;
  const localNumber = LOCAL_NUMBER_WORD[country];
  const rules: Rules = {
    item: new RegExp(item, "iuy"),
    itemAnywhere: new RegExp(`(?<![\\p{L}\\d])(?:${item})|(?<=,\\s?)(?:${SIDE})(?=$|\\s?[,)])${country === "FR" ? "|(?<!\\d)\\d{1,2}(?:er|eme|e)(?=$|[\\s,]+(?:gauche|droite|face))" : ""}`, "iu"),
    afterHouse: new RegExp(`${AFTER_HOUSE[country] ? `${AFTER_HOUSE[country]}|` : ""}(?:${SIDE})(?!\\p{L})\\.?`, "iuy"),
    house: new RegExp(
      `^(?!0+(?!\\d))\\d{1,4}(?!\\d|\\s?[ºª°])${letter}` +
        `(?:\\s?[-/]\\s?(?:\\d{1,4}${notFloor}${letter}|(?!(?:${unit}|${floor}|${BLOCK}|${SIDE})(?!\\p{L}))\\p{L}{1,3}\\d{0,3}(?![\\p{L}\\d]|\\.?\\s?(?:${country === "FI" ? "\\d" : "lph|lepcsohaz|epulet"}))))*${FRACTION}${BIS}?`,
      "iu",
    ),
    floorAfterNumber: new RegExp(`^(?:\\.\\s?|\\s?)(?:${floor}|${FLOOR_SIDE})(?!\\p{L}|\\.?\\s?\\p{L}?\\d|\\s(?:terra|rialzato))|^\\.\\s?(?:${floor}|${FLOOR_SIDE})(?!\\p{L})`, "iu"),
    floorWord: new RegExp(`^(?:${floor})(?!\\p{L})`, "iu"),
    numberWordEnd: new RegExp(`(?:^|[\\s,])(?:${NUMBER_WORD}${localNumber ? `|${localNumber}` : ""})\\s?[.:]?\\s*$|№\\s*$`, "iu"),
    unitWordEnd: new RegExp(`(?<!\\p{L})(?:${unit}|${floor}|${FLOOR_SIDE})\\.?$`, "iu"),
    notBeforeHouse: new RegExp(`(?<!\\p{L})(?:${unit}|${floor}|${BLOCK}|${ARTICLE}|${NUMBERED_ROAD}|${FLOOR_SIDE}|fszt|fsz|mfszt|foldszint)\\.?$`, "iu"),
    ordinalStart:
      country === "HU"
        ? /(?!)/gu
        : new RegExp(
            `^\\d{1,3}(?:st|nd|rd|th|er|re|eme|e|de|ste|-?e?go|-?ej|is|ης|[ºª°]|:[ae])(?=\\s(?!(?:${floor}|${unit})(?!\\p{L}))\\p{L}{2,})|^\\d{1,3}\\.(?=\\s?(?!(?:${floor}|${unit}|${BLOCK})(?!\\p{L}))\\p{L}{2,})`,
            "giu",
          ),
    ordinalAnywhere: new RegExp(`(?<![\\p{L}\\d])\\d{1,3}(?:st|nd|rd|th|er|re|eme|e)(?=\\s(?!(?:${floor})(?!\\p{L}))\\p{L})`, "giu"),
  };
  rulesCache.set(country, rules);
  return rules;
}

// --- Рядок ---

/** Країни, де слово вулиці закінчує її назву («Hauptstraße», «Fő utca»). */
const STREET_WORD_LAST: ReadonlySet<string> = new Set(["DE", "AT", "CH", "LU", "NL", "BE", "SE", "NO", "DK", "FI", "HU", "EE", "LV", "LT"]);
/** «Hauptstrasse Appartment 3», «Fő utca lakás 3»: число стоїть після ще одного слова — це не номер будинку (сторони світу — виняток: «Bahnhofstraße Süd 5»). */
const WORD_AFTER_STREET =
  /(?:\p{L}(?:strasse|straße|str|weg|platz|gasse|allee|ring|damm|ufer|straat|laan|gracht|kade|plein|singel|gatan|gata|vagen|veien|vei|vegen|veg|vej|gade|torget|plads|tie|katu|kuja|polku)|(?<!\p{L})(?:utca|utja|korut|krt|setany|iela|gatve|tanav|tn|mnt|puiestee))(?!\p{L})\.?\s(?!(?:nord|sud|sued|ost|west|noord|zuid|oost|norra|sodra|ostra|vastra|[nosw])\.?$)\p{L}/iu;

const WORD = /\p{L}{2,}/u;
const GENERIC_WORDS = new RegExp(`(?<!\\p{L})(?:${GENERIC}|${ARTICLE}|${BLOCK})(?!\\p{L})`, "giu");
const ARTICLE_LAST = new RegExp(`(?:^|\\s)(?:${ARTICLE})\\s$`, "iu");
/** «12 Avenue SW»: назви вулиці немає, число — номер самої вулиці. */
const ONLY_GENERIC = new RegExp(`^(?:${GENERIC})\\.?(?:\\s(?:[ns]?[ew]|[ns]|north|south|east|west|nord|sud|est|ouest)\\.?)?$`, "iu");
const NUMBERED_NAME = new RegExp(`^(?:${GENERIC})\\.?\\s\\d{1,3}$`, "iu");
/** «Dlouhá, Praha 1», «Wien 10»: число після такого міста — його район («Rue de Lyon 12» — вулиця; у селах «Kozy 12» — будинок). */
const CITY_WITH_DISTRICTS = /(?<!\p{L})(?:praha|brno|plzen|ostrava|bratislava|kosice|wien|budapest|zurich|geneve|genf|basel|bern|lausanne|bucuresti|paris|lyon|marseille|dublin)$/iu;
const BLOCK_START = new RegExp(`^(?:${BLOCK})(?!\\p{L})`, "iu");
const NUMBER_WORD_START = new RegExp(`^(?:(?:${NUMBER_WORD})\\s?[.:]?|[№#])\\s?(?=\\d)`, "iu");
const UNIT_WORD = new RegExp(`(?<!\\p{L})(?:${UNIT}|${FLOOR})(?!\\p{L})|^c\\/o\\s`, "iu");
const FRENCH_STREET = /^(?:rue|avenue|av|boulevard|bd|place|chemin|route|impasse|allee|quai|cours|square|passage)(?!\p{L})/iu;
/** «123 Main St 4B» (US, CA): число без підпису одразу після слова вулиці — квартира. */
const BARE_UNIT = /^(.*\p{L}\s(?:street|st|avenue|ave|road|rd|lane|ln|drive|dr|boulevard|blvd|court|ct|place|pl|way|terrace)\.?),?\s(\d{1,4}\p{L}?)$/iu;
/** «Oak House High Street»: назва будинку перед вулицею — число на початку може бути квартирою. */
const HOUSE_NAME_INSIDE = /\p{L}\s(?:house|court(?!\shouse)|apartments?|flats|mansions|buildings?)\s\p{L}[\p{L}'’.-]*\s/iu;

/** Невидимі символи (зокрема межа Shopify) у поля перевізника не потрапляють; різні тире — один дефіс. */
const clean = (s: string) => s.normalize("NFC").replace(/\p{Cf}/gu, "").replace(/[\u2010-\u2015\u2212]/g, "-").replace(/\\/g, "/").replace(/\s+/g, " ").trim();

/** Літери без діакритики. Довжина та сама, тож позиції збігаються з рядком покупця. */
const fold = (s: string) => s.replace(/[\u00C0-\u024F\u0370-\u03FF\u1E00-\u1FFF]/g, (c) => ({ ł: "l", Ł: "L", ø: "o", Ø: "O", đ: "d", Đ: "D" })[c] ?? c.normalize("NFD")[0]!);

/** Ховає цифри, які належать назві вулиці (літера «q» — тієї самої довжини). */
const hide = (text: string, ...patterns: RegExp[]) => patterns.reduce((s, p) => s.replace(p, (m) => m.replace(/\d/g, "q")), text);

/** Числа в назвах вулиць країн із порядком «вулиця номер» і Франції. */
const hideNames = (folded: string, country: string, r: Rules) =>
  hide(folded, country === "HU" ? HUNGARIAN_NAME : DATE, r.ordinalStart, NUMBER_IN_NAME, ...(country === "PL" ? [POLISH_NAME] : []), ...(country === "DE" ? [MANNHEIM] : []));

const trimEdges = (s: string) => s.replace(/^[\s,;:/.)-]+|[\s,;:/(-]+$/g, "");
/** «12 - 14» → «12-14», «7 B» → «7B» (окрім I, l та O: «12I» легко прочитати як «121»). */
const tidyNumber = (s: string) => s.replace(/\s*([-/])\s*/g, "$1").replace(/(\d)\s(?![IlO])(\p{L})(?!\p{L})/gu, "$1$2").trim();

const skipSeparators = (text: string, from: number) => from + /^[\s,;()/.-]*/.exec(text.slice(from))![0].length;

function endOf(re: RegExp, text: string, from: number): number {
  re.lastIndex = from;
  return from + (re.exec(text)?.[0].length ?? 0);
}

function partsOf(street: string, building: string, unit: string): StreetParts {
  const rest = trimEdges(unit.replace(/[()]/g, " ").replace(/\s+/g, " "));
  // «Flat 3 (12 High Street)»: друга дужка без першої.
  return { street: trimEdges(street.replace(/^([^(]*)\)/, "$1")), building: tidyNumber(building), ...(rest ? { unit: rest } : {}) };
}

/** Чи пояснене все після номера будинку: квартири, поверхи, а після коми — текст без цифр («, Musterdorf», «c/o Muster»). */
function restIsClear(rest: string, r: Rules, streetKnown: boolean): boolean {
  if (r.floorAfterNumber.test(rest)) return false;
  for (let at = 0; ; ) {
    const next = skipSeparators(rest, at);
    if (next >= rest.length) return true;
    const end = Math.max(endOf(r.afterHouse, rest, next), endOf(r.item, rest, next));
    if (end === next) {
      const free = rest.slice(next);
      const apart = /[,;(]|\s-\s|\/\//.test(rest.slice(at, next)) || /^c\/o\s/i.test(free);
      return apart && WORD.test(free) && !/\d/.test(free) && !r.floorWord.test(free) && (streetKnown || !STREET_WORD.test(free));
    }
    // «Bloque 3» після номера: без слова вулиці перше число може бути номером кварталу («ж.к. Младост 1, бл. 12»).
    if (!streetKnown && BLOCK_START.test(rest.slice(next, end))) return false;
    at = end;
  }
}

/**
 * Останнє слово перед числом: "label" — квартира, корпус, артикль чи номер дороги («Via Roma scala 5», «Haus 5»), тож число — не
 * номер будинку; "name" — те саме слово, але як назва вулиці («Via della Scala 5», «Plaza de la Villa 5»).
 */
function wordBeforeNumber(street: string, r: Rules): "label" | "name" | null {
  const word = r.notBeforeHouse.exec(street);
  if (!word) return null;
  const head = street.slice(0, word.index);
  const alone = ARTICLE_LAST.test(head) || (STREET_WORD.test(head) && !WORD.test(head.replace(GENERIC_WORDS, " ")));
  return alone && /^\p{L}{4,}$/u.test(word[0]) && !r.floorWord.test(word[0]) && !ARTICLE_LAST.test(` ${word[0]} `) ? "name" : "label";
}

/** «вулиця номер [квартира]»; usual = false — порядок незвичний для країни, потрібне слово вулиці. */
function streetThenNumber(text: string, folded: string, country: string, usual: boolean): StreetParts | null {
  const r = rulesFor(country);
  const english = ENGLISH.has(country);
  const line = english ? hide(folded, r.ordinalStart, ROAD_NUMBER) : hideNames(folded, country, r);
  const from = line.search(/\d/);
  // Число, приклеєне до літери чи дефіса («N-340»), — не номер будинку, хіба що до слова вулиці («Hauptstr.12», «Kerkstraat12»).
  const head = line.slice(0, Math.max(from, 0));
  const marked = r.numberWordEnd.exec(head);
  if (!marked && !/[\s,.:;(]$/.test(head) && !STREET_WORD.test(/\p{L}{4,}$/u.exec(head)?.[0] ?? "")) return null;
  const street = head.slice(0, marked?.index).replace(/[\s,;:(-]+$/, "");
  const streetKnown = english ? ENGLISH_STREET.test(street) : STREET_WORD.test(street);
  const before = wordBeforeNumber(street, r);
  const named = before === "name" || WORD.test(street.replace(GENERIC_WORDS, " ")) || /(?<!\p{L})\p{L}?\s?q+\.?(?:\s|$)/u.test(street);
  // «…, № 12»: людина сама позначила номер після коми — сумніви щодо назви вулиці відпадають (але «Flat, № 3» — квартира).
  const explicit = marked !== null && (marked[0].startsWith(",") || /,\s*$/.test(head.slice(0, marked.index)));
  if (!named || (explicit ? r.unitWordEnd.test(street) : before === "label" || (!usual && !streetKnown))) return null;
  if (!marked && STREET_WORD_LAST.has(country) && WORD_AFTER_STREET.test(street)) return null;
  const lastPart = street.slice(street.lastIndexOf(",") + 1);
  if (!marked && CITY_WITH_DISTRICTS.test(lastPart) && !STREET_WORD.test(lastPart) && lastPart.replace(GENERIC_WORDS, "") === lastPart) return null;
  // «Calle Mayor, Edificio Sol 5»: число стоїть біля назви будинку, а не біля вулиці.
  if (!marked && STREET_WORD.test(street.slice(0, Math.max(street.lastIndexOf(","), 0)))) return null;
  const house = r.house.exec(line.slice(from))?.[0];
  if (!house || (!marked && POSTCODE[country]?.test(house))) return null;
  if (/^\d{4}/.test(house) && !streetKnown && !marked && !LONG_NUMBERS.has(country)) return null;
  const end = from + house.length;
  return restIsClear(line.slice(end), r, streetKnown || marked !== null) ? partsOf(text.slice(0, street.length), text.slice(from, end), text.slice(end)) : null;
}

/** «K Street NW», «B Avenue, Apt 3» — вулиця з літерою замість назви; «Avenue du Parc», «St Johns Road», «Avenue Road» — справжня назва. */
const LETTER_STREET = new RegExp(
  `^(?:street|st|avenue|ave|road|rd)(?!\\p{L})\\.?(?=[\\s,]*(?:$|[(#\\d]|(?:[ns][ew]?|[ew]|north|south|east|west|${UNIT}|${FLOOR}|${BLOCK}|${PLACE}|${SIDE})(?!\\p{L})))`,
  "iu",
);

/** Окрема літера після номера: «12 B rue …» — частина номера, «1234 W 56th St», «600 K Street» — частина вулиці, інакше — сумнів. */
function letterAfterNumber(rest: string, country: string): "number" | "street" | null {
  const [, letter, separator] = /^(\p{L})(\s?,\s?|\.?\s)/u.exec(rest) ?? [];
  if (!letter || !separator) return "street";
  const next = rest.slice(letter.length + separator.length);
  const compass = /[nsew]/i.test(letter);
  const streetNext = LETTER_STREET.test(next);
  if (NORTH_AMERICA.has(country)) {
    if (separator.includes(",")) return null;
    // «123 J F Kennedy Dr» — ініціали.
    if (compass || streetNext || /^\p{L}\.?\s/u.test(next)) return "street";
    return FRENCH_STREET.test(next) && !/^(?:place|square)/i.test(next) ? "number" : null;
  }
  if (streetNext || !/^\p{L}[\p{L}'’]/u.test(next)) return null;
  if (separator.includes(",") || FRENCH_STREET.test(next)) return "number";
  if (ENGLISH.has(country)) return compass ? null : "number";
  // У Франції «R» — ще й скорочення «rue».
  return NUMBER_FIRST.has(country) ? (/[a-h]/i.test(letter) ? "number" : /r/i.test(letter) ? "street" : null) : null;
}

/** «номер вулиця [квартира]»; usual — як у streetThenNumber. */
function numberThenStreet(text: string, folded: string, country: string, usual: boolean): StreetParts | null {
  const r = rulesFor(country);
  const english = ENGLISH.has(country);
  const line = english ? folded : hideNames(folded, country, r);
  const from = NUMBER_WORD_START.exec(line)?.[0].length ?? 0;
  const number = HOUSE_BEFORE.exec(line.slice(from))?.[0];
  if (!number) return null;
  let at = skipSeparators(line, from + number.length);
  let building = number;
  if (/\d$/.test(number)) {
    const letter = letterAfterNumber(line.slice(at), country);
    if (letter === null) return null;
    if (letter === "number") {
      building += text[at]!;
      at = skipSeparators(line, at + 1);
    }
  }
  const named = NORTH_AMERICA.has(country) ? hide(line.slice(at), NUMBERED_STREET, ROAD_NUMBER) : english ? line.slice(at) : hide(line.slice(at), ROAD_NUMBER);
  const rest = hide(named, r.ordinalAnywhere);
  const streetKnown = STREET_WORD.test(rest) || named !== line.slice(at);
  // Довге число без слова вулиці — індекс («75001 Paris», «2000 Sydney», «90210 Beverly Hills»).
  const digits = /^\d+/.exec(building)![0].length;
  if (digits > (english ? 6 : usual ? 4 : 3)) return null;
  if (!streetKnown && (!usual || digits > (LONG_NUMBERS.has(country) ? 4 : 3))) return null;
  const bare = NORTH_AMERICA.has(country) ? BARE_UNIT.exec(rest) : null;
  // «5 Main St 5»: номер повторено чи це квартира 5 — невідомо (а рівні значення в різних полях Nova Post відхиляє).
  if (bare && bare[2] === building) return null;
  const unitAt = bare ? bare[1]!.length : (r.itemAnywhere.exec(rest)?.index ?? rest.length);
  const street = trimEdges(rest.slice(0, unitAt));
  const [first, ...later] = street.split(",").map((part) => part.trim());
  if (/\d/.test(street) || !WORD.test(street) || ONLY_GENERIC.test(first!)) return null;
  // «12 Oak House, High Street»: число стоїть біля назви будинку, а не біля вулиці, — може бути квартирою.
  const isStreet = (part: string) => (english ? ENGLISH_STREET : STREET_WORD).test(part);
  if (!isStreet(first!) && later.some(isStreet)) return null;
  if ((country === "GB" || country === "IE") && isStreet(first!) && HOUSE_NAME_INSIDE.test(first!)) return null;
  // Після квартири кожне число теж має бути підписане.
  let tail = bare ? "" : rest.slice(unitAt);
  for (let m = r.itemAnywhere.exec(tail); m; m = r.itemAnywhere.exec(tail)) tail = `${tail.slice(0, m.index)}, ${tail.slice(m.index + m[0].length)}`;
  return /\d/.test(tail) ? null : partsOf(text.slice(at, at + unitAt), building, text.slice(at + unitAt));
}

/** «Rose Cottage, Mill Lane» (GB, IE): у документації Nova Post building — «the building number or name». */
function namedBuilding(text: string, folded: string, country: string): StreetParts | null {
  if (country !== "GB" && country !== "IE") return null;
  const [name, street, ...more] = folded.split(",").map((part) => part.trim());
  if (!name || !street || more.length > 0 || !WORD.test(name) || !ENGLISH_STREET.test(street) || ENGLISH_STREET.test(name) || UNIT_WORD.test(name)) return null;
  const comma = folded.indexOf(",");
  return partsOf(text.slice(comma + 1), text.slice(0, comma), "");
}

/** Окремі поля Shopify Checkout «вулиця» + «номер»; undefined — межі в рядку немає. */
function fromCheckoutFields(raw: string, country: string): StreetParts | null | undefined {
  const border = raw.indexOf(FIELD_BORDER);
  const [street, number] = [clean(raw.slice(0, Math.max(border, 0))), clean(raw.slice(border + 1))];
  if (border < 0 || !street || !number) return undefined;
  const r = rulesFor(country);
  const line = fold(number);
  const from = NUMBER_WORD_START.exec(line)?.[0].length ?? 0;
  const house = r.house.exec(line.slice(from))?.[0];
  const rest = line.slice(from + (house?.length ?? 0));
  if (!house || /^[ºª°\d\p{L}]/u.test(rest) || r.floorAfterNumber.test(rest)) return null;
  // Той самий номер ще раз у полі вулиці прибираємо; інше число там — неясно, де будинок, а де квартира.
  const own = house.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const name = street.replace(new RegExp(`^${own}[\\s,]+|[\\s,]+${own}$`, "iu"), "");
  const unclear = hideNames(fold(name), country, r).replace(/\p{L}-?\d+/gu, " ");
  if (!/\p{L}/u.test(name) || (/\d/.test(unclear) && !NUMBERED_NAME.test(unclear))) return null;
  return partsOf(name, number.slice(from, from + house.length), number.slice(from + house.length));
}

/** Правописні звичаї, які легше звести до загального вигляду (довжина рядка не змінюється). */
function localForm(line: string, country: string): string {
  // «Unit 3/12 Smith St», у Канаді — «Unit 3-12 Smith St»: квартира 3, будинок 12.
  if (country === "AU" || country === "NZ") return line.replace(/^(?:unit|flat|apt|apartment|suite|shop|level|u)\s?\d+\p{L}?\s?\/(?=\s?\d)/iu, (m) => `${m.slice(0, -1)},`);
  if (country === "CA") return line.replace(/^(?:unit|apt|apartment|suite|app)\.?\s?\d+\p{L}?-(?=\d)/iu, (m) => `${m.slice(0, -1)},`);
  return line;
}

export function splitStreetAndBuilding(address1: string | null | undefined, countryCode?: string | null): StreetParts | null {
  const raw = address1 ?? "";
  const country = (countryCode ?? "").trim().toUpperCase();
  const fields = fromCheckoutFields(raw, country);
  if (fields !== undefined) return fields;
  // «Fő utca 12. szám» — угорське «номер» стоїть після числа.
  const text = clean(country === "HU" ? raw.replace(/(?<=\d)\.?\s?sz(?:ám)?(?!\p{L})\.?/giu, ". ") : raw);
  if (text.length > 300 || !/\p{L}/u.test(text)) return null;
  const folded = localForm(fold(text), country);
  if (NO_BUILDING.test(folded) || (country !== "BE" && BOX.test(folded)) || (country === "FI" && /^pl\s?\d/i.test(folded))) return null;
  const numberFirst = NUMBER_FIRST.has(country);
  const r = rulesFor(country);
  // Перед номером: «Flat 3, 12 High Street», «Whg. 3, Hauptstr. 12», «c/o Muster, …»; у країнах «номер вулиця» — ще й назва
  // будинку чи компанії до коми («Oak House, 12 High Street»).
  let labelled = 0;
  let at = 0;
  for (;;) {
    const careOf = /^c\/o\s[^\d,]{2,60}(?=,)/i.exec(folded.slice(at))?.[0].length ?? 0;
    const end = Math.max(endOf(r.item, folded, at), at + careOf);
    const next = skipSeparators(folded, end);
    if (end > at && next > end && next < folded.length && (numberFirst || /[,;/]|\s-\s/.test(folded.slice(end, next)))) {
      at = next;
      labelled = at;
      continue;
    }
    const name = numberFirst ? /^[^\d,]*\p{L}{2,}[^\d,]*(?:,\s?|\s-\s)(?=.*\d)/u.exec(folded.slice(at)) : null;
    if (!name) break;
    // «Flat, No 3, High Street»: число — квартира, а будинку в рядку немає.
    if (r.unitWordEnd.test(trimEdges(name[0]).replace(/\s-$/, ""))) return null;
    at += name[0].length;
  }
  const attempt = (from: number): StreetParts | null => {
    const [t, f] = [text.slice(from), folded.slice(from)];
    let parts: StreetParts | null;
    if (!/\d/.test(f)) parts = namedBuilding(t, f, country);
    else if (numberFirst) parts = numberThenStreet(t, f, country, true) ?? streetThenNumber(t, f, country, false);
    else parts = streetThenNumber(t, f, country, true) ?? numberThenStreet(t, f, country, !STREET_FIRST.has(country));
    if (!parts || from === 0) return parts;
    // «Haus 12, Zi. 3»: після відрізаної квартири чи корпусу має лишитися справжня вулиця.
    if (!numberFirst && /\d/.test(folded.slice(0, from)) && !STREET_WORD.test(fold(parts.street))) return null;
    // «High Street, 12 Kensington»: назва перед комою — сама вулиця, а після номера вулиці немає.
    if (from > labelled && STREET_WORD.test(folded.slice(labelled, from)) && !STREET_WORD.test(fold(parts.street))) return null;
    return { ...parts, unit: [trimEdges(text.slice(0, from)), parts.unit].filter(Boolean).join(", ") };
  };
  return attempt(at) ?? (labelled < at ? attempt(labelled) : null) ?? (folded.startsWith("#") ? attempt(0) : null);
}

/** Лише номер будинку: «12», «12A», «12 b». */
const BARE_NUMBER = /^\d{1,5}\s?\p{L}?$/u;
const NUMBER_AND_GENERIC = new RegExp(`^\\d{1,5}\\s?\\p{L}?[\\s,]+(?:${GENERIC})\\.?$`, "iu");
/** Квартира, корпус чи назва будинку — не вулиця: число поруч може бути номером квартири. */
const NOT_A_STREET = new RegExp(`(?<!\\p{L})(?:${UNIT}|${FLOOR}|${BLOCK}|${PLACE}|c\\/o)(?!\\p{L})`, "iu");

/**
 * Рядок 1 → вулиця й номер; якщо його самого не досить, а покупець лише розніс їх по двох рядках («12» + «High Street»,
 * «Storgade» + «12», «5 rue» + «du Moulin»), рядки читаються разом. usesLine2 — рядок 2 уже в адресі, у примітку він не
 * потрібен. Усе інше (у другому рядку і слова, і числа; квартира; назва будинку) — як і раніше, null: вирішує людина.
 */
export function splitAddressLines(
  address1: string | null | undefined,
  address2: string | null | undefined,
  countryCode?: string | null,
): (StreetParts & { usesLine2: boolean }) | null {
  const alone = splitStreetAndBuilding(address1, countryCode);
  if (alone) return { ...alone, usesLine2: false };
  const country = (countryCode ?? "").trim().toUpperCase();
  const [one, two] = [clean(address1 ?? ""), clean(address2 ?? "")];
  if (!one || !two) return null;
  const numberFirst = NUMBER_FIRST.has(country);
  const isStreet = (line: string) => !/\d/.test(line) && /\p{L}{3}/u.test(line) && !NOT_A_STREET.test(fold(line));
  let joined: string;
  let number: string;
  if (BARE_NUMBER.test(one) && isStreet(two)) [number, joined] = [one, numberFirst ? `${one} ${two}` : `${two} ${one}`];
  // «Oak House» + «12» у країнах «номер вулиця» — радше квартира: приймаємо лише справжню вулицю.
  else if (BARE_NUMBER.test(two) && isStreet(one) && (!numberFirst || STREET_WORD.test(fold(one)))) [number, joined] = [two, numberFirst ? `${two} ${one}` : `${one} ${two}`];
  else if (numberFirst && NUMBER_AND_GENERIC.test(fold(one)) && isStreet(two)) [number, joined] = [/^\d+\s?\p{L}?(?=[\s,])/u.exec(one)?.[0] ?? "", `${one} ${two}`];
  else return null;
  const parts = splitStreetAndBuilding(joined, countryCode);
  const same = (v: string) => v.replace(/\s/g, "").toLowerCase();
  return parts && !parts.unit && same(parts.building) === same(number) ? { ...parts, usesLine2: true } : null;
}
