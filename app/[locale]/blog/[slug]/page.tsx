import { setRequestLocale } from 'next-intl/server';
import type { Metadata } from 'next';
import { ArrowLeft, Calendar, Clock, Sparkles } from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { notFound, permanentRedirect } from 'next/navigation';
import { BlogInteractions } from '@/components/blog/BlogInteractions';
import { ArticleComments } from '@/components/blog/ArticleComments';
import { TelegramJoinCard } from '@/components/TelegramJoin';
import { articleCoverPath } from '@/lib/article-cover';
import { getPublishedArticles, getPublishedArticleBySlug, getPublishedArticleSlugs, type BlogArticle } from '@/lib/blog';
import { unsplashHomeUrl } from '@/lib/photos';
import { toolPath, tools } from '@/lib/tools';
import { getPublicBaseUrl } from '@/lib/site-url';
import { languageAlternates } from '@/lib/seo';
import { categorySlug } from '@/lib/categories';
import { getPathname, Link } from '@/i18n/navigation';
import { bilingual, OG_LOCALE } from '@/i18n/copy';
import { isLocale, type Locale } from '@/i18n/routing';

type Params = Promise<{ locale: string; slug: string }>;

const copy = bilingual({
  back: 'Retour au blog',
  published: 'Publié',
  by: 'Par',
  untranslated: '',
  takeawayTitle: 'À retenir',
  takeawayText: 'Un guide pratique JcHub pour progresser avec des exemples concrets.',
  practiceTitle: 'Passe à la pratique',
  practiceText: 'Teste directement les outils liés à cet article.',
  seeTools: 'Voir les outils',
  readNext: 'À lire ensuite',
  readTime: (time: string) => `${time} de lecture`,
  photoBy: 'Photo :',
  photoOn: 'sur',
}, {
  back: 'Back to the blog',
  published: 'Published',
  by: 'By',
  untranslated: 'This article is not available in English yet, so it is shown in French.',
  takeawayTitle: 'Key takeaway',
  takeawayText: 'A practical JcHub guide to make progress with concrete examples.',
  practiceTitle: 'Put it into practice',
  practiceText: 'Try the tools related to this article right away.',
  photoBy: 'Photo by',
  photoOn: 'on',
  seeTools: 'See the tools',
  readNext: 'Read next',
  readTime: (time: string) => `${time} read`,
});

function articlePaths(article: BlogArticle): Record<Locale, string> {
  return {
    fr: getPathname({ locale: 'fr', href: { pathname: '/blog/[slug]', params: { slug: article.slugs.fr } } }),
    en: getPathname({ locale: 'en', href: { pathname: '/blog/[slug]', params: { slug: article.slugs.en } } }),
  };
}

/**
 * Links written in the French text point to French pages, with or without the /fr prefix
 * French addresses got in October 2026. They lead straight to the page in the reader's
 * language: /fr/… in French, the English version of the same tool or page in English. A tool
 * missing from the built-in catalog keeps its French slug: the English tool page redirects it
 * to its English address. Anchors, relative links, files and other sites are left as written.
 */
function localLinkResolver(locale: Locale) {
  const toolsBySlug = new Map(tools.map((tool) => [tool.slug, tool]));
  return (href: string | undefined): string | undefined => {
    const siteLink = href && ((href.startsWith('/') && !href.startsWith('//')) || /^https?:\/\/(www\.)?jchub\.dev(\/|$)/i.test(href));
    if (!href || !siteLink) return href;
    let url: URL;
    try {
      url = new URL(href, 'https://jchub.dev');
    } catch {
      return href;
    }
    if (url.pathname === '/en' || url.pathname.startsWith('/en/') || url.pathname.startsWith('/api/') || /\.[^/]+$/.test(url.pathname)) return href;
    const pathname = url.pathname.replace(/^\/fr(?=\/|$)/, '').replace(/^\/$/, '');
    const french = `/fr${pathname}${url.search}${url.hash}`;
    if (locale === 'fr') return french;
    const [, section, slug] = pathname.split('/');
    if (section === 'outils' && slug) {
      const tool = toolsBySlug.get(decodeURIComponent(slug));
      return (tool ? toolPath(tool, 'en') : `/en/tools/${slug}`) + url.hash;
    }
    if (section === 'outils') return `/en/tools${url.hash}`;
    if (section === 'blog') return `/en${pathname}${url.hash}`;
    return french;
  };
}

export async function generateStaticParams() {
  return getPublishedArticleSlugs();
}

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const { locale, slug } = await params;
  if (!isLocale(locale)) return {};
  const article = await getPublishedArticleBySlug(slug, locale);
  if (!article) return {};
  const baseUrl = getPublicBaseUrl();
  const paths = articlePaths(article);
  const articleUrl = `${baseUrl}${paths[locale]}`;
  const imageUrl = article.image.startsWith('/api/article-cover')
    ? `${baseUrl}${article.image}`
    : `${baseUrl}${articleCoverPath({ title: article.title, category: article.category, destinationUrl: articleUrl, lang: locale === 'en' ? 'en' : null })}`;
  return {
    title: article.title,
    description: article.description || article.excerpt || article.title,
    keywords: article.keywords,
    authors: [{ name: article.author }],
    alternates: languageAlternates(locale, paths),
    // An English address showing the French text must not compete with the French page.
    ...(article.translated ? {} : { robots: { index: false, follow: true } }),
    openGraph: { title: article.title, description: article.description, url: articleUrl, type: 'article', locale: OG_LOCALE[locale], images: [{ url: imageUrl, width: 1200, height: 630, alt: article.title }] },
    twitter: { card: 'summary_large_image', title: article.title, description: article.description, images: [imageUrl] },
  };
}

export default async function ArticlePage({ params }: { params: Params }) {
  const { locale, slug } = await params;
  if (!isLocale(locale)) notFound();
  setRequestLocale(locale);
  const article = await getPublishedArticleBySlug(slug, locale);
  if (!article) notFound();
  // A French slug opened in English moves to the English address.
  if (article.slug !== slug) permanentRedirect(articlePaths(article)[locale]);
  const t = copy[locale];
  const relatedArticles = (await getPublishedArticles(locale)).filter((item) => item.slug !== article.slug && item.category === article.category).slice(0, 3);
  const resolveLink = localLinkResolver(locale);
  // The hero already shows the title as the page's only <h1>: drop the article's own leading
  // "# Titre" line, and render any other level-1 heading of the body as <h2>.
  const body = article.content.replace(/^\s*#\s+[^\n]*\n+/, '');

  return (
    <main className="template-home min-h-screen bg-[#eff6ff] text-[#0f172a]">
      <section className="relative overflow-hidden bg-[radial-gradient(circle_at_12%_20%,rgba(147,197,253,.48),transparent_30%),radial-gradient(circle_at_90%_80%,rgba(191,219,254,.55),transparent_32%),#eff6ff] text-[#0f172a]">
        <div className="absolute inset-0 bg-tech-grid" />
        <div className="absolute left-10 top-24 h-40 w-40 rounded-full border border-cyan-300/10" />
        <div className="absolute right-10 top-16 h-56 w-56 rounded-full border border-orange-300/10" />
        <div className="relative mx-auto max-w-7xl px-4 pb-14 pt-8 sm:px-6 lg:px-8 lg:pb-20">
          <Link href="/blog" className="mb-12 inline-flex items-center gap-2 text-sm font-semibold text-slate-600 transition hover:text-blue-700">
            <ArrowLeft className="h-4 w-4" />{t.back}
          </Link>

          <div className="grid items-end gap-10 lg:grid-cols-[1fr_360px]">
            <div className="max-w-3xl">
              <div className="mb-5 flex flex-wrap items-center gap-3 text-sm">
                <Link href={{ pathname: '/blog/categorie/[category]', params: { category: categorySlug(article.categoryKey, locale) } }} className="rounded-full bg-blue-50 px-3 py-1 font-semibold text-blue-700 transition hover:bg-blue-100 hover:text-blue-900">{article.category}</Link>
                <span className="inline-flex items-center gap-1 text-slate-500"><Calendar className="h-4 w-4" />{article.publishedAt?.slice(0, 10) || t.published}</span>
                <span className="inline-flex items-center gap-1 text-slate-500"><Clock className="h-4 w-4" />{article.readTime}</span>
              </div>
              <h1 className="text-4xl font-black leading-[1.02] tracking-[-0.05em] text-[#0f172a] sm:text-6xl">{article.title}</h1>
              <p className="mt-6 max-w-2xl text-lg leading-8 text-slate-600">{article.description}</p>
              <div className="mt-7 flex flex-wrap items-center gap-4">
                <span className="text-sm text-slate-600">{t.by} <strong className="text-slate-900">{article.author}</strong></span>
                <BlogInteractions slug={article.slugs.fr} title={article.title} />
              </div>
            </div>
            <figure>
              <img src={article.image} alt="" fetchPriority="high" className="aspect-[1200/630] w-full rounded-[22px] border border-blue-100 object-cover shadow-[0_20px_60px_rgba(8,15,30,0.6)] transition duration-500 hover:rotate-[0.7deg] hover:scale-[1.01]" />
              {article.imageCredit && <figcaption className="mt-3 text-right text-xs text-slate-500">{t.photoBy} <a href={article.imageCredit.url} target="_blank" rel="noopener noreferrer" className="underline hover:text-blue-700">{article.imageCredit.name}</a> {t.photoOn} <a href={unsplashHomeUrl} target="_blank" rel="noopener noreferrer" className="underline hover:text-blue-700">Unsplash</a></figcaption>}
            </figure>
          </div>
        </div>
      </section>

      <div className="mx-auto grid max-w-7xl gap-10 px-4 py-12 sm:px-6 lg:grid-cols-[minmax(0,760px)_260px] lg:px-8 lg:py-16">
        <article className="min-w-0 rounded-[28px] border border-blue-100 bg-white px-5 py-8 shadow-[0_18px_50px_rgba(37,99,235,.08)] sm:px-10 sm:py-12 sm:px-10 sm:py-12">
          {!article.translated && <p className="mb-6 rounded-xl bg-blue-50 px-4 py-3 text-sm text-slate-600">{t.untranslated}</p>}
          <div className="article-markdown article-markdown--light" lang={article.translated ? undefined : 'fr'}><ReactMarkdown remarkPlugins={[remarkGfm]} components={{ h1: ({ children }) => <h2>{children}</h2>, a: ({ href, title, children }) => <a href={resolveLink(href)} title={title}>{children}</a> }}>{body}</ReactMarkdown></div>
          <div className="mt-10 flex flex-wrap gap-2 border-t border-blue-100 pt-6">
            {article.tags.map((tag) => (
              <span key={tag} className="rounded-md bg-blue-50 px-3 py-1.5 text-xs font-semibold text-slate-600">#{tag}</span>
            ))}
          </div>
          <TelegramJoinCard locale={locale} />
        </article>

        <aside className="space-y-5 lg:sticky lg:top-24 lg:self-start">
          <div className="rounded-[22px] border border-blue-100 bg-white p-5 shadow-[0_18px_38px_rgba(3,7,18,0.4)]">
            <p className="mb-3 text-xs font-bold uppercase tracking-widest text-slate-400">{t.takeawayTitle}</p>
            <p className="text-sm leading-6 text-slate-600">{t.takeawayText}</p>
          </div>

          <div className="rounded-[22px] bg-gradient-to-br from-cyan-500 via-sky-600 to-violet-700 p-5 text-white shadow-[0_22px_45px_rgba(35,104,211,0.42)]">
            <Sparkles className="mb-3 h-6 w-6" />
            <h2 className="font-black">{t.practiceTitle}</h2>
            <p className="mt-2 text-sm leading-6 text-white/80">{t.practiceText}</p>
            <Link href="/outils" className="mt-4 inline-flex rounded-lg bg-white px-3 py-2 text-sm font-bold text-sky-700">{t.seeTools}</Link>
          </div>
        </aside>
      </div>

      <div className="mx-auto max-w-4xl px-4 pb-16 sm:px-6 lg:px-8">
        <ArticleComments articleId={article.id} />
        {relatedArticles.length > 0 && (
          <section className="mt-12">
            <h2 className="mb-5 text-2xl font-black text-slate-900">{t.readNext}</h2>
            <div className="grid gap-4 sm:grid-cols-3">
              {relatedArticles.map((related) => (
                <Link key={related.slug} href={{ pathname: '/blog/[slug]', params: { slug: related.slug } }} className="group rounded-[18px] border border-blue-100 bg-white p-4 shadow-[0_16px_32px_rgba(3,7,18,0.35)] transition hover:-translate-y-0.5 hover:border-cyan-400/40">
                  <span className="text-sm font-bold leading-6 text-slate-900 group-hover:text-blue-700">{related.title}</span>
                  <span className="mt-2 block text-xs text-slate-500">{t.readTime(related.readTime)}</span>
                </Link>
              ))}
            </div>
          </section>
        )}
      </div>
    </main>
  );
}
