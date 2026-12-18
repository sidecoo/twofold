import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';

export function mountTwofoldApp(): void {
  const container = document.getElementById('root');
  if (!container) {
    throw new Error('Root mount container #root not found');
  }

  createRoot(container).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}

mountTwofoldApp();
