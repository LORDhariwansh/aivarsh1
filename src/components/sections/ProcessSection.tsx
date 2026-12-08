import React, { useState, useEffect, useRef } from 'react';
import { motion } from 'framer-motion';

const steps = [
  {
    num: '01',
    title: 'Discover',
    tagline: 'Understand the business reality.',
    desc: 'Understand the current process, pain points, existing spreadsheets or software, and desired business outcomes before prescribing any technology.',
    deliverable: 'Process Audit & Scope Blueprint',
  },
  {
    num: '02',
    title: 'Design',
    tagline: 'Architect the right solution.',
    desc: 'Map the workflow, API integrations, data models, user permissions, edge cases, and human escalation rules into a clear architecture.',
    deliverable: 'Workflow Map & Data Model',
  },
  {
    num: '03',
    title: 'Build',
    tagline: 'Engineer with precision.',
    desc: 'Develop automations, API integrations, WhatsApp AI assistants, and custom software tools with reliable error handling and clean architecture.',
    deliverable: 'Automations & Custom Software',
  },
  {
    num: '04',
    title: 'Validate',
    tagline: 'Verify in real conditions.',
    desc: 'Test data accuracy, edge cases, user permissions, network failure recovery, and real-world team usability before going live.',
    deliverable: 'Usability & Reliability Audit',
  },
  {
    num: '05',
    title: 'Deploy & Improve',
    tagline: 'Launch and compound efficiency.',
    desc: 'Deploy the solution, train your team, monitor operational reliability, and continuously refine workflows as your business evolves.',
    deliverable: 'Live Rollout & Ongoing Support',
  },
];

export const ProcessSection = () => {
  const [activeStep, setActiveStep] = useState(0);
  const stepRefs = useRef<(HTMLDivElement | null)[]>([]);

  useEffect(() => {
    const observers: IntersectionObserver[] = [];

    stepRefs.current.forEach((el, idx) => {
      if (!el) return;
      const obs = new IntersectionObserver(
        (entries) => {
          entries.forEach((entry) => {
            if (entry.isIntersecting) {
              setActiveStep(idx);
            }
          });
        },
        { rootMargin: '-35% 0px -35% 0px', threshold: 0 }
      );
      obs.observe(el);
      observers.push(obs);
    });

    return () => observers.forEach((obs) => obs.disconnect());
  }, []);

  return (
    <section id="process" className="bg-surface py-32 md:py-48 border-t border-border relative">
      <div className="max-w-7xl mx-auto px-6 md:px-12">
        <div className="grid grid-cols-1 lg:grid-cols-[1fr_1.5fr] gap-12 lg:gap-20">
          
          {/* Left sticky panel */}
          <div className="lg:pr-8">
            <div className="lg:sticky lg:top-36">
              <span className="text-xs font-mono tracking-widest uppercase text-accent mb-4 block font-medium">
                Our Methodology
              </span>
              <h2 className="text-3xl md:text-5xl font-display font-bold tracking-tight text-foreground leading-[1.08] mb-6">
                From process mapping to reliable automation.
              </h2>
              <p className="text-base text-muted font-light leading-relaxed mb-10 max-w-md">
                No unnecessary complexity. No technology for technology's sake. Just a structured, transparent path to practical business outcomes.
              </p>

              {/* Progress step indicators (Desktop) */}
              <div className="hidden lg:flex flex-col gap-3.5 border-l border-border pl-6">
                {steps.map((step, idx) => (
                  <button
                    key={step.num}
                    onClick={() => {
                      stepRefs.current[idx]?.scrollIntoView({ behavior: 'smooth', block: 'center' });
                    }}
                    className="flex items-center gap-4 group text-left cursor-pointer py-1"
                  >
                    <span
                      className={`text-xs font-mono transition-all duration-300 font-medium ${
                        activeStep === idx
                          ? 'text-accent scale-105'
                          : 'text-muted/60 group-hover:text-muted'
                      }`}
                    >
                      {step.num}
                    </span>
                    <span
                      className={`text-sm font-sans transition-colors duration-200 ${
                        activeStep === idx
                          ? 'text-foreground font-semibold'
                          : 'text-muted group-hover:text-foreground'
                      }`}
                    >
                      {step.title}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* Right scrolling steps */}
          <div className="flex flex-col gap-8 md:gap-10">
            {steps.map((step, idx) => (
              <motion.div
                key={step.num}
                ref={(el) => { stepRefs.current[idx] = el; }}
                initial={{ opacity: 0, y: 24 }}
                whileInView={{ opacity: 1, y: 0 }}
                viewport={{ once: true, margin: '-10%' }}
                transition={{ duration: 0.65, ease: [0.16, 1, 0.3, 1] as const }}
                className={`p-8 md:p-10 rounded-2xl border transition-all duration-400 ${
                  activeStep === idx
                    ? 'bg-background border-accent/50 shadow-md shadow-accent/5'
                    : 'bg-background/40 border-border hover:bg-background/80'
                }`}
              >
                <div className="flex items-baseline justify-between gap-4 mb-4 pb-4 border-b border-border/70">
                  <span className="text-2xl md:text-3xl font-mono text-accent font-semibold">
                    {step.num}
                  </span>
                  <span className="text-xs font-mono text-muted/70 uppercase tracking-wider">
                    {step.deliverable}
                  </span>
                </div>

                <h3 className="text-2xl md:text-3xl font-display font-semibold text-foreground mb-1">
                  {step.title}
                </h3>
                <p className="text-sm font-sans font-medium text-accent-secondary mb-4">
                  "{step.tagline}"
                </p>
                <p className="text-base text-muted font-light leading-relaxed max-w-xl">
                  {step.desc}
                </p>
              </motion.div>
            ))}
          </div>

        </div>
      </div>
    </section>
  );
};
