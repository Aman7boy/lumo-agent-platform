/**
 * Telegram interface localisation.
 *
 * English, Amharic, Afaan Oromoo and Tigrinya are supported. The dictionary is
 * extensible: add a language code to TELEGRAM_LANGUAGES and a matching column
 * in TELEGRAM_STRINGS. Missing strings always fall back to English, so a new
 * language can be added in steps without breaking the bot.
 */

export const TELEGRAM_LANGUAGES = ['en', 'am', 'om', 'ti'] as const;
export type TelegramLanguage = (typeof TELEGRAM_LANGUAGES)[number];

export const TELEGRAM_LANGUAGE_LABELS: Record<TelegramLanguage, string> = {
  en: 'English',
  am: 'አማርኛ',
  om: 'Afaan Oromoo',
  ti: 'ትግርኛ',
};

const STRINGS: Record<string, Record<TelegramLanguage, string>> = {
  'menu.choose': {
    en: 'Choose an option.',
    am: 'አንድ አማራጭ ይምረጡ።',
    om: 'Filannoo tokko filadhu.',
    ti: 'ሓደ ኣማራጺ ምረጽ።',
  },
  'menu.signedIn': {
    en: 'Signed in as {name}{role}.',
    am: 'በ{name}{role} ገብተዋል።',
    om: 'Akka {name}{role} seenameera.',
    ti: 'ከም {name}{role} ኣትዩ ኣሎ።',
  },
  'menu.publicAccess': {
    en: 'You are using public access. Only public options are available.',
    am: 'ይህን የህዝብ መዳረሻ በመጠቀም ላይ ነው። የህዝብ አማራጮች ብቻ ይገኛሉ።',
    om: 'Miroo uummataa fayyadamaa jirta. Filannoonni uummataa qofa ni argamu.',
    ti: 'ናይ ህዝቢ ተጠቃሚ ኢኻ። ናይ ህዝቢ ኣማራጺታት ጥራይ ኣለዉ።',
  },
  'link.notLinked': {
    en: 'This Telegram account is not linked to a Lumo account. Open the workspace, choose Integrations → Telegram and create a one-time link.',
    am: 'ይህ የቴሌግራም መለያ ከሉሞ መለያ ጋር አልተገናኘም። በዌብሳይቱ Integrations → Telegram ውስጥ አንድ ጊዜ የሚያገለግል ማገናኛ ይፍጠሩ።',
    om: 'Herrega Telegram kun herrega Lumo waliin hin hidhamne. Marsariitii irratti Integrations → Telegram filadhuutii liinkii al tokkoo uumi.',
    ti: 'እዚ ሕሳብ ቴለግራም ምስ ሕሳብ ሉሞ ኣይተሓሓዘን። ኣብቲ መርበብ Integrations → Telegram ኣትዩ ሓደ ግዜ ዝጥቀመሉ መራኸቢ ፍጠር።',
  },
  'agent.none': {
    en: 'No AI agent is assigned to this bot. Ask a workspace administrator to assign one.',
    am: 'ለዚህ ቦት ምንም የAI ኤጀንት አልተመደበም። የስራ ቦታ አስተዳዳሪውን ያነጋግሩ።',
    om: 'Bo’f kanaaf agent AI hin ramadamne. Bulchaa iddoo hojii gaafadhu.',
    ti: 'ንዚ ቦት ኤጀንት AI ኣይተመደበን። ናይ ቦታ ስራሕ ኣስተዳዳሪ ርኸብ።',
  },
  'agent.noReply': {
    en: 'I could not produce a reply.',
    am: 'ምላሽ ማዘጋጀት አልቻልኩም።',
    om: 'Deebii qopheessuu hin dandeenye.',
    ti: 'መልሲ ኣዳልየ ኣይከኣልኩን።',
  },
  'access.suspended': {
    en: 'Your Telegram access is suspended. Contact a workspace administrator.',
    am: 'የቴሌግራም መዳረሻዎ ታግዷል። የስራ ቦታ አስተዳዳሪውን ያነጋግሩ።',
    om: 'Eeyyamni Telegram kee dhaabbateera. Bulchaa iddoo hojii qunnami.',
    ti: 'ፍቓድ ቴለግራምካ ተዓጽዩ ኣሎ። ናይ ቦታ ስራሕ ኣስተዳዳሪ ርኸብ።',
  },
  'access.denied': {
    en: 'Your workspace role does not allow this action.',
    am: 'የስራ ቦታ ሚናዎ ይህን ተግባር አይፈቅድም።',
    om: 'Gaheen iddoo hojii kee gocha kana hin hayyamu.',
    ti: 'ሚእና ቦታ ስራሕካ ነዚ ተግባር ኣይፈቕድን።',
  },
  'access.rateLimited': {
    en: 'You are sending messages too quickly. Try again in a minute.',
    am: 'መልእክቶችን በጣም በፍጥነት እየላኩ ነው። ከአንድ ደቂቃ በኋላ እንደገና ይሞክሩ።',
    om: 'Ergaa baay’ee saffisaan ergaa jirta. Daqiiqaa tokko booda irra deebi’i.',
    ti: 'መልእኽትታት ብኣዝዩ ቅልጡፍ ትሰድድ ኣሎኻ። ድሕሪ ሓደ ደቒቕ እንደገና ፈትን።',
  },
  'access.workspaceUnavailable': {
    en: 'This workspace is not active right now. Contact a workspace administrator.',
    am: 'ይህ የስራ ቦታ አሁን ንቁ አይደለም። የስራ ቦታ አስተዳዳሪውን ያነጋግሩ።',
    om: 'Iddoon hojii kun yeroo ammaa hin hojjetu. Bulchaa iddoo hojii qunnami.',
    ti: 'እዚ ቦታ ስራሕ ሕጂ ንጡፍ ኣይኮነን። ናይ ቦታ ስራሕ ኣስተዳዳሪ ርኸብ።',
  },
  'group.notEnabled': {
    en: 'This group is not enabled for the bot. A workspace administrator must allow it in Integrations → Telegram → Groups.',
    am: 'ይህ ቡድን ለቦቱ አልተፈቀደም። አስተዳዳሪው በIntegrations → Telegram → Groups ውስጥ ማጽደቅ አለበት።',
    om: 'Gareen kun bo’f kanaaf hin hayyamamne. Bulchaan iddoo hojii Integrations → Telegram → Groups keessatti hayyamuu qaba.',
    ti: 'እዚ ጉጅለ ንቦት ኣይተፈቕደሉን። ኣስተዳዳሪ ኣብ Integrations → Telegram → Groups ክፈቕዶ ኣለዎ።',
  },
  'group.linkFirst': {
    en: 'Link your Lumo account in a private chat with this bot before using it in a group.',
    am: 'በቡድን ውስጥ ከመጠቀም በፊት የሉሞ መለያዎን ከዚህ ቦት ጋር በግል መልእክት ያገናኙ።',
    om: 'Gareen keessatti fayyadamuun dura herrega Lumo kee bo’f kana waliin chat dhuunfaa keessatti hidhi.',
    ti: 'ኣብ ጉጅለ ከይትጥቀም ቅድሚያ ሕሳብ ሉሞኻ ምስዚ ቦት ብውልቂ መልእኽቲ ኣራኽብ።',
  },
  'media.unsupported': {
    en: 'This file type is not supported. Supported: PDF, DOCX, XLSX, CSV, TXT, JPG, JPEG, PNG and voice messages.',
    am: 'ይህ የፋይል ዓይነት አይደገፍም። የሚደገፉ፡ PDF፣ DOCX፣ XLSX፣ CSV፣ TXT፣ JPG፣ JPEG፣ PNG እና የድምፅ መልእክቶች።',
    om: 'Gosa faayilii kana hin deeggaru. Kan deeggaramu: PDF, DOCX, XLSX, CSV, TXT, JPG, JPEG, PNG fi ergaa sagalee.',
    ti: 'እዚ ዓይነት ፋይል ኣይድገፍን። ዝድገፉ፡ PDF፣ DOCX፣ XLSX፣ CSV፣ TXT፣ JPG፣ JPEG፣ PNG ከምኡውን መልእኽቲ ድምጺ።',
  },
  'stop.nothing': {
    en: 'There is no background task running in this chat. Send /menu to continue.',
    am: 'በዚህ ውይይት ውስጥ እየሰራ ያለ የጀርባ ተግባር የለም። ለመቀጠል /menu ይላኩ።',
    om: 'Chat kana keessatti hojii duubaa hojjechaa jiru hin jiru. Itti fufuuf /menu ergi.',
    ti: 'ኣብዚ ውይይት እዚ ኣብ ድሕሪት ዝሰርሕ ተግባር የለን። ንምቕጻል /menu ስደድ።',
  },
  'replyFallback': {
    en: 'I can read text, voice messages, photos and documents. Send /help for details.',
    am: 'ጽሑፍ፣ የድምፅ መልእክቶች፣ ፎቶዎች እና ሰነዶችን ማንበብ እችላለሁ። ዝርዝሩን ለማየት /help ይላኩ።',
    om: 'Barruu, ergaa sagalee, suuraa fi galmee dubbisuu nan danda’a. Bal’inaaf /help ergi.',
    ti: 'ጽሑፍ፣ መልእኽቲ ድምጺ፣ ፎቶታት ከምኡውን ሰነዳት ክኣንብብ እኽእል። ዝርዝሩ ንምርኣይ /help ስደድ።',
  },
  'approval.denied': {
    en: 'You do not have permission to approve this action.',
    am: 'ይህን ተግባር የማጽደቅ ፈቃድ የለዎም።',
    om: 'Gocha kana mirkaneessuuf eeyyama hin qabdu.',
    ti: 'ነዚ ተግባር ንምፍቓድ ፍቓድ የብልካን።',
  },
  'approval.alreadyHandled': {
    en: 'This approval was already handled.',
    am: 'ይህ ማጽደቅ አስቀድሞ ተከናውኗል።',
    om: 'Mirkaneessi kun dursee raawwatameera.',
    ti: 'እዚ ፍቓድ ቀድሚያ ተፈጺሙ ኣሎ።',
  },
  'approval.expired': {
    en: 'This approval has expired. Ask the agent to propose the action again.',
    am: 'ይህ ማጽደቅ ጊዜው አልፎበታል። ኤጀንቱ ተግባሩን እንደገና እንዲያቀርብ ይጠይቁ።',
    om: 'Mirkaneessi kun yeroon isaa darbeera. Agentichi gocha sana irra deebi’ee akka dhiyeessu gaafadhu.',
    ti: 'እዚ ፍቓድ ግዜኡ ሓሊፉ ኣሎ። ኤጀንቲ ነቲ ተግባር እንደገና ክቐርብ ሕተት።',
  },
};

export function normalizeTelegramLanguage(input: string | null | undefined): TelegramLanguage {
  const value = (input ?? '').trim().toLowerCase();
  if (!value) return 'en';
  if ((TELEGRAM_LANGUAGES as readonly string[]).includes(value)) return value as TelegramLanguage;
  // Telegram sends locale codes such as "am-ET" or "om_ET". Keep the base code.
  const base = value.split(/[-_]/)[0] ?? '';
  if ((TELEGRAM_LANGUAGES as readonly string[]).includes(base)) return base as TelegramLanguage;
  return 'en';
}

/** Translate one interface string. Falls back to English, then to the key. */
export function t(language: string | null | undefined, key: string, params: Record<string, string> = {}): string {
  const lang = normalizeTelegramLanguage(language);
  const template = STRINGS[key]?.[lang] ?? STRINGS[key]?.en ?? key;
  return template.replace(/\{(\w+)\}/g, (_match, name: string) => params[name] ?? '');
}
