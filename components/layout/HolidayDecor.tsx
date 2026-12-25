'use client';

import { useEffect, useState } from 'react';
import { useLocale } from 'next-intl';
import { Snowflake, Sparkles, X } from 'lucide-react';
import { Link } from '@/i18n/navigation';
import { bilingual } from '@/i18n/copy';
import {
  confettiDay, formatCountdown, holidayDay, HOLIDAY_CONFETTI_KEY, HOLIDAY_DISMISS_KEY, HOLIDAY_SNOW_KEY, NEW_YEAR_INSTANT, NEW_YEAR_LABEL,
} from '@/lib/holiday';

/**
 * Banner, snow, gold sparkles and confetti of the end-of-year season (rules and dates:
 * lib/holiday.ts). The banner and the flakes are always in the HTML and hidden by the CSS unless
 * HOLIDAY_BOOT_SCRIPT set <html data-holiday>: the server render is the same for every visitor and
 * every day, so the CDN copy stays valid. Only the countdown and the confetti run in the browser.
 */
const copy = bilingual({
  noel: 'Joyeux Noël et belles fêtes de fin d’année ! Tous les outils JcHub restent gratuits pendant les fêtes.',
  eveBefore: 'Plus que',
  eveAfter: `avant ${NEW_YEAR_LABEL} ! Merci d’avoir fait cette année avec JcHub.`,
  eveWaiting: 'quelques heures',
  newYear: `Bonne année ${NEW_YEAR_LABEL} ! Merci de faire partie de l’aventure JcHub.`,
  cta: 'Voir les outils',
  snowOff: 'Arrêter la neige',
  snowOn: 'Faire tomber la neige',
  sparklesOff: 'Arrêter les paillettes',
  sparklesOn: 'Relancer les paillettes',
  close: 'Fermer le message des fêtes',
  region: 'Fêtes de fin d’année',
}, {
  noel: 'Merry Christmas and happy holidays! Every JcHub tool stays free throughout the season.',
  eveBefore: 'Only',
  eveAfter: `until ${NEW_YEAR_LABEL}! Thank you for spending this year with JcHub.`,
  eveWaiting: 'a few hours',
  newYear: `Happy New Year ${NEW_YEAR_LABEL}! Thank you for being part of the JcHub journey.`,
  cta: 'Browse the tools',
  snowOff: 'Stop the snow',
  snowOn: 'Let it snow',
  sparklesOff: 'Stop the sparkles',
  sparklesOn: 'Bring back the sparkles',
  close: 'Close the holiday message',
  region: 'Holiday season',
});

/** Sent by the countdown at midnight: the page switches to the new year and throws confetti. */
const NEW_YEAR_EVENT = 'jchub:new-year';

// Fixed positions, the same on the server and in the browser (no hydration mismatch).
const FLAKES = Array.from({ length: 36 }, (_, i) => ({
  left: (i * 37 + 11) % 100,
  size: 4 + ((i * 7) % 6),
  duration: 9 + ((i * 5) % 9),
  delay: -((i * 13) % 17),
  drift: ((i % 5) - 2) * 14,
  opacity: 0.45 + ((i * 3) % 5) / 10,
}));

const CONFETTI_COLORS = ['#facc15', '#f97316', '#ef4444', '#22c55e', '#3b82f6', '#a855f7', '#ffffff'];

function store(key: string, value: string | null) {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch { /* Blocked storage: the choice lasts until the next page. */ }
}

function read(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

const root = () => document.documentElement;
const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

export function HolidayBanner() {
  const locale = useLocale();
  const t = copy[locale];
  const [countdown, setCountdown] = useState<string | null>(null);

  useEffect(() => {
    if (root().getAttribute('data-holiday') !== 'reveillon') return;
    // The preview ?fetes=minuit plays the last ten seconds.
    const target = root().getAttribute('data-holiday-preview') === 'minuit' ? Date.now() + 10_000 : NEW_YEAR_INSTANT;
    let interval = 0;
    const tick = () => {
      const remaining = target - Date.now();
      if (remaining > 0) {
        setCountdown(formatCountdown(remaining, locale));
        return;
      }
      window.clearInterval(interval);
      // Midnight: the new-year banner shows even if the New Year's Eve one was closed.
      root().setAttribute('data-holiday', 'nouvel-an');
      root().removeAttribute('data-holiday-closed');
      window.dispatchEvent(new Event(NEW_YEAR_EVENT));
    };
    const first = window.setTimeout(tick, 0);
    interval = window.setInterval(tick, 1000);
    return () => { window.clearTimeout(first); window.clearInterval(interval); };
  }, [locale]);

  const close = () => {
    store(HOLIDAY_DISMISS_KEY, root().getAttribute('data-holiday'));
    root().setAttribute('data-holiday-closed', '');
  };

  const toggleAnimation = () => {
    const off = root().getAttribute('data-holiday-snow') === 'off';
    if (off) root().removeAttribute('data-holiday-snow');
    else root().setAttribute('data-holiday-snow', 'off');
    store(HOLIDAY_SNOW_KEY, off ? null : 'off');
  };

  return (
    <div className="holiday-banner" role="region" aria-label={t.region}>
      <span className="holiday-banner__text">
        <span className="holiday-banner__noel">🎄 {t.noel}</span>
        <span className="holiday-banner__reveillon">
          ⏳ {t.eveBefore} <strong className="holiday-banner__countdown">{countdown ?? t.eveWaiting}</strong> {t.eveAfter}
        </span>
        <span className="holiday-banner__new-year">🎆 {t.newYear}</span>
      </span>
      <span className="holiday-banner__actions">
        <Link href="/outils" className="holiday-banner__cta">{t.cta}</Link>
        <button type="button" onClick={toggleAnimation} className="holiday-banner__button holiday-banner__snow-toggle">
          <Snowflake aria-hidden="true" className="holiday-banner__icon-snow h-4 w-4" />
          <Sparkles aria-hidden="true" className="holiday-banner__icon-sparkles h-4 w-4" />
          <span className="holiday-banner__label holiday-banner__label--snow-off">{t.snowOff}</span>
          <span className="holiday-banner__label holiday-banner__label--snow-on">{t.snowOn}</span>
          <span className="holiday-banner__label holiday-banner__label--sparkles-off">{t.sparklesOff}</span>
          <span className="holiday-banner__label holiday-banner__label--sparkles-on">{t.sparklesOn}</span>
        </button>
        <button type="button" onClick={close} aria-label={t.close} title={t.close} className="holiday-banner__button">
          <X aria-hidden="true" className="h-4 w-4" />
        </button>
      </span>
    </div>
  );
}

/** Snow until New Year's Eve; the same flakes become gold sparkles in January (CSS). */
export function HolidaySnow() {
  return (
    <div className="holiday-snow" aria-hidden="true">
      {FLAKES.map((flake, i) => (
        <span
          key={i}
          className="holiday-snow__flake"
          style={{
            left: `${flake.left}%`,
            width: flake.size,
            height: flake.size,
            opacity: flake.opacity,
            animationDuration: `${flake.duration}s`,
            animationDelay: `${flake.delay}s`,
            ['--holiday-drift' as string]: `${flake.drift}px`,
          }}
        />
      ))}
    </div>
  );
}

type Piece = { left: number; color: string; width: number; height: number; delay: number; duration: number; drift: number; spin: number };

function makePieces(count: number): Piece[] {
  return Array.from({ length: count }, () => ({
    left: Math.random() * 100,
    color: CONFETTI_COLORS[Math.floor(Math.random() * CONFETTI_COLORS.length)],
    width: 6 + Math.random() * 6,
    height: 8 + Math.random() * 10,
    delay: Math.random() * 1.2,
    duration: 4 + Math.random() * 2.5,
    drift: (Math.random() - 0.5) * 240,
    spin: 360 + Math.random() * 720,
  }));
}

/**
 * One burst of confetti: live at midnight (countdown), or on a visitor's first visit between
 * January 1st and 3rd. Never with reduced motion; each burst lasts about seven seconds.
 */
export function HolidayConfetti() {
  const [pieces, setPieces] = useState<Piece[]>([]);

  useEffect(() => {
    let clear = 0;
    const launch = () => {
      if (reducedMotion()) return;
      setPieces(makePieces(140));
      window.clearTimeout(clear);
      clear = window.setTimeout(() => setPieces([]), 8000);
    };

    // First visit of the year (or the ?fetes=nouvel-an preview, every time).
    const start = window.setTimeout(() => {
      if (root().getAttribute('data-holiday') !== 'nouvel-an') return;
      const preview = root().getAttribute('data-holiday-preview') === 'nouvel-an';
      if (!preview && (!confettiDay(holidayDay()) || read(HOLIDAY_CONFETTI_KEY) === NEW_YEAR_LABEL)) return;
      if (!preview) store(HOLIDAY_CONFETTI_KEY, NEW_YEAR_LABEL);
      launch();
    }, 400);

    const onNewYear = () => {
      if (!root().hasAttribute('data-holiday-preview')) store(HOLIDAY_CONFETTI_KEY, NEW_YEAR_LABEL);
      launch();
    };
    window.addEventListener(NEW_YEAR_EVENT, onNewYear);
    return () => { window.clearTimeout(start); window.clearTimeout(clear); window.removeEventListener(NEW_YEAR_EVENT, onNewYear); };
  }, []);

  if (!pieces.length) return null;
  return (
    <div className="holiday-confetti" aria-hidden="true">
      {pieces.map((piece, i) => (
        <span
          key={i}
          className="holiday-confetti__piece"
          style={{
            left: `${piece.left}%`,
            width: piece.width,
            height: piece.height,
            background: piece.color,
            animationDelay: `${piece.delay}s`,
            animationDuration: `${piece.duration}s`,
            ['--confetti-drift' as string]: `${piece.drift}px`,
            ['--confetti-spin' as string]: `${piece.spin}deg`,
          }}
        />
      ))}
    </div>
  );
}
