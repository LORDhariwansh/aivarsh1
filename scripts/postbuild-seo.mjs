import fs from 'node:fs';
import path from 'node:path';

const distDir = path.resolve(import.meta.dirname, '..', 'dist');
const indexHtmlPath = path.join(distDir, 'index.html');

if (!fs.existsSync(indexHtmlPath)) {
  console.error('dist/index.html not found, skipping static Meta route generation.');
  process.exit(0);
}

const baseHtml = fs.readFileSync(indexHtmlPath, 'utf8');

const routes = [
  {
    file: 'privacy.html',
    url: 'https://www.aivarsh.in/privacy',
    title: 'Privacy Policy | AI VARSH',
    description:
      'Privacy Policy for AI VARSH covering website enquiries, clinic management workflows, WhatsApp AI receptionist, appointment booking, data storage, retention, and deletion.',
    heading: 'AI VARSH — Privacy Policy',
    bodyText:
      'Learn how AI VARSH (Raipur, Chhattisgarh, India) collects, stores, processes, retains, and deletes personal and communication data across our website, clinic management workflows, appointment booking tools, and WhatsApp AI receptionist services. Contact: hello@aivarsh.in | +91 78048 77448.',
  },
  {
    file: 'terms.html',
    url: 'https://www.aivarsh.in/terms',
    title: 'Terms & Conditions | AI VARSH',
    description:
      'Terms and Conditions for AI VARSH covering business process automation, clinic management tools, WhatsApp AI receptionist, acceptable use, and disclaimers.',
    heading: 'AI VARSH — Terms & Conditions',
    bodyText:
      'Terms and Conditions governing use of https://www.aivarsh.in/, AI automation services, clinic administrative scheduling software, and WhatsApp AI receptionist integrations provided by AI VARSH (Raipur, Chhattisgarh, India).',
  },
  {
    file: 'support.html',
    url: 'https://www.aivarsh.in/support',
    title: 'Support & Help Center | AI VARSH',
    description:
      'Contact AI VARSH support for clinic management workflows, WhatsApp AI receptionist assistance, appointment booking help, and technical integration support.',
    heading: 'AI VARSH — Support & Help Center',
    bodyText:
      'Official AI VARSH support for clinic management workflows, WhatsApp AI receptionist scheduling, human staff handoff, and business automation troubleshooting. Email: hello@aivarsh.in | Phone/WhatsApp: +91 78048 77448 | Raipur, Chhattisgarh, India.',
  },
  {
    file: 'data-deletion.html',
    url: 'https://www.aivarsh.in/data-deletion',
    title: 'Data Deletion Instructions | AI VARSH',
    description:
      'Instructions for requesting deletion of personal data, WhatsApp AI receptionist logs, and clinic appointment booking records handled by AI VARSH.',
    heading: 'AI VARSH — User Data Deletion Instructions',
    bodyText:
      'Follow these instructions to request deletion of personal data, WhatsApp conversation logs, or appointment booking details processed by AI VARSH: email hello@aivarsh.in with subject "Data Deletion Request - AI VARSH" or message +91 78048 77448 from your registered number.',
  },
];

function escapeHtml(str) {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

for (const route of routes) {
  let html = baseHtml;
  const safeTitle = escapeHtml(route.title);
  const safeDesc = escapeHtml(route.description);
  const safeUrl = escapeHtml(route.url);

  html = html.replace(/<title>[\s\S]*?<\/title>/i, `<title>${safeTitle}</title>`);
  html = html.replace(
    /<meta\s+name="description"\s+content="[^"]*"\s*\/?>/i,
    `<meta name="description" content="${safeDesc}" />`
  );
  html = html.replace(
    /<meta\s+property="og:title"\s+content="[^"]*"\s*\/?>/i,
    `<meta property="og:title" content="${safeTitle}" />`
  );
  html = html.replace(
    /<meta\s+property="og:description"\s+content="[^"]*"\s*\/?>/i,
    `<meta property="og:description" content="${safeDesc}" />`
  );

  if (/<meta\s+property="og:url"/i.test(html)) {
    html = html.replace(
      /<meta\s+property="og:url"\s+content="[^"]*"\s*\/?>/i,
      `<meta property="og:url" content="${safeUrl}" />`
    );
  } else {
    html = html.replace(
      /<\/head>/i,
      `  <meta property="og:url" content="${safeUrl}" />\n  </head>`
    );
  }

  html = html.replace(
    /<meta\s+name="twitter:title"\s+content="[^"]*"\s*\/?>/i,
    `<meta name="twitter:title" content="${safeTitle}" />`
  );
  html = html.replace(
    /<meta\s+name="twitter:description"\s+content="[^"]*"\s*\/?>/i,
    `<meta name="twitter:description" content="${safeDesc}" />`
  );

  if (/<link\s+rel="canonical"/i.test(html)) {
    html = html.replace(
      /<link\s+rel="canonical"\s+href="[^"]*"\s*\/?>/i,
      `<link rel="canonical" href="${safeUrl}" />`
    );
  } else {
    html = html.replace(
      /<\/head>/i,
      `  <link rel="canonical" href="${safeUrl}" />\n  </head>`
    );
  }

  const noscriptFallback = `<noscript><main style="max-width:720px;margin:40px auto;padding:24px;font-family:sans-serif;color:#f8f7ff;"><h1>${escapeHtml(
    route.heading
  )}</h1><p>${escapeHtml(route.bodyText)}</p></main></noscript>`;
  html = html.replace('<div id="root"></div>', `<div id="root"></div>\n    ${noscriptFallback}`);

  fs.writeFileSync(path.join(distDir, route.file), html, 'utf8');
  console.log(`Generated static SEO entry: ${route.file}`);
}
