import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import './styles.css';
import { applyStoredTheme } from './use-theme';

const container = document.getElementById('root');
if (!container) {
  throw new Error('Missing #root element');
}

applyStoredTheme();
createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
