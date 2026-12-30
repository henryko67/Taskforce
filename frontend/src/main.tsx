/// <reference types="vite/client" />
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/dm-sans';
import '@fontsource/ibm-plex-mono/500.css';
import './style.css';
import { App } from './App.js';

const root = document.getElementById('root');
if (root) createRoot(root).render(<App />);
