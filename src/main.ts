import './style.css';
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import { IntakePreviewApp } from './intake';

registerSW({ immediate: true });

const root = document.querySelector<HTMLElement>('#app');
if (root) {
  createRoot(root).render(createElement(IntakePreviewApp));
}
