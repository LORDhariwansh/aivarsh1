import React, { useEffect } from 'react';
import { motion } from 'framer-motion';
import { Link, useLocation } from 'react-router-dom';
import { ArrowLeft, ShieldCheck, FileText, LifeBuoy, Trash2, Mail, Phone, MapPin, Globe } from 'lucide-react';

interface LegalPageLayoutProps {
  eyebrow: string;
  title: string;
  summary: string;
  lastUpdated: string;
  seoTitle: string;
  seoDescription: string;
  canonicalPath: string;
  children: React.ReactNode;
}

const COMPLIANCE_LINKS = [
  { label: 'Privacy Policy', path: '/privacy', icon: ShieldCheck },
  { label: 'Terms & Conditions', path: '/terms', icon: FileText },
  { label: 'Support', path: '/support', icon: LifeBuoy },
  { label: 'Data Deletion', path: '/data-deletion', icon: Trash2 },
];

interface LegalSectionProps {
  number?: string;
  title: string;
  id?: string;
  children: React.ReactNode;
}

export const LegalSection: React.FC<LegalSectionProps> = ({ number, title, id, children }) => (
  <section
    id={id}
    className="p-6 sm:p-8 rounded-2xl bg-surface/65 border border-white/[0.08] shadow-card-dark"
  >
    <div className="flex items-baseline gap-3 mb-4 pb-3 border-b border-white/[0.07]">
      {number && (
        <span className="text-xs font-mono text-violet-400 font-semibold shrink-0">{number}</span>
      )}
      <h2 className="text-xl sm:text-2xl font-display font-semibold text-white tracking-tight">
        {title}
      </h2>
    </div>
    <div className="space-y-3.5 text-sm sm:text-base text-text-secondary font-light leading-relaxed">
      {children}
    </div>
  </section>
);

export const LegalPageLayout: React.FC<LegalPageLayoutProps> = ({
  eyebrow,
  title,
  summary,
  lastUpdated,
  seoTitle,
  seoDescription,
  canonicalPath,
  children,
}) => {
  const location = useLocation();

  useEffect(() => {
    window.scrollTo({ top: 0, left: 0, behavior: 'instant' as ScrollBehavior });

    const prevTitle = document.title;
    const canonicalUrl = `https://www.aivarsh.in${canonicalPath}`;

    const descMeta = document.querySelector<HTMLMetaElement>('meta[name="description"]');
    const prevDesc = descMeta?.getAttribute('content') ?? null;

    const canonicalLink = document.querySelector<HTMLLinkElement>('link[rel="canonical"]');
    const prevCanonical = canonicalLink?.getAttribute('href') ?? null;

    const ogTitle = document.querySelector<HTMLMetaElement>('meta[property="og:title"]');
    const prevOgTitle = ogTitle?.getAttribute('content') ?? null;

    const ogDesc = document.querySelector<HTMLMetaElement>('meta[property="og:description"]');
    const prevOgDesc = ogDesc?.getAttribute('content') ?? null;

    const ogUrl = document.querySelector<HTMLMetaElement>('meta[property="og:url"]');
    const prevOgUrl = ogUrl?.getAttribute('content') ?? null;

    const twTitle = document.querySelector<HTMLMetaElement>('meta[name="twitter:title"]');
    const prevTwTitle = twTitle?.getAttribute('content') ?? null;

    const twDesc = document.querySelector<HTMLMetaElement>('meta[name="twitter:description"]');
    const prevTwDesc = twDesc?.getAttribute('content') ?? null;

    document.title = seoTitle;
    if (descMeta) descMeta.setAttribute('content', seoDescription);
    if (canonicalLink) canonicalLink.setAttribute('href', canonicalUrl);
    if (ogTitle) ogTitle.setAttribute('content', seoTitle);
    if (ogDesc) ogDesc.setAttribute('content', seoDescription);
    if (ogUrl) ogUrl.setAttribute('content', canonicalUrl);
    if (twTitle) twTitle.setAttribute('content', seoTitle);
    if (twDesc) twDesc.setAttribute('content', seoDescription);

    return () => {
      document.title = prevTitle;
      if (descMeta && prevDesc !== null) descMeta.setAttribute('content', prevDesc);
      if (canonicalLink && prevCanonical !== null) canonicalLink.setAttribute('href', prevCanonical);
      if (ogTitle && prevOgTitle !== null) ogTitle.setAttribute('content', prevOgTitle);
      if (ogDesc && prevOgDesc !== null) ogDesc.setAttribute('content', prevOgDesc);
      if (ogUrl && prevOgUrl !== null) ogUrl.setAttribute('content', prevOgUrl);
      if (twTitle && prevTwTitle !== null) twTitle.setAttribute('content', prevTwTitle);
      if (twDesc && prevTwDesc !== null) twDesc.setAttribute('content', prevTwDesc);
    };
  }, [seoTitle, seoDescription, canonicalPath]);

  return (
    <main className="relative w-full z-0 flex flex-col bg-background text-foreground min-h-screen pt-28 md:pt-36 pb-24 overflow-hidden">
      {/* Subtle Violet Ambient Glow matching Home hero/final sections */}
      <div
        className="absolute top-0 left-1/2 -translate-x-1/2 w-[780px] h-[520px] pointer-events-none rounded-full opacity-70"
        style={{
          background:
            'radial-gradient(circle, rgba(139, 92, 246, 0.16) 0%, rgba(109, 40, 217, 0.05) 45%, transparent 72%)',
        }}
      />

      <div className="relative z-10 max-w-4xl mx-auto px-5 sm:px-8 md:px-12 w-full">
        {/* Top Back Link + Quick Compliance Navigation */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-10">
          <Link
            to="/"
            className="inline-flex items-center gap-2 text-xs font-mono uppercase tracking-[0.15em] text-text-secondary hover:text-white transition-colors w-fit"
          >
            <ArrowLeft size={14} className="text-violet-400" />
            <span>Back to Home</span>
          </Link>

          <nav aria-label="Legal and support navigation" className="flex flex-wrap gap-2">
            {COMPLIANCE_LINKS.map((item) => {
              const Icon = item.icon;
              const isActive =
                location.pathname === item.path ||
                (item.path === '/privacy' && location.pathname === '/privacy-policy');
              return (
                <Link
                  key={item.path}
                  to={item.path}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-mono transition-all border ${
                    isActive
                      ? 'bg-violet-600/20 border-violet-400/50 text-white'
                      : 'bg-surface/80 border-white/[0.08] text-text-secondary hover:text-white hover:border-violet-400/30'
                  }`}
                >
                  <Icon size={12} className={isActive ? 'text-lavender' : 'text-text-dim'} />
                  <span>{item.label}</span>
                </Link>
              );
            })}
          </nav>
        </div>

        {/* Page Header */}
        <motion.header
          initial={{ opacity: 0, y: 16 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.6, ease: [0.16, 1, 0.3, 1] as const }}
          className="mb-12 pb-10 border-b border-border"
        >
          <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-white/[0.04] border border-white/[0.08] mb-5">
            <span className="w-1.5 h-1.5 rounded-full bg-violet-400" />
            <span className="text-[11px] font-mono tracking-widest uppercase text-lavender">
              {eyebrow}
            </span>
          </div>

          <h1 className="text-3xl sm:text-4xl md:text-5xl font-display font-bold tracking-tight text-white leading-[1.1] mb-4">
            {title}
          </h1>

          <p className="text-base md:text-lg text-text-secondary font-light leading-relaxed max-w-2xl mb-5">
            {summary}
          </p>

          <p className="text-xs font-mono tracking-wider uppercase text-text-dim">
            Last Updated: {lastUpdated}
          </p>
        </motion.header>

        {/* Body Content */}
        <motion.div
          initial={{ opacity: 0, y: 16 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.6, delay: 0.08, ease: [0.16, 1, 0.3, 1] as const }}
          className="space-y-8 text-sm sm:text-base text-text-secondary font-light leading-relaxed"
        >
          {children}
        </motion.div>

        {/* Verified Organization Contact Box */}
        <section
          aria-label="Contact AI VARSH"
          className="mt-14 p-6 sm:p-8 rounded-2xl bg-surface border border-border relative overflow-hidden"
        >
          <div className="absolute top-0 left-0 right-0 h-[1px] bg-gradient-to-r from-transparent via-violet-500/40 to-transparent" />
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-6">
            <div>
              <span className="text-[11px] font-mono tracking-widest uppercase text-lavender block mb-2">
                Verified Contact &amp; Grievance Desk
              </span>
              <h2 className="text-xl font-display font-semibold text-white mb-1">
                AI VARSH
              </h2>
              <p className="text-sm text-text-secondary font-light">
                AI Automation &amp; Custom Business Software Solutions
              </p>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-sm">
              <a
                href="mailto:hello@aivarsh.in"
                className="flex items-center gap-2.5 text-text-secondary hover:text-white transition-colors"
              >
                <Mail size={15} className="text-violet-400 shrink-0" />
                <span>hello@aivarsh.in</span>
              </a>

              <a
                href="https://wa.me/917804877448"
                target="_blank"
                rel="noreferrer"
                className="flex items-center gap-2.5 text-text-secondary hover:text-white transition-colors"
              >
                <Phone size={15} className="text-violet-400 shrink-0" />
                <span>+91 78048 77448</span>
              </a>

              <a
                href="https://www.aivarsh.in/"
                className="flex items-center gap-2.5 text-text-secondary hover:text-white transition-colors"
              >
                <Globe size={15} className="text-violet-400 shrink-0" />
                <span>https://www.aivarsh.in</span>
              </a>

              <div className="flex items-center gap-2.5 text-text-secondary">
                <MapPin size={15} className="text-violet-400 shrink-0" />
                <span>Raipur, Chhattisgarh, India</span>
              </div>
            </div>
          </div>
        </section>
      </div>
    </main>
  );
};
