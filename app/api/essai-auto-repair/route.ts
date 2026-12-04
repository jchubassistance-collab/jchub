import { NextRequest, NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

/**
 * Temporary route for the end-to-end test of the auto-repair on server errors (to be removed
 * after the test). Greets in the language asked for; ?boom=1 asks for a language with no greeting.
 */
type Greeting = { text: string };

const GREETINGS: Record<string, Greeting> = {
  fr: { text: 'Bonjour' },
  en: { text: 'Hello' },
};

export function GET(request: NextRequest) {
  const language = request.nextUrl.searchParams.get('boom') === '1' ? 'sw' : (request.nextUrl.searchParams.get('lang') || 'fr');
  const greeting = GREETINGS[language] ?? GREETINGS.fr;
  return NextResponse.json({ language, message: greeting.text.toUpperCase() });
}
