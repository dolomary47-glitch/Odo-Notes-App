import { createRoot } from 'react-dom/client';
import '@fontsource-variable/geist';
import '@fontsource-variable/geist-mono';
import './fonts.css';
import './index.css';
import App from './App';

createRoot(document.getElementById('root') as HTMLElement).render(<App />);
