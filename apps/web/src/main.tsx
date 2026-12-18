import './lib/buffer-polyfill.ts';
import './styles/console.css';

// Load the application graph dynamically AFTER globalThis.Buffer is installed so
// vendor-crypto chunks can never evaluate before Buffer exists in browsers.
void import('./bootstrap.tsx');
