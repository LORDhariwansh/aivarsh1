import React from 'react';
import { Link as RouterLink } from 'react-router-dom';

interface LinkProps extends React.AnchorHTMLAttributes<HTMLAnchorElement> {
  href: string;
  children: React.ReactNode;
  className?: string;
}

export const Link: React.FC<LinkProps> = ({ href, children, className, onClick, ...props }) => {
  if (href.startsWith('#')) {
    return (
      <a
        href={href}
        className={className}
        onClick={(e) => {
          onClick?.(e);
          if (!e.defaultPrevented) {
            e.preventDefault();
            const el = document.querySelector(href);
            if (el) {
              el.scrollIntoView({ behavior: 'smooth' });
            }
          }
        }}
        {...props}
      >
        {children}
      </a>
    );
  }

  if (
    href.startsWith('http://') ||
    href.startsWith('https://') ||
    href.startsWith('mailto:') ||
    href.startsWith('tel:')
  ) {
    return (
      <a href={href} className={className} onClick={onClick} {...props}>
        {children}
      </a>
    );
  }

  // Handle root link inside offbeat
  const targetTo = href === '/' ? '/offbeat' : href.startsWith('/offbeat') ? href : `/offbeat${href}`;

  return (
    <RouterLink to={targetTo} className={className} onClick={onClick} {...props}>
      {children}
    </RouterLink>
  );
};

export default Link;
