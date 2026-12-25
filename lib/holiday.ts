/**
 * End-of-year decoration of the public site: a banner above the header, snow until New Year's Eve,
 * a live countdown on December 31, confetti at midnight and gold sparkles in early January.
 * The pages are built once and served from the CDN, so the date is read in the visitor's browser
 * by HOLIDAY_BOOT_SCRIPT (run before the first paint, like THEME_BOOT_SCRIPT): it sets
 * <html data-holiday="noel|reveillon|nouvel-an"> and the CSS shows the decoration only then.
 * Nothing shifts on load, and everything switches itself off on HOLIDAY_END without a deployment.
 * Dates are read in Brazzaville time (UTC+1 all year). After the season, this file, HolidayDecor
 * and the holiday block of globals.css can be removed.
 *
 * Preview any season with ?fetes=noel|reveillon|nouvel-an, or ?fetes=minuit for the last ten
 * seconds of the countdown, the switch to the new year and the confetti.
 */
export const HOLIDAY_START = '2026-12-20';
export const NEW_YEAR_EVE = '2026-12-31';
/** First day of the new year: the banner wishes a happy new year from then on. */
export const NEW_YEAR = '2027-01-01';
/** Confetti greet a visitor once, on a first visit before this day. */
export const CONFETTI_UNTIL = '2027-01-04';
/** First day without any decoration. */
export const HOLIDAY_END = '2027-01-07';
export const HOLIDAY_TIME_ZONE = 'Africa/Brazzaville';
/** Midnight on January 1st in Brazzaville. */
export const NEW_YEAR_INSTANT = Date.parse('2026-12-31T23:00:00Z');
export const NEW_YEAR_LABEL = '2027';

/** Holds the season the visitor closed the banner for: a new season shows it again. */
export const HOLIDAY_DISMISS_KEY = 'jchub-holiday-dismissed';
export const HOLIDAY_SNOW_KEY = 'jchub-holiday-snow';
/** Holds the year the visitor already got confetti for. */
export const HOLIDAY_CONFETTI_KEY = 'jchub-holiday-confetti';

export type HolidaySeason = 'noel' | 'reveillon' | 'nouvel-an';
export const HOLIDAY_SEASONS: HolidaySeason[] = ['noel', 'reveillon', 'nouvel-an'];

/** The season of a day written YYYY-MM-DD, or null outside the decoration period. */
export function holidaySeason(day: string): HolidaySeason | null {
  if (day < HOLIDAY_START || day >= HOLIDAY_END) return null;
  if (day < NEW_YEAR_EVE) return 'noel';
  return day < NEW_YEAR ? 'reveillon' : 'nouvel-an';
}

/** Today in Brazzaville, YYYY-MM-DD (en-CA writes dates that way). */
export function holidayDay(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: HOLIDAY_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

/** "5 h 04 min 09 s", or "2 j 5 h 04 min" (fr) / "2 d 5 h 04 min" (en) a day or more ahead. */
export function formatCountdown(ms: number, locale: string): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const days = Math.floor(total / 86_400);
  const hours = Math.floor((total % 86_400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  if (days > 0) return `${days} ${locale === 'en' ? 'd' : 'j'} ${hours} h ${pad(minutes)} min`;
  if (hours > 0) return `${hours} h ${pad(minutes)} min ${pad(seconds)} s`;
  if (minutes > 0) return `${minutes} min ${pad(seconds)} s`;
  return `${seconds} s`;
}

/** Whether a first visit on this day still gets the New Year confetti. */
export const confettiDay = (day: string) => day >= NEW_YEAR && day < CONFETTI_UNTIL;

/**
 * Same rules as holidaySeason, inlined: data-holiday is the season, data-holiday-closed is set
 * when the banner was closed for this season, data-holiday-snow="off" when the animation was
 * stopped, data-holiday-preview when the address asks for a preview (?fetes=…).
 */
export const HOLIDAY_BOOT_SCRIPT = `(function(){try{var h=document.documentElement;var p=(location.search.match(/[?&]fetes=([a-z-]+)/)||[])[1];var s;if(p==='noel'||p==='reveillon'||p==='nouvel-an'||p==='minuit'){s=p==='minuit'?'reveillon':p;h.setAttribute('data-holiday-preview',p);}else{var d=new Intl.DateTimeFormat('en-CA',{timeZone:'${HOLIDAY_TIME_ZONE}',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());if(d<'${HOLIDAY_START}'||d>='${HOLIDAY_END}')return;s=d<'${NEW_YEAR_EVE}'?'noel':d<'${NEW_YEAR}'?'reveillon':'nouvel-an';}h.setAttribute('data-holiday',s);if(p)return;try{if(localStorage.getItem('${HOLIDAY_DISMISS_KEY}')===s)h.setAttribute('data-holiday-closed','');if(localStorage.getItem('${HOLIDAY_SNOW_KEY}')==='off')h.setAttribute('data-holiday-snow','off');}catch(e){}}catch(e){}})();`;
