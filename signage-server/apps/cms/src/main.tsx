import React from 'react';
import ReactDOM from 'react-dom/client';
import './index.css';
import App from './App.tsx';

// Filter out noisy unhandled promise rejections originating from third-party browser extensions
window.addEventListener('unhandledrejection', (event) => {
  if (event.reason) {
    const msg = (event.reason as { message?: string }).message || String(event.reason);
    if (
      msg.includes('Could not establish connection') ||
      msg.includes('Receiving end does not exist') ||
      msg.includes('message channel closed') ||
      msg.includes('Slow network is detected')
    ) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }
});

window.addEventListener('error', (event) => {
  if (
    event.message &&
    (event.message.includes('Could not establish connection') ||
      event.message.includes('Receiving end does not exist') ||
      event.message.includes('message channel closed'))
  ) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }
});

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
