import React, { useEffect } from "react";
import { Hero } from "./components/Hero";
import { MarqueeStrip } from "./components/MarqueeStrip";
import { WhyBrandsSwitch } from "./components/WhyBrandsSwitch";
import { WorkingTogether } from "./components/WorkingTogether";
import { Services } from "./components/Services";
import { Process } from "./components/Process";
import { WorkSection } from "./components/WorkSection";
import { WaysToWork } from "./components/WaysToWork";
import { FAQ } from "./components/FAQ";
import { FinalCTA } from "./components/FinalCTA";
import { Footer } from "./components/Footer";
import { Navbar } from "./components/Navbar";
import { ModalProvider } from "./components/ModalContext";
import { NoiseOverlay } from "./components/Collage";
import { KeyboardShortcutHandler } from "./components/KeyboardShortcutHandler";
import { BookingModal } from "./components/BookingModal";
import { ScrollProgress } from "./components/ScrollProgress";
import { FloatingWhatsApp } from "./components/FloatingWhatsApp";
import "./offbeat.css";

export const OffbeatPage: React.FC = () => {
  useEffect(() => {
    const originalTitle = document.title;
    document.title = "Offbeats | Marketing That Gets Your Brand Talked About";
    window.scrollTo({ top: 0, left: 0, behavior: 'instant' });

    // Ensure document background matches Offbeats paper
    const prevBg = document.body.style.backgroundColor;
    document.body.style.backgroundColor = '#F0F4F8';

    return () => {
      document.title = originalTitle;
      document.body.style.backgroundColor = prevBg;
    };
  }, []);

  return (
    <div className="offbeat-root min-h-screen relative">
      <ScrollProgress />
      <NoiseOverlay />
      <ModalProvider>
        <KeyboardShortcutHandler />
        <Navbar />
        <main className="relative z-10 pt-20 flex flex-col w-full overflow-hidden">
          <Hero />
          <MarqueeStrip />
          <WhyBrandsSwitch />
          <WorkingTogether />
          <Services />
          <Process />
          <WorkSection />
          <WaysToWork />
          <FAQ />
          <FinalCTA />
          <Footer />
        </main>
        <BookingModal />
        <FloatingWhatsApp />
      </ModalProvider>
    </div>
  );
};

export default OffbeatPage;
