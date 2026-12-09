import React from 'react';
import { BrowserRouter as Router, Routes, Route } from 'react-router-dom';
import { Navbar } from './components/ui/Navbar';
import { Footer } from './components/ui/Footer';
import { SmoothScroll } from './components/ui/SmoothScroll';
import { Home } from './pages/Home';
import { PrivacyPolicy } from './pages/PrivacyPolicy';
import { TermsPage } from './pages/TermsPage';
import { SupportPage } from './pages/SupportPage';
import { DataDeletionPage } from './pages/DataDeletionPage';
import { WhatsAppConnectPage } from './pages/WhatsAppConnectPage';
import { OffbeatPage } from './offbeat/OffbeatPage';
import { ErrorBoundary } from './ErrorBoundary';
import { BrandTransitionProvider } from './context/BrandTransitionContext';
import { BrandTransitionOverlay } from './components/ui/BrandTransitionOverlay';

const MainLayout: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  return (
    <div className="relative w-full bg-background text-foreground font-sans grain min-h-screen">
      <Navbar />
      {children}
      <Footer />
    </div>
  );
};

function App() {
  return (
    <ErrorBoundary>
      <Router>
        <BrandTransitionProvider>
          <SmoothScroll>
            <Routes>
              <Route
                path="/"
                element={
                  <MainLayout>
                    <Home />
                  </MainLayout>
                }
              />
              <Route
                path="/privacy"
                element={
                  <MainLayout>
                    <PrivacyPolicy />
                  </MainLayout>
                }
              />
              <Route
                path="/privacy-policy"
                element={
                  <MainLayout>
                    <PrivacyPolicy />
                  </MainLayout>
                }
              />
              <Route
                path="/terms"
                element={
                  <MainLayout>
                    <TermsPage />
                  </MainLayout>
                }
              />
              <Route
                path="/support"
                element={
                  <MainLayout>
                    <SupportPage />
                  </MainLayout>
                }
              />
              <Route
                path="/data-deletion"
                element={
                  <MainLayout>
                    <DataDeletionPage />
                  </MainLayout>
                }
              />
              <Route
                path="/whatsapp-connect"
                element={
                  <MainLayout>
                    <WhatsAppConnectPage />
                  </MainLayout>
                }
              />
              <Route path="/offbeat/*" element={<OffbeatPage />} />
            </Routes>
          </SmoothScroll>
          <BrandTransitionOverlay />
        </BrandTransitionProvider>
      </Router>
    </ErrorBoundary>
  );
}

export default App;
